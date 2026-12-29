package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/heladiolopes/jupyter-config/desktop/charts"
)

type chartRoundTrip func(*http.Request) (*http.Response, error)

func (f chartRoundTrip) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func TestChartScriptPreferencesAndOfflineCache(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "Chart Scripts")
	store := chartScriptStore{dir}
	bundle := charts.Catalog()[0]
	ctx := context.Background()
	var requests int
	client := chartHTTPClient()
	client.Transport = chartRoundTrip(func(request *http.Request) (*http.Response, error) {
		requests++
		if request.URL.String() != bundle.Files[0].URL {
			t.Fatalf("downloaded an uncataloged URL: %s", request.URL)
		}
		return &http.Response{StatusCode: 503, Body: io.NopCloser(strings.NewReader(""))}, nil
	})
	mustApply := func(action, id string) {
		t.Helper()
		if err := store.apply(ctx, client, action, id); err != nil {
			t.Fatal(err)
		}
	}
	if enabled, _, err := store.status(); err != nil || enabled {
		t.Fatalf("fresh mode = %v, %v", enabled, err)
	}
	if err := store.apply(ctx, client, "allow", bundle.ID); err == nil {
		t.Fatal("approved a bundle with CDN mode off")
	}
	mustApply("enable", "")
	if err := store.apply(ctx, client, "allow", "https://example.com/a.js"); err == nil {
		t.Fatal("approved an unknown bundle")
	}
	if err := store.apply(ctx, client, "retry", bundle.ID); err == nil {
		t.Fatal("retried without approval")
	}
	if requests != 0 || len(store.approvedScripts()) != 0 {
		t.Fatal("enabling alone initiated downloads or activated scripts")
	}
	if err := store.apply(ctx, client, "allow", bundle.ID); err == nil || requests != 1 {
		t.Fatalf("expected CDN failure on approval, got %v, %d requests", err, requests)
	}
	if err := store.apply(ctx, client, "retry", bundle.ID); err == nil || requests != 2 {
		t.Fatalf("expected CDN failure on explicit retry, got %v, %d requests", err, requests)
	}
	relaunched := chartScriptStore{dir}
	enabled, statuses, err := relaunched.status()
	if err != nil || !enabled || !statuses[0].Approved || statuses[0].Cached || len(relaunched.approvedScripts()) != 0 {
		t.Fatalf("failed download changed fallback: %v, %+v, %v", enabled, statuses, err)
	}
	if requests != 2 {
		t.Fatal("reading state or relaunching retried a download")
	}
	mustApply("disable", "")
	mustApply("revoke", bundle.ID)
	state, err := relaunched.read()
	if err != nil || state.Enabled || len(state.Approvals) != 0 {
		t.Fatalf("disable/revoke not persisted: %+v (%v)", state, err)
	}
}

func TestChartScriptVerification(t *testing.T) {
	const contents = "/* test chart runtime */"
	const origin = "https://example.test"
	var redirected int
	client := chartHTTPClient()
	client.Transport = chartRoundTrip(func(r *http.Request) (*http.Response, error) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" || r.Header.Get("Referer") != "" {
			t.Error("chart download carried page credentials")
		}
		response := &http.Response{
			StatusCode: http.StatusOK,
			Header:     make(http.Header),
			Body:       io.NopCloser(strings.NewReader(contents)),
		}
		switch r.URL.Path {
		case "/valid":
		case "/corrupt":
			response.Body = io.NopCloser(strings.NewReader("not the approved bytes"))
		case "/redirect":
			response.StatusCode = http.StatusFound
			response.Header.Set("Location", "/destination")
		case "/destination":
			redirected++
		default:
			response.StatusCode = http.StatusNotFound
		}
		return response, nil
	})
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(contents)))
	bundle := charts.CDNBundle{ID: "test", Files: []charts.CDNFile{
		{URL: origin + "/valid", SHA256: digest},
		{URL: origin + "/valid", SHA256: digest},
	}}
	store := chartScriptStore{filepath.Join(t.TempDir(), "Chart Scripts")}
	if err := privateDir(store.directory); err != nil {
		t.Fatal(err)
	}
	for _, failure := range []string{"/missing", "/corrupt", "/redirect"} {
		bundle.Files[1].URL = origin + failure
		if err := store.download(context.Background(), client, bundle); err == nil {
			t.Fatalf("download accepted %s", failure)
		}
		if _, err := os.Stat(filepath.Join(store.directory, digest+".js")); !os.IsNotExist(err) {
			t.Fatalf("failed download published a partial bundle: %v", err)
		}
	}
	if redirected != 0 {
		t.Fatal("download followed a redirect")
	}
	bundle.Files[1].URL = origin + "/valid"
	if err := store.download(context.Background(), client, bundle); err != nil {
		t.Fatal(err)
	}
	if cached := store.cached(bundle); len(cached) != 2 || string(cached[0]) != contents {
		t.Fatal("verified bundle could not be read offline")
	}
	if err := os.WriteFile(filepath.Join(store.directory, digest+".js"), []byte("modified"), 0o600); err != nil {
		t.Fatal(err)
	}
	if cached := store.cached(bundle); cached != nil {
		t.Fatal("modified cache was accepted")
	}
}
