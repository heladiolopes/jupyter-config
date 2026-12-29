package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/heladiolopes/jupyter-config/desktop/charts"
)

const chartScriptLimit = 12 << 20

type chartScriptStore struct {
	directory string
}

type chartScriptPreferences struct {
	Enabled   bool              `json:"enabled"`
	Approvals map[string]string `json:"approvals"`
}

type chartScriptStatus struct {
	charts.CDNBundle
	Approved bool `json:"approved"`
	Cached   bool `json:"cached"`
}

func (s chartScriptStore) read() (chartScriptPreferences, error) {
	state := chartScriptPreferences{Approvals: make(map[string]string)}
	data, err := os.ReadFile(filepath.Join(s.directory, "preferences.json"))
	if errors.Is(err, os.ErrNotExist) {
		return state, nil
	}
	if err != nil {
		return state, err
	}
	err = json.Unmarshal(data, &state)
	if state.Approvals == nil {
		state.Approvals = make(map[string]string)
	}
	return state, err
}

func (s chartScriptStore) update(change func(*chartScriptPreferences)) error {
	if err := privateDir(s.directory); err != nil {
		return err
	}
	return withLock(filepath.Join(s.directory, "lock"), func() error {
		state, err := s.read()
		if err != nil {
			return err
		}
		change(&state)
		data, err := json.Marshal(state)
		if err != nil {
			return err
		}
		return writeFile(filepath.Join(s.directory, "preferences.json"), data, true)
	})
}

func chartApproval(bundle charts.CDNBundle) string {
	digest := sha256.New()
	for _, file := range bundle.Files {
		fmt.Fprintln(digest, file.URL, file.SHA256)
	}
	return hex.EncodeToString(digest.Sum(nil))
}

func (s chartScriptStore) cached(bundle charts.CDNBundle) [][]byte {
	sources := make([][]byte, 0, len(bundle.Files))
	for _, file := range bundle.Files {
		path := filepath.Join(s.directory, file.SHA256+".js")
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() > chartScriptLimit {
			return nil
		}
		cached, err := os.Open(path)
		if err != nil {
			return nil
		}
		data, err := verifiedChartScript(cached, file.SHA256)
		cached.Close()
		if err != nil {
			return nil
		}
		sources = append(sources, data)
	}
	return sources
}

// Take one snapshot for the life of the native window, including navigations.
func (s chartScriptStore) approvedScripts() map[string][][]byte {
	state, err := s.read()
	if err != nil || !state.Enabled {
		return nil
	}
	active := make(map[string][][]byte)
	for _, bundle := range charts.Catalog() {
		if state.Approvals[bundle.ID] == chartApproval(bundle) {
			if sources := s.cached(bundle); sources != nil {
				active[bundle.ID] = sources
			}
		}
	}
	return active
}

func (s chartScriptStore) status() (bool, []chartScriptStatus, error) {
	state, err := s.read()
	if err != nil {
		return false, nil, err
	}
	var statuses []chartScriptStatus
	for _, bundle := range charts.Catalog() {
		approved := state.Approvals[bundle.ID] == chartApproval(bundle)
		statuses = append(statuses, chartScriptStatus{
			CDNBundle: bundle, Approved: approved, Cached: approved && s.cached(bundle) != nil,
		})
	}
	return state.Enabled, statuses, nil
}

func chartHTTPClient() *http.Client {
	// Independent transport with no cookies, proxy credentials, client
	// certificates, Jupyter headers, or redirect following.
	return &http.Client{
		Transport: &http.Transport{},
		Timeout:   20 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func verifiedChartScript(source io.Reader, expected string) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(source, chartScriptLimit+1))
	if err != nil {
		return nil, err
	}
	if len(data) > chartScriptLimit {
		return nil, errors.New("The chart script exceeds the download limit.")
	}
	digest := sha256.Sum256(data)
	if hex.EncodeToString(digest[:]) != expected {
		return nil, errors.New("The chart script did not match its catalog SHA-256 digest.")
	}
	return data, nil
}

func fetchChartScript(ctx context.Context, client *http.Client, file charts.CDNFile) ([]byte, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, file.URL, nil)
	if err != nil || request.URL.Scheme != "https" || request.URL.User != nil {
		return nil, errors.New("Invalid chart catalog URL.")
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, errors.New("The chart CDN could not be reached.")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("The chart CDN returned HTTP %d.", response.StatusCode)
	}
	return verifiedChartScript(response.Body, file.SHA256)
}

// Once all files have passed verification, publish the bytes to the cache.
// Preferences are independent so a failed download can be retried explicitly
// and a concurrent revocation cannot be undone by a download's completion.
func (s chartScriptStore) download(ctx context.Context, client *http.Client, bundle charts.CDNBundle) error {
	var sources [][]byte
	for _, file := range bundle.Files {
		data, err := fetchChartScript(ctx, client, file)
		if err != nil {
			return err
		}
		sources = append(sources, data)
	}
	for i, file := range bundle.Files {
		if err := writeFile(filepath.Join(s.directory, file.SHA256+".js"), sources[i], true); err != nil {
			return errors.New("Unable to save the verified scripts in Application Support.")
		}
	}
	return nil
}

func (s chartScriptStore) apply(ctx context.Context, client *http.Client, action, id string) error {
	switch action {
	case "enable", "disable":
		return s.update(func(state *chartScriptPreferences) { state.Enabled = action == "enable" })
	case "allow", "retry", "revoke":
		for _, bundle := range charts.Catalog() {
			if bundle.ID != id {
				continue
			}
			switch action {
			case "revoke":
				return s.update(func(state *chartScriptPreferences) { delete(state.Approvals, id) })
			case "retry":
				state, err := s.read()
				if err != nil {
					return err
				}
				if !state.Enabled || state.Approvals[id] != chartApproval(bundle) {
					return errors.New("Enable chart CDN mode and approve this runtime to retry.")
				}
			case "allow":
				var enabled bool
				err := s.update(func(state *chartScriptPreferences) {
					enabled = state.Enabled
					if enabled {
						state.Approvals[id] = chartApproval(bundle)
					}
				})
				if err != nil {
					return err
				}
				if !enabled {
					return errors.New("Enable chart CDN mode to approve this runtime.")
				}
			}
			if s.cached(bundle) != nil {
				return nil
			}
			return s.download(ctx, client, bundle)
		}
	}
	return errors.New("Unknown chart script action.")
}
