// Per-user sliding-window rate limiter and message-length cap for non-owner users
// (group participants or future external users).
//
// Invariant: owners in TELEGRAM_ALLOWED_USER_IDS are NEVER throttled or capped.
import { tr } from "./i18n.ts";

export const DEFAULT_EXTERNAL_MAX_TURNS_PER_HOUR = 20;
export const DEFAULT_EXTERNAL_MAX_CHARS = 4000;
export const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

const MAX_TRACKED_USERS = 2048;

export type ExternalRateLimitConfig = {
  readonly maxTurnsPerHour: number;
  readonly maxChars: number;
  readonly windowMs: number;
};

export type UserRateLimitCheckInput = {
  readonly userId: string | number | undefined;
  readonly isOwner: boolean;
  readonly textLength: number;
  readonly nowMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
};

export type UserRateLimitDecision =
  | {
      readonly allowed: true;
      readonly remainingTurns?: number;
    }
  | {
      readonly allowed: false;
      readonly reason: "message_too_long" | "rate_limited";
      readonly notice: string;
      readonly limit: number;
      readonly actual: number;
      readonly retryAfterSeconds?: number;
    };

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
): number {
  const trimmed = (raw ?? "").trim();
  if (!/^\d+$/u.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveExternalRateLimitConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ExternalRateLimitConfig {
  return {
    maxTurnsPerHour: parsePositiveInt(
      env.IVA_EXTERNAL_MAX_TURNS_PER_HOUR,
      DEFAULT_EXTERNAL_MAX_TURNS_PER_HOUR,
    ),
    maxChars: parsePositiveInt(
      env.IVA_EXTERNAL_MAX_CHARS,
      DEFAULT_EXTERNAL_MAX_CHARS,
    ),
    windowMs: RATE_LIMIT_WINDOW_MS,
  };
}

export type UserRateLimiter = {
  checkAndConsume(input: UserRateLimitCheckInput): UserRateLimitDecision;
  activeCount(
    userId: string | number,
    nowMs?: number,
    windowMs?: number,
  ): number;
  reset(userId?: string | number): void;
};

export function createUserRateLimiter(): UserRateLimiter {
  const buckets = new Map<string, number[]>();

  function pruneBucket(
    key: string,
    cutoff: number,
  ): number[] {
    const existing = buckets.get(key);
    if (!existing || existing.length === 0) return [];
    let firstValid = 0;
    while (firstValid < existing.length && existing[firstValid] <= cutoff) {
      firstValid += 1;
    }
    const kept = firstValid === 0 ? existing : existing.slice(firstValid);
    if (kept.length === 0) buckets.delete(key);
    else if (firstValid > 0) buckets.set(key, kept);
    return kept;
  }

  function pruneAllIfNeeded(cutoff: number): void {
    if (buckets.size <= MAX_TRACKED_USERS) return;
    for (const key of buckets.keys()) {
      pruneBucket(key, cutoff);
    }
    // If still over cap, evict oldest entries in insertion order.
    while (buckets.size > MAX_TRACKED_USERS) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  }

  return {
    checkAndConsume(input: UserRateLimitCheckInput): UserRateLimitDecision {
      // Owners in TELEGRAM_ALLOWED_USER_IDS are NEVER throttled.
      if (input.isOwner) {
        return { allowed: true };
      }

      const config = resolveExternalRateLimitConfig(input.env);
      const textLength = Math.max(0, Math.trunc(input.textLength));
      if (textLength > config.maxChars) {
        return {
          allowed: false,
          reason: "message_too_long",
          limit: config.maxChars,
          actual: textLength,
          notice: tr(
            `Message is too long (limit ${config.maxChars} chars) — please shorten it and try again.`,
            `Сообщение слишком длинное (лимит ${config.maxChars} символов) — сократи, пожалуйста, и отправь снова.`,
          ),
        };
      }

      const key =
        input.userId !== undefined && input.userId !== null
          ? String(input.userId).trim()
          : "";
      if (!key) {
        return { allowed: true };
      }

      const now = input.nowMs ?? Date.now();
      const cutoff = now - config.windowMs;
      pruneAllIfNeeded(cutoff);
      const timestamps = pruneBucket(key, cutoff);

      if (timestamps.length >= config.maxTurnsPerHour) {
        const retryAfterMs = Math.max(
          1000,
          timestamps[0] + config.windowMs - now,
        );
        const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
        const waitMinutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
        return {
          allowed: false,
          reason: "rate_limited",
          limit: config.maxTurnsPerHour,
          actual: timestamps.length,
          retryAfterSeconds,
          notice: tr(
            `Too many requests (limit ${config.maxTurnsPerHour}/hour) — please wait ~${waitMinutes} min and try again.`,
            `Слишком много запросов (лимит ${config.maxTurnsPerHour}/час) — подожди ~${waitMinutes} мин и напиши снова.`,
          ),
        };
      }

      timestamps.push(now);
      buckets.set(key, timestamps);
      return {
        allowed: true,
        remainingTurns: config.maxTurnsPerHour - timestamps.length,
      };
    },

    activeCount(
      userId: string | number,
      nowMs = Date.now(),
      windowMs = RATE_LIMIT_WINDOW_MS,
    ): number {
      const key = String(userId).trim();
      if (!key) return 0;
      return pruneBucket(key, nowMs - windowMs).length;
    },

    reset(userId?: string | number): void {
      if (userId === undefined) {
        buckets.clear();
        return;
      }
      buckets.delete(String(userId).trim());
    },
  };
}

const defaultUserRateLimiter = createUserRateLimiter();

export function checkExternalUserRateLimit(
  input: UserRateLimitCheckInput,
): UserRateLimitDecision {
  return defaultUserRateLimiter.checkAndConsume(input);
}

export function resetDefaultUserRateLimiter(userId?: string | number): void {
  defaultUserRateLimiter.reset(userId);
}
