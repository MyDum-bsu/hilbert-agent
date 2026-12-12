package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"unsafe"
)

// A missing cursor triggers first-run backlog disposal in the poller. Even
// during a rollback we must never let an invalid or aliased cursor reach it.
func cursor(root string) (int64, error) {
	for _, path := range []string{"var", "var/lib", "var/lib/hilbert"} {
		if _, err := inspect(filepath.Join(root, path), true, 0); err != nil {
			return 0, err
		}
	}
	uid := os.Geteuid()
	if root == "/" {
		account, err := user.Lookup("hilbert")
		if err != nil {
			return 0, err
		}
		uid, err = strconv.Atoi(account.Uid)
		if err != nil {
			return 0, err
		}
	}
	dir, err := os.OpenFile(filepath.Join(root, "var/lib/hilbert/data"), syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return 0, err
	}
	defer dir.Close()
	if !private(dir, uid, 0700, true) {
		return 0, errors.New("unsafe data directory")
	}
	f, err := openAt(dir, "telegram-offset.json", syscall.O_NONBLOCK)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	if !private(f, uid, 0600, false) {
		return 0, errors.New("unsafe Telegram cursor")
	}
	b, err := readPinned(f, 4096)
	var doc map[string]json.RawMessage
	var offset *int64
	if err != nil || json.Unmarshal(b, &doc) != nil || json.Unmarshal(doc["offset"], &offset) != nil || offset == nil || *offset < 0 || *offset >= 1<<53 {
		return 0, errors.New("invalid Telegram cursor")
	}
	return *offset, nil
}

type receipt struct {
	Pairs     []sides
	Candidate string
}

func syncDir(path string) error {
	dir, err := os.OpenFile(path, syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func prepare(root string) error {
	pairs, file, err := layout(root)
	if err != nil {
		return err
	}
	var saved receipt
	for _, p := range pairs {
		pair, err := p.current()
		if err != nil {
			return err
		}
		saved.Pairs = append(saved.Pairs, pair)
	}
	slot, stage := filepath.Dir(file), pairs[0].standby
	if err := checkClients(slot); err != nil {
		return err
	}
	if _, err := cursor(root); err != nil {
		return err
	}
	saved.Candidate, err = fingerprint(stage, true)
	if err != nil {
		return err
	}
	for _, name := range units {
		a, err := os.ReadFile(filepath.Join(stage, "scripts/deploy", name))
		if err != nil {
			return err
		}
		b, err := os.ReadFile(filepath.Join(slot, name))
		if err != nil || len(a) == 0 || !bytes.Equal(a, b) {
			return errors.New("staged unit mismatch")
		}
	}
	// Publish without replacing a previous receipt, including after a crash.
	tmp, err := os.CreateTemp(slot, ".switch-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if err := json.NewEncoder(tmp).Encode(saved); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := rename(tmp.Name(), file, 1); err != nil {
		return err
	} // RENAME_NOREPLACE
	return syncDir(slot)
}

// The Linux syscall numbers below are specific to the supported ABIs.
// Never emulate EXCHANGE using two moves. Both names must always exist.
func rename(a, b string, flags uintptr) error {
	nr := map[string]uintptr{"amd64": 316, "arm64": 276, "riscv64": 276}[runtime.GOARCH]
	if nr == 0 {
		return errors.New("unsupported Linux ABI")
	}
	x, err := syscall.BytePtrFromString(a)
	if err != nil {
		return err
	}
	y, err := syscall.BytePtrFromString(b)
	if err != nil {
		return err
	}
	const cwd = ^uintptr(99) // AT_FDCWD (-100)
	_, _, errno := syscall.Syscall6(nr, cwd, uintptr(unsafe.Pointer(x)), cwd, uintptr(unsafe.Pointer(y)), flags, 0)
	if errno != 0 {
		return fmt.Errorf("atomic release rename: %w", errno)
	}
	return nil
}

func (p pair) exchange() error {
	if err := rename(p.active, p.standby, 2); err != nil {
		return err
	} // RENAME_EXCHANGE
	if err := syncDir(filepath.Dir(p.active)); err != nil {
		return err
	}
	return syncDir(filepath.Dir(p.standby))
}

// A partial exchange can be resumed or reversed. A third identity on either
// side stops both operations. Rollback never needs a usable candidate.
func plan(root string, forward, verify bool) ([]pair, error) {
	pairs, file, err := layout(root)
	if err != nil {
		return nil, err
	}
	if _, err := inspect(file, false, 0600); err != nil {
		return nil, err
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var saved receipt
	if json.Unmarshal(data, &saved) != nil || len(saved.Pairs) != len(pairs) || len(saved.Candidate) != 64 {
		return nil, errors.New("invalid switch receipt")
	}
	var changes []pair
	for i, p := range pairs {
		current, err := p.current()
		if err != nil {
			return nil, err
		}
		old := saved.Pairs[i]
		original := current == old
		if !original && current != (sides{old.Standby, old.Active}) {
			return nil, errors.New("unexpected release drift")
		}
		if verify && forward && i == 0 {
			stage := p.standby
			if !original {
				stage = p.active
			}
			got, err := fingerprint(stage, true)
			if err != nil {
				return nil, err
			}
			if got != saved.Candidate {
				return nil, errors.New("candidate changed after preparation")
			}
		}
		if original == forward {
			changes = append(changes, p)
		}
	}
	return changes, nil
}

type operator struct {
	root  string
	run   func(context.Context, ...string) error
	ready func(context.Context, bool) error
}

func (o operator) change(ctx context.Context, forward bool) (err error) {
	if _, err = plan(o.root, forward, true); err != nil {
		return err
	}
	if _, err = cursor(o.root); err != nil {
		return err
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	defer func() {
		if err != nil && forward {
			rollback := o.change(context.Background(), false)
			if rollback != nil {
				err = errors.Join(err, fmt.Errorf("rollback failed: %w", rollback))
			}
		}
	}()
	if err = o.run(ctx, "stop", poll, server, proxyUnit); err != nil {
		return err
	}
	offset, err := cursor(o.root)
	if err != nil {
		return err
	}
	actions, err := plan(o.root, forward, false)
	if err != nil {
		return err
	}
	for _, p := range actions {
		if err = ctx.Err(); err != nil {
			return err
		}
		if err = p.exchange(); err != nil {
			return err
		}
	}
	rest, err := plan(o.root, forward, false)
	if err != nil {
		return err
	}
	if len(rest) != 0 {
		return errors.New("incomplete release")
	}
	if err = o.run(ctx, "daemon-reload"); err != nil {
		return err
	}
	if err = o.run(ctx, "start", proxyUnit, server); err != nil {
		return err
	}
	if err = o.ready(ctx, forward); err != nil {
		return err
	}
	current, err := cursor(o.root)
	if err != nil {
		return err
	}
	if current != offset {
		return errors.New("Telegram cursor changed while polling was stopped")
	}
	if err = o.run(ctx, "start", poll); err != nil {
		return err
	}
	for _, unit := range units {
		if err = o.run(ctx, "is-active", "--quiet", unit); err != nil {
			return err
		}
	}
	return nil
}
