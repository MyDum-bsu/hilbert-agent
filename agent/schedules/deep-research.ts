// Minute-by-minute Deep Research poller. The child script owns the durable job scan;
// successes stay quiet unless they close a previously recorded failure.
import { defineSchedule } from "eve/schedules";
import { resolvePaths } from "../lib/schedule-paths.js";
import { runScheduledJob } from "../lib/schedule-runner.js";
import {
  DEEP_RESEARCH_POLL_CRON,
  DEEP_RESEARCH_SCHEDULE,
  DEEP_RESEARCH_TIMEOUT_MS,
} from "../lib/schedule-table.js";

export default defineSchedule({
  cron: DEEP_RESEARCH_POLL_CRON,
  run({ waitUntil }) {
    const { root, statusPath, factsPath } = resolvePaths();
    waitUntil(
      runScheduledJob({
        name: DEEP_RESEARCH_SCHEDULE,
        argv: ["scripts/deep-research/poll.ts"],
        root,
        nodeBin: process.execPath,
        statusPath,
        factsPath,
        guardMs: 0,
        timeoutMs: DEEP_RESEARCH_TIMEOUT_MS,
        wake: false,
        factOnSuccess: "after-failure",
      }),
    );
  },
});
