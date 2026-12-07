// Kernel Landlock isolation for scheduled jobs and detached wake children spawned by
// agent/lib/schedule-runner.ts. Blocks read/list/exec/link/rename access to systemd
// credential mounts (e.g. /run/credentials/hilbert.service/owner.token), /etc/hilbert,
// /etc/hilbert-proxy, CREDENTIALS_DIRECTORY, and explicit owner token paths while
// granting read-only access ONLY to a validated public.token regular file.
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  isSafePublicProxyTokenFile,
  KNOWN_OWNER_PROXY_TOKENS,
  OWNER_PROXY_TOKEN,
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
 * CREDENTIALS_DIRECTORY is present, or whenever an owner token file exists on disk.
 */
export function needsScheduleLandlock(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (env.IVA_LANDLOCK_SANDBOX === "1") return true;
  if ((env.CREDENTIALS_DIRECTORY ?? "").trim() !== "") return true;
  return (
    pathExistsOnDisk(OWNER_PROXY_TOKEN) ||
    pathExistsOnDisk(env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE) ||
    pathExistsOnDisk(env.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE)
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
// or invalid grants so the target command never runs without kernel isolation.
export const SCHEDULE_LANDLOCK_PYTHON = `
import ctypes as c
import os
import stat
import sys

CLOSE_RANGE, CREATE, ADD_RULE, RESTRICT_SELF = 436, 444, 445, 446
EXECUTE, WRITE_FILE, READ_FILE = 1, 1 << 1, 1 << 2
MAKE_CHAR, MAKE_BLOCK = 1 << 6, 1 << 11
TRUNCATE, IOCTL_DEV = 1 << 14, 1 << 15
SUPPORTED_MACHINES = ("x86_64", "aarch64", "riscv64")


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
    deny_file_set = set()
    for path in deny_dirs:
        real = norm_abs(os.path.realpath(path))
        deny_set.add(path)
        deny_set.add(real)
        deny_file_set.add(os.path.join(path, "owner.token"))
        deny_file_set.add(os.path.join(real, "owner.token"))
    for path in deny_files:
        real = norm_abs(os.path.realpath(path))
        deny_set.add(path)
        deny_set.add(real)
        deny_file_set.add(path)
        deny_file_set.add(real)

    denied_inodes = set()
    for path in deny_file_set:
        try:
            st = os.stat(path)
            denied_inodes.add((st.st_dev, st.st_ino))
        except OSError:
            pass

    ancestors = set()
    for path in deny_set:
        cur = os.path.dirname(path)
        while True:
            ancestors.add(cur)
            nxt = os.path.dirname(cur)
            if nxt == cur:
                break
            cur = nxt

    file_access = (EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE | IOCTL_DEV) & fs
    dir_access = fs & ~(MAKE_CHAR | MAKE_BLOCK)

    def grant_entry(path):
        try:
            fd = os.open(path, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
        except OSError:
            return
        try:
            st = os.fstat(fd)
            mode = st.st_mode
            if stat.S_ISLNK(mode):
                return
            if stat.S_ISDIR(mode):
                add_rule(fd, dir_access)
            else:
                if (st.st_dev, st.st_ino) in denied_inodes:
                    return
                add_rule(fd, file_access)
        finally:
            os.close(fd)

    def split_dir(dir_path):
        try:
            entries = list(os.scandir(dir_path))
        except OSError:
            return
        for entry in entries:
            full = "/" + entry.name if dir_path == "/" else dir_path + "/" + entry.name
            if full in deny_set:
                continue
            if full in ancestors:
                split_dir(full)
            else:
                grant_entry(full)

    split_dir("/")

    for path in allow_ro:
        real = norm_abs(os.path.realpath(path))
        if (
            os.path.basename(path) == "owner.token"
            or os.path.basename(real) == "owner.token"
            or real in deny_file_set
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
): { readonly command: string; readonly args: readonly string[] } {
  const python = resolveTrustedPython3();

  const denyDirs = new Set<string>(DEFAULT_DENY_DIRS);
  const credDir = parentEnv.CREDENTIALS_DIRECTORY?.trim();
  if (credDir) denyDirs.add(resolve(credDir));

  const denyFiles = new Set<string>(KNOWN_OWNER_PROXY_TOKENS);
  for (const raw of [
    parentEnv.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE,
    parentEnv.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE,
    ...extraOwnerPaths,
  ]) {
    const trimmed = raw?.trim();
    if (trimmed) denyFiles.add(resolve(trimmed));
  }
  if (credDir) denyFiles.add(join(resolve(credDir), "owner.token"));

  const allowRoFiles = new Set<string>();
  const publicTokenPath = cleanChildEnv.SECOND_BRAIN_PROXY_TOKEN_FILE?.trim();
  if (
    publicTokenPath &&
    isSafePublicProxyTokenFile(publicTokenPath, parentEnv, {
      requireResolvable: true,
      extraOwnerPaths,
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
