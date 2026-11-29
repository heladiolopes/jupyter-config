package main

import (
	"errors"
	"fmt"
	"golang.org/x/sys/unix"
)

// XNU's sys/proc.h defines SZOMB as 5.
const zombie = 5

func darwinProcess(info *unix.KinfoProc) (process, error) {
	pid := int(info.Proc.P_pid)
	start := info.Proc.P_starttime
	if pid <= 1 || info.Proc.P_stat == zombie || start.Sec == 0 {
		return process{}, missingProcess(pid)
	}
	sid, err := unix.Getsid(pid)
	if err != nil {
		return process{}, err
	}
	return process{
		PID: pid, SID: sid, PGID: int(info.Eproc.Pgid),
		Stamp: fmt.Sprintf("%d:%d", start.Sec, start.Usec),
	}, nil
}

func processInfo(pid int) (process, error) {
	info, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if errors.Is(err, unix.EIO) && errors.Is(unix.Kill(pid, 0), unix.ESRCH) {
		return process{}, missingProcess(pid)
	}
	if err != nil {
		return process{}, err
	}
	return darwinProcess(info)
}

func sessionProcesses(sid int) ([]process, error) {
	entries, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, err
	}
	var members []process
	for _, entry := range entries {
		if entry.Eproc.Ucred.Uid != uint32(unix.Geteuid()) {
			continue
		}
		p, err := darwinProcess(&entry)
		if err == nil && p.SID == sid {
			members = append(members, p)
		}
	}
	return members, nil
}

func swapDirectories(left, right string) error {
	return unix.RenameatxNp(unix.AT_FDCWD, left, unix.AT_FDCWD, right, unix.RENAME_SWAP)
}
