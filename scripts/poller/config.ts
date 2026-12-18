import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveOwnerUserId } from "#lib/hilbert-scope.ts";
import { TELEGRAM_ACCEPTANCE_ROUTE } from "#lib/telegram-acceptance-wire.ts";
import { TELEGRAM_CANCEL_ROUTE } from "#lib/telegram-cancel-route.ts";
import {
  dataDirSetting,
  resolveDataDir,
} from "../../packages/data-dir/index.ts";
import {
  configuredTelegramBots,
  type TelegramBotConfig,
} from "../../packages/telegram-bots/index.ts";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const NODE = process.execPath;

export const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
export const BOT_USER_ID = /^(\d+):/.exec(TOKEN ?? "")?.[1] ?? null;
export const BOT_USERNAME = process.env.TELEGRAM_BOT_USERNAME ?? "my_bot";
export const SECRET = process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN;
export const PORT = process.env.IVA_PORT ?? "8723";
export const HOST = (
  process.env.ASSISTANT_HOST ?? `http://127.0.0.1:${PORT}`
).replace(/\/$/, "");
export const DATA_DIR_RAW = dataDirSetting(process.env.ASSISTANT_DATA_DIR);
export const DATA_DIR = resolveDataDir(ROOT, DATA_DIR_RAW);
// Pin reads and atomic wizard writes to the same file, independently of cwd.
export function resolvePollerEnvPath(env: NodeJS.ProcessEnv = process.env, root = ROOT): string {
  return resolve(root, env.IVA_ENV_FILE?.trim() || ".env");
}
export const ENV_PATH = resolvePollerEnvPath();

export function resolveCoreServiceUnit(env: NodeJS.ProcessEnv = process.env): string {
  return env.HILBERT_ENABLED === "1" ? "hilbert-prod.service" : "iva.service";
}

export const DATA_DIR_ABS = DATA_DIR;
export const ROUTE = `${HOST}/eve/v1/telegram`;
export const ACCEPTANCE_ROUTE = `${HOST}${TELEGRAM_ACCEPTANCE_ROUTE}`;
export const RESET_ROUTE = `${ROUTE}/reset`;
export const CANCEL_ROUTE = `${HOST}${TELEGRAM_CANCEL_ROUTE}`;
export const API = `https://api.telegram.org/bot${TOKEN}`;
export const OFFSET_FILE = join(DATA_DIR, "telegram-offset.json");
export const OFFSETS_DIR = join(DATA_DIR, "telegram-offsets.d");
export const BOTS: readonly TelegramBotConfig[] = configuredTelegramBots(
  process.env,
);

/** Файл offset для конкретного бота: основной бот хранит legacy-путь без миграции. */
export function botOffsetFile(
  bot: Pick<TelegramBotConfig, "botId" | "isPrimary">,
  dataDir = DATA_DIR,
): string {
  if (bot.isPrimary || !bot.botId) return join(dataDir, "telegram-offset.json");
  return join(dataDir, "telegram-offsets.d", `${bot.botId}.json`);
}

// Acceptance returns 204 only after the turn starts. Ninety seconds is deliberately
// generous so no legitimate start should hit the deadline, while a wedged eve cannot
// block the bridge's single polling loop forever.
const configuredDirectAcceptanceTimeoutMs = Number(
  process.env.TELEGRAM_DIRECT_ACCEPTANCE_TIMEOUT_MS,
);
export const DIRECT_ACCEPTANCE_TIMEOUT_MS =
  Number.isInteger(configuredDirectAcceptanceTimeoutMs) &&
  configuredDirectAcceptanceTimeoutMs > 0 &&
  configuredDirectAcceptanceTimeoutMs <= 4_294_967_295
    ? configuredDirectAcceptanceTimeoutMs
    : 90_000;
// Pause between updates of the SAME chat: we give eve time to park the turn and register
// the continuation hook, otherwise a burst starts a second run on the same token → HookConflictError.
export const SETTLE_MS = Number(process.env.TELEGRAM_POLL_SETTLE_MS ?? 1500);
export const UPDATE_JOB_TTL_MS = 6 * 60 * 60 * 1000;

// Trusted IDs — configured Telegram users. In Hilbert multi-user mode, ONLY the primary
// owner (OWNER_USER_ID or the first ID in TELEGRAM_ALLOWED_USER_IDS) may invoke poller
// admin commands (/restart, /model, /think, /menu, /update, HQ callbacks).
export const ALLOWED = new Set(
  (process.env.TELEGRAM_ALLOWED_USER_IDS ?? "")
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean),
);

export function isPollerOwner(id: string): boolean {
  if (!id) return false;
  const owner = resolveOwnerUserId(process.env);
  if (owner !== null) return id === owner;
  const firstAllowed = [...ALLOWED][0];
  return firstAllowed !== undefined && id === firstAllowed;
}

export function pollerOwnerSet(): Set<string> {
  const owner = resolveOwnerUserId(process.env);
  if (owner !== null) return new Set([owner]);
  const firstAllowed = [...ALLOWED][0];
  return firstAllowed !== undefined ? new Set([firstAllowed]) : new Set();
}

// LANG/t/HELP убраны: язык теперь динамический (getLang из i18n.ts, реагирует на
// data/settings.json без рестарта), /help генерится helpText() из общей таблицы COMMANDS.

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
export const log = (...args: unknown[]): void =>
  console.log(new Date().toISOString(), ...args);
