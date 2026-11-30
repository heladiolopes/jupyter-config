package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	assets "github.com/heladiolopes/jupyter-config"
	"golang.org/x/sys/unix"
)

type paths struct {
	config  string
	data    string
	state   string
	cache   string
	runtime string
}

func resolvePaths() (paths, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return paths{}, err
	}
	if !filepath.IsAbs(home) {
		return paths{}, errors.New("HOME must be an absolute path")
	}
	xdg := func(variable, fallback string) string {
		root := os.Getenv(variable)
		if !filepath.IsAbs(root) {
			root = filepath.Join(home, fallback)
		}
		return filepath.Join(root, "jlab")
	}
	p := paths{
		config: filepath.Join(home, ".config", "jlab"),
		data:   xdg("XDG_DATA_HOME", ".local/share"),
		state:  xdg("XDG_STATE_HOME", ".local/state"),
		cache:  xdg("XDG_CACHE_HOME", ".cache"),
	}
	p.runtime = filepath.Join(p.state, "runtime")
	if root := os.Getenv("XDG_RUNTIME_DIR"); filepath.IsAbs(root) && isPrivateDir(root) {
		p.runtime = filepath.Join(root, "jlab")
	}
	return p, nil
}

func isPrivateDir(path string) bool {
	var info unix.Stat_t
	return unix.Lstat(path, &info) == nil &&
		info.Uid == uint32(os.Geteuid()) && info.Mode&unix.S_IFMT == unix.S_IFDIR &&
		info.Mode&0o777 == 0o700
}

func privateDir(path string) error {
	if err := os.MkdirAll(path, 0o700); err != nil {
		return err
	}
	if !isPrivateDir(path) {
		return fmt.Errorf("%s must be a directory owned by the current user with mode 0700", path)
	}
	return nil
}

func withLock(path string, action func() error) error {
	lock, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer lock.Close()
	for {
		err = unix.Flock(int(lock.Fd()), unix.LOCK_EX)
		if !errors.Is(err, unix.EINTR) {
			break
		}
	}
	if err != nil {
		return err
	}
	return action()
}

func (p paths) app(parts ...string) string {
	return filepath.Join(append([]string{p.data, "app"}, parts...)...)
}

func (p paths) jupyter(parts ...string) string {
	return filepath.Join(append([]string{p.data, "jupyter"}, parts...)...)
}

func (p paths) python() (string, error) {
	python := p.app("venv", "bin", "python")
	if err := unix.Access(python, unix.X_OK); err != nil {
		return "", fmt.Errorf("JupyterLab environment unavailable at %s. Run jlab init", python)
	}
	return python, nil
}

func (p paths) jupyterEnv() []string {
	return overrideEnv(os.Environ(), map[string]string{
		"JUPYTER_CONFIG_DIR":      p.config,
		"JUPYTERLAB_SETTINGS_DIR": filepath.Join(p.config, "lab", "user-settings"),
		"JLAB_JUPYTER_DATA":       p.jupyter(),
	})
}

func (p paths) uvEnv() []string {
	return overrideEnv(os.Environ(), map[string]string{
		"UV_PROJECT_ENVIRONMENT": p.app("venv"),
		"UV_PYTHON_INSTALL_DIR":  p.app("python"),
		"UV_CACHE_DIR":           filepath.Join(p.cache, "uv"),
	})
}

// Tornado confines resolved static asset paths to the resolved static root.
func (p paths) invalidLabStaticLink() (string, error) {
	root, err := filepath.EvalSymlinks(p.app("venv", "share", "jupyter", "lab", "static"))
	if errors.Is(err, fs.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}

	var invalid string
	err = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Type()&fs.ModeSymlink == 0 {
			return nil
		}
		target, err := filepath.EvalSymlinks(path)
		if errors.Is(err, fs.ErrNotExist) {
			invalid = path
			return fs.SkipAll
		}
		if err != nil {
			return err
		}
		relative, err := filepath.Rel(root, target)
		if err != nil {
			return err
		}
		if relative == ".." || strings.HasPrefix(relative, ".."+string(os.PathSeparator)) {
			invalid = path
			return fs.SkipAll
		}
		return nil
	})
	return invalid, err
}

func overrideEnv(env []string, values map[string]string) []string {
	result := make([]string, 0, len(env)+len(values))
	for _, entry := range env {
		name, _, _ := strings.Cut(entry, "=")
		if _, overridden := values[name]; !overridden {
			result = append(result, entry)
		}
	}
	for name, value := range values {
		result = append(result, name+"="+value)
	}
	return result
}

// writeFile publishes a complete file even when a reader does not hold the lock.
func writeFile(path string, data []byte, replace bool) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".jlab-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err := file.Write(data); err != nil {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if replace {
		return os.Rename(file.Name(), path)
	}
	return os.Link(file.Name(), path)
}

func copyTree(source fs.FS, root, destination string, report io.Writer) error {
	return fs.WalkDir(source, root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		subpath := strings.TrimPrefix(strings.TrimPrefix(path, root), "/")
		target := filepath.Join(destination, filepath.FromSlash(subpath))
		if entry.IsDir() {
			return privateDir(target)
		}
		if entry.Type() != 0 {
			return fmt.Errorf("cannot import non-regular file %s", path)
		}
		return copyFile(source, path, target, report)
	})
}

func (p paths) seed() error {
	if err := copyTree(assets.Files, "_defaults", p.config, nil); err != nil {
		return err
	}
	if err := copyFile(assets.Files, ".python-version", filepath.Join(p.config, ".python-version"), nil); err != nil {
		return err
	}
	return copyDependencyPair(assets.Files, p.config, nil)
}

func (p paths) installExtensions() error {
	const name = "jlab-vim-editing"
	directory := p.jupyter("labextensions")
	if err := privateDir(directory); err != nil {
		return err
	}
	stage, err := os.MkdirTemp(p.jupyter(), ".labextension-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	if err := copyTree(assets.Extensions, "_extensions/"+name, stage, nil); err != nil {
		return err
	}
	target := filepath.Join(directory, name)
	if _, err := os.Lstat(target); errors.Is(err, fs.ErrNotExist) {
		return os.Rename(stage, target)
	} else if err != nil {
		return err
	}
	if !isPrivateDir(target) {
		return fmt.Errorf("invalid managed extension directory: %s", target)
	}
	return swapDirectories(stage, target)
}

func copyDependencyPair(source fs.FS, config string, report io.Writer) error {
	names := []string{"pyproject.toml", "uv.lock"}
	var existing int
	for _, name := range names {
		_, err := os.Lstat(filepath.Join(config, name))
		if err == nil {
			existing++
		} else if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	if existing == len(names) {
		if report != nil {
			fmt.Fprintln(report, "Kept existing pyproject.toml and uv.lock")
		}
		return nil
	}
	if existing != 0 {
		return errors.New("pyproject.toml and uv.lock must exist together in " + config)
	}

	manifest, err := fs.ReadFile(source, names[0])
	if err != nil {
		return err
	}
	lock, err := fs.ReadFile(source, names[1])
	if err != nil {
		return err
	}
	manifestPath := filepath.Join(config, names[0])
	if err := writeFile(manifestPath, manifest, false); err != nil {
		return err
	}
	if err := writeFile(filepath.Join(config, names[1]), lock, false); err != nil {
		return errors.Join(err, os.Remove(manifestPath))
	}
	return nil
}

func (p paths) importCheckout(source string, report io.Writer) error {
	dir, err := expandPath(source)
	if err != nil {
		return err
	}
	files := os.DirFS(dir)
	config := "config"
	if _, err := fs.Stat(files, config); errors.Is(err, fs.ErrNotExist) {
		config = "_defaults"
	}
	if err := copyFile(files, config+"/jupyter_server_config.py", filepath.Join(p.config, "jupyter_server_config.py"), report); err != nil {
		return fmt.Errorf("import checkout %s: %w", dir, err)
	}
	if err := copyDependencyPair(files, p.config, report); err != nil {
		return err
	}
	for _, item := range []struct{ source, destination string }{
		{config + "/lab/user-settings", filepath.Join(p.config, "lab", "user-settings")},
		{".state/share/jupyter/kernels", p.jupyter("kernels")},
	} {
		if _, err := fs.Stat(files, item.source); errors.Is(err, fs.ErrNotExist) {
			continue
		} else if err != nil {
			return err
		}
		if err := copyTree(files, item.source, item.destination, report); err != nil {
			return err
		}
	}
	return nil
}

func copyFile(source fs.FS, path, destination string, report io.Writer) error {
	data, err := fs.ReadFile(source, path)
	if err != nil {
		return err
	}
	if err := writeFile(destination, data, false); errors.Is(err, fs.ErrExist) {
		if report != nil {
			fmt.Fprintf(report, "Kept existing %s\n", destination)
		}
		return nil
	} else {
		return err
	}
}

func expandPath(path string) (string, error) {
	if path == "~" || strings.HasPrefix(path, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		path = filepath.Join(home, strings.TrimPrefix(strings.TrimPrefix(path, "~"), "/"))
	}
	return filepath.Abs(path)
}
