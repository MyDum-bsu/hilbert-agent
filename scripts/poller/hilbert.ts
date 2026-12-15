import {
  previewDigest,
  publishDigest,
  tickDigest,
} from "../../src/hilbert/digest-actions.ts";
import {
  extractTelegramCommand,
  hilbertEnabled,
} from "#lib/telegram-allowlist.ts";
import { redactNotice } from "#lib/outbox.ts";
import {
  tickStaffAlerts,
  type StaffAlertTickOptions,
} from "#lib/staff-alerts.ts";
import { toTelegramHtmlChunks } from "#lib/telegram-format.ts";
import { TELEGRAM_BUTTON_TAP_FIELD } from "#lib/telegram-parts.ts";
import { isRecord } from "../../packages/guards/index.ts";
import { ownerChat } from "../../packages/notification-chat/index.ts";
import type { TelegramQueueMessage } from "../lib/telegram-queue.ts";
import type { TelegramCall } from "../../src/hilbert/telegram.ts";
import {
  enqueueResearch,
  researchRunner,
} from "../../src/hilbert/research-jobs.ts";
import { ownerRoute, verifyRoute } from "../../src/hilbert/state.ts";
import { scheduleBridgeTask } from "./background.ts";
import { tg } from "./transport.ts";

type Reply = (
  chatId: number | undefined,
  text: string,
  threadId?: number,
) => Promise<unknown>;

export function directOwnerCommand(msg: TelegramQueueMessage) {
  if (
    msg.chat?.type !== "private" ||
    msg.from?.is_bot !== false ||
    !msg.text ||
    !msg.message_id ||
    !Number.isSafeInteger(msg.message_id) ||
    msg.message_id < 1 ||
    (msg.message_thread_id !== undefined &&
      (!Number.isSafeInteger(msg.message_thread_id) ||
        msg.message_thread_id < 1)) ||
    msg[TELEGRAM_BUTTON_TAP_FIELD] !== undefined ||
    msg.iva_parts !== undefined ||
    msg.iva_buffered !== undefined ||
    msg.via_bot !== undefined ||
    msg.quote !== undefined ||
    msg.external_reply !== undefined ||
    msg.is_automatic_forward === true ||
    Object.keys(msg).some((k) => k.startsWith("forward_"))
  )
    return null;
  if (
    Array.isArray(msg.entities) &&
    msg.entities.some(
      (e: unknown) =>
        typeof e === "object" &&
        e !== null &&
        "type" in e &&
        typeof e.type === "string" &&
        ["blockquote", "expandable_blockquote", "code", "pre"].includes(e.type),
    )
  )
    return null;
  try {
    return ownerRoute(
      String(msg.from.id),
      String(msg.chat.id),
      msg.message_thread_id ? String(msg.message_thread_id) : undefined,
    );
  } catch {
    return null;
  }
}

export async function hilbertCommand(msg: TelegramQueueMessage, reply: Reply) {
  const command = extractTelegramCommand(msg.text ?? "");
  if (!hilbertEnabled() || (command !== "/research" && command !== "/digest"))
    return false;
  const route = directOwnerCommand(msg);
  if (!route) return true;
  const respond = (text: string) => {
    verifyRoute(route);
    return reply(
      Number(route.chat),
      text,
      route.thread ? Number(route.thread) : undefined,
    );
  };
  if (command === "/digest") {
    const batch = "manual:" + route.user + ":" + msg.message_id;
    scheduleBridgeTask(batch, async () => {
      try {
        const { items } = await previewDigest(route);
        if (!items.length) {
          await respond("По твоему стеку пока нет подтверждённых изменений.");
          return;
        }
        await publishDigest(route, batch, items, tg);
      } catch {
        await respond(
          "Не удалось собрать радар. Проверь доступ к Second Brain.",
        );
      }
    });
    return true;
  }
  const topic = msg
    .text!.replace(/^\s*\S+\s*/u, "")
    .trim()
    .replace(/\s+/gu, " ");
  let response =
    "После /research нужна тема для открытого поиска. Например, /research проверка цитат в RAG.";
  if (topic) {
    try {
      const job = await enqueueResearch(
        route,
        topic,
        "message:" + msg.message_id,
      );
      if (job.duplicate) return true;
      response =
        "Взял в работу. Пришлю разбор сюда, можно продолжать разговор.";
    } catch {
      response =
        "Не удалось поставить исследование в очередь. Проверь длину темы и убери личные данные.";
    }
  }
  await respond(response);
  return true;
}

export async function tickHilbertStaffAlerts(
  tgCall: TelegramCall,
  options: Omit<StaffAlertTickOptions, "send"> = {},
) {
  const env = options.env ?? process.env;
  return tickStaffAlerts({
    ...options,
    env,
    send: async (text) => {
      const chat = ownerChat(env);
      if (!chat) return false;
      const chunks = toTelegramHtmlChunks(redactNotice(text));
      if (chunks.length === 0) return false;
      for (const html of chunks) {
        const res = await tgCall("sendMessage", {
          chat_id: chat,
          parse_mode: "HTML",
          text: html,
          link_preview_options: { is_disabled: true },
        });
        if (!isRecord(res) || res.ok !== true) return false;
      }
      return true;
    },
  });
}

// Starts only after the uid-global Telegram lease has been acquired. The
// independent timer also sees jobs created by the other process during long polling.
export function startHilbertWorkers() {
  const run = researchRunner({ tg });
  const tick = () =>
    scheduleBridgeTask("hilbert-research", run, {
      logImpl: () => console.error("Research worker unavailable"),
    });
  const digest = () =>
    scheduleBridgeTask(
      "hilbert-owner-digest",
      async () => {
        await tickDigest(tg);
      },
      {
        logImpl: () => console.error("Owner digest unavailable"),
      },
    );
  const staffAlerts = () =>
    scheduleBridgeTask(
      "hilbert-staff-alerts",
      async () => {
        await tickHilbertStaffAlerts(tg);
      },
      {
        logImpl: () => console.error("Staff alerts unavailable"),
      },
    );
  digest();
  setInterval(digest, 60_000).unref();
  staffAlerts();
  setInterval(staffAlerts, 60_000).unref();
  tick();
  return setInterval(tick, 1500).unref();
}
