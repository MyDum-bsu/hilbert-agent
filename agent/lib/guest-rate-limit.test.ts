import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";
import { consumeGuestQuota, GuestRateLimitStoreError, readGuestUsageToday } from "./guest-rate-limit.ts";
import {
  allowedGroupChatIds, allowedGuestUserIds, grantGroupAccess, grantGuestAccess,
  isRevokedGroupChat, mutateAccessRegistry, parseGuestDailyLimit, readAccessRegistry,
  resolveGuestDailyLimit, resolveTelegramAccess, revokeGroupAccess, revokeGuestAccess,
} from "./hilbert-scope.ts";
import { acquireLock, releaseLock } from "./json-store.ts";

function fixture(limit = "30") {
  const root = tempDir("hilbert-quota-");
  const env: NodeJS.ProcessEnv = {
    ASSISTANT_DATA_DIR: root, ASSISTANT_TIMEZONE: "Asia/Tokyo", OWNER_USER_ID: "1",
    TELEGRAM_ALLOWED_USER_IDS: "1,2", HILBERT_GUEST_USER_IDS: "3",
    TELEGRAM_ALLOWED_GROUP_IDS: "-4", OWNER_FACTORY_GROUP_ID: "-5",
    HILBERT_GUEST_DAILY_LIMIT: limit,
  };
  const file = join(root, "hilbert-guest-limits.json");
  const registry = join(root, "hilbert-access.json");
  return { env, root, file, registry };
}

const instant = "2026-03-31T15:00:00.000Z";
const now = () => Date.parse(instant);

void test("limit precedence, strict integer syntax and locked access registry updates preserve all fields", async () => {
  const { env, registry } = fixture("17");
  for (const invalid of [undefined, null, NaN, false, "", "0", "01", " 2", "+1", "1e2", 0, -1, 1.1, 10001])
    assert.equal(parseGuestDailyLimit(invalid), null);
  for (const valid of [1, "1", "9999", 10_000, "10000"])
    assert.equal(parseGuestDailyLimit(valid), Number(valid));
  assert.equal(resolveGuestDailyLimit("2", { ...env, HILBERT_GUEST_DAILY_LIMIT: "bad" }), 30);
  assert.equal(resolveGuestDailyLimit("2", env), 17);
  await Promise.all([
    mutateAccessRegistry((reg) => ({ ...reg, defaultGuestDailyLimit: 12 }), env),
    mutateAccessRegistry((reg) => ({ ...reg, guests: { "6": { addedAt: instant, dailyLimit: 5 } } }), env),
  ]);
  assert.equal(statSync(registry).mode & 0o777, 0o600);
  assert.equal(resolveGuestDailyLimit("2", env), 12);
  assert.equal(resolveGuestDailyLimit("6", env), 5);
  assert.ok(grantGuestAccess("6", "Test", env));
  for (const id of ["2", "3"]) assert.ok(revokeGuestAccess(id, env));
  for (const id of ["-4", "-5"]) assert.ok(revokeGroupAccess(id, env));
  assert.deepEqual(allowedGuestUserIds(env), new Set(["6"]));
  assert.deepEqual(allowedGroupChatIds(env), new Set());
  const reg = readAccessRegistry(env);
  assert.deepEqual(reg.guests["6"], { label: "Test", dailyLimit: 5, addedAt: instant });
  assert.equal(reg.defaultGuestDailyLimit, 12);
  assert.deepEqual(Object.keys(reg.revokedGuests!), ["2", "3"]);
  assert.deepEqual(Object.keys(reg.revokedGroups!), ["-4", "-5"]);
  assert.ok(grantGuestAccess("2", undefined, env));
  assert.ok(grantGroupAccess("-4", "Test", env));
  assert.deepEqual(allowedGuestUserIds(env), new Set(["2", "6"]));
  assert.deepEqual(allowedGroupChatIds(env), new Set(["-4"]));
  assert.equal(isRevokedGroupChat("-4", env), false);
  assert.equal(isRevokedGroupChat("-5", env), true);
  assert.equal(resolveTelegramAccess({ chatId: "-5", chatType: "group", userId: "1" }, {
    ...env, TELEGRAM_ALLOWED_GROUP_IDS: "",
  }), null);
  await assert.rejects(mutateAccessRegistry(() => { throw new Error("refused"); }, env), /refused/u);
  assert.ok(!existsSync(registry + ".lock"));
});

void test("last revoked group never re-enters via the owner fallback", () => {
  const { env } = fixture();
  delete env.TELEGRAM_ALLOWED_GROUP_IDS;
  delete env.OWNER_FACTORY_GROUP_ID;
  const owner = { chatId: "-9", userId: "1", chatType: "supergroup" };
  grantGroupAccess("-9", undefined, env);
  assert.equal(resolveTelegramAccess(owner, env)?.role, "group");
  revokeGroupAccess("-9", env);
  assert.equal(resolveTelegramAccess(owner, env), null);
  assert.equal(resolveTelegramAccess({ ...owner, chatId: "-8" }, env)?.role, "group");
});

void test("registry rejects corrupt JSON, invalid schema and symlinks without granting env fallback or overwriting", async () => {
  for (const raw of ["{", '{"version":2,"guests":{},"groups":{}}', '{"version":1,"guests":[],"groups":{}}', null]) {
    const { env, root, registry } = fixture();
    if (raw === null) {
      writeFileSync(join(root, "target"), '{"version":1,"guests":{},"groups":{}}');
      symlinkSync("target", registry);
    } else writeFileSync(registry, raw);
    const before = readFileSync(registry);
    for (let i = 0; i < 2; i++) {
      await assert.rejects(mutateAccessRegistry(() => assert.fail("corruption reached mutator"), env), /registry/u);
      assert.equal(isRevokedGroupChat("-4", env), true);
      assert.equal(resolveTelegramAccess({ chatId: "2", chatType: "private", userId: "2" }, env), null);
      assert.equal(lstatSync(registry).isSymbolicLink(), raw === null);
      assert.deepEqual(readFileSync(registry), before);
      assert.ok(!existsSync(registry + ".lock"));
    }
  }
});

void test("per-user usage, replay and partially reassembled batches bill only the atomic unbilled delta", async () => {
  const { env, root, file } = fixture("3");
  const bill = (...dedupeKeys: string[]) => consumeGuestQuota("2", { env, now, dedupeKeys });
  assert.deepEqual(readGuestUsageToday("2", env, now), {
    day: "2026-04-01", used: 0, limit: 3, remaining: 3, corrupt: false,
  });
  assert.deepEqual(readdirSync(root), []);
  assert.equal((await bill("A", "A")).used, 1);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(await bill("A"), {
    day: "2026-04-01", used: 1, limit: 3, remaining: 2, allowed: true, deduplicated: true,
  });
  const before = readFileSync(file);
  assert.equal((await bill("A", "B", "C", "D")).allowed, false);
  assert.deepEqual(readFileSync(file), before);
  assert.equal((await bill("A", "B", "C")).used, 3);
  assert.equal((await bill("C", "A")).deduplicated, true);
  assert.equal((await bill("A", "D")).allowed, false);
  assert.equal((await consumeGuestQuota("3", { env, now, cost: 2 })).used, 2);
  assert.equal((await consumeGuestQuota("3", { env, now, cost: 2 })).allowed, false);
  assert.equal(readGuestUsageToday("3", env, now).used, 2);
  assert.equal(readGuestUsageToday("2", env, now).used, 3);
  const data = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(data.counters["2"]["2026-04-01"], { count: 3, updatedAt: instant, dedupeKeys: ["A", "B", "C"] });
});

void test("batch validation and 128-key history cap", async () => {
  const { env, file } = fixture("10000");
  for (const cost of [-1, 0, 1.5, NaN, Infinity, 1001])
    await assert.rejects(consumeGuestQuota("2", { env, now, cost }), RangeError);
  for (const dedupeKeys of [[], [""], Array<string>(1001).fill("k")])
    await assert.rejects(consumeGuestQuota("2", { env, now, dedupeKeys }), RangeError);
  assert.equal(existsSync(file), false);
  const dedupeKeys = Array.from({ length: 1000 }, (_, i) => `msg:2:${i}`);
  assert.equal((await consumeGuestQuota("2", { env, now, dedupeKeys })).used, 1000);
  const data = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(data.counters["2"]["2026-04-01"].dedupeKeys, dedupeKeys.slice(-128));
});

void test("contention samples now inside the lock, keeps out-of-order calendar days and prunes relative to the newest day", async () => {
  const { env, file } = fixture("2");
  const lock = file + ".lock";
  const token = await acquireLock(lock);
  let clock = now() - 1;
  let samples = 0;
  const pending = consumeGuestQuota("2", { env, now: () => { samples++; return clock; } });
  try {
    await delay(80);
    assert.equal(samples, 0);
    clock++;
  } finally {
    releaseLock(lock, token);
  }
  assert.equal((await pending).day, "2026-04-01");
  assert.equal(samples, 1);
  const previous = () => now() - 1;
  const results = await Promise.all([previous, now, now, previous].map((time) =>
    consumeGuestQuota("2", { env, now: time })));
  assert.equal(results.filter((r) => r.allowed).length, 3);
  assert.equal(readGuestUsageToday("2", env, previous).used, 2);
  assert.equal(readGuestUsageToday("2", env, now).used, 2);
  const later = () => now() + 8 * 86_400_000;
  await consumeGuestQuota("2", { env, now: later });
  await consumeGuestQuota("2", { env, now: previous });
  const days = JSON.parse(readFileSync(file, "utf8")).counters["2"];
  assert.deepEqual(Object.keys(days), ["2026-04-09"]);
});

void test("parallel retries serialize one charge and cannot oversubscribe a shared limit", async () => {
  const { env } = fixture("2");
  const charges = await Promise.all(["A", "A", "A", "B", "C"].map((key) =>
    consumeGuestQuota("2", { env, now, dedupeKeys: [key] })));
  assert.equal(charges.filter((r) => r.allowed && !r.deduplicated).length, 2);
  assert.equal(readGuestUsageToday("2", env, now).remaining, 0);
});

void test("corrupt counters never disappear or reset, including on a fresh Node process", async () => {
  const counter = (count: unknown, day = "2026-04-01", dedupeKeys?: unknown) => JSON.stringify({
    version: 1, counters: { "2": { [day]: { count, updatedAt: instant, dedupeKeys } } },
  });
  const checks: Array<() => void> = [];
  const roots: string[] = [];
  for (const raw of ["{", '{"version":2,"counters":{}}', '{"version":1,"counters":[]}',
    counter("30"), counter(-1), counter(0.5), counter(Number.MAX_SAFE_INTEGER + 1),
    counter(30, "2026-02-30"), counter(30, "bad"), counter(30, undefined, [1]), null]) {
    const { env, root, file } = fixture();
    if (raw === null) {
      writeFileSync(join(root, "target"), counter(1));
      symlinkSync("target", file);
    } else writeFileSync(file, raw);
    const files = readdirSync(root);
    const bytes = readFileSync(file);
    const inode = lstatSync(file).ino;
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(readGuestUsageToday("2", env, now), {
        day: "2026-04-01", used: 0, limit: 30, remaining: 0, corrupt: true,
      });
      await assert.rejects(consumeGuestQuota("3", { env, now }), GuestRateLimitStoreError);
    }
    roots.push(root);
    checks.push(() => {
      assert.deepEqual(readdirSync(root), files);
      assert.equal(lstatSync(file).ino, inode);
      assert.equal(lstatSync(file).isSymbolicLink(), raw === null);
      assert.deepEqual(readFileSync(file), bytes);
    });
  }
  const restart = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { consumeGuestQuota, readGuestUsageToday, GuestRateLimitStoreError } from "./agent/lib/guest-rate-limit.ts";
    for (const root of process.argv.slice(1)) {
      const env = { ASSISTANT_DATA_DIR: root };
      assert.equal(readGuestUsageToday("2", env).corrupt, true);
      await assert.rejects(consumeGuestQuota("2", { env }), GuestRateLimitStoreError);
    }
  `, ...roots], { env: {}, encoding: "utf8" });
  assert.equal(restart.status, 0, restart.stderr);
  for (const check of checks) check();
});
