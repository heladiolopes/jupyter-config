//go:build darwin && cgo

package main

/*
#cgo CFLAGS: -fobjc-arc
#cgo LDFLAGS: -framework Foundation -framework AppKit -framework WebKit -framework JavaScriptCore
#include <stdlib.h>
#include "desktop_mac.h"
*/
import "C"

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unsafe"

	assets "github.com/heladiolopes/jupyter-config"
	"github.com/heladiolopes/jupyter-config/desktop/charts"
)

func init() {
	if len(os.Args) > 1 && os.Args[1] == "desktop" {
		runtime.LockOSThread()
	}
}

type desktopWindowOptions struct {
	URL, Rules, LocalRoot, LabPath, UserAgent            string
	Cookies                                              []string
	Width, Height                                        int
	RememberSize, RememberPosition, Spellcheck, Devtools bool
	Saved                                                json.RawMessage
	ActiveChartScripts                                   []string
	AllowExternalCharts                                  bool
}

func nativeSupportDirectory() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "Library", "Application Support", "JLab Desktop"), nil
}

func (a app) desktop(ctx context.Context, name, config string, stdin bool) error {
	directory, err := nativeSupportDirectory()
	if err != nil {
		return err
	}
	statePath := filepath.Join(directory, "window.json")
	lifetime, cancel := context.WithCancel(ctx)
	defer cancel()
	finished := make(chan error, 1)
	go func() {
		err := a.prepareNativeWindow(lifetime, name, config, stdin, directory, statePath)
		if err != nil && lifetime.Err() == nil {
			message := C.CString(err.Error())
			C.jlab_show_error(message, 1)
			C.free(unsafe.Pointer(message))
		}
		finished <- err
	}()
	signalDone := make(chan struct{})
	go func() {
		<-lifetime.Done()
		C.jlab_stop_app()
		close(signalDone)
	}()

	var failed C.int
	state := C.jlab_run_app(&failed, unsafe.Pointer(unsafe.SliceData(assets.DesktopIcon)), C.size_t(len(assets.DesktopIcon)))
	cancel()
	err = <-finished
	<-signalDone
	if state != nil {
		if writeErr := os.MkdirAll(directory, 0o700); writeErr == nil {
			if writeErr = writeFile(statePath, []byte(C.GoString(state)), true); writeErr != nil {
				fmt.Fprintln(a.err, "JLab Desktop could not save the window state.")
			}
		} else {
			fmt.Fprintln(a.err, "JLab Desktop could not save the window state.")
		}
		C.free(unsafe.Pointer(state))
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err == nil && failed != 0 {
		return errors.New("JLab Desktop could not open the Jupyter window.")
	}
	return err
}

func (a app) prepareNativeWindow(ctx context.Context, name, config string, stdin bool, directory, statePath string) error {
	path := filepath.Join(directory, "config.toml")
	var override *desktopTarget
	var project *session
	var err error
	switch {
	case config != "":
		path, err = desktopConfigPath(config)
	case stdin:
		type result struct {
			target desktopTarget
			err    error
		}
		input := make(chan result, 1)
		go func() {
			info, _ := os.Stdin.Stat()
			target, err := readDesktopTarget(os.Stdin, info != nil && info.Mode()&os.ModeCharDevice != 0)
			input <- result{target, err}
		}()
		select {
		case result := <-input:
			override, err = &result.target, result.err
		case <-ctx.Done():
			return nil
		}
	default:
		project, err = a.desktopSession(ctx, name)
		if err == nil {
			target, parseErr := parseDesktopURL(project.address()+"/lab", false)
			if parseErr != nil || !validDesktopToken(project.Token) {
				return errors.New("Invalid connection information in the Jupyter session.")
			}
			target.token, target.root = project.Token, project.Root
			override = &target
		}
	}
	if err != nil {
		return err
	}
	data, err := readDesktopTOML(path, config == "")
	if err != nil {
		return err
	}
	settings, target, err := validateDesktopConfig(data, path, override)
	if err != nil {
		return err
	}
	var owned *desktopServer
	if len(settings.Server.Command) != 0 {
		owned, err = startDesktopServer(ctx, settings, &target)
		if err != nil {
			return err
		}
		defer owned.stop()
	}
	// Configuration and input processing may have outlasted the server.
	if project != nil && !project.ready(ctx) {
		return fmt.Errorf("session %q is no longer ready", project.Name)
	}
	cookies, err := desktopCookies(ctx, &target)
	if err != nil {
		return err
	}
	saved, _ := os.ReadFile(statePath)
	if !json.Valid(saved) {
		saved = nil
	}
	externalCharts := settings.Browser.AllowExternalCharts
	agent := desktopAgent
	if externalCharts {
		agent += " " + externalChartsAgent
	}
	options := desktopWindowOptions{
		URL: target.url.String(), Rules: desktopRuleList(target.url, externalCharts), LocalRoot: target.root,
		Cookies: cookies, UserAgent: agent, AllowExternalCharts: externalCharts,
		Width: settings.Window.Width, Height: settings.Window.Height,
		RememberSize: settings.Window.RememberSize, RememberPosition: settings.Window.RememberPosition,
		Spellcheck: settings.Browser.Spellcheck, Devtools: settings.Browser.Devtools, Saved: saved,
	}
	if path := desktopLabPath.FindStringSubmatch(target.url.Path); path != nil {
		options.LabPath = path[1]
	}
	var chartScript *C.char
	if options.LabPath != "" {
		var active map[string][][]byte
		if !externalCharts {
			active = (chartScriptStore{filepath.Join(directory, "Chart Scripts")}).approvedScripts()
			for _, bundle := range charts.Catalog() {
				if active[bundle.ID] != nil {
					options.ActiveChartScripts = append(options.ActiveChartScripts, bundle.ID)
				}
			}
		}
		chartScript = C.CString(charts.Script(options.LabPath, active, externalCharts))
	}
	payload, err := json.Marshal(options)
	if err != nil {
		C.free(unsafe.Pointer(chartScript))
		return errors.New("Unable to prepare the desktop window.")
	}
	if ctx.Err() == nil {
		message := C.CString(string(payload))
		C.jlab_show_window(message, chartScript)
		C.free(unsafe.Pointer(message))
	}
	C.free(unsafe.Pointer(chartScript))
	if owned == nil {
		<-ctx.Done()
		return nil
	}
	select {
	case <-ctx.Done():
		return nil
	case <-owned.exited:
		if ctx.Err() == nil {
			message := C.CString("The local Jupyter server stopped.")
			C.jlab_show_error(message, 0)
			C.free(unsafe.Pointer(message))
		}
		<-ctx.Done()
		return nil
	}
}

func readDesktopTOML(path string, optional bool) ([]byte, error) {
	file, err := os.Open(path)
	if optional && errors.Is(err, os.ErrNotExist) {
		return []byte("{}"), nil
	}
	if err != nil {
		return nil, errors.New("Unable to open the desktop configuration.")
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil, errors.New("Desktop configuration must be a regular file.")
	}
	const limit = 1 << 20
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || len(data) > limit || strings.ContainsRune(string(data), 0) {
		return nil, errors.New("Unable to read the desktop configuration.")
	}
	parser, source := C.CString(assets.DesktopTOML), C.CString(string(data))
	defer C.free(unsafe.Pointer(parser))
	defer C.free(unsafe.Pointer(source))
	parsed := C.jlab_parse_toml(parser, source)
	if parsed == nil {
		return nil, errors.New("Invalid desktop TOML. Check the syntax and configuration values.")
	}
	defer C.free(unsafe.Pointer(parsed))
	return []byte(C.GoString(parsed)), nil
}

//export jlab_allowed_navigation
func jlab_allowed_navigation(address, origin *C.char) C.int {
	target, err := parseDesktopURL(C.GoString(address), false)
	if err == nil && desktopOrigin(target.url) == C.GoString(origin) {
		return 1
	}
	return 0
}

//export jlab_local_html
func jlab_local_html(root, path *C.char) *C.char {
	file, err := desktopHTMLPath(C.GoString(root), C.GoString(path))
	if err != nil {
		return nil
	}
	return C.CString(file)
}

//export jlab_chart_settings
func jlab_chart_settings(action, bundleID *C.char) *C.char {
	type panel struct {
		Enabled bool                `json:"enabled"`
		Bundles []chartScriptStatus `json:"bundles"`
		Error   string              `json:"error,omitempty"`
	}
	var result panel
	directory, err := nativeSupportDirectory()
	if err == nil {
		store := chartScriptStore{filepath.Join(directory, "Chart Scripts")}
		if command := C.GoString(action); command != "" {
			ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
			defer cancel()
			client := chartHTTPClient()
			defer client.CloseIdleConnections()
			if applyErr := store.apply(ctx, client, command, C.GoString(bundleID)); applyErr != nil {
				result.Error = applyErr.Error()
			}
		}
		result.Enabled, result.Bundles, err = store.status()
	}
	if err != nil {
		result.Error = "Unable to read chart script preferences in Application Support."
	}
	data, _ := json.Marshal(result)
	return C.CString(string(data))
}
