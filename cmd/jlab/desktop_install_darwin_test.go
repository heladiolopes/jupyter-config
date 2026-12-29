//go:build darwin && cgo

package main

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/heladiolopes/jupyter-config/desktop/charts"
)

func nativeTestBinary(t *testing.T) string {
	t.Helper()
	binary := os.Getenv("JLAB_NATIVE_TEST_BINARY")
	if binary == "" {
		t.Skip("set JLAB_NATIVE_TEST_BINARY to the installed launcher on a graphical Mac")
	}
	return binary
}

func startNativeTest(t *testing.T, home string, args []string, input string, externalCharts bool) (*exec.Cmd, <-chan error, *bytes.Buffer) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 140*time.Second)
	t.Cleanup(cancel)
	command := exec.CommandContext(ctx, nativeTestBinary(t), append([]string{"desktop"}, args...)...)
	env := map[string]string{
		"HOME": home, "PATH": "/usr/bin:/bin", "XDG_DATA_HOME": filepath.Join(home, "data"),
		"JUPYTER_CONFIG_DIR":        filepath.Join(home, "jupyter-config"),
		"JUPYTER_RUNTIME_DIR":       filepath.Join(home, "jupyter-runtime"),
		"JUPYTERLAB_SETTINGS_DIR":   filepath.Join(home, "lab-settings"),
		"JUPYTERLAB_WORKSPACES_DIR": filepath.Join(home, "workspaces"),
		"IPYTHONDIR":                filepath.Join(home, "ipython"),
	}
	if !externalCharts {
		env["HTTPS_PROXY"], env["HTTP_PROXY"] = "http://127.0.0.1:1", "http://127.0.0.1:1"
	}
	command.Env = overrideEnv(os.Environ(), env)
	command.Stdin = strings.NewReader(input)
	command.Cancel = func() error { return command.Process.Signal(os.Interrupt) }
	command.WaitDelay = 15 * time.Second
	var diagnostics bytes.Buffer
	command.Stdout, command.Stderr = &diagnostics, &diagnostics
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- command.Wait(); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	return command, done, &diagnostics
}

func stopNativeTest(t *testing.T, binary *exec.Cmd, done <-chan error, logs *bytes.Buffer) {
	t.Helper()
	if err := binary.Process.Signal(os.Interrupt); err != nil {
		t.Error(err)
	}
	if err := <-done; err != nil && binary.ProcessState.ExitCode() != 130 {
		t.Errorf("native client did not shut down cleanly: %v\n%s", err, logs)
	}
}

func TestNativeInstalledNetwork(t *testing.T) {
	_ = nativeTestBinary(t)
	t.Run("restricted", func(t *testing.T) { exerciseNativeNetwork(t, false) })
	t.Run("external charts", func(t *testing.T) { exerciseNativeNetwork(t, true) })
}

func exerciseNativeNetwork(t *testing.T, externalCharts bool) {
	t.Helper()
	var denied, deniedTLS, authorized, upgrades atomic.Int32
	forbidden := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		denied.Add(1)
	}))
	defer forbidden.Close()
	forbiddenTLS := httptest.NewUnstartedServer(http.NotFoundHandler())
	forbiddenTLS.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			deniedTLS.Add(1)
		}
	}
	forbiddenTLS.StartTLS()
	defer forbiddenTLS.Close()
	loaded := make(chan struct{}, 1)
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/lab" && r.Header.Get("Authorization") == "token example-secret" {
			authorized.Add(1)
			http.SetCookie(w, &http.Cookie{Name: "session", Value: "ok", Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode})
			return
		}
		agent := r.Header.Get("User-Agent")
		if r.Header.Get("Authorization") != "" || !strings.Contains(agent, desktopAgent) ||
			strings.Contains(agent, externalChartsAgent) != externalCharts ||
			strings.Contains(r.RequestURI, "example-secret") || !strings.Contains(r.Header.Get("Cookie"), "session=ok") {
			t.Error("WebKit request did not use the imported session cookie exclusively")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/lab":
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprintf(w, `<!doctype html><title>JLab native probe</title>
<script src="%[1]s/script"></script><link rel="stylesheet" href="%[1]s/style">
<img src="%[1]s/image"><iframe src="%[1]s/frame"></iframe>
<script src="%[3]s/script"></script><link rel="stylesheet" href="%[3]s/style">
<img src="%[3]s/image"><iframe src="%[3]s/frame"></iframe>
<iframe src="/redirect"></iframe><iframe src="/credential-redirect"></iframe>
<script>
if (window.jlabDesktop || window.webkit?.messageHandlers?.openLocalHTML)
  throw new Error('Unexpected native operation');
const font = new FontFace('Probe', 'url(%[1]s/font)');
font.load().catch(() => {});
new FontFace('TLSProbe', 'url(%[3]s/font)').load().catch(() => {});
fetch('%[1]s/fetch').catch(() => {});
fetch('%[3]s/fetch?access_token=example-secret').catch(() => {});
new WebSocket('%[2]s/socket');
new WebSocket('%[4]s/socket');
window.open('%[1]s/popup');
window.open('%[3]s/popup');
const approved = new WebSocket('ws://' + location.host + '/socket');
approved.onopen = () => fetch('/loaded');
</script>`, forbidden.URL, "ws"+strings.TrimPrefix(forbidden.URL, "http"),
				forbiddenTLS.URL, "wss"+strings.TrimPrefix(forbiddenTLS.URL, "https"))
		case "/redirect":
			http.Redirect(w, r, forbidden.URL+"/redirect", http.StatusFound)
		case "/credential-redirect":
			http.Redirect(w, r, "/never?token=example-secret", http.StatusFound)
		case "/never":
			t.Error("credential-bearing redirect reached the server")
		case "/socket":
			key := r.Header.Get("Sec-WebSocket-Key")
			if key == "" {
				t.Error("missing WebSocket upgrade")
				return
			}
			conn, buffer, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			defer conn.Close()
			digest := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
			fmt.Fprintf(buffer, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n",
				base64.StdEncoding.EncodeToString(digest[:]))
			if err := buffer.Flush(); err != nil {
				t.Error(err)
			}
			upgrades.Add(1)
			_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
			_, _ = buffer.ReadByte()
		case "/loaded":
			select {
			case loaded <- struct{}{}:
			default:
			}
		}
	}))
	defer origin.Close()
	home := t.TempDir()
	if externalCharts {
		dir := filepath.Join(home, "Library", "Application Support", "JLab Desktop")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		mustWrite(t, filepath.Join(dir, "config.toml"), "[browser]\nallow_external_charts = true\n", 0o600)
	}
	child, done, diagnostics := startNativeTest(t, home, []string{"--url-stdin"}, origin.URL+"/lab?token=example-secret\n", externalCharts)
	select {
	case <-loaded:
	case err := <-done:
		t.Fatalf("native client exited before loading: %v\n%s", err, diagnostics)
	case <-time.After(45 * time.Second):
		t.Fatal("WebKit did not complete the approved fetch and WebSocket handshake")
	}
	time.Sleep(2 * time.Second)
	stopNativeTest(t, child, done, diagnostics)
	if denied.Load() != 0 || deniedTLS.Load() != 0 || authorized.Load() != 1 || upgrades.Load() != 1 {
		t.Fatalf("network policy counts: forbidden HTTP=%d forbidden TLS=%d authentication=%d approved WebSockets=%d",
			denied.Load(), deniedTLS.Load(), authorized.Load(), upgrades.Load())
	}
	if strings.Contains(diagnostics.String(), "example-secret") || strings.Contains(diagnostics.String(), "Downloading Electron") {
		t.Fatal("unexpected native diagnostics")
	}
	state := filepath.Join(home, "Library", "Application Support", "JLab Desktop", "window.json")
	data, err := os.ReadFile(state)
	var saved struct{ Width, Height, Zoom int }
	if err != nil || json.Unmarshal(data, &saved) != nil || saved.Width <= 0 || saved.Height <= 0 || saved.Zoom != 100 {
		t.Fatalf("native window did not persist its geometry and default zoom: %s (%v)", data, err)
	}
}

func TestNativeInstalledNotebook(t *testing.T) {
	_ = nativeTestBinary(t)
	python := os.Getenv("JLAB_TEST_PYTHON")
	altair5 := os.Getenv("JLAB_TEST_ALTAIR5_PYTHON")
	if python == "" || altair5 == "" {
		t.Skip("set JLAB_TEST_PYTHON and JLAB_TEST_ALTAIR5_PYTHON to the notebook test environments")
	}
	repo, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PYTHONPATH", repo)
	home := t.TempDir()
	stateDir := filepath.Join(home, "Library", "Application Support", "JLab Desktop")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	settings := chartScriptStore{filepath.Join(stateDir, "Chart Scripts")}
	var bundled, approved, direct []byte
	t.Run("external charts", func(t *testing.T) {
		if os.Getenv("JLAB_TEST_CHART_CDNS") != "1" {
			t.Skip("set JLAB_TEST_CHART_CDNS=1 to allow the test to load external chart scripts and data")
		}
		direct = exerciseNativeNotebook(t, home, python, altair5, repo, true)
	})
	t.Run("bundled", func(t *testing.T) {
		bundled = exerciseNativeNotebook(t, home, python, altair5, repo, false)
	})
	t.Run("approved", func(t *testing.T) {
		if os.Getenv("JLAB_TEST_CHART_CDNS") != "1" {
			t.Skip("set JLAB_TEST_CHART_CDNS=1 to fetch and verify the catalog in the test harness")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		defer cancel()
		client := chartHTTPClient()
		defer client.CloseIdleConnections()
		if err := settings.apply(ctx, client, "enable", ""); err != nil {
			t.Fatal(err)
		}
		if len(settings.approvedScripts()) != 0 {
			t.Fatal("CDN mode activated scripts without approval")
		}
		for _, bundle := range charts.Catalog() {
			if err := settings.apply(ctx, client, "allow", bundle.ID); err != nil {
				t.Fatalf("test approval for %s: %v", bundle.Title, err)
			}
		}
		if len(settings.approvedScripts()) != len(charts.Catalog()) {
			t.Fatal("the verified runtime cache is incomplete")
		}
		approved = exerciseNativeNotebook(t, home, python, altair5, repo, false)
		if err := settings.apply(ctx, client, "disable", ""); err != nil {
			t.Fatal(err)
		}
		if len(settings.approvedScripts()) != 0 {
			t.Fatal("turning off CDN mode left scripts available to new windows")
		}
		if err := settings.apply(ctx, client, "enable", ""); err != nil {
			t.Fatal(err)
		}
		if len(settings.approvedScripts()) != len(charts.Catalog()) {
			t.Fatal("turning CDN mode back on lost approved scripts")
		}
		for _, bundle := range charts.Catalog() {
			if err := settings.apply(ctx, client, "revoke", bundle.ID); err != nil {
				t.Fatal(err)
			}
		}
		if len(settings.approvedScripts()) != 0 {
			t.Fatal("revoked scripts still available to new windows")
		}
	})
	for _, path := range []struct {
		name    string
		metrics []byte
	}{{"approved cache", approved}, {"external charts", direct}} {
		if len(bundled) == 0 || len(path.metrics) == 0 {
			continue
		}
		if bytes.Equal(bundled, path.metrics) {
			t.Logf("Bundled and %s paths produced identical fixture width, label and sort measurements.", path.name)
		} else {
			t.Logf("Fixture measurements differ. Bundled: %s %s: %s", bundled, path.name, path.metrics)
		}
	}
}

func exerciseNativeNotebook(t *testing.T, home, python, altair5, repo string, externalCharts bool) []byte {
	t.Helper()
	project := t.TempDir()
	var denied atomic.Int32
	forbidden := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		denied.Add(1)
		fmt.Fprintln(w, "x,y\n1,2")
	}))
	defer forbidden.Close()
	probe := filepath.Join(repo, "desktop", "test", "native_jupyter.py")
	fixtures := exec.Command(python, probe, "--fixtures", project, altair5, forbidden.URL, fmt.Sprint(externalCharts))
	if output, err := fixtures.CombinedOutput(); err != nil {
		t.Fatalf("create notebook fixtures: %v\n%s", err, output)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	address := fmt.Sprintf("http://127.0.0.1:%d/lab", port)
	command, err := json.Marshal([]string{
		python, probe, "--no-browser",
		"--ServerApp.ip=127.0.0.1", fmt.Sprintf("--ServerApp.port=%d", port),
		"--ServerApp.port_retries=0", "--LabApp.expose_app_in_browser=True",
	})
	if err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(project, "native.toml")
	mustWrite(t, config, fmt.Sprintf("[server]\nurl=%q\ncommand=%s\ncwd=%q\n[window]\nremember_size=false\nremember_position=false\n[browser]\nallow_external_charts=%t\n",
		address, command, project, externalCharts), 0o600)
	stateDir := filepath.Join(home, "Library", "Application Support", "JLab Desktop")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(stateDir, "window.json")
	mustWrite(t, state, `{"zoom":125,"width":320,"height":200,"x":0,"y":0}`, 0o600)
	binary, done, logs := startNativeTest(t, home, []string{"--config", config}, "", externalCharts)
	limit := time.NewTimer(120 * time.Second)
	defer limit.Stop()
	poll := time.NewTicker(250 * time.Millisecond)
	defer poll.Stop()
	for {
		select {
		case err := <-done:
			t.Fatalf("native notebook test exited early: %v\n%s", err, logs)
		case <-limit.C:
			t.Fatal("the WebKit notebook did not save output or the terminal did not execute its command")
		case <-poll.C:
			if failure, _ := os.ReadFile(filepath.Join(project, "native-failed.txt")); len(failure) != 0 {
				t.Fatalf("notebook probe: %s", failure)
			}
			notebook, _ := os.ReadFile(filepath.Join(project, "native.ipynb"))
			terminal, _ := os.ReadFile(filepath.Join(project, "native-terminal.txt"))
			rendered, _ := os.ReadFile(filepath.Join(project, "native-rendered.json"))
			if bytes.Contains(notebook, []byte(`"image/svg+xml"`)) && bytes.Contains(notebook, []byte(`"image/png"`)) &&
				bytes.Contains(notebook, []byte(`"application/vnd.jupyter.widget-view+json"`)) && len(rendered) != 0 &&
				strings.TrimSpace(string(terminal)) == "connected" {
				stopNativeTest(t, binary, done, logs)
				if response, err := http.Get(address); err == nil {
					response.Body.Close()
					t.Fatal("the native client left its foreground server running")
				}
				if hits := denied.Load(); hits != 0 {
					t.Fatalf("remote chart dataset received %d requests", hits)
				}
				data, err := os.ReadFile(state)
				var saved map[string]any
				if err != nil || json.Unmarshal(data, &saved) != nil || len(saved) != 1 || saved["zoom"] != float64(125) {
					t.Fatalf("zoom did not persist independently from geometry: %s (%v)", data, err)
				}
				t.Logf("Altair fixture measurements: %s", rendered)
				return rendered
			}
		}
	}
}
