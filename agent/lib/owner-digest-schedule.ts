import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "./fs-atomic.ts";
import {
  assertOwnerDigestTarget,
  assembleOwnerMorningDigest,
} from "./owner-digest.ts";
import {
  isOwnerDigestDue,
  PROACTIVE_DEFAULTS,
  type ProactiveConfig,
} from "./proactive-config.ts";

const STATE_FILE = "owner-digest-state.json";

type DigestState = {
  readonly lastDeliveredDate: string | null;
};

function readDigestState(dir: string): DigestState {
  const file = join(dir, STATE_FILE);
  if (!existsSync(file)) return { lastDeliveredDate: null };
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    const date =
      typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>).lastDeliveredDate
        : null;
    return {
      lastDeliveredDate: typeof date === "string" && date !== "" ? date : null,
    };
  } catch {
    return { lastDeliveredDate: null };
  }
}

function localDateInZone(nowMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const fields: Record<string, string> = {};
  for (const part of parts) if (part.type !== "literal") fields[part.type] = part.value;
  return `${fields.year}-${fields.month}-${fields.day}`;
}

export type OwnerDigestPrepareDeps = {
  readonly dataDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly chatId: string;
  readonly userId: string;
  readonly fetchImpl?: typeof fetch;
};

export type OwnerDigestTickResult = {
  readonly due: boolean;
  readonly send: boolean;
  readonly html?: string;
  readonly markDelivered?: () => void | Promise<void>;
};

export function prepareOwnerDigest(
  deps: OwnerDigestPrepareDeps,
): (input: {
  readonly now: number;
  readonly config: ProactiveConfig;
}) => Promise<OwnerDigestTickResult> {
  const env = deps.env ?? process.env;
  return async ({ now, config }) => {
    assertOwnerDigestTarget(
      { role: "owner", chatId: deps.chatId, userId: deps.userId },
      env,
    );
    const state = readDigestState(deps.dataDir);
    if (!isOwnerDigestDue(now, config, state.lastDeliveredDate))
      return { due: false, send: false };
    const digest = await assembleOwnerMorningDigest({
      dataDir: deps.dataDir,
      env,
      secondBrainDir: (env.SECOND_BRAIN_DIR ?? "").trim() || undefined,
      now,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      includeWatchlistCheck: true,
    });
    if (!digest.send || digest.html === "") return { due: true, send: false, html: "" };
    const localDate = localDateInZone(
      now,
      config.ownerDigestTimeZone ?? PROACTIVE_DEFAULTS.ownerDigestTimeZone,
    );
    return {
      due: true,
      send: true,
      html: digest.html,
      markDelivered() {
        writeFileAtomicSync(
          join(deps.dataDir, STATE_FILE),
          JSON.stringify({ lastDeliveredDate: localDate }),
          { mode: 0o600 },
        );
      },
    };
  };
}
