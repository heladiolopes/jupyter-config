package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"text/tabwriter"
	"time"

	assets "github.com/heladiolopes/jupyter-config"
	"golang.org/x/sys/unix"
)

const usage = `Usage: jlab COMMAND [options]

  init      Set up JupyterLab, optionally importing a legacy checkout
  start     Start a background JupyterLab session
  stop      Stop a session and its local kernels
  restart   Restart a session
  status    Show session status and URL
  url       Print a session's authenticated URL
  desktop   Open a running session or a configured server in JLab Desktop
  logs      Show or follow a session's server log
  list      List sessions and their project roots
  kernel    List kernels or manage private registrations
  help      Show help for a command

Use jlab help COMMAND to see its options.
`

var descriptions = map[string]string{
	"init":    "jlab init [--from CHECKOUT]",
	"start":   "jlab start [--session NAME] [--root PATH] [--port PORT]",
	"stop":    "jlab stop [--session NAME] [--force]",
	"restart": "jlab restart [--session NAME] [--root PATH] [--port PORT]",
	"status":  "jlab status [--session NAME]",
	"url":     "jlab url [--session NAME]",
	"desktop": "jlab desktop [--session NAME | --config PATH | --url-stdin]",
	"logs":    "jlab logs [--session NAME] [--follow]",
	"list":    "jlab list",
	"kernel":  "jlab kernel list | add NAME --python PATH [--display-name NAME] [--replace] | remove NAME",
}

type app struct {
	paths paths
	store sessionStore
	out   io.Writer
	err   io.Writer
}

func main() {
	unix.Umask(0o077)
	args := os.Args[1:]
	if len(args) != 0 {
		var err error
		switch args[0] {
		case "__run":
			if len(args) < 6 {
				err = errors.New("missing managed workload arguments")
			} else {
				err = runWorkload(sessionStore{root: args[1]}, args[2], args[3], args[4], args[5:])
			}
		case "__exec":
			err = execWorkload(args[1:])
		}
		if args[0] == "__run" || args[0] == "__exec" {
			if err != nil {
				fmt.Fprintln(os.Stderr, "jlab:", err)
				os.Exit(processExitCode(err))
			}
			return
		}
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, unix.SIGTERM)
	defer cancel()
	if len(args) != 0 && args[0] == "desktop" {
		var cancelDesktop context.CancelFunc
		ctx, cancelDesktop = signal.NotifyContext(ctx, unix.SIGHUP)
		defer cancelDesktop()
	}
	code, err := run(ctx, args, os.Stdout, os.Stderr)
	if err != nil {
		fmt.Fprintln(os.Stderr, "jlab:", err)
		if errors.Is(err, context.Canceled) {
			code = 130
		}
	}
	os.Exit(code)
}

func run(ctx context.Context, args []string, out, stderr io.Writer) (int, error) {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprint(out, usage)
		return 0, nil
	}
	command, args := args[0], args[1:]
	if command == "help" {
		if len(args) == 0 {
			fmt.Fprint(out, usage)
			return 0, nil
		}
		return help(out, args...)
	}
	description, exists := descriptions[command]
	if !exists {
		return 2, fmt.Errorf("unknown command %q. Run jlab help", command)
	}
	if hasHelpFlag(args) {
		if command == "kernel" && len(args) > 1 {
			return help(out, command, args[0])
		}
		return help(out, command)
	}
	p, err := resolvePaths()
	if err != nil {
		return 1, err
	}
	a := app{paths: p, store: sessionStore{root: p.state}, out: out, err: stderr}
	if command == "kernel" {
		return commandResult(a.kernel(ctx, args))
	}

	flags := flag.NewFlagSet(command, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	var from, name, root string
	var desktopConfig string
	var urlStdin bool
	var port int
	var follow, force bool
	switch command {
	case "init":
		flags.StringVar(&from, "from", "", "legacy checkout to import")
	case "list":
	default:
		flags.StringVar(&name, "session", "", "session name")
	}
	switch command {
	case "desktop":
		flags.StringVar(&desktopConfig, "config", "", "standalone desktop TOML configuration")
		flags.BoolVar(&urlStdin, "url-stdin", false, "read a Jupyter URL from standard input")
	case "start", "restart":
		flags.StringVar(&root, "root", "", "project directory")
		flags.IntVar(&port, "port", 0, "loopback port")
	case "stop":
		flags.BoolVar(&force, "force", false, "send SIGKILL immediately")
	case "logs":
		flags.BoolVar(&follow, "follow", false, "stream new log lines")
	}
	if err := flags.Parse(args); err != nil {
		return 2, fmt.Errorf("%w\nUsage: %s", err, description)
	}
	if flags.NArg() != 0 {
		return 2, fmt.Errorf("unexpected argument %q\nUsage: %s", flags.Arg(0), description)
	}
	var validateErr error
	flags.Visit(func(option *flag.Flag) {
		switch option.Name {
		case "port":
			if !validPort(port) {
				validateErr = errors.New("port must be between 1 and 65535")
			}
		case "session":
			validateErr = errors.Join(validateErr, validateName(name))
		case "config":
			if desktopConfig == "" {
				validateErr = errors.Join(validateErr, errors.New("config must be a file path"))
			}
		case "root":
			if root == "" {
				validateErr = errors.Join(validateErr, errors.New("root must be a directory path"))
			}
		case "from":
			if from == "" {
				validateErr = errors.Join(validateErr, errors.New("from must be a checkout path"))
			}
		}
	})
	if validateErr != nil {
		return 2, validateErr
	}

	switch command {
	case "desktop":
		if (urlStdin && desktopConfig != "") || (name != "" && (urlStdin || desktopConfig != "")) {
			return 2, fmt.Errorf("choose only one connection option\nUsage: %s", description)
		}
		return commandResult(a.desktop(ctx, name, desktopConfig, urlStdin))
	case "init":
		return commandResult(a.init(ctx, from))
	case "list":
		return commandResult(a.list())
	case "start":
		root, err := canonicalRoot(root)
		if err != nil {
			return 1, err
		}
		return commandResult(a.start(ctx, launchOptions{name: name, root: root, port: port}))
	}
	var cwd string
	if name == "" {
		cwd, err = canonicalRoot("")
		if err != nil {
			return 1, err
		}
	}
	if command == "restart" {
		if root != "" {
			root, err = canonicalRoot(root)
			if err != nil {
				return 1, err
			}
		}
		return commandResult(a.restart(ctx, name, root, cwd, port))
	}
	meta, err := a.store.selectSession(name, cwd)
	if err != nil {
		return 1, err
	}
	switch command {
	case "stop":
		if meta != nil && meta.Phase != stopped {
			active, err := a.stop(meta.Name, meta.Generation, force)
			if err != nil {
				return 1, err
			}
			if active {
				fmt.Fprintf(out, "JupyterLab session %q stopped.\n", meta.Name)
				return 0, nil
			}
		}
		fmt.Fprintln(out, "JupyterLab is stopped.")
		return 0, nil
	case "logs":
		return commandResult(a.logs(meta, follow))
	default:
		return a.status(ctx, meta, command == "url")
	}
}

func hasHelpFlag(args []string) bool {
	for _, arg := range args {
		if arg == "--" {
			break
		}
		if arg == "-h" || arg == "--help" {
			return true
		}
	}
	return false
}

func help(out io.Writer, topic ...string) (int, error) {
	if len(topic) == 2 && topic[0] == "kernel" {
		switch topic[1] {
		case "list":
			fmt.Fprintln(out, "Usage: jlab kernel list")
		case "add":
			fmt.Fprintln(out, "Usage: jlab kernel add NAME --python PATH [--display-name NAME] [--replace]")
		case "remove":
			fmt.Fprintln(out, "Usage: jlab kernel remove NAME")
		default:
			return 2, fmt.Errorf("unknown command %q", strings.Join(topic, " "))
		}
		return 0, nil
	}
	if description, ok := descriptions[topic[0]]; ok && len(topic) == 1 {
		fmt.Fprintln(out, "Usage:", description)
		if topic[0] == "desktop" {
			fmt.Fprintln(out, `
Open this project's running JupyterLab session. Closing the window leaves it running.
  --session NAME   Open another running session
  --config PATH    Use a standalone TOML configuration instead of a project
  --url-stdin      Read a URL from stdin, for example: jlab url | jlab desktop --url-stdin

On macOS, JLab Desktop uses AppKit and system WebKit and accepts loopback URLs only.
On Linux, the first launch downloads and verifies Electron.`)
		}
		return 0, nil
	}
	return 2, fmt.Errorf("unknown command %q", strings.Join(topic, " "))
}

func commandResult(err error) (int, error) {
	if err != nil {
		return 1, err
	}
	return 0, nil
}

func (p paths) bridge() (string, error) {
	sum := sha256.Sum256([]byte(assets.Server))
	path := p.app(fmt.Sprintf("bridge-%x.py", sum[:8]))
	if err := privateDir(p.app()); err != nil {
		return "", err
	}
	if err := writeFile(path, []byte(assets.Server), false); err != nil && !errors.Is(err, fs.ErrExist) {
		return "", err
	}
	return path, nil
}

func (a app) init(ctx context.Context, from string) error {
	uv, err := exec.LookPath("uv")
	if err != nil {
		return errors.New("uv is required for jlab init and must be on PATH")
	}
	for _, dir := range []string{a.paths.config, a.paths.data, a.paths.app(), a.paths.jupyter(), a.paths.state, a.paths.cache} {
		if err := privateDir(dir); err != nil {
			return err
		}
	}
	return withLock(filepath.Join(a.paths.state, "app.lock"), func() error {
		all, err := a.store.all()
		if err != nil {
			return err
		}
		var blockers []string
		for _, session := range all {
			if alive, err := session.alive(); err != nil {
				return err
			} else if alive {
				blockers = append(blockers, fmt.Sprintf("  %s: jlab stop --session %s", session.Name, session.Name))
			}
		}
		if len(blockers) > 0 {
			return fmt.Errorf("cannot sync the shared JupyterLab environment while sessions are running. Stop these sessions:\n%s\nThen run jlab init again", strings.Join(blockers, "\n"))
		}
		if from != "" {
			if err := withLock(filepath.Join(a.paths.state, "kernel.lock"), func() error {
				return a.paths.importCheckout(from, a.out)
			}); err != nil {
				return err
			}
		}
		if err := a.paths.seed(); err != nil {
			return err
		}
		if _, err := a.paths.bridge(); err != nil {
			return err
		}
		links, err := a.paths.invalidAssetLinks()
		if err != nil {
			return fmt.Errorf("check JupyterLab static assets: %w", err)
		}
		packages, err := a.paths.assetLinkOwners(links)
		if err != nil {
			return err
		}
		args := []string{"sync", "--locked", "--link-mode", "copy", "--project", a.paths.config}
		for _, name := range packages {
			fmt.Fprintf(a.out, "Repairing static asset links: reinstalling %s in copy mode\n", name)
			args = append(args, "--reinstall-package", name)
		}
		cmd := exec.CommandContext(ctx, uv, args...)
		cmd.Dir, cmd.Env = a.paths.config, a.paths.uvEnv()
		cmd.Stdout, cmd.Stderr = a.out, a.err
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("uv sync: %w", err)
		}
		remaining, err := a.paths.invalidAssetLinks()
		if err != nil {
			return fmt.Errorf("verify JupyterLab static assets: %w", err)
		}
		if len(remaining) > 0 {
			return fmt.Errorf("JupyterLab static asset %s still has a dangling or out-of-tree symlink after reinstall", remaining[0])
		}
		if err := a.paths.installExtensions(); err != nil {
			return fmt.Errorf("install bundled extensions: %w", err)
		}
		fmt.Fprintf(a.out, "JupyterLab ready. Configuration at %s\n", a.paths.config)
		return nil
	})
}

func (a app) start(ctx context.Context, options launchOptions) error {
	if err := privateDir(a.store.root); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	meta, launched, err := a.reserve(options)
	if err != nil {
		return err
	}
	return a.awaitStart(ctx, meta, launched)
}

func (a app) list() error {
	all, err := a.store.all()
	if err != nil {
		return err
	}
	table := tabwriter.NewWriter(a.out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(table, "NAME\tSTATUS\tPORT\tROOT")
	for _, meta := range all {
		status, err := sessionPhase(meta)
		if err != nil {
			return err
		}
		fmt.Fprintf(table, "%s\t%s\t%d\t%s\n", meta.Name, status, meta.Port, meta.Root)
	}
	return table.Flush()
}

func sessionPhase(meta *session) (string, error) {
	if meta == nil || meta.Phase == stopped {
		return stopped, nil
	}
	if alive, err := meta.alive(); err != nil || !alive {
		return stopped, err
	}
	if meta.Phase == stopping {
		return stopping, nil
	}
	if serverAlive, err := meta.Server.alive(); err != nil {
		return "", err
	} else if !serverAlive || meta.Phase == starting && time.Since(meta.Started) > startTimeout {
		return "unhealthy", nil
	}
	return meta.Phase, nil
}

func (a app) status(ctx context.Context, meta *session, urlOnly bool) (int, error) {
	phase, err := sessionPhase(meta)
	if err != nil {
		return 1, err
	}
	if phase == running || phase == starting || phase == "unhealthy" {
		if meta.ready(ctx) {
			if err := a.markRunning(meta); err != nil {
				return 1, err
			}
			if !urlOnly {
				fmt.Fprintf(a.out, "JupyterLab session %q running (PID %d).\n", meta.Name, meta.Server.Child.PID)
			}
			meta.printURL(a.out)
			return 0, nil
		}
		if phase == running {
			phase = "unhealthy"
		}
	}
	if meta == nil {
		fmt.Fprintln(a.out, "JupyterLab is stopped.")
	} else {
		fmt.Fprintf(a.out, "JupyterLab session %q is %s.\n", meta.Name, phase)
	}
	return 1, nil
}

func (a app) logs(meta *session, follow bool) error {
	if meta == nil {
		return errors.New("no session found; run jlab list")
	}
	log := a.store.log(meta.Name)
	if _, err := os.Stat(log); err != nil {
		return err
	}
	tail, err := exec.LookPath("tail")
	if err != nil {
		return err
	}
	args := []string{"tail", "-n", "100"}
	if follow {
		args = append(args, "-F")
	}
	return syscall.Exec(tail, append(args, log), os.Environ())
}
