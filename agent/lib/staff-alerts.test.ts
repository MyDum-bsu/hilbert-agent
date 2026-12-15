/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { factoryCall } from "./factory-tools.ts";
import { scopeEpoch, telegramScope } from "./telegram-scope.ts";
import {
  AUTH_EXPIRED_REPEAT_MS,
  MEM_GUARD_COOLDOWN_MS,
  STAFF_ALERT_KEY_PATTERN,
  STAFF_ALERTS_STATE_FILE,
  classifyAuthExpiryTier,
  createStaffAlertDispatcher,
  emptyStaffAlertState,
  evaluateStaffAlerts,
  inspectLocalAuthExpiries,
  inspectStaffAlertSummary,
  parseDf3StaffSignals,
  readLocalOAuthExpiryMs,
  readStaffAlertState,
  sanitizeDf3StatusForTool,
  tickStaffAlerts,
} from "./staff-alerts.ts";
import { tickHilbertStaffAlerts } from "../../scripts/poller/hilbert.ts";
import { sendStaffAlert } from "../../scripts/staff-alert-send.ts";

const HOUR_MS = 60 * 60_000;
const MIN_MS = 60_000;

function makeTempDir(t: TestContext, prefix = "hilbert-staff-alerts-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeJwt(expSec: number): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT" }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ sub: "synthetic-account", exp: expSec }),
  ).toString("base64url");
  const sig = Buffer.from("synthetic-signature-bytes-0123456789").toString(
    "base64url",
  );
  return `${header}.${payload}.${sig}`;
}

test("upcoming Codex expiry triggers lt24h (23h), lt4h (3h), lt1h (30m), and expired in Hilbert masculine Russian copy with cooldown deduplication", async (t) => {
  const dir = makeTempDir(t);
  const baseNow = Date.UTC(2026, 11, 15, 12, 0, 0);
  const expiresAtMs = baseNow + 23 * HOUR_MS;
  let now = baseNow;
  const sent: string[] = [];

  const runTick = () =>
    tickStaffAlerts({
      dir,
      now: () => now,
      localAuthSources: [],
      status: {
        ok: true,
        projects: [{ id: "darkfactory", slots: 1 }],
        auth_warnings: [
          {
            provider: "codex",
            expires_at: new Date(expiresAtMs).toISOString(),
          },
        ],
      },
      send: (text) => {
        sent.push(text);
        return Promise.resolve(true);
      },
    });

  // 1. 23h remaining -> lt24h fires once
  const r23h = await runTick();
  assert.equal(r23h.checked, true);
  assert.equal(r23h.sent, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Гильберт · Штаб: доступ Codex истечёт через 23 ч\./u);
  assert.match(sent[0], /Я заранее предупреждаю/u);
  assert.match(sent[0], /Что сделать: .*codex login/u);
  assert.doesNotMatch(sent[0], /Ива|Ивы|Иве|Иву/u);

  // Deduplication inside lt24h tier (22h and 5h remaining -> ZERO spam)
  now = expiresAtMs - 22 * HOUR_MS;
  assert.equal((await runTick()).sent, 0);
  now = expiresAtMs - 5 * HOUR_MS;
  assert.equal((await runTick()).sent, 0);
  assert.equal(sent.length, 1);

  // 2. 3h remaining -> escalates to lt4h once
  now = expiresAtMs - 3 * HOUR_MS;
  const r3h = await runTick();
  assert.equal(r3h.sent, 1);
  assert.equal(sent.length, 2);
  assert.match(
    sent[1],
    /Гильберт · Штаб \[срочно\]: доступ Codex истечёт через 3 ч\./u,
  );
  assert.match(sent[1], /Я заранее проверил срок/u);

  // Deduplication inside lt4h tier (2h remaining -> ZERO spam)
  now = expiresAtMs - 2 * HOUR_MS;
  assert.equal((await runTick()).sent, 0);
  assert.equal(sent.length, 2);

  // 3. 30m remaining -> escalates to lt1h once
  now = expiresAtMs - 30 * MIN_MS;
  const r30m = await runTick();
  assert.equal(r30m.sent, 1);
  assert.equal(sent.length, 3);
  assert.match(
    sent[2],
    /Гильберт · Штаб \[критично\]: доступ Codex истечёт через 30 мин\./u,
  );
  assert.match(sent[2], /Что сделать:/u);

  // Deduplication inside lt1h tier (10m remaining -> ZERO spam)
  now = expiresAtMs - 10 * MIN_MS;
  assert.equal((await runTick()).sent, 0);
  assert.equal(sent.length, 3);

  // 4. Expired (0m) -> escalates to expired once, then throttled until repeat window
  now = expiresAtMs;
  const rExp = await runTick();
  assert.equal(rExp.sent, 1);
  assert.equal(sent.length, 4);
  assert.match(sent[3], /Гильберт · Штаб \[истёк\]: доступ Codex уже истёк\./u);
  assert.match(sent[3], /Я зафиксировал/u);

  now = expiresAtMs + HOUR_MS;
  assert.equal((await runTick()).sent, 0);
  now = expiresAtMs + AUTH_EXPIRED_REPEAT_MS;
  assert.equal((await runTick()).sent, 1);
  assert.equal(sent.length, 5);

  // State file exists with 0600 permissions
  const statePath = join(dir, STAFF_ALERTS_STATE_FILE);
  assert.equal(statSync(statePath).mode & 0o7777, 0o600);
});

test("auth cooldown resets cleanly after refresh (df3 and local OAuth) and supports AGY/Devin providers", async (t) => {
  const dir = makeTempDir(t);
  const nowBase = Date.UTC(2026, 11, 15, 14, 0, 0);
  let now = nowBase;
  const sent: string[] = [];

  // Warn at 3h for Codex, AGY, and Devin
  const first = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status: {
      ok: true,
      auth_warnings: [
        { provider: "codex", remaining_sec: 3 * 3600 },
        { provider: "antigravity", remaining_sec: 2 * 3600 },
        { provider: "devin", remaining_sec: 45 * 60 },
      ],
    },
    send: (text) => {
      sent.push(text);
      return Promise.resolve(true);
    },
  });
  assert.equal(first.sent, 3);
  assert.ok(
    sent.some((msg) => msg.includes("Codex") && msg.includes("codex login")),
  );
  assert.ok(
    sent.some(
      (msg) =>
        msg.includes("AGY (Antigravity)") && msg.includes("agy acp --login"),
    ),
  );
  assert.ok(
    sent.some((msg) => msg.includes("Devin") && msg.includes("30") === false),
  );
  assert.ok(
    sent.some((msg) => msg.includes("Devin") && msg.includes("45 мин")),
  );
  assert.equal(Object.keys(readStaffAlertState(dir).entries).length, 3);

  // Offline df3 must NOT clear existing cooldown state
  now += 5 * MIN_MS;
  const offline = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    fetchStatus: () => Promise.reject(new Error("ECONNREFUSED")),
    send: () => Promise.resolve(true),
  });
  assert.equal(offline.df3Available, false);
  assert.equal(offline.reset, 0);
  assert.equal(Object.keys(readStaffAlertState(dir).entries).length, 3);

  // Refreshed df3 (empty auth_warnings) cleanly resets all df3 auth cooldown entries
  now += 5 * MIN_MS;
  const refreshed = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status: { ok: true, auth_warnings: [] },
    send: () => Promise.resolve(true),
  });
  assert.equal(refreshed.sent, 0);
  assert.equal(refreshed.reset, 3);
  assert.deepEqual(readStaffAlertState(dir).entries, {});

  // Next expiry cycle at 23h fires cleanly again!
  now += 5 * MIN_MS;
  const nextCycle = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status: {
      ok: true,
      auth_warnings: [{ provider: "codex", remaining_sec: 23 * 3600 }],
    },
    send: (text) => {
      sent.push(text);
      return Promise.resolve(true);
    },
  });
  assert.equal(nextCycle.sent, 1);
  assert.match(sent.at(-1) ?? "", /23 ч/u);
});

test("failed alert delivery never advances cooldown state and retries cleanly on the next tick", async (t) => {
  const dir = makeTempDir(t);
  const now = Date.UTC(2026, 11, 15, 16, 0, 0);
  let attempts = 0;

  const first = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status: {
      ok: true,
      auth_warnings: [{ provider: "codex", remaining_sec: 30 * 60 }],
    },
    send: () => {
      attempts += 1;
      return Promise.resolve(false);
    },
  });
  assert.equal(first.sent, 0);
  assert.equal(first.failed, 1);
  assert.deepEqual(readStaffAlertState(dir).entries, {});

  const retry = await tickStaffAlerts({
    dir,
    now: () => now + MIN_MS,
    localAuthSources: [],
    status: {
      ok: true,
      auth_warnings: [{ provider: "codex", remaining_sec: 29 * 60 }],
    },
    send: () => {
      attempts += 1;
      return Promise.resolve(true);
    },
  });
  assert.equal(attempts, 2);
  assert.equal(retry.sent, 1);
  assert.equal(readStaffAlertState(dir).entries["auth:codex"]?.kind, "auth");
});

test("mem-guard crit fires alert with cooldown deduplication, ignores warn/ok, and resets immediately after recovery", async (t) => {
  const dir = makeTempDir(t);
  let now = Date.UTC(2026, 11, 15, 18, 0, 0);
  const sent: string[] = [];

  // Warn and ok do not spam proactive alerts
  const nonCrit = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status: {
      ok: true,
      mem_guards: [
        { host: "cloud-worker", level: "warn", used_pct: 84, avail_mb: 3200 },
        { host: "cloud-hub", level: "ok", used_pct: 52, avail_mb: 1900 },
      ],
    },
    send: (text) => {
      sent.push(text);
      return Promise.resolve(true);
    },
  });
  assert.equal(nonCrit.sent, 0);

  // Crit fires immediately with concise Russian Hilbert copy and 1-line fix hint
  const crit1 = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status: {
      ok: true,
      mem_guards: [
        {
          host: "cloud-worker",
          level: "crit",
          used_pct: 96,
          avail_mb: 420,
          paused_slots: 2,
          detail: "paused 2 heavy slots to prevent OOM",
        },
      ],
    },
    send: (text) => {
      sent.push(text);
      return Promise.resolve(true);
    },
  });
  assert.equal(crit1.sent, 1);
  assert.match(
    sent[0],
    /Гильберт · Штаб \[mem-guard CRIT\]: на cloud-worker критическая нехватка памяти \(RAM 96%, свободно 420 МБ, слотов на паузе: 2\)\./u,
  );
  assert.match(sent[0], /Я зафиксировал срабатывание mem-guard — /u);
  assert.equal(sent[0].includes("paused 2 heavy slots to prevent OOM"), false);
  assert.match(sent[0], /Что сделать: проверь память на cloud-worker/u);
  assert.doesNotMatch(sent[0], /Ива|Ивы|Иве/u);

  // Still crit within cooldown window -> deduplicated (0 alerts)
  now += 10 * MIN_MS;
  const critDup = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status: {
      ok: true,
      mem_guards: [{ host: "cloud-worker", level: "crit", used_pct: 97 }],
    },
    send: (text) => {
      sent.push(text);
      return Promise.resolve(true);
    },
  });
  assert.equal(critDup.sent, 0);

  // Still crit after cooldown window -> re-alerts once
  now += MEM_GUARD_COOLDOWN_MS;
  const critRepeat = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status: {
      ok: true,
      mem_guards: [{ host: "cloud-worker", level: "crit", used_pct: 97 }],
    },
    send: (text) => {
      sent.push(text);
      return Promise.resolve(true);
    },
  });
  assert.equal(critRepeat.sent, 1);

  // Recovery to ok resets state cleanly so a subsequent spike 2 minutes later fires immediately
  now += 2 * MIN_MS;
  const recovered = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status: {
      ok: true,
      mem_guards: [{ host: "cloud-worker", level: "ok", used_pct: 48 }],
    },
    send: (text) => {
      sent.push(text);
      return Promise.resolve(true);
    },
  });
  assert.equal(recovered.sent, 0);
  assert.equal(recovered.reset, 1);
  assert.deepEqual(readStaffAlertState(dir).entries, {});

  now += 2 * MIN_MS;
  const spikeAgain = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status: {
      ok: true,
      mem_guards: [{ host: "cloud-worker", level: "crit", used_pct: 95 }],
    },
    send: (text) => {
      sent.push(text);
      return Promise.resolve(true);
    },
  });
  assert.equal(spikeAgain.sent, 1);
  assert.equal(sent.length, 3);
});

test("backward-compatible legacy or empty df3 payloads produce zero alerts and zero errors", async (t) => {
  const dir = makeTempDir(t);
  const now = Date.UTC(2026, 11, 15, 19, 0, 0);

  for (const payload of [
    null,
    {},
    { ok: true, writable: true, projects: [{ id: "darkfactory", slots: 1 }] },
    { ok: true, auth_warnings: [], mem_guards: [] },
    {
      ok: true,
      auth_warnings: [null, "bad", {}, { provider: "codex" }],
      mem_guards: [null, 123, { host: "x", level: "unknown" }],
    },
  ]) {
    const parsed = parseDf3StaffSignals(payload, now);
    assert.equal(parsed.authSignals.filter((s) => s.tier !== null).length, 0);
    assert.equal(parsed.memGuards.filter((m) => m.level === "crit").length, 0);

    const tick = await tickStaffAlerts({
      dir,
      now: () => now,
      localAuthSources: [],
      status: payload,
      send: () => Promise.resolve(true),
    });
    assert.equal(tick.checked, true);
    assert.equal(tick.sent, 0);
    assert.equal(tick.failed, 0);
  }
});

test("read-only local OAuth inspection reads expires_at and JWT exp, refuses symlinks, resets on refresh, and NEVER leaks secrets", async (t) => {
  const dir = makeTempDir(t);
  const now = Date.UTC(2026, 11, 15, 20, 0, 0);

  const fakeOpenAiKey = [
    "sk",
    "-",
    "liveSecretTokenValue1234567890abcdef",
  ].join("");
  const fakeGhPat = ["ghp", "_", "1234567890abcdef1234567890abcdef1234"].join(
    "",
  );
  const fakeRefreshToken = [
    "rt_",
    "super_secret_refresh_token_value_9988776655",
  ].join("");
  const exp30mSec = Math.floor((now + 30 * MIN_MS) / 1000);
  const jwt30m = makeFakeJwt(exp30mSec);

  const codexFile = join(dir, "codex-auth.json");
  const codexRaw = JSON.stringify({
    access_token: jwt30m,
    refresh_token: fakeRefreshToken,
    accountId: "acct-demo",
  });
  writeFileSync(codexFile, codexRaw, { mode: 0o600 });

  const agyFile = join(dir, "agy-oauth.json");
  writeFileSync(
    agyFile,
    JSON.stringify({
      expires_at: new Date(now + 3 * HOUR_MS).toISOString(),
      access_token: fakeOpenAiKey,
      refresh_token: fakeGhPat,
    }),
    { mode: 0o600 },
  );

  // Symlink must be refused fail-closed via O_NOFOLLOW
  const symPath = join(dir, "codex-symlink.json");
  symlinkSync(codexFile, symPath);
  assert.equal(readLocalOAuthExpiryMs(symPath), null);

  // Regular files yield ONLY numeric expiry timestamps
  assert.equal(readLocalOAuthExpiryMs(codexFile), exp30mSec * 1000);
  assert.equal(readLocalOAuthExpiryMs(agyFile), now + 3 * HOUR_MS);

  const localSignals = inspectLocalAuthExpiries({
    dir,
    now,
    sources: [
      { provider: "codex", path: codexFile },
      { provider: "agy", path: agyFile },
    ],
  });
  assert.equal(localSignals.length, 2);
  assert.equal(localSignals.find((s) => s.provider === "codex")?.tier, "lt1h");
  assert.equal(localSignals.find((s) => s.provider === "agy")?.tier, "lt4h");

  // Run full tick with BOTH local OAuth files AND poisoned df3 strings containing secrets
  const sent: string[] = [];
  const tick = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [
      { provider: "codex", path: codexFile },
      { provider: "agy", path: agyFile },
    ],
    status: {
      ok: true,
      auth_warnings: [
        {
          provider: "codex",
          remaining_sec: 23 * 3600,
          token: jwt30m,
          fix_hint: `run login with ${fakeOpenAiKey} and Bearer ${jwt30m}`,
        },
      ],
      mem_guards: [
        {
          host: "cloud-worker",
          level: "crit",
          used_pct: 95,
          detail: `leak ${fakeGhPat} token=${fakeOpenAiKey}`,
          fix_hint: `check host ${fakeGhPat}`,
        },
      ],
    },
    send: (text) => {
      sent.push(text);
      return Promise.resolve(true);
    },
  });

  // Codex merged from local (30m lt1h) + df3 (23h lt24h) -> single alert using more urgent 30m!
  // Plus AGY (3h lt4h) + mem-guard crit = 3 alerts total (no Codex duplicate!).
  assert.equal(tick.sent, 3);
  const allSent = sent.join("\n---\n");
  const persistedState = readFileSync(
    join(dir, STAFF_ALERTS_STATE_FILE),
    "utf8",
  );

  // Original local auth file was strictly read-only (untouched)
  assert.equal(readFileSync(codexFile, "utf8"), codexRaw);

  // Strict secret-redaction assertions across alerts, state, and summary
  const summary = inspectStaffAlertSummary({
    dir,
    now,
    localAuthSources: [
      { provider: "codex", path: codexFile },
      { provider: "agy", path: agyFile },
    ],
    status: {
      ok: true,
      auth_warnings: [
        {
          provider: "codex",
          remaining_sec: 1800,
          access_token: jwt30m,
          fix_hint: `use ${fakeOpenAiKey} and ${fakeGhPat}`,
        },
      ],
    },
  });
  const summaryJson = JSON.stringify(summary);

  for (const forbidden of [
    jwt30m,
    fakeOpenAiKey,
    fakeGhPat,
    fakeRefreshToken,
    codexFile,
    agyFile,
    "run login with",
    "check host",
  ]) {
    assert.equal(
      allSent.includes(forbidden),
      false,
      `leaked secret/path/prose in alert: ${forbidden.slice(0, 12)}`,
    );
    assert.equal(
      persistedState.includes(forbidden),
      false,
      `leaked secret/path/prose in persisted state: ${forbidden.slice(0, 12)}`,
    );
    assert.equal(
      summaryJson.includes(forbidden),
      false,
      `leaked secret/path/prose in summary: ${forbidden.slice(0, 12)}`,
    );
  }
  assert.match(allSent, /codex login/u);
  assert.match(allSent, /проверь память на cloud-worker/u);

  // Refresh local Codex JWT to +72h -> resets local alert cleanly
  const freshJwt = makeFakeJwt(Math.floor((now + 72 * HOUR_MS) / 1000));
  writeFileSync(
    codexFile,
    JSON.stringify({ access_token: freshJwt, refresh_token: fakeRefreshToken }),
    { mode: 0o600 },
  );
  const resetTick = await tickStaffAlerts({
    dir,
    now: () => now + 5 * MIN_MS,
    localAuthSources: [{ provider: "codex", path: codexFile }],
    status: { ok: true, projects: [] }, // legacy df3 without auth_warnings
    send: () => Promise.resolve(true),
  });
  assert.equal(resetTick.reset, 1);
  assert.equal(readStaffAlertState(dir).entries["auth:codex"], undefined);
});

test("read_factory_status surfaces redacted staff_alerts summary and keeps legacy payloads compatible", async (t) => {
  const root = makeTempDir(t, "hilbert-factory-staff-");
  const dataDir = join(root, "data");
  const vaultDir = join(root, "vault");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
  const tokenFile = join(root, "df3.token");
  writeFileSync(tokenFile, "synthetic_df3_loopback_bearer\n", { mode: 0o600 });
  chmodSync(tokenFile, 0o600);

  const fakeSecret = ["sk", "-", "toolLeakCheckSecret1234567890xyz"].join("");
  const srv = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        projects: [{ id: "darkfactory", slots: 1 }],
        auth_warnings: [
          {
            provider: "codex",
            remaining_sec: 3 * 3600,
            access_token: makeFakeJwt(Math.floor(Date.now() / 1000) + 10800),
            fix_hint: `run codex login ${fakeSecret}`,
          },
        ],
        mem_guards: [
          {
            host: "cloud-worker",
            level: "crit",
            used_pct: 96,
            avail_mb: 380,
          },
        ],
      }),
    );
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");

  const envKeys = [
    "ASSISTANT_DATA_DIR",
    "ASSISTANT_VAULT_DIR",
    "HILBERT_ENABLED",
    "OWNER_USER_ID",
    "TELEGRAM_ALLOWED_USER_IDS",
    "FACTORY_HANDOFF_URL",
    "FACTORY_HANDOFF_TOKEN_FILE",
    "HILBERT_STAFF_ALERT_LOCAL_AUTH",
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const key of envKeys) saved.set(key, process.env[key]);
  t.after(() => {
    for (const [key, val] of saved) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  process.env.ASSISTANT_DATA_DIR = dataDir;
  process.env.ASSISTANT_VAULT_DIR = vaultDir;
  process.env.HILBERT_ENABLED = "1";
  process.env.OWNER_USER_ID = "42";
  process.env.TELEGRAM_ALLOWED_USER_IDS = "42";
  process.env.FACTORY_HANDOFF_URL = `http://127.0.0.1:${addr.port}`;
  process.env.FACTORY_HANDOFF_TOKEN_FILE = tokenFile;
  process.env.HILBERT_STAFF_ALERT_LOCAL_AUTH = "0";

  const scope = telegramScope("owner", "42", "42");
  const ownerActor = {
    authenticator: "telegram-webhook",
    principalType: "user",
    principalId: "telegram:42:42",
    attributes: {
      user_id: "42",
      chat_id: "42",
      chat_type: "private",
      message_id: "10",
      iva_role: "owner",
      iva_scope_id: scope.id,
      iva_scope_vault: scope.vault,
      iva_scope_epoch: scopeEpoch(scope.id),
    },
  };

  const result = (await factoryCall(
    ownerActor,
    "read_factory_status",
    {},
  )) as unknown as {
    ok: boolean;
    trust_level: string;
    executable: boolean;
    available: boolean;
    status: Record<string, unknown>;
    staff_alerts: {
      active_count: number;
      auth_warnings: Array<{
        provider: string;
        tier: string;
        fix_hint: string;
      }>;
      mem_guards: Array<{ host: string; level: string; used_pct?: number }>;
      alerts: string[];
    };
  };

  assert.equal(result.ok, true);
  assert.equal(result.trust_level, "DATA_ONLY");
  assert.equal(result.executable, false);
  assert.equal(result.available, true);
  assert.equal(result.staff_alerts.active_count, 2);
  assert.equal(result.staff_alerts.auth_warnings[0]?.provider, "codex");
  assert.equal(result.staff_alerts.auth_warnings[0]?.tier, "lt4h");
  assert.equal(result.staff_alerts.mem_guards[0]?.host, "cloud-worker");
  assert.equal(result.staff_alerts.mem_guards[0]?.level, "crit");
  assert.equal(result.staff_alerts.alerts.length, 2);

  // Neither status nor staff_alerts leaks the raw secret or access_token
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(fakeSecret), false);
  assert.equal(serialized.includes("access_token"), false);
});

test("poller tickHilbertStaffAlerts and sendStaffAlert route HTML strictly to ownerChat", async (t) => {
  const dir = makeTempDir(t);
  const now = Date.UTC(2026, 11, 15, 21, 0, 0);
  const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

  const env: NodeJS.ProcessEnv = {
    HILBERT_ENABLED: "1",
    OWNER_USER_ID: "900000",
    TELEGRAM_ALLOWED_USER_IDS: "900000",
    TELEGRAM_BOT_TOKEN: "sandbox-token",
  };

  const pollerResult = await tickHilbertStaffAlerts(
    (method, body) => {
      tgCalls.push({ method, body });
      return Promise.resolve({ ok: true, result: { message_id: 101 } });
    },
    {
      dir,
      env,
      now: () => now,
      localAuthSources: [],
      status: {
        ok: true,
        auth_warnings: [{ provider: "codex", remaining_sec: 30 * 60 }],
      },
    },
  );
  assert.equal(pollerResult.sent, 1);
  assert.equal(tgCalls.length, 1);
  assert.equal(tgCalls[0]?.method, "sendMessage");
  assert.equal(tgCalls[0]?.body.chat_id, "900000");
  assert.equal(tgCalls[0]?.body.parse_mode, "HTML");
  assert.match(String(tgCalls[0]?.body.text), /Гильберт · Штаб \[критично\]/u);
  assert.match(String(tgCalls[0]?.body.text), /<code>codex login<\/code>/u);

  // Direct sendStaffAlert transport check
  const fetched: Array<{ url: string; body: Record<string, unknown> }> = [];
  const ok = await sendStaffAlert(pollerResult.alerts[0] ?? "", env, {
    fetchImpl: (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      const body = JSON.parse(rawBody) as Record<string, unknown>;
      fetched.push({ url, body });
      return Promise.resolve(
        Response.json({ ok: true, result: { message_id: 102 } }),
      );
    },
  });
  assert.equal(ok, true);
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0]?.body.chat_id, "900000");
  assert.equal(fetched[0]?.body.parse_mode, "HTML");

  // Missing owner chat or empty text returns false without network call
  assert.equal(await sendStaffAlert("", env), false);
  assert.equal(await sendStaffAlert("hello", {}), false);
});

test("pure evaluateStaffAlerts handles tier classification, partial refresh jump, and dispatcher serialization", async () => {
  assert.equal(classifyAuthExpiryTier(25 * HOUR_MS), null);
  assert.equal(classifyAuthExpiryTier(23 * HOUR_MS), "lt24h");
  assert.equal(classifyAuthExpiryTier(3 * HOUR_MS), "lt4h");
  assert.equal(classifyAuthExpiryTier(30 * MIN_MS), "lt1h");
  assert.equal(classifyAuthExpiryTier(0), "expired");
  assert.equal(classifyAuthExpiryTier(-5000), "expired");

  const now = Date.UTC(2026, 11, 15, 22, 0, 0);
  // Partial refresh: was lt1h (30m left), refreshed to a new 20h token -> emits lt24h cleanly
  const eval1 = evaluateStaffAlerts({
    state: emptyStaffAlertState(),
    now,
    df3: {
      available: true,
      hasAuthWarningsField: true,
      hasMemGuardsField: false,
      authSignals: parseDf3StaffSignals(
        { auth_warnings: [{ provider: "codex", remaining_sec: 30 * 60 }] },
        now,
      ).authSignals,
      memGuards: [],
    },
  });
  assert.equal(eval1.notifications.length, 1);
  assert.equal(eval1.notifications[0]?.kind, "auth");

  const evalRefreshedShort = evaluateStaffAlerts({
    state: eval1.nextState,
    now: now + 5 * MIN_MS,
    df3: {
      available: true,
      hasAuthWarningsField: true,
      hasMemGuardsField: false,
      authSignals: parseDf3StaffSignals(
        { auth_warnings: [{ provider: "codex", remaining_sec: 20 * 3600 }] },
        now + 5 * MIN_MS,
      ).authSignals,
      memGuards: [],
    },
  });
  assert.equal(evalRefreshedShort.notifications.length, 1);
  assert.equal(
    evalRefreshedShort.notifications[0]?.kind === "auth"
      ? evalRefreshedShort.notifications[0].tier
      : null,
    "lt24h",
  );

  // Dispatcher serializes concurrent calls and survives failures
  let active = 0;
  let calls = 0;
  const dispatch = createStaffAlertDispatcher(async () => {
    assert.equal(active++, 0);
    calls += 1;
    await new Promise<void>((resolve) => setImmediate(resolve));
    active -= 1;
    if (calls === 1) throw new Error("transient");
  });
  await Promise.all([dispatch(), dispatch()]);
  assert.equal(calls, 2);
});

test("P1-1: strict allowlist drops oauth_token and diagnostic prose, anonymizes account emails in alerts/state/summary, and rejects argv transport", async (t) => {
  const dir = makeTempDir(t);
  const now = Date.UTC(2026, 11, 15, 23, 0, 0);
  const opaqueToken = "opaqueFixtureValue123";
  const emailAlice = "alice@example.invalid";
  const emailBob = "bob@example.invalid";
  const externalAuthProse = "arbitrary auth prose do-not-emit";
  const externalMemProse = "arbitrary mem prose do-not-emit";

  const rawStatus: Record<string, unknown> = {
    ok: true,
    writable: true,
    oauth_token: opaqueToken,
    raw_debug: "internal debug trace",
    projects: [
      {
        id: "darkfactory",
        slots: 2,
        paused: false,
        oauth_token: opaqueToken,
        secret_note: "never-pass-through",
      },
    ],
    auth_warnings: [
      {
        provider: "codex",
        account: emailAlice,
        remaining_sec: 1800,
        oauth_token: opaqueToken,
        fix_hint: externalAuthProse,
      },
      {
        provider: "codex",
        account: emailBob,
        remaining_sec: 7200,
        oauth_token: opaqueToken,
      },
    ],
    mem_guards: [
      {
        host: emailAlice,
        level: "crit",
        used_pct: 97,
        avail_mb: 310,
        paused_slots: 2,
        oauth_token: opaqueToken,
        detail: externalMemProse,
        fix_hint: externalMemProse,
      },
    ],
  };

  const sanitized = sanitizeDf3StatusForTool(rawStatus, now);
  const sanitizedJson = JSON.stringify(sanitized);
  assert.equal(sanitized.ok, true);
  assert.equal(sanitized.writable, true);
  assert.deepEqual(sanitized.projects, [
    { id: "darkfactory", slots: 2, paused: false },
  ]);
  const sanitizedAuth = sanitized.auth_warnings as Array<
    Record<string, unknown>
  >;
  assert.equal(sanitizedAuth.length, 2);
  assert.match(String(sanitizedAuth[0]?.account), /^codex#[a-f0-9]{8}$/u);
  assert.match(String(sanitizedAuth[1]?.account), /^codex#[a-f0-9]{8}$/u);
  assert.notEqual(sanitizedAuth[0]?.account, sanitizedAuth[1]?.account);
  const sanitizedMem = sanitized.mem_guards as Array<Record<string, unknown>>;
  assert.match(String(sanitizedMem[0]?.host), /^node-[a-f0-9]{8}$/u);

  const sent: string[] = [];
  const tick = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status: rawStatus,
    send: (text) => {
      sent.push(text);
      return Promise.resolve(true);
    },
  });
  assert.equal(tick.sent, 3);

  const summary = inspectStaffAlertSummary({
    dir,
    now,
    localAuthSources: [],
    status: rawStatus,
  });
  const stateRaw = readFileSync(join(dir, STAFF_ALERTS_STATE_FILE), "utf8");
  const allSurfaces = [
    sanitizedJson,
    sent.join("\n"),
    stateRaw,
    JSON.stringify(summary),
  ].join("\n---\n");

  for (const forbidden of [
    opaqueToken,
    "oauth_token",
    "raw_debug",
    "secret_note",
    emailAlice,
    emailBob,
    "alice",
    "bob",
    "example.invalid",
    externalAuthProse,
    externalMemProse,
  ]) {
    assert.equal(
      allSurfaces.includes(forbidden),
      false,
      `P1-1 leak detected: ${forbidden}`,
    );
  }

  // Persisted keys use anonymized hash suffixes and strictly match STAFF_ALERT_KEY_PATTERN.
  const stateKeys = Object.keys(readStaffAlertState(dir).entries);
  assert.equal(stateKeys.length, 3);
  for (const key of stateKeys) {
    assert.match(key, STAFF_ALERT_KEY_PATTERN);
  }
  assert.equal(
    stateKeys.filter((k) => /^auth:codex:[a-f0-9]{12}$/u.test(k)).length,
    2,
  );
  assert.equal(
    stateKeys.filter((k) => /^mem-guard:node-[a-f0-9]{8}$/u.test(k)).length,
    1,
  );

  // scripts/staff-alert-send.ts MUST fail closed when given alert text via argv (ps leak guard).
  const scriptPath = join(process.cwd(), "scripts/staff-alert-send.ts");
  const argvExit = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [scriptPath, "should-be-rejected-from-argv"],
      {
        stdio: ["pipe", "ignore", "ignore"],
        env: {
          ...process.env,
          OWNER_USER_ID: "900000",
          TELEGRAM_ALLOWED_USER_IDS: "900000",
          TELEGRAM_BOT_TOKEN: "sandbox-token",
        },
      },
    );
    child.stdin.end();
    child.on("error", reject);
    child.on("close", resolve);
  });
  assert.equal(argvExit, 1);
});

test("P1-3: status expired without absolute timestamp strictly enforces 12h cooldown at 61m and resets on active/ok", () => {
  const t0 = Date.UTC(2026, 11, 15, 10, 0, 0);
  const eval1 = evaluateStaffAlerts({
    state: emptyStaffAlertState(),
    now: t0,
    df3: {
      available: true,
      hasAuthWarningsField: true,
      hasMemGuardsField: false,
      authSignals: parseDf3StaffSignals(
        {
          auth_warnings: [
            { provider: "codex", status: "expired" },
            { provider: "agy", remaining_sec: 0 },
          ],
        },
        t0,
      ).authSignals,
      memGuards: [],
    },
  });
  assert.equal(eval1.notifications.length, 2);
  assert.equal(eval1.nextState.entries["auth:codex"]?.kind, "auth");
  if (eval1.nextState.entries["auth:codex"]?.kind === "auth") {
    assert.equal(eval1.nextState.entries["auth:codex"].expiresAtMs, null);
  }

  // 61 minutes later: expired -> expired without confirmed refresh MUST NOT re-alert!
  const t61m = t0 + 61 * MIN_MS;
  const eval2 = evaluateStaffAlerts({
    state: eval1.nextState,
    now: t61m,
    df3: {
      available: true,
      hasAuthWarningsField: true,
      hasMemGuardsField: false,
      authSignals: parseDf3StaffSignals(
        {
          auth_warnings: [
            { provider: "codex", status: "expired" },
            { provider: "agy", remaining_sec: 0 },
          ],
        },
        t61m,
      ).authSignals,
      memGuards: [],
    },
  });
  assert.equal(eval2.notifications.length, 0);

  // 12 hours later: AUTH_EXPIRED_REPEAT_MS reached -> re-alerts cleanly.
  const t12h = t0 + AUTH_EXPIRED_REPEAT_MS;
  const eval3 = evaluateStaffAlerts({
    state: eval2.nextState,
    now: t12h,
    df3: {
      available: true,
      hasAuthWarningsField: true,
      hasMemGuardsField: false,
      authSignals: parseDf3StaffSignals(
        { auth_warnings: [{ provider: "codex", status: "expired" }] },
        t12h,
      ).authSignals,
      memGuards: [],
    },
  });
  assert.equal(eval3.notifications.length, 1);

  // Transition to active/ok resets cooldown so a subsequent expiry alerts immediately.
  const tActive = t12h + 5 * MIN_MS;
  const evalActive = evaluateStaffAlerts({
    state: eval3.nextState,
    now: tActive,
    df3: {
      available: true,
      hasAuthWarningsField: true,
      hasMemGuardsField: false,
      authSignals: parseDf3StaffSignals(
        { auth_warnings: [{ provider: "codex", status: "active" }] },
        tActive,
      ).authSignals,
      memGuards: [],
    },
  });
  assert.equal(evalActive.notifications.length, 0);
  assert.equal(evalActive.nextState.entries["auth:codex"], undefined);

  const tExpiredAgain = tActive + MIN_MS;
  const evalAgain = evaluateStaffAlerts({
    state: evalActive.nextState,
    now: tExpiredAgain,
    df3: {
      available: true,
      hasAuthWarningsField: true,
      hasMemGuardsField: false,
      authSignals: parseDf3StaffSignals(
        { auth_warnings: [{ provider: "codex", status: "expired" }] },
        tExpiredAgain,
      ).authSignals,
      memGuards: [],
    },
  });
  assert.equal(evalAgain.notifications.length, 1);
});

test("P2-4: dedup state is persisted atomically after each delivered alert so mid-batch failure never re-sends earlier alerts", async (t) => {
  const dir = makeTempDir(t);
  const now = Date.UTC(2026, 11, 15, 11, 0, 0);
  const status = {
    ok: true,
    auth_warnings: [
      { provider: "codex", remaining_sec: 1800 },
      { provider: "agy", remaining_sec: 1800 },
    ],
  };
  let observedFirstPersistedBeforeSecondFinished = false;
  let calls = 0;

  const firstTick = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status,
    send: () => {
      calls += 1;
      if (calls === 1) return Promise.resolve(true);
      // Before alert #2 completes, alert #1 MUST already be durably persisted on disk.
      const midState = readStaffAlertState(dir).entries;
      observedFirstPersistedBeforeSecondFinished =
        midState["auth:codex"] !== undefined &&
        midState["auth:agy"] === undefined;
      return Promise.reject(new Error("simulated mid-batch crash"));
    },
  });
  assert.equal(observedFirstPersistedBeforeSecondFinished, true);
  assert.equal(firstTick.sent, 1);
  assert.equal(firstTick.failed, 1);

  // Next tick after recovery sends ONLY alert #2 (never re-sends alert #1).
  const secondSent: string[] = [];
  const secondTick = await tickStaffAlerts({
    dir,
    now: () => now + MIN_MS,
    localAuthSources: [],
    status,
    send: (text) => {
      secondSent.push(text);
      return Promise.resolve(true);
    },
  });
  assert.equal(secondTick.sent, 1);
  assert.equal(secondSent.length, 1);
  assert.match(secondSent[0], /AGY/u);
  assert.doesNotMatch(secondSent[0], /Codex/u);
});

test("P2-5: long provider/account/host dedup keys stay bounded and survive state reload without duplicate spam", async (t) => {
  const dir = makeTempDir(t);
  const now = Date.UTC(2026, 11, 15, 12, 0, 0);
  const longProvider = "provider_" + "p".repeat(15); // 24 chars (max valid custom provider)
  const longAccount = "a".repeat(200) + "@example.invalid";
  const maxHost = "worker-" + "h".repeat(41); // 48 chars
  const overlongHost = "worker-" + "x".repeat(150);

  const status = {
    ok: true,
    auth_warnings: [
      { provider: longProvider, account: longAccount, remaining_sec: 1800 },
    ],
    mem_guards: [
      { host: maxHost, level: "crit", used_pct: 95 },
      { host: overlongHost, level: "crit", used_pct: 96 },
    ],
  };

  const first = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status,
    send: () => Promise.resolve(true),
  });
  assert.equal(first.sent, 3);

  const reloaded = readStaffAlertState(dir).entries;
  const keys = Object.keys(reloaded);
  assert.equal(keys.length, 3);
  for (const key of keys) {
    assert.match(key, STAFF_ALERT_KEY_PATTERN);
  }

  // Immediate next tick MUST NOT re-send any of the 3 alerts.
  const second = await tickStaffAlerts({
    dir,
    now: () => now + MIN_MS,
    localAuthSources: [],
    status,
    send: () => Promise.resolve(true),
  });
  assert.equal(second.sent, 0);
});

test("P2-6: out-of-range timestamps never throw RangeError in summary, sanitization, or tick", async (t) => {
  const dir = makeTempDir(t);
  const now = Date.UTC(2026, 11, 15, 13, 0, 0);
  const extremeStatus: Record<string, unknown> = {
    ok: true,
    auth_warnings: [
      { provider: "codex", remaining_ms: -1e16 },
      { provider: "agy", remaining_sec: 1e15 },
      { provider: "devin", expires_at: 9e15 },
      { provider: "claude", remaining_sec: 1e308 },
    ],
  };

  const parsed = parseDf3StaffSignals(extremeStatus, now);
  const codex = parsed.authSignals.find((s) => s.provider === "codex");
  assert.ok(codex);
  assert.equal(codex.tier, "expired");
  assert.equal(codex.expiresAtMs, null);

  const sanitized = sanitizeDf3StatusForTool(extremeStatus, now);
  assert.ok(Array.isArray(sanitized.auth_warnings));

  const summary = inspectStaffAlertSummary({
    dir,
    now,
    localAuthSources: [],
    status: extremeStatus,
  });
  assert.equal(summary.auth_warnings.length, 1);
  assert.equal(summary.auth_warnings[0]?.provider, "codex");
  assert.equal(summary.auth_warnings[0]?.tier, "expired");
  assert.equal(summary.auth_warnings[0]?.expires_at, undefined);

  const tick = await tickStaffAlerts({
    dir,
    now: () => now,
    localAuthSources: [],
    status: extremeStatus,
    send: () => Promise.resolve(true),
  });
  assert.equal(tick.sent, 1);
});

test("P1-1 R3: sanitizeDf3StatusForTool uses explicit counts allowlist and rejects numeric strings", () => {
  const sanitized = sanitizeDf3StatusForTool({
    counts: {
      oauth_token: "123456",
      secret_count: 42,
      running: 2,
      queued: "5",
      projects: 3,
      requests: 1,
      waiting_owner: 0,
      open_questions: 1,
      verified_releases: 4,
      failed: -1,
    },
  });
  assert.deepEqual(sanitized, {
    counts: {
      running: 2,
      projects: 3,
      requests: 1,
      waiting_owner: 0,
      open_questions: 1,
      verified_releases: 4,
    },
  });

  // Exact minimal L2 R2 repro payload:
  assert.deepEqual(
    sanitizeDf3StatusForTool({
      counts: { oauth_token: "123456", secret_count: 42, running: 2 },
    }),
    { counts: { running: 2 } },
  );
  assert.deepEqual(
    sanitizeDf3StatusForTool({
      counts: { oauth_token: "123456" },
    }),
    {},
  );
});

test("P1-3 R3: mergeAuthSignals preserves expiresAtMs null on winning expired signal and enforces 12h cooldown at T+61m", () => {
  const t0 = Date.UTC(2026, 11, 15, 14, 0, 0);
  const t61m = t0 + 61 * MIN_MS;
  const t12h = t0 + AUTH_EXPIRED_REPEAT_MS;

  for (const payload of [
    {
      auth_warnings: [
        { provider: "codex", status: "expired" },
        { provider: "codex", remaining_sec: 300 },
      ],
    },
    {
      auth_warnings: [
        { provider: "codex", remaining_sec: 300 },
        { provider: "codex", status: "expired" },
      ],
    },
  ]) {
    const eval0 = evaluateStaffAlerts({
      state: emptyStaffAlertState(),
      now: t0,
      df3: {
        available: true,
        hasAuthWarningsField: true,
        hasMemGuardsField: false,
        authSignals: parseDf3StaffSignals(payload, t0).authSignals,
        memGuards: [],
      },
    });
    assert.equal(eval0.notifications.length, 1);
    const entry = eval0.nextState.entries["auth:codex"];
    assert.equal(entry?.kind, "auth");
    if (entry?.kind === "auth") {
      assert.equal(entry.tier, "expired");
      assert.equal(entry.expiresAtMs, null);
    }

    // T+61m with identical payload MUST emit 0 alerts (12h cooldown holds).
    const eval61m = evaluateStaffAlerts({
      state: eval0.nextState,
      now: t61m,
      df3: {
        available: true,
        hasAuthWarningsField: true,
        hasMemGuardsField: false,
        authSignals: parseDf3StaffSignals(payload, t61m).authSignals,
        memGuards: [],
      },
    });
    assert.equal(eval61m.notifications.length, 0);

    // T+12h repeats cleanly.
    const eval12h = evaluateStaffAlerts({
      state: eval61m.nextState,
      now: t12h,
      df3: {
        available: true,
        hasAuthWarningsField: true,
        hasMemGuardsField: false,
        authSignals: parseDf3StaffSignals(payload, t12h).authSignals,
        memGuards: [],
      },
    });
    assert.equal(eval12h.notifications.length, 1);
  }
});
