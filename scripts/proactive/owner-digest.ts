// Owner morning digest — the production seam of the tick (scripts/proactive/tick.ts)
// and of manual runs:
//   node --env-file-if-exists=.env scripts/proactive/owner-digest.ts
// The schedule logic is the single isOwnerDigestDue of agent/lib/proactive-config.ts;
// this seam only validates the exact owner, reads and writes owner-digest-state.json
// atomically (0600), assembles the digest and hands out markDelivered, which persists
// the date only after a confirmed send. The model is never woken here and no wake
// budgets are spent.
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { dataDir } from "#lib/data-dir.ts";
import { writeFileAtomicSync } from "#lib/fs-atomic.ts";
import {
  isOwnerDigestDue,
  parseProactive,
  PROACTIVE_DEFAULTS,
  type ProactiveConfig,
} from "#lib/proactive-config.ts";
import { readSettingsState } from "#lib/settings.ts";
import {
  assertOwnerDigestTarget,
  assembleOwnerMorningDigest,
  ownerDigestHtmlToMarkdown,
} from "#lib/owner-digest.ts";
import { ownerChat } from "../../packages/notification-chat/index.ts";
import { sendTelegramHtml } from "../lib/telegram-send.ts";
import { isEntrypoint } from "../lib/version-layout.ts";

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
    // A corrupt state file fails closed as "never delivered": the digest is re-sent,
    // which for a morning digest is the safer direction than silence.
    return { lastDeliveredDate: null };
  }
}

/** The owner's local date in the digest zone — the same clock rule as the slot check. */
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

/**
 * Builds the digest function for the tick. The exact-owner validation runs on every
 * invocation and before any write: a wrong role, a foreign or a group id is a typed
 * OwnerDigestTargetError denial, and the tick sends nothing.
 */
export function prepareOwnerDigest(
  deps: OwnerDigestPrepareDeps,
): (input: {
  readonly now: number;
  readonly config: ProactiveConfig;
}) => Promise<OwnerDigestTickResult> {
  const env = deps.env ?? process.env;
  return async ({ now, config }) => {
    // Fail-closed target validation before any state read, network or assembly.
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
      // Written only after a confirmed send: until then the digest remains due.
      markDelivered: () => {
        writeFileAtomicSync(
          join(deps.dataDir, STATE_FILE),
          JSON.stringify({ lastDeliveredDate: localDate }),
          { mode: 0o600 },
        );
      },
    };
  };
}

/** Manual entrypoint: the recipient comes from the allowlist, the slot from settings.json, delivery to the private chat. */
export async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const token = String(env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const chat = ownerChat(env);
  if (token === "" || chat === "") {
    console.log(
      "owner-digest: no bot token or owner chat (TELEGRAM_ALLOWED_USER_IDS), nothing to do",
    );
    return 0;
  }
  const dir = dataDir();
  const read = readSettingsState(join(dir, "settings.json"));
  const config = parseProactive(read.state === "valid" ? read.settings : {}, (line) =>
    console.log(line),
  );
  const prepare = prepareOwnerDigest({
    dataDir: dir,
    env,
    chatId: chat,
    userId: chat,
  });
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  let result: OwnerDigestTickResult;
  try {
    result = await prepare({ now, config });
  } catch (error) {
    console.log(`owner-digest: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (!result.due) {
    console.log("owner-digest: not due now, nothing to do");
    return 0;
  }
  if (!result.send || !result.html) {
    console.log("owner-digest: every block is empty, nothing sent");
    return 0;
  }
  const ack = await sendTelegramHtml(token, chat, ownerDigestHtmlToMarkdown(result.html), {
    retryTransient: true,
    rich: true,
    trace: { source: "owner_digest" },
  });
  if (!ack.ok) {
    console.log(`owner-digest: delivery failed: ${ack.error}`);
    return 1;
  }
  await result.markDelivered?.();
  return 0;
}

if (isEntrypoint(import.meta.url)) process.exit(await main());
