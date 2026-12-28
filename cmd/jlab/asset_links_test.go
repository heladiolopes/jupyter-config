package main

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"syscall"
	"testing"
	"time"
)

func testDistribution(t *testing.T, p paths, name string, files ...string) {
	t.Helper()
	site := p.app("venv", "lib", "python3.14", "site-packages")
	directory := filepath.Join(site, name+"-1.0.dist-info")
	var record strings.Builder
	w := csv.NewWriter(&record)
	for _, path := range files {
		relative, err := filepath.Rel(site, path)
		if err != nil {
			t.Fatal(err)
		}
		if err := w.Write([]string{filepath.ToSlash(relative), "", ""}); err != nil {
			t.Fatal(err)
		}
	}
	w.Flush()
	mustWrite(t, filepath.Join(directory, "RECORD"), record.String(), 0o600)
	mustWrite(t, filepath.Join(directory, "METADATA"), "Metadata-Version: 2.1\nName: "+name+"\nVersion: 1.0\n\n", 0o600)
}

func TestAssetLinksAndOwners(t *testing.T) {
	p := testPaths(t)
	base := p.app("venv", "share", "jupyter")
	external := filepath.Join(t.TempDir(), "asset.js")
	mustWrite(t, external, "asset", 0o600)
	files := []string{
		filepath.Join(base, "lab", "static", "main.js"),
		filepath.Join(base, "labextensions", "@scope", "extension", "static", "remoteEntry.js"),
		filepath.Join(base, "labextensions", "@scope", "extension", "schemas", "plugin.json"),
		filepath.Join(base, "kernels", "python3", "logo-svg.svg"),
	}
	for _, path := range files {
		mustMkdir(t, filepath.Dir(path))
		if err := os.Symlink(external, path); err != nil {
			t.Fatal(err)
		}
	}
	testDistribution(t, p, "jupyterlab", files[0])
	testDistribution(t, p, "example_extension", files[1], files[2])
	testDistribution(t, p, "ipykernel", files[3])
	links, err := p.invalidAssetLinks()
	if err != nil || len(links) != len(files) {
		t.Fatalf("links: %v, %v", links, err)
	}
	owners, err := p.assetLinkOwners(links)
	if err != nil || !reflect.DeepEqual(owners, []string{"example-extension", "ipykernel", "jupyterlab"}) {
		t.Fatalf("owners: %v, %v", owners, err)
	}
	// Removing the target must still allow ownership lookup for dangling links.
	if err := os.Remove(external); err != nil {
		t.Fatal(err)
	}
	links, err = p.invalidAssetLinks()
	if err != nil || len(links) != len(files) {
		t.Fatalf("dangling links: %v, %v", links, err)
	}
	unknown := filepath.Join(base, "labextensions", "unknown", "asset.js")
	mustMkdir(t, filepath.Dir(unknown))
	if err := os.Symlink(external, unknown); err != nil {
		t.Fatal(err)
	}
	if _, err := p.assetLinkOwners([]string{unknown}); err == nil || !strings.Contains(err.Error(), unknown) {
		t.Fatalf("unidentified owner: %v", err)
	}
}

func TestAssetLinkBoundaries(t *testing.T) {
	for _, kind := range []string{"internal", "sibling", "directory", "dangling-directory", "cycle"} {
		t.Run(kind, func(t *testing.T) {
			p := testPaths(t)
			root := p.app("venv", "share", "jupyter", "labextensions", "example")
			asset := filepath.Join(root, "static", "asset")
			target := filepath.Join(root, "content")
			mustMkdir(t, filepath.Dir(asset))
			switch kind {
			case "internal":
				mustWrite(t, target, "asset", 0o600)
			case "sibling":
				target = filepath.Join(root+"-other", "content")
				mustWrite(t, target, "asset", 0o600)
			case "directory":
				target = t.TempDir()
				mustWrite(t, filepath.Join(target, "bundle.js"), "asset", 0o600)
			case "cycle":
				target = asset
			}
			if err := os.Symlink(target, asset); err != nil {
				t.Fatal(err)
			}
			links, err := p.invalidAssetLinks()
			if err != nil {
				t.Fatal(err)
			}
			if kind == "internal" {
				if len(links) != 0 {
					t.Fatalf("valid link rejected: %v", links)
				}
				return
			}
			if !reflect.DeepEqual(links, []string{asset}) {
				t.Fatalf("invalid link missed: %v", links)
			}
			testDistribution(t, p, "example", filepath.Join(asset, "bundle.js"))
			if owners, err := p.assetLinkOwners(links); err != nil || !reflect.DeepEqual(owners, []string{"example"}) {
				t.Fatalf("directory ownership: %v, %v", owners, err)
			}
		})
	}
}

func TestInitListsBlockingSessions(t *testing.T) {
	p := testPaths(t)
	tools := t.TempDir()
	t.Setenv("PATH", tools+string(os.PathListSeparator)+os.Getenv("PATH"))
	mustWrite(t, filepath.Join(tools, "uv"), "#!/bin/sh\necho UV_MUST_NOT_RUN\nexit 1\n", 0o700)
	// Managed workloads lead their own sessions. The runner itself can
	// inherit a system session that does not qualify as a managed workload.
	child := exec.Command("/bin/sleep", "60")
	child.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = child.Process.Kill()
		_ = child.Wait()
	})
	process, err := processInfo(child.Process.Pid)
	if err != nil {
		t.Fatal(err)
	}
	a := app{paths: p, store: sessionStore{root: p.state}}
	for _, name := range []string{"analysis", "reports"} {
		meta := &session{Name: name, Root: t.TempDir(), Port: 8888, Phase: running, Generation: "test",
			Server: processSession{Leader: process}}
		if err := a.store.write(meta); err != nil {
			t.Fatal(err)
		}
	}
	err = a.init(context.Background(), "")
	if err == nil {
		t.Fatal("init ignored live sessions")
	}
	for _, expected := range []string{"jlab stop --session analysis", "jlab stop --session reports", "Then run jlab init again"} {
		if !strings.Contains(err.Error(), expected) {
			t.Fatalf("missing %q in %v", expected, err)
		}
	}
	if _, err := os.Stat(filepath.Join(p.config, "pyproject.toml")); !os.IsNotExist(err) {
		t.Fatalf("blocked init seeded configuration: %v", err)
	}
}

func labPageConfig(t *testing.T, page []byte) map[string]any {
	t.Helper()
	match := regexp.MustCompile(`(?s)<script id="jupyter-config-data"[^>]*>(.*?)</script>`).FindSubmatch(page)
	if len(match) != 2 {
		t.Fatal("Lab page has no configuration data")
	}
	var config map[string]any
	if err := json.Unmarshal(match[1], &config); err != nil {
		t.Fatal(err)
	}
	return config
}

func TestJupyterAssetRepair(t *testing.T) {
	if os.Getenv("JLAB_INTEGRATION") == "" {
		t.Skip("set JLAB_INTEGRATION=1 to run live JupyterLab tests")
	}
	// Always create a disposable environment, even when JLAB_TEST_PYTHON is set.
	p := testPaths(t)
	for _, directory := range []string{p.data, p.app(), p.jupyter(), p.state, p.cache} {
		if err := privateDir(directory); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.seed(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "uv", "sync", "--locked", "--link-mode", "symlink", "--project", p.config)
	cmd.Env, cmd.Dir = p.uvEnv(), p.config
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("install symlink fixture: %v\n%s", err, output)
	}
	links, err := p.invalidAssetLinks()
	if err != nil || len(links) == 0 {
		t.Fatalf("symlink fixture did not reproduce escaping links: %v, %v", links, err)
	}
	owners, err := p.assetLinkOwners(links)
	if err != nil || len(owners) < 3 {
		t.Fatalf("expected multiple owning distributions: %v, %v", owners, err)
	}
	output := testCLI(t, p.config, true, "init")
	for _, owner := range owners {
		if !strings.Contains(output, "reinstalling "+owner+" in copy mode") {
			t.Fatalf("missing repair for %s: %s", owner, output)
		}
	}
	if remaining, err := p.invalidAssetLinks(); err != nil || len(remaining) > 0 {
		t.Fatalf("unrepaired assets: %v, %v", remaining, err)
	}
	if output := testCLI(t, p.config, true, "init"); strings.Contains(output, "Repairing static asset links") {
		t.Fatalf("healthy init repeated repair: %s", output)
	}
	// Any attempted PyPI metadata lookup must fail locally rather than use the
	// network. Read-only extension listing should still succeed.
	configPath := filepath.Join(p.config, "jupyter_server_config.py")
	originalConfig := mustRead(t, configPath)
	mustWrite(t, configPath, originalConfig+`
from jupyterlab.extensions.pypi import PyPIExtensionManager
async def unexpected_pypi(*args, **kwargs):
    raise RuntimeError("UNEXPECTED_PYPI_REQUEST")
PyPIExtensionManager.get_latest_version = unexpected_pypi
PyPIExtensionManager.list_packages = unexpected_pypi
`, 0o600)
	project := t.TempDir()
	store := sessionStore{root: p.state}
	t.Cleanup(func() { testCLI(t, project, true, "stop", "--force", "--session", "assets") })
	testCLI(t, project, true, "start", "--session", "assets")
	meta := readSession(t, store, "assets")
	page := testAPI(t, meta, "GET", "/lab", "")
	config := labPageConfig(t, page)
	if !strings.Contains(string(mustJSON(t, config["disabledExtensions"])), "@jupyterlab/extensionmanager-extension") {
		t.Fatal("extension manager frontend is enabled")
	}
	testAPI(t, meta, "GET", "/lab/api/extensions", "")
	testAPI(t, meta, "GET", "/lab/api/extensions?query=example", "")
	bundle := regexp.MustCompile(`/static/lab/main\.[^"'\s?]+\.js`).Find(page)
	if len(bundle) == 0 {
		t.Fatal("Lab page did not advertise a JavaScript bundle")
	}
	testAPI(t, meta, "GET", string(bundle), "")
	extension := p.app("venv", "share", "jupyter", "labextensions", "@axlair", "jupyterlab_vim")
	var manifest struct {
		JupyterLab struct {
			Build struct{ Load string } `json:"_build"`
		} `json:"jupyterlab"`
	}
	if err := json.Unmarshal([]byte(mustRead(t, filepath.Join(extension, "package.json"))), &manifest); err != nil {
		t.Fatal(err)
	}
	testAPI(t, meta, "GET", "/lab/extensions/@axlair/jupyterlab_vim/"+manifest.JupyterLab.Build.Load, "")
	testAPI(t, meta, "GET", "/lab/api/settings/@axlair/jupyterlab_vim:plugin", "")
	testAPI(t, meta, "GET", "/kernelspecs/python3/logo-svg.svg", "")

	var kernel struct{ ID string }
	if err := json.Unmarshal(testAPI(t, meta, "POST", "/api/kernels", `{"name":"python3"}`), &kernel); err != nil {
		t.Fatal(err)
	}
	python, err := p.python()
	if err != nil {
		t.Fatal(err)
	}
	cmd = exec.CommandContext(ctx, python, "-B", "-c", `
import json, sys, uuid
from jupyter_client.jsonutil import json_default
from jupyter_client.session import Session
from websocket import create_connection
url, token = sys.argv[1:]
ws = create_connection(url + "?session_id=" + uuid.uuid4().hex,
                       header={"Authorization": "token " + token},
                       http_no_proxy=["127.0.0.1"], timeout=15)
try:
    message = Session().msg("kernel_info_request")
    message["channel"] = "shell"
    ws.send(json.dumps(message, default=json_default))
    while json.loads(ws.recv())["msg_type"] != "kernel_info_reply":
        pass
finally:
    ws.close()
`, strings.Replace(meta.address(), "http:", "ws:", 1)+"/api/kernels/"+kernel.ID+"/channels", meta.Token)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("kernel websocket: %v\n%s", err, output)
	}
	logs := mustRead(t, store.log("assets"))
	for _, unwanted := range []string{"UNEXPECTED_PYPI_REQUEST", "cannot be longer than the websocket_ping_interval", "not in root static directory"} {
		if strings.Contains(logs, unwanted) {
			t.Fatalf("server logged %q:\n%s", unwanted, logs)
		}
	}
	if !strings.Contains(logs, "Extension Manager is 'readonly'") {
		t.Fatal("read-only backend was not selected")
	}
	// Existing installations can explicitly restore the UI through standard
	// Jupyter page configuration; restarting must preserve that choice.
	mustWrite(t, filepath.Join(p.config, "labconfig", "page_config.json"),
		`{"disabledExtensions":{"@jupyterlab/extensionmanager-extension":false}}`, 0o600)
	testCLI(t, project, true, "restart", "--session", "assets")
	meta = readSession(t, store, "assets")
	config = labPageConfig(t, testAPI(t, meta, "GET", "/lab", ""))
	if strings.Contains(string(mustJSON(t, config["disabledExtensions"])), "@jupyterlab/extensionmanager-extension") {
		t.Fatal("explicitly enabled extension manager remained disabled")
	}
	mustWrite(t, configPath, mustRead(t, configPath)+`
c.LabApp.extension_manager = "pypi"
def expose_ping_settings(handler, page_config):
    page_config["jlabTestPingTimeout"] = handler.settings["ws_ping_timeout"]
    return page_config
c.ServerApp.tornado_settings = {
    "ws_ping_interval": 15000,
    "ws_ping_timeout": 12000,
    "page_config_hook": expose_ping_settings,
}
`, 0o600)
	testCLI(t, project, true, "restart", "--session", "assets")
	meta = readSession(t, store, "assets")
	config = labPageConfig(t, testAPI(t, meta, "GET", "/lab", ""))
	manager, ok := config["extensionManager"].(map[string]any)
	if !ok || manager["name"] != "PyPI" || config["jlabTestPingTimeout"] != float64(12000) {
		t.Fatalf("explicit server settings were ignored: manager=%v, timeout=%v", manager, config["jlabTestPingTimeout"])
	}
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return data
}
