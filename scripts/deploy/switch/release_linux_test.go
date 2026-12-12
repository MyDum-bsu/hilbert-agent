package main

import (
	"context"
	"crypto/rand"
	"errors"
	"flag"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
)

var candidate = flag.String("candidate", "", "optional absolute path to an extracted, reviewed build for TestExchange")

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func write(t *testing.T, path, data string, mode os.FileMode) {
	t.Helper()
	must(t, os.MkdirAll(filepath.Dir(path), 0755))
	must(t, os.WriteFile(path, []byte(data), mode))
	must(t, os.Chmod(path, mode))
}

func config() string {
	return "OWNER_USER_ID=11\nTELEGRAM_ALLOWED_USER_IDS=11\nTELEGRAM_BOT_TOKEN=" + rand.Text() +
		"\nTELEGRAM_WEBHOOK_SECRET_TOKEN=" + rand.Text() + "\nASSISTANT_BEARER=" + rand.Text() + "\n"
}

type fixture struct {
	operator
	slot, stage, live, offset, env, old string
	pairs                               []pair
	events                              []string
}

func setup(t *testing.T, archive string) *fixture {
	t.Helper()
	mask := syscall.Umask(0022)
	t.Cleanup(func() { syscall.Umask(mask) })
	f := &fixture{env: config()}
	f.old = strings.TrimPrefix(f.env, "OWNER_USER_ID=11\n")
	f.root = t.TempDir()
	must(t, os.Chmod(f.root, 0700))
	for _, name := range []string{"etc/systemd/system", "etc/hilbert", "etc/hilbert-proxy", "opt"} {
		must(t, os.MkdirAll(filepath.Join(f.root, name), 0755))
	}
	f.slot = filepath.Join(f.root, "etc/hilbert-standby")
	must(t, os.Mkdir(f.slot, 0700))
	var err error
	f.pairs, _, err = layout(f.root)
	must(t, err)
	f.live, f.stage = f.pairs[0].active, f.pairs[0].standby
	for _, p := range f.pairs {
		for path, content := range map[string]string{p.active: "old", p.standby: "new"} {
			if p.directory {
				must(t, os.Mkdir(path, 0755))
				if path != f.stage {
					write(t, filepath.Join(path, "profile.conf"), content, 0644)
				}
			} else {
				write(t, path, content, os.FileMode(p.mode))
			}
		}
	}
	if archive != "" {
		if os.Geteuid() == 0 || !filepath.IsAbs(archive) {
			t.Fatal("use an unprivileged builder and an absolute candidate path")
		}
		must(t, exec.Command("/usr/bin/cp", "-a", "--", archive+"/.", f.stage).Run())
	} else {
		for _, name := range inputs {
			mode := os.FileMode(0644)
			if name == deploy || name == wrapper || name == launcher {
				mode = 0755
			}
			write(t, filepath.Join(f.stage, name), "sample", mode)
		}
		for _, name := range units {
			write(t, filepath.Join(f.stage, "scripts/deploy", name), "new", 0644)
		}
	}
	for _, name := range units {
		unit, err := os.ReadFile(filepath.Join(f.stage, "scripts/deploy", name))
		must(t, err)
		write(t, filepath.Join(f.slot, name), string(unit), 0644)
	}
	f.offset = filepath.Join(f.root, "var/lib/hilbert/data/telegram-offset.json")
	write(t, f.offset, `{"offset":18}`, 0600)
	must(t, os.Chmod(filepath.Dir(f.offset), 0700))
	for _, name := range []string{"bot.env", "poll.env"} {
		write(t, filepath.Join(f.slot, name), f.env, 0600)
		write(t, filepath.Join(f.root, "etc/hilbert", name), f.old, 0600)
	}
	write(t, filepath.Join(f.slot, "proxy.env"), "", 0600)
	f.run = func(_ context.Context, args ...string) error {
		f.events = append(f.events, strings.Join(args, " "))
		return nil
	}
	f.ready = func(_ context.Context, forward bool) error {
		if forward {
			f.events = append(f.events, "check candidate")
			if archive != "" {
				return shadow(f.live)
			}
		} else {
			f.events = append(f.events, "check previous")
			old, err := os.ReadFile(filepath.Join(f.live, "profile.conf"))
			if err != nil || string(old) != "old" {
				return errors.New("previous release not restored")
			}
		}
		return nil
	}
	return f
}

func (f *fixture) side(t *testing.T, forward bool) {
	t.Helper()
	changes, err := plan(f.root, forward, true)
	must(t, err)
	if len(changes) != 0 {
		t.Fatal("release slots inconsistent")
	}
	for _, p := range f.pairs {
		a, b := p.active, p.standby
		if forward {
			a, b = b, a
		}
		if p.directory {
			a = filepath.Join(a, "profile.conf")
			b = filepath.Join(b, "profile.conf")
		}
		data, err := os.ReadFile(a)
		must(t, err)
		want := "old"
		if name := filepath.Base(a); name == "bot.env" || name == "poll.env" {
			want = f.old
		}
		if string(data) != want {
			t.Fatal("lost previous slot")
		}
		if data, _ = os.ReadFile(b); string(data) == want {
			t.Fatal("duplicate previous slot")
		}
	}
}

func (f *fixture) denyPrepare(t *testing.T) {
	t.Helper()
	if prepare(f.root) == nil {
		t.Fatal("unsafe input admitted")
	}
	if _, err := os.Lstat(filepath.Join(f.slot, "switch.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unexpected receipt")
	}
}

func (f *fixture) denyBeforeStop(t *testing.T) {
	t.Helper()
	if f.change(t.Context(), true) == nil || len(f.events) > 0 {
		t.Fatal("unsafe candidate reached service manager")
	}
}

func TestExchange(t *testing.T) {
	f := setup(t, *candidate)
	must(t, prepare(f.root))
	if !errors.Is(prepare(f.root), os.ErrExist) {
		t.Fatal("preparation must be exclusive")
	}
	must(t, f.change(t.Context(), true))
	f.side(t, true)
	want := []string{"stop " + poll + " " + server + " " + proxyUnit, "daemon-reload", "start " + proxyUnit + " " + server, "check candidate", "start " + poll}
	if len(f.events) < 5 || !slices.Equal(f.events[:5], want) {
		t.Fatal(f.events)
	}
	got, err := cursor(f.root)
	must(t, err)
	if got != 18 {
		t.Fatal("cursor changed at activation")
	}
	write(t, f.offset, `{"offset":27}`, 0600)
	must(t, f.change(t.Context(), false))
	f.side(t, false)
	got, err = cursor(f.root)
	must(t, err)
	if got != 27 || slices.Index(f.events, "check previous") != 11 || len(f.events) != 16 || f.events[12] != "start "+poll {
		t.Fatal(f.events)
	}
	if *candidate != "" {
		t.Log("Candidate booted after exchange, previous release restored, cursor advanced from 18 to 27. Systemd simulated.")
	}
}

func TestAutomaticRollback(t *testing.T) {
	for _, fault := range []string{"interrupted stop", "candidate readiness", "unexpected cursor advance"} {
		t.Run(fault, func(t *testing.T) {
			f := setup(t, "")
			must(t, prepare(f.root))
			run, ready := f.run, f.ready
			f.run = func(ctx context.Context, args ...string) error {
				err := run(ctx, args...)
				if fault == "interrupted stop" && len(f.events) == 1 {
					return context.Canceled
				}
				return err
			}
			f.ready = func(ctx context.Context, forward bool) error {
				err := ready(ctx, forward)
				if forward {
					if fault == "candidate readiness" {
						return context.DeadlineExceeded
					}
					write(t, f.offset, `{"offset":22}`, 0600)
				}
				return err
			}
			if f.change(t.Context(), true) == nil {
				t.Fatal("ignored failure")
			}
			f.side(t, false)
			previous := slices.Index(f.events, "check previous")
			if previous < 0 || slices.Index(f.events, "start "+poll) != previous+1 ||
				(fault == "interrupted stop" && slices.Contains(f.events, "check candidate")) {
				t.Fatal(f.events)
			}
		})
	}
}

func TestInterruptedExchangeAndDrift(t *testing.T) {
	f := setup(t, "")
	must(t, prepare(f.root))
	for _, p := range f.pairs[:4] {
		must(t, p.exchange())
	}
	must(t, f.change(t.Context(), false))
	f.side(t, false)
	f.events = nil
	other := filepath.Join(f.slot, "replacement")
	write(t, other, "drift", 0644)
	must(t, os.Rename(other, filepath.Join(f.slot, server)))
	f.denyBeforeStop(t)
}

func TestInPlaceConfigDrift(t *testing.T) {
	f := setup(t, "")
	must(t, prepare(f.root))
	name := filepath.Join(f.slot, "poll.env")
	info, err := os.Stat(name)
	must(t, err)
	write(t, name, strings.ReplaceAll(f.env, "11", "22"), 0600)
	must(t, os.Chtimes(name, info.ModTime(), info.ModTime()))
	f.denyBeforeStop(t)
}

func TestCandidateIntegrity(t *testing.T) {
	f := setup(t, "")
	name := "prompts/hilbert-soul.md"
	path := filepath.Join(f.stage, name)
	must(t, os.Remove(path))
	f.denyPrepare(t)
	write(t, path, "sample", 0644)
	must(t, prepare(f.root))
	s, err := os.Stat(path)
	must(t, err)
	write(t, path, "edited", 0644)
	must(t, os.Chtimes(path, s.ModTime(), s.ModTime()))
	f.denyBeforeStop(t)
	write(t, path, "sample", 0644)
	must(t, f.change(t.Context(), true))
	write(t, filepath.Join(f.live, name), "edited", 0644)
	must(t, f.change(t.Context(), false))
	f.side(t, false)
}

func TestCursor(t *testing.T) {
	f := setup(t, "")
	write(t, f.offset, `{"offset":18,"delivered":"7"}`, 0600)
	must(t, prepare(f.root))
	for _, bad := range []string{"[]", "{}", `{"offset":-1}`, `{"offset":true}`, `{"offset":null}`, `{"offset":1.5}`, `{"offset":9007199254740992}`} {
		write(t, f.offset, bad, 0600)
		f.denyBeforeStop(t)
	}
	write(t, f.offset, `{"offset":0}`, 0644)
	f.denyBeforeStop(t)
	must(t, os.Chmod(f.offset, 0600))
	other := f.offset + ".alias"
	must(t, os.Link(f.offset, other))
	f.denyBeforeStop(t)
	must(t, os.Remove(f.offset))
	f.denyBeforeStop(t)
	must(t, os.Symlink(other, f.offset))
	f.denyBeforeStop(t)
}

func TestTransportAndOwner(t *testing.T) {
	f := setup(t, "")
	for _, pair := range [][2]string{{"", "foreign"}, {"all", "all"}, {"A", "A"}, {"peer_chat", "peer_chat"}, {"private", "private"}, {"private_notes", "private_notes"}} {
		for i, name := range []string{"bot.env", "poll.env"} {
			write(t, filepath.Join(f.slot, name), f.env+project+"="+pair[i]+"\n", 0600)
		}
		f.denyPrepare(t)
	}
	for _, name := range []string{"bot.env", "poll.env"} {
		write(t, filepath.Join(f.slot, name), f.env+"SECOND_BRAIN_MCP_URL=https://example.org/mcp\nSECOND_BRAIN_MCP_COMMAND=/usr/local/bin/sb-mcp\n", 0600)
	}
	f.denyPrepare(t)
	write(t, filepath.Join(f.slot, "bot.env"), f.env, 0600)
	for _, bad := range []string{"", strings.ReplaceAll(f.env, "11", "12"), f.env + "HILBERT_PRIVATE_TERMS=isolated\n", f.env + "OWNER_USER_ID=11\n"} {
		write(t, filepath.Join(f.slot, "poll.env"), bad, 0600)
		f.denyPrepare(t)
	}
	write(t, filepath.Join(f.slot, "poll.env"), f.env, 0600)
	for _, name := range []string{"bot.env", "poll.env"} {
		active := filepath.Join(f.root, "etc/hilbert", name)
		for _, bad := range []string{strings.ReplaceAll(f.old, "TOKEN=", "TOKEN=changed"), strings.ReplaceAll(f.old, "IDS=11", "IDS=22"),
			strings.ReplaceAll(f.old, "IDS=11", "IDS=11,22"), f.old + "OWNER_USER_ID=22\n"} {
			write(t, active, bad, 0600)
			f.denyPrepare(t)
		}
		write(t, active, f.old, 0600)
	}
	write(t, filepath.Join(f.slot, "proxy.env"), "NODE_OPTIONS=unexpected\n", 0600)
	f.denyPrepare(t)
	write(t, filepath.Join(f.slot, "proxy.env"), "SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE=/etc/hilbert-proxy/owner.token\n", 0600)
	must(t, prepare(f.root))
}

func TestUnsafeRelease(t *testing.T) {
	f := setup(t, "")
	path := filepath.Join(f.stage, "external")
	must(t, os.Symlink("../hilbert-bot", path))
	f.denyPrepare(t)
	must(t, os.Remove(path))
	must(t, os.Link(filepath.Join(f.stage, wrapper), path))
	f.denyPrepare(t)
	must(t, os.Remove(path))
	write(t, filepath.Join(f.stage, ".env"), "private", 0600)
	f.denyPrepare(t)
}
