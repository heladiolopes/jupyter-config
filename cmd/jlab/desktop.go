package main

import (
	"context"
	"errors"
	"fmt"
	"os"
)

func desktopConfigPath(config string) (string, error) {
	path, err := expandPath(config)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("desktop configuration must be a regular file")
	}
	return path, nil
}

func (a app) desktopSession(ctx context.Context, name string) (*session, error) {
	var cwd string
	var err error
	if name == "" {
		cwd, err = canonicalRoot("")
		if err != nil {
			return nil, err
		}
	}
	project, err := a.store.selectSession(name, cwd)
	if err != nil {
		return nil, err
	}
	phase, err := sessionPhase(project)
	if err != nil {
		return nil, err
	}
	if phase == stopped {
		if name != "" {
			return nil, fmt.Errorf("session %q is stopped; run jlab start --session %s from its project", name, name)
		}
		return nil, errors.New("no running session for this project; run jlab start")
	}
	if phase == stopping || !project.ready(ctx) {
		return nil, fmt.Errorf("session %q is not ready; check jlab status --session %s", project.Name, project.Name)
	}
	return project, nil
}
