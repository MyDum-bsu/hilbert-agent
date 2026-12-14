package main

import (
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

const (
	server    = "hilbert.service"
	poll      = "hilbert-poll.service"
	proxyUnit = "hilbert-second-brain-proxy.service"
	deploy    = ".output/hilbert-deploy"
	wrapper   = "scripts/deploy/poll-bin/agy"
	launcher  = "scripts/landlock/hilbert-landlock"
)

var units = [...]string{server, poll, proxyUnit}
var inputs = [...]string{deploy, wrapper, "package.json", "scripts/iva-broker-stdio.ts", launcher, ".output/server/index.mjs", "scripts/telegram-poll.mjs", "scripts/second-brain-proxy.ts",
	"prompts/hilbert-soul.md", "src/hilbert/knowledge-packs.json"}

func inspect(path string, dir bool, mode uint32) (*syscall.Stat_t, error) {
	var s syscall.Stat_t
	if err := syscall.Lstat(path, &s); err != nil {
		return nil, err
	}
	kind := s.Mode & syscall.S_IFMT
	if s.Uid != uint32(os.Geteuid()) || s.Mode&06022 != 0 ||
		(dir && kind != syscall.S_IFDIR) || (!dir && (kind != syscall.S_IFREG || s.Nlink != 1)) ||
		(mode != 0 && s.Mode&07777 != mode) {
		return nil, fmt.Errorf("unsafe release input %q", path)
	}
	return &s, nil
}

// Include the length of each variable field so arbitrary file contents and
// filenames cannot impersonate record separators in a release fingerprint.
func field(h hash.Hash, value string) {
	h.Write(binary.BigEndian.AppendUint64(nil, uint64(len(value))))
	io.WriteString(h, value)
}

func hashFile(h hash.Hash, path string, size int64) error {
	f, err := os.OpenFile(path, syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	h.Write(binary.BigEndian.AppendUint64(nil, uint64(size)))
	n, err := io.Copy(h, f)
	if err != nil {
		return err
	}
	if n != size {
		return errors.New("release input changed while reading")
	}
	return nil
}

func fingerprint(root string, release bool) (string, error) {
	if _, err := inspect(root, true, 0); err != nil {
		return "", err
	}
	if release {
		for _, name := range []string{".env", "data", "vault", "scopes", ".eve/.workflow-data"} {
			if _, err := os.Lstat(filepath.Join(root, name)); !errors.Is(err, os.ErrNotExist) {
				return "", errors.New("private state in release")
			}
		}
		for _, name := range inputs {
			s, err := inspect(filepath.Join(root, name), false, 0)
			if err != nil {
				return "", err
			}
			if s.Size == 0 || ((name == wrapper || name == deploy || name == launcher) && s.Mode&1 == 0) {
				return "", fmt.Errorf("missing or unusable runtime input %s", name)
			}
		}
	}
	h := sha256.New()
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || path == root {
			return err
		}
		name := d.Name()
		if name == ".git" || name == ".ssh" || name == ".env" || (strings.HasPrefix(name, ".env.") && name != ".env.example") {
			return errors.New("private input in release")
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		field(h, rel)
		if d.Type()&fs.ModeSymlink != 0 {
			// npm workspaces require a few relative links. Check lexical
			// containment and resolve the complete chain within this tree.
			bad := errors.New("unsafe release link")
			info, err := d.Info()
			if !release || err != nil || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
				return bad
			}
			target, err := os.Readlink(path)
			if err != nil || filepath.IsAbs(target) || filepath.Clean(target) != target ||
				!filepath.IsLocal(filepath.Join(filepath.Dir(rel), target)) {
				return bad
			}
			dest, err := filepath.EvalSymlinks(path)
			if err != nil {
				return bad
			}
			resolved, err := filepath.Rel(root, dest)
			if err != nil || !filepath.IsLocal(resolved) {
				return bad
			}
			field(h, "link")
			field(h, target)
			return nil
		}
		meta, err := inspect(path, d.IsDir(), 0)
		if err != nil {
			return err
		}
		field(h, fmt.Sprint(meta.Mode))
		if release && !d.IsDir() {
			return hashFile(h, path, meta.Size)
		}
		return nil
	})
	return fmt.Sprintf("%x", h.Sum(nil)), err
}

// State, Telegram offsets and token files never participate in an exchange.
type pair struct {
	active, standby string
	directory       bool
	mode            uint32
}

func layout(root string) ([]pair, string, error) {
	etc := filepath.Join(root, "etc")
	slot := filepath.Join(etc, "hilbert-standby")
	for _, d := range []string{".", "opt", "etc", "etc/systemd", "etc/systemd/system", "etc/hilbert", "etc/hilbert-proxy"} {
		if _, err := inspect(filepath.Join(root, d), true, 0); err != nil {
			return nil, "", err
		}
	}
	if _, err := inspect(slot, true, 0700); err != nil {
		return nil, "", err
	}
	pairs := []pair{{filepath.Join(root, "opt/hilbert-bot"), filepath.Join(root, "opt/hilbert-standby"), true, 0}}
	for _, name := range units {
		a, b := filepath.Join(etc, "systemd/system", name), filepath.Join(slot, name)
		pairs = append(pairs, pair{a, b, false, 0644}, pair{a + ".d", b + ".d", true, 0755})
	}
	for _, name := range []string{"bot.env", "poll.env", "proxy.env"} {
		dir := "hilbert"
		if name == "proxy.env" {
			dir = "hilbert-proxy"
		}
		pairs = append(pairs, pair{filepath.Join(etc, dir, name), filepath.Join(slot, name), false, 0600})
	}
	return pairs, filepath.Join(slot, "switch.json"), nil
}

type stamp struct {
	Device, Inode uint64
	Hash          string
}

func (p pair) stamp(path string) (stamp, error) {
	meta, err := inspect(path, p.directory, p.mode)
	if err != nil {
		return stamp{}, err
	}
	h := sha256.New()
	field(h, fmt.Sprint(meta.Mode, meta.Mtim))
	if !p.directory {
		err = hashFile(h, path, meta.Size)
	} else if p.mode != 0 {
		var list []os.DirEntry
		list, err = os.ReadDir(path)
		if err != nil {
			return stamp{}, err
		}
		for _, d := range list {
			file := filepath.Join(path, d.Name())
			info, err := inspect(file, false, 0644)
			if err != nil {
				return stamp{}, err
			}
			field(h, d.Name())
			field(h, fmt.Sprint(info.Dev, info.Ino, info.Mtim))
			if err := hashFile(h, file, info.Size); err != nil {
				return stamp{}, err
			}
		}
	}
	return stamp{meta.Dev, meta.Ino, fmt.Sprintf("%x", h.Sum(nil))}, err
}

type sides struct{ Active, Standby stamp }

func (p pair) current() (sides, error) {
	a, err := p.stamp(p.active)
	if err != nil {
		return sides{}, err
	}
	b, err := p.stamp(p.standby)
	if err != nil {
		return sides{}, err
	}
	if a.Device != b.Device || a.Inode == b.Inode {
		return sides{}, errors.New("release pair must be distinct on one filesystem")
	}
	return sides{a, b}, nil
}
