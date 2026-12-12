package main

import (
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/mail"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"golang.org/x/sys/unix"
)

// Each extension and kernelspec has its own resolved asset root. Keep installed
// paths in the result: resolving them would lose the package's RECORD ownership.
func (p paths) invalidAssetLinks() ([]string, error) {
	base := p.app("venv", "share", "jupyter")
	roots := []string{filepath.Join(base, "lab", "static")}
	var children func(string, bool) error
	children = func(parent string, scoped bool) error {
		entries, err := os.ReadDir(parent)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		for _, entry := range entries {
			path := filepath.Join(parent, entry.Name())
			if scoped && strings.HasPrefix(entry.Name(), "@") {
				if err := children(path, false); err != nil {
					return err
				}
			} else if entry.IsDir() || entry.Type()&fs.ModeSymlink != 0 {
				roots = append(roots, path)
			}
		}
		return nil
	}
	if err := children(filepath.Join(base, "labextensions"), true); err != nil {
		return nil, err
	}
	if err := children(filepath.Join(base, "kernels"), false); err != nil {
		return nil, err
	}
	var invalid []string
	for _, installed := range roots {
		if _, err := os.Lstat(installed); errors.Is(err, fs.ErrNotExist) {
			continue
		} else if err != nil {
			return nil, err
		}
		root, err := filepath.EvalSymlinks(installed)
		if brokenAssetLink(err) {
			invalid = append(invalid, installed)
			continue
		}
		if err != nil {
			return nil, err
		}
		err = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if entry.Type()&fs.ModeSymlink == 0 {
				return nil
			}
			target, err := filepath.EvalSymlinks(path)
			if err != nil && !brokenAssetLink(err) {
				return err
			}
			if err == nil && withinAssetRoot(root, target) {
				return nil
			}
			relative, err := filepath.Rel(root, path)
			if err != nil {
				return err
			}
			invalid = append(invalid, filepath.Join(installed, relative))
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	sort.Strings(invalid)
	return invalid, nil
}

func brokenAssetLink(err error) bool {
	return errors.Is(err, fs.ErrNotExist) || errors.Is(err, unix.ELOOP) ||
		(err != nil && err.Error() == "EvalSymlinks: too many links")
}

func withinAssetRoot(root, path string) bool {
	relative, err := filepath.Rel(root, path)
	return err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(os.PathSeparator))
}

func (p paths) assetLinkOwners(links []string) ([]string, error) {
	if len(links) == 0 {
		return nil, nil
	}
	directories, err := filepath.Glob(p.app("venv", "lib", "python*", "site-packages", "*.dist-info"))
	if err != nil {
		return nil, err
	}
	owned := make(map[string]bool)
	packages := make(map[string]bool)
	wanted := make(map[string]bool, len(links))
	for _, link := range links {
		wanted[link] = true
	}
	base := p.app("venv", "share", "jupyter")
	for _, directory := range directories {
		record, err := os.Open(filepath.Join(directory, "RECORD"))
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		reader := csv.NewReader(record)
		reader.FieldsPerRecord = 3
		matches := make(map[string]bool)
		for {
			row, err := reader.Read()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				record.Close()
				return nil, fmt.Errorf("read %s/RECORD: %w", directory, err)
			}
			path := filepath.Join(filepath.Dir(directory), filepath.FromSlash(row[0]))
			if !strings.HasPrefix(path, base+string(os.PathSeparator)) {
				continue
			}
			// Check ancestors as well: a broken directory link may own an
			// entire recorded subtree. Avoid comparing every file to every link.
			for candidate := path; candidate != base; candidate = filepath.Dir(candidate) {
				if wanted[candidate] {
					matches[candidate] = true
				}
			}
		}
		record.Close()
		if len(matches) == 0 {
			continue
		}
		metadata, err := os.Open(filepath.Join(directory, "METADATA"))
		if err != nil {
			return nil, err
		}
		message, err := mail.ReadMessage(metadata)
		metadata.Close()
		if err != nil || message.Header.Get("Name") == "" {
			return nil, fmt.Errorf("missing or invalid package Name in %s/METADATA", directory)
		}
		name := strings.ToLower(message.Header.Get("Name"))
		name = strings.NewReplacer("_", "-", ".", "-").Replace(name)
		packages[name] = true
		for link := range matches {
			owned[link] = true
		}
	}
	for _, link := range links {
		if !owned[link] {
			return nil, fmt.Errorf("cannot identify the installed package owning broken asset link %s; reinstall its package with uv in copy mode, then run jlab init", link)
		}
	}
	result := make([]string, 0, len(packages))
	for name := range packages {
		result = append(result, name)
	}
	sort.Strings(result)
	return result, nil
}
