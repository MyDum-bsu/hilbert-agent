// User-initiated memory erasure (`/forget_me`):
//   - Non-owners (group participants / external users) can erase their own
//     isolated directory (`vault/users/<userId>/`) and ID-attributed entries
//     in `vault/daily/*.md`. Only confirmed owners may also erase exact-match
//     profile cards from the shared people directories.
//   - Owners' personal vault is protected by default and requires explicit
//     confirmation (`/forget_me confirm`); CORE.md, PERSONA.md, MOC.md, and
//     other users' files are never deleted.
import { randomUUID } from "node:crypto";
import {
  constants,
  fsyncSync,
  lstatSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  readRegularText,
  withDirectory,
  withRegularFile,
  withVaultDirectory,
} from "./scoped-vault-files.ts";
import { tr } from "./i18n.ts";

const SAFE_USER_ID_RE = /^\d{1,20}$/u;
const SAFE_USERNAME_RE = /^[A-Za-z0-9_]{1,32}$/u;
const DAILY_HEADER_RE = /^## ((?:[01]\d|2[0-3]):[0-5]\d)\s+(.+)$/u;

const IDENTIFIED_GROUP_TAG_RE = /^\[group:[^[\]\r\n]+#(\d{1,20})\]$/u;
const OBSERVATION_GENERATION_RE = /^observations\.jsonl(?:\.\d+)?$/u;

export type ForgetMeCommand = {
  readonly confirmed: boolean;
};

export function parseForgetMeCommand(text: string): ForgetMeCommand | null {
  const trimmed = text.trim();
  const match = /^\/forget_me(?:@[A-Za-z0-9_]+)?(?:\s+(?<arg>.+))?$/iu.exec(
    trimmed,
  );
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
  readonly vaultDir: string;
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
      readonly removedObservationFiles: number;
      readonly notice: string;
    };

function normalizeUsername(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().replace(/^@+/u, "");
  return SAFE_USERNAME_RE.test(cleaned) ? cleaned.toLowerCase() : "";
}

function matchesPersonFileName(
  fileName: string,
  safeUserId: string,
  usernameLower: string,
): boolean {
  const lower = fileName.toLowerCase();
  if (!lower.endsWith(".md")) return false;
  const stem = lower.slice(0, -3);
  return (
    stem === safeUserId || (usernameLower !== "" && stem === usernameLower)
  );
}

function inExistingDirectory<T>(
  vault: string,
  parts: string[],
  use: (dir: string, fd: number) => T,
): T | undefined {
  try {
    return withVaultDirectory(vault, parts, false, use);
  } catch (error) {
    if (
      ["ENOENT", "ENOTDIR", "ELOOP"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      return undefined;
    throw error;
  }
}

// Descend only through pinned directories. Unlinking a nested symlink removes
// the entry itself, not its target; never pass a mutable subtree to recursive rm.
function removeTree(path: string): void {
  withDirectory(path, (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      if (entry.isDirectory()) removeTree(child);
      else unlinkSync(child);
    }
  });
  rmdirSync(path);
}

function removeUserDirectory(vaultDir: string, safeUserId: string): boolean {
  return (
    inExistingDirectory(vaultDir, ["users"], (dir) => {
      removeTree(join(dir, safeUserId));
      return true;
    }) ?? false
  );
}

function removeMatchingPeopleCards(
  vaultDir: string,
  safeUserId: string,
  usernameLower: string,
): string[] {
  const removed: string[] = [];
  for (const parts of [["people"], ["cards", "people"]]) {
    inExistingDirectory(vaultDir, parts, (dir) => {
      for (const name of readdirSync(dir)) {
        if (!matchesPersonFileName(name, safeUserId, usernameLower)) continue;
        const fullPath = join(dir, name);
        try {
          if (!lstatSync(fullPath).isFile()) continue;
          unlinkSync(fullPath);
          removed.push(name);
        } catch {
          // Ignore race if file disappeared concurrently.
        }
      }
    });
  }
  return removed;
}

function headerBelongsToUser(rawTag: string, safeUserId: string): boolean {
  const tag = rawTag.trim();
  return (
    tag === `[user:${safeUserId}]` ||
    tag === `[group:user:${safeUserId}]` ||
    IDENTIFIED_GROUP_TAG_RE.exec(tag)?.[1] === safeUserId
  );
}

function scrubDailyFile(filePath: string, safeUserId: string): number {
  let raw: string;
  try {
    raw = readRegularText(filePath);
  } catch {
    return 0;
  }

  const lines = raw.replace(/\r\n?/gu, "\n").split("\n");
  const preamble: string[] = [];
  const blocks: Array<{
    readonly headerLine: string;
    readonly tag: string;
    readonly bodyLines: string[];
  }> = [];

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
    if (headerBelongsToUser(block.tag, safeUserId)) {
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
  // Keep both sides of the atomic rename relative to the open daily directory.
  // Resolving the descriptor path back to a pathname would lose that guarantee.
  const tmp = join(dirname(filePath), `.${randomUUID()}.tmp`);
  let created = false;
  try {
    withRegularFile(
      tmp,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      (fd) => {
        created = true;
        writeFileSync(fd, nextContent);
        fsyncSync(fd);
      },
    );
    renameSync(tmp, filePath);
    created = false;
  } finally {
    if (created) unlinkSync(tmp);
  }
  return removedEntries;
}

function scrubDailyDirectory(
  vaultDir: string,
  safeUserId: string,
): { readonly files: string[]; readonly entries: number } {
  return (
    inExistingDirectory(vaultDir, ["daily"], (dir, fd) =>
      scrubDays(dir, fd, safeUserId),
    ) ?? { files: [], entries: 0 }
  );
}

function scrubDays(dailyDir: string, dirFd: number, safeUserId: string) {
  const scrubbedFiles: string[] = [];
  let totalEntries = 0;
  for (const name of readdirSync(dailyDir).sort()) {
    if (!name.endsWith(".md")) continue;
    const fullPath = join(dailyDir, name);
    const removed = scrubDailyFile(fullPath, safeUserId);
    if (removed > 0) {
      scrubbedFiles.push(name);
      totalEntries += removed;
    }
  }

  if (totalEntries) fsyncSync(dirFd);
  return { files: scrubbedFiles, entries: totalEntries };
}

function removeObservationGenerations(vaultDir: string): number {
  try {
    return withDirectory(vaultDir, (dir, fd) => {
      let removed = 0;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!OBSERVATION_GENERATION_RE.test(entry.name) || entry.isDirectory())
          continue;
        try {
          unlinkSync(join(dir, entry.name));
          removed += 1;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      if (removed > 0) fsyncSync(fd);
      return removed;
    });
  } catch (error) {
    if (
      ["ENOENT", "ENOTDIR", "ELOOP"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      return 0;
    throw error;
  }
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

  const vaultDir = resolve(options.vaultDir);
  const removedUserDir = removeUserDirectory(vaultDir, safeUserId);
  const removedPeopleFiles = options.isOwner
    ? removeMatchingPeopleCards(
        vaultDir,
        safeUserId,
        normalizeUsername(options.username),
      )
    : [];
  const daily = scrubDailyDirectory(vaultDir, safeUserId);
  const removedObservationFiles = removeObservationGenerations(vaultDir);

  const anythingRemoved =
    removedUserDir ||
    removedPeopleFiles.length > 0 ||
    daily.entries > 0 ||
    removedObservationFiles > 0;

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
  if (removedObservationFiles > 0) {
    summaryParts.push(
      tr(
        `working memory files: ${removedObservationFiles}`,
        `файлов рабочей памяти: ${removedObservationFiles}`,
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
    removedObservationFiles,
    notice,
  };
}
