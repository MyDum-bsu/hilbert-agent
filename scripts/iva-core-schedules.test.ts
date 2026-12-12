import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { startIvaServer } from "eve/core/server";
import { defineSchedule, scheduleCallback } from "eve/schedules";
import type { ScheduleDefinition } from "eve/schedules";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

void test("the listener coalesces each schedule through its last waitUntil and keeps other ticks live", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "iva-schedule-host-"));
  const dir = join(rootDir, "agent", "schedules");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(rootDir, "agent", "agent.ts"), "export default {};");
  for (const name of ["first", "second"]) {
    writeFileSync(
      join(dir, name + ".ts"),
      'export default {__eveKind:"schedule",cron:"* * * * * *",run(){}};',
    );
  }
  const original = process.env;
  process.env = { ...original, ASSISTANT_DATA_DIR: join(rootDir, "data") };
  delete process.env.IVA_HEALTH_PROBE;
  t.after(() => {
    process.env = original;
    rmSync(rootDir, { recursive: true, force: true });
  });
  t.mock.timers.enable({
    apis: ["Date", "setTimeout"],
    now: Date.UTC(2026, 0, 1),
  });
  const app = await startIvaServer({ rootDir, host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const tick = async () => {
    t.mock.timers.tick(1_000);
    await setImmediate();
  };
  const start = gate();
  const child = gate();
  const nested = gate();
  const run: ScheduleDefinition["run"] = async ({ waitUntil }) => {
    await start.promise;
    waitUntil(child.promise.then(() => waitUntil(nested.promise)));
  };
  const first = t.mock.method(app.app.schedules[0], "run", run);
  const second = t.mock.method(app.app.schedules[1], "run");
  await tick();
  await tick();
  assert.equal(first.mock.callCount(), 1);
  assert.equal(second.mock.callCount(), 2);
  start.resolve();
  await setImmediate();
  await tick();
  assert.equal(first.mock.callCount(), 1);
  child.resolve();
  await setImmediate();
  await tick();
  assert.equal(first.mock.callCount(), 1);
  nested.resolve();
  await setImmediate();
  await tick();
  assert.equal(first.mock.callCount(), 2);
  assert.equal(second.mock.callCount(), 5);
});

void test("a failed dispatch still owns its work, then releases the schedule without replay or private logs", async (t) => {
  const barrier = gate();
  const errors = t.mock.method(console, "error", () => {});
  let runs = 0;
  const fire = scheduleCallback(
    defineSchedule({
      cron: "* * * * * *",
      run({ waitUntil }) {
        runs++;
        if (runs !== 1) return;
        waitUntil(Promise.reject(new Error("private payload")));
        waitUntil(barrier.promise);
        throw new Error("private payload");
      },
    }),
  );
  const current = fire();
  assert.equal(fire(), current);
  await setImmediate();
  assert.equal(fire(), current);
  assert.equal(runs, 1);
  assert.equal(errors.mock.callCount(), 2);
  for (const call of errors.mock.calls) {
    assert.equal(call.arguments.length, 1);
    assert.doesNotMatch(String(call.arguments[0]), /private payload/u);
  }
  barrier.resolve();
  await current;
  assert.equal(runs, 1);
  await fire();
  assert.equal(runs, 2);
});
