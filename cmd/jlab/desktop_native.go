//go:build linux || (darwin && cgo)

package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

const desktopAgent = "JLabDesktop/1 Native"
const externalChartsAgent = "JLabDesktopExternalCharts/1"
const desktopURLLimit = 65536

type desktopTarget struct {
	url         *url.URL
	token, root string
}

type nativeDesktopConfig struct {
	Server struct {
		URL             string   `json:"url"`
		Command         []string `json:"command"`
		CWD             string   `json:"cwd"`
		LocalRoot       string   `json:"local_root"`
		StartupTimeout  int      `json:"startup_timeout"`
		ShutdownTimeout int      `json:"shutdown_timeout"`
	} `json:"server"`
	Window struct {
		Width            int  `json:"width"`
		Height           int  `json:"height"`
		RememberSize     bool `json:"remember_size"`
		RememberPosition bool `json:"remember_position"`
	} `json:"window"`
	Browser struct {
		AllowExternalCharts bool     `json:"allow_external_charts"`
		Spellcheck          bool     `json:"spellcheck"`
		Devtools            bool     `json:"devtools"`
		OpenLocalHTML       bool     `json:"open_local_html"`
		AuthOrigins         []string `json:"auth_origins"`
	} `json:"browser"`
}

func decodeDesktopConfig(data []byte) (nativeDesktopConfig, error) {
	var config nativeDesktopConfig
	config.Server.URL = "http://127.0.0.1:8888/lab"
	config.Server.StartupTimeout, config.Server.ShutdownTimeout = 30, 10
	config.Window.Width, config.Window.Height = 1440, 900
	config.Window.RememberSize, config.Window.RememberPosition = true, true
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&config); err != nil {
		return config, errors.New("Invalid desktop configuration. Check the section names, option names and value types.")
	}
	return config, nil
}

var desktopSecretArg = regexp.MustCompile(`(?i)(?:^|[.-])(?:token|password)(?:=|$)|^JUPYTER_TOKEN=|[?&]token=`)
var desktopLabPath = regexp.MustCompile(`^(.*?/lab)(?:/(?:tree|workspaces)(?:/.*)?|/?)$`)

func validateDesktopConfig(data []byte, path string, override *desktopTarget) (nativeDesktopConfig, desktopTarget, error) {
	c, err := decodeDesktopConfig(data)
	var target desktopTarget
	if err != nil {
		return c, target, err
	}
	for _, limit := range []struct {
		name  string
		value int
	}{
		{"server.startup_timeout", c.Server.StartupTimeout}, {"server.shutdown_timeout", c.Server.ShutdownTimeout},
		{"window.width", c.Window.Width}, {"window.height", c.Window.Height},
	} {
		if limit.value < 1 || limit.value > 65535 {
			return c, target, fmt.Errorf("%s must be between 1 and 65535", limit.name)
		}
	}
	target, err = parseDesktopURL(c.Server.URL, false)
	if err != nil {
		return c, target, err
	}
	if len(c.Browser.AuthOrigins) != 0 {
		return c, target, errors.New("Remove browser.auth_origins from the macOS configuration. JLab Desktop allows only the selected loopback origin.")
	}
	if len(c.Server.Command) != 0 && c.Server.Command[0] == "" {
		return c, target, errors.New("Provide a server executable in server.command.")
	}
	for _, arg := range c.Server.Command {
		if strings.ContainsRune(arg, 0) || desktopSecretArg.MatchString(arg) {
			return c, target, errors.New("Remove invalid or authentication arguments from server.command.")
		}
	}
	if strings.ContainsRune(c.Server.CWD, 0) {
		return c, target, errors.New("Invalid server.cwd.")
	}
	if c.Server.CWD != "" && !filepath.IsAbs(c.Server.CWD) {
		c.Server.CWD = filepath.Join(filepath.Dir(path), c.Server.CWD)
	}
	if c.Server.LocalRoot != "" && !validDesktopRoot(c.Server.LocalRoot) {
		return c, target, errors.New("Use an absolute path for server.local_root.")
	}
	target.root = c.Server.LocalRoot
	if override != nil {
		target = *override
		c.Server.Command = nil
	}
	if !c.Browser.OpenLocalHTML || desktopLabPath.FindStringSubmatch(target.url.Path) == nil {
		target.root = ""
	}
	return c, target, nil
}

func validDesktopRoot(path string) bool {
	return filepath.IsAbs(path) && !strings.ContainsRune(path, 0)
}

func parseDesktopURL(value string, allowToken bool) (desktopTarget, error) {
	var target desktopTarget
	u, err := url.Parse(value)
	if err != nil || u.User != nil || u.Opaque != "" || (u.Scheme != "http" && u.Scheme != "https") {
		return target, errors.New("Expected a loopback HTTP(S) URL without embedded credentials.")
	}
	host := strings.ToLower(u.Hostname())
	switch host {
	case "127.0.0.1", "localhost", "::1":
	default:
		return target, errors.New("JLab Desktop on macOS requires a loopback server (127.0.0.1, localhost or [::1]).")
	}
	if host == "::1" {
		host = "[::1]"
	}
	port := u.Port()
	authority := host
	if port != "" {
		authority += ":" + port
		number, err := strconv.Atoi(port)
		if err != nil || !validPort(number) {
			return target, errors.New("Invalid port in the desktop URL.")
		}
		port = strconv.Itoa(number)
	}
	if !strings.EqualFold(authority, u.Host) {
		return target, errors.New("Invalid authority in the desktop URL.")
	}
	if (u.Scheme == "http" && port == "80") || (u.Scheme == "https" && port == "443") {
		port = ""
	}
	u.Host = host
	if port != "" {
		u.Host += ":" + port
	}
	if u.Path == "" {
		u.Path = "/"
	}
	query, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return target, errors.New("Invalid query in the desktop URL.")
	}
	for key, values := range query {
		switch strings.ToLower(key) {
		case "token", "password", "access_token":
			if key != "token" || !allowToken || len(values) != 1 || !validDesktopToken(values[0]) {
				return target, errors.New("Supply a single valid token through --url-stdin or use the Jupyter login page.")
			}
			target.token = values[0]
			query.Del(key)
			u.RawQuery, u.ForceQuery = query.Encode(), false
		}
	}
	for _, field := range strings.FieldsFunc(u.Fragment, func(r rune) bool { return r == '?' || r == '&' || r == '#' || r == ';' }) {
		key, _, _ := strings.Cut(field, "=")
		switch strings.ToLower(key) {
		case "token", "password", "access_token":
			return desktopTarget{}, errors.New("Remove credentials from the URL fragment.")
		}
	}
	target.url = u
	return target, nil
}

func validDesktopToken(value string) bool {
	if value == "" {
		return false
	}
	for _, r := range value {
		if r < 0x21 || r > 0x7e {
			return false
		}
	}
	return true
}

func readDesktopTarget(input io.Reader, terminal bool) (desktopTarget, error) {
	reader := bufio.NewReader(io.LimitReader(input, desktopURLLimit+1))
	line, err := reader.ReadString('\n')
	if (err != nil && err != io.EOF) || len(line) > desktopURLLimit {
		return desktopTarget{}, errors.New("Unable to read the desktop URL from stdin.")
	}
	target, err := parseDesktopURL(strings.TrimSpace(line), true)
	if err != nil || terminal {
		return target, err
	}
	root, readErr := reader.ReadString('\n')
	if (readErr != nil && readErr != io.EOF) || len(line)+len(root) > desktopURLLimit {
		return desktopTarget{}, errors.New("Unable to read the desktop project root from stdin.")
	}
	if root, haveRoot := strings.CutPrefix(strings.TrimRight(root, "\r\n"), "Root: "); haveRoot && validDesktopRoot(root) {
		target.root = root
	}
	return target, nil
}

func desktopOrigin(u *url.URL) string {
	return u.Scheme + "://" + u.Host
}

func desktopRuleList(u *url.URL, externalCharts bool) string {
	allow := func(origin, resource string) map[string]any {
		trigger := map[string]any{"url-filter": "^" + regexp.QuoteMeta(origin) + "/", "url-filter-is-case-sensitive": true}
		if resource != "" {
			trigger["resource-type"] = []string{resource}
		}
		return map[string]any{
			"trigger": trigger,
			"action":  map[string]string{"type": "ignore-previous-rules"},
		}
	}
	ws := "ws"
	if u.Scheme == "https" {
		ws = "wss"
	}
	rules := []map[string]any{
		{"trigger": map[string]string{"url-filter": "^[a-z][a-z0-9+.-]*://"}, "action": map[string]string{"type": "block"}},
		allow(desktopOrigin(u), ""),
		allow(ws+"://"+u.Host, ""),
	}
	if externalCharts {
		rules = append(rules,
			allow("https://cdn.jsdelivr.net", "script"),
			allow("https://cdn.plot.ly", "script"),
			map[string]any{
				"trigger": map[string]any{"url-filter": "^https://", "resource-type": []string{"raw"}},
				"action":  map[string]string{"type": "ignore-previous-rules"},
			},
			map[string]any{
				"trigger": map[string]string{"url-filter": "^https://[^/?#]+@"},
				"action":  map[string]string{"type": "block"},
			},
		)
	}
	for _, key := range []string{"token", "password", "access_token"} {
		rules = append(rules, map[string]any{
			"trigger": map[string]string{"url-filter": "^https?://.*[?&]" + key + "="},
			"action":  map[string]string{"type": "block"},
		})
	}
	data, _ := json.Marshal(rules)
	return string(data)
}

var nativeLoopbackClient = &http.Client{
	Timeout:       loopbackClient.Timeout,
	CheckRedirect: loopbackClient.CheckRedirect,
	Transport: &http.Transport{
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			dialer := net.Dialer{}
			if host == "localhost" {
				// Keep authentication on loopback even if the system's
				// localhost lookup has been redirected.
				conn, err := dialer.DialContext(ctx, network, net.JoinHostPort("127.0.0.1", port))
				if err == nil {
					return conn, nil
				}
				host = "::1"
			}
			if ip := net.ParseIP(host); ip == nil || !ip.IsLoopback() {
				return nil, errors.New("desktop connection requires a loopback address")
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(host, port))
		},
	},
}

// Authenticate outside WebKit so its redirect machinery never sees the token.
// Cookies are interpreted against the authenticated URL by the native store.
func desktopCookies(ctx context.Context, target *desktopTarget) ([]string, error) {
	token := target.token
	target.token = ""
	if token == "" {
		return nil, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.url.String(), nil)
	if err != nil {
		return nil, errors.New("Invalid Jupyter authentication URL.")
	}
	req.Header.Set("Authorization", "token "+token)
	req.Header.Set("User-Agent", desktopAgent)
	response, err := nativeLoopbackClient.Do(req)
	if err != nil {
		return nil, errors.New("Unable to authenticate with Jupyter. Check the server URL and TLS trust.")
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 && response.StatusCode < 400 {
		next, err := response.Location()
		if err != nil {
			return nil, errors.New("Invalid redirect from Jupyter.")
		}
		redirect, err := parseDesktopURL(next.String(), false)
		if err != nil || desktopOrigin(redirect.url) != desktopOrigin(target.url) {
			return nil, errors.New("Jupyter redirected outside the selected origin or included credentials in a redirect.")
		}
	} else if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, errors.New("Jupyter rejected the initial authentication request.")
	}
	if len(response.Cookies()) == 0 {
		return nil, errors.New("Jupyter did not establish a login session. Check the token or sign in through the Jupyter login page.")
	}
	return response.Header.Values("Set-Cookie"), nil
}

func desktopHTMLPath(root, relative string) (string, error) {
	if strings.ContainsRune(relative, 0) || !filepath.IsLocal(relative) {
		return "", errors.New("Expected a project-relative HTML file path.")
	}
	for _, part := range strings.Split(relative, "/") {
		if part == "" || part == "." || part == ".." {
			return "", errors.New("Expected a project-relative HTML file path.")
		}
	}
	ext := strings.ToLower(filepath.Ext(relative))
	if ext != ".html" && ext != ".htm" {
		return "", errors.New("Expected a project-relative HTML file path.")
	}
	message := errors.New("Unable to open an HTML file from the local project.")
	dir, err := canonicalRoot(root)
	if err != nil {
		return "", message
	}
	path, err := filepath.EvalSymlinks(filepath.Join(dir, relative))
	if err != nil {
		return "", message
	}
	within, err := filepath.Rel(dir, path)
	if err != nil || !filepath.IsLocal(within) {
		return "", message
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return "", message
	}
	return path, nil
}
