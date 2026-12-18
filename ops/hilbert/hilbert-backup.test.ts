import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

const ops = import.meta.dirname;
const script = join(ops, "hilbert-backup.sh");
const mode = (path: string) => statSync(path).mode & 0o7777;
const archives = (dir: string) => readdirSync(dir).filter((name) => /^hilbert-prod-\d{8}T\d{6}Z\.tar\.gz$/u.test(name)).sort();

function temp(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "hilbert-backup-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function fixture(t: TestContext, overrides = false) {
  const home = temp(t);
  const state = join(home, overrides ? "other state" : ".local/state/hilbert-prod");
  const backup = overrides ? join(home, "other backups") : join(state, "backups");
  for (const dir of ["data", "vault"]) mkdirSync(join(state, dir), { recursive: true });
  const env = { HOME: home, PATH: "/usr/bin:/bin", ...(overrides ? {
    HILBERT_STATE_DIR: state, HILBERT_BACKUP_DIR: backup,
  } : {}) };
  const run = (extra: NodeJS.ProcessEnv = {}) => execFileSync(script, [], {
    cwd: home, env: { ...env, ...extra }, stdio: "pipe", timeout: 5000,
  });
  return { home, state, backup, env, run };
}

void test("default backup is private, restorable and checksummed; no runtime credentials, sessions or siblings", (t) => {
  const { state, backup, run } = fixture(t);
  writeFileSync(join(state, "data/record.json"), "{}\n");
  writeFileSync(join(state, "vault/note.md"), "note\n");
  for (const name of [
    ".env", "hilbert.env", "unrelated", "data/.env", "data/hilbert.env", "vault/.env.local",
    "data/codex-auth.json", "data/codex-auth.json~", "data/codex-auth.json.123.tmp", "data/telegram-userbot.token",
    "data/telegram-userbot.session", "data/telegram-userbot.session-wal", "data/secret.key", "data/cert.pem",
  ]) writeFileSync(join(state, name), "excluded\n");
  run({ TAR_OPTIONS: "--exclude=vault" });
  const files = archives(backup);
  assert.equal(files.length, 1);
  const [archive] = files;
  const sum = `${archive}.sha256`;
  assert.deepEqual(readdirSync(backup).sort(), [".backup.lock", archive, sum]);
  assert.equal(mode(backup), 0o700);
  for (const file of [archive, sum, ".backup.lock"]) assert.equal(mode(join(backup, file)), 0o600);
  const opts = { cwd: backup, encoding: "utf8" } as const;
  const checksum = readFileSync(join(backup, sum), "utf8");
  assert.equal(checksum.replace(/^[a-f0-9]{64}  /u, ""), `${archive}\n`);
  execFileSync("sha256sum", ["-c", sum], opts);
  execFileSync("gzip", ["-t", archive], opts);
  assert.deepEqual(execFileSync("tar", ["-tzf", archive], opts).trim().split("\n").sort(),
    ["data/", "data/record.json", "vault/", "vault/note.md"]);
  assert.equal(execFileSync("tar", ["-xOzf", archive, "vault/note.md"], opts), "note\n");
});

for (const keep of [undefined, "1", "3", "18446744073709551616"]) {
  void test(`retention ${keep ?? "default"}: prune only old archive/checksum pairs in the override directory`, (t) => {
    const { state, backup, run } = fixture(t, true);
    mkdirSync(backup);
    chmodSync(backup, 0o755);
    const old = Array.from({ length: 15 }, (_, i) => `hilbert-prod-200001${String(i + 1).padStart(2, "0")}T000000Z.tar.gz`);
    // Write newest first: retention is by UTC archive name, not mtime.
    for (const file of [...old].reverse()) {
      writeFileSync(join(backup, file), "old");
      writeFileSync(join(backup, `${file}.sha256`), "old");
    }
    const unrelated = join(backup, "other.tar.gz");
    writeFileSync(unrelated, "keep");
    run({ HILBERT_BACKUP_KEEP: keep });
    assert.equal(mode(backup), 0o700);
    assert.equal(existsSync(join(state, "backups")), false);
    const retained = archives(backup);
    const count = Math.min(Number(keep ?? 14), old.length + 1);
    assert.equal(retained.length, count);
    assert.deepEqual(retained.slice(0, -1), old.slice(old.length + 1 - count));
    for (const file of old) assert.equal(existsSync(join(backup, `${file}.sha256`)), retained.includes(file));
    assert.equal(readFileSync(unrelated, "utf8"), "keep");
  });
}

void test("orphan archives and unsafe checksum files do not evict the last complete pair", (t) => {
  const { backup, run } = fixture(t);
  mkdirSync(backup);
  const [complete, orphan, linked, directory] = [1, 2, 3, 4].map((day) => `hilbert-prod-2000010${day}T000000Z.tar.gz`);
  for (const file of [complete, orphan, linked, directory]) writeFileSync(join(backup, file), "old");
  const checksum = execFileSync("sha256sum", [complete], { cwd: backup });
  writeFileSync(join(backup, `${complete}.sha256`), checksum);
  symlinkSync(`${complete}.sha256`, join(backup, `${linked}.sha256`));
  mkdirSync(join(backup, `${directory}.sha256`));
  run({ HILBERT_BACKUP_KEEP: "2" });
  assert.deepEqual(archives(backup).slice(0, -1), [complete, orphan, linked, directory]);
  execFileSync("sha256sum", ["-c", `${complete}.sha256`], { cwd: backup });
});

void test("reject invalid keep counts before creating a backup directory", (t) => {
  const { backup, run } = fixture(t);
  for (const keep of ["", "0", "-1", "2+1", "1.5", " 2", "x"])
    assert.throws(() => run({ HILBERT_BACKUP_KEEP: keep }), /positive integer/u);
  assert.equal(existsSync(backup), false);
});

void test("reject a symlinked backup directory or parent before mkdir, chmod or pruning", (t) => {
  const { home, backup, run } = fixture(t, true);
  const target = join(home, "target");
  mkdirSync(target);
  chmodSync(target, 0o755);
  symlinkSync(target, backup);
  for (const path of [backup, `${backup}/`, `${backup}///`, `${backup}//nested`, `${backup}/../other`])
    assert.throws(() => run({ HILBERT_BACKUP_DIR: path }), /symlink/u);
  assert.equal(mode(target), 0o755);
  assert.deepEqual(readdirSync(target), []);
  assert.equal(existsSync(join(home, "other")), false);
});

void test("reject the state directory itself or an ancestor as the backup directory", (t) => {
  const { state, home, run } = fixture(t, true);
  for (const path of [state, `${state}/`, home, `${state}/..`])
    assert.throws(() => run({ HILBERT_BACKUP_DIR: path }), /overlaps/u);
  assert.deepEqual(readdirSync(state).sort(), ["data", "vault"]);
  assert.deepEqual(readdirSync(home), ["other state"]);
});

for (const dir of ["data", "vault"]) {
  void test(`reject missing, non-directory or symlinked ${dir} and recursive destinations`, (t) => {
    const { home, state, backup, run } = fixture(t);
    const path = join(state, dir);
    assert.throws(() => run({ HILBERT_BACKUP_DIR: join(path, "backups") }), /overlaps/u);
    rmSync(path, { recursive: true });
    assert.throws(() => run(), /missing or unsafe/u);
    writeFileSync(path, "not a directory");
    assert.throws(() => run(), /missing or unsafe/u);
    rmSync(path);
    symlinkSync(home, path);
    assert.throws(() => run(), /missing or unsafe/u);
    assert.equal(existsSync(backup), false);
  });
}

void test("a held flock prevents publication", (t) => {
  const { backup, env } = fixture(t);
  mkdirSync(backup, { mode: 0o700 });
  assert.throws(() => execFileSync("flock", [join(backup, ".backup.lock"), script], {
    env, stdio: "pipe", timeout: 5000,
  }), /already running/u);
  assert.deepEqual(readdirSync(backup), [".backup.lock"]);
});

void test("empty tar listing or checksum failure cleans up temporary files and never prunes", (t) => {
  const { home, backup, env } = fixture(t);
  mkdirSync(backup, { mode: 0o700 });
  const old = "hilbert-prod-20000101T000000Z.tar.gz";
  writeFileSync(join(backup, old), "keep");
  for (const [binary, replacement] of [["tar", "true"], ["sha256sum", "false"]]) {
    assert.throws(() => execFileSync("bwrap", ["--unshare-net", "--ro-bind", "/", "/", "--bind", home, home,
      "--ro-bind", `/usr/bin/${replacement}`, `/usr/bin/${binary}`, "--", script], {
      env: { ...env, HILBERT_BACKUP_KEEP: "1" }, stdio: "pipe", timeout: 5000,
    }), { status: 1 });
    assert.deepEqual(readdirSync(backup).sort(), [".backup.lock", old]);
  }
});

void test("systemd-analyze --user verify both rendered backup units against this checkout", (t) => {
  const dir = temp(t);
  const service = join(dir, "hilbert-backup.service");
  const timer = join(dir, "hilbert-backup.timer");
  for (const ext of ["service", "timer"]) {
    const name = `hilbert-backup.${ext}`;
    copyFileSync(join(ops, `${name}.in`), join(dir, name));
  }
  const settings = readFileSync(service, "utf8").split("\n");
  for (const line of ["Type=oneshot", "UMask=0077", "Nice=19", "IOSchedulingClass=idle",
    "ExecStart=%h/projects/hilbert-runtime/ops/hilbert/hilbert-backup.sh"]) assert.ok(settings.includes(line), line);
  const schedule = readFileSync(timer, "utf8").split("\n");
  for (const line of ["OnCalendar=*-*-* 03:30:00 UTC", "RandomizedDelaySec=10min", "Persistent=true", "WantedBy=timers.target"])
    assert.ok(schedule.includes(line), line);
  const home = process.env.HOME!;
  execFileSync("bwrap", ["--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
    "--tmpfs", "/tmp", "--bind", dir, dir, "--tmpfs", join(home, ".config"),
    "--ro-bind", join(ops, "../.."), join(home, "projects/hilbert-runtime"),
    "--", "systemd-analyze", "--user", "verify", "--generators=no", "--man=no", service, timer], {
    env: { HOME: home, PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: dir },
  });
});
