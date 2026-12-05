// Entry point for agent/schedules/deep-research.ts:
//   node --env-file-if-exists=.env scripts/deep-research/poll.ts
// A second concurrent poller exits successfully without touching the job store; the
// minute cadence itself is the retry.
import "../lib/ts-esm-hooks.ts";
import { dataDir } from "#lib/data-dir.ts";
import { acquireFileLock, releaseFileLock } from "#lib/fs-atomic.ts";
import { pollDeepResearchJobs } from "../../agent/lib/deep-research.ts";
import { join } from "node:path";

async function main(): Promise<void> {
  const dir = dataDir();
  const lock = await acquireFileLock(join(dir, "deep-research-poll.lock"), {
    timeoutMs: 1_000,
    staleMs: 10 * 60_000,
    mode: 0o600,
  });
  if (!lock) {
    console.log("deep-research: another poller holds the lock");
    return;
  }
  try {
    const result = await pollDeepResearchJobs({
      dataDir: dir,
      env: process.env,
      log: (line) => console.error(line),
    });
    console.log(`deep-research: ${JSON.stringify(result)}`);
  } finally {
    releaseFileLock(lock);
  }
}

main().catch((error: unknown) => {
  console.error(
    `deep-research: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
