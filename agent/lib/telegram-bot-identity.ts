// Shared by the poller and the inbound channel. Only their authenticated Bot API
// transports may supply getMe; update text is a lookup trigger, never an identity.
let identity: Promise<string> | undefined;

export function mayTargetUsername(text: string): boolean {
  return /(?:^|[^\p{L}\p{N}_]|^\s*\/\w+)@[A-Za-z0-9_]{5,32}(?![\p{L}\p{N}_])/u.test(
    text,
  );
}

export function ownBotUsername(getMe: () => Promise<unknown>): Promise<string> {
  identity ??= getMe()
    .then((response) => {
      const me = response as {
        ok?: boolean;
        result?: { id?: number; is_bot?: boolean; username?: string };
      } | null;
      const user = me?.result;
      const botId = /^(\d+):/u.exec(process.env.TELEGRAM_BOT_TOKEN ?? "")?.[1];
      if (
        me?.ok !== true ||
        user?.is_bot !== true ||
        !botId ||
        !Number.isSafeInteger(user.id) ||
        String(user.id) !== botId ||
        typeof user.username !== "string" ||
        !/^\w{5,32}$/u.test(user.username)
      ) {
        throw new Error("Cannot resolve Telegram bot username");
      }
      return user.username;
    })
    .catch((error: unknown) => {
      identity = undefined;
      throw error;
    });
  return identity;
}
