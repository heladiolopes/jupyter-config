//go:build !linux && (!darwin || !cgo)

package main

import (
	"context"
	"errors"
	"runtime"
)

func (a app) desktop(_ context.Context, _, _ string, _ bool) error {
	if runtime.GOOS == "darwin" {
		return errors.New("JLab Desktop requires cgo on macOS. Install the Apple Command Line Tools (xcode-select --install), then reinstall jlab with CGO_ENABLED=1")
	}
	return errors.New("JLab Desktop is unavailable on this platform")
}
