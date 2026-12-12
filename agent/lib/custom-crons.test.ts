/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registration; async doubles preserve the I/O boundary. */
import assert from "node:assert/strict";
import {
  linkSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";

// Red-test seam: missing implementation must surface as an assertion failure.
const mod = await import("./custom-crons.ts").catch(() => null);

test("custom-crons module exists", () => {
  assert.ok(mod, "agent/lib/custom-crons.ts must exist");
});

const crons = mod!;

function vault(): string {
  return tempDir("crons-vault-");
}

const DAILY_INPUT = {
  kind: "scientific_radar",
  query: "transformer interpretability",
  schedule: { type: "daily", time: "09:30" },
  timezone: "Europe/Berlin",
} as const;

test("a fresh scope vault has zero crons — quiet by default (D-68)", async () => {
  const dir = vault();
  const store = await crons.loadCronsStore(dir);
  assert.deepEqual(store.crons, []);
});

test("owner can add, list, pause, resume and delete a scientific_radar cron", async () => {
  const dir = vault();
  const added = await crons.addCron(dir, "owner", { ...DAILY_INPUT });
  assert.equal(added.kind, "scientific_radar");
  assert.equal(added.active, true);
  assert.ok(added.id.length >= 8);

  let store = await crons.loadCronsStore(dir);
  assert.equal(store.crons.length, 1);

  await crons.setCronActive(dir, added.id, false, "owner");
  store = await crons.loadCronsStore(dir);
  assert.equal(store.crons[0].active, false);

  await crons.setCronActive(dir, added.id, true, "owner");
  store = await crons.loadCronsStore(dir);
  assert.equal(store.crons[0].active, true);

  await crons.deleteCron(dir, added.id, "owner");
  store = await crons.loadCronsStore(dir);
  assert.equal(store.crons.length, 0);
});

test("crons.json is written with mode 0600", async () => {
  const dir = vault();
  await crons.addCron(dir, "owner", { ...DAILY_INPUT });
  const mode = statSync(join(dir, "crons.json")).mode & 0o777;
  assert.equal(mode, 0o600, `mode ${mode.toString(8)}`);
  const parsed = JSON.parse(readFileSync(join(dir, "crons.json"), "utf8")) as {
    crons: unknown[];
  };
  assert.equal(parsed.crons.length, 1);
});

test("owner-only kinds are denied for guests", async () => {
  const dir = vault();
  await assert.rejects(
    crons.addCron(dir, "guest_dm", {
      ...DAILY_INPUT,
      kind: "owner_radar_digest",
    }),
    /owner/iu,
  );
  const ok = await crons.addCron(dir, "guest_dm", {
    ...DAILY_INPUT,
    kind: "brain_posts_digest",
  });
  assert.equal(ok.kind, "brain_posts_digest");
});

test("guest_dm is capped at 3 active crons, paused crons do not count", async () => {
  const dir = vault();
  await crons.addCron(dir, "guest_dm", { ...DAILY_INPUT, query: "a" });
  await crons.addCron(dir, "guest_dm", { ...DAILY_INPUT, query: "b" });
  const third = await crons.addCron(dir, "guest_dm", {
    ...DAILY_INPUT,
    query: "c",
  });
  await assert.rejects(
    crons.addCron(dir, "guest_dm", { ...DAILY_INPUT, query: "d" }),
    /cap|limit|3/iu,
  );
  // Pausing one frees the slot; resume beyond the cap fails too.
  await crons.setCronActive(dir, third.id, false, "guest_dm");
  await crons.addCron(dir, "guest_dm", { ...DAILY_INPUT, query: "d" });
  await assert.rejects(
    crons.setCronActive(dir, third.id, true, "guest_dm"),
    /cap|limit|3/iu,
  );
});

test("group role is hard-denied for every cron operation", async () => {
  const dir = vault();
  await assert.rejects(
    crons.addCron(dir, "group", { ...DAILY_INPUT }),
    /group/iu,
  );
  await assert.rejects(
    crons.setCronActive(dir, "whatever", true, "group"),
    /group/iu,
  );
  await assert.rejects(crons.deleteCron(dir, "whatever", "group"), /group/iu);
});

test("schedule validation rejects malformed input", async () => {
  const dir = vault();
  const bad: unknown[] = [
    { ...DAILY_INPUT, schedule: { type: "daily", time: "25:00" } },
    { ...DAILY_INPUT, schedule: { type: "daily", time: "9:30" } },
    { ...DAILY_INPUT, schedule: { type: "weekly", weekday: 7, time: "09:30" } },
    { ...DAILY_INPUT, schedule: { type: "cron", expression: "not a cron" } },
    { ...DAILY_INPUT, schedule: { type: "cron", expression: "* * * *" } },
    { ...DAILY_INPUT, timezone: "Not/AZone" },
    { ...DAILY_INPUT, query: "" },
    { ...DAILY_INPUT, query: "x".repeat(501) },
    { ...DAILY_INPUT, kind: "shell_exec" },
  ];
  for (const input of bad) {
    await assert.rejects(
      crons.addCron(dir, "owner", input as never),
      Error,
      JSON.stringify(input),
    );
  }
});

test("weekly and custom cron schedules are accepted", async () => {
  const dir = vault();
  const weekly = await crons.addCron(dir, "owner", {
    ...DAILY_INPUT,
    schedule: { type: "weekly", weekday: 1, time: "08:00" },
  });
  assert.equal(weekly.schedule.type, "weekly");
  const custom = await crons.addCron(dir, "owner", {
    ...DAILY_INPUT,
    schedule: { type: "cron", expression: "15 8 * * 1-5" },
  });
  assert.equal(custom.schedule.type, "cron");
});

test("latestSlotBefore computes the most recent fire time in the cron timezone", () => {
  // Daily 09:30 Europe/Berlin (UTC+1 in December). 2026-12-04 is a Thursday.
  const at = new Date("2026-12-04T10:00:00Z");
  const slot = crons.latestSlotBefore(
    { type: "daily", time: "09:30" },
    "Europe/Berlin",
    at,
  );
  assert.equal(slot?.toISOString(), "2026-12-04T08:30:00.000Z");

  const before = new Date("2026-12-04T08:00:00Z");
  const slotBefore = crons.latestSlotBefore(
    { type: "daily", time: "09:30" },
    "Europe/Berlin",
    before,
  );
  assert.equal(slotBefore?.toISOString(), "2026-12-03T08:30:00.000Z");

  const weekly = crons.latestSlotBefore(
    { type: "weekly", weekday: 1, time: "08:00" },
    "Europe/Berlin",
    at,
  );
  // Monday 2026-11-30 08:00 Berlin = 07:00 UTC.
  assert.equal(weekly?.toISOString(), "2026-11-30T07:00:00.000Z");

  const custom = crons.latestSlotBefore(
    { type: "cron", expression: "15 8 * * 1-5" },
    "Europe/Berlin",
    at,
  );
  assert.equal(custom?.toISOString(), "2026-12-04T07:15:00.000Z");
});

test("latestSlotBefore handles high-frequency custom cron expressions", () => {
  const now = new Date("2026-12-04T08:30:30.000Z");
  const everyMinute = crons.latestSlotBefore(
    { type: "cron", expression: "* * * * *" },
    "UTC",
    now,
  );
  assert.equal(everyMinute?.toISOString(), "2026-12-04T08:30:00.000Z");
  const hourly = crons.latestSlotBefore(
    { type: "cron", expression: "0 * * * *" },
    "UTC",
    now,
  );
  assert.equal(hourly?.toISOString(), "2026-12-04T08:00:00.000Z");
});

test("concurrent guest additions cannot bypass the active-cron cap or lose writes", async () => {
  const dir = vault();
  const results = await Promise.allSettled(
    Array.from({ length: 6 }, (_, index) =>
      crons.addCron(dir, "guest_dm", {
        ...DAILY_INPUT,
        query: `topic ${index}`,
      }),
    ),
  );
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    3,
  );
  assert.equal(
    results.filter((result) => result.status === "rejected").length,
    3,
  );
  const store = await crons.loadCronsStore(dir);
  assert.equal(store.crons.length, 3);
  assert.equal(new Set(store.crons.map((cron) => cron.query)).size, 3);
});

test("quiet-hours guard covers the wrap-around window", () => {
  assert.equal(crons.inQuietHours(23, 23, 8), true);
  assert.equal(crons.inQuietHours(2, 23, 8), true);
  assert.equal(crons.inQuietHours(8, 23, 8), false);
  assert.equal(crons.inQuietHours(22, 23, 8), false);
  assert.equal(crons.inQuietHours(12, 23, 8), false);
});

test("cronDueState marks a cron due once per slot — idempotent anti-storm lock", async () => {
  const dir = vault();
  const cron = await crons.addCron(dir, "owner", { ...DAILY_INPUT });
  // 09:30 Berlin fired one minute ago; now is 09:31 Berlin = 08:31 UTC.
  const now = new Date("2026-12-04T08:31:00Z");
  const due = crons.cronDueState(cron, now);
  assert.equal(due.due, true);
  assert.equal(due.slotKey, "2026-12-04T08:30:00.000Z");

  // After the slot is recorded, the same minute is no longer due.
  const done = { ...cron, lastRunSlot: due.slotKey };
  assert.equal(crons.cronDueState(done, now).due, false);

  // An hour later the slot is stale: outside the catch-up horizon it does not fire.
  const late = new Date("2026-12-04T20:31:00Z");
  assert.equal(crons.cronDueState(cron, late).due, false);
});

test("quiet hours defer but do not cancel a pending slot", async () => {
  const dir = vault();
  const cron = await crons.addCron(dir, "owner", {
    ...DAILY_INPUT,
    schedule: { type: "daily", time: "07:30" },
  });
  // 07:30 Berlin = 06:30 UTC; quiet until 08:00 Berlin means 06:45 UTC is quiet (07:45 Berlin).
  const quietNow = new Date("2026-12-04T06:45:00Z");
  const state = crons.cronDueState(cron, quietNow, {
    quietFromHour: 23,
    quietToHour: 8,
  });
  assert.equal(state.due, false);
  assert.equal(state.deferredByQuietHours, true);

  // After quiet hours end (08:05 Berlin = 07:05 UTC) the slot still fires once.
  const afterQuiet = new Date("2026-12-04T07:05:00Z");
  const later = crons.cronDueState(cron, afterQuiet, {
    quietFromHour: 23,
    quietToHour: 8,
  });
  assert.equal(later.due, true);
  assert.equal(later.slotKey, "2026-12-04T06:30:00.000Z");
});

test("seen_ids dedup is bounded and stable", () => {
  const merged = crons.mergeSeenIds(["a", "b"], ["b", "c"], 200);
  assert.deepEqual(merged, ["a", "b", "c"]);
  const many = Array.from({ length: 250 }, (_, i) => `id${i}`);
  const bounded = crons.mergeSeenIds(many.slice(0, 200), many.slice(200), 200);
  assert.equal(bounded.length, 200);
  assert.equal(bounded[bounded.length - 1], "id249");
  assert.equal(bounded[0], "id50");
});

test("guest delivery cap: at most 1 delivery per day and scope", async () => {
  const dir = vault();
  await crons.addCron(dir, "guest_dm", { ...DAILY_INPUT });
  const store = await crons.loadCronsStore(dir);
  const day = "2026-12-04";
  assert.equal(crons.canDeliver(store, "guest_dm", day), true);
  const delivered = crons.recordDelivery(store, day);
  assert.equal(crons.canDeliver(delivered, "guest_dm", day), false);
  assert.equal(crons.canDeliver(delivered, "guest_dm", "2026-12-05"), true);
  assert.equal(crons.canDeliver(delivered, "owner", day), true);
  assert.equal(crons.canDeliver(store, "group", day), false);
});

test("a damaged crons.json fails closed instead of resetting to empty", async () => {
  const dir = vault();
  await crons.addCron(dir, "owner", { ...DAILY_INPUT });
  writeFileSync(join(dir, "crons.json"), "{{{{ not json");
  await assert.rejects(crons.loadCronsStore(dir), /damaged|invalid|corrupt/iu);

  // Structurally invalid state fails closed too: sanitizing a negative or missing
  // delivery count to zero would quietly weaken the guest one-per-day cap.
  writeFileSync(
    join(dir, "crons.json"),
    JSON.stringify({
      version: 1,
      crons: [],
      deliveryLedger: { day: "2026-12-04", count: -1 },
    }),
  );
  await assert.rejects(crons.loadCronsStore(dir), /invalid/iu);
});

test("a crons.json symlink fails closed instead of reading its target", async () => {
  const dir = vault();
  const target = join(dir, "target.json");
  writeFileSync(
    target,
    JSON.stringify({
      version: 1,
      crons: [],
      deliveryLedger: { day: "", count: 0 },
    }),
  );
  symlinkSync(target, join(dir, "crons.json"));
  await assert.rejects(
    crons.loadCronsStore(dir),
    /ELOOP|symlink|symbolic link|plain vault file/iu,
  );
});

test("a multiply linked crons.json fails closed instead of trusting shared contents", async () => {
  const dir = vault();
  const original = join(dir, "original.json");
  writeFileSync(
    original,
    JSON.stringify({
      version: 1,
      crons: [],
      deliveryLedger: { day: "", count: 0 },
    }),
  );
  linkSync(original, join(dir, "crons.json"));
  await assert.rejects(
    crons.loadCronsStore(dir),
    /plain vault file|hard link/iu,
  );
});

test("run-now marking is explicit and does not fabricate a schedule slot", async () => {
  const dir = vault();
  const cron = await crons.addCron(dir, "owner", { ...DAILY_INPUT });
  assert.equal(cron.lastRunSlot, null);
});
