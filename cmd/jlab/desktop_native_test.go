//go:build linux || (darwin && cgo)

package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

func TestNativeDesktopConnection(t *testing.T) {
	target, err := readDesktopTarget(strings.NewReader("http://[::1]:80/lab?token=one&view=tree#section\nRoot: /project with spaces\n"), false)
	if err != nil || target.url.String() != "http://[::1]/lab?view=tree#section" ||
		target.token != "one" || target.root != "/project with spaces" {
		t.Fatal("unable to read authenticated stdin connection", err)
	}
	for _, value := range []string{
		"https://example.com/lab", "http://127.0.0.1.example.com/lab", "http://localhost:0/lab",
		"http://[::1]:/lab", "http://localhost:65536/lab", "http://user@localhost/lab",
		"http://localhost/lab?token=one&token=two", "http://localhost/lab?%54oken=one",
		"http://localhost/lab?password=unwanted", "http://localhost/lab#%74oken=unwanted",
		"http://localhost/lab?token=%0Aunwanted", "http://localhost/lab?view=%XX",
		"file:///lab", "//localhost/lab",
	} {
		if _, err := parseDesktopURL(value, true); err == nil {
			t.Errorf("accepted invalid connection %q", value)
		}
	}
}

func TestNativeDesktopCookieExchange(t *testing.T) {
	var redirects atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { redirects.Add(1) }))
	defer other.Close()
	var location atomic.Value
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RawQuery != "view=tree" || r.Header.Get("Authorization") != "token test-secret" {
			t.Error("invalid initial authentication request")
		}
		http.SetCookie(w, &http.Cookie{Name: "session", Value: "ok", Path: "/", HttpOnly: true})
		if redirect := location.Load().(string); redirect != "" {
			http.Redirect(w, r, redirect, http.StatusFound)
		}
	}))
	defer origin.Close()
	for _, tc := range []struct {
		redirect string
		ok       bool
	}{{"", true}, {"/lab/tree", true}, {other.URL, false}, {"/lab?token=unwanted", false}} {
		location.Store(tc.redirect)
		target, err := parseDesktopURL(origin.URL+"/lab?view=tree&token=test-secret", true)
		if err != nil {
			t.Fatal(err)
		}
		cookies, err := desktopCookies(context.Background(), &target)
		if target.token != "" || (err == nil) != tc.ok || (tc.ok && len(cookies) != 1) {
			t.Fatal("invalid native cookie exchange", err)
		}
	}
	if redirects.Load() != 0 {
		t.Fatal("the cookie exchange followed a redirect")
	}
}

func TestNativeDesktopLocalHTML(t *testing.T) {
	root := t.TempDir()
	mustWrite(t, filepath.Join(root, "example.HTM"), "", 0o600)
	outside := filepath.Join(t.TempDir(), "outside.html")
	mustWrite(t, outside, "", 0o600)
	if err := os.Symlink(outside, filepath.Join(root, "link.html")); err != nil {
		t.Fatal(err)
	}
	for _, relative := range []string{"link.html", "../outside.html", "./example.HTM", "missing.html", "/tmp/example.html"} {
		if _, err := desktopHTMLPath(root, relative); err == nil {
			t.Errorf("accepted invalid HTML path %q", relative)
		}
	}
	if path, err := desktopHTMLPath(root, "example.HTM"); err != nil || filepath.Base(path) != "example.HTM" {
		t.Fatal("unable to open a valid HTML path", err)
	}
}

func TestNativeDesktopConfiguration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "desktop.toml")
	override, err := parseDesktopURL("http://localhost/lab", false)
	if err != nil {
		t.Fatal(err)
	}
	override.root = filepath.Dir(path)
	settings, target, err := validateDesktopConfig([]byte(`{
		"server":{"cwd":"relative", "command":["jupyter"], "local_root":"/other"},
		"window":{"remember_position":false},
		"browser":{"open_local_html":true,"allow_external_charts":true}
	}`), path, &override)
	if err != nil || settings.Server.CWD != filepath.Join(filepath.Dir(path), "relative") ||
		len(settings.Server.Command) != 0 || settings.Window.RememberPosition ||
		!settings.Window.RememberSize || !settings.Browser.AllowExternalCharts || target.root != override.root {
		t.Fatal("configuration defaults or stdin precedence changed", err)
	}
	for _, config := range []string{
		`{"server":{"url":"http://example.com"}}`, `{"server":{"command":["jupyter","--IdentityProvider.token=secret"]}}`,
		`{"window":{"height":2.5}}`, `{"window":{"width":0}}`,
		`{"browser":{"unrecognized":false}}`, `{"browser":{"auth_origins":["https://example.com"]}}`,
	} {
		if _, _, err := validateDesktopConfig([]byte(config), path, nil); err == nil {
			t.Errorf("accepted invalid configuration %s", config)
		}
	}
	for _, suffix := range []string{"/lab/tree/notebook.ipynb", "/lab/workspaces/default", "/lab/", "/lab"} {
		if found := desktopLabPath.FindStringSubmatch("/prefix" + suffix); len(found) != 2 || found[1] != "/prefix/lab" {
			t.Errorf("lab route: %q", found)
		}
	}
}

func TestExternalChartRules(t *testing.T) {
	target, err := parseDesktopURL("http://127.0.0.1:8888/lab", false)
	if err != nil {
		t.Fatal(err)
	}
	defaults, err := decodeDesktopConfig([]byte("{}"))
	if err != nil || defaults.Browser.AllowExternalCharts {
		t.Fatalf("external charts must default to off: %v", err)
	}
	for _, enabled := range []bool{false, true} {
		var rules []struct {
			Trigger struct {
				Filter string   `json:"url-filter"`
				Types  []string `json:"resource-type"`
			} `json:"trigger"`
			Action struct {
				Type string `json:"type"`
			} `json:"action"`
		}
		if err := json.Unmarshal([]byte(desktopRuleList(target.url, enabled)), &rules); err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			url, resource string
			blocked       bool
		}{
			{"https://cdn.jsdelivr.net/npm/vega@6?noext", "script", !enabled},
			{"https://cdn.plot.ly/plotly-3.7.0.min.js", "script", !enabled},
			{"https://data.example/chart.csv", "raw", !enabled},
			{"https://data.example/chart.csv", "script", true},
			{"https://data.example/chart.csv", "image", true},
			{"https://data.example/chart.csv", "document", true},
			{"https://data.example/chart.csv", "font", true},
			{"wss://data.example/socket", "raw", true},
			{"http://data.example/chart.csv", "raw", true},
			{"https://data.example/chart.csv?token=secret", "raw", true},
			{"https://user:password@data.example/chart.csv", "raw", true},
			{"https://cdn.plot.ly.example/plotly-3.7.0.min.js", "script", true},
			{"http://127.0.0.1:8888/static/lab.js", "script", false},
			{"http://127.0.0.1:8888/lab?token=secret", "document", true},
			{"ws://127.0.0.1:8888/kernels", "raw", false},
		} {
			blocked := false
			for _, rule := range rules {
				if (len(rule.Trigger.Types) == 0 || slices.Contains(rule.Trigger.Types, tc.resource)) &&
					regexp.MustCompile(rule.Trigger.Filter).MatchString(tc.url) {
					blocked = rule.Action.Type == "block"
				}
			}
			if blocked != tc.blocked {
				t.Errorf("external charts=%v %s %s: blocked=%v, want %v", enabled, tc.resource, tc.url, blocked, tc.blocked)
			}
		}
	}
}
