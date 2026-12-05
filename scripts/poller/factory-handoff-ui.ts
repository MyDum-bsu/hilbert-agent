import {
  bindHandoffPreview,
  deliverConfirmedHandoff,
  redactFactoryHandoffText,
  transitionHandoff,
  type Handoff,
} from "#lib/factory-handoff.ts";
import {
  allowedTelegramUsers,
  isGroupChatType,
  isOwnerUserId,
  ownerFactoryGroupId,
} from "#lib/telegram-allowlist.ts";
import { redactTelegramBody } from "../lib/notice.ts";

// Keep each model-authored field on its own labeled line. In particular,
// embedded newlines and bidi overrides cannot rearrange the confirmation UI.
function field(value: string, max: number): string {
  const chars = Array.from(value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim());
  return chars.length > max ? chars.slice(0, max).join("") + "…" : chars.join("");
}

// Called in the trusted prepare process (also by the locked turn's parent).
// Do not import poller config here: its bot token belongs to a different process.
export async function sendFactoryHandoffPreview(
  dataDir: string,
  record: Handoff<"pending">,
  { env, ownerChatId, fetchImpl = fetch }: {
    env: NodeJS.ProcessEnv;
    ownerChatId: string;
    fetchImpl?: typeof fetch;
  },
): Promise<void> {
  const pinnedDm = /^[1-9]\d*$/u.test(ownerChatId) && env.IVA_USER_ID === ownerChatId;
  const ownerFactoryGroup = env.IVA_OWNER_FACTORY_GROUP === "1" &&
    ownerChatId === ownerFactoryGroupId(env);
  if (
    env.IVA_SCOPE_ROLE !== "owner" || env.IVA_SCOPE_ID !== "owner" ||
    !env.IVA_SCOPE_VAULT || env.IVA_SCOPE_VAULT !== env.ASSISTANT_VAULT_DIR ||
    env.IVA_CHAT_ID !== ownerChatId || (!pinnedDm && !ownerFactoryGroup) ||
    !isOwnerUserId(env.IVA_USER_ID, env, allowedTelegramUsers(env))
  )
    throw new Error("Pinned owner chat required");
  const botToken = env.TELEGRAM_BOT_TOKEN ?? "";
  const bot = /^([1-9]\d*):[\w-]+$/u.exec(botToken);
  if (!bot || (env.IVA_BOT_ID !== undefined && env.IVA_BOT_ID !== bot[1]))
    throw new Error("Invalid Telegram bot configuration");
  const { draft, token } = record;
  if (record.state !== "pending" || record.expiresAt <= Date.now() || !/^hf_[0-9a-f]{32}$/u.test(token))
    throw new Error("Handoff unavailable");

  const body = await redactTelegramBody({
    chat_id: ownerChatId,
    text: [
      "Proposed factory handoff",
      `Topic: #${field(draft.target_topic, 128)}`,
      `Kind: ${draft.kind}`,
      `Title: ${field(draft.title, 180)}`,
      `Summary: ${field(draft.summary, 420)}`,
      `Body: ${field(redactFactoryHandoffText(draft.body), 80)}`,
      `SHA-256: ${record.payloadSha256}`,
    ].join("\n"),
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [[
      { text: "Confirm Send", callback_data: `hf:confirm:${token}` },
      { text: "Cancel", callback_data: `hf:cancel:${token}` },
    ]] },
  });
  try {
    const response = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok || response.redirected) throw new Error();
    const result = await response.json() as {
      ok?: boolean; result?: { message_id?: number; chat?: { id?: number; type?: string } };
    };
    const { message_id: id, chat } = result.result ?? {};
    const receiptChatType = ownerFactoryGroup ? isGroupChatType(chat?.type) : chat?.type === "private";
    if (
      result.ok !== true || id === undefined || !Number.isSafeInteger(id) || id <= 0 ||
      !receiptChatType || !Number.isSafeInteger(chat?.id) || String(chat?.id) !== ownerChatId
    ) throw new Error("Invalid preview receipt");
    await bindHandoffPreview(dataDir, token, ownerChatId, id);
  } catch {
    // Never reflect Telegram errors/URLs. An unbound card is not authority.
    throw new Error("Could not verify handoff preview delivery and binding; check the owner chat.");
  }
}

// Called only after poller admission of a human owner tapping in their own DM.
// Return text for an edit only if this exact card won the terminal transition.
export async function decideFactoryHandoff(
  dataDir: string, data: string, preview: { chatId: string; messageId: number },
): Promise<string | undefined> {
  const match = /^hf:(confirm|cancel):(hf_[0-9a-f]{32})$/u.exec(data);
  if (!match) return;
  const [, action, token] = match;
  if (action === "cancel") {
    await transitionHandoff(dataDir, token, "canceled", preview);
    return "Canceled";
  }
  const record = await transitionHandoff(dataDir, token, "confirmed", preview);
  try {
    await deliverConfirmedHandoff(record);
    return `Sent to #${field(record.draft.target_topic, 128)}`;
  } catch {
    return "Delivery uncertain. Check the factory before preparing another handoff.";
  }
}
