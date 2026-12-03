// БЕЗОПАСНОСТЬ: личные сообщения (DM) открыты ТОЛЬКО доверенным Telegram user ID из
// TELEGRAM_ALLOWED_USER_IDS (через запятую, fail-closed при пустом списке).
//
// Для выделенных групповых чатов (например, чат друзей) можно явно перечислить chat ID
// групп/супергрупп в TELEGRAM_ALLOWED_GROUP_IDS (через запятую, например `-1001234567890`).
// Инварианты групповой изоляции:
//   1. Личные чаты (private) ВСЕГДА проверяются строго по TELEGRAM_ALLOWED_USER_IDS.
//   2. В явно указанной группе (group/supergroup + chat.id ∈ TELEGRAM_ALLOWED_GROUP_IDS)
//      любой живой участник (не бот) может общаться с ботом при явном триггере
//      (@упоминание, ответ боту или безопасная /команда).
//   3. Админские команды (/model, /settings, /plugins, /auth, /reset, /update, /stop и т.д.)
//      ВСЕГДА доступны строго владельцам из TELEGRAM_ALLOWED_USER_IDS.
//   4. Не перечисленные группы строго игнорируются (fail-closed).
//
// Списки читаются на каждой проверке, а не один раз на загрузке модуля: правка окружения
// подхватывается сразу без устаревшего кэша.

function parseIdSet(raw: string | undefined): ReadonlySet<string> {
  return new Set(
    (raw ?? "")
      .split(/[,\s]+/u)
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function allowedTelegramUsers(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadonlySet<string> {
  return parseIdSet(env.TELEGRAM_ALLOWED_USER_IDS);
}

export function allowedTelegramGroups(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadonlySet<string> {
  return parseIdSet(env.TELEGRAM_ALLOWED_GROUP_IDS);
}

export function isGroupChatType(chatType: string | undefined): boolean {
  return chatType === "group" || chatType === "supergroup";
}

export function isTelegramGroupAllowed(
  chatType: string | undefined,
  chatId: string | number | undefined,
  groups: ReadonlySet<string> = allowedTelegramGroups(),
): boolean {
  if (!isGroupChatType(chatType) || chatId === undefined) return false;
  const id = String(chatId).trim();
  return id.length > 0 && groups.size > 0 && groups.has(id);
}

export type TelegramAccessDecision = {
  readonly allowed: boolean;
  readonly isOwner: boolean;
  readonly isAllowedGroup: boolean;
};

export function isTelegramAccessAllowed(options: {
  readonly userId: string | number | undefined;
  readonly isBot?: boolean;
  readonly chatType: string | undefined;
  readonly chatId: string | number | undefined;
  readonly allowedUsers?: ReadonlySet<string>;
  readonly allowedGroups?: ReadonlySet<string>;
}): TelegramAccessDecision {
  if (options.isBot === true) {
    return { allowed: false, isOwner: false, isAllowedGroup: false };
  }
  const userId =
    options.userId !== undefined ? String(options.userId).trim() : "";
  if (userId.length === 0) {
    return { allowed: false, isOwner: false, isAllowedGroup: false };
  }
  const users = options.allowedUsers ?? allowedTelegramUsers();
  const groups = options.allowedGroups ?? allowedTelegramGroups();
  const isOwner = users.size > 0 && users.has(userId);

  if (options.chatType === "private") {
    return { allowed: isOwner, isOwner, isAllowedGroup: false };
  }
  if (isGroupChatType(options.chatType)) {
    const chatId =
      options.chatId !== undefined ? String(options.chatId).trim() : "";
    const inGroupList =
      chatId.length > 0 && groups.size > 0 && groups.has(chatId);
    if (groups.size > 0) {
      // Explicit group allowlist configured: fail-closed for any unlisted group.
      return { allowed: inGroupList, isOwner, isAllowedGroup: inGroupList };
    }
    // Backwards-compatible single-owner mode when TELEGRAM_ALLOWED_GROUP_IDS is unset.
    return { allowed: isOwner, isOwner, isAllowedGroup: false };
  }
  return { allowed: false, isOwner, isAllowedGroup: false };
}

export const NON_OWNER_ALLOWED_DM_COMMANDS: ReadonlySet<string> =
  new Set(["/start", "/help", "/forget_me"]);
export const NON_OWNER_ALLOWED_GROUP_COMMANDS: ReadonlySet<string> =
  new Set(["/help", "/forget_me"]);

export function extractTelegramCommand(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = /^\/(?<name>[A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s|$)/u.exec(
    trimmed,
  );
  if (!match?.groups?.name) return null;
  return `/${match.groups.name.toLowerCase()}`;
}

export function isNonOwnerCommandAllowed(text: string, chatType: string | undefined): boolean {
  const cmd = extractTelegramCommand(text);
  if (!cmd) return false;
  return chatType === "private"
    ? NON_OWNER_ALLOWED_DM_COMMANDS.has(cmd)
    : isGroupChatType(chatType) && NON_OWNER_ALLOWED_GROUP_COMMANDS.has(cmd);
}

// The poller and busy queue currently admit non-owners only in groups.
export function isOwnerOnlyTelegramCommand(text: string, chatType = "group"): boolean {
  return text.trimStart().startsWith("/") && !isNonOwnerCommandAllowed(text, chatType);
}
