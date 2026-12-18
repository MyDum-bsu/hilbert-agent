import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const ops = import.meta.dirname;
const cutover = join(ops, "cutover-d134.sh");
const rollback = join(ops, "rollback-d134.sh");
const guard = join(ops, "check-prod-env.sh");
const sandbox = join(ops, "launch-sandbox-core.sh");
const node = dirname(process.execPath);

async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "hilbert-d134-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function put(path: string, contents: string, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, { mode });
}

void test("no approval or ambiguous flags: reject before any local or remote action", async () => {
  for (const file of [cutover, rollback]) {
    for (const args of [
      [],
      ["--i-have-owner-approval"],
      ["--check", "--execute"],
      ["--bad"],
    ]) {
      await assert.rejects(run(file, args), { code: 2 });
    }
  }
});

async function prodEnv(t: TestContext) {
  const home = await temp(t);
  const token = join(home, ".config/hilbert-v4/sb-mcp.token");
  const path = join(home, ".config/hilbert-prod/hilbert.env");
  const secret = randomUUID();
  const entries = {
    MODEL_PROVIDER: "antigravity", ANTIGRAVITY_MODEL: "gemini-4-neon",
    ANTIGRAVITY_PERMISSIONS: "autonomous", ANTIGRAVITY_DISABLE_DEFAULT_CUSTOMIZATIONS: "1",
    HILBERT_GUEST_PROVIDER: "custom", HILBERT_GUEST_MODEL: "gemini-4-hydrogen",
    SEARCH_PROVIDER: "gemini", LOCAL_ASR_URL: "http://127.0.0.1:44130",
    LOCAL_ASR_MODEL: "gigaam", LOCAL_ASR_LANGUAGE: "ru", TRANSCRIBE_TIMEOUT_MS: "180000",
    SECOND_BRAIN_MCP_URL: "http://127.0.0.1:18743/mcp", SECOND_BRAIN_MCP_TOKEN_FILE: token,
    HQ_RELAY_URL: "http://127.0.0.1:18742", TELEGRAM_BOT_TOKEN: "123:test",
    TELEGRAM_WEBHOOK_SECRET_TOKEN: "local", TELEGRAM_ALLOWED_USER_IDS: "2,1,3",
    OWNER_USER_ID: "1", ASSISTANT_BEARER: secret, GEMINI_API_KEY: "dummy",
  };
  const lines = Object.entries(entries).map(([k, v]) => `${k}=${v}\n`);
  const contents = lines.join("");
  await put(token, "fixture");
  await put(path, contents);
  const env = { HOME: home, PATH: `${node}:/usr/bin:/bin` };
  const check = () => run(guard, [], { env });
  const reject = async (text: string) => {
    await put(path, text);
    await assert.rejects(check(), (error: Error) => !error.message.includes(secret));
  };
  return { home, path, token, check, reject, lines, contents, secret, env };
}

void test("unified env requires each integration, exact settings and an allowed positive owner", async (t) => {
  const { check, reject, lines, contents } = await prodEnv(t);
  const result = await check();
  assert.equal(result.stdout + result.stderr, "");
  for (const line of lines) await reject(contents.replace(line, ""));
  for (const line of lines) {
    const key = line.split("=")[0];
    await reject(contents.replace(line, `${key}=wrong@value\n`));
    if (key === "HQ_RELAY_URL") break;
  }
  for (const bad of ["0", "-1", "01", "11", "1.5"]) await reject(contents.replace("OWNER_USER_ID=1", `OWNER_USER_ID=${bad}`));
  await reject(contents + "HILBERT_GUEST_BASE_URL=http://example.org\nHILBERT_GUEST_API_KEY=key\n");
  await reject(contents + "HILBERT_GUEST_BASE_URL=https://example.org\n");
});

void test("guest daily limit is optional and accepts only decimal integers 1..10000", async (t) => {
  const { check, reject, path, contents } = await prodEnv(t);
  await check();
  const config = (value: string) => `${contents}HILBERT_GUEST_DAILY_LIMIT=${value}\n`;
  for (const valid of ["1", "30", "9999", "10000"]) {
    await put(path, config(valid));
    await check();
  }
  for (const invalid of ["", "0", "01", "-1", "+1", "2.5", "1e3", "10001", "100000"])
    await reject(config(invalid));
});

void test("/model accepts each active provider and optional GIF keys, never a missing or malformed model", async (t) => {
  const { check, reject, path, contents } = await prodEnv(t);
  const integrations = contents.slice(contents.indexOf("ANTIGRAVITY_PERMISSIONS="));
  const gif = "KLIPY_API_KEY=test\nTENOR_API_KEY=test\nGIPHY_API_KEY=test\n";
  for (const [provider, model, options = ""] of [
    ["antigravity", "gemini-4-carbon"], ["codex", "gpt-6.3-astra"], ["claude", "claude-opus-5-5"],
    ["openrouter", "openai/gpt-6.3-astra", "OPENROUTER_API_KEY=test\n"],
    ["opencode", "deepseek-v4-pro", "OPENCODE_API_KEY=test\n"],
    ["opencode", "opencode-go/deepseek-v4-pro", "OPENCODE_API_KEY=test\n"],
    ["custom", "vendor/test_v1:latest", "CUSTOM_BASE_URL=https://api.example.org:8443/v1\n"],
    ["ollama", "gemma4:31b", "OLLAMA_API_KEY=test\n"],
  ]) {
    const base = `${integrations}MODEL_PROVIDER=${provider}\n${options}${gif}`;
    const key = `${provider.toUpperCase()}_MODEL`;
    await put(path, `${base}${key}=${model}\n`);
    const result = await check();
    assert.equal(result.stdout + result.stderr, "");
    await reject(base);
    if (provider === "opencode") await reject(`${base}${key}=opencode-go/\n`);
    for (const bad of ["", "a@b", "a,b", "a+b", "a=b", "a b"]) await reject(`${base}${key}=${bad}\n`);
  }
});

void test("/model requires the active provider's own nonempty API key", async (t) => {
  const { reject, contents } = await prodEnv(t);
  for (const provider of ["ollama", "openrouter", "opencode"]) {
    const prefix = provider.toUpperCase();
    const active = contents.replace("MODEL_PROVIDER=antigravity", `MODEL_PROVIDER=${provider}`) + `${prefix}_MODEL=test\n`;
    await reject(active);
    await reject(`${active}${prefix}_API_KEY=\n`);
  }
});

void test("/model keeps Antigravity safety settings mandatory while another provider is active", async (t) => {
  const { check, reject, path, contents } = await prodEnv(t);
  const active = contents.replace("MODEL_PROVIDER=antigravity", "MODEL_PROVIDER=codex") + "CODEX_MODEL=gpt-6.3-astra\n";
  await put(path, active);
  await check();
  for (const setting of ["ANTIGRAVITY_PERMISSIONS=autonomous", "ANTIGRAVITY_DISABLE_DEFAULT_CUSTOMIZATIONS=1"]) {
    await reject(active.replace(setting, ""));
    await reject(active.replace(setting, `${setting.split("=")[0]}=invalid`));
  }
});

void test("/model rejects unknown providers and invalid custom or guest HTTPS authorities", async (t) => {
  const { check, reject, path, contents } = await prodEnv(t);
  for (const provider of ["", "unknown", "Codex", "constructor"])
    await reject(contents.replace("MODEL_PROVIDER=antigravity", `MODEL_PROVIDER=${provider}`));
  const custom = contents.replace("MODEL_PROVIDER=antigravity", "MODEL_PROVIDER=custom") + "CUSTOM_MODEL=example\n";
  await reject(custom);
  await reject(contents + "CUSTOM_BASE_URL=http://example.org\n");
  await put(path, contents + "CUSTOM_BASE_URL=https://example.org\n");
  await check();
  const guest = contents + "HILBERT_GUEST_API_KEY=test\n";
  await put(path, `${guest}HILBERT_GUEST_BASE_URL=https://api.example.org:8443/v1\n`);
  await check();
  for (const url of ["", "http://example.org/v1", "https://", "https:///v1", "https://a..b/v1", "https://a..b:99999/v1",
    "https://user@example.org/v1", "https://example.org:0", "https://example.org:65536", "https://256.0.0.1/v1"]) {
    await reject(`${custom}CUSTOM_BASE_URL=${url}\n`);
    await reject(`${guest}HILBERT_GUEST_BASE_URL=${url}\n`);
  }
});

void test("check-prod-env and cutover reject every unit override, inline secret and ambiguous assignment", async (t) => {
  const { home, contents, reject, secret, env } = await prodEnv(t);
  for (const line of [
    "TELEGRAM_MIGRATION_NO_DROP=0", "IVA_ENV_FILE=/other", "ASSISTANT_DATA_DIR=/tmp",
    "ASSISTANT_VAULT_DIR=/tmp", "IVA_LOCK_DIR=/tmp", "IVA_ROOT=/tmp", "HOST=localhost",
    "PORT=8080", "IVA_PORT=8080", "ASSISTANT_HOST=http://localhost:8080", "PATH=/tmp", "HOME=/tmp",
    "WORKFLOW_LOCAL_HEADERS_TIMEOUT_MS=1", "HILBERT_ENABLED=0", "HILBERT_SANDBOX_SCOPED_AUTH=1",
    "CLAUDE_COMMAND=/tmp/alternate", "OLLAMA_BASE_URL=https://example.org/v1",
    "HILBERT_ALLOW_UNCONFINED_TEST=1", `HQ_RELAY_TOKEN=${secret}`, "HQ_RELAY_TOKEN_FILE=/other",
    `SECOND_BRAIN_MCP_TOKEN=${secret}`, "MODEL_PROVIDER=antigravity", "export A=1", "A=bad\\",
    "A='x'", "A=x # note", "A=\u0000x", `X=$(touch ${home}/executed)`, "SECOND_BRAIN_MCP_TOKEN=",
  ]) await reject(contents + line + "\n");
  await assert.rejects(access(join(home, "executed")));
  await assert.rejects(run(cutover, ["--check"], { env }), /forbidden hilbert.env key: SECOND_BRAIN_MCP_TOKEN/u);
});

void test("env and SB token must be private, nonempty regular files, never symlinks", async (t) => {
  const { token, path, check } = await prodEnv(t);
  for (const file of [token, path]) {
    const original = await readFile(file, "utf8");
    await chmod(file, 0o644);
    await assert.rejects(check(), /0600/u);
    await chmod(file, 0o600);
    await put(file, "  \n");
    await assert.rejects(check());
    await rm(file);
    await put(file + ".other", original);
    await symlink(file + ".other", file);
    await assert.rejects(check(), /0600/u);
    await rm(file);
    await put(file, original);
    await check();
  }
});

void test("RO and RW credentials must be distinct and private", async (t) => {
  const { home, token, env } = await prodEnv(t);
  const verify = () => run("bash", ["-c", 'source "$1"; verify_credentials', "test", cutover], { env });
  await put(join(home, ".gemini/antigravity-cli/antigravity-oauth-token"), "fixture");
  const rw = join(dirname(token), "hq-relay.token");
  await put(join(dirname(token), "hq-relay-ro.token"), "read");
  await put(rw, "read\n");
  await assert.rejects(verify(), /must differ/u);
  await put(rw, "write");
  await verify();
  await chmod(rw, 0o644);
  await assert.rejects(verify(), /unsafe private file/u);
});

void test("poller survives core restarts to save the /restart or /model offset", async () => {
  const unit = await readFile(join(ops, "hilbert-prod-poll.service.in"), "utf8");
  assert.match(unit, /^Wants=hilbert-prod\.service$/mu);
  assert.doesNotMatch(unit, /^Requires=hilbert-prod\.service$/mu);
});

void test("systemd-analyze --user verify both real templates with checkout mounted as runtime", async () => {
  // Do not install anything or let the verifier use the running user manager.
  await run("bwrap", ["--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
    "--tmpfs", "/tmp", "--tmpfs", join(process.env.HOME!, ".config"),
    "--ro-bind", join(ops, "../.."), join(process.env.HOME!, "projects/hilbert-runtime"),
    "--", "/bin/bash", "-c", 'source "$1"; verify_sandbox_mount; verify_templates', "test", cutover]);
});

void test("actual Sandbox launch keeps RO credentials private and sees atomic agy replacement", async (t) => {
  const home = await temp(t);
  const config = join(home, ".config/hilbert-sandbox");
  const relay = join(home, ".config/hilbert-v4");
  const data = join(home, ".local/state/hilbert-sandbox/shared/data");
  const agy = join(home, ".local/bin/agy");
  await mkdir(join(home, ".local/opt"), { recursive: true });
  await symlink(dirname(node), join(home, ".local/opt/node24"));
  await put(agy, "#!/bin/sh\necho v1\n", 0o700);
  await put(agy + ".new", "#!/bin/sh\necho v2\n", 0o700);
  await put(join(config, "core.bearer"), "bearer");
  await put(join(config, "core.env"), "GEMINI_API_KEY=test\n");
  for (const name of ["hq-relay", "hq-relay-ro", "sb-mcp"]) await put(join(relay, name + ".token"), name);
  await put(join(home, "projects/hilbert-runtime/packages/iva-core/bin/eve.js"), `
    const fs = require('node:fs'), assert = require('node:assert/strict');
    const env = process.env;
    const version = () => require('node:child_process').execFileSync(env.ANTIGRAVITY_COMMAND, {encoding:'utf8'}).trim();
    assert.equal(version(), 'v1');
    assert.equal(env.ANTIGRAVITY_PERMISSIONS, 'autonomous');
    assert.equal(env.ANTIGRAVITY_DISABLE_DEFAULT_CUSTOMIZATIONS, '1');
    assert.equal(env.HILBERT_GUEST_PROVIDER, 'custom');
    assert.equal(env.HILBERT_GUEST_MODEL, 'gemini-4-hydrogen');
    assert.equal(env.GEMINI_API_KEY, 'test');
    assert.equal(env.HQ_RELAY_TOKEN, undefined);
    assert.equal(fs.existsSync('${relay}/hq-relay.token'), false);
    assert.equal(fs.readFileSync(env.HQ_RELAY_TOKEN_FILE,'utf8'), 'hq-relay-ro');
    assert.deepEqual(fs.readdirSync('/run/hilbert-sandbox-creds').sort(), ['core.bearer','hq-relay-ro.token','sb-mcp.token']);
    fs.writeFileSync(env.ASSISTANT_DATA_DIR+'/ready', 'ready');
    const timer = setInterval(() => {
      if (!fs.existsSync(env.ASSISTANT_DATA_DIR+'/updated')) return;
      clearInterval(timer);
      assert.equal(version(), 'v2');
      assert.ok(!fs.readFileSync('/proc/self/mountinfo','utf8').includes('//deleted'));
      console.log('v1 -> v2');
    }, 20);
  `);
  const launched = run(sandbox, [], { env: { HOME: home }, timeout: 12_000 });
  await Promise.race([t.waitFor(() => access(join(data, "ready")), { timeout: 6000 }), launched]);
  await run("mv", ["-T", agy + ".new", agy]);
  await put(join(data, "updated"), "ok");
  assert.equal((await launched).stdout.trim(), "v1 -> v2");
});

void test("health proof requires the exact GET route, HTTP 200 and boolean ok", async (t) => {
  for (const [status, body] of [
    [200, '{"ok":true}'],
    [200, '{"ok":"true"}'],
    [503, '{"ok":true}'],
    [200, "oops"],
  ] as const) {
    const server = createServer((req, res) => {
      assert.equal(req.method, "GET");
      assert.equal(req.url, "/eve/v1/health");
      res.writeHead(status).end(body);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.close();
    });
    const { port } = server.address() as { port: number };
    const result = run("bash", [
      "-c",
      'source "$1"; sleep(){ SECONDS=1000; }; wait_health "$2"',
      "test",
      rollback,
      `http://127.0.0.1:${port}/eve/v1/health`,
    ]);
    if (status === 200 && body === '{"ok":true}') await result;
    else await assert.rejects(result, /timed out/u);
  }
});

void test("the exact serialized remote functions run in a clean shell and verify hub health before polling", async (t) => {
  const home = await temp(t);
  await put(join(home, "run-status.d/chat.json"), '{"status":"idle"}');
  const server = createServer((req, res) => {
    assert.equal(req.url, "/eve/v1/health");
    res.writeHead(200).end('{"ok":true}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
  });
  const { port } = server.address() as { port: number };
  const script = `
source "$1"
health_url=http://127.0.0.1:${port}/eve/v1/health
hub_run() { bash -seuo pipefail <<< "$(declare -f systemctl)\n$1"; }
ssh() { exit 90; }
systemctl() { echo "$*"; }
hub_run "$(declare -f wait_idle inactive swap_data)\nwait_idle '$2' 0"
restore_hub
`;
  const result = await run("bash", ["-c", script, "test", rollback, home]);
  assert.match(result.stdout, /start hilbert\nstart hilbert-poll\n/u);
});

void test("drain only accepts an idle readable tree, and respects a busy deadline", async (t) => {
  const home = await temp(t);
  const entry = join(home, "run-status.d/chat.json");
  const drain = () =>
    run("bash", [
      "-c",
      'source "$1"; wait_idle "$2" 0',
      "test",
      rollback,
      home,
    ]);
  await put(entry, '{"status":"idle"}');
  await drain();
  for (const content of ['{"status":"running"}', "{}", "not-json"]) {
    await put(entry, content);
    await assert.rejects(drain(), /busy or unreadable/u);
  }
  await rm(entry);
  await symlink("absent", entry);
  await assert.rejects(drain(), /busy or unreadable/u);
});

void test("both read-only modes terminate after local validation (including failure), never entering the remote path", async (t) => {
  const home = await temp(t);
  const cmd =
    'rc=$3; source "$1"; hub_run(){ exit 91; }; ssh(){ exit 92; }; perform_cutover(){ exit 93; }; check_local(){ echo LOCAL; return "$rc"; }; cutover_main "$2"';
  for (const mode of ["--check", "--dry-run"]) {
    const invoke = (rc: string) =>
      run("bash", ["-c", cmd, "test", cutover, mode, rc], {
        env: { HOME: home, PATH: node + ":/usr/bin:/bin" },
      });
    assert.equal((await invoke("0")).stdout, "LOCAL\n");
    await assert.rejects(invoke("7"), { code: 7 });
  }
});

// Run only the internal state machine. The fixture has no host network, D-Bus,
// ssh, or writable host paths other than its own temporary tree. Even an omitted
// mock cannot contact production. Both sides use real files, tar, sha256sum,
// atomic writes, parseOffsetFile and renameat2.
const systemctl = `#!/bin/bash
set -eu
[[ $1 != --user ]] || shift
op=$1; shift
quiet=no
if [[ \${1:-} == --quiet ]]; then quiet=yes; shift; fi
name=\${1:-none}
file=$HOME/$name.unit
echo "$op $name" >> "$HOME/log"
case $op in
  daemon-reload) exit 0 ;;
  show)
    if [[ $2 == FragmentPath ]]; then echo "$HOME/.config/systemd/user/$4.service"; fi
    if [[ $2 == DropInPaths && $fault == override ]]; then echo "unknown.conf"; fi ;;
  stop)
    if [[ $fault == "stop-$name" ]]; then exit 1; fi
    if [[ $fault != "stuck-$name" ]]; then echo inactive > "$file"; fi ;;
  start)
    if [[ $name == hilbert-prod-poll ]]; then
      grep -q '"status":"starting_poller"' "$state/cutover-state.json" || exit 11
      [[ ! -e $state/data/telegram-intake-seen.json ]] || exit 12
      echo 'start-proof' >> "$HOME/log"
      case $fault in
        poll-start) exit 1 ;;
        control) echo '{}' > "$state/data/telegram-intake-seen.json"; exit 1 ;;
        changed) echo '[]' > "$state/data/telegram-queue.json"; exit 1 ;;
        bad-state) echo 'bad' > "$state/cutover-state.json"; exit 1 ;;
        poll-late) echo inactive > "$file"; exit 0 ;;
        poll-reloading) echo reloading > "$file"; exit 0 ;;
        post-activation) echo 'bad' > "$state/cutover-state.json" ;;
      esac
    fi
    [[ $fault != "start-$name" ]] || exit 1
    echo active > "$file" ;;
  is-active)
    value=$(<"$file")
    if [[ $quiet != yes ]]; then echo "$value"; fi
    [[ $value == active || $value == reloading ]] || exit 3 ;;
  *) exit 98 ;;
esac
`;

const harness = `
source "$1"
export state fault
export PATH="$HOME/bin:$NODE_BIN:/usr/bin:/bin"
hub_data=/var/lib/hilbert/data
wait_health() { echo "health $1" >> "$HOME/log"; [[ $fault != health || $side == hub ]]; }
wait_idle() {
  echo "drain $side $2" >> "$HOME/log"
  [[ $fault != "drain-$side-$2" ]]
}
hub_run() { side=hub bash -seuo pipefail <<< "$1"; }
ssh() {
  local cmd=\${!#}
  case "$cmd" in
    'sudo -n cat -- '* )
      [[ $fault != transfer ]] || return 1
      if [[ $fault == checksum ]]; then echo wrong; else bash -c "\${cmd#sudo -n }"; fi ;;
    'sudo -n tee '* )
      if [[ $fault == forward-corrupt ]]; then echo bad | bash -c "\${cmd#sudo -n }"; else bash -c "\${cmd#sudo -n }"; fi ;;
    *) return 97 ;;
  esac
}
sleep() { echo "sleep $1" >> "$HOME/log"; }
side=worker
case $2 in
  migrate) perform_cutover ;;
  rewind) rollback_main --execute --i-have-owner-approval "\${@:3}" ;;
  verify) intake_state verify ;;
  reject) cutover_main --execute ;;
esac
`;

async function fixture(t: TestContext) {
  const home = await temp(t);
  const state = join(home, ".local/state/hilbert-prod");
  const data = join(state, "data");
  const hub = join(home, "hub");
  const dir = join(hub, "data");
  const manifest = join(state, "cutover-state.json");
  await put(join(home, "bin/systemctl"), systemctl, 0o700);
  await put(join(dir, "telegram-offset.json"), '{"offset":37}');
  await put(join(dir, "telegram-intake-seen.json"), "stale");
  await put(join(dir, "run-status.d/chat.json"), '{"status":"idle"}');
  await put(join(data, "old"), "previous release");
  for (const name of [
    "hilbert",
    "hilbert-poll",
    "hilbert-prod",
    "hilbert-prod-poll",
  ])
    await put(
      join(home, name + ".unit"),
      name.includes("prod") ? "inactive" : "active",
    );
  const invoke = (op: string, fault = "", ...args: string[]) =>
    run(
      "bwrap",
      [
        "--unshare-net",
        "--unshare-pid",
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/run",
        "--tmpfs",
        "/var/tmp",
        "--tmpfs",
        "/var/lib",
        "--bind",
        home,
        home,
        "--bind",
        hub,
        "/var/lib/hilbert",
        "--",
        "/bin/bash",
        "-c",
        harness,
        "test",
        cutover,
        op,
        ...args,
      ],
      {
        env: { HOME: home, PATH: "/usr/bin:/bin", NODE_BIN: node, fault },
        timeout: 15_000,
      },
    );
  const log = () => readFile(join(home, "log"), "utf8");
  return { home, data, dir, manifest, invoke, log };
}

void test("step 1 busy or missing approval never stops either side", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.invoke("reject"), /owner-approval/u);
  await assert.rejects(f.invoke("migrate", "override"));
  await assert.rejects(f.invoke("migrate", "drain-hub-60"));
  assert.doesNotMatch(await f.log(), /stop |start /u);
});

for (const fault of [
  "stop-hilbert-poll",
  "stuck-hilbert-poll",
  "drain-hub-30",
  "stop-hilbert",
  "stuck-hilbert",
  "transfer",
  "checksum",
  "offset",
  "start-hilbert-prod",
  "health",
  "state",
]) {
  void test(`Phase A restores hub, never starts worker polling: ${fault}`, async (t) => {
    const f = await fixture(t);
    if (fault === "offset")
      await put(join(f.dir, "telegram-offset.json"), '{"offset":"37"}');
    if (fault === "state") await mkdir(f.manifest);
    await assert.rejects(f.invoke("migrate", fault));
    const log = await f.log();
    assert.match(
      log,
      /start hilbert\nhealth http:\/\/127\.0\.0\.1:8723\/eve\/v1\/health\nstart hilbert-poll\n/u,
    );
    assert.doesNotMatch(log, /start hilbert-prod-poll/u);
    if (["offset", "checksum", "transfer"].includes(fault))
      assert.equal(
        await readFile(join(f.data, "old"), "utf8"),
        "previous release",
      );
  });
}

for (const fault of [
  "poll-start",
  "poll-late",
  "poll-reloading",
  "control",
  "changed",
  "bad-state",
  "post-activation",
]) {
  void test(`Phase B stops poller before drain and restores only on zero intake: ${fault}`, async (t) => {
    const f = await fixture(t);
    await assert.rejects(f.invoke("migrate", fault));
    const log = await f.log();
    assert.match(
      log,
      /health .*8723\/eve\/v1\/health\nstart hilbert-prod-poll\nstart-proof\n/u,
    );
    assert.match(
      log,
      /stop hilbert-prod-poll\nis-active hilbert-prod-poll\ndrain worker 30\nstop hilbert-prod\n/u,
    );
    assert.equal(
      log.includes("start hilbert-poll\n"),
      ["poll-start", "poll-late", "poll-reloading"].includes(fault),
    );
  });
}

void test("active migration records hashes before polling, waits 3s, and permits a verified zero-intake rollback", async (t) => {
  const f = await fixture(t);
  await f.invoke("migrate");
  const s = JSON.parse(await readFile(f.manifest, "utf8")) as {
    status: string;
    preIntakeOffset: number;
    preIntakeHashes: Record<string, string>;
  };
  assert.equal(s.status, "active");
  assert.equal(s.preIntakeOffset, 37);
  assert.deepEqual(Object.keys(s.preIntakeHashes), [
    "offset",
    "queue",
    "inbox",
    "runStatusDir",
  ]);
  assert.match(
    await f.log(),
    /start-proof\nsleep 3\nis-active hilbert-prod\nis-active hilbert-prod-poll/u,
  );
  await f.invoke("rewind");
  assert.match(
    await f.log(),
    /stop hilbert-prod-poll[\s\S]*drain worker 30[\s\S]*stop hilbert-prod\n[\s\S]*start hilbert\nhealth .*\nstart hilbert-poll/u,
  );
});

void test("an interrupted HQ callback leaves the real marker even when all four hashes still match", async (t) => {
  const f = await fixture(t);
  await f.invoke("migrate");
  const { processTelegramBatch, processTelegramUpdate } =
    await import("../../scripts/poller/main.ts");
  const intakeFile = join(f.data, "telegram-intake-seen.json");
  const update = {
    update_id: 37,
    callback_query: { id: "tap", data: "hq:send:fixture" },
  };
  let callbackRan = false;
  await assert.rejects(
    processTelegramBatch([{ update }], 37, {
      intakeFile,
      processImpl: (item, cursor) =>
        processTelegramUpdate(item, cursor, {
          handleControlImpl: async () => {
            await access(intakeFile);
            callbackRan = true;
            return true;
          },
          saveOffsetImpl: () =>
            Promise.reject(new Error("interrupted before save")),
        }),
    }),
    /interrupted before save/u,
  );
  assert.ok(callbackRan);
  assert.match(await readFile(intakeFile, "utf8"), /iva-telegram-intake\/v1/u);
  await assert.rejects(f.invoke("rewind"), /uncertain/u);
  assert.doesNotMatch(await f.log(), /start hilbert-poll/u);
  // Counterfactual on this disposable fixture: the marker alone blocked replay.
  await rm(intakeFile);
  await f.invoke("verify");
});

void test("rollback rejects every uncertain hash, corrupt state, symlinks and interrupted control without offset change", async (t) => {
  const f = await fixture(t);
  await f.invoke("migrate");
  const unchanged = await readFile(f.manifest, "utf8");
  for (const [name, bytes] of [
    ["telegram-offset.json", '{"offset": 37}'],
    ["telegram-offset.json", '{"offset":38}'],
    ["telegram-offset.json", "bad"],
    ["telegram-queue.json", "{}"],
    ["telegram-inbox.json", "{}"],
    ["run-status.d/extra.json", "{}"],
    ["../cutover-state.json", "{}"],
    ["telegram-intake-seen.json", "{}"],
  ]) {
    const file = join(f.data, name);
    const original = await readFile(file).catch(() => null);
    await put(file, bytes);
    await assert.rejects(f.invoke("rewind"), /--sync-forward-state/u);
    if (original) await writeFile(file, original);
    else await rm(file);
  }
  assert.equal(await readFile(f.manifest, "utf8"), unchanged);
  await f.invoke("verify");
  await symlink("absent", join(f.data, "telegram-intake-seen.json"));
  await assert.rejects(f.invoke("rewind"), /uncertain/u);
  assert.doesNotMatch(await f.log(), /start hilbert-poll/u);
  await f.invoke("rewind", "", "--force-stale-snapshot");
  assert.match(await f.log(), /start hilbert-poll/u);
});

void test("override cannot bypass a failed worker stop or drain; sync-forward transfers verified worker data", async (t) => {
  const f = await fixture(t);
  await f.invoke("migrate");
  for (const fault of [
    "stop-hilbert-prod-poll",
    "stuck-hilbert-prod-poll",
    "drain-worker-30",
    "stop-hilbert-prod",
    "stuck-hilbert-prod",
  ]) {
    await assert.rejects(
      f.invoke("rewind", fault, "--force-stale-snapshot"),
      /not confirmed/u,
    );
  }
  assert.doesNotMatch(await f.log(), /start hilbert-poll/u);
  await put(join(f.data, "telegram-offset.json"), '{"offset":43}');
  await assert.rejects(
    f.invoke("rewind", "forward-corrupt", "--sync-forward-state"),
  );
  assert.doesNotMatch(await f.log(), /start hilbert-poll/u);
  assert.equal(
    await readFile(join(f.dir, "telegram-offset.json"), "utf8"),
    '{"offset":37}',
  );
  await f.invoke("rewind", "", "--sync-forward-state");
  assert.equal(
    await readFile(join(f.dir, "telegram-offset.json"), "utf8"),
    '{"offset":43}',
  );
});
