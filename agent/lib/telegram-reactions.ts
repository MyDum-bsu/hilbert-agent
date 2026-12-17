import type { TelegramHandle } from "eve/channels/telegram";

/** Shared by the channel, file downloads and the proactive Bot API transport. */
export function telegramApiBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  override?: string,
): string {
  return (
    override ??
    env.TELEGRAM_API_BASE_URL ??
    env.TG_SIM_API_URL ??
    "https://api.telegram.org"
  )
    .trim()
    .replace(/\/+$/u, "");
}

// https://core.telegram.org/bots/api#reactiontypeemoji — use the exact API
// strings, including ZWJ sequences, not the Unicode set of emoji glyphs.
export const TELEGRAM_STANDARD_REACTION_EMOJIS: ReadonlySet<string> = new Set(
  "❤ 👍 👎 🔥 🥰 👏 😁 🤔 🤯 😱 🤬 😢 🎉 🤩 🤮 💩 🙏 👌 🕊 🤡 🥱 🥴 😍 🐳 ❤‍🔥 🌚 🌭 💯 🤣 ⚡ 🍌 🏆 💔 🤨 😐 🍓 🍾 💋 🖕 😈 😴 😭 🤓 👻 👨‍💻 👀 🎃 🙈 😇 😨 🤝 ✍ 🤗 🫡 🎅 🎄 ☃ 💅 🤪 🗿 🆒 💘 🙉 🦄 😘 💊 🙊 😎 👾 🤷‍♂ 🤷 🤷‍♀ 😡".split(
    " ",
  ),
);

function standardEmoji(value: string | undefined, fallback: string): string {
  const emoji = value?.trim() ?? "";
  return TELEGRAM_STANDARD_REACTION_EMOJIS.has(emoji) ? emoji : fallback;
}

export function telegramReactionSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    enabled:
      env.HILBERT_ENABLED === "1" && env.HILBERT_STATUS_REACTIONS !== "0",
    start: standardEmoji(env.HILBERT_REACTION_START_EMOJI, "🔥"),
    done: standardEmoji(env.HILBERT_REACTION_DONE_EMOJI, "⚡"),
    ack: standardEmoji(env.HILBERT_REACTION_ACK_EMOJI, "👍"),
  };
}

export const REACTION_TIMEOUT_MS = 5_000;

type ReactionHandle = Pick<TelegramHandle, "chatId" | "request">;

function validMessageId(id: string): boolean {
  return /^[1-9]\d*$/u.test(id) && Number.isSafeInteger(Number(id));
}

/** Null removes the bot's reaction. Neither transport nor API errors fail a turn. */
export async function setTelegramReaction(
  tg: ReactionHandle,
  messageId: string,
  emoji: string | null,
  deadline = performance.now() + REACTION_TIMEOUT_MS,
): Promise<boolean> {
  const remaining = deadline - performance.now();
  if (
    remaining <= 0 ||
    !validMessageId(messageId) ||
    (emoji !== null && !TELEGRAM_STANDARD_REACTION_EMOJIS.has(emoji))
  )
    return false;
  let timer: NodeJS.Timeout | undefined;
  try {
    const response = await Promise.race([
      tg.request("setMessageReaction", {
        chat_id: tg.chatId,
        message_id: Number(messageId),
        reaction: emoji === null ? [] : [{ type: "emoji", emoji }],
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), remaining);
      }),
    ]);
    const body = response?.body as { ok?: unknown; result?: unknown } | null;
    return response?.ok === true && body?.ok === true && body.result !== false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

type Target = {
  chatKey: string;
  messageId: string;
  done: string;
  sessionId?: string;
  turnId?: string;
};

/** Correlate accepted messages to their own turns, never just the last chat message.
 * A queued owner message can arrive before the previous turn's terminal event. */
export class TelegramTurnReactions {
  readonly #targets = new Map<string, Target>();

  async accept(
    tg: ReactionHandle,
    chatKey: string,
    ingressId: string,
    messageId: string,
    settings: ReturnType<typeof telegramReactionSettings>,
  ): Promise<void> {
    if (!settings.enabled || !validMessageId(messageId)) return;
    this.#targets.set(ingressId, { chatKey, messageId, done: settings.done });
    await setTelegramReaction(tg, messageId, settings.start);
  }

  bind(
    chatKey: string,
    sessionId: string,
    turnId: string,
    messageId: unknown,
    ingressId?: string,
  ): void {
    let byMessage: Target | undefined;
    let byIngress: Target | undefined;
    for (const [id, target] of this.#targets) {
      if (target.sessionId === sessionId && target.turnId === turnId) return;
      if (target.chatKey !== chatKey || target.sessionId !== undefined)
        continue;
      if (target.messageId === messageId) byMessage = target;
      if (id === ingressId) byIngress = target;
    }
    // An HITL continuation can retain the previous message's auth.
    const target = byMessage ?? byIngress;
    if (!target) return;
    target.sessionId = sessionId;
    target.turnId = turnId;
  }

  async abandon(tg: ReactionHandle, ingressId: string): Promise<void> {
    const target = this.#targets.get(ingressId);
    if (!target) return;
    this.#targets.delete(ingressId);
    await setTelegramReaction(tg, target.messageId, null);
  }

  async finish(
    tg: ReactionHandle,
    sessionId: string,
    turnId?: string,
    completed = false,
  ): Promise<void> {
    for (const [id, target] of this.#targets) {
      if (
        target.sessionId !== sessionId ||
        (turnId !== undefined && target.turnId !== turnId)
      )
        continue;
      this.#targets.delete(id);
      const deadline = performance.now() + REACTION_TIMEOUT_MS;
      if (
        completed &&
        (await setTelegramReaction(tg, target.messageId, target.done, deadline))
      )
        continue;
      await setTelegramReaction(tg, target.messageId, null, deadline);
    }
  }
}
