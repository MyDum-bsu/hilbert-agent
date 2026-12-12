import { isRecord } from "../../packages/guards/index.ts";
import { redactNotice } from "../../agent/lib/outbox.ts";
import { citationUrl } from "./search.ts";
import { verifyRoute, type Recipient } from "./state.ts";

// Only literal text leaves this renderer. Data cannot introduce an HTML tag,
// a callback, an entity boundary or an arbitrary target for a link.
export type Line = { text: string; bold?: boolean; url?: string };
export type Button = { text: string; callback_data: string };
export type TelegramCall = (
  method: string,
  body: Record<string, unknown>,
  options?: { timeoutMs?: number },
) => Promise<unknown>;

function escapeHtml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function plainText(text: string) {
  return redactNotice(text)
    .replace(/<\/?(?:b|i|em|strong|code|pre|u|s|a|span)(?:\s+[^>]*)?>/giu, "")
    .replace(
      /&(?:amp|lt|gt|quot|apos|#39);/gu,
      (entity) =>
        ({
          "&amp;": "&",
          "&lt;": "<",
          "&gt;": ">",
          "&quot;": '"',
          "&apos;": "'",
          "&#39;": "'",
        })[entity] ?? entity,
    )
    .replace(/[\p{Cf}\p{Cc}]/gu, (c) => (c === "\n" ? "\n" : " "))
    .trim();
}

export function htmlChunks(lines: readonly Line[], limit = 3900): string[] {
  if (!Number.isInteger(limit) || limit < 64 || limit > 4096)
    throw new Error("Invalid chunk size");
  const chunks: string[] = [];
  let chunk = "";
  function push(line: string) {
    if (!line) return;
    if (chunk.length + line.length + 1 > limit && chunk) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += (chunk ? "\n" : "") + line;
  }
  for (const line of lines) {
    const text = plainText(line.text);
    if (!text) continue;
    const url = citationUrl(line.url);
    let open = line.bold ? "<b>" : "",
      close = line.bold ? "</b>" : "";
    if (url && redactNotice(url) === url) {
      open = '<a href="' + escapeHtml(url) + '">';
      close = "</a>";
    }
    // A link and its href are indivisible. Never truncate a target.
    if (open.length + close.length + 8 > limit)
      throw new Error("Link exceeds chunk budget");
    let fragment = "";
    for (const point of text) {
      const escaped = escapeHtml(point);
      if (
        open.length + fragment.length + escaped.length + close.length >
        limit
      ) {
        push(open + fragment + close);
        fragment = "";
      }
      fragment += escaped;
    }
    if (fragment) push(open + fragment + close);
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

export async function post(
  tg: TelegramCall,
  route: Recipient,
  html: string,
  keyboard?: Button[][],
) {
  verifyRoute(route);
  if (!html || html.length > 4096) throw new Error("Invalid Telegram chunk");
  const reply = await tg("sendMessage", {
    chat_id: route.chat,
    ...(route.thread ? { message_thread_id: Number(route.thread) } : {}),
    parse_mode: "HTML",
    text: html,
    link_preview_options: { is_disabled: true },
    ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  });
  if (
    !isRecord(reply) ||
    reply.ok !== true ||
    !isRecord(reply.result) ||
    typeof reply.result.message_id !== "number" ||
    !Number.isSafeInteger(reply.result.message_id) ||
    reply.result.message_id <= 0
  )
    throw new Error("Telegram delivery failed");
  return reply.result.message_id;
}

export async function progress(
  tg: TelegramCall,
  route: Recipient,
  message: number | undefined,
  text: string,
) {
  verifyRoute(route);
  // Status edits are best effort, and never trigger a duplicate report.
  try {
    if (!message) return await post(tg, route, escapeHtml(text));
    await tg(
      "editMessageText",
      { chat_id: route.chat, message_id: message, text },
      { timeoutMs: 4000 },
    );
  } catch {
    /* A deleted status is not a revocation of the request. */
  }
  return message;
}
