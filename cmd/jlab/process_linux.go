package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/sys/unix"
)

var bootID = sync.OnceValues(func() (string, error) {
	data, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	return strings.TrimSpace(string(data)), err
})

func processInfo(pid int) (process, error) {
	path := filepath.Join("/proc", strconv.Itoa(pid), "stat")
	data, err := os.ReadFile(path)
	if err != nil {
		return process{}, err
	}
	// The comm field can contain spaces and right parentheses.
	text := string(data)
	end := strings.LastIndexByte(text, ')')
	if end < 0 {
		return process{}, fmt.Errorf("unexpected process stat format for PID %d", pid)
	}
	fields := strings.Fields(text[end+1:])
	if len(fields) <= 19 {
		return process{}, fmt.Errorf("incomplete process stat for PID %d", pid)
	}
	if fields[0] == "Z" || fields[0] == "X" {
		return process{}, missingProcess(pid)
	}
	pgid, groupErr := strconv.Atoi(fields[2])
	sid, sessionErr := strconv.Atoi(fields[3])
	boot, bootErr := bootID()
	if err := errors.Join(groupErr, sessionErr, bootErr); err != nil {
		return process{}, err
	}
	return process{PID: pid, SID: sid, PGID: pgid, Stamp: boot + ":" + fields[19]}, nil
}

func sessionProcesses(sid int) ([]process, error) {
	dirs, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var members []process
	for _, dir := range dirs {
		pid, err := strconv.Atoi(dir.Name())
		if err != nil || !dir.IsDir() {
			continue
		}
		info, err := processInfo(pid)
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, unix.ESRCH) || errors.Is(err, os.ErrPermission) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if info.SID == sid {
			members = append(members, info)
		}
	}
	return members, nil
}

func swapDirectories(left, right string) error {
	return unix.Renameat2(unix.AT_FDCWD, left, unix.AT_FDCWD, right, unix.RENAME_EXCHANGE)
}
