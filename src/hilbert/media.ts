import { isRecord } from "../../packages/guards/index.ts";
import { deadline, readJson, type IO } from "./io.ts";
import { fingerprint, ownerRoute, verifyRoute } from "./state.ts";
import type { Invocation } from "./tools.ts";

export function mediaTurn(call: Invocation) {
  const { actor, scope, recheck } = call;
  const a = actor.attributes;
  if (
    scope.role !== "owner" ||
    typeof a?.message_id !== "string" ||
    !/^[1-9]\d{0,15}$/u.test(a.message_id) ||
    !Number.isSafeInteger(Number(a.message_id)) ||
    (a.message_thread_id !== undefined &&
      typeof a.message_thread_id !== "string")
  )
    throw new Error("Missing owner message");
  recheck();
  const route = ownerRoute(scope.userId, scope.chatId, a.message_thread_id);
  const conversation = fingerprint(
    route.bot,
    route.user,
    route.thread ?? "",
    route.epoch,
    scope.vault,
  );
  return {
    route,
    conversation,
    message: a.message_id,
    id: fingerprint(conversation, a.message_id),
    check() {
      recheck();
      verifyRoute(route);
    },
  };
}

// Media is addressed exclusively from the current Telegram principal. No
// provider response, tool argument or cached path ever supplies a bot token.
export async function telegramMedia(
  turn: ReturnType<typeof mediaTurn>,
  method: "sendPhoto" | "sendAnimation" | "setMessageReaction",
  fields: Record<string, string | File>,
  io: IO,
) {
  const token = (io.env ?? process.env).TELEGRAM_BOT_TOKEN;
  if (!token || /[\s/?#\\]/u.test(token))
    throw new Error("Telegram unavailable");
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  form.set("chat_id", turn.route.chat);
  if (method === "setMessageReaction") form.set("message_id", turn.message);
  else if (turn.route.thread) form.set("message_thread_id", turn.route.thread);
  turn.check();
  try {
    const reply = await readJson(
      await (io.fetchImpl ?? fetch)(
        `https://api.telegram.org/bot${token}/${method}`,
        {
          method: "POST",
          redirect: "error",
          body: form,
          signal: deadline(method === "sendPhoto" ? 30_000 : 5000, io.signal),
        },
      ),
      64 * 1024,
    );
    if (isRecord(reply) && reply.ok === true) {
      if (method === "setMessageReaction" && reply.result === true) return;
      if (
        method !== "setMessageReaction" &&
        isRecord(reply.result) &&
        typeof reply.result.message_id === "number" &&
        Number.isSafeInteger(reply.result.message_id) &&
        reply.result.message_id > 0
      )
        return reply.result.message_id;
    }
  } catch {
    // Even an HTTP exception can contain the token-bearing request URL.
  }
  throw new Error("Telegram media delivery failed");
}
