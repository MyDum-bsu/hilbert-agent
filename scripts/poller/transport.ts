/* eslint-disable @typescript-eslint/no-base-to-string -- Telegram payload fields retain source-compatible permissive coercion. */
import { execFile } from "node:child_process";
import { screenPayload } from "../lib/telegram-buttons.ts";
import { redactTelegramBody } from "../lib/notice.ts";
import { API, CONFIGURED_BOT_USERNAME, TOKEN, log } from "./config.ts";
import {
  isGroupChatType,
  ownerFactoryGroupId,
} from "#lib/telegram-allowlist.ts";
import type { TelegramQueueMessage } from "../lib/telegram-queue.ts";
import {
  ownBotUsername,
  mayTargetUsername,
} from "#lib/telegram-bot-identity.ts";
import { serviceManager } from "../lib/service-manager.ts";
import { runLaunchd } from "../lib/launchd.ts";

type TelegramResponse = {
  ok?: unknown;
  description?: unknown;
  result?: unknown;
};
type Reader = {
  read: () => Promise<{ done: boolean; value?: Uint8Array }>;
  cancel: () => Promise<unknown>;
};
type StreamBody = { getReader: () => Reader };
type ErrorLike = {
  message?: unknown;
  code?: unknown;
  cause?: { code?: unknown; message?: unknown };
};

const errorMessage = (error: unknown) => {
  const err = error as ErrorLike | null | undefined;
  const base = typeof err?.message === "string" ? err.message : String(error);
  const causeCode =
    typeof err?.cause?.code === "string"
      ? err.cause.code
      : typeof err?.code === "string"
        ? err.code
        : "";
  const causeMsg =
    typeof err?.cause?.message === "string" ? err.cause.message : "";
  if (causeCode && !base.includes(causeCode)) {
    return `${base} (${causeCode})`;
  }
  if (causeMsg && !base.includes(causeMsg)) {
    return `${base} (${causeMsg})`;
  }
  return base;
};

// Every Bot API call carries a deadline — a hung response must never stall the single polling loop.
// The default suits normal calls; getUpdates overrides it to sit above its own long-poll window.
//
// This is the bridge's only way of speaking to Telegram — every menu screen, wizard, status
// edit and reply passes through it — so the outbound Gate stands here and not in the views
// above it. A screen carrying runtime data (a spawned command's output, an error text) is
// therefore gated by construction, including one written tomorrow. The rule, and the static
// strings exempt from it, live in agent/lib/outbox.ts.
async function tg(
  method: string,
  body: unknown,
  { timeoutMs = 30_000, token }: { timeoutMs?: number; token?: string } = {},
): Promise<unknown> {
  const base = token ? `https://api.telegram.org/bot${token}` : API;
  // Long-polling getUpdates must not reuse a keep-alive TCP socket across polls:
  // upstream/NAT idle drops (~5 min) leave reused sockets half-open and stall the Bridge
  // until AbortSignal.timeout fires. Closing after each getUpdates keeps every socket
  // younger than a single poll window while interactive replies keep HTTP keep-alive.
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(method === "getUpdates" ? { Connection: "close" } : {}),
  };
  const res = await fetch(`${base}/${method}`, {
    method: "POST",
    headers,
    body: JSON.stringify(await redactTelegramBody(body ?? {})),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res.json();
}

export function resolveBotUsername() {
  return CONFIGURED_BOT_USERNAME ?? ownBotUsername(() => tg("getMe", {}));
}

export function groupMentionUsername(
  msg?: TelegramQueueMessage,
  groups?: ReadonlySet<string>,
) {
  if (CONFIGURED_BOT_USERNAME) return CONFIGURED_BOT_USERNAME;
  const chatId = String(msg?.chat?.id ?? "");
  if (
    !TOKEN ||
    !msg?.from?.id ||
    msg.from.is_bot ||
    !isGroupChatType(msg.chat?.type) ||
    (groups && !groups.has(chatId) && chatId !== ownerFactoryGroupId())
  )
    return undefined;
  const parts = Array.isArray(msg.iva_parts) ? msg.iva_parts : [msg];
  return parts.some((part) =>
    mayTargetUsername(part?.text ?? part?.caption ?? ""),
  )
    ? resolveBotUsername()
    : undefined;
}

// Read a web ReadableStream as UTF-8 text with a HARD cap: it stops and cancels the stream the moment
// the running total exceeds maxBytes, so an oversized (or size-unknown) body is never fully buffered.
// The caller passes an already time-bounded body (see downloadTelegramFile) so a hung socket mid-read
// aborts the read too. Returns null on over-size or a read error. Pure — unit-tested off the network.
export async function readCappedStream(body: unknown, maxBytes: number) {
  if (!body || typeof (body as StreamBody).getReader !== "function")
    return null;
  const reader = (body as StreamBody).getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) return null;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString("utf8");
}

// Download a Telegram file's bytes as UTF-8 text (getFile → file download), hard-capped at maxBytes and
// deadline-bounded at every step (getFile call, the download connection, and the streamed read — a size
// cap alone doesn't save the loop from a stalled socket). Returns null on any failure or over-size.
async function downloadTelegramFile(
  fileId: string,
  maxBytes: number,
  { token }: { token?: string } = {},
) {
  try {
    const info = await tg(
      "getFile",
      { file_id: fileId },
      { timeoutMs: 10_000, token },
    );
    const filePath = (info as TelegramResponse | null)?.result as
      { file_path?: unknown } | undefined;
    const path = filePath?.file_path;
    if (!path) return null;
    const effectiveToken = token ?? TOKEN;
    const res = await fetch(
      `https://api.telegram.org/file/bot${effectiveToken}/${String(path)}`,
      {
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!res.ok) return null;
    // Cheap early reject when the server declares an over-size body; the stream reader below is the
    // hard cap regardless (a missing or lying Content-Length can't get past it).
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) return null;
    return await readCappedStream(res.body, maxBytes);
  } catch {
    return null;
  }
}
async function reply(
  chatId: number | string,
  text: string,
  {
    silent = false,
    token,
    threadId,
  }: { silent?: boolean; token?: string; threadId?: number } = {},
) {
  try {
    const data = (await tg(
      "sendMessage",
      {
        chat_id: chatId,
        text,
        ...(threadId === undefined ? {} : { message_thread_id: threadId }),
        ...(silent ? { disable_notification: true } : {}),
      },
      { token },
    )) as TelegramResponse;
    if (!data.ok)
      throw new Error(String(data.description || "sendMessage failed"));
    return data.result;
  } catch (error) {
    log("reply failed:", errorMessage(error));
    return null;
  }
}

// Правка rich-экрана моста: кнопки теперь живут в самом markdown, поэтому клавиатуры
// (четвёртого параметра) у этой функции нет вовсе. reply() рядом остаётся обычным
// sendMessage: голый текст без кнопок не обязан быть rich-сообщением.
async function edit(
  chatId: number | string,
  messageId: number,
  markdown: string,
  { token }: { token?: string } = {},
) {
  try {
    const data = (await tg(
      "editMessageText",
      {
        chat_id: chatId,
        message_id: messageId,
        ...screenPayload(markdown),
      },
      { token },
    )) as TelegramResponse;
    if (!data.ok)
      throw new Error(String(data.description || "editMessageText failed"));
    return data.result;
  } catch (error) {
    if (!/message is not modified/i.test(String(errorMessage(error))))
      log("edit failed:", errorMessage(error));
    return null;
  }
}

const sc = (...args: string[]) =>
  new Promise<boolean>((resolve) =>
    serviceManager() === "launchd"
      ? resolve(runLaunchd(args).code === 0)
      : execFile("systemctl", ["--user", ...args], (err) => resolve(!err)),
  );

export { tg, downloadTelegramFile, reply, edit, sc };
