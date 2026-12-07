// Kernel Landlock isolation for scheduled jobs and detached wake children spawned by
// agent/lib/schedule-runner.ts. Blocks read/list/exec/link/rename access to systemd
// credential mounts (e.g. /run/credentials/hilbert.service/owner.token), /etc/hilbert,
// /etc/hilbert-proxy, CREDENTIALS_DIRECTORY, explicit owner token paths, and any
// hardlinks to those owner-token inodes while granting read-only access ONLY to a
// validated public.token regular file.
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  isSafePublicProxyTokenFile,
  KNOWN_OWNER_PROXY_TOKENS,
} from "./owner-token-guard.ts";

const DEFAULT_DENY_DIRS = [
  "/run/credentials",
  "/etc/hilbert",
  "/etc/hilbert-proxy",
] as const;

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathExistsOnDisk(candidate: string | undefined): boolean {
  const trimmed = candidate?.trim();
  if (!trimmed) return false;
  try {
    lstatSync(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true whenever a scheduled or wake child must run inside a Landlock domain that
 * blocks owner-only credentials: always under IVA_LANDLOCK_SANDBOX=1, whenever systemd
 * CREDENTIALS_DIRECTORY is present (in parent env or release `.env`), or whenever any
 * configured or well-known owner token file exists on disk (including paths discovered
 * from release `.env`).
 */
export function needsScheduleLandlock(
  env: Readonly<Record<string, string | undefined>>,
  extraOwnerPaths: readonly string[] = [],
  extraCredDirs: readonly string[] = [],
): boolean {
  if (env.IVA_LANDLOCK_SANDBOX === "1") return true;
  if ((env.CREDENTIALS_DIRECTORY ?? "").trim() !== "") return true;
  if (extraCredDirs.some((dir) => dir.trim() !== "")) return true;
  if (KNOWN_OWNER_PROXY_TOKENS.some((path) => pathExistsOnDisk(path))) return true;
  return (
    pathExistsOnDisk(env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE) ||
    pathExistsOnDisk(env.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE) ||
    extraOwnerPaths.some((path) => pathExistsOnDisk(path))
  );
}

export function resolveTrustedPython3(): string {
  const python = ["/usr/bin/python3", "/usr/local/bin/python3"].find((path) => {
    if (!isExecutableFile(path)) return false;
    const target = realpathSync(path);
    return (
      dirname(target) === dirname(path) &&
      /^python3(?:\.\d+)?$/u.test(basename(target))
    );
  });
  if (!python) {
    throw new Error("Trusted python3 not found for schedule Landlock launch");
  }
  return python;
}

// Self-contained isolated Python (-I -S) Landlock launcher. Uses Linux Landlock syscalls
// directly via ctypes and fails closed (exit 126) on unsupported kernels, ENOSYS/EPERM,
// invalid grants, or unaccounted hardlinks to denied owner credential inodes so the target
// command never runs without complete kernel isolation.
export const SCHEDULE_LANDLOCK_PYTHON = `
import ctypes as c
import os
import stat
import sys
import time

CLOSE_RANGE, CREATE, ADD_RULE, RESTRICT_SELF = 436, 444, 445, 446
EXECUTE, WRITE_FILE, READ_FILE = 1, 1 << 1, 1 << 2
MAKE_CHAR, MAKE_BLOCK = 1 << 6, 1 << 11
TRUNCATE, IOCTL_DEV = 1 << 14, 1 << 15
SUPPORTED_MACHINES = ("x86_64", "aarch64", "riscv64")
SHARED_ROOT_DIRS = frozenset({
    "/", "/tmp", "/var", "/var/tmp", "/run", "/etc", "/usr",
    "/home", "/root", "/opt", "/srv", "/proc", "/sys", "/dev",
    "/bin", "/sbin", "/lib", "/lib64",
})
SCAN_MAX_ENTRIES = 4000
SCAN_MAX_SECONDS = 0.25


class PathRule(c.Structure):
    _pack_ = 1
    _fields_ = [("access", c.c_uint64), ("parent_fd", c.c_int32)]


def checked(result):
    if result < 0:
        err = c.get_errno()
        raise OSError(err, os.strerror(err))
    return result


def norm_abs(path):
    if not path or not path.startswith("/"):
        raise ValueError("expected absolute path")
    out = os.path.normpath(path)
    if out == "/":
        raise ValueError("refusing to deny filesystem root")
    return out


def main(argv):
    split = argv.index("--")
    flags = argv[:split]
    command = argv[split + 1:]
    if not command or len(flags) % 2 != 0:
        raise ValueError("expected [--deny-dir p | --deny-file p | --allow-ro p ...] -- cmd [args...]")

    deny_dirs = []
    deny_files = []
    allow_ro = []
    for i in range(0, len(flags), 2):
        flag, value = flags[i], flags[i + 1]
        if flag == "--deny-dir":
            deny_dirs.append(norm_abs(value))
        elif flag == "--deny-file":
            deny_files.append(norm_abs(value))
        elif flag == "--allow-ro":
            allow_ro.append(norm_abs(value))
        else:
            raise ValueError(f"unknown flag: {flag}")

    if sys.platform != "linux" or c.sizeof(c.c_void_p) != 8 or os.uname().machine not in SUPPORTED_MACHINES:
        raise ValueError("unsupported Landlock platform")

    libc = c.CDLL(None, use_errno=True)
    libc.syscall.restype = c.c_long

    checked(libc.syscall(CLOSE_RANGE, 3, c.c_uint(0xffffffff), 0))
    abi = checked(libc.syscall(CREATE, None, 0, 1))
    if abi < 1:
        raise ValueError("Landlock ABI >= 1 required")

    if abi >= 6:
        fs = (1 << 16) - 1
        attr = (c.c_uint64 * 3)(fs, 0, 3)
        attr_size = 24
    elif abi == 5:
        fs = (1 << 16) - 1
        attr = (c.c_uint64 * 2)(fs, 0)
        attr_size = 16
    elif abi == 4:
        fs = (1 << 15) - 1
        attr = (c.c_uint64 * 2)(fs, 0)
        attr_size = 16
    elif abi == 3:
        fs = (1 << 15) - 1
        attr = (c.c_uint64 * 1)(fs)
        attr_size = 8
    elif abi == 2:
        fs = (1 << 14) - 1
        attr = (c.c_uint64 * 1)(fs)
        attr_size = 8
    else:
        fs = (1 << 13) - 1
        attr = (c.c_uint64 * 1)(fs)
        attr_size = 8

    rules = checked(libc.syscall(CREATE, c.byref(attr), attr_size, 0))

    def add_rule(fd, access):
        checked(libc.syscall(ADD_RULE, rules, 1, c.byref(PathRule(access, fd)), 0))

    deny_set = set()
    deny_dir_reals = set()
    deny_dir_inodes = set()
    deny_file_set = set()

    def record_deny_dir_inode(real_dir):
        try:
            fd = os.open(real_dir, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
        except OSError:
            return
        try:
            st = os.fstat(fd)
            if stat.S_ISDIR(st.st_mode):
                deny_dir_inodes.add((st.st_dev, st.st_ino))
        finally:
            os.close(fd)

    # Canonicalize every denied directory and file path so non-canonical symlinked parents
    # never become split_dir ancestors and every Landlock rule tracks real dentry paths.
    for path in deny_dirs:
        real = norm_abs(os.path.realpath(path))
        deny_set.add(real)
        deny_dir_reals.add(real)
        record_deny_dir_inode(real)
        owner_cand = os.path.join(real, "owner.token")
        owner_real = norm_abs(os.path.realpath(owner_cand))
        deny_file_set.add(owner_real)
        deny_set.add(owner_real)
    for path in deny_files:
        real = norm_abs(os.path.realpath(path))
        deny_set.add(real)
        deny_file_set.add(real)

    pinned_denied_fds = {}
    found_link_keys = {}
    found_link_paths = {}
    denied_link_parent_inodes = set()
    denied_real_files = set()

    def record_denied_link(key, parent_stat, parent_real, name, add_to_deny_set):
        entry_key = (parent_stat.st_dev, parent_stat.st_ino, name)
        link_path = "/" + name if parent_real == "/" else parent_real + "/" + name
        found_link_keys[key].add(entry_key)
        found_link_paths[key][entry_key] = link_path
        denied_link_parent_inodes.add((parent_stat.st_dev, parent_stat.st_ino))
        if add_to_deny_set:
            deny_set.add(link_path)

    def missing_inodes():
        out = {}
        for key, fd in pinned_denied_fds.items():
            nlink = os.fstat(fd).st_nlink
            if len(found_link_keys[key]) < nlink:
                out[key] = nlink
        return out

    def scan_tree_for_links(
        root_dir,
        target_keys,
        add_to_deny_set,
        max_entries,
        deadline,
        recursive=True,
        skip_deny_dirs=True,
        mark_denied_subdirs=False,
    ):
        if not target_keys:
            return
        target_devs = {dev for dev, _ in target_keys}
        target_inos = {ino for _, ino in target_keys}
        try:
            root_real = "/" if root_dir == "/" else norm_abs(os.path.realpath(root_dir))
            root_st = os.lstat(root_real)
        except OSError:
            return
        if not stat.S_ISDIR(root_st.st_mode) or root_st.st_dev not in target_devs:
            return
        stack = [root_real]
        visited_dirs = {(root_st.st_dev, root_st.st_ino)}
        seen = 0
        while stack and seen < max_entries and time.monotonic() < deadline:
            cur_dir = stack.pop()
            try:
                cur_fd = os.open(cur_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            except OSError:
                continue
            try:
                cur_st = os.fstat(cur_fd)
                if mark_denied_subdirs:
                    deny_dir_inodes.add((cur_st.st_dev, cur_st.st_ino))
                with os.scandir(cur_fd) as it:
                    for entry in it:
                        seen += 1
                        if seen > max_entries:
                            return
                        try:
                            if entry.is_symlink():
                                continue
                            if entry.is_dir(follow_symlinks=False):
                                if not recursive:
                                    continue
                                child_path = "/" + entry.name if cur_dir == "/" else cur_dir + "/" + entry.name
                                if skip_deny_dirs and child_path in deny_dir_reals:
                                    continue
                                dst = entry.stat(follow_symlinks=False)
                                if dst.st_dev not in target_devs:
                                    continue
                                dkey = (dst.st_dev, dst.st_ino)
                                if mark_denied_subdirs:
                                    deny_dir_inodes.add(dkey)
                                if dkey not in visited_dirs:
                                    visited_dirs.add(dkey)
                                    stack.append(child_path)
                            elif entry.inode() in target_inos:
                                fst = entry.stat(follow_symlinks=False)
                                fkey = (fst.st_dev, fst.st_ino)
                                if fkey in target_keys and stat.S_ISREG(fst.st_mode):
                                    record_denied_link(fkey, cur_st, cur_dir, entry.name, add_to_deny_set)
                                    if not missing_inodes():
                                        return
                        except OSError:
                            continue
            finally:
                os.close(cur_fd)

    def compute_ancestors(paths):
        anc = set()
        for p in paths:
            cur = os.path.dirname(p)
            while True:
                anc.add(cur)
                nxt = os.path.dirname(cur)
                if nxt == cur:
                    break
                cur = nxt
        return anc

    try:
        for path in sorted(deny_file_set):
            try:
                lst = os.lstat(path)
            except OSError:
                continue
            if not stat.S_ISREG(lst.st_mode):
                continue
            key = (lst.st_dev, lst.st_ino)
            parent = os.path.dirname(path)
            try:
                parent_real = "/" if parent == "/" else norm_abs(os.path.realpath(parent))
                parent_stat = os.lstat(parent_real)
            except OSError:
                continue
            if not stat.S_ISDIR(parent_stat.st_mode):
                continue
            name = os.path.basename(path)
            canon_path = "/" + name if parent_real == "/" else parent_real + "/" + name
            if key not in pinned_denied_fds:
                try:
                    fd = os.open(canon_path, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
                except OSError:
                    continue
                fst = os.fstat(fd)
                if not stat.S_ISREG(fst.st_mode) or (fst.st_dev, fst.st_ino) != key:
                    os.close(fd)
                    continue
                pinned_denied_fds[key] = fd
                found_link_keys[key] = set()
                found_link_paths[key] = {}
            denied_real_files.add(canon_path)
            record_denied_link(key, parent_stat, parent_real, name, add_to_deny_set=True)

        denied_inodes = set(pinned_denied_fds.keys())

        # When any denied owner file has hardlinks (st_nlink > 1), first account for links
        # inside denied directories (also adding them to deny_set and tracking subdir inodes),
        # then perform a strictly bounded scan of local workspace / owner-adjacent directories
        # to discover and exclude sibling hardlinks. Any hardlink that remains unaccounted or
        # covered by a granted directory rule before RESTRICT_SELF fails closed (exit 126).
        missing = missing_inodes()
        if missing:
            deadline = time.monotonic() + SCAN_MAX_SECONDS
            for ddir in sorted(deny_dir_reals):
                missing = missing_inodes()
                if not missing:
                    break
                scan_tree_for_links(
                    ddir,
                    missing,
                    True,
                    SCAN_MAX_ENTRIES,
                    deadline,
                    recursive=True,
                    skip_deny_dirs=False,
                    mark_denied_subdirs=True,
                )

        missing = missing_inodes()
        if missing:
            deadline = time.monotonic() + SCAN_MAX_SECONDS
            scan_roots = []
            try:
                cwd_real = os.path.realpath(os.getcwd())
                if cwd_real not in SHARED_ROOT_DIRS:
                    scan_roots.append(cwd_real)
            except OSError:
                pass
            for canon_file in sorted(denied_real_files):
                parent = os.path.dirname(canon_file)
                if parent not in SHARED_ROOT_DIRS and parent not in deny_dir_reals:
                    scan_roots.append(parent)
                grandparent = os.path.dirname(parent)
                if grandparent not in SHARED_ROOT_DIRS and grandparent not in deny_dir_reals:
                    scan_roots.append(grandparent)
            seen_roots = set()
            for root_dir in scan_roots:
                if root_dir in seen_roots:
                    continue
                seen_roots.add(root_dir)
                missing = missing_inodes()
                if not missing:
                    break
                scan_tree_for_links(
                    root_dir,
                    missing,
                    True,
                    SCAN_MAX_ENTRIES,
                    deadline,
                    recursive=True,
                    skip_deny_dirs=True,
                )

            missing = missing_inodes()
            if missing:
                for anc_dir in sorted(compute_ancestors(deny_set)):
                    missing = missing_inodes()
                    if not missing:
                        break
                    scan_tree_for_links(
                        anc_dir,
                        missing,
                        True,
                        SCAN_MAX_ENTRIES,
                        deadline,
                        recursive=False,
                        skip_deny_dirs=True,
                    )

        ancestors = compute_ancestors(deny_set)

        file_access = (EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE | IOCTL_DEV) & fs
        dir_access = fs & ~(MAKE_CHAR | MAKE_BLOCK)
        granted_dirs = set()
        granted_dir_inodes = set()
        granted_file_inodes = set()

        def grant_entry(parent_fd, entry_name, full_path):
            try:
                fd = os.open(entry_name, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent_fd)
            except OSError:
                return
            try:
                st = os.fstat(fd)
                mode = st.st_mode
                if stat.S_ISLNK(mode):
                    return
                key = (st.st_dev, st.st_ino)
                if stat.S_ISDIR(mode):
                    if key in deny_dir_inodes or key in denied_link_parent_inodes:
                        return
                    add_rule(fd, dir_access)
                    granted_dirs.add(full_path)
                    granted_dir_inodes.add(key)
                else:
                    if key in denied_inodes:
                        return
                    add_rule(fd, file_access)
                    granted_file_inodes.add(key)
            finally:
                os.close(fd)

        def split_dir(dir_path, parent_fd=None, entry_name=None):
            try:
                if parent_fd is None:
                    dir_fd = os.open(dir_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
                else:
                    dir_fd = os.open(entry_name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent_fd)
            except OSError:
                return
            try:
                dir_st = os.fstat(dir_fd)
                if (dir_st.st_dev, dir_st.st_ino) in deny_dir_inodes:
                    return
                with os.scandir(dir_fd) as it:
                    entries = list(it)
                for entry in entries:
                    try:
                        if entry.is_symlink():
                            continue
                    except OSError:
                        continue
                    full = "/" + entry.name if dir_path == "/" else dir_path + "/" + entry.name
                    if full in deny_set:
                        continue
                    if full in ancestors:
                        split_dir(full, dir_fd, entry.name)
                    else:
                        grant_entry(dir_fd, entry.name, full)
            finally:
                os.close(dir_fd)

        split_dir("/")

        for path in allow_ro:
            real = norm_abs(os.path.realpath(path))
            if (
                os.path.basename(path) == "owner.token"
                or os.path.basename(real) == "owner.token"
                or real in deny_file_set
                or real in deny_set
            ):
                raise ValueError("allow-ro must not alias owner.token")
            try:
                fd = os.open(real, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
            except FileNotFoundError:
                continue
            try:
                st = os.fstat(fd)
                if not stat.S_ISREG(st.st_mode):
                    raise ValueError("allow-ro must be a regular file")
                if (st.st_dev, st.st_ino) in denied_inodes:
                    raise ValueError("allow-ro inode aliases owner.token")
                add_rule(fd, READ_FILE)
            finally:
                os.close(fd)

        # Mandatory fail-closed gate: no denied owner inode or credential directory may be
        # granted, and every live hardlink of every denied owner inode must remain strictly
        # uncovered by any granted ancestor directory rule; otherwise refuse to launch.
        if not granted_file_inodes.isdisjoint(denied_inodes):
            raise ValueError("denied owner inode was unexpectedly granted")
        if not granted_dir_inodes.isdisjoint(deny_dir_inodes):
            raise ValueError("denied credential directory inode was unexpectedly granted")

        def path_is_uncovered(link_path):
            cur = os.path.dirname(link_path)
            while True:
                if cur in granted_dirs:
                    return False
                try:
                    ast = os.lstat(cur)
                except OSError:
                    return False
                if stat.S_ISLNK(ast.st_mode):
                    return False
                if (ast.st_dev, ast.st_ino) in granted_dir_inodes:
                    return False
                nxt = os.path.dirname(cur)
                if nxt == cur:
                    break
                cur = nxt
            return True

        for key, fd in pinned_denied_fds.items():
            fresh_st = os.fstat(fd)
            verified = 0
            for link_path in found_link_paths[key].values():
                try:
                    lst = os.lstat(link_path)
                except OSError:
                    continue
                if (lst.st_dev, lst.st_ino) != key or not stat.S_ISREG(lst.st_mode):
                    continue
                if not path_is_uncovered(link_path):
                    raise ValueError("denied owner hardlink has a granted ancestor directory")
                verified += 1
            if verified < fresh_st.st_nlink:
                raise ValueError("owner credential has unaccounted hardlinks outside denied paths")
    finally:
        for fd in pinned_denied_fds.values():
            try:
                os.close(fd)
            except OSError:
                pass

    checked(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
    checked(libc.syscall(RESTRICT_SELF, rules, 0))
    os.close(rules)
    os.execvp(command[0], command)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception as exc:
        try:
            print(f"schedule-landlock: {exc}", file=sys.stderr, flush=True)
        finally:
            os._exit(126)
`.trim();

export function wrapScheduleCommandWithLandlock(
  command: string,
  args: readonly string[],
  parentEnv: Readonly<Record<string, string | undefined>>,
  cleanChildEnv: Readonly<Record<string, string | undefined>>,
  extraOwnerPaths: readonly string[] = [],
  extraDenyDirs: readonly string[] = [],
): { readonly command: string; readonly args: readonly string[] } {
  const python = resolveTrustedPython3();

  const denyDirs = new Set<string>(DEFAULT_DENY_DIRS);
  const denyFiles = new Set<string>(KNOWN_OWNER_PROXY_TOKENS);
  for (const rawDir of [parentEnv.CREDENTIALS_DIRECTORY, ...extraDenyDirs]) {
    const trimmedDir = rawDir?.trim();
    if (trimmedDir) {
      const resolvedDir = resolve(trimmedDir);
      denyDirs.add(resolvedDir);
      denyFiles.add(join(resolvedDir, "owner.token"));
    }
  }
  for (const raw of [
    parentEnv.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE,
    parentEnv.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE,
    ...extraOwnerPaths,
  ]) {
    const trimmed = raw?.trim();
    if (trimmed) denyFiles.add(resolve(trimmed));
  }

  const allowRoFiles = new Set<string>();
  const publicTokenPath = cleanChildEnv.SECOND_BRAIN_PROXY_TOKEN_FILE?.trim();
  if (
    publicTokenPath &&
    isSafePublicProxyTokenFile(publicTokenPath, parentEnv, {
      requireResolvable: true,
      extraOwnerPaths: [...denyFiles],
    })
  ) {
    try {
      allowRoFiles.add(realpathSync(publicTokenPath));
    } catch {
      // Unresolvable file is not granted.
    }
  }

  const wrapperArgs: string[] = [
    "-I",
    "-S",
    "-c",
    SCHEDULE_LANDLOCK_PYTHON,
    ...[...denyDirs].flatMap((dir) => ["--deny-dir", dir]),
    ...[...denyFiles].flatMap((file) => ["--deny-file", file]),
    ...[...allowRoFiles].flatMap((file) => ["--allow-ro", file]),
    "--",
    command,
    ...args,
  ];
  return { command: python, args: wrapperArgs };
}
