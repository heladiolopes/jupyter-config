//go:build linux

package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestDesktopCLI(t *testing.T) {
	p := testPaths(t)
	home := os.Getenv("HOME")
	for _, args := range [][]string{
		{"--session", "other", "--config", "app.toml"},
		{"--session", "other", "--url-stdin"}, {"--config", "app.toml", "--url-stdin"},
		{"--config="}, {"--session", "../foo"}, {"--config", "absent.toml"}, {},
	} {
		testCLI(t, home, false, append([]string{"desktop"}, args...)...)
	}
	if got := testCLI(t, home, true, "help", "desktop"); !strings.Contains(got, "--url-stdin") {
		t.Fatal(got)
	}
	if _, err := os.Stat(filepath.Join(p.data, "desktop")); !os.IsNotExist(err) {
		t.Fatal("unneeded runtime installation")
	}
}

func TestDesktopSessionHandoff(t *testing.T) {
	p := testPaths(t)
	root := t.TempDir()
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/kernelspecs" || r.Header.Get("Authorization") != "token test-secret" {
			t.Error("invalid session readiness probe")
			w.WriteHeader(403)
			return
		}
		fmt.Fprint(w, `{"kernelspecs":{}}`)
	}))
	defer origin.Close()
	self, err := processInfo(os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	meta := &session{
		Name: "project", Root: root, Phase: running, Runtime: t.TempDir(), Token: "test-secret",
		Port: origin.Listener.Addr().(*net.TCPAddr).Port, Server: processSession{Child: self},
	}
	if err := (sessionStore{root: p.state}).write(meta); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(meta.Runtime, fmt.Sprintf("jpserver-%d.json", self.PID)),
		fmt.Sprintf(`{"pid":%d,"port":%d,"token":"test-secret"}`, self.PID, meta.Port), 0o600)
	release, err := electronFor(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		t.Skip(err)
	}
	// Stand in for Electron. Check the pipe without writing its contents.
	executable := filepath.Join(p.data, "desktop/runtimes", release.id, release.executable)
	mustWrite(t, executable, `#!/bin/sh
set -eu
test -f "$1/app/main.js"
test -f "$1/app/smol-toml.cjs"
test -f "$1/package.json"
echo "$@"
if test "$2" = "--url-stdin"; then
  test "$3" = "--local-root"
  test -d "$4"
  read -r input
  test "$input" = "`+origin.URL+`/lab?token=test-secret"
fi
`, 0o700)
	for _, args := range [][]string{{}, {"--session", "project"}} {
		cwd := root
		if len(args) > 0 {
			cwd = t.TempDir()
		}
		got := testCLI(t, cwd, true, append([]string{"desktop"}, args...)...)
		if strings.Contains(got, meta.Token) || !strings.Contains(got, "--url-stdin --local-root "+root) {
			t.Fatal("invalid session handoff")
		}
	}
	config := filepath.Join(root, "app.toml")
	mustWrite(t, config, "", 0o600)
	if got := testCLI(t, root, true, "desktop", "--config", "app.toml"); !strings.Contains(got, "--config "+config) {
		t.Fatal(got)
	}
}

func archiveBytes(t *testing.T, path string, mode os.FileMode, value string) []byte {
	t.Helper()
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	header := &zip.FileHeader{Name: path}
	header.SetMode(mode)
	w, err := z.CreateHeader(header)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(w, value); err != nil {
		t.Fatal(err)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestElectronInstall(t *testing.T) {
	root := filepath.Join(t.TempDir(), "desktop")
	var hits atomic.Int32
	content := archiveBytes(t, "electron", 0o755, "test")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Write(content)
	}))
	defer server.Close()
	r := electronRelease{"test-linux-x64", server.URL, "wrong", "electron"}
	prepare := func(r electronRelease) error {
		_, _, err := prepareDesktop(context.Background(), root, r, io.Discard)
		return err
	}
	if err := prepare(r); err == nil || !strings.Contains(err.Error(), "checksum") {
		t.Fatal("accepted invalid checksum", err)
	}
	r.sha256 = fmt.Sprintf("%x", sha256.Sum256(content))
	var group sync.WaitGroup
	for i := 0; i < 5; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			if err := prepare(r); err != nil {
				t.Error(err)
			}
		}()
	}
	group.Wait()
	if hits.Load() != 2 {
		t.Fatalf("downloaded %d times, expected one failure and one installation", hits.Load())
	}
	server.Close()
	if err := prepare(r); err != nil {
		t.Fatal("offline reuse", err)
	}
	r.id = "another-version"
	if err := prepare(r); err == nil {
		t.Fatal("missing download succeeded offline")
	}
	if got := mustRead(t, filepath.Join(root, "runtimes/test-linux-x64/electron")); got != "test" {
		t.Fatal("failed upgrade changed previous installation")
	}
}

func TestRejectUnsafeArchive(t *testing.T) {
	for _, test := range []struct {
		path string
		mode os.FileMode
		data string
	}{
		{"../escape", 0o644, "file"}, {"/absolute", 0o644, "file"},
		{"link", os.ModeSymlink, "../escape"}, {"link", os.ModeSymlink, "/absolute"},
	} {
		dir := t.TempDir()
		archive := filepath.Join(dir, "test.zip")
		mustWrite(t, archive, string(archiveBytes(t, test.path, test.mode, test.data)), 0o600)
		if err := unpackElectron(context.Background(), archive, filepath.Join(dir, "app")); err == nil {
			t.Errorf("accepted unsafe entry %q pointing to %q", test.path, test.data)
		}
	}
}

func TestElectronTargets(t *testing.T) {
	dir, err := installUI(filepath.Join(t.TempDir(), "apps"))
	if err != nil {
		t.Fatal(err)
	}
	var pkg struct{ DevDependencies map[string]string }
	if err := json.Unmarshal([]byte(mustRead(t, filepath.Join(dir, "package.json"))), &pkg); err != nil {
		t.Fatal(err)
	}
	if pkg.DevDependencies["electron"] != electronVersion {
		t.Fatal("Go installer and npm Electron pins differ")
	}
	for _, pair := range [][2]string{{"linux", "amd64"}, {"darwin", "amd64"}, {"darwin", "arm64"}} {
		r, err := electronFor(pair[0], pair[1])
		if err != nil || len(r.sha256) != 64 || !strings.HasPrefix(r.url, "https://github.com/electron/electron/releases/download/") {
			t.Fatalf("bad release %+v: %v", r, err)
		}
	}
	if _, err := electronFor("windows", "amd64"); err == nil {
		t.Fatal("unsupported platform")
	}
}
