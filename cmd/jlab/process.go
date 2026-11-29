package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"slices"
	"strconv"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

type process struct {
	PID   int    `json:"pid"`
	Stamp string `json:"stamp"`
	SID   int    `json:"sid"`
	PGID  int    `json:"-"`
}

type processSession struct {
	Leader  process   `json:"leader"`
	Child   process   `json:"child"`
	Members []process `json:"members,omitempty"`
}

func matches(expected process) (bool, error) {
	if expected.PID <= 1 || expected.SID <= 1 || expected.Stamp == "" {
		return false, nil
	}
	actual, err := processInfo(expected.PID)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, unix.ESRCH) {
		return false, nil
	}
	return actual.Stamp == expected.Stamp && actual.SID == expected.SID, err
}

func (group processSession) alive() (bool, error) {
	leader, err := matches(group.Leader)
	if err != nil || leader {
		return leader, err
	}
	child, err := matches(group.Child)
	if err != nil || child {
		return child, err
	}
	for _, member := range group.Members {
		if alive, err := matches(member); err != nil || alive {
			return alive, err
		}
	}
	return false, nil
}

func (group processSession) members() ([]process, error) {
	alive, err := group.alive()
	if err != nil || !alive {
		return nil, err
	}
	members, err := sessionProcesses(group.Leader.SID)
	if err != nil {
		return nil, err
	}
	// Recheck the anchor after enumeration in case the whole session exited
	// while reading the process table.
	if alive, err := group.alive(); err != nil || !alive {
		return nil, err
	}
	return members, nil
}

func (group processSession) signal(sig unix.Signal) error {
	members, err := group.members()
	if err != nil {
		return err
	}
	var result error
	handled := make(map[int]bool)
	// Signal secondary groups before the group containing the tracked leader.
	slices.SortFunc(members, func(a, b process) int {
		if a.PGID == group.Leader.SID && b.PGID != group.Leader.SID {
			return 1
		}
		if b.PGID == group.Leader.SID && a.PGID != group.Leader.SID {
			return -1
		}
		return 0
	})
	for _, member := range members {
		if member.PGID <= 1 || handled[member.PGID] {
			continue
		}
		if alive, err := group.alive(); err != nil || !alive {
			return errors.Join(result, err)
		}
		current, err := processInfo(member.PID)
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, unix.ESRCH) {
			continue
		}
		if err != nil {
			result = errors.Join(result, err)
			continue
		}
		if current != member {
			continue
		}
		if err := unix.Kill(-member.PGID, sig); err != nil && !errors.Is(err, unix.ESRCH) {
			result = errors.Join(result, err)
		}
		handled[member.PGID] = true
	}
	return result
}

// runWorkload stays in the server or kernel's OS session and reaps the direct
// child. The child waits on a pipe until both identities are durably registered.
func runWorkload(store sessionStore, name, generation, kind string, argv []string) error {
	if len(argv) == 0 || (kind != "server" && kind != "kernel") {
		return errors.New("invalid managed workload")
	}
	leader, err := processInfo(os.Getpid())
	if err != nil {
		return err
	}
	if leader.PID != leader.SID || leader.PID != leader.PGID {
		return errors.New("managed workload must lead a new process session")
	}

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, unix.SIGINT, unix.SIGTERM, unix.SIGHUP)
	defer signal.Stop(signals)

	reader, release, err := os.Pipe()
	if err != nil {
		return err
	}
	defer reader.Close()
	defer release.Close()
	self, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(self, append([]string{"__exec"}, argv...)...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	cmd.ExtraFiles = []*os.File{reader}

	err = store.update(func() error {
		meta, err := store.read(name)
		if err != nil {
			return err
		}
		if meta == nil || meta.Generation != generation ||
			(meta.Phase != starting && meta.Phase != running) {
			return errors.New("session startup was canceled")
		}
		if kind == "server" && meta.Server.Leader.PID != leader.PID {
			return errors.New("server process does not match its reservation")
		}
		if err := cmd.Start(); err != nil {
			return err
		}
		child, err := processInfo(cmd.Process.Pid)
		if err != nil {
			return err
		}
		group := processSession{Leader: leader, Child: child}
		if kind == "server" {
			meta.Server = group
		} else {
			live := meta.Kernels[:0]
			for _, kernel := range meta.Kernels {
				if alive, err := kernel.alive(); err != nil || alive {
					live = append(live, kernel)
				}
			}
			meta.Kernels = append(live, group)
		}
		if err := store.write(meta); err != nil {
			return err
		}
		_, err = release.Write([]byte{1})
		return err
	})
	reader.Close()
	release.Close()
	if err != nil {
		if cmd.Process != nil {
			cmd.Wait()
		}
		return err
	}

	waitErr := cmd.Wait()
	// A kernel can fork a background process and then exit. Clean up the
	// remaining members while this wrapper still anchors the process session.
	for {
		members, err := sessionProcesses(leader.SID)
		if err != nil {
			return errors.Join(waitErr, err)
		}
		children := 0
		for _, member := range members {
			if member.PID != leader.PID {
				if ok, _ := matches(member); ok {
					children++
					_ = unix.Kill(member.PID, unix.SIGKILL)
				}
			}
		}
		if children == 0 {
			return waitErr
		}
		time.Sleep(pollInterval)
	}
}

func execWorkload(argv []string) error {
	if len(argv) == 0 {
		return errors.New("missing workload executable")
	}
	gate := os.NewFile(3, "launch gate")
	var ready [1]byte
	_, err := gate.Read(ready[:])
	gate.Close()
	if err != nil || ready[0] != 1 {
		return errors.New("workload was not released")
	}
	binary, err := exec.LookPath(argv[0])
	if err != nil {
		return err
	}
	return syscall.Exec(binary, argv, os.Environ())
}

func processExitCode(err error) int {
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		if status, ok := exit.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			return 128 + int(status.Signal())
		}
		return exit.ExitCode()
	}
	return 1
}

func processLabel(p process) string {
	if p.PID == 0 {
		return "pending"
	}
	return strconv.Itoa(p.PID)
}

func missingProcess(pid int) error {
	return fmt.Errorf("process %d: %w", pid, os.ErrNotExist)
}
