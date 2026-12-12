// Shared by the poller and the inbound channel. Only their authenticated Bot API
// transports may supply getMe; update text is a lookup trigger, never an identity.
let identity: { id: string; name: Promise<string> } | undefined;
function currentId() {
  return /^(\d+):/u.exec(process.env.TELEGRAM_BOT_TOKEN ?? "")?.[1];
}

export function mayTargetUsername(text: string): boolean {
  return /(?:^|[^\p{L}\p{N}_]|^\s*\/\w+)@[A-Za-z0-9_]{5,32}(?![\p{L}\p{N}_])/u.test(
    text,
  );
}

export function ownBotUsername(getMe: () => Promise<unknown>): Promise<string> {
  const botId = currentId();
  if (!botId)
    return Promise.reject(new Error("Cannot resolve Telegram bot username"));
  if (botId === identity?.id) return identity.name;
  const name = getMe()
    .then((response) => {
      const me = response as {
        ok?: boolean;
        result?: { id?: number; is_bot?: boolean; username?: string };
      } | null;
      const user = me?.result;

      if (
        me?.ok !== true ||
        user?.is_bot !== true ||
        currentId() !== botId ||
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
      if (identity?.name === name) identity = undefined;
      throw error;
    });
  identity = { id: botId, name };
  return name;
}
