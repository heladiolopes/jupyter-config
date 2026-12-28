//go:build linux

package main

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Keep these pins in sync with desktop/package.json and Electron's SHASUMS256.txt.
const electronVersion = "45.8.1"

type electronRelease struct {
	id, url, sha256, executable string
}

func electronFor(platform, arch string) (electronRelease, error) {
	var digest string
	switch platform + "/" + arch {
	case "linux/amd64":
		digest = "d481723fa62485b11f9fb475f8d22b4d5646f39a500d4b4767f105c98140ed97"
	case "darwin/amd64":
		digest = "437f2d5572d70ba33109620f246045075849a2042bc2f3c487cf04adb1f5752f"
	case "darwin/arm64":
		digest = "953b6663354bfe9cc51a2a75eb272d1f661a5c508bb0dab0f00cc94325d595ac"
	default:
		return electronRelease{}, fmt.Errorf("JLab Desktop is unavailable for %s/%s", platform, arch)
	}
	executable := "electron"
	if platform == "darwin" {
		executable = "Electron.app/Contents/MacOS/Electron"
	}
	if arch == "amd64" {
		arch = "x64"
	}
	id := electronVersion + "-" + platform + "-" + arch
	return electronRelease{
		id: id, executable: executable, sha256: digest,
		url: "https://github.com/electron/electron/releases/download/v" + electronVersion + "/electron-v" + id + ".zip",
	}, nil
}

func (r electronRelease) install(ctx context.Context, dir string, progress io.Writer) (string, error) {
	target := filepath.Join(dir, r.id)
	binary := filepath.Join(target, r.executable)
	if isPrivateDir(target) && executableFile(binary) {
		return binary, nil
	}
	if err := privateDir(dir); err != nil {
		return "", err
	}
	stage, err := os.MkdirTemp(dir, ".download-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(stage)

	fmt.Fprintf(progress, "Downloading Electron %s for JLab Desktop…\n", r.id)
	archive := filepath.Join(stage, "runtime.zip")
	if err := r.download(ctx, archive); err != nil {
		return "", fmt.Errorf("download Electron: %w", err)
	}
	unpacked := filepath.Join(stage, "unpacked")
	if err := unpackElectron(ctx, archive, unpacked); err != nil {
		return "", fmt.Errorf("extract Electron: %w", err)
	}
	if !executableFile(filepath.Join(unpacked, r.executable)) {
		return "", errors.New("missing executable in Electron archive")
	}
	if isPrivateDir(target) {
		// An incomplete installation can be repaired without exposing a gap.
		err = swapDirectories(unpacked, target)
	} else {
		err = os.Rename(unpacked, target)
	}
	return binary, err
}

func executableFile(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0o100 != 0
}

func (r electronRelease) download(ctx context.Context, path string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, r.url, nil)
	if err != nil {
		return err
	}
	client := http.Client{Timeout: 15 * time.Minute}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("unexpected response %s", res.Status)
	}
	out, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	hash := sha256.New()
	_, err = io.Copy(io.MultiWriter(hash, out), io.LimitReader(res.Body, 512<<20))
	if err := errors.Join(err, out.Close()); err != nil {
		return err
	}
	if fmt.Sprintf("%x", hash.Sum(nil)) != r.sha256 {
		return errors.New("Electron SHA-256 checksum mismatch")
	}
	return nil
}

// Extract into a new directory. macOS frameworks need relative symlinks.
// Create them last so file writes can never follow a link from the archive.
func unpackElectron(ctx context.Context, archive, dir string) error {
	z, err := zip.OpenReader(archive)
	if err != nil {
		return err
	}
	defer z.Close()
	if err := os.Mkdir(dir, 0o700); err != nil {
		return err
	}
	links := make(map[string]string)
	for _, entry := range z.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		name := strings.TrimSuffix(entry.Name, "/")
		if !fs.ValidPath(name) || name == "." {
			return fmt.Errorf("invalid archive path %q", name)
		}
		path := filepath.Join(dir, name)
		if entry.Mode().IsDir() {
			if err := os.MkdirAll(path, 0o700); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return err
		}
		if entry.Mode().Type() == os.ModeSymlink {
			data, err := fs.ReadFile(z, entry.Name)
			if err != nil {
				return err
			}
			if !fs.ValidPath(string(data)) {
				return fmt.Errorf("invalid link target for %s", name)
			}
			links[path] = string(data)
			continue
		}
		if !entry.Mode().IsRegular() {
			return fmt.Errorf("unsupported file type in archive: %s", name)
		}
		if err := extractFile(entry, path); err != nil {
			return err
		}
	}
	for path, target := range links {
		if err := os.Symlink(target, path); err != nil {
			return err
		}
	}
	return nil
}

func extractFile(entry *zip.File, path string) error {
	src, err := entry.Open()
	if err != nil {
		return err
	}
	defer src.Close()
	out, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600|entry.Mode()&0o100)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, src)
	return errors.Join(err, out.Close())
}
