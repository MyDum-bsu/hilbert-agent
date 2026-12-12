#!/usr/bin/env -S PATH=/usr/local/bin:/usr/bin:/bin python3 -IS
"""Install one Landlock domain, then replace this process. Invoke with -I -S."""

import ctypes as c
import os
import re
import stat
import sys


# linux/uapi/linux/landlock.h, on the native 64-bit syscall tables below.
CLOSE_RANGE, CREATE, ADD_RULE, RESTRICT_SELF = 436, 444, 445, 446
PUBLIC_TOKEN = "/run/credentials/hilbert.service/public.token"
RESOLVER_FILES = (
    "/run/systemd/resolve/stub-resolv.conf", "/run/systemd/resolve/resolv.conf",
    "/run/resolvconf/resolv.conf", "/run/NetworkManager/resolv.conf",
)
EXECUTE, READ_FILE, READ_DIR = 1, 1 << 2, 1 << 3
LOADERS = {
    "x86_64": ("x86_64-linux-gnu", "ld-linux-x86-64.so.2"),
    "aarch64": ("aarch64-linux-gnu", "ld-linux-aarch64.so.1"),
    "riscv64": ("riscv64-linux-gnu", "ld-linux-riscv64-lp64d.so.1"),
}


class PathRule(c.Structure):
    _pack_ = 1
    _fields_ = [("access", c.c_uint64), ("parent_fd", c.c_int32)]


def checked(result):
    if result < 0:
        err = c.get_errno()
        raise OSError(err, os.strerror(err))
    return result


def components(path):
    parts = path.split("/")
    if parts[0] or any(p in ("", ".", "..") for p in parts[1:]):
        raise ValueError("grants require canonical absolute paths")
    return parts[1:]


def check_grant(path, writable):
    parts = components(path)
    if (len(parts) < 2 or parts[0] in ("home", "root", "proc", "sys", "dev", "boot")
            or ".ssh" in parts or "ssh" in parts
            or (parts[:3] == ["var", "lib", "hilbert"] and (len(parts) == 3 or parts[3] == "home"))
            or (parts[0] == "var" and len(parts) == 2)
            or (parts[0] == "usr" and len(parts) <= (3 if parts[1] == "local" else 2))):
        raise ValueError("unsafe grant root")
    if parts[0] in ("etc", "run"):
        # systemd's %d/public.token for hilbert.service, not its source in /etc.
        if writable or path != PUBLIC_TOKEN:
            raise ValueError("unsafe system grant")
        return True  # must be a regular file
    if writable and parts[0] in ("usr", "bin", "sbin", "lib", "lib64"):
        raise ValueError("writable system grant")
    return False


def pin(path, directory=False):
    """Never re-resolve a checked prefix. O_PATH|O_NOFOLLOW can open a link
    itself at the leaf, so check the object type on the returned FD as well.
    """
    parts = components(path)
    flags = os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open("/", flags | os.O_DIRECTORY)
    try:
        for i, part in enumerate(parts):
            must_dir = directory or i < len(parts) - 1
            child = os.open(part, flags | (os.O_DIRECTORY if must_dir else 0), dir_fd=fd)
            os.close(fd)
            fd = child
        mode = os.fstat(fd).st_mode
        if stat.S_ISLNK(mode) and path == "/etc/resolv.conf":
            # Read this pinned link itself. Never walk a target supplied by it:
            # select a constant resolver file and pin its components afresh.
            target = os.readlink("", dir_fd=fd)
            for trusted in RESOLVER_FILES:
                if target in (trusted, ".." + trusted):
                    resolved = pin(trusted)
                    os.close(fd)
                    return resolved
            raise ValueError("unexpected resolv.conf symlink")
        if not (stat.S_ISREG(mode) or stat.S_ISDIR(mode)):
            raise ValueError("grant must name a directory or regular file, not a link")
        return fd, mode
    except BaseException:
        os.close(fd)
        raise


def acp_home(vault):
    # The parent may run Git and open card indexes in the vault. Only the
    # broker may mutate it. Keep provider login and temp files in a sibling
    # outside every memory tree, with the same scope key as the turn.
    parent, name = os.path.split(vault)
    if name == "vault":
        parent, key = os.path.join(parent, "scopes"), "owner"
    elif (os.path.basename(parent) == "scopes"
          and re.fullmatch(r"(dm-|group--)[1-9][0-9]*", name)):
        key = name
    else:
        raise ValueError("invalid installed vault layout")
    name = "acp-" + key
    home = os.path.join(parent, name)
    check_grant(home, True)
    scopes, _ = pin(parent, directory=True)
    try:
        try:
            os.mkdir(name, mode=0o700, dir_fd=scopes)
        except FileExistsError:
            pass
        fd = os.open(name, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=scopes)
    finally:
        os.close(scopes)
    info = os.fstat(fd)
    if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError("unsafe scope home")
    os.environ.update(HOME=home, TMPDIR=home, ASSISTANT_VAULT_DIR=vault)
    return home, fd


def main(argv):
    split = argv.index("--")
    if (split < 2 or split % 2 or argv[0] not in ("--rw", "--acp-vault") or split + 1 >= len(argv)
            or any(flag != "--ro" for flag in argv[2:split:2])):
        raise ValueError("expected (--rw | --acp-vault) dir [--ro path ...] -- command [arg ...]")
    cwd, ro, command = argv[1], argv[3:split:2], argv[split + 1:]
    check_grant(cwd, True)
    if sys.platform != "linux" or c.sizeof(c.c_void_p) != 8:
        raise ValueError("unsupported syscall table")
    multiarch, loader = LOADERS[os.uname().machine]
    libc = c.CDLL(None, use_errno=True)
    libc.syscall.restype = c.c_long

    # Even FDs above a subsequently lowered RLIMIT_NOFILE must not survive.
    checked(libc.syscall(CLOSE_RANGE, 3, c.c_uint(0xffffffff), 0))
    abi = checked(libc.syscall(CREATE, None, 0, 1))  # CREATE_RULESET_VERSION
    if abi < 6:
        raise ValueError("Landlock ABI >= 6 required")
    # ABI 6 guarantees REFER, TRUNCATE and IOCTL_DEV (bits 13-15) in addition
    # to the original filesystem rights. No further FS bits exist through ABI 8.
    fs = (1 << 16) - 1
    # ABI 6: isolate abstract UNIX sockets and signals. Leave TCP unchanged.
    attr = (c.c_uint64 * 3)(fs, 0, 3)
    rules = checked(libc.syscall(CREATE, c.byref(attr), 24, 0))

    def add(fd, access):
        checked(libc.syscall(ADD_RULE, rules, 1, c.byref(PathRule(access, fd)), 0))

    vault, _ = pin(cwd, directory=True)
    rw, writable = cwd, vault
    if argv[0] == "--acp-vault":
        rw, writable = acp_home(cwd)
        add(vault, READ_DIR | READ_FILE)
    # No need for MAKE_CHAR, MAKE_BLOCK or device ioctls.
    add(writable, fs & ~((1 << 6) | (1 << 11) | (1 << 15)))
    if writable != vault:
        os.close(writable)
    for path in ro:
        file_only = check_grant(path, False)
        # Landlock unions matching rules. Keep runtime permissions disjoint.
        if any(os.path.commonpath((path, root)) in (path, root) for root in (rw, cwd)):
            raise ValueError("runtime grant overlaps a scope")
        fd, mode = pin(path)
        if stat.S_ISREG(mode) and os.fstat(fd).st_nlink != 1:
            raise ValueError("linked runtime grant")
        if file_only and not stat.S_ISREG(mode):
            raise ValueError("credential grant must be a regular file")
        access = READ_FILE
        if stat.S_ISDIR(mode):
            access |= READ_DIR | EXECUTE
        elif not file_only and mode & 0o111:
            access |= EXECUTE
        add(fd, access)
        os.close(fd)

    # Fixed system runtime only. The caller can grant additional specific code
    # (including a Python executable and stdlib); never infer roots from PATH,
    # HOME, the command, its shebang, or ld.so's configuration.
    libdir = "/usr/lib/" + multiarch
    version = "%d.%d" % sys.version_info[:2]
    for path, access in (
        (libdir, READ_FILE), (libdir + "/" + loader, READ_FILE | EXECUTE),
        ("/etc/ld.so.cache", READ_FILE), ("/etc/ssl/openssl.cnf", READ_FILE),
        ("/etc/resolv.conf", READ_FILE), ("/etc/hosts", READ_FILE),
        ("/etc/nsswitch.conf", READ_FILE), ("/etc/ssl/certs/ca-certificates.crt", READ_FILE),
        (f"/usr/local/lib/libpython{version}.so.1.0", READ_FILE),
        ("/usr/bin/env", READ_FILE | EXECUTE), ("/usr/bin/dash", READ_FILE | EXECUTE),
        ("/usr/bin/node", READ_FILE | EXECUTE), ("/usr/local/bin/node", READ_FILE | EXECUTE),
    ):
        try:
            fd, mode = pin(path, directory=path == libdir)
        except FileNotFoundError:
            continue  # installations need not have both prefixes
        if path != libdir and not stat.S_ISREG(mode):
            raise ValueError("invalid system runtime file")
        add(fd, access)
        os.close(fd)

    checked(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
    checked(libc.syscall(RESTRICT_SELF, rules, 0))
    os.close(rules)
    os.fchdir(vault)
    os.close(vault)
    os.execvp(command[0], command)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception as exc:
        try:
            print(f"landlock-exec: {exc}", file=sys.stderr, flush=True)
        finally:
            os._exit(126)
