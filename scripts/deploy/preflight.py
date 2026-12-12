"""Non-root systemd admission gate for the two Hilbert clients."""
import ctypes
import os
import re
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


if __name__ == "__main__":
    verify(os.environ, os.geteuid(), landlock_abi())
