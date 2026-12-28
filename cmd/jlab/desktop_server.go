//go:build linux || (darwin && cgo)

package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

type desktopServer struct {
	identity process
	exited   chan struct{}
	shutdown time.Duration
}

func (s *desktopServer) signal(sig unix.Signal) {
	select {
	case <-s.exited:
		return
	default:
	}
	if alive, err := matches(s.identity); err == nil && alive {
		_ = unix.Kill(-s.identity.PGID, sig)
	}
}

func (s *desktopServer) stop() {
	s.signal(unix.SIGTERM)
	timer := time.NewTimer(s.shutdown)
	defer timer.Stop()
	select {
	case <-s.exited:
	case <-timer.C:
		s.signal(unix.SIGKILL)
		<-s.exited
	}
}

func startDesktopServer(ctx context.Context, config nativeDesktopConfig, target *desktopTarget) (*desktopServer, error) {
	port := target.url.Port()
	if port == "" {
		port = "80"
		if target.url.Scheme == "https" {
			port = "443"
		}
	}
	hosts := []string{target.url.Hostname()}
	if hosts[0] == "localhost" {
		hosts = []string{"127.0.0.1", "::1"}
	}
	for _, host := range hosts {
		listener, err := net.Listen("tcp", net.JoinHostPort(host, port))
		if err != nil {
			if len(hosts) > 1 && (errors.Is(err, unix.EADDRNOTAVAIL) || errors.Is(err, unix.EAFNOSUPPORT)) {
				continue
			}
			return nil, errors.New("Cannot start Jupyter on the configured port. Check whether it is already in use.")
		}
		listener.Close()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return nil, errors.New("Unable to generate a Jupyter token.")
	}
	target.token = hex.EncodeToString(secret[:])
	command := config.Server.Command
	cmd := exec.Command(command[0], command[1:]...)
	cmd.Dir = config.Server.CWD
	cmd.Env = overrideEnv(os.Environ(), map[string]string{"JUPYTER_TOKEN": target.token})
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	// Commands may print authenticated URLs, including during failures.
	if err := cmd.Start(); err != nil {
		return nil, errors.New("Unable to start Jupyter. Check server.command and server.cwd.")
	}
	identity, err := processInfo(cmd.Process.Pid)
	if err != nil || identity.PGID != cmd.Process.Pid || identity.SID != cmd.Process.Pid {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, errors.New("Unable to track the foreground Jupyter process.")
	}
	server := &desktopServer{
		identity: identity, exited: make(chan struct{}),
		shutdown: time.Duration(config.Server.ShutdownTimeout) * time.Second,
	}
	go func() {
		_ = cmd.Wait()
		close(server.exited)
	}()

	startup, cancel := context.WithTimeout(ctx, time.Duration(config.Server.StartupTimeout)*time.Second)
	defer cancel()
	endpoint := *target.url
	endpoint.RawPath, endpoint.RawQuery, endpoint.Fragment, endpoint.RawFragment, endpoint.ForceQuery = "", "", "", "", false
	base := endpoint.Path
	if lab := desktopLabPath.FindStringSubmatch(base); lab != nil {
		base = strings.TrimSuffix(lab[1], "/lab")
	}
	endpoint.Path = strings.TrimSuffix(base, "/") + "/api/kernelspecs"
	ticker := time.NewTicker(150 * time.Millisecond)
	defer ticker.Stop()
	for {
		req, err := http.NewRequestWithContext(startup, http.MethodGet, endpoint.String(), nil)
		if err == nil {
			req.Header.Set("Authorization", "token "+target.token)
			response, err := nativeLoopbackClient.Do(req)
			if err == nil {
				ready := kernelspecsResponse(response)
				response.Body.Close()
				if ready && startup.Err() == nil {
					if alive, _ := matches(identity); alive {
						return server, nil
					}
				}
			}
		}
		select {
		case <-server.exited:
			return nil, errors.New("Jupyter exited during startup. Check server.command and server.cwd.")
		case <-startup.Done():
			server.stop()
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			return nil, errors.New("Jupyter was not ready in time. Check its URL, port and startup timeout.")
		case <-ticker.C:
		}
	}
}
