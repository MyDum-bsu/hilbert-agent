"""Non-root systemd admission gate for the two Hilbert clients."""
import ctypes
import os
import re
import stat
import sys


def landlock_abi():
    if (sys.platform != "linux" or ctypes.sizeof(ctypes.c_void_p) != 8
            or os.uname().machine not in ("x86_64", "aarch64", "riscv64")):
        return 0
    # landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION)
    return ctypes.CDLL(None).syscall(444, None, 0, 1)


def verify(env, uid, abi):
    if not uid or abi < 8:
        raise SystemExit("Hilbert requires a non-root account and Landlock ABI 8+")
    owner = env.get("OWNER_USER_ID", "").strip()
    allowed = re.split(r"[,\s]+", env.get("TELEGRAM_ALLOWED_USER_IDS", "").strip())
    if not re.fullmatch(r"[1-9][0-9]{0,18}", owner) or allowed != [owner]:
        raise SystemExit("Pin exactly one owner in both Telegram settings")
    required = ("TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET_TOKEN", "ASSISTANT_BEARER")
    values = [env.get(name, "").strip() for name in required]
    if not all(values) or len(set(values)) != len(values):
        raise SystemExit("Missing or reused transport credentials")


def verify_vaults(state):
    # Older releases shared these trees with a writable ACP child. Reject
    # imported aliases before giving trusted memory tools access. The v3
    # domain cannot add links or change contents in the admitted vault.
    def fail(_error=None):
        raise SystemExit("Unsafe vault storage or link. Review the private memory tree")

    def private(path):
        info = os.lstat(path)
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
                or stat.S_IMODE(info.st_mode) != 0o700):
            fail()

    def scan(path):
        private(path)
        for _, dirs, files, fd in os.fwalk(path, onerror=fail, follow_symlinks=False):
            for name in dirs + files:
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    continue
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or name == ".git":
                    fail()

    try:
        scan(os.path.join(state, "vault"))
        scopes = os.path.join(state, "scopes")
        private(scopes)
        for name in os.listdir(scopes):
            if re.fullmatch(r"(dm-|group--)[1-9][0-9]*", name):
                scan(os.path.join(scopes, name))
            elif re.fullmatch(r"acp-(owner|(dm-|group--)[1-9][0-9]*)", name):
                private(os.path.join(scopes, name))
    except OSError:
        fail()


if __name__ == "__main__":
    if sys.argv[1:] != ["--check-vaults"]:
        verify(os.environ, os.geteuid(), landlock_abi())
    verify_vaults("/var/lib/hilbert")
