// Opt-in custom information crons (HILBERT-07, quiet-by-default per D-68).
//
// Zero crons exist until the user explicitly creates one via /crons. The store is
// one atomic <scopeVault>/crons.json (mode 0600) per scope; the runner lives in
// scripts/poller/cron-runner.ts. Supported kinds are declarative and safe — there
// is no arbitrary shell execution anywhere:
//   scientific_radar   — arXiv + OpenAlex topic watch (owner + guests)
//   brain_posts_digest — public Second Brain posts matching topics (owner + guests)
//   owner_radar_digest — owner-only factory/radar digest
//
// Role caps are enforced here server-side, not by the chat surface:
//   owner    — full management of all kinds
//   guest_dm — scientific_radar / brain_posts_digest only, <= 3 active crons,
//              <= 1 delivery per scope per day (the delivery ledger lives in the store)
//   group    — hard denial of every operation; the runner never scans group scopes
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Cron } from "croner";
import { acquireLock, releaseLock, saveJsonAtomic } from "./json-store.ts";
import {
  childPath,
  readRegularText,
  withVaultDirectory,
} from "./scoped-vault-files.ts";

export type CronRole = "owner" | "guest_dm" | "group";

export type CronKind =
  "scientific_radar" | "brain_posts_digest" | "owner_radar_digest";

export const CRON_KINDS: readonly CronKind[] = [
  "scientific_radar",
  "brain_posts_digest",
  "owner_radar_digest",
];

export const GUEST_CRON_KINDS: readonly CronKind[] = [
  "scientific_radar",
  "brain_posts_digest",
];

export const GUEST_MAX_ACTIVE_CRONS = 3;
export const GUEST_MAX_DELIVERIES_PER_DAY = 1;
export const OWNER_MAX_ACTIVE_CRONS = 20;
export const SEEN_IDS_CAP = 200;
export const MAX_QUERY_CHARS = 300;

export type CronSchedule =
  | { readonly type: "daily"; readonly time: string }
  | { readonly type: "weekly"; readonly weekday: number; readonly time: string }
  | { readonly type: "cron"; readonly expression: string };

export interface CustomCron {
  readonly id: string;
  readonly kind: CronKind;
  readonly query: string;
  readonly schedule: CronSchedule;
  readonly timezone: string;
  readonly active: boolean;
  readonly createdAt: number;
  readonly seenIds: readonly string[];
  readonly lastRunSlot: string | null;
}

export interface CronsStore {
  readonly version: 1;
  readonly crons: readonly CustomCron[];
  readonly deliveryLedger: { readonly day: string; readonly count: number };
}

export class CronDeniedError extends Error {
  readonly code = "cron_denied" as const;
  constructor(reason: string) {
    super(`cron_denied: ${reason}`);
    this.name = "CronDeniedError";
  }
}

export class CronInputError extends Error {
  readonly code = "cron_input" as const;
  constructor(reason: string) {
    super(`cron_input: ${reason}`);
    this.name = "CronInputError";
  }
}

const EMPTY_STORE: CronsStore = {
  version: 1,
  crons: [],
  deliveryLedger: { day: "", count: 0 },
};

export function cronsFilePath(scopeVaultDir: string): string {
  return join(scopeVaultDir, "crons.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;

function validateTimeZone(tz: unknown): string {
  if (typeof tz !== "string" || !tz)
    throw new CronInputError("timezone is required");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new CronInputError(`unknown IANA timezone ${JSON.stringify(tz)}`);
  }
  return tz;
}

export function validateSchedule(raw: unknown): CronSchedule {
  if (!isRecord(raw) || typeof raw.type !== "string") {
    throw new CronInputError("schedule must be an object with a type");
  }
  if (raw.type === "daily") {
    if (typeof raw.time !== "string" || !TIME_RE.test(raw.time)) {
      throw new CronInputError(
        `daily time must be HH:MM, got ${JSON.stringify(raw.time)}`,
      );
    }
    return { type: "daily", time: raw.time };
  }
  if (raw.type === "weekly") {
    if (
      typeof raw.weekday !== "number" ||
      !Number.isInteger(raw.weekday) ||
      raw.weekday < 0 ||
      raw.weekday > 6
    ) {
      throw new CronInputError(
        "weekly weekday must be an integer 0..6 (0 = Sunday)",
      );
    }
    if (typeof raw.time !== "string" || !TIME_RE.test(raw.time)) {
      throw new CronInputError(
        `weekly time must be HH:MM, got ${JSON.stringify(raw.time)}`,
      );
    }
    return { type: "weekly", weekday: raw.weekday, time: raw.time };
  }
  if (raw.type === "cron") {
    if (
      typeof raw.expression !== "string" ||
      raw.expression.trim().split(/\s+/u).length !== 5
    ) {
      throw new CronInputError(
        "custom cron must be a 5-field expression (minute hour day month weekday)",
      );
    }
    // Fail fast on expressions croner rejects; validated once here, reused everywhere.
    try {
      new Cron(raw.expression, { paused: true });
    } catch (error) {
      throw new CronInputError(
        `invalid cron expression: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { type: "cron", expression: raw.expression.trim() };
  }
  throw new CronInputError(`unknown schedule type ${JSON.stringify(raw.type)}`);
}

export function validateQuery(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new CronInputError("query is required");
  }
  for (const char of raw) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127)
      throw new CronInputError("query must not contain control characters");
  }
  const query = raw.trim().replace(/\s+/gu, " ");
  if (query.startsWith("-"))
    throw new CronInputError("query must not start with a flag-like dash");
  if (query.length > MAX_QUERY_CHARS)
    throw new CronInputError(`query exceeds ${MAX_QUERY_CHARS} characters`);
  return query;
}

function validateKind(raw: unknown, role: CronRole): CronKind {
  if (role === "group") {
    throw new CronDeniedError("automated crons are not available in groups");
  }
  if (
    typeof raw !== "string" ||
    !(CRON_KINDS as readonly string[]).includes(raw)
  ) {
    throw new CronInputError(`kind must be one of ${CRON_KINDS.join(", ")}`);
  }
  if (
    role === "guest_dm" &&
    !(GUEST_CRON_KINDS as readonly string[]).includes(raw)
  ) {
    throw new CronDeniedError(`kind ${raw} is owner-only`);
  }
  return raw as CronKind;
}

function validateStoredCron(raw: unknown): CustomCron {
  if (!isRecord(raw)) throw new CronInputError("stored cron is not an object");
  if (typeof raw.id !== "string" || !/^[0-9a-f-]{8,64}$/u.test(raw.id)) {
    throw new CronInputError("stored cron has an invalid id");
  }
  if (typeof raw.query !== "string")
    throw new CronInputError("stored cron query is invalid");
  const kind = raw.kind;
  if (
    typeof kind !== "string" ||
    !(CRON_KINDS as readonly string[]).includes(kind)
  ) {
    throw new CronInputError("stored cron kind is invalid");
  }
  if (raw.query.length === 0 || raw.query.length > MAX_QUERY_CHARS) {
    throw new CronInputError("stored cron query is out of range");
  }
  if (raw.active !== true && raw.active !== false)
    throw new CronInputError("stored cron active flag is invalid");
  if (
    typeof raw.createdAt !== "number" ||
    !Number.isSafeInteger(raw.createdAt) ||
    raw.createdAt < 0
  ) {
    throw new CronInputError("stored cron creation time is invalid");
  }
  if (
    !Array.isArray(raw.seenIds) ||
    raw.seenIds.length > SEEN_IDS_CAP ||
    raw.seenIds.some(
      (id) => typeof id !== "string" || id.length === 0 || id.length > 500,
    )
  ) {
    throw new CronInputError("stored cron seen_ids are invalid");
  }
  if (raw.lastRunSlot !== null && typeof raw.lastRunSlot !== "string") {
    throw new CronInputError("stored cron lastRunSlot is invalid");
  }
  return {
    id: raw.id,
    kind: kind as CronKind,
    query: raw.query,
    schedule: validateSchedule(raw.schedule),
    timezone: validateTimeZone(raw.timezone),
    active: raw.active,
    createdAt: raw.createdAt,
    seenIds: raw.seenIds,
    lastRunSlot: raw.lastRunSlot,
  };
}

function parseStore(raw: unknown): CronsStore {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.crons)) {
    throw new CronInputError(
      "crons.json has an invalid version or crons array",
    );
  }
  if (!isRecord(raw.deliveryLedger))
    throw new CronInputError("crons.json has an invalid delivery ledger");
  const ledger = raw.deliveryLedger;
  if (
    typeof ledger.day !== "string" ||
    typeof ledger.count !== "number" ||
    !Number.isInteger(ledger.count) ||
    ledger.count < 0
  ) {
    throw new CronInputError("crons.json has an invalid delivery ledger");
  }
  return {
    version: 1,
    crons: raw.crons.map(validateStoredCron),
    deliveryLedger: { day: ledger.day, count: ledger.count },
  };
}

/**
 * Loads the per-scope store. A missing file means zero crons — quiet by default.
 * A damaged file fails closed rather than letting the next save silently destroy
 * existing subscriptions; symlinks and multiply linked files are not store input.
 */
export function loadCronsStore(scopeVaultDir: string): Promise<CronsStore> {
  return Promise.resolve().then(() => {
    let text: string;
    try {
      text = withVaultDirectory(scopeVaultDir, [], false, (dir) =>
        readRegularText(childPath(dir, "crons.json")),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return EMPTY_STORE;
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      throw new Error(`${cronsFilePath(scopeVaultDir)} damaged (invalid JSON)`);
    }
    return parseStore(raw);
  });
}

export async function saveCronsStore(
  scopeVaultDir: string,
  store: CronsStore,
): Promise<void> {
  await saveJsonAtomic(cronsFilePath(scopeVaultDir), store, { mode: 0o600 });
}

/**
 * Serialized read-modify-write transaction for one scope store. Atomic file
 * replacement alone cannot preserve role caps or prevent lost updates when two
 * commands interleave; the cooperative file lock closes that race without ever
 * weakening the failure mode (a lock timeout is an error, not a bypass).
 */
async function mutateCronsStore(
  scopeVaultDir: string,
  mutate: (store: CronsStore) => CronsStore | Promise<CronsStore>,
): Promise<CronsStore> {
  const lockPath = `${cronsFilePath(scopeVaultDir)}.lock`;
  const token = await acquireLock(lockPath);
  try {
    const store = await loadCronsStore(scopeVaultDir);
    const next = await mutate(store);
    if (next !== store) await saveCronsStore(scopeVaultDir, next);
    return next;
  } finally {
    releaseLock(lockPath, token);
  }
}

function assertRoleAllowsMutation(role: CronRole): void {
  if (role === "group") {
    throw new CronDeniedError("automated crons are not available in groups");
  }
}

function activeCap(role: CronRole): number {
  return role === "owner" ? OWNER_MAX_ACTIVE_CRONS : GUEST_MAX_ACTIVE_CRONS;
}

function assertActiveCap(
  store: CronsStore,
  role: CronRole,
  extraActive = 0,
): void {
  const cap = activeCap(role);
  const active = store.crons.filter((cron) => cron.active).length + extraActive;
  if (active > cap) {
    throw new CronDeniedError(
      role === "guest_dm"
        ? `guest subscriptions are capped at ${cap} active crons`
        : `active cron cap ${cap} reached`,
    );
  }
}

export interface AddCronInput {
  readonly kind: string;
  readonly query: string;
  readonly schedule: unknown;
  readonly timezone?: string;
}

export async function addCron(
  scopeVaultDir: string,
  role: CronRole,
  input: AddCronInput,
  defaultTimezone = "UTC",
): Promise<CustomCron> {
  assertRoleAllowsMutation(role);
  const kind = validateKind(input.kind, role);
  const query = validateQuery(input.query);
  const schedule = validateSchedule(input.schedule);
  const timezone = validateTimeZone(input.timezone ?? defaultTimezone);
  const cron: CustomCron = {
    id: randomUUID(),
    kind,
    query,
    schedule,
    timezone,
    active: true,
    createdAt: Date.now(),
    seenIds: [],
    lastRunSlot: null,
  };
  await mutateCronsStore(scopeVaultDir, (store) => {
    assertActiveCap(store, role, 1);
    return { ...store, crons: [...store.crons, cron] };
  });
  return cron;
}

function findCron(store: CronsStore, idOrPrefix: string): CustomCron {
  const matches = store.crons.filter(
    (cron) => cron.id === idOrPrefix || cron.id.startsWith(idOrPrefix),
  );
  if (matches.length === 0)
    throw new CronInputError(`no cron matches ${JSON.stringify(idOrPrefix)}`);
  if (matches.length > 1)
    throw new CronInputError(
      `id prefix ${JSON.stringify(idOrPrefix)} is ambiguous`,
    );
  return matches[0];
}

export async function setCronActive(
  scopeVaultDir: string,
  idOrPrefix: string,
  active: boolean,
  role: CronRole,
): Promise<CustomCron> {
  assertRoleAllowsMutation(role);
  let updated: CustomCron | null = null;
  await mutateCronsStore(scopeVaultDir, (store) => {
    const target = findCron(store, idOrPrefix);
    if (active) {
      // Resuming counts against the cap exactly like adding.
      const others = {
        ...store,
        crons: store.crons.filter((cron) => cron.id !== target.id),
      };
      assertActiveCap(others, role, 1);
    }
    updated = { ...target, active };
    return {
      ...store,
      crons: store.crons.map((cron) =>
        cron.id === target.id ? (updated as CustomCron) : cron,
      ),
    };
  });
  if (!updated)
    throw new CronInputError(`no cron matches ${JSON.stringify(idOrPrefix)}`);
  return updated;
}

export async function deleteCron(
  scopeVaultDir: string,
  idOrPrefix: string,
  role: CronRole,
): Promise<void> {
  assertRoleAllowsMutation(role);
  await mutateCronsStore(scopeVaultDir, (store) => {
    const target = findCron(store, idOrPrefix);
    return {
      ...store,
      crons: store.crons.filter((cron) => cron.id !== target.id),
    };
  });
}

export async function updateStore(
  scopeVaultDir: string,
  mutate: (store: CronsStore) => CronsStore | Promise<CronsStore>,
): Promise<CronsStore> {
  return mutateCronsStore(scopeVaultDir, mutate);
}

// ── scheduling ──

export function scheduleToCronExpression(schedule: CronSchedule): string {
  if (schedule.type === "daily") {
    const [hour, minute] = schedule.time.split(":").map(Number);
    return `${minute} ${hour} * * *`;
  }
  if (schedule.type === "weekly") {
    const [hour, minute] = schedule.time.split(":").map(Number);
    return `${minute} ${hour} * * ${schedule.weekday}`;
  }
  return schedule.expression;
}

/** Slots older than this horizon are missed for good: no catch-up storms after downtime. */
export const CRON_CATCH_UP_HORIZON_MS = 12 * 60 * 60_000;

/**
 * The most recent fire time strictly at or before `now`, in the cron's own timezone.
 * Whether an old slot still fires is a separate decision inside cronDueState
 * (the catch-up horizon), not here.
 */
export function latestSlotBefore(
  schedule: CronSchedule,
  timezone: string,
  now: Date,
): Date | null {
  const expression = scheduleToCronExpression(schedule);
  const cron = new Cron(expression, { timezone, paused: true });
  // croner exposes backward enumeration directly. previousRuns is strictly before
  // its reference, so a one-second epsilon makes an exactly-boundary slot visible
  // without enumerating thousands of forward occurrences for minutely expressions.
  const reference = new Date(now.getTime() + 1000);
  return cron.previousRuns(1, reference)[0] ?? null;
}

/** Wrap-around quiet window: quiet when from <= hour or hour < to in a 23→8 style window. */
export function inQuietHours(
  hour: number,
  quietFromHour: number,
  quietToHour: number,
): boolean {
  if (quietFromHour === quietToHour) return false;
  if (quietFromHour < quietToHour)
    return hour >= quietFromHour && hour < quietToHour;
  return hour >= quietFromHour || hour < quietToHour;
}

function localHourInZone(now: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "numeric",
    hour12: false,
  }).formatToParts(now);
  const hour = parts.find((part) => part.type === "hour")?.value;
  const parsed = Number(hour);
  // Intl can emit 24 for midnight in some implementations; normalize to 0.
  return parsed === 24 ? 0 : parsed;
}

export interface CronDueState {
  readonly due: boolean;
  readonly slotKey: string | null;
  readonly deferredByQuietHours: boolean;
}

export const DEFAULT_QUIET_FROM_HOUR = 23;
export const DEFAULT_QUIET_TO_HOUR = 8;

/**
 * Decides whether a cron fires right now. The latest slot inside the catch-up
 * horizon is due when it has no recorded run yet; a slot inside quiet hours is
 * deferred (not cancelled) so it fires once when the window ends. Recording
 * lastRunSlot after execution is the idempotent anti-storm lock: one slot, one run.
 */
export function cronDueState(
  cron: CustomCron,
  now: Date,
  quiet: { quietFromHour?: number; quietToHour?: number } = {},
): CronDueState {
  const slot = latestSlotBefore(cron.schedule, cron.timezone, now);
  if (slot === null)
    return { due: false, slotKey: null, deferredByQuietHours: false };
  const slotKey = slot.toISOString();
  if (now.getTime() - slot.getTime() > CRON_CATCH_UP_HORIZON_MS) {
    // Missed beyond the horizon: no catch-up storm after long downtime.
    return { due: false, slotKey, deferredByQuietHours: false };
  }
  if (cron.lastRunSlot !== null && cron.lastRunSlot >= slotKey) {
    return { due: false, slotKey, deferredByQuietHours: false };
  }
  const quietFrom = quiet.quietFromHour ?? DEFAULT_QUIET_FROM_HOUR;
  const quietTo = quiet.quietToHour ?? DEFAULT_QUIET_TO_HOUR;
  if (inQuietHours(localHourInZone(now, cron.timezone), quietFrom, quietTo)) {
    return { due: false, slotKey, deferredByQuietHours: true };
  }
  return { due: true, slotKey, deferredByQuietHours: false };
}

// ── dedup + delivery ledger ──

export function mergeSeenIds(
  existing: readonly string[],
  incoming: readonly string[],
  cap: number = SEEN_IDS_CAP,
): string[] {
  const merged = [...existing];
  for (const id of incoming) {
    if (!merged.includes(id)) merged.push(id);
  }
  return merged.slice(-cap);
}

/** Guest scopes are capped at one delivery per day; owner deliveries are uncapped. */
export function canDeliver(
  store: CronsStore,
  role: CronRole,
  dayKey: string,
): boolean {
  if (role === "group") return false;
  if (role === "owner") return true;
  const ledger = store.deliveryLedger;
  return ledger.day !== dayKey || ledger.count < GUEST_MAX_DELIVERIES_PER_DAY;
}

export function recordDelivery(store: CronsStore, dayKey: string): CronsStore {
  const ledger =
    store.deliveryLedger.day === dayKey
      ? { day: dayKey, count: store.deliveryLedger.count + 1 }
      : { day: dayKey, count: 1 };
  return { ...store, deliveryLedger: ledger };
}

export function dayKeyInZone(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}
