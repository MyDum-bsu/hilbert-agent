import { join } from "node:path";
import { z } from "zod";
import { GUEST_USER_ID_RE, resolvedDataRoot, resolveGuestDailyLimit } from "./hilbert-scope.ts";
import { acquireLock, releaseLock } from "./json-store.ts";
import { ownerTimeZone } from "./reminder-time.ts";
import { safeReadFileUtf8, safeWriteFileAtomic } from "./safe-fs.ts";
import { formatZoned } from "./zoned-time.ts";

const MAX_KEYS = 128;
const MAX_BATCH = 1_000;
const STORE = "hilbert-guest-limits.json";
const dayUsage = z.strictObject({
  count: z.int().nonnegative(),
  updatedAt: z.iso.datetime({ offset: true }),
  dedupeKeys: z.array(z.string().min(1)).max(MAX_KEYS).optional(),
});
const storeSchema = z.strictObject({
  version: z.literal(1),
  counters: z.record(z.string().regex(GUEST_USER_ID_RE), z.record(z.iso.date(), dayUsage)),
});
type GuestRateLimitStore = z.infer<typeof storeSchema>;

export class GuestRateLimitStoreError extends Error {
  override readonly name = "GuestRateLimitStoreError";
}

// Do not use loadJsonStrict: quarantining corruption would reset everyone's quota on retry.
function readStoreStrict(root: string): GuestRateLimitStore {
  try {
    return storeSchema.parse(JSON.parse(safeReadFileUtf8(root, STORE)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, counters: {} };
    throw new GuestRateLimitStoreError("Guest quota store unavailable", { cause: error });
  }
}

function usage(day: string, used: number, limit: number) {
  return { day, used, limit, remaining: Math.max(0, limit - used) };
}

export function readGuestUsageToday(userId: string, env = process.env, now = Date.now) {
  const day = formatZoned(now(), ownerTimeZone(env)).slice(0, 10);
  const limit = resolveGuestDailyLimit(userId, env);
  try {
    const store = readStoreStrict(resolvedDataRoot(env));
    return { ...usage(day, store.counters[userId]?.[day]?.count ?? 0, limit), corrupt: false };
  } catch (error) {
    if (!(error instanceof GuestRateLimitStoreError)) throw error;
    return { day, used: 0, limit, remaining: 0, corrupt: true };
  }
}

export async function consumeGuestQuota(
  userId: string,
  { dedupeKeys, cost = 1, env = process.env, now = Date.now }: {
    dedupeKeys?: readonly string[];
    cost?: number;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
  } = {},
) {
  if (!GUEST_USER_ID_RE.test(userId)) throw new RangeError("Invalid guest ID");
  if (dedupeKeys !== undefined) {
    if (!Array.isArray(dedupeKeys) || !dedupeKeys.length || dedupeKeys.length > MAX_BATCH)
      throw new RangeError("Invalid guest quota keys");
    dedupeKeys = [...dedupeKeys];
    if (dedupeKeys.some((key) => typeof key !== "string" || !key.length))
      throw new RangeError("Invalid guest quota key");
  } else if (!Number.isInteger(cost) || cost < 1 || cost > MAX_BATCH) {
    throw new RangeError("Invalid guest quota cost");
  }

  const root = resolvedDataRoot(env);
  const lock = join(root, STORE + ".lock");
  const token = await acquireLock(lock);
  try {
    // Sample the clock after contention. Older observations must not erase a newer day.
    const nowMs = now();
    const day = formatZoned(nowMs, ownerTimeZone(env)).slice(0, 10);
    const store = readStoreStrict(root);
    const days = store.counters[userId] ??= {};
    const entry = days[day];
    const used = entry?.count ?? 0;
    const existing = new Set(entry?.dedupeKeys);
    const unbilled = dedupeKeys ? [...new Set(dedupeKeys)].filter((key) => !existing.has(key)) : [];
    const delta = dedupeKeys ? unbilled.length : cost;
    const limit = resolveGuestDailyLimit(userId, env);
    if (delta === 0) return { ...usage(day, used, limit), allowed: true, deduplicated: true };
    if (used + delta > limit)
      return { ...usage(day, used, limit), allowed: false, deduplicated: false };

    days[day] = {
      count: used + delta,
      updatedAt: new Date(nowMs).toISOString(),
      dedupeKeys: [...(entry?.dedupeKeys ?? []), ...unbilled].slice(-MAX_KEYS),
    };
    // Compare ISO calendar dates in UTC, independently of DST shifts in the owner's zone.
    const dates = Object.keys(days).sort();
    const cutoff = Date.parse(dates.at(-1)!) - 7 * 86_400_000;
    for (const date of dates) if (Date.parse(date) < cutoff) delete days[date];
    safeWriteFileAtomic(root, STORE, JSON.stringify(store) + "\n");
    return { ...usage(day, used + delta, limit), allowed: true, deduplicated: false };
  } finally {
    releaseLock(lock, token);
  }
}
