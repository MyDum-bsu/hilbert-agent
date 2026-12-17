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
const launcher = join(ops, "launch-prod-core.sh");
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

const telegramIdentity =
  "TELEGRAM_BOT_TOKEN=123:test\nTELEGRAM_WEBHOOK_SECRET_TOKEN=local\nOWNER_USER_ID=1\nTELEGRAM_ALLOWED_USER_IDS=1\n";
const shared = telegramIdentity + "ASSISTANT_BEARER=dummy\n";
const core = shared + "GEMINI_API_KEY=dummy\n";

for (const [poll, reason] of [
  [telegramIdentity, "missing ASSISTANT_BEARER in poll.env"],
  [
    telegramIdentity + "ASSISTANT_BEARER=other\n",
    "core/poller identity mismatch",
  ],
]) {
  void test(`--check-env rejects ${reason} without disclosing values`, async (t) => {
    const home = await temp(t);
    const config = join(home, ".config/hilbert-prod");
    await put(join(config, "core.env"), core);
    await put(join(config, "poll.env"), poll);
    await assert.rejects(
      run(launcher, ["--check-env"], { env: { HOME: home } }),
      {
        code: 1,
        stdout: "",
        stderr: `hilbert-prod: ${reason}\n`,
      },
    );
  });
}

void test("real bwrap probe hides both RW filenames and the host directory; env files are data only", async (t) => {
  const home = await temp(t);
  const env = { HOME: home };
  const relay = join(home, ".config/hilbert-v4");
  const config = join(home, ".config/hilbert-prod");
  const secret = randomUUID();
  await put(
    join(home, "projects/hilbert-runtime/.output/server/index.mjs"),
    `
    import fs from 'node:fs';
    import assert from 'node:assert/strict';
    const env=process.env;
    assert.equal(env.HOST,'127.0.0.1');
    assert.equal(env.PORT,'8723');
    assert.equal(env.HILBERT_ACP_BWRAP_SCOPE,'1');
    assert.equal(env.HILBERT_ENABLED,'1');
    assert.equal(env.HQ_RELAY_TOKEN, undefined);
    assert.equal(env.HQ_RELAY_TOKEN_FILE,'/run/hilbert-prod-creds/hq-relay-ro.token');
    fs.accessSync(env.ANTIGRAVITY_COMMAND,fs.constants.X_OK);
    assert.ok(fs.readFileSync(env.HQ_RELAY_TOKEN_FILE,'utf8').endsWith('hq-relay-ro.token'));
    assert.throws(()=>fs.readFileSync('${relay}/hq-relay.token'),{code:'ENOENT'});
    assert.throws(()=>fs.readFileSync('${relay}/hq-relay-rw.token'),{code:'ENOENT'});
    assert.throws(()=>fs.readFileSync('${config}/poll.env'),{code:'ENOENT'});
    assert.ok(env.GEMINI_API_KEY && env.SECOND_BRAIN_MCP_TOKEN);
    fs.writeFileSync(env.ASSISTANT_DATA_DIR+'/test','shared');
    fs.writeFileSync(env.ASSISTANT_VAULT_DIR+'/test','shared');
  `,
  );
  await put(
    join(home, ".gemini/antigravity-cli/antigravity-oauth-token"),
    "fixture",
  );
  await put(join(relay, "sb-mcp.token"), "fixture");
  await mkdir(join(home, ".local/opt"), { recursive: true });
  await symlink(dirname(node), join(home, ".local/opt/node24"));
  await put(join(home, ".local/bin/agy"), "#!/bin/sh\nexit 1\n", 0o700);
  for (const name of [
    "hq-relay-ro.token",
    "hq-relay-rw.token",
    "hq-relay.token",
  ])
    await put(join(relay, name), secret + name);
  const probe = await run(launcher, ["--probe"], { env });
  assert.equal(probe.stdout.trim(), "Core namespace: RO readable, RW ENOENT");
  assert.equal(probe.stderr, "");
  await put(join(config, "core.env"), core);
  await put(join(config, "poll.env"), shared);
  const checked = await run(launcher, ["--check-env"], { env });
  assert.equal(checked.stdout + checked.stderr, "");
  const coreRun = await run(launcher, [], {
    env: { ...env, HQ_RELAY_TOKEN: secret },
  });
  assert.equal(coreRun.stdout + coreRun.stderr, "");
  for (const tree of ["data", "vault"])
    assert.equal(
      await readFile(
        join(home, ".local/state/hilbert-prod", tree, "test"),
        "utf8",
      ),
      "shared",
    );
  for (const [kind, line] of [
    ["core", `HQ_RELAY_TOKEN=${secret}`],
    ["poll", `HQ_RELAY_TOKEN=${secret}`],
    ["core", `HQ_RELAY_TOKEN_FILE=${relay}/hq-relay.token`],
    ["core", `HQ_RELAY_TOKEN_FILE=${relay}/hq-relay-rw.token`],
    ["poll", "TELEGRAM_MIGRATION_NO_DROP=0"],
    ["core", `X=$(touch ${home}/executed)`],
    ["core", "HILBERT_ALLOW_UNCONFINED_TEST=1"],
  ]) {
    const path = join(config, kind + ".env");
    const original = kind === "core" ? core : shared;
    await put(path, original + line + "\n");
    await assert.rejects(
      run(launcher, ["--check-env"], { env }),
      (error: Error) => !error.message.includes(secret),
    );
    await put(path, original);
  }
  await assert.rejects(access(join(home, "executed")));
  await chmod(join(relay, "hq-relay-ro.token"), 0o644);
  await assert.rejects(
    run(launcher, ["--probe"], { env }),
    /unsafe private file/u,
  );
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
