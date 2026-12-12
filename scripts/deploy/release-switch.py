"""D-109, run manually from an audited root-owned copy outside both releases."""
import ctypes
import fcntl
import hashlib
import http.client
import json
import os
import pwd
import re
from pathlib import Path
import stat
import subprocess
import sys
import time

SERVER = "hilbert.service"
POLL = "hilbert-poll.service"
PROXY = "hilbert-second-brain-proxy.service"
UNITS = (SERVER, POLL, PROXY)


def require(ok, message):
    if not ok:
        raise ValueError(message)


def inspect(path, directory, mode=None):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    require(kind(info.st_mode) and info.st_uid == os.geteuid() and
            not info.st_mode & 0o6022 and (directory or info.st_nlink == 1),
            f"Unsafe release input {path}")
    if mode is not None:
        require(stat.S_IMODE(info.st_mode) == mode, f"Unexpected mode on {path}")
    return [info.st_dev, info.st_ino, info.st_mtime_ns]


def layout(root):
    """No runtime data, poll offsets, receipts or bearer files participate."""
    etc = root / "etc"
    slot = etc / "hilbert-standby"
    units = etc / "systemd/system"
    for directory in (root, root / "opt", etc, etc / "systemd", units,
                      etc / "hilbert", etc / "hilbert-proxy"):
        inspect(directory, True)
    inspect(slot, True, 0o700)
    pairs = [(root / "opt/hilbert-bot", root / "opt/hilbert-standby", True, None)]
    for name in UNITS:
        pairs.append((units / name, slot / name, False, 0o644))
        pairs.append((units / (name + ".d"), slot / (name + ".d"), True, 0o755))
    for name in ("bot.env", "poll.env", "proxy.env"):
        directory = "hilbert-proxy" if name == "proxy.env" else "hilbert"
        pairs.append((etc / directory / name, slot / name, False, 0o600))
    return pairs, slot / "switch.json"


def identity(pair):
    a, b, directory, mode = pair
    result = []
    for path in (a, b):
        values = inspect(path, directory, mode)
        if directory and mode:
            for p in sorted(path.iterdir()):
                values.extend(inspect(p, False, 0o644))
        result.append(values)
    require(result[0][0] == result[1][0] and result[0] != result[1],
            "Release pair must be distinct on one filesystem")
    return result


def check_stage(stage):
    for name in (".env", "data", "vault", "scopes", ".eve/.workflow-data"):
        require(not os.path.lexists(stage / name), "Private state in release")
    # Bind the receipt to the complete candidate, including nested code,
    # launch modes and relative link targets. Run this before stopping units.
    digest = hashlib.sha256()
    for p in sorted(stage.rglob("*")):
        require(p.name not in (".git", ".ssh", ".env") and
                (not p.name.startswith(".env.") or p.name == ".env.example"),
                "Private input in release")
        meta = p.lstat()
        digest.update(json.dumps([str(p.relative_to(stage)), meta.st_mode]).encode("ascii"))
        if stat.S_ISLNK(meta.st_mode):
            target = os.readlink(p)
            digest.update(json.dumps(target).encode("ascii"))
            require(p.lstat().st_uid == os.geteuid() and not os.path.isabs(target) and
                    os.path.normpath(target) == target and
                    Path(os.path.normpath(p.parent / target)).is_relative_to(stage) and
                    p.resolve(strict=True).is_relative_to(stage), "Unsafe release link")
        else:
            inspect(p, stat.S_ISDIR(meta.st_mode))
            if stat.S_ISREG(meta.st_mode):
                digest.update(meta.st_size.to_bytes(8, "big"))
                with p.open("rb") as handle:
                    for block in iter(lambda: handle.read(1024 * 1024), b""):
                        digest.update(block)
    wrapper = stage / "scripts/deploy/poll-bin/agy"
    require(not wrapper.is_symlink() and wrapper.stat().st_mode & 0o001,
            "Missing executable ACP wrapper")
    return digest.hexdigest()


def check_clients(slot):
    # Compare only the fields that must agree across the two services. Do
    # not source environment files or expose credential values in errors.
    required = ("OWNER_USER_ID", "TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_BOT_TOKEN",
                "TELEGRAM_WEBHOOK_SECRET_TOKEN", "ASSISTANT_BEARER")
    def fields(path):
        result = {}
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith(("#", ";")):
                continue
            key, separator, value = line.partition("=")
            key, value = key.strip(), value.strip()
            require(separator and re.fullmatch(r"[A-Z][A-Z0-9_]*", key)
                    and key not in result and "\\" not in value,
                    "Use one simple assignment per setting")
            if value and value[0] in "'\"":
                require(len(value) > 1 and value[-1] == value[0], "Unclosed assignment")
                value = value[1:-1]
            require(not any(c in value for c in "\0'\""), "Unsupported quoting")
            result[key] = value
        return result

    def candidate(path):
        result = fields(path)
        require(all(result.get(k) for k in required), "Incomplete candidate identity")
        require(len({result[k] for k in required[2:]}) == 3, "Reused client credentials")
        require(re.fullmatch(r"[1-9][0-9]{0,18}", result["OWNER_USER_ID"]) and
                result["TELEGRAM_ALLOWED_USER_IDS"] == result["OWNER_USER_ID"],
                "Invalid owner pin")
        project = result.get("SECOND_BRAIN_MCP_PROJECT") or "hilbert"
        require(re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", project) and
                not re.match(r"^(?:all$|peer_|private(?:_|$))", project),
                "Invalid Second Brain project")
        require(not (result.get("SECOND_BRAIN_MCP_URL") and result.get("SECOND_BRAIN_MCP_COMMAND")),
                "Choose one Second Brain transport")
        result["SECOND_BRAIN_MCP_PROJECT"] = project
        return {k: result.get(k) for k in (*required, "HILBERT_PRIVATE_TERMS", "SECOND_BRAIN_MCP_PROJECT")}

    current = candidate(slot / "bot.env")
    require(current == candidate(slot / "poll.env"),
            "Inconsistent client identity or privacy settings")
    # The Telegram cursor, queued messages and owner vault stay in place.
    # A legacy single-user allowlist can supply a missing explicit owner pin.
    for name in ("bot.env", "poll.env"):
        active = fields(slot.parent / "hilbert" / name)
        allowed = active.get("TELEGRAM_ALLOWED_USER_IDS", "")
        owner = active.get("OWNER_USER_ID") or allowed
        require(owner == current["OWNER_USER_ID"] and
                (not allowed or owner in re.split(r"[,\s]+", allowed)) and
                active.get("TELEGRAM_BOT_TOKEN") == current["TELEGRAM_BOT_TOKEN"],
                "Active and candidate bot or owner differ")


def cursor(root):
    # The installer's first-run path discards a backlog on ENOENT. Never
    # enter that path during a switch. Pin both service-owned entries.
    state = root / "var/lib/hilbert"
    for path in (root / "var", root / "var/lib", state):
        inspect(path, True)
    uid = pwd.getpwnam("hilbert").pw_uid if root == Path("/") else os.geteuid()
    directory = os.open(state / "data", os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        meta = os.fstat(directory)
        require(meta.st_uid == uid and stat.S_IMODE(meta.st_mode) == 0o700,
                "Unsafe data directory")
        fd = os.open("telegram-offset.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                     dir_fd=directory)
        with os.fdopen(fd, "rb") as handle:
            meta = os.fstat(fd)
            require(stat.S_ISREG(meta.st_mode) and meta.st_uid == uid and
                    stat.S_IMODE(meta.st_mode) == 0o600 and meta.st_nlink == 1
                    and 0 < meta.st_size <= 4096, "Unsafe Telegram cursor")
            obj = json.loads(handle.read(4097).decode("utf-8"))
            require(isinstance(obj, dict) and type(obj.get("offset")) is int
                    and 0 <= obj["offset"] < 2**53, "Invalid Telegram cursor")
            return obj["offset"]
    finally:
        os.close(directory)


def prepare(root):
    pairs, receipt = layout(root)
    proposed = [identity(pair) for pair in pairs]
    stage = pairs[0][1]
    check_clients(receipt.parent)
    cursor(root)
    digest = check_stage(stage)
    for entry in ("scripts/deploy/preflight.py", "scripts/iva-broker-stdio.ts",
                  "agent/lib/schedule-landlock.py", ".output/server/index.mjs",
                  "scripts/telegram-poll.mjs", "scripts/second-brain-proxy.ts",
                  "prompts/hilbert-soul.md", "src/hilbert/knowledge-packs.json"):
        inspect(stage / entry, False)
        require((stage / entry).stat().st_size > 0, "Empty runtime input")
    for name in UNITS:
        require((stage / "scripts/deploy" / name).read_bytes() ==
                (receipt.parent / name).read_bytes(), "Staged unit mismatch")
    # Open exclusively. Re-running prepare must never redefine the old slot.
    with receipt.open("x", encoding="ascii") as out:
        os.fchmod(out.fileno(), 0o600)
        json.dump({"pairs": proposed, "candidate": digest}, out)
        out.flush()
        os.fsync(out.fileno())
    sync_dir(receipt.parent)


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def exchange(a, b):
    # Linux renameat2(RENAME_EXCHANGE) preserves the old entry at the other
    # name. The inode receipt makes recovery after a partial swap idempotent.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(-100, os.fsencode(a), -100, os.fsencode(b), 2):
        raise OSError(ctypes.get_errno(), "Release exchange failed")
    for directory in {a.parent, b.parent}:
        sync_dir(directory)


def plan(root, forward, *, preflight=False):
    pairs, receipt = layout(root)
    inspect(receipt, False, 0o600)
    saved = json.loads(receipt.read_text(encoding="ascii"))
    old = saved["pairs"]
    require(len(old) == len(pairs), "Invalid switch receipt")
    changes = []
    for index, (pair, original) in enumerate(zip(pairs, old)):
        live = identity(pair)
        require(live in (original, original[::-1]), "Unexpected release drift")
        if preflight and forward and index == 0:
            stage = pair[1] if live == original else pair[0]
            require(check_stage(stage) == saved["candidate"], "Candidate changed after preparation")
        if (live == original) == forward:
            changes.append(pair[:2])
    return changes


def manager(*args):
    subprocess.run(["/usr/bin/systemctl", "--no-ask-password", *args],
                   check=True, timeout=120, env={"PATH": "/usr/bin:/usr/sbin"})


def status(port, path):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        conn.request("GET", path)
        return conn.getresponse().status
    finally:
        conn.close()


def ready(forward):
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        try:
            # The legacy listener has a different liveness route.
            if status(8739, "/health") == 401:
                if forward:
                    if (status(8723, "/eve/v1/health") == 200 and
                            status(8723, "/eve/v1/session") == 401):
                        return
                elif status(8723, "/") < 500:
                    return
        except (OSError, http.client.HTTPException):
            pass
        time.sleep(0.5)
    raise TimeoutError("Listener check failed")


def switch(root, forward, run, check):
    plan(root, forward, preflight=True)
    cursor(root)
    try:
        run("stop", POLL, SERVER, PROXY)
        offset = cursor(root)
        for a, b in plan(root, forward):
            exchange(a, b)
        require(not plan(root, forward), "Incomplete release")
        run("daemon-reload")
        run("start", PROXY, SERVER)
        check(forward)
        require(cursor(root) == offset, "Telegram cursor changed while polling was stopped")
        run("start", POLL)
        for unit in UNITS:
            run("is-active", "--quiet", unit)
    except BaseException:
        if forward:
            # In particular, never hand getUpdates to a candidate that failed
            # the readiness checks. Rollback also works as a separate command.
            switch(root, False, run, check)
        raise


if __name__ == "__main__":
    require(os.geteuid() == 0 and sys.flags.isolated and sys.flags.no_site,
            "Use a trusted root session and /usr/bin/python3 -ISB")
    require(len(sys.argv) == 2 and sys.argv[1] in ("prepare", "activate", "rollback"),
            "Expected prepare, activate or rollback")
    os.umask(0o077)
    lock = os.open("/etc", os.O_DIRECTORY | os.O_NOFOLLOW)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if sys.argv[1] == "prepare":
        prepare(Path("/"))
    else:
        switch(Path("/"), sys.argv[1] == "activate", manager, ready)
