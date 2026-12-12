"""Exercise the built server with throwaway state, no poller and no model."""
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import selectors
import shutil
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
ENTRY = ".output/server/index.mjs"


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def port_of(child):
    deadline = time.monotonic() + 45
    with selectors.DefaultSelector() as events:
        events.register(child.stdout, selectors.EVENT_READ)
        while time.monotonic() < deadline:
            if not events.select(max(0, deadline - time.monotonic())):
                break
            line = child.stdout.readline(4096)
            if not line:
                break
            match = re.fullmatch(rb"\[iva-core\] listening on http://127\.0\.0\.1:(\d+)\s*", line)
            if match:
                return int(match[1])
    raise SystemExit("Shadow failed to bind a private ephemeral listener")


def check(port, method, path, expected, headers=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request(method, path, "{}" if method == "POST" else None,
                           headers or {})
        response = connection.getresponse()
        require(response.status == expected, f"Unexpected status on {path}")
        if path.endswith("/health"):
            body = json.loads(response.read(512))
            require(body.get("ok") is True and body.get("runtime") == "iva-core",
                    "Unexpected health response")
    finally:
        connection.close()


def probe(temp):
    for name in ("data", "vault", "home"):
        (temp / name).mkdir(mode=0o700)
    # No inherited environment, live bearer, init scripts, schedules or update source.
    webhook = secrets.token_hex(32)
    bearer = secrets.token_hex(32)
    env = dict(HOME=str(temp / "home"), TMPDIR=str(temp), PATH="/usr/bin:/usr/local/bin",
               ASSISTANT_DATA_DIR=str(temp / "data"), ASSISTANT_VAULT_DIR=str(temp / "vault"),
               IVA_ROOT=str(ROOT), HOST="127.0.0.1", PORT="0", IVA_PORT="0", IVA_STATS="off",
               IVA_LANDLOCK_SANDBOX="1", HILBERT_ENABLED="1", IVA_HEALTH_PROBE="1",
               MODEL_PROVIDER="antigravity", ENABLE_SECOND_BRAIN="1", OWNER_USER_ID="11",
               TELEGRAM_ALLOWED_USER_IDS="11", TELEGRAM_WEBHOOK_SECRET_TOKEN=webhook,
               ASSISTANT_BEARER=bearer)
    node = shutil.which("node")
    require(node and (ROOT / ENTRY).is_file(), "Build with Node 24 before probing")
    deny = "data:text/javascript,globalThis.fetch=async()=>{throw Error('offline')}"
    with subprocess.Popen([node, "--import", deny, ENTRY], cwd=ROOT, env=env,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          bufsize=0, stderr=subprocess.DEVNULL) as child:
        try:
            port = port_of(child)
            check(port, "GET", "/eve/v1/health", 200)
            check(port, "GET", "/eve/v1/session", 401)
            check(port, "GET", "/eve/v1/session/missing", 404,
                  {"Authorization": "Bearer " + bearer})
            check(port, "POST", "/iva/v1/broker/tools/list", 401,
                  {"Authorization": "Bearer " + bearer})
            check(port, "POST", "/eve/v1/telegram", 401)
            check(port, "POST", "/eve/v1/telegram", 200,
                  {"X-Telegram-Bot-Api-Secret-Token": webhook})
        finally:
            child.terminate()
            try:
                child.wait(10)
            except subprocess.TimeoutExpired:
                child.kill()
                raise
        require(child.returncode == 0, "Unclean shutdown")


if __name__ == "__main__":
    require(os.geteuid() != 0 and not os.path.lexists(ROOT / ".env"),
            "Use an unprivileged account and a clean release without .env")
    with tempfile.TemporaryDirectory(prefix="hilbert-shadow-") as directory:
        probe(Path(directory))
    print("Shadow passed. Health, session, broker, webhook and shutdown verified.")
