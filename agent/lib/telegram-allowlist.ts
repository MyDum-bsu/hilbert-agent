import { readAccessRegistry } from "./access-registry.ts";
import { resolveDataDir } from "./data-dir.ts";

// Owner IDs come from installation configuration. Guest grants and group overrides
// come from the current registry, never from a cached snapshot or a guest env list.

export function hilbertEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  return env.IVA_LANDLOCK_SANDBOX === "1" || env.HILBERT_ENABLED === "1";
}

export function addressesBotByName(text: string): boolean {
  return /^\s*(?:Hilbert|Гильберт),/iu.test(text);
}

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
  const ids = parseIdSet(env.TELEGRAM_ALLOWED_USER_IDS);
  const pin = env.OWNER_USER_ID?.trim();
  return hilbertEnabled(env) && pin
    ? new Set(
        /^[1-9]\d*$/u.test(pin) && (!ids.size || ids.has(pin)) ? [pin] : [],
      )
    : ids;
}

type Env = Readonly<Record<string, string | undefined>>;

export function allowedTelegramGuests(
  env: Env = process.env,
): ReadonlySet<string> {
  const { guests } = readAccessRegistry(
    resolveDataDir(process.cwd(), env.ASSISTANT_DATA_DIR),
  );
  return new Set(
    Object.keys(guests).filter((id) => guests[id].status === "approved"),
  );
}

export function allowedTelegramGroups(
  env: Env = process.env,
): ReadonlySet<string> {
  const { groups } = readAccessRegistry(
    resolveDataDir(process.cwd(), env.ASSISTANT_DATA_DIR),
  );
  const allowed = new Set(
    [...parseIdSet(env.TELEGRAM_ALLOWED_GROUP_IDS)].filter((id) =>
      /^-[1-9]\d*$/u.test(id),
    ),
  );
  for (const [id, row] of Object.entries(groups)) {
    if (row.status === "approved") allowed.add(id);
    else allowed.delete(id);
  }
  return allowed;
}

export const OWNER_FACTORY_GROUP_MAX_MEMBERS = 4;

type OwnerFactoryEnv = Readonly<Record<string, string | undefined>>;

function positiveTelegramUserId(
  userId: string | number | undefined,
): string | null {
  if (
    typeof userId === "number" &&
    (!Number.isSafeInteger(userId) || userId <= 0)
  )
    return null;
  const id = String(userId ?? "").trim();
  return /^[1-9]\d*$/u.test(id) ? id : null;
}

export function ownerFactoryGroupId(
  env: OwnerFactoryEnv = process.env,
): string | null {
  const id = (env.OWNER_FACTORY_GROUP_ID ?? "").trim();
  return /^-[1-9]\d*$/u.test(id) ? id : null;
}

export type ProjectTopicBinding = {
  readonly threadId: string;
  readonly projectId: string;
};

const MAX_PROJECT_TOPICS = 64;
const PROJECT_TOPIC_THREAD_RE = /^[1-9]\d*$/u;
const PROJECT_TOPIC_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const FORBIDDEN_TOPIC_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function normalizePositiveThreadId(
  threadId: string | number | undefined,
): string | null {
  if (
    typeof threadId === "number" &&
    (!Number.isSafeInteger(threadId) || threadId <= 0)
  )
    return null;
  const raw = String(threadId ?? "").trim();
  if (!PROJECT_TOPIC_THREAD_RE.test(raw)) return null;
  const numeric = Number(raw);
  return Number.isSafeInteger(numeric) && String(numeric) === raw ? raw : null;
}

export function parseProjectTopicsStrict(
  raw: string | undefined,
): ReadonlyMap<string, string> {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return new Map();
  const result = new Map<string, string>();
  const addEntry = (rawThread: string, rawProject: unknown) => {
    const key = rawThread.trim();
    if (FORBIDDEN_TOPIC_KEYS.has(key))
      throw new Error("Invalid HILBERT_PROJECT_TOPICS key");
    const threadId = normalizePositiveThreadId(key);
    if (!threadId) throw new Error("Invalid HILBERT_PROJECT_TOPICS thread ID");
    if (typeof rawProject !== "string")
      throw new Error("Invalid HILBERT_PROJECT_TOPICS project ID");
    const projectId = rawProject.trim();
    if (!PROJECT_TOPIC_ID_RE.test(projectId))
      throw new Error("Invalid HILBERT_PROJECT_TOPICS project ID");
    if (result.has(threadId))
      throw new Error("Duplicate HILBERT_PROJECT_TOPICS thread ID");
    if (result.size >= MAX_PROJECT_TOPICS)
      throw new Error("Too many HILBERT_PROJECT_TOPICS entries");
    result.set(threadId, projectId);
  };

  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("Invalid HILBERT_PROJECT_TOPICS JSON");
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error("HILBERT_PROJECT_TOPICS JSON must be a plain object");
    }
    // Reject duplicate keys in the raw JSON object before accepting.
    const rawKeyMatches = [...trimmed.matchAll(/"([^"\\]+)"\s*:/gu)].map(
      (m) => m[1],
    );
    if (new Set(rawKeyMatches).size !== rawKeyMatches.length) {
      throw new Error("Duplicate key in HILBERT_PROJECT_TOPICS JSON");
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      addEntry(k, v);
    }
    return result;
  }

  if (trimmed.startsWith("[") || trimmed.startsWith('"')) {
    throw new Error("Invalid HILBERT_PROJECT_TOPICS format");
  }

  for (const part of trimmed.split(/[,;\n]+/u)) {
    const entry = part.trim();
    if (!entry) continue;
    const match = /^([^:=]+?)\s*[:=]\s*([^:=]+)$/u.exec(entry);
    if (!match) throw new Error("Invalid HILBERT_PROJECT_TOPICS CSV entry");
    addEntry(match[1], match[2]);
  }
  return result;
}

export function parseProjectTopics(
  raw: string | undefined,
): ReadonlyMap<string, string> {
  try {
    return parseProjectTopicsStrict(raw);
  } catch {
    return new Map();
  }
}

// Fail closed: project forum topics are active only when OWNER_FACTORY_GROUP_ID
// is validly pinned and HILBERT_PROJECT_TOPICS parses cleanly.
export function configuredProjectTopics(
  env: OwnerFactoryEnv = process.env,
): ReadonlyMap<string, string> {
  if (ownerFactoryGroupId(env) === null) return new Map();
  return parseProjectTopics(env.HILBERT_PROJECT_TOPICS);
}

export function resolveOwnerProjectTopic(options: {
  readonly chatType: string | undefined;
  readonly chatId: string | number | undefined;
  readonly userId: string | number | undefined;
  readonly messageThreadId: string | number | undefined;
  readonly isBot?: boolean;
  readonly env?: OwnerFactoryEnv;
  readonly allowedUsers?: ReadonlySet<string>;
}): ProjectTopicBinding | null {
  const env = options.env ?? process.env;
  if (!isOwnerFactoryGroupCandidate(options)) return null;
  const threadId = normalizePositiveThreadId(options.messageThreadId);
  if (!threadId) return null;
  const projectId = configuredProjectTopics(env).get(threadId);
  return projectId ? { threadId, projectId } : null;
}

export function isOwnerUserId(
  userId: string | number | undefined,
  env: OwnerFactoryEnv = process.env,
  allowedUsers: ReadonlySet<string> = allowedTelegramUsers(env),
): boolean {
  const id = positiveTelegramUserId(userId);
  if (!id) return false;
  const ownerPin = (env.OWNER_USER_ID ?? "").trim();
  if (ownerPin) {
    if (!/^[1-9]\d*$/u.test(ownerPin) || id !== ownerPin) return false;
  }
  if ((env.TELEGRAM_ALLOWED_USER_IDS ?? "").trim()) return allowedUsers.has(id);
  return ownerPin !== "" && id === ownerPin;
}

export function isOwnerFactoryGroupCandidate(options: {
  readonly chatType: string | undefined;
  readonly chatId: string | number | undefined;
  readonly userId: string | number | undefined;
  readonly isBot?: boolean;
  readonly env?: OwnerFactoryEnv;
  readonly allowedUsers?: ReadonlySet<string>;
}): boolean {
  const env = options.env ?? process.env;
  const factoryGroup = ownerFactoryGroupId(env);
  return (
    factoryGroup !== null &&
    isGroupChatType(options.chatType) &&
    options.chatId !== undefined &&
    String(options.chatId) === factoryGroup &&
    options.isBot !== true &&
    isOwnerUserId(
      options.userId,
      env,
      options.allowedUsers ?? allowedTelegramUsers(env),
    )
  );
}

const ownerFactoryMemberCounts = new Map<string, { expiresAt: number }>();

export function clearOwnerFactoryGroupMemberCountCache(): void {
  ownerFactoryMemberCounts.clear();
}

export async function isAuthorizedOwnerFactoryGroup(options: {
  readonly chatType: string | undefined;
  readonly chatId: string | number | undefined;
  readonly userId: string | number | undefined;
  readonly isBot?: boolean;
  readonly env?: OwnerFactoryEnv;
  readonly allowedUsers?: ReadonlySet<string>;
  readonly getChatMemberCount: (chatId: string) => unknown;
  readonly ttlMs?: number;
  readonly now?: () => number;
}): Promise<boolean> {
  if (!isOwnerFactoryGroupCandidate(options)) return false;
  const chatId = String(options.chatId);
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? 60_000;
  const cached = ownerFactoryMemberCounts.get(chatId);
  const started = now();
  if (cached) {
    if (ttlMs > 0 && started < cached.expiresAt) return true;
    ownerFactoryMemberCounts.delete(chatId);
  }
  let count: unknown;
  try {
    count = await options.getChatMemberCount(chatId);
  } catch {
    ownerFactoryMemberCounts.delete(chatId);
    return false;
  }
  if (
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > OWNER_FACTORY_GROUP_MAX_MEMBERS
  ) {
    ownerFactoryMemberCounts.delete(chatId);
    return false;
  }
  if (ttlMs > 0) {
    ownerFactoryMemberCounts.set(chatId, { expiresAt: now() + ttlMs });
  }
  return true;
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
  if (options.chatType === "private" && String(options.chatId) === userId) {
    const isOwner = isOwnerUserId(
      userId,
      process.env,
      options.allowedUsers ?? allowedTelegramUsers(),
    );
    const allowed =
      isOwner ||
      (process.env.IVA_LANDLOCK_SANDBOX === "1" &&
        (options.allowedGuests ?? allowedTelegramGuests()).has(userId));
    return { allowed, isOwner, isAllowedGroup: false };
  }
  const inGroup =
    process.env.IVA_LANDLOCK_SANDBOX === "1" &&
    isGroupChatType(options.chatType) &&
    isTelegramGroupAllowed(
      options.chatType,
      options.chatId,
      options.allowedGroups,
    );
  return { allowed: inGroup, isOwner: false, isAllowedGroup: inGroup };
}

export const NON_OWNER_ALLOWED_DM_COMMANDS: ReadonlySet<string> = new Set([
  "/start",
  "/help",
  "/forget_me",
]);
export const NON_OWNER_ALLOWED_GROUP_COMMANDS: ReadonlySet<string> = new Set([
  "/help",
  "/forget_me",
]);

export function extractTelegramCommand(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = /^\/(?<name>[A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s|$)/u.exec(
    trimmed,
  );
  if (!match?.groups?.name) return null;
  return `/${match.groups.name.toLowerCase()}`;
}

export function isNonOwnerCommandAllowed(
  text: string,
  chatType: string | undefined,
): boolean {
  const cmd = extractTelegramCommand(text);
  if (!cmd) return false;
  return chatType === "private"
    ? NON_OWNER_ALLOWED_DM_COMMANDS.has(cmd)
    : isGroupChatType(chatType) && NON_OWNER_ALLOWED_GROUP_COMMANDS.has(cmd);
}

export function isOwnerOnlyTelegramCommand(
  text: string,
  chatType = "group",
): boolean {
  return (
    text.trimStart().startsWith("/") &&
    !isNonOwnerCommandAllowed(text, chatType)
  );
}
