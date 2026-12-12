// S2. Fire the next proactive tick at the first child's deadline. The worker
// uses the real file lock and job ledger, with no model or Telegram traffic.
// Default replays the original failure. --current runs the installed callback.
// --eve retains the original experiment's coalesced control.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { latestFact, type JobFact } from "../../../../agent/lib/job-facts.ts";
import { runScheduledJob } from "../../../../agent/lib/schedule-runner.ts";
import {
  defineSchedule,
  scheduleCallback,
} from "../../../../packages/iva-core/src/schedules.ts";

const current = process.argv.includes("--current");
const eve = process.argv.includes("--eve");
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const child = fileURLToPath(
  new URL("proactive-lock-child.ts", import.meta.url),
);
const data = mkdtempSync(join(tmpdir(), "iva-s2-"));
const factsPath = join(data, "jobs.json");
let runs = 0;
let second: Promise<void> | undefined;

async function run() {
  const first = ++runs === 1;
  await runScheduledJob({
    name: "proactive",
    argv: [child, join(data, "proactive.lock"), ...(first ? ["hang"] : [])],
    root,
    nodeBin: process.execPath,
    statusPath: join(data, "rollup-status.json"),
    factsPath,
    guardMs: 0,
    timeoutMs: 3_000,
    killGraceMs: 500,
    wake: false,
    factOnSuccess: "after-failure",
    log: () => {},
    killImpl(pid, signal) {
      // Interleave on the real deadline, before the first child is reaped.
      if (first && signal === "SIGTERM" && !eve) second = fire();
      return process.kill(pid, signal);
    },
  });
}
const fire = current
  ? scheduleCallback(
      defineSchedule({
        cron: "0,30 * * * *",
        run: ({ waitUntil }) => waitUntil(run()),
      }),
    )
  : run;
try {
  const first = fire();
  await first;
  await second;
  if (current) assert.equal(second, first);
  const facts = JSON.parse(readFileSync(factsPath, "utf8")) as JobFact[];
  assert.ok(facts.some((row) => !row.ok));
  assert.equal(runs, current || eve ? 1 : 2);
  assert.equal(latestFact(facts, "proactive")?.ok, !(current || eve));
  console.log(
    runs === 1
      ? "S2 guarded. Failure remains open."
      : "S2 reproduced. An idle tick closed the failure.",
  );
} finally {
  rmSync(data, { recursive: true, force: true });
}
