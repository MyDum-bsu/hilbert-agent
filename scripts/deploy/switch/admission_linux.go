package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"unicode/utf8"
)

const (
	owner   = "OWNER_USER_ID"
	allowed = "TELEGRAM_ALLOWED_USER_IDS"
	token   = "TELEGRAM_BOT_TOKEN"
	webhook = "TELEGRAM_WEBHOOK_SECRET_TOKEN"
	bearer  = "ASSISTANT_BEARER"
	project = "SECOND_BRAIN_MCP_PROJECT"
)

var (
	chatModel    = regexp.MustCompile(`^gemini-4-neon(-(low|medium|high|xhigh))?$`)
	ownerID      = regexp.MustCompile(`^[1-9][0-9]{0,18}$`)
	projectID    = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,63}$`)
	setting      = regexp.MustCompile(`^[A-Z][A-Z0-9_]*$`)
	scopeID      = regexp.MustCompile(`^(dm-|group--)[1-9][0-9]*$`)
	providerHome = regexp.MustCompile(`^acp-(owner|(dm-|group--)[1-9][0-9]*)$`)
	unsafeVault  = errors.New("unsafe memory tree, check ownership, aliases and modes")
)

func identity(get func(string) string) error {
	for _, key := range []string{"ANTIGRAVITY_MODEL", "HELPER_MODEL"} {
		if model := get(key); model != "" && !chatModel.MatchString(model) {
			return errors.New("unapproved Hilbert conversational model")
		}
	}

	if !ownerID.MatchString(get(owner)) || get(allowed) != get(owner) {
		return errors.New("pin exactly one owner in both Telegram settings")
	}
	seen := map[string]bool{}
	for _, key := range []string{token, webhook, bearer} {
		v := get(key)
		if v == "" || strings.TrimSpace(v) != v || seen[v] {
			return errors.New("missing, malformed or reused transport credentials")
		}
		seen[v] = true
	}
	return nil
}

func preflight(get func(string) string, uid int, abi uintptr) error {
	if uid == 0 || abi < 8 {
		return errors.New("Hilbert requires a non-root account and Landlock ABI 8+")
	}
	return identity(get)
}

// Never source an EnvironmentFile. Accept a strict single-line subset and
// keep values out of diagnostics, including malformed assignments.
func fields(path string) (map[string]string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	invalid := errors.New("use one simple assignment per setting")
	if !utf8.Valid(data) || strings.ContainsAny(string(data), "\x00\r\\") {
		return nil, invalid
	}
	env := make(map[string]string)
	for raw := range strings.SplitSeq(string(data), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		name, value, ok := strings.Cut(line, "=")
		name, value = strings.TrimSpace(name), strings.TrimSpace(value)
		_, duplicate := env[name]
		if !ok || !setting.MatchString(name) || duplicate {
			return nil, invalid
		}
		if len(value) > 1 && (value[0] == '\'' || value[0] == '"') && value[0] == value[len(value)-1] {
			value = value[1 : len(value)-1]
		}
		if strings.ContainsAny(value, "'\"") {
			return nil, invalid
		}
		env[name] = value
	}
	return env, nil
}

func checkClients(slot string) error {
	var first map[string]string
	for _, name := range []string{"bot.env", "poll.env"} {
		env, err := fields(filepath.Join(slot, name))
		if err != nil {
			return err
		}
		if err := identity(func(k string) string { return env[k] }); err != nil {
			return err
		}
		p := env[project]
		if p == "" {
			p = "hilbert"
		}
		if !projectID.MatchString(p) || p == "all" || p == "private" || strings.HasPrefix(p, "peer_") || strings.HasPrefix(p, "private_") {
			return errors.New("invalid Second Brain project")
		}
		env[project] = p
		if env["SECOND_BRAIN_MCP_URL"] != "" && env["SECOND_BRAIN_MCP_COMMAND"] != "" {
			return errors.New("choose one Second Brain transport")
		}
		if first == nil {
			first = env
		}
		for _, k := range []string{owner, allowed, token, webhook, bearer, "HILBERT_PRIVATE_TERMS", project} {
			if first[k] != env[k] {
				return errors.New("inconsistent client identity or privacy settings")
			}
		}
		// Neither the cursor nor the vault changes slots. Older installs can
		// supply the missing explicit owner pin with a single-ID allowlist.
		old, err := fields(filepath.Join(filepath.Dir(slot), "hilbert", name))
		if err != nil {
			return err
		}
		id := old[owner]
		if id == "" {
			id = old[allowed]
		}
		ok := old[allowed] == ""
		for _, v := range strings.Fields(strings.ReplaceAll(old[allowed], ",", " ")) {
			if v == id {
				ok = true
			}
		}
		if id != env[owner] || !ok || env[token] != old[token] {
			return errors.New("active and candidate bot or owner differ")
		}
	}
	proxy, err := fields(filepath.Join(slot, "proxy.env"))
	if err != nil {
		return err
	}
	for k, v := range proxy {
		if k != "SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE" || v != "/etc/hilbert-proxy/owner.token" {
			return errors.New("unexpected proxy environment setting")
		}
	}
	return nil
}

// Resolve each single component relative to a pinned parent. O_PATH allows
// inspection without opening an imported FIFO, device or link for reading.
func openAt(parent *os.File, name string, flags int) (*os.File, error) {
	fd, err := syscall.Openat(int(parent.Fd()), name, flags|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), name), nil
}

func private(file *os.File, uid int, mode uint32, directory bool) bool {
	var s syscall.Stat_t
	if syscall.Fstat(int(file.Fd()), &s) != nil || s.Uid != uint32(uid) {
		return false
	}
	if directory {
		return s.Mode == syscall.S_IFDIR|mode
	}
	return s.Mode == syscall.S_IFREG|mode && s.Nlink == 1 && s.Size > 0 && s.Size <= 4096
}

func scanVault(dir *os.File) error {
	names, err := dir.Readdirnames(-1)
	if err != nil {
		return err
	}
	for _, name := range names {
		const pathOnly = 0x200000 // Linux O_PATH on supported architectures
		f, err := openAt(dir, name, pathOnly)
		if err != nil {
			return err
		}
		var s syscall.Stat_t
		err = syscall.Fstat(int(f.Fd()), &s)
		if err == nil && s.Mode&syscall.S_IFMT == syscall.S_IFDIR {
			var sub *os.File
			sub, err = openAt(f, ".", syscall.O_DIRECTORY)
			if err == nil {
				err = scanVault(sub)
				sub.Close()
			}
		} else if err == nil && (s.Mode&syscall.S_IFMT != syscall.S_IFREG || s.Nlink != 1 || name == ".git") {
			err = unsafeVault
		}
		f.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

func checkVaults(path string) error {
	root, err := os.OpenFile(path, syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return unsafeVault
	}
	defer root.Close()
	check := func(parent *os.File, name string, scan bool) error {
		d, err := openAt(parent, name, syscall.O_DIRECTORY)
		if err != nil {
			return unsafeVault
		}
		defer d.Close()
		if !private(d, os.Geteuid(), 0700, true) || (scan && scanVault(d) != nil) {
			return unsafeVault
		}
		return nil
	}
	if err = check(root, "vault", true); err != nil {
		return err
	}
	scopes, err := openAt(root, "scopes", syscall.O_DIRECTORY)
	if err != nil {
		return unsafeVault
	}
	defer scopes.Close()
	if !private(scopes, os.Geteuid(), 0700, true) {
		return unsafeVault
	}
	names, err := scopes.Readdirnames(-1)
	if err != nil {
		return unsafeVault
	}
	for _, name := range names {
		vault := scopeID.MatchString(name)
		if vault || providerHome.MatchString(name) {
			if err := check(scopes, name, vault); err != nil {
				return err
			}
		}
	}
	return nil
}

func readPinned(file *os.File, size int64) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(file, size+1))
	if err != nil || int64(len(b)) > size {
		return nil, fmt.Errorf("failed to read bounded %s", filepath.Base(file.Name()))
	}
	return b, nil
}
