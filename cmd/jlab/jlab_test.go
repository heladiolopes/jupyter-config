package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestMain(m *testing.M) {
	if os.Getenv("JLAB_TEST_SUBPROCESS") == "1" {
		main()
		return
	}
	os.Exit(m.Run())
}

func testPaths(t *testing.T) paths {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	for _, key := range []string{
		"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME",
		"XDG_RUNTIME_DIR", "JUPYTER_CONFIG_PATH", "JUPYTER_PATH", "JUPYTER_DATA_DIR",
	} {
		t.Setenv(key, "")
	}
	p, err := resolvePaths()
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func testBinary(t *testing.T, cwd string, args ...string) *exec.Cmd {
	t.Helper()
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Env = overrideEnv(os.Environ(), map[string]string{"JLAB_TEST_SUBPROCESS": "1"})
	cmd.Dir = cwd
	return cmd
}

func testCLI(t *testing.T, cwd string, success bool, args ...string) string {
	t.Helper()
	data, err := testBinary(t, cwd, args...).CombinedOutput()
	if (err == nil) != success {
		t.Fatalf("jlab %v: %v\n%s", args, err, data)
	}
	return string(data)
}

func mustMkdir(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(path, 0o700); err != nil {
		t.Fatal(err)
	}
}

func mustWrite(t *testing.T, path, data string, mode os.FileMode) {
	t.Helper()
	mustMkdir(t, filepath.Dir(path))
	if err := os.WriteFile(path, []byte(data), mode); err != nil {
		t.Fatal(err)
	}
}

func mustRead(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestDirectoriesAndImport(t *testing.T) {
	defaults := testPaths(t)
	home := os.Getenv("HOME")
	if defaults.config != filepath.Join(home, ".config/jlab") ||
		defaults.data != filepath.Join(home, ".local/share/jlab") ||
		defaults.state != filepath.Join(home, ".local/state/jlab") ||
		defaults.cache != filepath.Join(home, ".cache/jlab") ||
		defaults.runtime != filepath.Join(defaults.state, "runtime") {
		t.Fatalf("unexpected defaults: %+v", defaults)
	}

	overrides := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(overrides, "unused"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(overrides, "data"))
	t.Setenv("XDG_STATE_HOME", "relative")
	t.Setenv("XDG_CACHE_HOME", filepath.Join(overrides, "cache"))
	t.Setenv("XDG_RUNTIME_DIR", filepath.Join(overrides, "runtime"))
	p, err := resolvePaths()
	if err != nil {
		t.Fatal(err)
	}
	if p.config != defaults.config || p.state != defaults.state || p.runtime != defaults.runtime ||
		p.data != filepath.Join(overrides, "data/jlab") || p.cache != filepath.Join(overrides, "cache/jlab") {
		t.Fatalf("unexpected overrides: %+v", p)
	}
	mustMkdir(t, filepath.Join(overrides, "runtime"))
	if current, err := resolvePaths(); err != nil || current.runtime != filepath.Join(overrides, "runtime/jlab") {
		t.Fatalf("private runtime ignored: %+v, %v", current, err)
	}

	tools, checkout := t.TempDir(), t.TempDir()
	t.Setenv("PATH", tools+string(os.PathListSeparator)+os.Getenv("PATH"))
	mustWrite(t, filepath.Join(tools, "uv"), `#!/bin/sh
printf '%s\n' "$@" "$UV_PROJECT_ENVIRONMENT" "$UV_PYTHON_INSTALL_DIR" "$UV_CACHE_DIR"
`, 0o700)
	mustWrite(t, filepath.Join(checkout, "config/jupyter_server_config.py"), "# custom", 0o600)
	mustWrite(t, filepath.Join(checkout, "config/lab/user-settings/custom.json"), "custom setting", 0o600)
	mustWrite(t, filepath.Join(checkout, "pyproject.toml"), "# manifest", 0o600)
	mustWrite(t, filepath.Join(checkout, "uv.lock"), "# lockfile", 0o600)
	mustWrite(t, filepath.Join(checkout, ".state/share/jupyter/kernels/old/kernel.json"), "old kernel", 0o600)
	mustWrite(t, filepath.Join(checkout, ".state/server.json"), "legacy state", 0o600)
	output := testCLI(t, home, true, "init", "--from", checkout)
	for _, expected := range []string{p.app("venv"), p.app("python"), filepath.Join(p.cache, "uv"), "--locked"} {
		if !strings.Contains(output, expected) {
			t.Errorf("uv invocation missing %q: %s", expected, output)
		}
	}
	for path, expected := range map[string]string{
		filepath.Join(p.config, ".python-version"):               "3.14\n",
		filepath.Join(p.config, "jupyter_server_config.py"):      "# custom",
		filepath.Join(p.config, "lab/user-settings/custom.json"): "custom setting",
		filepath.Join(p.config, "pyproject.toml"):                "# manifest",
		filepath.Join(p.config, "uv.lock"):                       "# lockfile",
		p.jupyter("kernels", "old", "kernel.json"):               "old kernel",
	} {
		if got := mustRead(t, path); got != expected {
			t.Errorf("%s contains %q, want %q", path, got, expected)
		}
	}
	if _, err := os.Stat(filepath.Join(p.config, "lab/user-settings/@jupyterlab/shortcuts-extension/shortcuts.jupyterlab-settings")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(p.state, "server.json")); !os.IsNotExist(err) {
		t.Fatalf("legacy runtime was imported: %v", err)
	}
	theme := filepath.Join(p.config, "lab/user-settings/@jupyterlab/apputils-extension/themes.jupyterlab-settings")
	if !strings.Contains(mustRead(t, theme), `"theme": "Material Deep Ocean"`) {
		t.Fatal("missing default Deep Ocean theme")
	}
	const preference = `{"theme":"JupyterLab Dark"}`
	mustWrite(t, theme, preference, 0o600)
	extensions := []string{"jlab-vim-editing", "jlab-gui-hints", "jlab-theme-deep-ocean"}
	checkExtension := func(name string) string {
		t.Helper()
		extension := p.jupyter("labextensions", name)
		var manifest struct {
			JupyterLab struct {
				Build struct {
					Load string `json:"load"`
				} `json:"_build"`
			} `json:"jupyterlab"`
		}
		err := json.Unmarshal([]byte(mustRead(t, filepath.Join(extension, "package.json"))), &manifest)
		if err != nil {
			t.Fatal(err)
		}
		entry := manifest.JupyterLab.Build.Load
		if !strings.HasPrefix(entry, "static/remoteEntry.") || entry == "static/remoteEntry.js" {
			t.Fatalf("expected a versioned extension entrypoint, got %q", entry)
		}
		if _, err := os.Stat(filepath.Join(extension, entry)); err != nil {
			t.Fatal(err)
		}
		return filepath.Join(extension, "static", "obsolete.js")
	}
	for _, name := range extensions {
		mustWrite(t, checkExtension(name), "// previous extension bundle", 0o600)
	}
	mustWrite(t, filepath.Join(p.config, "lab/user-settings/custom.json"), "new setting", 0o600)
	pin := filepath.Join(p.config, ".python-version")
	mustWrite(t, pin, "3.12\n", 0o600)
	testCLI(t, home, true, "init", "--from", checkout)
	for _, name := range extensions {
		if _, err := os.Stat(checkExtension(name)); !os.IsNotExist(err) {
			t.Fatalf("obsolete %s asset survived the update: %v", name, err)
		}
	}
	if got := mustRead(t, theme); got != preference {
		t.Fatalf("existing theme changed to %q", got)
	}
	css := p.jupyter("labextensions", "jlab-theme-deep-ocean", "themes", "jlab-theme-deep-ocean", "index.css")
	if !strings.Contains(mustRead(t, css), "--jp-layout-color0") {
		t.Fatal("missing Deep Ocean stylesheet")
	}
	if got := mustRead(t, filepath.Join(p.config, "lab/user-settings/custom.json")); got != "new setting" {
		t.Fatalf("reinitialization changed settings: %q", got)
	}
	if got := mustRead(t, pin); got != "3.12\n" {
		t.Fatalf("reinitialization changed the Python pin: %q", got)
	}
}

func TestInitRepairsLabStaticLinks(t *testing.T) {
	p := testPaths(t)
	home := os.Getenv("HOME")
	tools := t.TempDir()
	t.Setenv("PATH", tools+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("UV_LINK_MODE", "symlink")
	t.Setenv("JLAB_TEST_REPAIR_STATIC", "1")
	mustWrite(t, filepath.Join(tools, "uv"), `#!/bin/sh
set -eu
printf '%s\n' "$@"
case " $* " in
    *' --link-mode copy '*) ;;
    *) exit 1 ;;
esac
case " $* " in
    *' --reinstall-package jupyterlab '*)
        if [ "$JLAB_TEST_REPAIR_STATIC" = 1 ]; then
            asset="$UV_PROJECT_ENVIRONMENT/share/jupyter/lab/static/main.test.js"
            rm "$asset"
            printf 'bundle' > "$asset"
        fi
        ;;
esac
`, 0o700)

	const reinstall = "--reinstall-package\njupyterlab\n"
	if output := testCLI(t, home, true, "init"); strings.Contains(output, reinstall) {
		t.Fatalf("fresh init requested reinstall: %s", output)
	}

	// A symlinked venv parent must still allow links within the static root.
	venv := t.TempDir()
	if err := os.Symlink(venv, p.app("venv")); err != nil {
		t.Fatal(err)
	}
	static := filepath.Join(venv, "share", "jupyter", "lab", "static")
	asset := filepath.Join(static, "main.test.js")
	local := filepath.Join(static, "bundle.js")
	mustWrite(t, local, "bundle", 0o600)
	testDistribution(t, p, "jupyterlab", p.app("venv", "share", "jupyter", "lab", "static", "main.test.js"))
	if err := os.Symlink(local, asset); err != nil {
		t.Fatal(err)
	}
	if output := testCLI(t, home, true, "init"); strings.Contains(output, reinstall) {
		t.Fatalf("init requested reinstall for an in-tree link: %s", output)
	}

	external := filepath.Join(static+"-cache", "bundle.js")
	mustWrite(t, external, "bundle", 0o600)
	for _, target := range []string{external, filepath.Join(static, "missing.js")} {
		if err := os.Remove(asset); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, asset); err != nil {
			t.Fatal(err)
		}
		if output := testCLI(t, home, true, "init"); !strings.Contains(output, reinstall) {
			t.Fatalf("init did not request reinstall for %s: %s", target, output)
		}
		if info, err := os.Lstat(asset); err != nil || !info.Mode().IsRegular() {
			t.Fatalf("reinstall did not produce a regular bundle: %v, %v", info, err)
		}
		if output := testCLI(t, home, true, "init"); strings.Contains(output, reinstall) {
			t.Fatalf("healthy init requested reinstall: %s", output)
		}
	}

	if err := os.Remove(asset); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(external, asset); err != nil {
		t.Fatal(err)
	}
	t.Setenv("JLAB_TEST_REPAIR_STATIC", "0")
	output := testCLI(t, home, false, "init")
	if !strings.Contains(output, "still has a dangling or out-of-tree symlink after reinstall") {
		t.Fatalf("init did not report the failed repair: %s", output)
	}
}

func TestStopIgnoresReusedPID(t *testing.T) {
	p := testPaths(t)
	store := sessionStore{root: p.state}
	mustMkdir(t, p.state)
	process, err := processInfo(os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	process.Stamp += "-other-process"
	project := t.TempDir()
	meta := &session{
		Name: "stale", Root: project, Port: 8888, Phase: running, Generation: "previous", Token: "saved",
		Server: processSession{Leader: process},
	}
	if err := store.write(meta); err != nil {
		t.Fatal(err)
	}
	testCLI(t, project, true, "stop", "--force", "--session", "stale")
	if current, err := store.read("stale"); err != nil || current.Phase != stopped {
		t.Fatalf("stale metadata not cleared: %+v, %v", current, err)
	} else if current.Token != "saved" || current.Generation != "" || current.Runtime != "" {
		t.Fatal("stop must preserve the token while clearing runtime state")
	}
}

func integrationEnv(t *testing.T) paths {
	t.Helper()
	p := testPaths(t)
	t.Setenv("XDG_RUNTIME_DIR", t.TempDir())
	resolved, err := resolvePaths()
	if err != nil {
		t.Fatal(err)
	}
	p.runtime = resolved.runtime
	if python := os.Getenv("JLAB_TEST_PYTHON"); python != "" {
		python, err := filepath.Abs(python)
		if err != nil {
			t.Fatal(err)
		}
		if err := p.seed(); err != nil {
			t.Fatal(err)
		}
		mustMkdir(t, p.app())
		venv := filepath.Dir(filepath.Dir(python))
		if err := os.Symlink(venv, p.app("venv")); err != nil {
			t.Fatal(err)
		}
	} else {
		testCLI(t, t.TempDir(), true, "init")
		if err := os.RemoveAll(p.cache); err != nil {
			t.Fatal(err)
		}
	}
	return p
}

func readSession(t *testing.T, store sessionStore, name string) *session {
	t.Helper()
	meta, err := store.read(name)
	if err != nil || meta == nil {
		t.Fatalf("read session %q: %v", name, err)
	}
	return meta
}

func testAPI(t *testing.T, meta *session, method, path, payload string) []byte {
	t.Helper()
	req, err := http.NewRequest(method, meta.address()+path, strings.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "token "+meta.Token)
	req.Header.Set("Content-Type", "application/json")
	response, err := loopbackClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil || response.StatusCode >= 300 || (method == http.MethodGet && response.StatusCode != http.StatusOK) {
		t.Fatalf("%s %s: %v %s\n%s", method, path, err, response.Status, body)
	}
	return body
}

func startBusyKernel(t *testing.T, python string, meta *session) {
	t.Helper()
	data := testAPI(t, meta, "POST", "/api/kernels", `{"name":"global-test"}`)
	var kernel struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(data, &kernel); err != nil || kernel.ID == "" {
		t.Fatalf("invalid kernel response: %v %s", err, data)
	}
	connection := filepath.Join(meta.Runtime, "kernel-"+kernel.ID+".json")
	progress := filepath.Join(meta.Runtime, "executing")
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, python, "-B", "-c", `
import pathlib
import sys
import time
from jupyter_client import BlockingKernelClient

client = BlockingKernelClient(connection_file=sys.argv[1])
client.load_connection_file()
client.start_channels()
client.wait_for_ready(timeout=15)
client.execute(
    "import pathlib, time; "
    f"pathlib.Path({sys.argv[2]!r}).touch(); "
    "time.sleep(60)"
)
deadline = time.monotonic() + 5
while not pathlib.Path(sys.argv[2]).exists() and time.monotonic() < deadline:
    time.sleep(0.1)
assert pathlib.Path(sys.argv[2]).is_file()
client.stop_channels()
`, connection, progress)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("run a long kernel task: %v\n%s", err, output)
	}
}

func TestJupyterSessions(t *testing.T) {
	if os.Getenv("JLAB_INTEGRATION") == "" {
		t.Skip("set JLAB_INTEGRATION=1 to run live JupyterLab tests")
	}

	p := integrationEnv(t)
	store := sessionStore{root: p.state}
	projects, userData := t.TempDir(), t.TempDir()
	first := filepath.Join(projects, "one", "reports")
	second := filepath.Join(projects, "two", "reports")
	slow := filepath.Join(projects, "slow-start")
	alias := filepath.Join(projects, "alias")
	for _, root := range []string{first, second, slow} {
		mustMkdir(t, root)
	}
	if err := os.Symlink(first, alias); err != nil {
		t.Fatal(err)
	}
	t.Setenv("JUPYTER_DATA_DIR", userData)
	globalSpec := filepath.Join(userData, "kernels", "global-test", "kernel.json")
	python, err := p.python()
	if err != nil {
		t.Fatal(err)
	}
	spec, err := json.Marshal(map[string]any{
		"argv":         []string{python, "-m", "ipykernel_launcher", "-f", "{connection_file}"},
		"display_name": "Global test", "language": "python",
	})
	if err != nil {
		t.Fatal(err)
	}
	mustWrite(t, globalSpec, string(spec), 0o600)
	for _, name := range []string{"reports", "analysis", "slow-start"} {
		t.Cleanup(func() { testCLI(t, projects, true, "stop", "--force", "--session", name) })
	}

	var left, right bytes.Buffer
	one, two := testBinary(t, first, "start"), testBinary(t, first, "start")
	one.Stdout, one.Stderr = &left, &left
	two.Stdout, two.Stderr = &right, &right
	if err := one.Start(); err != nil {
		t.Fatal(err)
	}
	if err := two.Start(); err != nil {
		t.Fatal(err)
	}
	if err := one.Wait(); err != nil {
		t.Fatalf("first startup: %v\n%s", err, &left)
	}
	if err := two.Wait(); err != nil {
		t.Fatalf("second startup: %v\n%s", err, &right)
	}
	if got := strings.Count(left.String()+right.String(), "already running"); got != 1 {
		t.Fatalf("concurrent starts did not converge: %s\n%s", &left, &right)
	}

	firstMeta := readSession(t, store, "reports")
	originalToken := firstMeta.Token
	if originalToken == "" || !strings.Contains(left.String(), "token="+originalToken) ||
		!strings.Contains(right.String(), "token="+originalToken) {
		t.Fatal("concurrent starts did not use the same saved token")
	}
	lab := testAPI(t, firstMeta, "GET", "/lab", "")
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	nativeClient := *loopbackClient
	nativeClient.Jar = jar
	for _, tc := range []struct{ authenticate, externalCharts bool }{
		{true, false}, {false, false}, {false, true},
	} {
		request, err := http.NewRequest(http.MethodGet, firstMeta.address()+"/lab", nil)
		if err != nil {
			t.Fatal(err)
		}
		agent := "JLabDesktop/1 Native"
		if tc.externalCharts {
			agent += " JLabDesktopExternalCharts/1"
		}
		request.Header.Set("User-Agent", agent)
		if tc.authenticate {
			request.Header.Set("Authorization", "token "+originalToken)
		}
		reply, err := nativeClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(reply.Body)
		reply.Body.Close()
		if err != nil || reply.StatusCode != http.StatusOK || bytes.Contains(body, []byte(originalToken)) {
			t.Fatal("managed Jupyter did not serve Lab without a token in its page data")
		}
		policy := strings.Join(reply.Header.Values("Content-Security-Policy"), " ")
		if !strings.Contains(policy, "connect-src 'self' ws://") || !strings.Contains(policy, "'unsafe-eval'") {
			t.Fatal("native Jupyter did not receive the desktop content policy")
		}
		scriptsAllowed := strings.Contains(policy, "script-src-elem 'self' 'unsafe-inline' blob: https://cdn.jsdelivr.net https://cdn.plot.ly")
		dataAllowed := regexp.MustCompile(`connect-src 'self' ws://[^; ]+ https:;`).MatchString(policy)
		if scriptsAllowed != tc.externalCharts || dataAllowed != tc.externalCharts ||
			!strings.Contains(policy, "img-src 'self' data: blob:;") || !strings.Contains(policy, "frame-src 'self' data: blob:;") {
			t.Fatalf("incorrect external chart policy: %s", policy)
		}
	}
	bundle := regexp.MustCompile(`/static/lab/main\.[^"'\s?]+\.js`).Find(lab)
	if len(bundle) == 0 {
		t.Fatal("JupyterLab page did not advertise a main JavaScript bundle")
	}
	if body := testAPI(t, firstMeta, "GET", string(bundle), ""); len(body) == 0 {
		t.Fatal("JupyterLab served an empty main JavaScript bundle")
	}
	testCLI(t, alias, false, "start", "--session", "duplicate")
	testCLI(t, second, false, "start")
	testCLI(t, second, true, "start", "--session", "analysis")
	secondMeta := readSession(t, store, "analysis")
	if secondMeta.Token == "" || secondMeta.Token == originalToken {
		t.Fatal("separate sessions must have different nonempty tokens")
	}
	if firstMeta.Port == secondMeta.Port {
		t.Fatalf("two sessions share port %d", firstMeta.Port)
	}
	testCLI(t, second, true, "status")
	testCLI(t, first, false, "restart", "--root", filepath.Join(projects, "missing"))
	testCLI(t, first, false, "restart", "--port", strconv.Itoa(secondMeta.Port))
	if current := readSession(t, store, "reports"); current.Generation != firstMeta.Generation {
		t.Fatal("invalid restart stopped the original session")
	}

	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	testCLI(t, slow, false, "start", "--port", strconv.Itoa(port))
	listener.Close()

	testCLI(t, first, false, "kernel", "remove", "global-test")
	testCLI(t, first, true, "kernel", "add", "global-test", "--python", python, "--replace", "--display-name", "Private override")
	listing := testCLI(t, first, true, "kernel", "list")
	if !strings.Contains(listing, "Private override") ||
		!strings.Contains(string(testAPI(t, firstMeta, "GET", "/api/kernelspecs", "")), "Private override") {
		t.Fatal("private override missing from CLI or server discovery")
	}
	testCLI(t, first, true, "kernel", "add", "--python", python, "global-test", "--replace", "--display-name", "Replacement")
	if !strings.Contains(testCLI(t, first, true, "kernel", "list"), "Replacement") {
		t.Fatal("private registration was not replaced")
	}
	testCLI(t, first, true, "kernel", "remove", "global-test")
	mustRead(t, globalSpec)

	startBusyKernel(t, python, firstMeta)
	busy := readSession(t, store, "reports")
	testCLI(t, first, true, "stop")
	if alive, err := busy.alive(); err != nil || alive {
		t.Fatalf("busy kernel survived shutdown: %v, %v", alive, err)
	}
	if current := readSession(t, store, "reports"); current.Token != originalToken {
		t.Fatal("stop discarded the saved token")
	}
	if info, err := os.Stat(filepath.Join(store.dir("reports"), "session.json")); err != nil {
		t.Fatal(err)
	} else if info.Mode().Perm() != 0o600 || !isPrivateDir(store.dir("reports")) {
		t.Fatal("session metadata must remain private")
	}
	testCLI(t, alias, true, "start", "--port", strconv.Itoa(firstMeta.Port))
	firstMeta = readSession(t, store, "reports")
	if firstMeta.Token != originalToken || firstMeta.Generation == busy.Generation {
		t.Fatal("stop/start must preserve the token and refresh the generation")
	}
	testAPI(t, firstMeta, "GET", "/api/status", "")

	workspaces := filepath.Join(store.dir("reports"), "workspaces", "sentinel")
	mustWrite(t, workspaces, "saved", 0o600)
	listener, err = net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	restartPort := listener.Addr().(*net.TCPAddr).Port
	listener.Close()
	previousGeneration := firstMeta.Generation
	testCLI(t, first, true, "restart", "--port", strconv.Itoa(restartPort))
	firstMeta = readSession(t, store, "reports")
	if firstMeta.Token != originalToken || firstMeta.Generation == previousGeneration || firstMeta.Port != restartPort {
		t.Fatal("restart with a new port must preserve the token and refresh the generation")
	}
	if mustRead(t, workspaces) != "saved" {
		t.Fatal("workspace did not survive restart")
	}
	testAPI(t, firstMeta, "POST", "/api/kernels", `{"name":"global-test"}`)
	busy = readSession(t, store, "reports")
	if len(busy.Kernels) != 1 {
		t.Fatalf("kernel process is not tracked: %+v", busy.Kernels)
	}
	// Simulate a server stuck in a long callback and a kernel that cannot
	// respond to shutdown or SIGTERM. The CLI must escalate independently.
	for _, pid := range []int{busy.Server.Child.PID, busy.Kernels[0].Child.PID} {
		if err := unix.Kill(pid, unix.SIGSTOP); err != nil {
			t.Fatal(err)
		}
	}
	testCLI(t, first, true, "stop")
	if alive, err := busy.alive(); err != nil || alive {
		t.Fatalf("stalled processes survived shutdown: %v, %v", alive, err)
	}
	if current := readSession(t, store, "reports"); current.Token != originalToken {
		t.Fatal("escalated shutdown discarded the saved token")
	}
	rotatedPort, err := availablePort(nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	testCLI(t, first, true, "restart", "--root", t.TempDir(), "--port", strconv.Itoa(rotatedPort))
	rotated := readSession(t, store, "reports")
	if rotated.Token == "" || rotated.Token == originalToken {
		t.Fatal("changing the project root must rotate the token")
	}
	testAPI(t, rotated, "GET", "/api/status", "")
	oldCredential := *rotated
	oldCredential.Token = originalToken
	response, err := oldCredential.request(context.Background(), "GET", "/api/status")
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode >= 200 && response.StatusCode < 300 {
		t.Fatal("the previous project's token still authenticates")
	}
	testCLI(t, second, true, "status")

	secondMeta = readSession(t, store, "analysis")
	testAPI(t, secondMeta, "POST", "/api/kernels", `{"name":"global-test"}`)
	orphan := readSession(t, store, "analysis")
	if len(orphan.Kernels) != 1 {
		t.Fatalf("kernel process is not tracked: %+v", orphan.Kernels)
	}
	if err := unix.Kill(orphan.Kernels[0].Child.PID, unix.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	if err := unix.Kill(orphan.Server.Child.PID, unix.SIGKILL); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(orphan.Runtime); err != nil {
		t.Fatal(err)
	}
	testCLI(t, second, true, "stop", "--force")
	if alive, err := orphan.alive(); err != nil || alive {
		t.Fatalf("orphaned processes survived shutdown: %v, %v", alive, err)
	}
	if current := readSession(t, store, "analysis"); current.Token != orphan.Token {
		t.Fatal("forced shutdown discarded the saved token")
	}
	testCLI(t, second, true, "start")
	beforeCrash := readSession(t, store, "analysis")
	if beforeCrash.Token != orphan.Token {
		t.Fatal("start after forced shutdown changed the token")
	}
	if err := unix.Kill(beforeCrash.Server.Child.PID, unix.SIGKILL); err != nil {
		t.Fatal(err)
	}
	if gone, err := waitGone(beforeCrash, killWait); err != nil || !gone {
		t.Fatalf("crashed server did not exit: %v", err)
	}
	testCLI(t, second, true, "start")
	afterCrash := readSession(t, store, "analysis")
	if afterCrash.Token != beforeCrash.Token || afterCrash.Generation == beforeCrash.Generation {
		t.Fatal("crash recovery must preserve the token and refresh the generation")
	}
	testAPI(t, afterCrash, "GET", "/api/status", "")

	configFile := filepath.Join(p.config, "jupyter_server_config.py")
	config := mustRead(t, configFile)
	mustWrite(t, configFile, config+"\nif Path.cwd().name == 'slow-start':\n    import time\n    time.sleep(30)\n", 0o600)
	pending := testBinary(t, slow, "start")
	var pendingOutput bytes.Buffer
	pending.Stdout, pending.Stderr = &pendingOutput, &pendingOutput
	if err := pending.Start(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(10 * time.Second)
	var pendingToken string
	for {
		if meta, err := store.read("slow-start"); err != nil {
			t.Fatal(err)
		} else if meta != nil && meta.Server.Child.PID != 0 {
			pendingToken = meta.Token
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("slow session did not start")
		}
		time.Sleep(pollInterval)
	}
	testCLI(t, slow, true, "stop", "--force")
	if err := pending.Wait(); err == nil ||
		!strings.Contains(pendingOutput.String(), "startup canceled") {
		t.Fatalf("startup was not canceled: %v\n%s", err, pendingOutput.String())
	}
	failed := readSession(t, store, "slow-start")
	if failed.Token == "" || failed.Token != pendingToken || failed.Phase != stopped {
		t.Fatal("canceled startup must retain its saved token")
	}
	mustWrite(t, configFile, config, 0o600)
	testCLI(t, slow, true, "start")
	if recovered := readSession(t, store, "slow-start"); recovered.Token != failed.Token {
		t.Fatal("startup recovery did not reuse the saved token")
	}
}
