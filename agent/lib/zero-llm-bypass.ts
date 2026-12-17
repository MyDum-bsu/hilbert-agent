import { isDeepStrictEqual } from "node:util";
import { listBehaviorRules } from "./hilbert-behavior.ts";
import type { HilbertScope } from "./hilbert-scope.ts";
import { tr } from "./i18n.ts";
import type {
  TelegramInboundEffects,
  TelegramInboundMessage,
} from "./telegram-inbound.ts";
import {
  TELEGRAM_BOT_ID_FIELD,
  TELEGRAM_QUEUE_RECEIPT_FIELD,
} from "./telegram-parts.ts";

// A positive list also excludes future content types, old forward fields,
// synthetic button taps, buffered input, peer markers and malformed batches.
const PLAIN_FIELDS = new Set([
  "message_id",
  "message_thread_id",
  "date",
  "chat",
  "from",
  "text",
  "entities",
  "is_topic_message",
  "has_protected_content",
  "edit_date",
  TELEGRAM_BOT_ID_FIELD,
  TELEGRAM_QUEUE_RECEIPT_FIELD,
]);

const ACKS = new Set([
  "ок",
  "окей",
  "понял",
  "поняла",
  "понятно",
  "всё понятно",
  "все понятно",
  "ясно",
  "принято",
  "принял",
  "приняла",
  "хорошо",
  "спасибо",
  "спасибо большое",
  "большое спасибо",
  "спс",
  "благодарю",
  "отлично",
  "супер",
  "ок, спасибо",
  "ок спасибо",
  "понял, спасибо",
  "поняла, спасибо",
  "ok",
  "okay",
  "thanks",
  "thank you",
  "thanks a lot",
  "thx",
  "got it",
  "understood",
  "noted",
  "ok, thanks",
]);
const ACK_EMOJI = /(?:👍|👌|🙏|🤝|🫡|❤\uFE0F?|🔥|✅|🙌|💯)$/u;

export function isStandaloneAck(text: string): boolean {
  if (text.length > 24 || /[?？\r\n\uFEFF]/u.test(text)) return false;
  const value = text.trim().toLowerCase();
  const words = value.replace(ACK_EMOJI, "").trimEnd();
  return (
    (words === "" && value !== "") || ACKS.has(words.replace(/[!.]{1,3}$/u, ""))
  );
}

export function zeroLlmBypass(
  message: TelegramInboundMessage,
  effects: Pick<
    TelegramInboundEffects,
    "isChatConfirmedIdle" | "receivedDuringTurn" | "peerBotIds" | "botUsername"
  >,
): "ack" | "rules" | null {
  const { raw, text, from } = message;
  if (
    effects.isChatConfirmedIdle !== true ||
    effects.receivedDuringTurn ||
    message.chat.type !== "private" ||
    from?.isBot !== false ||
    effects.peerBotIds?.has(from.id) ||
    message.attachments.length !== 0 ||
    message.caption !== "" ||
    message.replyToMessage !== undefined ||
    raw.text !== text ||
    Object.keys(raw).some((key) => !PLAIN_FIELDS.has(key))
  )
    return null;
  // The adapter projects malformed is_bot values as false. Require a genuine
  // human sender on the wire, not just a false-ish projection.
  const sender = raw.from;
  if (
    sender !== undefined &&
    (!sender ||
      typeof sender !== "object" ||
      !("is_bot" in sender) ||
      sender.is_bot !== false ||
      !("id" in sender) ||
      String(sender.id) !== from.id)
  )
    return null;
  const noEntities =
    raw.entities === undefined ||
    (Array.isArray(raw.entities) && raw.entities.length === 0);
  const command = /^([ \t]*)\/rules(?:@([A-Za-z0-9_]+))?$/u.exec(text);
  if (!command) return noEntities && isStandaloneAck(text) ? "ack" : null;
  const [, leading, target] = command;
  if (target && target.toLowerCase() !== effects.botUsername?.toLowerCase())
    return null;
  if (noEntities) return "rules";
  const offset = leading.length;
  return isDeepStrictEqual(raw.entities, [
    { type: "bot_command", offset, length: text.length - offset },
  ])
    ? "rules"
    : null;
}

/** Only the rules file for the already authorized scope; never the system prompt. */
function localRulesText(scope: HilbertScope): string {
  try {
    const rules = listBehaviorRules(scope);
    return rules.length
      ? rules
          .map((rule) => `• ${rule}`)
          .join("\n")
          .slice(0, 4000)
      : tr("No rules yet.", "Правил пока нет.");
  } catch {
    return tr("Could not read the rules.", "Не удалось прочитать правила.");
  }
}

export async function sendLocalReply(
  kind: "ack" | "rules",
  scope: HilbertScope,
  effects: Pick<
    TelegramInboundEffects,
    "setReaction" | "ackEmoji" | "sendMessage"
  >,
): Promise<void> {
  if (kind === "rules") {
    await effects.sendMessage(localRulesText(scope));
    return;
  }
  try {
    if (await effects.setReaction?.(effects.ackEmoji ?? "👍")) return;
  } catch {
    // A rejected reaction still gets a local acknowledgement, not a turn.
  }
  await effects.sendMessage("Принято 👍");
}
