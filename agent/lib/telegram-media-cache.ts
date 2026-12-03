import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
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

/**
 * Абсолютный путь вложения по rel-пути из кэша. null — если путь уводит за пределы
 * `<vault>/attachments` или файла там нет. Единственное место, где rel-путь вложения
 * превращается в путь на диске: тем же резолвером ходит middleware провайдера.
 */
export function resolveAttachmentPath(
  rel: string,
  vaultDir = resolveVaultDir(process.cwd()),
): string | null {
  const attachments = resolve(vaultDir, "attachments");
  const target = resolve(vaultDir, rel);
  const inside = relative(attachments, target);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) return null;
  try {
    if (!existsSync(target) || !statSync(target).isFile()) return null;
    // Симлинк внутри attachments читается как обычный файл, поэтому границу проверяем
    // по РЕАЛЬНОМУ пути - так же поступает постовый путь (physical в scripts/cli/post.ts).
    // Наружу отдаём реальный путь: читать будут ровно проверенное.
    const root = realpathSync(attachments);
    const real = realpathSync(target);
    const insideReal = relative(root, real);
    if (!insideReal || insideReal.startsWith("..") || isAbsolute(insideReal))
      return null;
    return real;
  } catch (error) {
    console.error(
      `[telegram] не смог проверить вложение из кэша (${rel}): ${String(error)}`,
    );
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
