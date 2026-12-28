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
)

func nativeTestBinary(t *testing.T) string {
	t.Helper()
	binary := os.Getenv("JLAB_NATIVE_TEST_BINARY")
	if binary == "" {
		t.Skip("set JLAB_NATIVE_TEST_BINARY to the installed launcher on a graphical Mac")
	}
	return binary
}

func startNativeTest(t *testing.T, home string, args []string, input string) (*exec.Cmd, <-chan error, *bytes.Buffer) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Second)
	t.Cleanup(cancel)
	command := exec.CommandContext(ctx, nativeTestBinary(t), append([]string{"desktop"}, args...)...)
	command.Env = overrideEnv(os.Environ(), map[string]string{
		"HOME": home, "PATH": "/usr/bin:/bin", "XDG_DATA_HOME": filepath.Join(home, "data"),
		"HTTPS_PROXY": "http://127.0.0.1:1", "HTTP_PROXY": "http://127.0.0.1:1",
		"JUPYTER_CONFIG_DIR":        filepath.Join(home, "jupyter-config"),
		"JUPYTER_RUNTIME_DIR":       filepath.Join(home, "jupyter-runtime"),
		"JUPYTERLAB_SETTINGS_DIR":   filepath.Join(home, "lab-settings"),
		"JUPYTERLAB_WORKSPACES_DIR": filepath.Join(home, "workspaces"),
		"IPYTHONDIR":                filepath.Join(home, "ipython"),
	})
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
	var denied, authorized, upgrades atomic.Int32
	forbidden := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		denied.Add(1)
	}))
	defer forbidden.Close()
	loaded := make(chan struct{}, 1)
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/lab" && r.Header.Get("Authorization") == "token example-secret" {
			authorized.Add(1)
			http.SetCookie(w, &http.Cookie{Name: "session", Value: "ok", Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode})
			return
		}
		if r.Header.Get("Authorization") != "" || !strings.Contains(r.Header.Get("User-Agent"), desktopAgent) ||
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
<iframe src="/redirect"></iframe><iframe src="/credential-redirect"></iframe>
<script>
if (window.jlabDesktop || window.webkit?.messageHandlers?.openLocalHTML)
  throw new Error('Unexpected native operation');
const font = new FontFace('Probe', 'url(%[1]s/font)');
font.load().catch(() => {});
fetch('%[1]s/fetch').catch(() => {});
new WebSocket('%[2]s/socket');
window.open('%[1]s/popup');
const approved = new WebSocket('ws://' + location.host + '/socket');
approved.onopen = () => fetch('/loaded');
</script>`, forbidden.URL, "ws"+strings.TrimPrefix(forbidden.URL, "http"))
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
	child, done, diagnostics := startNativeTest(t, home, []string{"--url-stdin"}, origin.URL+"/lab?token=example-secret\n")
	select {
	case <-loaded:
	case err := <-done:
		t.Fatalf("native client exited before loading: %v\n%s", err, diagnostics)
	case <-time.After(45 * time.Second):
		t.Fatal("WebKit did not complete the approved fetch and WebSocket handshake")
	}
	time.Sleep(2 * time.Second)
	stopNativeTest(t, child, done, diagnostics)
	if denied.Load() != 0 || authorized.Load() != 1 || upgrades.Load() != 1 {
		t.Fatalf("network policy counts: denied hits=%d authentication=%d approved WebSockets=%d", denied.Load(), authorized.Load(), upgrades.Load())
	}
	if strings.Contains(diagnostics.String(), "example-secret") || strings.Contains(diagnostics.String(), "Downloading Electron") {
		t.Fatal("unexpected native diagnostics")
	}
	state := filepath.Join(home, "Library", "Application Support", "JLab Desktop", "window.json")
	if data, err := os.ReadFile(state); err != nil || !json.Valid(data) {
		t.Fatal("native window did not persist its geometry", err)
	}
}

func TestNativeInstalledNotebook(t *testing.T) {
	_ = nativeTestBinary(t)
	python := os.Getenv("JLAB_TEST_PYTHON")
	if python == "" {
		t.Skip("set JLAB_TEST_PYTHON to a Python environment with JupyterLab, ipykernel, ipywidgets and matplotlib")
	}
	repo, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PYTHONPATH", repo)
	home := t.TempDir()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	mustWrite(t, filepath.Join(home, "native.ipynb"), `{
		"nbformat":4,"nbformat_minor":5,
		"metadata":{"kernelspec":{"name":"python3","display_name":"Python 3","language":"python"}},
		"cells":[{"id":"arithmetic","cell_type":"code","metadata":{},"source":["print(6 * 7)\n","import matplotlib.pyplot as plt\n","plt.plot([1, 3, 2]); plt.show()\n","import ipywidgets as widgets\n","display(widgets.IntSlider())"],"outputs":[],"execution_count":null}]
	}`, 0o600)
	address := fmt.Sprintf("http://127.0.0.1:%d/lab", port)
	command, err := json.Marshal([]string{
		python, filepath.Join(repo, "desktop", "test", "native_jupyter.py"), "--no-browser",
		"--ServerApp.ip=127.0.0.1", fmt.Sprintf("--ServerApp.port=%d", port),
		"--ServerApp.port_retries=0", "--LabApp.expose_app_in_browser=True",
	})
	if err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(home, "native.toml")
	mustWrite(t, config, fmt.Sprintf("[server]\nurl=%q\ncommand=%s\ncwd=%q\n", address, command, home), 0o600)
	binary, done, logs := startNativeTest(t, home, []string{"--config", config}, "")
	limit := time.NewTimer(80 * time.Second)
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
			notebook, _ := os.ReadFile(filepath.Join(home, "native.ipynb"))
			terminal, _ := os.ReadFile(filepath.Join(home, "native-terminal.txt"))
			rendered, _ := os.ReadFile(filepath.Join(home, "native-rendered.json"))
			if bytes.Contains(notebook, []byte(`"42\n"`)) && bytes.Contains(notebook, []byte(`"image/png"`)) &&
				bytes.Contains(notebook, []byte(`"application/vnd.jupyter.widget-view+json"`)) && len(rendered) != 0 &&
				strings.TrimSpace(string(terminal)) == "connected" {
				stopNativeTest(t, binary, done, logs)
				if response, err := http.Get(address); err == nil {
					response.Body.Close()
					t.Fatal("the native client left its foreground server running")
				}
				return
			}
		}
	}
}
