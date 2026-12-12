import { constants } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  childPath,
  withRegularFile,
  withVaultDirectory,
} from "./scoped-vault-files.ts";
import {
  acquireLock,
  loadJsonStrict,
  releaseLock,
  saveJsonAtomic,
} from "./json-store.ts";
import { dataDir as configuredDataDir } from "./data-dir.ts";
import { resolveVaultDir } from "@iva/vault-dir";

export const TELEGRAM_MEDIA_CACHE_LIMIT = 500;

export type TelegramMediaCacheEntry = {
  path: string;
  vaultDir?: string;
  vision?: string;
  transcript?: string;
  at: number;
};

type TelegramMediaCache = Record<string, TelegramMediaCacheEntry>;

type CacheOptions = {
  dataDir?: string;
  vaultDir?: string;
  log?: (message: string) => void;
};

const cacheFile = (dataDir = configuredDataDir()) =>
  join(dataDir, "media-cache.json");

function isEntry(value: unknown): value is TelegramMediaCacheEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.path === "string" &&
    (entry.vaultDir === undefined || typeof entry.vaultDir === "string") &&
    Number.isFinite(entry.at) &&
    (entry.vision === undefined || typeof entry.vision === "string") &&
    (entry.transcript === undefined || typeof entry.transcript === "string")
  );
}

function normalizeCache(value: unknown): TelegramMediaCache {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, entry]) => key.length > 0 && isEntry(entry),
    ),
  );
}

async function loadCache(
  file: string,
  log: (message: string) => void,
): Promise<TelegramMediaCache> {
  try {
    return normalizeCache(await loadJsonStrict<unknown>(file, {}));
  } catch (error) {
    const message = String((error as Error).message ?? error);
    if (!message.includes("damaged (invalid JSON)")) throw error;
    log(`[telegram] повреждённый media-cache пересоздан: ${message}`);
    return {};
  }
}

// Revalidate at the point of use; a cache hit is metadata, not permission to
// reopen the pathname. Consumers of bytes should read this descriptor instead.
export function withAttachmentFile<T>(
  rel: string,
  vault: string,
  use: (fd: number) => T,
): T {
  const parts = rel.split(sep);
  const leaf = parts.pop();
  if (parts[0] !== "attachments" || !leaf)
    throw new Error("Invalid attachment path");
  return withVaultDirectory(vault, parts, false, (dir) =>
    withRegularFile(childPath(dir, leaf), constants.O_RDONLY, use),
  );
}

/**
 * Абсолютный путь вложения по rel-пути из кэша. null — если путь уводит за пределы
 * `<vault>/attachments` или файла там нет. Это проверка имени в данный момент,
 * не дескриптор для последующего чтения: для чтения используйте withAttachmentFile.
 */
export function resolveAttachmentPath(
  rel: string,
  vaultDir = resolveVaultDir(process.cwd()),
): string | null {
  try {
    return withAttachmentFile(rel, vaultDir, () => resolve(vaultDir, rel));
  } catch {
    return null;
  }
}

function resolvesToAttachment(
  entry: TelegramMediaCacheEntry,
  vaultDir: string,
): boolean {
  return resolveAttachmentPath(entry.path, vaultDir) !== null;
}

export async function getTelegramMediaCacheEntry(
  fileUniqueId: string,
  {
    dataDir = configuredDataDir(),
    vaultDir = resolveVaultDir(process.cwd()),
    log = console.error,
  }: CacheOptions = {},
): Promise<TelegramMediaCacheEntry | null> {
  if (!fileUniqueId) return null;
  const file = cacheFile(dataDir);
  const lock = `${file}.lock`;
  const token = await acquireLock(lock);
  try {
    const entry = (await loadCache(file, log))[fileUniqueId];
    return entry && resolvesToAttachment(entry, vaultDir) ? entry : null;
  } finally {
    releaseLock(lock, token);
  }
}

export async function saveTelegramMediaCacheEntry(
  fileUniqueId: string,
  entry: TelegramMediaCacheEntry,
  {
    dataDir = configuredDataDir(),
    log = console.error,
  }: Omit<CacheOptions, "vaultDir"> = {},
): Promise<void> {
  if (!fileUniqueId || !isEntry(entry)) return;
  const file = cacheFile(dataDir);
  const lock = `${file}.lock`;
  const token = await acquireLock(lock);
  try {
    const current = await loadCache(file, log);
    const bounded = Object.entries({ ...current, [fileUniqueId]: entry })
      .sort(([, left], [, right]) => right.at - left.at)
      .slice(0, TELEGRAM_MEDIA_CACHE_LIMIT);
    await saveJsonAtomic(file, Object.fromEntries(bounded));
  } finally {
    releaseLock(lock, token);
  }
}
