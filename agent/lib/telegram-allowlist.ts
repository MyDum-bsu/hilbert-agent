import { readAccessRegistry } from "./access-registry.ts";
import { resolveDataDir } from "./data-dir.ts";

// Owner IDs come from installation configuration. Guest grants and group overrides
// come from the current registry, never from a cached snapshot or a guest env list.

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

type Env = Readonly<Record<string, string | undefined>>;

export function allowedTelegramGuests(env: Env = process.env): ReadonlySet<string> {
  const { guests } = readAccessRegistry(resolveDataDir(process.cwd(), env.ASSISTANT_DATA_DIR));
  return new Set(Object.keys(guests).filter(id => guests[id].status === "approved"));
}

export function allowedTelegramGroups(env: Env = process.env): ReadonlySet<string> {
  const { groups } = readAccessRegistry(resolveDataDir(process.cwd(), env.ASSISTANT_DATA_DIR));
  const allowed = new Set([...parseIdSet(env.TELEGRAM_ALLOWED_GROUP_IDS)].filter(id => /^-[1-9]\d*$/u.test(id)));
  for (const [id, row] of Object.entries(groups)) {
    if (row.status === "approved") allowed.add(id);
    else allowed.delete(id);
  }
  return allowed;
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
  const id = String(chatId);
  return /^-[1-9]\d*$/u.test(id) && groups.has(id);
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
  readonly allowedGuests?: ReadonlySet<string>;
  readonly allowedGroups?: ReadonlySet<string>;
}): TelegramAccessDecision {
  if (options.isBot === true) {
    return { allowed: false, isOwner: false, isAllowedGroup: false };
  }
  const userId = String(options.userId ?? "");
  if (!/^[1-9]\d*$/u.test(userId)) {
    return { allowed: false, isOwner: false, isAllowedGroup: false };
  }
  if (options.chatType === "private") {
    const isOwner = (options.allowedUsers ?? allowedTelegramUsers()).has(userId);
    const allowed = isOwner || (options.allowedGuests ?? allowedTelegramGuests()).has(userId);
    return { allowed, isOwner, isAllowedGroup: false };
  }
  const inGroup = isGroupChatType(options.chatType) &&
    isTelegramGroupAllowed(options.chatType, options.chatId, options.allowedGroups);
  return { allowed: inGroup, isOwner: false, isAllowedGroup: inGroup };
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

export function isOwnerOnlyTelegramCommand(text: string, chatType = "group"): boolean {
  return text.trimStart().startsWith("/") && !isNonOwnerCommandAllowed(text, chatType);
}
