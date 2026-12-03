// User-initiated memory erasure (`/forget_me`):
//   - Non-owners (group participants / external users) can erase their own
//     isolated directory (`vault/users/<userId>/`), matching person card(s)
//     (`vault/people/*<username>*` / `vault/cards/people/*<username>*`), and
//     their entries in `vault/daily/*.md` without touching anyone else's data.
//   - Owners' personal vault is protected by default and requires explicit
//     confirmation (`/forget_me confirm`); CORE.md, PERSONA.md, MOC.md, and
//     other users' files are never deleted.
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { resolveVaultDir } from "@iva/vault-dir";
import { writeFileAtomicSync } from "./fs-atomic.ts";
import { tr } from "./i18n.ts";

const SAFE_USER_ID_RE = /^\d{1,20}$/u;
const SAFE_USERNAME_RE = /^[A-Za-z0-9_]{1,32}$/u;
const DAILY_HEADER_RE = /^## ((?:[01]\d|2[0-3]):[0-5]\d)\s+(.+)$/u;

const OWNER_PRIVATE_DAILY_TAGS = new Set([
  "[text]",
  "[queued]",
  "[photo]",
  "[voice]",
  "[audio]",
  "[video]",
  "[video_note]",
  "[document]",
  "[sticker]",
  "[animation]",
  "[location]",
  "[contact]",
  "[poll]",
]);

export type ForgetMeCommand = {
  readonly confirmed: boolean;
};

export function parseForgetMeCommand(text: string): ForgetMeCommand | null {
  const trimmed = text.trim();
  const match =
    /^\/forget_me(?:@[A-Za-z0-9_]+)?(?:\s+(?<arg>.+))?$/iu.exec(trimmed);
  if (!match) return null;
  const arg = (match.groups?.arg ?? "").trim().toLowerCase();
  const confirmed = arg === "confirm" || arg === "подтверждаю";
  return { confirmed };
}

export type EraseUserMemoryOptions = {
  readonly userId: string | number | undefined;
  readonly username?: string;
  readonly displayName?: string;
  readonly isOwner: boolean;
  readonly confirmed: boolean;
  readonly vaultDir?: string;
};

export type EraseUserMemoryResult =
  | {
      readonly status: "confirmation_required";
      readonly notice: string;
    }
  | {
      readonly status: "invalid_user";
      readonly notice: string;
    }
  | {
      readonly status: "erased";
      readonly removedUserDir: boolean;
      readonly removedPeopleFiles: readonly string[];
      readonly scrubbedDailyFiles: readonly string[];
      readonly scrubbedDailyEntries: number;
      readonly notice: string;
    };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(targetPath);
  return (
    resolvedTarget !== resolvedBase &&
    resolvedTarget.startsWith(`${resolvedBase}${sep}`)
  );
}

function normalizeUsername(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().replace(/^@+/u, "");
  return SAFE_USERNAME_RE.test(cleaned) ? cleaned.toLowerCase() : "";
}

function normalizeDisplayName(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[[\]\r\n\t]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 40)
    .toLowerCase();
}

function matchesPersonFileName(
  fileName: string,
  safeUserId: string,
  usernameLower: string,
): boolean {
  const lower = fileName.toLowerCase();
  if (!lower.endsWith(".md")) return false;
  const stem = lower.slice(0, -3);
  if (!stem) return false;

  // Match exact or non-digit-bounded numeric user ID
  if (
    new RegExp(`(?<!\\d)${escapeRegExp(safeUserId)}(?!\\d)`, "u").test(stem)
  ) {
    return true;
  }

  if (!usernameLower) return false;
  if (stem === usernameLower || stem === `@${usernameLower}`) return true;

  const escaped = escapeRegExp(usernameLower);
  if (
    new RegExp(`(?:^|[-_.\\s@])${escaped}(?:[-_.\\s]|$)`, "u").test(stem)
  ) {
    return true;
  }
  // Longer usernames (>= 4 chars) also support *<username>* substring matches.
  return usernameLower.length >= 4 && stem.includes(usernameLower);
}

function removeUserDirectory(vaultDir: string, safeUserId: string): boolean {
  const usersDir = join(vaultDir, "users");
  const targetDir = join(usersDir, safeUserId);
  if (!isInsideDir(usersDir, targetDir) || !existsSync(targetDir)) {
    return false;
  }
  const stat = lstatSync(targetDir);
  if (stat.isSymbolicLink()) return false;
  rmSync(targetDir, { recursive: true, force: true });
  return true;
}

function removeMatchingPeopleCards(
  vaultDir: string,
  safeUserId: string,
  usernameLower: string,
): string[] {
  const removed: string[] = [];
  const candidateDirs = [
    join(vaultDir, "people"),
    join(vaultDir, "cards", "people"),
  ];

  for (const dir of candidateDirs) {
    if (!existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!matchesPersonFileName(name, safeUserId, usernameLower)) continue;
      const fullPath = join(dir, name);
      if (!isInsideDir(dir, fullPath)) continue;
      try {
        const stat = lstatSync(fullPath);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        unlinkSync(fullPath);
        removed.push(basename(fullPath));
      } catch {
        // Ignore race if file disappeared concurrently.
      }
    }
  }
  return removed;
}

function headerBelongsToUser(
  rawTag: string,
  safeUserId: string,
  usernameLower: string,
  displayNameLower: string,
  includeOwnerPrivateEntries: boolean,
): boolean {
  const tag = rawTag.trim();
  const tagLower = tag.toLowerCase();

  if (
    tagLower === `[user:${safeUserId}]` ||
    tagLower === `[group:user:${safeUserId}]`
  ) {
    return true;
  }
  if (
    usernameLower &&
    (tagLower === `[group:@${usernameLower}]` ||
      tagLower === `[@${usernameLower}]`)
  ) {
    return true;
  }
  if (
    displayNameLower &&
    tagLower === `[group:${displayNameLower}]`
  ) {
    return true;
  }
  if (includeOwnerPrivateEntries && OWNER_PRIVATE_DAILY_TAGS.has(tagLower)) {
    return true;
  }
  return false;
}

function scrubDailyFile(
  filePath: string,
  safeUserId: string,
  usernameLower: string,
  displayNameLower: string,
  includeOwnerPrivateEntries: boolean,
): number {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return 0;
  }

  const lines = raw.replace(/\r\n?/gu, "\n").split("\n");
  const preamble: string[] = [];
  const blocks: Array<{ readonly headerLine: string; readonly tag: string; readonly bodyLines: string[] }> = [];

  for (const line of lines) {
    const match = DAILY_HEADER_RE.exec(line);
    if (match) {
      blocks.push({ headerLine: line, tag: match[2], bodyLines: [] });
      continue;
    }
    if (blocks.length === 0) {
      preamble.push(line);
    } else {
      blocks[blocks.length - 1].bodyLines.push(line);
    }
  }

  let removedEntries = 0;
  const keptBlocks: typeof blocks = [];
  for (const block of blocks) {
    if (
      headerBelongsToUser(
        block.tag,
        safeUserId,
        usernameLower,
        displayNameLower,
        includeOwnerPrivateEntries,
      )
    ) {
      removedEntries += 1;
    } else {
      keptBlocks.push(block);
    }
  }

  if (removedEntries === 0) return 0;

  const outLines: string[] = [];
  const trimmedPreamble = preamble.join("\n").trimEnd();
  if (trimmedPreamble.length > 0) {
    outLines.push(trimmedPreamble);
  }
  for (const block of keptBlocks) {
    const blockText = [block.headerLine, ...block.bodyLines]
      .join("\n")
      .trimEnd();
    if (blockText.length > 0) {
      outLines.push("", blockText);
    }
  }
  const nextContent =
    outLines.length > 0 ? `${outLines.join("\n").replace(/^\n+/u, "")}\n` : "";
  writeFileAtomicSync(filePath, nextContent, { mode: 0o600 });
  return removedEntries;
}

function scrubDailyDirectory(
  vaultDir: string,
  safeUserId: string,
  usernameLower: string,
  displayNameLower: string,
  includeOwnerPrivateEntries: boolean,
): { readonly files: string[]; readonly entries: number } {
  const dailyDir = join(vaultDir, "daily");
  if (!existsSync(dailyDir)) return { files: [], entries: 0 };

  let names: string[];
  try {
    names = readdirSync(dailyDir).sort();
  } catch {
    return { files: [], entries: 0 };
  }

  const scrubbedFiles: string[] = [];
  let totalEntries = 0;
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    const fullPath = join(dailyDir, name);
    if (!isInsideDir(dailyDir, fullPath)) continue;
    try {
      const stat = lstatSync(fullPath);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    const removed = scrubDailyFile(
      fullPath,
      safeUserId,
      usernameLower,
      displayNameLower,
      includeOwnerPrivateEntries,
    );
    if (removed > 0) {
      scrubbedFiles.push(name);
      totalEntries += removed;
    }
  }

  return { files: scrubbedFiles, entries: totalEntries };
}

/**
 * Erases a user's own entries from the active Vault while preserving all other
 * users' data and protecting the owner's personal vault behind explicit confirmation.
 */
export function eraseUserMemory(
  options: EraseUserMemoryOptions,
): EraseUserMemoryResult {
  const safeUserId =
    options.userId !== undefined && options.userId !== null
      ? String(options.userId).trim()
      : "";
  if (!SAFE_USER_ID_RE.test(safeUserId)) {
    return {
      status: "invalid_user",
      notice: tr(
        "Could not verify your Telegram user ID for /forget_me.",
        "Не удалось подтвердить твой Telegram ID для /forget_me.",
      ),
    };
  }

  if (options.isOwner && !options.confirmed) {
    return {
      status: "confirmation_required",
      notice: tr(
        "This is your owner personal vault. To erase your daily entries and profile files, send: /forget_me confirm (CORE.md and PERSONA.md will stay intact).",
        "Это твой личный vault владельца — для защиты от случайного удаления подтверди командой: /forget_me confirm (CORE.md и PERSONA.md останутся нетронутыми).",
      ),
    };
  }

  const vaultDir = resolve(options.vaultDir ?? resolveVaultDir(process.cwd()));
  const usernameLower = normalizeUsername(options.username);
  const displayNameLower = normalizeDisplayName(options.displayName);

  const removedUserDir = removeUserDirectory(vaultDir, safeUserId);
  const removedPeopleFiles = removeMatchingPeopleCards(
    vaultDir,
    safeUserId,
    usernameLower,
  );
  const daily = scrubDailyDirectory(
    vaultDir,
    safeUserId,
    usernameLower,
    displayNameLower,
    options.isOwner && options.confirmed,
  );

  const anythingRemoved =
    removedUserDir ||
    removedPeopleFiles.length > 0 ||
    daily.entries > 0;

  const summaryParts: string[] = [];
  if (removedUserDir) {
    summaryParts.push(tr("user folder", "папка пользователя"));
  }
  if (removedPeopleFiles.length > 0) {
    summaryParts.push(
      tr(
        `profile cards: ${removedPeopleFiles.length}`,
        `карточек профиля: ${removedPeopleFiles.length}`,
      ),
    );
  }
  if (daily.entries > 0) {
    summaryParts.push(
      tr(
        `daily entries: ${daily.entries} (files: ${daily.files.length})`,
        `записей в дневнике: ${daily.entries} (файлов: ${daily.files.length})`,
      ),
    );
  }

  const notice = anythingRemoved
    ? tr(
        `Done — erased your data (${summaryParts.join(", ")}).`,
        `Готово — удалил твои данные (${summaryParts.join(", ")}).`,
      )
    : tr(
        "Done — no stored entries for your account were found in memory.",
        "Готово — сохранённых записей о тебе в памяти не найдено.",
      );

  return {
    status: "erased",
    removedUserDir,
    removedPeopleFiles,
    scrubbedDailyFiles: daily.files,
    scrubbedDailyEntries: daily.entries,
    notice,
  };
}
