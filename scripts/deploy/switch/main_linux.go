// Hilbert deployment control is a one-shot Linux program. Only the three
// release operations may acquire the system lock or contact systemd.
package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"syscall"
	"time"
)

func manager(ctx context.Context, args ...string) error {
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "/usr/bin/systemctl", append([]string{"--no-ask-password"}, args...)...)
	command.Env = []string{"PATH=/usr/bin:/usr/sbin"}
	if err := command.Run(); err != nil {
		return fmt.Errorf("systemctl %s: %w", args[0], err)
	}
	return nil
}

// The probes must never use a configured proxy or follow a redirect.
var local = &http.Client{
	Transport:     &http.Transport{DisableKeepAlives: true},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	Timeout:       5 * time.Second,
}

func ready(ctx context.Context, forward bool) error {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	status := func(path string) int {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://127.0.0.1:"+path, nil)
		if err != nil {
			return 0
		}
		res, err := local.Do(req)
		if err != nil {
			return 0
		}
		res.Body.Close()
		return res.StatusCode
	}
	for {
		if status("8739/health") == 401 {
			if forward && status("8723/eve/v1/health") == 200 && status("8723/eve/v1/session") == 401 {
				return nil
			}
			if !forward {
				if code := status("8723/"); code >= 200 && code < 500 {
					return nil
				}
			}
		}
		select {
		case <-ctx.Done():
			return errors.New("listener check failed")
		case <-time.After(500 * time.Millisecond):
		}
	}
}

func run(args []string) error {
	if len(args) != 1 {
		return errors.New("expected one deployment operation")
	}
	switch runtime.GOARCH {
	case "amd64", "arm64", "riscv64":
	default:
		return errors.New("unsupported Linux architecture")
	}
	switch args[0] {
	case "shadow", "check-stage":
		if os.Geteuid() == 0 {
			return errors.New("use an unprivileged builder")
		}
		root, err := os.Getwd()
		if err != nil {
			return err
		}
		if args[0] == "shadow" {
			return shadow(root)
		}
		_, err = fingerprint(root, true)
		return err
	case "preflight", "check-vaults":
		if os.Geteuid() == 0 {
			return errors.New("use the unprivileged Hilbert account")
		}
		if args[0] == "preflight" {
			// landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION)
			abi, _, errno := syscall.Syscall(444, 0, 0, 1)
			if errno != 0 {
				return errors.New("cannot probe Landlock")
			}
			if err := preflight(os.Getenv, os.Geteuid(), abi); err != nil {
				return err
			}
		}
		return checkVaults("/var/lib/hilbert")
	}
	if os.Geteuid() != 0 {
		return errors.New("use a trusted root session")
	}
	switch args[0] {
	case "audit-install":
		_, err := fingerprint("/opt/hilbert-bot", true)
		return err
	case "audit-brain":
		_, err := fingerprint("/srv/hilbert-brain", false)
		return err
	case "prepare", "activate", "rollback":
	default:
		return errors.New("unknown operation")
	}
	syscall.Umask(0077)
	lock, err := os.OpenFile("/etc", syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return errors.New("cannot lock deployment")
	}
	if args[0] == "prepare" {
		return prepare("/")
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer cancel()
	return (operator{"/", manager, ready}).change(ctx, args[0] == "activate")
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "hilbert-deploy:", err)
		os.Exit(1)
	}
}
