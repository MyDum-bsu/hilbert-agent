import type { ScheduleDefinition } from "./types.ts";

export { defineSchedule } from "./definitions.ts";
export type { ScheduleDefinition };

// One callback per registration. Cron expressions are not identities. A firing
// during an active dispatch joins that dispatch and never queues a second run.
export function scheduleCallback(schedule: ScheduleDefinition) {
  let active: Promise<void> | undefined;
  async function dispatch() {
    const pending: Promise<unknown>[] = [];
    try {
      await schedule.run({
        waitUntil(task) {
          // Observe rejection immediately, even if run() is still pending.
          pending.push(
            task.catch(() => console.error("[iva-core] scheduled work failed")),
          );
        },
      });
    } catch {
      console.error("[iva-core] schedule run failed");
    }
    // Work may register further promises. All tasks have already started.
    for (const task of pending) await task;
  }
  return () => {
    active ??= Promise.resolve()
      .then(dispatch)
      .finally(() => {
        active = undefined;
      });
    return active;
  };
}
