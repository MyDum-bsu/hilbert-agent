// Proactive Staff alerts for Hilbert: early Codex/AGY/Devin/Claude OAuth expiry
// warnings (<24h, <4h, <1h, expired) and Darkfactory (df3) mem-guard crit alerts.
//
// Security invariants:
// - Strictly read-only inspection of optional local OAuth files (`O_RDONLY | O_NOFOLLOW`),
//   extracting ONLY numeric expiry timestamps (`expires_at` / JWT `exp`). Raw tokens,
//   credentials, file paths, and parse diagnostics are NEVER logged, persisted, or sent.
// - Every external string from df3 (`account`, `host`, `detail`, `fix_hint`) and every
//   rendered Telegram alert passes strict secret redaction before output.
// - Cross-process async lock + atomic 0600 state file prevent duplicate alerts across
//   the Eve minute scheduler and the Telegram poller worker.

import { execFile } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import { authFilePath } from "./codex-auth.ts";
import { dataDir } from "./data-dir.ts";
import { fetchFactoryStatus } from "./factory-handoff.ts";
import {
  acquireFileLock,
  releaseFileLock,
  writeFileAtomicSync,
} from "./fs-atomic.ts";
import { scanAndRedactInboundSecrets } from "./inbound-secret-filter.ts";
import { scanOutbound } from "./security-gate.ts";
import { hilbertEnabled } from "./telegram-allowlist.ts";

export const STAFF_ALERTS_STATE_FILE = "staff-alerts-state.json";
export const STAFF_ALERTS_LOCK_FILE = "staff-alerts.lock";

export const AUTH_TIER_24H_MS = 24 * 60 * 60_000;
export const AUTH_TIER_4H_MS = 4 * 60 * 60_000;
export const AUTH_TIER_1H_MS = 1 * 60 * 60_000;
export const AUTH_EXPIRED_REPEAT_MS = 12 * 60 * 60_000;
export const AUTH_REFRESH_JUMP_MS = 60 * 60_000;
export const MEM_GUARD_COOLDOWN_MS = 30 * 60_000;

const MAX_LOCAL_AUTH_FILE_BYTES = 256 * 1024;
const MAX_DF3_SIGNAL_ITEMS = 32;
const STAFF_LOCK_TIMEOUT_MS = 2_000;
const STAFF_LOCK_STALE_MS = 60_000;

export type StaffAuthTier = "lt24h" | "lt4h" | "lt1h" | "expired";
export type StaffMemGuardLevel = "ok" | "warn" | "crit";
export type StaffAlertSource = "df3" | "local";

export type LocalAuthSource = {
  readonly provider: string;
  readonly path: string;
  readonly account?: string;
  readonly fixHint?: string;
};

export type AuthWarningSignal = {
  readonly key: string;
  readonly provider: string;
  readonly account?: string;
  readonly expiresAtMs: number;
  readonly remainingMs: number;
  readonly tier: StaffAuthTier | null;
  readonly source: StaffAlertSource;
  readonly fixHint?: string;
};

export type MemGuardSignal = {
  readonly key: string;
  readonly host: string;
  readonly level: StaffMemGuardLevel;
  readonly usedPct?: number;
  readonly availMb?: number;
  readonly totalMb?: number;
  readonly pausedSlots?: number;
  readonly detail?: string;
  readonly fixHint?: string;
};

export type StaffAuthAlertStateEntry = {
  readonly kind: "auth";
  readonly tier: StaffAuthTier;
  readonly expiresAtMs: number;
  readonly lastSentAt: number;
  readonly source: StaffAlertSource;
};

export type StaffMemGuardAlertStateEntry = {
  readonly kind: "mem-guard";
  readonly level: "crit";
  readonly lastSentAt: number;
};

export type StaffAlertStateEntry =
  StaffAuthAlertStateEntry | StaffMemGuardAlertStateEntry;

export type StaffAlertState = {
  readonly version: 1;
  readonly entries: Record<string, StaffAlertStateEntry>;
};

export type StaffAlertNotification =
  | {
      readonly key: string;
      readonly kind: "auth";
      readonly tier: StaffAuthTier;
      readonly signal: AuthWarningSignal & { readonly tier: StaffAuthTier };
      readonly text: string;
      readonly nextEntry: StaffAuthAlertStateEntry;
    }
  | {
      readonly key: string;
      readonly kind: "mem-guard";
      readonly level: "crit";
      readonly signal: MemGuardSignal & { readonly level: "crit" };
      readonly text: string;
      readonly nextEntry: StaffMemGuardAlertStateEntry;
    };

export type Df3StaffSignals = {
  readonly hasAuthWarningsField: boolean;
  readonly hasMemGuardsField: boolean;
  readonly authSignals: readonly AuthWarningSignal[];
  readonly memGuards: readonly MemGuardSignal[];
};

export type StaffAlertEvaluationInput = {
  readonly state: StaffAlertState;
  readonly now: number;
  readonly df3?: {
    readonly available: boolean;
    readonly hasAuthWarningsField: boolean;
    readonly hasMemGuardsField: boolean;
    readonly authSignals: readonly AuthWarningSignal[];
    readonly memGuards: readonly MemGuardSignal[];
  };
  readonly localAuthSignals?: readonly AuthWarningSignal[];
  readonly memGuardCooldownMs?: number;
  readonly expiredRepeatMs?: number;
};

export type StaffAlertEvaluationResult = {
  readonly notifications: readonly StaffAlertNotification[];
  readonly resetKeys: readonly string[];
  readonly nextState: StaffAlertState;
};

export type StaffAlertSummary = {
  readonly active_count: number;
  readonly auth_warnings: ReadonlyArray<{
    readonly provider: string;
    readonly account?: string;
    readonly tier: StaffAuthTier;
    readonly remaining_sec: number;
    readonly expires_at: string;
    readonly source: StaffAlertSource;
    readonly fix_hint: string;
  }>;
  readonly mem_guards: ReadonlyArray<{
    readonly host: string;
    readonly level: StaffMemGuardLevel;
    readonly used_pct?: number;
    readonly avail_mb?: number;
    readonly paused_slots?: number;
    readonly detail?: string;
    readonly fix_hint?: string;
  }>;
  readonly alerts: readonly string[];
};

export type StaffAlertTickOptions = {
  readonly dir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly status?: Record<string, unknown> | null;
  readonly fetchStatus?: () => Promise<Record<string, unknown>>;
  readonly localAuthSources?: readonly LocalAuthSource[];
  readonly send?: (text: string) => Promise<boolean>;
  readonly memGuardCooldownMs?: number;
  readonly expiredRepeatMs?: number;
};

export type StaffAlertTickResult = {
  readonly checked: boolean;
  readonly df3Available: boolean;
  readonly sent: number;
  readonly failed: number;
  readonly reset: number;
  readonly alerts: readonly string[];
};

const AUTH_TIER_RANK: Readonly<Record<StaffAuthTier, number>> = {
  lt24h: 1,
  lt4h: 2,
  lt1h: 3,
  expired: 4,
};

const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  codex: "codex",
  "openai-codex": "codex",
  chatgpt: "codex",
  openai: "codex",
  agy: "agy",
  antigravity: "agy",
  "google-antigravity": "agy",
  devin: "devin",
  claude: "claude",
  anthropic: "claude",
};

const PROVIDER_DISPLAY: Readonly<Record<string, string>> = {
  codex: "Codex",
  agy: "AGY (Antigravity)",
  devin: "Devin",
  claude: "Claude",
};

const EXPLICIT_EXPIRY_KEYS = [
  "expires_at",
  "expiresAt",
  "expiry_date",
  "expiryDate",
  "expiry",
  "refresh_expires_at",
  "refreshExpiresAt",
  "exp",
] as const;

const JWT_TOKEN_KEYS = [
  "access_token",
  "accessToken",
  "id_token",
  "idToken",
  "token",
] as const;

const NESTED_AUTH_CONTAINERS = [
  "tokens",
  "oauth",
  "auth",
  "claudeAiOauth",
  "session",
  "credentials",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function redactStaffAlertText(value: string): string {
  const inbound = scanAndRedactInboundSecrets(value).redactedText;
  return scanOutbound(inbound, true).text;
}

function sanitizeSingleLine(
  value: unknown,
  maxChars: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const redacted = redactStaffAlertText(value)
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!redacted) return undefined;
  return [...redacted].slice(0, maxChars).join("");
}

function normalizeSlug(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  return cleaned || fallback;
}

export function normalizeAuthProvider(raw: unknown): string | null {
  const clean = sanitizeSingleLine(raw, 48);
  if (!clean) return null;
  if (clean.includes("[REDACTED")) return null;
  const lowered = clean.toLowerCase();
  if (Object.hasOwn(PROVIDER_ALIASES, lowered)) {
    return PROVIDER_ALIASES[lowered];
  }
  const slug = normalizeSlug(lowered, "");
  return slug || null;
}

function providerLabel(provider: string): string {
  return Object.hasOwn(PROVIDER_DISPLAY, provider)
    ? PROVIDER_DISPLAY[provider]
    : provider;
}

export function defaultAuthFixHint(provider: string): string {
  if (provider === "codex") {
    return "обнови вход: `codex login` (или `iva login` для локальной сессии)";
  }
  if (provider === "agy") {
    return "обнови вход: `agy acp --login`";
  }
  if (provider === "devin") {
    return "обнови OAuth-сессию Devin на рабочем узле";
  }
  if (provider === "claude") {
    return "обнови вход: `claude auth login`";
  }
  return `обнови OAuth-сессию для ${providerLabel(provider)}`;
}

export function defaultMemGuardFixHint(host: string): string {
  const target = host === "factory" ? "узле фабрики" : host;
  return `проверь память на ${target} (\`free -h && ps aux --sort=-%mem | head -n 10\`) и разгрузи процессы`;
}

export function classifyAuthExpiryTier(
  remainingMs: number,
): StaffAuthTier | null {
  if (!Number.isFinite(remainingMs)) return null;
  if (remainingMs <= 0) return "expired";
  if (remainingMs < AUTH_TIER_1H_MS) return "lt1h";
  if (remainingMs < AUTH_TIER_4H_MS) return "lt4h";
  if (remainingMs < AUTH_TIER_24H_MS) return "lt24h";
  return null;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric) || numeric <= 0) return null;
      return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Decodes ONLY the numeric `exp` claim from a JWT in memory and returns epoch ms.
 * Never logs, stores, or returns the raw token string.
 */
export function parseJwtExpMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    );
    if (!isPlainObject(decoded)) return null;
    const exp = parseFiniteNumber(decoded.exp);
    if (exp === undefined || exp <= 0) return null;
    return exp < 1e12 ? Math.round(exp * 1000) : Math.round(exp);
  } catch {
    return null;
  }
}

function extractExpiryFromObject(obj: Record<string, unknown>): number | null {
  const containers: Record<string, unknown>[] = [obj];
  for (const nestedKey of NESTED_AUTH_CONTAINERS) {
    const nested = obj[nestedKey];
    if (isPlainObject(nested)) containers.push(nested);
  }

  for (const container of containers) {
    for (const key of EXPLICIT_EXPIRY_KEYS) {
      const ts = parseTimestampMs(container[key]);
      if (ts !== null) return ts;
    }
  }

  for (const container of containers) {
    for (const key of JWT_TOKEN_KEYS) {
      const raw = container[key];
      if (typeof raw === "string") {
        const expMs = parseJwtExpMs(raw);
        if (expMs !== null) return expMs;
      }
    }
  }

  return null;
}

/**
 * Strictly read-only local OAuth metadata reader (`O_RDONLY | O_NOFOLLOW`).
 * Extracts ONLY the expiry epoch in ms (`expires_at` or JWT `exp`) and immediately
 * discards file contents. Never throws or surfaces paths/tokens.
 */
export function readLocalOAuthExpiryMs(filePath: string): number | null {
  let fd: number | undefined;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const st = fstatSync(fd);
    if (!st.isFile() || st.size < 2 || st.size > MAX_LOCAL_AUTH_FILE_BYTES) {
      return null;
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset !== st.size) return null;
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(buf),
    );
    if (!isPlainObject(parsed)) return null;
    return extractExpiryFromObject(parsed);
  } catch {
    // Never propagate fs/JSON errors: they can include paths or token excerpts.
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close errors */
      }
    }
  }
}

function authAlertKey(provider: string, account?: string): string {
  if (!account) return `auth:${provider}`;
  return `auth:${provider}:${normalizeSlug(account, "default")}`;
}

function memGuardAlertKey(host: string): string {
  return `mem-guard:${normalizeSlug(host, "factory")}`;
}

export function resolveLocalAuthSources(
  dir: string = dataDir(),
  env: NodeJS.ProcessEnv = process.env,
): LocalAuthSource[] {
  if (env.HILBERT_STAFF_ALERT_LOCAL_AUTH === "0") return [];
  const byProvider = new Map<string, LocalAuthSource>();

  const rawMap = env.HILBERT_STAFF_ALERT_AUTH_PATHS?.trim();
  if (rawMap) {
    if (rawMap.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(rawMap);
        if (isPlainObject(parsed)) {
          for (const [rawProvider, rawPath] of Object.entries(parsed)) {
            const provider = normalizeAuthProvider(rawProvider);
            if (provider && typeof rawPath === "string" && rawPath.trim()) {
              byProvider.set(provider, { provider, path: rawPath.trim() });
            }
          }
        }
      } catch {
        /* ignore malformed env config */
      }
    } else {
      for (const entry of rawMap.split(",")) {
        const eq = entry.indexOf("=");
        if (eq <= 0) continue;
        const provider = normalizeAuthProvider(entry.slice(0, eq));
        const path = entry.slice(eq + 1).trim();
        if (provider && path) {
          byProvider.set(provider, { provider, path });
        }
      }
    }
  }

  const envFiles: ReadonlyArray<readonly [string, string | undefined]> = [
    ["codex", env.HILBERT_STAFF_ALERT_CODEX_AUTH_FILE],
    ["agy", env.HILBERT_STAFF_ALERT_AGY_AUTH_FILE],
    ["devin", env.HILBERT_STAFF_ALERT_DEVIN_AUTH_FILE],
    ["claude", env.HILBERT_STAFF_ALERT_CLAUDE_AUTH_FILE],
  ];
  for (const [provider, rawPath] of envFiles) {
    const trimmed = rawPath?.trim();
    if (trimmed) {
      byProvider.set(provider, { provider, path: trimmed });
    }
  }

  if (!byProvider.has("codex")) {
    byProvider.set("codex", {
      provider: "codex",
      path: authFilePath(dir),
    });
  }

  return [...byProvider.values()];
}

export function inspectLocalAuthExpiries(
  options: {
    readonly dir?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly now?: number;
    readonly sources?: readonly LocalAuthSource[];
  } = {},
): AuthWarningSignal[] {
  const now = options.now ?? Date.now();
  const sources =
    options.sources ?? resolveLocalAuthSources(options.dir, options.env);
  const results: AuthWarningSignal[] = [];

  for (const source of sources) {
    const provider = normalizeAuthProvider(source.provider);
    if (!provider) continue;
    const expiresAtMs = readLocalOAuthExpiryMs(source.path);
    if (expiresAtMs === null) continue;
    const account = sanitizeSingleLine(source.account, 64);
    const fixHint = sanitizeSingleLine(source.fixHint, 200);
    const remainingMs = expiresAtMs - now;
    results.push({
      key: authAlertKey(provider, account),
      provider,
      ...(account ? { account } : {}),
      expiresAtMs,
      remainingMs,
      tier: classifyAuthExpiryTier(remainingMs),
      source: "local",
      ...(fixHint ? { fixHint } : {}),
    });
  }

  return results;
}

function parseMemGuardLevel(
  item: Record<string, unknown>,
): StaffMemGuardLevel | null {
  if (item.critical === true || item.crit === true) return "crit";
  const raw =
    item.level ?? item.severity ?? item.state ?? item.status ?? undefined;
  if (typeof raw !== "string") return null;
  const lowered = raw.trim().toLowerCase();
  if (
    lowered === "crit" ||
    lowered === "critical" ||
    lowered === "emergency" ||
    lowered === "fatal" ||
    lowered === "oom"
  ) {
    return "crit";
  }
  if (lowered === "warn" || lowered === "warning" || lowered === "elevated") {
    return "warn";
  }
  if (lowered === "ok" || lowered === "normal" || lowered === "healthy") {
    return "ok";
  }
  return null;
}

export function parseDf3StaffSignals(
  status: Record<string, unknown> | null | undefined,
  now: number = Date.now(),
): Df3StaffSignals {
  if (!isPlainObject(status)) {
    return {
      hasAuthWarningsField: false,
      hasMemGuardsField: false,
      authSignals: [],
      memGuards: [],
    };
  }

  const hasAuthWarningsField = Array.isArray(status.auth_warnings);
  const hasMemGuardsField = Array.isArray(status.mem_guards);
  const authSignals: AuthWarningSignal[] = [];
  const memGuards: MemGuardSignal[] = [];

  if (hasAuthWarningsField) {
    for (const rawItem of (status.auth_warnings as unknown[]).slice(
      0,
      MAX_DF3_SIGNAL_ITEMS,
    )) {
      if (!isPlainObject(rawItem)) continue;
      const provider = normalizeAuthProvider(
        rawItem.provider ?? rawItem.service ?? rawItem.name ?? rawItem.kind,
      );
      if (!provider) continue;
      const account = sanitizeSingleLine(
        rawItem.account ?? rawItem.profile ?? rawItem.host ?? rawItem.label,
        64,
      );
      const fixHint = sanitizeSingleLine(
        rawItem.fix_hint ?? rawItem.fixHint ?? rawItem.hint ?? rawItem.action,
        200,
      );
      const statusText =
        typeof (rawItem.status ?? rawItem.level ?? rawItem.severity) ===
        "string"
          ? String(rawItem.status ?? rawItem.level ?? rawItem.severity)
              .trim()
              .toLowerCase()
          : "";

      let expiresAtMs =
        parseTimestampMs(
          rawItem.expires_at ??
            rawItem.expiresAt ??
            rawItem.expiry_date ??
            rawItem.expiryDate ??
            rawItem.expiry ??
            rawItem.exp,
        ) ?? null;
      let remainingMs: number | null =
        expiresAtMs !== null ? expiresAtMs - now : null;

      if (remainingMs === null) {
        const remMs = parseFiniteNumber(
          rawItem.remaining_ms ?? rawItem.remainingMs,
        );
        if (remMs !== undefined) {
          remainingMs = remMs;
          expiresAtMs = now + remMs;
        } else {
          const remSec = parseFiniteNumber(
            rawItem.remaining_sec ??
              rawItem.remaining_seconds ??
              rawItem.remainingSeconds ??
              rawItem.expires_in ??
              rawItem.expiresIn ??
              rawItem.ttl_sec ??
              rawItem.ttl_seconds,
          );
          if (remSec !== undefined) {
            remainingMs = remSec * 1000;
            expiresAtMs = now + remainingMs;
          }
        }
      }

      if (remainingMs === null) {
        if (statusText === "expired") {
          remainingMs = 0;
          expiresAtMs = now;
        } else if (statusText === "ok" || statusText === "healthy") {
          remainingMs = AUTH_TIER_24H_MS + 60_000;
          expiresAtMs = now + remainingMs;
        } else {
          continue;
        }
      }

      const tier =
        (statusText === "ok" || statusText === "healthy") &&
        remainingMs >= AUTH_TIER_24H_MS
          ? null
          : classifyAuthExpiryTier(remainingMs);

      authSignals.push({
        key: authAlertKey(provider, account),
        provider,
        ...(account ? { account } : {}),
        expiresAtMs: expiresAtMs ?? now + remainingMs,
        remainingMs,
        tier,
        source: "df3",
        ...(fixHint ? { fixHint } : {}),
      });
    }
  }

  if (hasMemGuardsField) {
    for (const rawItem of (status.mem_guards as unknown[]).slice(
      0,
      MAX_DF3_SIGNAL_ITEMS,
    )) {
      if (!isPlainObject(rawItem)) continue;
      const level = parseMemGuardLevel(rawItem);
      if (level === null) continue;
      const host =
        sanitizeSingleLine(
          rawItem.host ??
            rawItem.node ??
            rawItem.worker ??
            rawItem.target ??
            rawItem.machine,
          64,
        ) ?? "factory";
      const usedPct = parseFiniteNumber(
        rawItem.used_pct ??
          rawItem.usedPct ??
          rawItem.used_percent ??
          rawItem.mem_pct ??
          rawItem.ram_pct ??
          rawItem.percent,
      );
      const availMb = parseFiniteNumber(
        rawItem.avail_mb ??
          rawItem.availMb ??
          rawItem.available_mb ??
          rawItem.free_mb ??
          rawItem.freeMb,
      );
      const totalMb = parseFiniteNumber(rawItem.total_mb ?? rawItem.totalMb);
      const pausedSlotsRaw = parseFiniteNumber(
        rawItem.paused_slots ?? rawItem.pausedSlots,
      );
      const pausedSlots =
        pausedSlotsRaw !== undefined &&
        Number.isInteger(pausedSlotsRaw) &&
        pausedSlotsRaw >= 0
          ? pausedSlotsRaw
          : undefined;
      const detail = sanitizeSingleLine(
        rawItem.detail ??
          rawItem.reason ??
          rawItem.message ??
          rawItem.action_taken ??
          rawItem.actionTaken,
        200,
      );
      const fixHint = sanitizeSingleLine(
        rawItem.fix_hint ?? rawItem.fixHint ?? rawItem.hint,
        200,
      );

      memGuards.push({
        key: memGuardAlertKey(host),
        host,
        level,
        ...(usedPct !== undefined && usedPct >= 0 && usedPct <= 100
          ? { usedPct }
          : {}),
        ...(availMb !== undefined && availMb >= 0 ? { availMb } : {}),
        ...(totalMb !== undefined && totalMb > 0 ? { totalMb } : {}),
        ...(pausedSlots !== undefined ? { pausedSlots } : {}),
        ...(detail ? { detail } : {}),
        ...(fixHint ? { fixHint } : {}),
      });
    }
  }

  return {
    hasAuthWarningsField,
    hasMemGuardsField,
    authSignals,
    memGuards,
  };
}

export function formatRussianDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 мин";
  if (ms < 60_000) return "< 1 мин";
  const totalMinutes = Math.round(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes} мин`;
  if (minutes === 0) return `${hours} ч`;
  return `${hours} ч ${minutes} мин`;
}

export function formatAuthExpiryAlert(
  signal: AuthWarningSignal & { readonly tier: StaffAuthTier },
): string {
  const name = providerLabel(signal.provider);
  const scope = signal.account ? ` (${signal.account})` : "";
  const duration = formatRussianDuration(signal.remainingMs);
  const hint = signal.fixHint ?? defaultAuthFixHint(signal.provider);

  let header: string;
  let contextLine: string;
  if (signal.tier === "expired") {
    header = `Гильберт · Штаб [истёк]: доступ ${name}${scope} уже истёк.`;
    contextLine =
      "Я зафиксировал протухшую сессию — задачи фабрики и фоновые прогоны могут встать.";
  } else if (signal.tier === "lt1h") {
    header = `Гильберт · Штаб [критично]: доступ ${name}${scope} истечёт через ${duration}.`;
    contextLine =
      "Я предупреждаю срочно: до окончания OAuth-сессии меньше часа.";
  } else if (signal.tier === "lt4h") {
    header = `Гильберт · Штаб [срочно]: доступ ${name}${scope} истечёт через ${duration}.`;
    contextLine =
      "Я заранее проверил срок — лучше обновить доступ до остановки слотов.";
  } else {
    header = `Гильберт · Штаб: доступ ${name}${scope} истечёт через ${duration}.`;
    contextLine = "Я заранее предупреждаю, чтобы фабрика не встала на паузу.";
  }

  const fixLine = `Что сделать: ${hint.replace(/\.+$/u, "")}.`;
  return redactStaffAlertText([header, contextLine, fixLine].join("\n"));
}

export function formatMemGuardAlert(signal: MemGuardSignal): string {
  const target = signal.host === "factory" ? "узле фабрики" : signal.host;
  const metrics: string[] = [];
  if (signal.usedPct !== undefined) {
    const pct = Number.isInteger(signal.usedPct)
      ? String(signal.usedPct)
      : signal.usedPct.toFixed(1);
    metrics.push(`RAM ${pct}%`);
  }
  if (signal.availMb !== undefined) {
    metrics.push(`свободно ${Math.round(signal.availMb)} МБ`);
  }
  if (signal.pausedSlots !== undefined && signal.pausedSlots > 0) {
    metrics.push(`слотов на паузе: ${signal.pausedSlots}`);
  }
  const metricsSuffix = metrics.length > 0 ? ` (${metrics.join(", ")})` : "";
  const header = `Гильберт · Штаб [mem-guard CRIT]: на ${target} критическая нехватка памяти${metricsSuffix}.`;
  const contextLine = signal.detail
    ? `Я зафиксировал срабатывание mem-guard: ${signal.detail.replace(/\.+$/u, "")}.`
    : "Я зафиксировал срабатывание mem-guard — фабрика может поставить слоты на паузу или получить OOM.";
  const hint = signal.fixHint ?? defaultMemGuardFixHint(signal.host);
  const fixLine = `Что сделать: ${hint.replace(/\.+$/u, "")}.`;
  return redactStaffAlertText([header, contextLine, fixLine].join("\n"));
}

export function emptyStaffAlertState(): StaffAlertState {
  return { version: 1, entries: {} };
}

function isValidTier(value: unknown): value is StaffAuthTier {
  return (
    value === "lt24h" ||
    value === "lt4h" ||
    value === "lt1h" ||
    value === "expired"
  );
}

export function readStaffAlertState(dir: string): StaffAlertState {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(dir, STAFF_ALERTS_STATE_FILE), "utf8"),
    );
    if (!isPlainObject(parsed) || !isPlainObject(parsed.entries)) {
      return emptyStaffAlertState();
    }
    const entries: Record<string, StaffAlertStateEntry> = {};
    for (const [key, raw] of Object.entries(parsed.entries)) {
      if (!/^(?:auth|mem-guard):[a-z0-9._:-]{1,96}$/u.test(key)) continue;
      if (!isPlainObject(raw)) continue;
      const lastSentAt = raw.lastSentAt;
      if (typeof lastSentAt !== "number" || !Number.isFinite(lastSentAt)) {
        continue;
      }
      if (
        raw.kind === "auth" &&
        isValidTier(raw.tier) &&
        typeof raw.expiresAtMs === "number" &&
        Number.isFinite(raw.expiresAtMs) &&
        (raw.source === "df3" || raw.source === "local")
      ) {
        entries[key] = {
          kind: "auth",
          tier: raw.tier,
          expiresAtMs: raw.expiresAtMs,
          lastSentAt,
          source: raw.source,
        };
      } else if (raw.kind === "mem-guard" && raw.level === "crit") {
        entries[key] = {
          kind: "mem-guard",
          level: "crit",
          lastSentAt,
        };
      }
    }
    return { version: 1, entries };
  } catch {
    // Missing or corrupt state fails open so urgent alerts are never silenced.
    return emptyStaffAlertState();
  }
}

export function writeStaffAlertState(
  dir: string,
  state: StaffAlertState,
): void {
  writeFileAtomicSync(
    join(dir, STAFF_ALERTS_STATE_FILE),
    `${JSON.stringify(state, null, 2)}\n`,
    { mode: 0o600 },
  );
}

function mergeAuthSignals(
  df3Signals: readonly AuthWarningSignal[],
  localSignals: readonly AuthWarningSignal[],
): {
  readonly activeByKey: Map<
    string,
    AuthWarningSignal & { readonly tier: StaffAuthTier }
  >;
  readonly healthyKeys: Set<string>;
} {
  const activeByKey = new Map<
    string,
    AuthWarningSignal & { readonly tier: StaffAuthTier }
  >();
  const healthyKeys = new Set<string>();

  for (const signal of [...df3Signals, ...localSignals]) {
    if (signal.tier === null) {
      healthyKeys.add(signal.key);
      continue;
    }
    const existing = activeByKey.get(signal.key);
    if (!existing) {
      activeByKey.set(signal.key, { ...signal, tier: signal.tier });
      continue;
    }
    const moreUrgent =
      signal.remainingMs < existing.remainingMs
        ? { ...signal, tier: signal.tier }
        : existing;
    const fixHint = moreUrgent.fixHint ?? existing.fixHint ?? signal.fixHint;
    activeByKey.set(signal.key, {
      ...moreUrgent,
      ...(fixHint ? { fixHint } : {}),
    });
  }

  for (const key of activeByKey.keys()) {
    healthyKeys.delete(key);
  }

  return { activeByKey, healthyKeys };
}

function shouldEmitAuthAlert(
  prev: StaffAlertStateEntry | undefined,
  signal: AuthWarningSignal & { readonly tier: StaffAuthTier },
  now: number,
  expiredRepeatMs: number,
): boolean {
  if (!prev || prev.kind !== "auth") return true;
  // Significant forward jump in expiresAtMs indicates a refreshed token cycle.
  if (signal.expiresAtMs > prev.expiresAtMs + AUTH_REFRESH_JUMP_MS) {
    return true;
  }
  const prevRank = AUTH_TIER_RANK[prev.tier];
  const nextRank = AUTH_TIER_RANK[signal.tier];
  if (nextRank > prevRank) return true;
  if (nextRank < prevRank) {
    // De-escalation implies token refresh even if expiresAtMs wasn't shifted by >1h.
    return true;
  }
  // Same tier:
  if (signal.tier === "expired") {
    const elapsed = now - prev.lastSentAt;
    return elapsed >= expiredRepeatMs || elapsed < 0;
  }
  // For lt24h / lt4h / lt1h: emit at most once per tier per token expiry cycle.
  return false;
}

export function evaluateStaffAlerts(
  input: StaffAlertEvaluationInput,
): StaffAlertEvaluationResult {
  const now = input.now;
  const memGuardCooldownMs = input.memGuardCooldownMs ?? MEM_GUARD_COOLDOWN_MS;
  const expiredRepeatMs = input.expiredRepeatMs ?? AUTH_EXPIRED_REPEAT_MS;

  const df3Available = input.df3?.available === true;
  const hasAuthWarningsField = input.df3?.hasAuthWarningsField === true;
  const hasMemGuardsField = input.df3?.hasMemGuardsField === true;
  const df3AuthSignals = df3Available ? (input.df3?.authSignals ?? []) : [];
  const df3MemGuards = df3Available ? (input.df3?.memGuards ?? []) : [];
  const localAuthSignals = input.localAuthSignals ?? [];

  const { activeByKey: activeAuth, healthyKeys: healthyAuthKeys } =
    mergeAuthSignals(df3AuthSignals, localAuthSignals);

  const activeCritMemGuards = new Map<
    string,
    MemGuardSignal & { readonly level: "crit" }
  >();
  const healthyMemGuardKeys = new Set<string>();
  for (const mg of df3MemGuards) {
    if (mg.level === "crit") {
      activeCritMemGuards.set(mg.key, { ...mg, level: "crit" });
      healthyMemGuardKeys.delete(mg.key);
    } else if (!activeCritMemGuards.has(mg.key)) {
      healthyMemGuardKeys.add(mg.key);
    }
  }

  const nextEntries: Record<string, StaffAlertStateEntry> = {
    ...input.state.entries,
  };
  const resetKeys: string[] = [];

  // Reset cleared / refreshed keys cleanly.
  for (const [key, entry] of Object.entries(input.state.entries)) {
    if (entry.kind === "auth") {
      if (activeAuth.has(key)) continue;
      const clearedByHealthySignal = healthyAuthKeys.has(key);
      const clearedByDf3Array =
        entry.source === "df3" && df3Available && hasAuthWarningsField;
      if (clearedByHealthySignal || clearedByDf3Array) {
        delete nextEntries[key];
        resetKeys.push(key);
      }
    } else if (entry.kind === "mem-guard") {
      if (activeCritMemGuards.has(key)) continue;
      const clearedByHealthySignal = healthyMemGuardKeys.has(key);
      const clearedByDf3Array = df3Available && hasMemGuardsField;
      if (clearedByHealthySignal || clearedByDf3Array) {
        delete nextEntries[key];
        resetKeys.push(key);
      }
    }
  }

  const notifications: StaffAlertNotification[] = [];

  for (const [key, signal] of activeAuth.entries()) {
    const prev = nextEntries[key];
    if (!shouldEmitAuthAlert(prev, signal, now, expiredRepeatMs)) continue;
    const text = formatAuthExpiryAlert(signal);
    const nextEntry: StaffAuthAlertStateEntry = {
      kind: "auth",
      tier: signal.tier,
      expiresAtMs: signal.expiresAtMs,
      lastSentAt: now,
      source: signal.source,
    };
    nextEntries[key] = nextEntry;
    notifications.push({
      key,
      kind: "auth",
      tier: signal.tier,
      signal,
      text,
      nextEntry,
    });
  }

  for (const [key, signal] of activeCritMemGuards.entries()) {
    const prev = nextEntries[key];
    if (prev && prev.kind === "mem-guard") {
      const elapsed = now - prev.lastSentAt;
      if (elapsed >= 0 && elapsed < memGuardCooldownMs) continue;
    }
    const text = formatMemGuardAlert(signal);
    const nextEntry: StaffMemGuardAlertStateEntry = {
      kind: "mem-guard",
      level: "crit",
      lastSentAt: now,
    };
    nextEntries[key] = nextEntry;
    notifications.push({
      key,
      kind: "mem-guard",
      level: "crit",
      signal,
      text,
      nextEntry,
    });
  }

  return {
    notifications,
    resetKeys,
    nextState: { version: 1, entries: nextEntries },
  };
}

const SENSITIVE_STATUS_KEYS = new Set([
  "token",
  "access_token",
  "accesstoken",
  "refresh_token",
  "refreshtoken",
  "id_token",
  "idtoken",
  "secret",
  "client_secret",
  "clientsecret",
  "api_key",
  "apikey",
  "password",
  "passwd",
  "authorization",
  "cookie",
  "private_key",
  "privatekey",
]);

function sanitizeStatusEntry(value: unknown, depth = 0): unknown {
  if (depth > 4) return undefined;
  if (typeof value === "string") return redactStaffAlertText(value);
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_DF3_SIGNAL_ITEMS)
      .map((item) => sanitizeStatusEntry(item, depth + 1));
  }
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (SENSITIVE_STATUS_KEYS.has(key.toLowerCase())) continue;
    out[key] = sanitizeStatusEntry(entryValue, depth + 1);
  }
  return out;
}

/**
 * Redacts any accidental secret-bearing strings or raw token keys inside `auth_warnings`
 * and `mem_guards` of a df3 `/api/factory-status` payload before returning DATA_ONLY output.
 * Leaves legacy payloads without those fields untouched.
 */
export function sanitizeDf3StatusForTool(
  status: Record<string, unknown>,
): Record<string, unknown> {
  const hasAuth = Object.hasOwn(status, "auth_warnings");
  const hasMem = Object.hasOwn(status, "mem_guards");
  if (!hasAuth && !hasMem) return status;
  return {
    ...status,
    ...(hasAuth
      ? { auth_warnings: sanitizeStatusEntry(status.auth_warnings) }
      : {}),
    ...(hasMem ? { mem_guards: sanitizeStatusEntry(status.mem_guards) } : {}),
  };
}

/**
 * Strictly read-only summary for `read_factory_status` (DATA_ONLY).
 * Never mutates cooldown state or sends notifications; redacts every field.
 */
export function inspectStaffAlertSummary(
  options: {
    readonly status?: Record<string, unknown> | null;
    readonly dir?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly now?: number;
    readonly localAuthSources?: readonly LocalAuthSource[];
  } = {},
): StaffAlertSummary {
  const now = options.now ?? Date.now();
  const parsedDf3 = parseDf3StaffSignals(options.status, now);
  const localAuth = inspectLocalAuthExpiries({
    dir: options.dir,
    env: options.env,
    now,
    sources: options.localAuthSources,
  });
  const { activeByKey } = mergeAuthSignals(parsedDf3.authSignals, localAuth);

  const authWarnings: StaffAlertSummary["auth_warnings"][number][] = [];
  const alerts: string[] = [];

  for (const signal of activeByKey.values()) {
    const fixHint = signal.fixHint ?? defaultAuthFixHint(signal.provider);
    authWarnings.push({
      provider: signal.provider,
      ...(signal.account ? { account: signal.account } : {}),
      tier: signal.tier,
      remaining_sec: Math.max(0, Math.round(signal.remainingMs / 1000)),
      expires_at: new Date(signal.expiresAtMs).toISOString(),
      source: signal.source,
      fix_hint: redactStaffAlertText(fixHint),
    });
    alerts.push(formatAuthExpiryAlert(signal));
  }

  const memGuards: StaffAlertSummary["mem_guards"][number][] = [];
  for (const mg of parsedDf3.memGuards) {
    const fixHint =
      mg.level === "crit"
        ? (mg.fixHint ?? defaultMemGuardFixHint(mg.host))
        : mg.fixHint;
    memGuards.push({
      host: mg.host,
      level: mg.level,
      ...(mg.usedPct !== undefined ? { used_pct: mg.usedPct } : {}),
      ...(mg.availMb !== undefined ? { avail_mb: mg.availMb } : {}),
      ...(mg.pausedSlots !== undefined ? { paused_slots: mg.pausedSlots } : {}),
      ...(mg.detail ? { detail: mg.detail } : {}),
      ...(fixHint ? { fix_hint: redactStaffAlertText(fixHint) } : {}),
    });
    if (mg.level === "crit") {
      alerts.push(formatMemGuardAlert(mg));
    }
  }

  return {
    active_count: alerts.length,
    auth_warnings: authWarnings,
    mem_guards: memGuards,
    alerts,
  };
}

// The child process is transport only (authored tree cannot import scripts/ directly).
function sendStaffAlertViaChild(text: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["scripts/staff-alert-send.ts", text],
      { cwd: process.cwd(), timeout: 30_000, maxBuffer: 64 * 1024 },
      (error) => resolve(error === null),
    );
  });
}

function df3BridgeConfigured(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.FACTORY_HANDOFF_URL && env.FACTORY_HANDOFF_TOKEN_FILE);
}

export async function tickStaffAlerts(
  options: StaffAlertTickOptions = {},
): Promise<StaffAlertTickResult> {
  const dir = options.dir ?? dataDir();
  const env = options.env ?? process.env;
  const nowFn = options.now ?? Date.now;
  const deliver = options.send ?? sendStaffAlertViaChild;

  const lock = await acquireFileLock(join(dir, STAFF_ALERTS_LOCK_FILE), {
    timeoutMs: STAFF_LOCK_TIMEOUT_MS,
    staleMs: STAFF_LOCK_STALE_MS,
  });
  if (lock === null) {
    return {
      checked: false,
      df3Available: false,
      sent: 0,
      failed: 0,
      reset: 0,
      alerts: [],
    };
  }

  try {
    let df3Available = false;
    let rawStatus: Record<string, unknown> | null = null;

    if (options.status !== undefined) {
      rawStatus = options.status;
      df3Available = rawStatus !== null;
    } else if (options.fetchStatus) {
      try {
        rawStatus = await options.fetchStatus();
        df3Available = isPlainObject(rawStatus);
      } catch {
        df3Available = false;
      }
    } else if (df3BridgeConfigured(env)) {
      try {
        rawStatus = await fetchFactoryStatus(env);
        df3Available = isPlainObject(rawStatus);
      } catch {
        df3Available = false;
      }
    }

    const now = nowFn();
    const parsedDf3 = parseDf3StaffSignals(rawStatus, now);
    const localAuthSignals = inspectLocalAuthExpiries({
      dir,
      env,
      now,
      sources: options.localAuthSources,
    });
    const currentState = readStaffAlertState(dir);
    const evaluated = evaluateStaffAlerts({
      state: currentState,
      now,
      df3: {
        available: df3Available,
        hasAuthWarningsField: parsedDf3.hasAuthWarningsField,
        hasMemGuardsField: parsedDf3.hasMemGuardsField,
        authSignals: parsedDf3.authSignals,
        memGuards: parsedDf3.memGuards,
      },
      localAuthSignals,
      memGuardCooldownMs: options.memGuardCooldownMs,
      expiredRepeatMs: options.expiredRepeatMs,
    });

    const persistedEntries: Record<string, StaffAlertStateEntry> = {
      ...currentState.entries,
    };
    let dirty = false;
    for (const key of evaluated.resetKeys) {
      if (Object.hasOwn(persistedEntries, key)) {
        delete persistedEntries[key];
        dirty = true;
      }
    }

    let sent = 0;
    let failed = 0;
    const deliveredAlerts: string[] = [];

    for (const notification of evaluated.notifications) {
      let ok = false;
      try {
        ok = await deliver(notification.text);
      } catch {
        ok = false;
      }
      if (ok) {
        persistedEntries[notification.key] = notification.nextEntry;
        dirty = true;
        sent += 1;
        deliveredAlerts.push(notification.text);
      } else {
        failed += 1;
      }
    }

    if (dirty) {
      writeStaffAlertState(dir, { version: 1, entries: persistedEntries });
    }

    return {
      checked: true,
      df3Available,
      sent,
      failed,
      reset: evaluated.resetKeys.length,
      alerts: deliveredAlerts,
    };
  } finally {
    releaseFileLock(lock);
  }
}

export function createStaffAlertDispatcher(
  run: () => Promise<void>,
): () => Promise<void> {
  let pending = Promise.resolve();
  return (): Promise<void> => {
    pending = pending
      .then(() => run())
      .catch((error) => console.error("staff alerts:", error));
    return pending;
  };
}

export const dispatchStaffAlerts = createStaffAlertDispatcher(async () => {
  if (!hilbertEnabled()) return;
  await tickStaffAlerts();
});
