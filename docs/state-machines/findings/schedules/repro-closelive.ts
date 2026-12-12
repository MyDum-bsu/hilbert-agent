// S1. Pause a reminder tick after its atomic claim. Advance past the stale
// threshold while that tick is still active. Mock only the delivery child.
// Default replays the original failure. --current runs the installed callback.
// --eve retains the original experiment's serialized control.
import assert from "node:assert/strict";
import {
  defineSchedule,
  scheduleCallback,
} from "../../../../packages/iva-core/src/schedules.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReminderTickOptions } from "../../../../agent/lib/reminder-tick.ts";

type RunJob = NonNullable<ReminderTickOptions["runJob"]>;

const current = process.argv.includes("--current");
const eve = process.argv.includes("--eve");
const repo = new URL("../../../../", import.meta.url);
const storeUrl = new URL("agent/lib/reminder-store.ts", repo).href;
const tickUrl = new URL("agent/lib/reminder-tick.ts", repo).href;
const pauseUrl = new URL("pause-store.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (resolved.url === storeUrl && context.parentURL === tickUrl)
      return { ...resolved, url: pauseUrl, shortCircuit: true };
    return resolved;
  },
});

const data = mkdtempSync(join(tmpdir(), "iva-s1-"));
process.env.ASSISTANT_DATA_DIR = data;
const { add, list } = await import("../../../../agent/lib/reminder-store.ts");
const { runReminderTick } =
  await import("../../../../agent/lib/reminder-tick.ts");
const RUN_STALE_MS = 30 * 60_000; // agent/lib/run-status.ts:446

const spawned: string[] = [];
const runJob: RunJob = async (options) => {
  spawned.push(options.name);
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { skipped: false, ok: true, code: 0 };
};
const quiet = () => {};
const t0 = Date.now() - 1_000;
await add({
  id: "sample",
  text: "Check the sample",
  schedule: { kind: "at", atMs: t0 },
});

let release = () => {};
Object.assign(globalThis, {
  __ivaPauseAfterClaim: new Promise<void>((resolve) => {
    release = resolve;
  }),
});
let nowMs = t0;
const run = async () => {
  await runReminderTick({ dispatchOnly: true, nowMs, runJob, log: quiet });
};
const fire = current
  ? scheduleCallback(
      defineSchedule({
        cron: "* * * * * *",
        run: ({ waitUntil }) => waitUntil(run()),
      }),
    )
  : run;
try {
  const first = fire();
  const deadline = Date.now() + 10_000;
  while ((await list()).find((row) => row.id === "sample")?.firedAt !== t0) {
    assert.ok(Date.now() < deadline, "First tick did not claim the reminder");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  nowMs += RUN_STALE_MS + 1_000;
  if (eve) {
    release();
    await first;
    await fire();
  } else {
    const second = fire();
    if (current) assert.equal(second, first);
    else await second;
    release();
    await first;
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(
    spawned.sort(),
    current || eve
      ? ["reminder-sample"]
      : ["reminder-sample", "reminder-sample-retry"],
  );
  console.log("S1 reminder dispatches", spawned.length);
} finally {
  release();
  rmSync(data, { recursive: true, force: true });
}
