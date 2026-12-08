// Owner morning digest — the production seam of the tick (scripts/proactive/tick.ts)
// and of manual runs:
//   node --env-file-if-exists=.env scripts/proactive/owner-digest.ts
// The schedule logic is the single isOwnerDigestDue of agent/lib/proactive-config.ts;
// this seam only validates the exact owner, reads and writes owner-digest-state.json
// atomically (0600), assembles the digest and hands out markDelivered, which persists
// the date only after a confirmed send. The model is never woken here and no wake
// budgets are spent.
import { join } from "node:path";
import { dataDir } from "#lib/data-dir.ts";
import {
  parseProactive,
} from "#lib/proactive-config.ts";
import { readSettingsState } from "#lib/settings.ts";
import {
  ownerDigestHtmlToMarkdown,
} from "#lib/owner-digest.ts";
import { ownerChat } from "../../packages/notification-chat/index.ts";
import { sendTelegramHtml } from "../lib/telegram-send.ts";
import { isEntrypoint } from "../lib/version-layout.ts";

import {
  prepareOwnerDigest,
  type OwnerDigestPrepareDeps,
  type OwnerDigestTickResult,
} from "#lib/owner-digest-schedule.ts";
export { prepareOwnerDigest, type OwnerDigestPrepareDeps, type OwnerDigestTickResult };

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
