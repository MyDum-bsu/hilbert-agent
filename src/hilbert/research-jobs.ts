import { join } from "node:path";
import { stat } from "node:fs/promises";
import { z } from "zod";
import { research, STATUS, type ResearchOptions } from "./research.ts";
import { publicQuery } from "./search.ts";
import {
  RecipientSchema,
  privateRoot,
  fingerprint,
  verifyRoute,
  transact,
  type Recipient,
} from "./state.ts";
import { htmlChunks, post, progress, type TelegramCall } from "./telegram.ts";

const jobs = z
  .array(
    z.strictObject({
      id: z.string(),
      route: RecipientSchema,
      topic: z.string().max(300),
      created: z.number(),
      phase: z.enum(["queued", "running", "sending", "done", "failed"]),
      updated: z.number(),
      status: z.number().optional(),
    }),
  )
  .max(200);
type Job = z.infer<typeof jobs>[number];
const ledger = <T>(fn: (rows: Job[]) => T) =>
  transact("research", jobs, () => [], fn);

// A crash after a provider request or delivery is ambiguous. Retire the
// reservation without replaying it, including on an otherwise idle restart.
function retireExpired(rows: Job[], now: number) {
  for (const row of rows) {
    const active = row.phase === "running" || row.phase === "sending";
    if (
      (row.phase === "queued" && now - row.created >= 24 * 3600_000) ||
      (active && now - row.updated >= 12 * 60_000)
    ) {
      row.phase = "failed";
      row.topic = "";
      row.updated = now;
    }
  }
}

export async function enqueueResearch(
  route: Recipient,
  topic: string,
  nonce: string,
  now = Date.now(),
) {
  verifyRoute(route);
  topic = topic.trim();
  if (!nonce || !publicQuery(topic, process.env))
    throw new Error("Public research topic required");
  const id = fingerprint(
    "research",
    route.user,
    route.thread ?? "",
    route.epoch,
    nonce,
  );
  return ledger((rows) => {
    verifyRoute(route);
    retireExpired(rows, now);
    const old = rows.find((row) => row.id === id);
    if (old) return { id, duplicate: true };
    const pending = rows.filter((row) =>
      ["queued", "running", "sending"].includes(row.phase),
    );
    if (pending.length >= 6) throw new Error("Research queue full");
    while (rows.length >= 200) {
      const i = rows.findIndex(
        (row) => row.phase === "failed" || row.phase === "done",
      );
      if (i < 0) throw new Error("Research history full");
      rows.splice(i, 1);
    }
    rows.push({
      id,
      route,
      topic,
      created: now,
      updated: now,
      phase: "queued",
    });
    return { id, duplicate: false };
  });
}

async function take(now: number) {
  return ledger((rows) => {
    retireExpired(rows, now);
    if (rows.some((r) => r.phase === "running" || r.phase === "sending"))
      return;
    const row = rows.find((r) => r.phase === "queued");
    if (!row) return;
    row.phase = "running";
    row.updated = now;
    return { ...row };
  });
}

async function update(job: Job, phase: Job["phase"], now: number) {
  return ledger((rows) => {
    const row = rows.find((item) => item.id === job.id);
    if (!row || !["running", "sending"].includes(row.phase))
      throw new Error("Missing active research");
    row.phase = phase;
    row.updated = now;
    row.status = job.status;
    if (phase === "done" || phase === "failed") row.topic = "";
  });
}

export interface WorkerOptions extends ResearchOptions {
  tg: TelegramCall;
  now?: () => number;
}

export async function runNextResearch(options: WorkerOptions) {
  const { tg, now = Date.now } = options;
  const job = await take(now());
  if (!job) return false;
  const route = job.route;
  const recheck = () => {
    verifyRoute(route);
    options.recheck?.();
  };
  try {
    recheck();
    const result = await research(job.topic, {
      ...options,
      recheck,
      progress: async (stage) => {
        job.status = await progress(tg, route, job.status, STATUS[stage]);
        await options.progress?.(stage);
      },
    });
    const chunks = htmlChunks(result.lines);
    await update(job, "sending", now());
    for (const chunk of chunks) {
      recheck();
      await post(tg, route, chunk);
    }
    await update(job, "done", now());
    if (job.status)
      await progress(tg, route, job.status, "Готово. Отчёт ниже.").catch(
        () => {},
      );
  } catch {
    await update(job, "failed", now());
    await progress(
      tg,
      route,
      job.status,
      "Исследование прервалось. Повторный запуск — /research с темой.",
    ).catch(() => {});
  }
  return true;
}

// No poller lock or Telegram turn is held here. Avoid taking a state lock or
// touching the disk on every idle tick when the queue has not changed.
export function researchRunner(options: WorkerOptions) {
  let last: string | undefined;
  let nextSweep = 0;
  return async () => {
    const info = await stat(join(privateRoot(), "research.json")).catch(
      () => undefined,
    );
    if (!info) return;
    const version = info.ino + ":" + info.mtimeMs;
    const now = options.now?.() ?? Date.now();
    if (last === version && now < nextSweep) return;
    // The version is from before draining. An enqueue between take() and
    // this assignment therefore cannot be lost.
    while (await runNextResearch(options)) {
      /* Serialize paid work across turns. */
    }
    last = version;
    nextSweep = now + 60_000;
  };
}
