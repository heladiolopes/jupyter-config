package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	starting = "starting"
	running  = "running"
	stopping = "stopping"
	stopped  = "stopped"

	startTimeout = 45 * time.Second
	pollInterval = 100 * time.Millisecond
)

type session struct {
	Name       string           `json:"name"`
	Root       string           `json:"root"`
	Port       int              `json:"port"`
	Token      string           `json:"token,omitempty"`
	Phase      string           `json:"phase"`
	Generation string           `json:"generation,omitempty"`
	Runtime    string           `json:"runtime,omitempty"`
	Started    time.Time        `json:"started"`
	Server     processSession   `json:"server"`
	Kernels    []processSession `json:"kernels,omitempty"`
}

type sessionStore struct{ root string }

func (s sessionStore) dir(name string) string {
	return filepath.Join(s.root, "sessions", name)
}

func (s sessionStore) log(name string) string {
	return filepath.Join(s.dir(name), "server.log")
}

func (s sessionStore) update(action func() error) error {
	return withLock(filepath.Join(s.root, "lifecycle.lock"), action)
}

func (s sessionStore) read(name string) (*session, error) {
	if err := validateName(name); err != nil {
		return nil, err
	}
	file := filepath.Join(s.dir(name), "session.json")
	data, err := os.ReadFile(file)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var meta session
	if err := json.Unmarshal(data, &meta); err != nil {
		return nil, fmt.Errorf("read %s: %w", file, err)
	}
	if meta.Name != name || !filepath.IsAbs(meta.Root) || !validPort(meta.Port) {
		return nil, fmt.Errorf("invalid session metadata in %s", file)
	}
	switch meta.Phase {
	case starting, running, stopping, stopped:
	default:
		return nil, fmt.Errorf("invalid session phase in %s", file)
	}
	return &meta, nil
}

func (s sessionStore) write(meta *session) error {
	dir := s.dir(meta.Name)
	if err := privateDir(dir); err != nil {
		return err
	}
	data, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return err
	}
	return writeFile(filepath.Join(dir, "session.json"), append(data, '\n'), true)
}

// token is called under the lifecycle lock before replacing session metadata.
func (s sessionStore) token(name, root string) (string, error) {
	previous, err := s.read(name)
	if err != nil {
		return "", err
	}
	if previous != nil && previous.Token != "" && sameRoot(previous.Root, root) {
		return previous.Token, nil
	}
	return newSecret(32)
}

func (s sessionStore) all() ([]*session, error) {
	entries, err := os.ReadDir(filepath.Join(s.root, "sessions"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var all []*session
	for _, entry := range entries {
		if !entry.IsDir() || validateName(entry.Name()) != nil {
			continue
		}
		meta, err := s.read(entry.Name())
		if err != nil {
			return nil, err
		}
		if meta != nil {
			all = append(all, meta)
		}
	}
	return all, nil
}

func (m *session) alive() (bool, error) {
	for _, group := range m.groups() {
		if alive, err := group.alive(); err != nil || alive {
			return alive, err
		}
	}
	return false, nil
}

func (m *session) groups() []processSession {
	// Signal kernels first since a server exit can initiate kernel shutdown.
	return append(slices.Clone(m.Kernels), m.Server)
}

func (m *session) signal(sig unix.Signal) error {
	var result error
	for _, group := range m.groups() {
		result = errors.Join(result, group.signal(sig))
	}
	return result
}

func canonicalRoot(path string) (string, error) {
	if path == "" {
		current, err := os.Getwd()
		if err != nil {
			return "", err
		}
		path = current
	}
	absolute, err := expandPath(path)
	if err != nil {
		return "", err
	}
	root, err := filepath.EvalSymlinks(absolute)
	if err != nil {
		return "", fmt.Errorf("project root %s: %w", absolute, err)
	}
	info, err := os.Stat(root)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", fmt.Errorf("project root is not a directory: %s", root)
	}
	return root, nil
}

func deriveName(root string) string {
	if root == string(filepath.Separator) {
		return "root"
	}
	var name strings.Builder
	for _, char := range strings.ToLower(filepath.Base(root)) {
		if name.Len() == 64 {
			break
		}
		if validNameChar(char) {
			name.WriteRune(char)
		} else {
			name.WriteByte('-')
		}
	}
	result := strings.Trim(name.String(), ".-")
	if result == "" {
		return "project"
	}
	return result
}

func validNameChar(char rune) bool {
	return char >= 'a' && char <= 'z' || char >= '0' && char <= '9' ||
		char == '-' || char == '_' || char == '.'
}

func validateName(name string) error {
	if name == "" || len(name) > 64 || name == "." || name == ".." ||
		strings.IndexFunc(name, func(char rune) bool { return !validNameChar(char) }) >= 0 {
		return fmt.Errorf("invalid name %q. Use up to 64 lowercase ASCII letters, digits, dots, underscores, or hyphens", name)
	}
	return nil
}

func sameRoot(left, right string) bool {
	if left == right {
		return true
	}
	leftInfo, leftErr := os.Stat(left)
	rightInfo, rightErr := os.Stat(right)
	return leftErr == nil && rightErr == nil && os.SameFile(leftInfo, rightInfo)
}

// Lookup by exact project path so equal directory names cannot accidentally
// select another project's session.
func byRoot(all []*session, root string) *session {
	var latest *session
	for _, meta := range all {
		if !sameRoot(meta.Root, root) {
			continue
		}
		if latest == nil || meta.Started.After(latest.Started) {
			latest = meta
		}
	}
	return latest
}

func (s sessionStore) selectSession(name, root string) (*session, error) {
	if name != "" {
		return s.read(name)
	}
	all, err := s.all()
	return byRoot(all, root), err
}

func validPort(port int) bool {
	return port >= 1 && port <= 65535
}

func (m *session) address() string {
	return "http://" + net.JoinHostPort("127.0.0.1", strconv.Itoa(m.Port))
}

func (m *session) printURL(output io.Writer) {
	fmt.Fprintf(output, "%s/lab?token=%s\nRoot: %s\n", m.address(), m.Token, m.Root)
}

var loopbackClient = &http.Client{
	Transport:     &http.Transport{},
	Timeout:       2 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func (m *session) request(ctx context.Context, method, endpoint string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, m.address()+endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "token "+m.Token)
	return loopbackClient.Do(req)
}

func (m *session) ready(ctx context.Context) bool {
	// The wrapper can be alive while its gated child is still starting.
	alive, err := matches(m.Server.Child)
	if err != nil || !alive || !m.hasServerInfo() {
		return false
	}
	response, err := m.request(ctx, http.MethodGet, "/api/kernelspecs")
	if err != nil {
		return false
	}
	defer response.Body.Close()
	return kernelspecsResponse(response)
}

func kernelspecsResponse(response *http.Response) bool {
	var body struct {
		Specs map[string]json.RawMessage `json:"kernelspecs"`
	}
	return response.StatusCode == http.StatusOK &&
		json.NewDecoder(io.LimitReader(response.Body, 4<<20)).Decode(&body) == nil && body.Specs != nil
}

func (m *session) hasServerInfo() bool {
	if m.Token == "" || m.Runtime == "" {
		return false
	}
	file := filepath.Join(m.Runtime, fmt.Sprintf("jpserver-%d.json", m.Server.Child.PID))
	data, err := os.ReadFile(file)
	if err != nil {
		return false
	}
	var info struct {
		PID   int    `json:"pid"`
		Port  int    `json:"port"`
		Token string `json:"token"`
	}
	return json.Unmarshal(data, &info) == nil &&
		info.PID == m.Server.Child.PID && info.Port == m.Port && info.Token == m.Token
}

func newSecret(size int) (string, error) {
	bytes := make([]byte, size)
	if _, err := rand.Read(bytes); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(bytes), nil
}

func availablePort(all []*session, requested int) (int, error) {
	first, last := 8888, 65535
	if requested != 0 {
		first, last = requested, requested
	}
	reserved := make(map[int]bool)
	for _, meta := range all {
		if alive, err := meta.Server.alive(); err != nil {
			return 0, err
		} else if alive {
			reserved[meta.Port] = true
		}
	}
	for port := first; port <= last; port++ {
		if reserved[port] {
			continue
		}
		listener, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
		if err == nil {
			listener.Close()
			return port, nil
		}
		if !errors.Is(err, unix.EADDRINUSE) && !errors.Is(err, unix.EACCES) {
			return 0, err
		}
	}
	if requested != 0 {
		return 0, fmt.Errorf("port %d is unavailable on 127.0.0.1", requested)
	}
	return 0, errors.New("no available loopback port starting at 8888")
}

type launchOptions struct {
	name      string
	root      string
	port      int
	replacing string
}

func (a app) reserve(options launchOptions) (*session, bool, error) {
	var result *session
	var launched bool
	err := withLock(filepath.Join(a.paths.state, "app.lock"), func() error {
		return a.store.update(func() error {
			all, err := a.store.all()
			if err != nil {
				return err
			}
			name := options.name
			old := byRoot(all, options.root)
			if name == "" {
				name = deriveName(options.root)
				if old != nil {
					name = old.Name
				}
			}
			for _, meta := range all {
				sameProject := sameRoot(meta.Root, options.root)
				if meta.Name != name && !sameProject {
					continue
				}
				alive, err := meta.alive()
				if err != nil {
					return err
				}
				if meta.Name == name && !sameProject &&
					(options.replacing != meta.Root || alive || meta.Phase != stopped) {
					return fmt.Errorf("session name %q belongs to %s. Use --session with a different name", name, meta.Root)
				}
				if !alive {
					if meta.Name == name && meta.Phase != stopped {
						if err := a.removeRuntime(meta); err != nil {
							return err
						}
					}
					continue
				}
				if meta.Name != name {
					return fmt.Errorf("project %s already has session %q", options.root, meta.Name)
				}
				if meta.Phase == stopping {
					return fmt.Errorf("session %q is stopping", name)
				}
				if options.port != 0 && options.port != meta.Port {
					return fmt.Errorf("session %q already uses port %d. Use jlab restart to change it", name, meta.Port)
				}
				if serverAlive, err := meta.Server.alive(); err != nil {
					return err
				} else if !serverAlive {
					return fmt.Errorf("session %q has local kernel processes remaining. Run jlab stop --session %s", name, name)
				}
				result = meta
				return nil
			}
			port, err := availablePort(all, options.port)
			if err != nil {
				return err
			}
			result, err = a.launch(name, options.root, port)
			launched = err == nil
			return err
		})
	})
	return result, launched, err
}

// launch runs under the state lock. The wrapper cannot release its child until
// this reservation, including the wrapper's identity, is visible.
func (a app) launch(name, root string, port int) (*session, error) {
	python, err := a.paths.python()
	if err != nil {
		return nil, err
	}
	bridge, err := a.paths.bridge()
	if err != nil {
		return nil, err
	}
	token, err := a.store.token(name, root)
	if err != nil {
		return nil, err
	}
	generation, err := newSecret(12)
	if err != nil {
		return nil, err
	}
	if err := privateDir(a.paths.runtime); err != nil {
		return nil, err
	}
	workspaces := filepath.Join(a.store.dir(name), "workspaces")
	if err := privateDir(workspaces); err != nil {
		return nil, err
	}
	meta := &session{
		Name: name, Root: root, Port: port, Token: token, Generation: generation,
		Phase: starting, Started: time.Now(),
		Runtime: filepath.Join(a.paths.runtime, name+"-"+generation),
	}
	if err := privateDir(meta.Runtime); err != nil {
		return nil, err
	}
	success := false
	defer func() {
		if !success {
			os.RemoveAll(meta.Runtime)
		}
	}()
	log, err := os.OpenFile(a.store.log(name), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	defer log.Close()
	if _, err := fmt.Fprintf(log, "\n--- Starting %s root=%s port=%d ---\n", meta.Started.Format(time.RFC3339), root, port); err != nil {
		return nil, err
	}
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(self, "__run", a.store.root, name, generation, "server",
		python, "-B", bridge, "serve", self, a.store.root, name, generation,
		"--no-browser", "--ServerApp.ip=127.0.0.1", "--ServerApp.port="+strconv.Itoa(port),
		"--ServerApp.port_retries=0", "--ServerApp.root_dir="+root,
	)
	cmd.Dir, cmd.Stdout, cmd.Stderr = root, log, log
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	cmd.Env = overrideEnv(a.paths.jupyterEnv(), map[string]string{
		"JUPYTERLAB_WORKSPACES_DIR": workspaces,
		"JUPYTER_RUNTIME_DIR":       meta.Runtime,
		"JUPYTER_TOKEN":             token,
	})
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	go cmd.Wait()
	meta.Server.Leader, err = processInfo(cmd.Process.Pid)
	if err == nil {
		err = a.store.write(meta)
	}
	if err != nil {
		// This PID is our gated child and no server workload has started.
		_ = cmd.Process.Kill()
		return nil, err
	}
	success = true
	return meta, nil
}

func (a app) awaitStart(ctx context.Context, reserved *session, launched bool) error {
	if reserved.Phase == starting {
		deadline := reserved.Started.Add(startTimeout)
		if time.Until(deadline) <= 0 {
			// The original CLI may have exited while the server kept starting.
			deadline = time.Now().Add(2 * time.Second)
		}
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, deadline)
		defer cancel()
	}
	meta, err := a.waitReady(ctx, reserved)
	if err == nil {
		if !launched {
			fmt.Fprintf(a.out, "JupyterLab session %q is already running.\n", meta.Name)
		}
		meta.printURL(a.out)
		return nil
	}
	if launched {
		_, stopErr := a.stop(reserved.Name, reserved.Generation, true)
		err = errors.Join(err, stopErr)
	}
	return err
}

func (a app) waitReady(ctx context.Context, expected *session) (*session, error) {
	for {
		meta, err := a.store.read(expected.Name)
		if err != nil {
			return nil, err
		}
		if meta == nil || meta.Generation != expected.Generation || meta.Phase == stopping || meta.Phase == stopped {
			return nil, fmt.Errorf("startup canceled for session %q", expected.Name)
		}
		alive, err := meta.Server.alive()
		if err != nil {
			return nil, err
		}
		if !alive {
			return nil, fmt.Errorf("Startup failed for session %q. See %s", meta.Name, a.store.log(meta.Name))
		}
		if meta.ready(ctx) {
			if err := a.markRunning(meta); err != nil {
				return nil, err
			}
			return meta, nil
		}
		if expected.Phase == running {
			return nil, fmt.Errorf("session %q is unhealthy. See %s or run jlab restart", meta.Name, a.store.log(meta.Name))
		}
		if err := pause(ctx, pollInterval); err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return nil, fmt.Errorf("startup timed out for session %q. See %s", meta.Name, a.store.log(meta.Name))
			}
			return nil, err
		}
	}
}

func (a app) markRunning(expected *session) error {
	return a.store.update(func() error {
		meta, err := a.store.read(expected.Name)
		if err != nil {
			return err
		}
		if meta == nil || meta.Generation != expected.Generation || meta.Phase == stopping || meta.Phase == stopped {
			return fmt.Errorf("session %q is stopping or has stopped", expected.Name)
		}
		if meta.Phase == running {
			return nil
		}
		meta.Phase = running
		return a.store.write(meta)
	})
}

func pause(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
