package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/unix"
)

const (
	shutdownGrace = 10 * time.Second
	terminateWait = 5 * time.Second
	killWait      = 5 * time.Second
)

func (a app) stop(name, expectedGeneration string, force bool) (bool, error) {
	if err := privateDir(a.store.dir(name)); err != nil {
		return false, err
	}
	var wasActive bool
	err := withLock(filepath.Join(a.store.dir(name), "stop.lock"), func() error {
		var err error
		wasActive, err = a.stopLocked(name, expectedGeneration, force)
		return err
	})
	return wasActive, err
}

func (a app) stopLocked(name, expectedGeneration string, force bool) (bool, error) {
	var meta *session
	var active bool
	err := a.store.update(func() error {
		var err error
		meta, err = a.store.read(name)
		if err != nil || meta == nil {
			return err
		}
		if meta.Phase == stopped || expectedGeneration != "" && expectedGeneration != meta.Generation {
			meta = nil
			return nil
		}
		active, err = meta.alive()
		if err != nil {
			return err
		}
		// Prevent kernels queued in the server from joining after this snapshot.
		meta.Phase = stopping
		return a.store.write(meta)
	})
	if err != nil || meta == nil {
		return active, err
	}

	if active {
		if err := a.shutdown(meta, force); err != nil {
			return active, fmt.Errorf("session %q did not stop: %w. See %s", name, err, a.store.log(name))
		}
	}

	err = a.store.update(func() error {
		current, err := a.store.read(name)
		if err != nil || current == nil || current.Generation != meta.Generation {
			return err
		}
		if err := a.removeRuntime(current); err != nil {
			return err
		}
		current.Phase = stopped
		current.Server = processSession{}
		current.Kernels = nil
		current.Token, current.Generation, current.Runtime = "", "", ""
		return a.store.write(current)
	})
	return active, err
}

func (a app) removeRuntime(meta *session) error {
	if meta.Runtime == "" {
		return nil
	}
	// The recorded location can outlive the invoking shell's XDG_RUNTIME_DIR.
	parent := filepath.Dir(meta.Runtime)
	if !filepath.IsAbs(meta.Runtime) || filepath.Base(meta.Runtime) != meta.Name+"-"+meta.Generation ||
		(parent != filepath.Join(a.store.root, "runtime") && filepath.Base(parent) != "jlab") {
		return fmt.Errorf("invalid runtime path for session %q", meta.Name)
	}
	if !isPrivateDir(parent) {
		// An OS-managed runtime directory can disappear at logout.
		if _, err := os.Lstat(parent); errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("runtime directory is no longer private: %s", parent)
	}
	return os.RemoveAll(meta.Runtime)
}

func (a app) shutdown(meta *session, force bool) error {
	if !force {
		if serverAlive, err := matches(meta.Server.Child); err == nil && serverAlive && meta.hasServerInfo() {
			if response, err := meta.request(context.Background(), http.MethodPost, "/api/shutdown"); err == nil {
				response.Body.Close()
				if response.StatusCode >= 200 && response.StatusCode < 300 {
					if gone, err := waitGone(meta, shutdownGrace); err != nil || gone {
						return err
					}
				}
			}
		}
		if err := a.rememberMembers(meta); err != nil {
			return err
		}
		termErr := meta.signal(unix.SIGTERM)
		if gone, err := waitGone(meta, terminateWait); err != nil {
			return errors.Join(termErr, err)
		} else if gone {
			return nil
		}
	}
	if err := a.rememberMembers(meta); err != nil {
		return err
	}
	killErr := meta.signal(unix.SIGKILL)
	gone, err := waitGone(meta, killWait)
	if err != nil {
		return errors.Join(killErr, err)
	}
	if gone {
		return nil
	}
	return errors.Join(killErr, errors.New("managed processes are still alive"))
}

func (a app) rememberMembers(meta *session) error {
	groups := []*processSession{&meta.Server}
	for index := range meta.Kernels {
		groups = append(groups, &meta.Kernels[index])
	}
	for _, group := range groups {
		members, err := group.members()
		if err != nil {
			return err
		}
		group.Members = members
	}
	return a.store.update(func() error {
		current, err := a.store.read(meta.Name)
		if err != nil {
			return err
		}
		if current == nil || current.Generation != meta.Generation || current.Phase != stopping {
			return fmt.Errorf("session %q changed during shutdown", meta.Name)
		}
		return a.store.write(meta)
	})
}

func waitGone(meta *session, duration time.Duration) (bool, error) {
	deadline := time.Now().Add(duration)
	for {
		alive, err := meta.alive()
		if err != nil || !alive {
			return !alive, err
		}
		if time.Now().After(deadline) {
			return false, nil
		}
		time.Sleep(pollInterval)
	}
}

func (a app) restart(ctx context.Context, name, root, cwd string, port int) error {
	old, err := a.store.selectSession(name, cwd)
	if err != nil {
		return err
	}
	if old == nil {
		if root == "" {
			root = cwd
		}
		project, err := canonicalRoot(root)
		if err != nil {
			return err
		}
		return a.start(ctx, launchOptions{name: name, root: project, port: port})
	}

	if root == "" {
		root = old.Root
	}
	root, err = canonicalRoot(root)
	if err != nil {
		return err
	}
	if port == 0 {
		port = old.Port
	}
	if _, err := a.paths.python(); err != nil {
		return err
	}
	if err := privateDir(a.store.dir(old.Name)); err != nil {
		return err
	}

	var reserved *session
	var launched bool
	err = withLock(filepath.Join(a.store.dir(old.Name), "stop.lock"), func() error {
		if err := a.store.update(func() error {
			all, err := a.store.all()
			if err != nil {
				return err
			}
			others := make([]*session, 0, len(all))
			for _, other := range all {
				if other.Name == old.Name {
					if other.Generation != old.Generation || !other.Started.Equal(old.Started) {
						return fmt.Errorf("session %q changed while preparing restart", old.Name)
					}
					continue
				}
				others = append(others, other)
				if sameRoot(other.Root, root) {
					if alive, err := other.alive(); err != nil {
						return err
					} else if alive {
						return fmt.Errorf("project %s already has session %q", root, other.Name)
					}
				}
			}
			if ownPort, err := matches(old.Server.Child); err != nil {
				return err
			} else if port != old.Port || !ownPort {
				_, err := availablePort(others, port)
				return err
			}
			return nil
		}); err != nil {
			return err
		}
		if _, err := a.stopLocked(old.Name, old.Generation, false); err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		reserved, launched, err = a.reserve(launchOptions{
			name: old.Name, root: root, port: port, replacing: old.Root,
		})
		return err
	})
	if err != nil {
		return err
	}
	return a.awaitStart(ctx, reserved, launched)
}
