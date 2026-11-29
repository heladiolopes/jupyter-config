package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"text/tabwriter"

	"golang.org/x/sys/unix"
)

type kernelSpec struct {
	Name      string `json:"name"`
	Display   string `json:"display"`
	Scope     string `json:"scope"`
	Directory string `json:"directory"`
}

func (a app) kernel(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New("missing kernel command. Run jlab help kernel")
	}
	switch args[0] {
	case "list":
		if len(args) != 1 {
			return errors.New("usage: jlab kernel list")
		}
		specs, err := a.kernels(ctx)
		if err != nil {
			return err
		}
		table := tabwriter.NewWriter(a.out, 0, 4, 2, ' ', 0)
		fmt.Fprintln(table, "NAME\tDISPLAY NAME\tSCOPE\tDIRECTORY")
		for _, spec := range specs {
			fmt.Fprintf(table, "%s\t%s\t%s\t%s\n", spec.Name, spec.Display, spec.Scope, spec.Directory)
		}
		return table.Flush()
	case "add", "remove":
	default:
		return fmt.Errorf("unknown kernel command %q", args[0])
	}

	flags := flag.NewFlagSet("kernel "+args[0], flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	var python, display string
	var replace bool
	if args[0] == "add" {
		flags.StringVar(&python, "python", "", "project Python executable")
		flags.StringVar(&display, "display-name", "", "kernel display name")
		flags.BoolVar(&replace, "replace", false, "replace an existing registration")
	}
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() == 0 {
		return errors.New("missing kernel name. Run jlab help kernel")
	}
	name := strings.ToLower(flags.Arg(0))
	// Accept flags before or after NAME.
	if err := flags.Parse(flags.Args()[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 || args[0] == "add" && python == "" {
		return fmt.Errorf("invalid arguments. Run jlab help kernel %s", args[0])
	}
	if name == "" || name == "." || name == ".." ||
		strings.IndexFunc(name, func(char rune) bool { return !validNameChar(char) }) >= 0 {
		return errors.New("kernel names must contain only ASCII letters, digits, dots, underscores, or hyphens")
	}
	if err := privateDir(a.store.root); err != nil {
		return err
	}
	return withLock(filepath.Join(a.store.root, "kernel.lock"), func() error {
		if args[0] == "remove" {
			return a.removeKernel(ctx, name)
		}
		return a.addKernel(ctx, name, python, display, replace)
	})
}

func (a app) kernels(ctx context.Context) ([]kernelSpec, error) {
	python, err := a.paths.python()
	if err != nil {
		return nil, err
	}
	bridge, err := a.paths.bridge()
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, python, "-B", bridge, "kernels")
	cmd.Env = a.paths.jupyterEnv()
	cmd.Stderr = a.err
	data, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("list Jupyter kernels: %w", err)
	}
	var specs []kernelSpec
	err = json.Unmarshal(data, &specs)
	return specs, err
}

func (a app) removeKernel(ctx context.Context, name string) error {
	target := a.paths.jupyter("kernels", name)
	info, err := os.Lstat(target)
	if errors.Is(err, fs.ErrNotExist) {
		specs, err := a.kernels(ctx)
		if err != nil {
			return err
		}
		for _, spec := range specs {
			if spec.Name == name {
				return fmt.Errorf("kernel %q is registered outside jlab at %s", name, spec.Directory)
			}
		}
		return fmt.Errorf("unknown private kernel %q", name)
	}
	if err != nil {
		return err
	}
	if !info.IsDir() || !isPrivateDir(a.paths.jupyter()) || !isPrivateDir(a.paths.jupyter("kernels")) {
		return fmt.Errorf("kernel registration is outside the private directory: %s", target)
	}
	stage, err := os.MkdirTemp(a.paths.jupyter(), ".remove-kernel-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	if err := os.Rename(target, filepath.Join(stage, name)); err != nil {
		return err
	}
	fmt.Fprintf(a.out, "Removed private kernel %s.\n", name)
	return nil
}

func (a app) addKernel(ctx context.Context, name, python, display string, replace bool) error {
	specs, err := a.kernels(ctx)
	if err != nil {
		return err
	}
	for _, spec := range specs {
		if spec.Name == name && !replace {
			return fmt.Errorf("kernel %q already exists at %s. Use --replace for a private override", name, spec.Directory)
		}
	}
	// Keep the venv path intact so its Python keeps the project's sys.prefix.
	python, err = expandPath(python)
	if err != nil {
		return err
	}
	if err := unix.Access(python, unix.X_OK); err != nil {
		return fmt.Errorf("project Python is unavailable at %s: %w", python, err)
	}
	if err := exec.CommandContext(ctx, python, "-B", "-c", "import ipykernel").Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("ipykernel is unavailable in %s. Install it in the project environment with uv add --dev ipykernel", python)
	}
	if display == "" {
		display = "Python (" + name + ")"
	}
	for _, directory := range []string{a.paths.jupyter(), a.paths.jupyter("kernels")} {
		if err := privateDir(directory); err != nil {
			return err
		}
	}
	stage, err := os.MkdirTemp(a.paths.jupyter(), ".add-kernel-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	cmd := exec.CommandContext(ctx, python, "-B", "-m", "ipykernel", "install",
		"--prefix", stage, "--name", name, "--display-name", display)
	cmd.Env, cmd.Stdout, cmd.Stderr = a.paths.jupyterEnv(), io.Discard, a.err
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("create kernel registration: %w", err)
	}
	prepared := filepath.Join(stage, "share", "jupyter", "kernels", name)
	target := a.paths.jupyter("kernels", name)
	info, err := os.Lstat(target)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		err = os.Rename(prepared, target)
	case err != nil:
		return err
	case !replace || !info.IsDir():
		return fmt.Errorf("private registration already exists at %s", target)
	default:
		err = swapDirectories(prepared, target)
	}
	if err != nil {
		return fmt.Errorf("install private kernel: %w", err)
	}
	fmt.Fprintf(a.out, "Installed private kernel %s at %s\n", name, target)
	return nil
}
