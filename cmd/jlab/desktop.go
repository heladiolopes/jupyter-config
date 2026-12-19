package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"

	assets "github.com/heladiolopes/jupyter-config"
)

func (a app) desktop(ctx context.Context, name, config string, stdin bool) error {
	var input io.Reader
	var project *session
	args := []string{"--url-stdin"}
	switch {
	case config != "":
		path, err := expandPath(config)
		if err != nil {
			return err
		}
		info, err := os.Stat(path)
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return errors.New("desktop configuration must be a regular file")
		}
		args = []string{"--config", path}
	case stdin:
		input = os.Stdin
	default:
		var cwd string
		var err error
		if name == "" {
			cwd, err = canonicalRoot("")
			if err != nil {
				return err
			}
		}
		project, err = a.store.selectSession(name, cwd)
		if err != nil {
			return err
		}
		phase, err := sessionPhase(project)
		if err != nil {
			return err
		}
		if phase == stopped {
			if name != "" {
				return fmt.Errorf("session %q is stopped; run jlab start --session %s from its project", name, name)
			}
			return errors.New("no running session for this project; run jlab start")
		}
		if phase == stopping || !project.ready(ctx) {
			return fmt.Errorf("session %q is not ready; check jlab status --session %s", project.Name, project.Name)
		}
	}

	release, err := electronFor(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		return err
	}
	root := filepath.Join(a.paths.data, "desktop")
	binary, application, err := prepareDesktop(ctx, root, release, a.err)
	if err != nil {
		return err
	}
	if project != nil {
		// A first download can outlast the project. Recheck process identity
		// before passing credentials to a port that may have changed hands.
		if !project.ready(ctx) {
			return fmt.Errorf("session %q is no longer ready", project.Name)
		}
		// os/exec copies a non-file Reader through a private pipe.
		input = strings.NewReader(project.address() + "/lab?token=" + url.QueryEscape(project.Token) + "\n")
		args = append(args, "--local-root", project.Root)
	}
	cmd := exec.CommandContext(ctx, binary, append([]string{application}, args...)...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = input, a.out, a.err
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	return cmd.Run()
}

func prepareDesktop(ctx context.Context, root string, release electronRelease, progress io.Writer) (string, string, error) {
	if err := privateDir(root); err != nil {
		return "", "", err
	}
	var binary, application string
	err := withLock(filepath.Join(root, "install.lock"), func() error {
		var err error
		binary, err = release.install(ctx, filepath.Join(root, "runtimes"), progress)
		if err != nil {
			return err
		}
		application, err = installUI(filepath.Join(root, "applications"))
		return err
	})
	return binary, application, err
}

func installUI(dir string) (string, error) {
	ui, err := fs.Sub(assets.Desktop, "desktop")
	if err != nil {
		return "", err
	}
	hash := sha256.New()
	err = fs.WalkDir(ui, ".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		data, err := fs.ReadFile(ui, path)
		if err != nil {
			return err
		}
		fmt.Fprintf(hash, "%s:%x\n", path, sha256.Sum256(data))
		return nil
	})
	if err != nil {
		return "", err
	}
	target := filepath.Join(dir, fmt.Sprintf("%x", hash.Sum(nil)))
	if isPrivateDir(target) {
		return target, nil
	}
	if err := privateDir(dir); err != nil {
		return "", err
	}
	stage, err := os.MkdirTemp(dir, ".app-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(stage)
	if err := copyTree(ui, ".", stage, nil); err != nil {
		return "", err
	}
	return target, os.Rename(stage, target)
}
