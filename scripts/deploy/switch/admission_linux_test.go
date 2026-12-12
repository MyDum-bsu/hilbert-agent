package main

import (
	"maps"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestPreflight(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bot.env")
	write(t, path, config(), 0600)
	base, err := fields(path)
	must(t, err)
	verify := func(env map[string]string, uid int, abi uintptr) error {
		return preflight(func(k string) string { return env[k] }, uid, abi)
	}
	must(t, verify(base, 999, 8))
	if verify(base, 0, 8) == nil || verify(base, 999, 7) == nil {
		t.Fatal("unsafe kernel or account admitted")
	}
	for _, bad := range []map[string]string{{allowed: "11,22"}, {owner: "22"}, {bearer: base[webhook]}, {webhook: ""}, {token: " "}, {"HELPER_MODEL": "stale-alias"}, {"ANTIGRAVITY_MODEL": "unknown"}} {
		env := maps.Clone(base)
		maps.Copy(env, bad)
		if verify(env, 999, 8) == nil {
			t.Fatal("ambiguous client admitted")
		}
	}
}

func TestPrivateVaults(t *testing.T) {
	root := t.TempDir()
	file := func(name string) string { return filepath.Join(root, name) }
	for _, dir := range []string{"vault/cards", "scopes/dm-22", "scopes/group--33", "scopes/acp-owner"} {
		must(t, os.MkdirAll(file(dir), 0700))
	}
	note := file("vault/cards/note.md")
	write(t, note, "fixture", 0600)
	must(t, checkVaults(root))
	deny := func() {
		t.Helper()
		err := checkVaults(root)
		if err == nil || strings.Contains(err.Error(), root) {
			t.Fatal("unsafe vault admitted or disclosed")
		}
	}
	for _, path := range []string{"vault/daily", "scopes/dm-22/cards", "scopes/group--33/other"} {
		must(t, os.Symlink(root, file(path)))
		deny()
		must(t, os.Remove(file(path)))
	}
	must(t, os.Link(note, file("alias")))
	deny()
	must(t, os.Remove(file("alias")))
	must(t, syscall.Mkfifo(file("scopes/group--33/daily"), 0600))
	deny()
	must(t, os.Remove(file("scopes/group--33/daily")))
	write(t, file("vault/.git"), "gitdir: ../elsewhere", 0600)
	deny()
	must(t, os.Remove(file("vault/.git")))
	must(t, os.Chmod(file("scopes/acp-owner"), 0755))
	deny()
	must(t, os.Chmod(file("scopes/acp-owner"), 0700))
	must(t, checkVaults(root))
}

func TestMirrorDisallowsInternalLinks(t *testing.T) {
	root := t.TempDir()
	must(t, os.Chmod(root, 0750))
	write(t, filepath.Join(root, "card"), "fixture", 0640)
	_, err := fingerprint(root, false)
	must(t, err)
	must(t, os.Symlink("card", filepath.Join(root, "alias")))
	if _, err = fingerprint(root, false); err == nil {
		t.Fatal("alias admitted in mirror")
	}
}

func TestEnvironmentGrammar(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bot.env")
	for _, bad := range []string{"A=1\nA=2", "bad", "A='open", "A=\"foo\" tail", "A=continued\\\n", "A=zero\x00", "A=cr\r\n", "A=\xff"} {
		write(t, path, bad, 0600)
		if _, err := fields(path); err == nil || strings.Contains(err.Error(), bad) {
			t.Fatal("unsafe setting admitted or disclosed")
		}
	}
	write(t, path, "# example\n; example\nA = 'a b'\nB=\"c=d\"\n", 0600)
	env, err := fields(path)
	must(t, err)
	if env["A"] != "a b" || env["B"] != "c=d" {
		t.Fatal("invalid quoting")
	}
}
