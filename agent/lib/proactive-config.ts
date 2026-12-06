// Настройки Watch, Brief и Insight — ключ `proactive` в data/settings.json (ADR-0020). Один файл на
// константы, разбор и правку: тик (scripts/proactive/tick.ts), `iva proactive` и тумблер
// «Сама пишет» в /menu → Уведомления читают и пишут через него, второй копии правил нет.
//
// D-68: proactive delivery is opt-in. Missing or invalid settings must not schedule messages.
// Ключ digestSchedule прежних версий читать перестаём (Brief заменил дайджест), из файла не удаляем.

/** Предел `list_chats` для личных чатов и для групп: `limit` прокси режет до фильтров. */
export const TELEGRAM_USERS_LIMIT = 500;
export const TELEGRAM_GROUPS_LIMIT = 200;
/** Сколько писем проверка почты смотрит за прогон. */
export const MAIL_LIMIT = 20;
/** И сколько непрочитанных писем Updates за последние сутки: отдельный список, чтобы не вытеснять основные. */
export const MAIL_UPDATES_LIMIT = 10;
/** Окно Brief и сроки напоминаний Watch о днях рождения Google Контактов. */
export const BIRTHDAY_LOOKAHEAD_DAYS = 7;
export const BIRTHDAY_NOTICE_DAYS = 3;
export const BIRTHDAY_MORNING_END_HOUR = 12;
export const BIRTHDAY_TIMEOUT_MS = 20_000;

export type ProactiveConfig = {
  readonly enabled: boolean;
  readonly quietFromHour: number;
  readonly quietToHour: number;
  readonly staleMinutes: number;
  readonly watchCapPerDay: number;
  readonly modelWakesPerDay: number;
  /** Ceiling дня: токены ходов Watch, Brief и Insight за день владельца; 0 — выключен. */
  readonly ceilingTokensPerDay: number;
  readonly briefTimes: readonly string[];
  readonly insightTimes: readonly string[];
  readonly urgentSenders: readonly string[];
  /** Утренний дайджест владельца (watchlist, посты, события, найм): тумблер, время и зона.
   *  Ключи опциональны в типе — старые сохранённые и тестовые конфиги без них читаются
   *  по умолчанию (true, 09:00, Europe/Moscow); parse всегда их заполняет. */
  readonly ownerDigestEnabled?: boolean;
  readonly ownerDigestTime?: string;
  readonly ownerDigestTimeZone?: string;
};

/** Owner silence before Watch can report a Telegram chat (beside staleMinutes). */
export const LIVE_DIALOG_MINUTES = 15;

export const PROACTIVE_DEFAULTS: Required<ProactiveConfig> = {
  enabled: false,
  quietFromHour: 23,
  quietToHour: 8,
  staleMinutes: 60,
  watchCapPerDay: 5,
  modelWakesPerDay: 15,
  ceilingTokensPerDay: 0,
  briefTimes: [],
  insightTimes: [],
  urgentSenders: [],
  ownerDigestEnabled: true,
  ownerDigestTime: "09:00",
  ownerDigestTimeZone: "Europe/Moscow",
};

/** Варианты кнопок Insight и время включения; действующее время — только в settings.json. */
export const INSIGHT_TIME_PRESETS = ["09:30", "11:30", "17:30"] as const;
export const INSIGHT_ENABLE_TIME = INSIGHT_TIME_PRESETS[1];

export type ProactiveKey = keyof ProactiveConfig;

const BRIEF_TIME = /^(?:[01]\d|2[0-3]):(?:00|30)$/u;

function integerIn(min: number, max: number) {
  return (value: unknown): value is number =>
    Number.isSafeInteger(value) &&
    (value as number) >= min &&
    (value as number) <= max;
}

/** Список без повторов не длиннее `max`, каждый элемент проходит `item`. */
function listOf(max: number, item: (value: unknown) => boolean) {
  return (value: unknown): boolean =>
    Array.isArray(value) &&
    value.length <= max &&
    new Set(value).size === value.length &&
    value.every(item);
}

/** Правило каждого поля: что допустимо. Одно место для разбора и для `iva proactive set`. */
const VALID: { readonly [K in ProactiveKey]: (value: unknown) => boolean } = {
  enabled: (value) => typeof value === "boolean",
  quietFromHour: integerIn(0, 23),
  quietToHour: integerIn(0, 23),
  staleMinutes: integerIn(0, 24 * 60),
  watchCapPerDay: integerIn(0, 100),
  modelWakesPerDay: integerIn(0, 100),
  ceilingTokensPerDay: integerIn(0, 100_000_000),
  // Не больше двух Brief в сутки (спека §9); пустой список — Brief выключен.
  briefTimes: listOf(
    2,
    (time) => typeof time === "string" && BRIEF_TIME.test(time),
  ),
  // Insight — один слот в день (ADR-0022); пустой список — Insight выключен, так по умолчанию.
  insightTimes: listOf(
    1,
    (time) => typeof time === "string" && BRIEF_TIME.test(time),
  ),
  urgentSenders: listOf(
    50,
    (name) =>
      typeof name === "string" &&
      name !== "" &&
      name.trim() === name &&
      name.length <= 100,
  ),
  ownerDigestEnabled: (value) => typeof value === "boolean",
  ownerDigestTime: (value) =>
    typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value),
  ownerDigestTimeZone: (value) =>
    typeof value === "string" && isValidIanaTimeZone(value),
};

/** IANA-зона, которую принимает Intl: мусор и подбитые имена отклоняются конструктором. */
function isValidIanaTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const PROACTIVE_KEYS = Object.keys(VALID) as ProactiveKey[];

/** Сырой объект `proactive` из настроек; не объект — пусто. */
function rawProactive(settings: unknown): Record<string, unknown> {
  const raw = (settings as { proactive?: unknown } | null)?.proactive;
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

/** Действующие настройки: поле за полем, мусор — значение по умолчанию и строка в журнал. */
export function parseProactive(
  settings: unknown,
  log: (line: string) => void = console.error,
): ProactiveConfig {
  const raw = rawProactive(settings);
  const config: Record<string, unknown> = { ...PROACTIVE_DEFAULTS };
  // OWNER_DIGEST_ENABLED=0 гасит только незаданный дефолт: явная валидная настройка сильнее.
  if ((process.env.OWNER_DIGEST_ENABLED ?? "").trim() === "0")
    config.ownerDigestEnabled = false;
  for (const key of PROACTIVE_KEYS) {
    if (!Object.hasOwn(raw, key)) continue;
    if (VALID[key](raw[key])) config[key] = raw[key];
    else log(`proactive: settings field ${key} is not valid, using default`);
  }
  return config as ProactiveConfig;
}

function parseList(text: string): string[] {
  return text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

function parseValue(key: ProactiveKey, text: string): unknown {
  if (key === "enabled" || key === "ownerDigestEnabled")
    return { true: true, on: true, false: false, off: false }[text];
  if (Array.isArray(PROACTIVE_DEFAULTS[key])) return parseList(text);
  if (typeof PROACTIVE_DEFAULTS[key] === "string") return text;
  return /^\d+$/u.test(text) ? Number(text) : undefined;
}

/**
 * Значение `iva proactive set <ключ> <значение>`: строка → значение поля или причина отказа.
 * Списки — через запятую и заменяют прежний.
 */
export function proactiveValue(
  key: string,
  text: string,
): { readonly value: unknown } | { readonly error: string } {
  if (!Object.hasOwn(VALID, key))
    return {
      error: `unknown key ${key}; keys: ${PROACTIVE_KEYS.join(", ")}`,
    };
  // Строковые поля (время, зона) не тримим: подбитое пробелами значение обязано отклоняться.
  const input =
    typeof PROACTIVE_DEFAULTS[key as ProactiveKey] === "string"
      ? text
      : text.trim();
  const value = parseValue(key as ProactiveKey, input);
  if (!VALID[key as ProactiveKey](value))
    return { error: `${key}: ${JSON.stringify(text)} is not a valid value` };
  return { value };
}

/** Настройки с одним изменённым полем: объект `proactive` пишется целиком, соседи на месте. */
export function withProactive(
  settings: Record<string, unknown>,
  key: ProactiveKey,
  value: unknown,
): Record<string, unknown> {
  return {
    ...settings,
    proactive: { ...rawProactive(settings), [key]: value },
  };
}

/** Тихий ли час: интервал через полночь (23 → 8) и обычный (1 → 6); равные границы — тишины нет. */
export function isQuietHour(config: ProactiveConfig, hour: number): boolean {
  const { quietFromHour: from, quietToHour: to } = config;
  if (from === to) return false;
  return from < to ? hour >= from && hour < to : hour >= from || hour < to;
}

/**
 * Ждёт ли провал задания Ивы утреннего Brief: только при включённом тумблере, со слотами Brief и в
 * тихий час. Тумблер выключен или слотов нет — Brief не придёт, и wake-ход сообщает о провале сразу
 * (сбой — Alert, ADR-0020).
 */
export function failureWaitsForBrief(
  config: ProactiveConfig,
  hour: number,
): boolean {
  return (
    config.enabled && config.briefTimes.length > 0 && isQuietHour(config, hour)
  );
}

/** Что известно об отправителе пункта: имя пользователя, имя или название чата, адрес почты. */
export type Sender = {
  readonly username?: string;
  readonly name?: string;
  readonly email?: string;
};

/** Срочный ли отправитель: точное совпадение без регистра с любым из его имён. */
export function isUrgentSender(
  config: ProactiveConfig,
  sender: Sender,
): boolean {
  const names = [
    sender.username?.replace(/^@/u, ""),
    sender.name?.trim(),
    sender.email?.trim(),
  ]
    .filter((name): name is string => typeof name === "string" && name !== "")
    .map((name) => name.toLowerCase());
  return config.urgentSenders.some((urgent) =>
    names.includes(urgent.replace(/^@/u, "").toLowerCase()),
  );
}

/** Окно догона утреннего дайджеста: от ownerDigestTime до +3 часов по местному времени владельца. */
const OWNER_DIGEST_CATCHUP_MINUTES = 3 * 60;

/**
 * Пора ли утренний дайджест владельца: тумблер включён, местное время в ownerDigestTimeZone
 * наступило (но не позже трёхчасового окна догона) и сегодняшняя местная дата ещё не отмечена
 * доставкой. Часы считаются минутами от полуночи через formatToParts с hourCycle h23 — края
 * «24:00» в форматировании не возникает, а слот позже 21:00 не переносится через полночь:
 * окно догона принадлежит только своей локальной дате и после полуночи не срабатывает.
 */
export function isOwnerDigestDue(
  nowMs: number,
  config: ProactiveConfig,
  lastDeliveredDate?: string | null,
): boolean {
  const enabled = config.ownerDigestEnabled ?? PROACTIVE_DEFAULTS.ownerDigestEnabled;
  if (!enabled) return false;
  const timeZone = config.ownerDigestTimeZone ?? PROACTIVE_DEFAULTS.ownerDigestTimeZone;
  const time = config.ownerDigestTime ?? PROACTIVE_DEFAULTS.ownerDigestTime;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(new Date(nowMs));
  } catch {
    return false;
  }
  const fields: Record<string, string> = {};
  for (const part of parts)
    if (part.type !== "literal") fields[part.type] = part.value;
  const year = fields.year ?? "";
  const month = fields.month ?? "";
  const day = fields.day ?? "";
  const hour = Number(fields.hour) % 24;
  const minute = Number(fields.minute);
  if (!year || !month || !day || !Number.isFinite(minute)) return false;
  const localDate = `${year}-${month}-${day}`;
  if (lastDeliveredDate === localDate) return false;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(time);
  if (!match) return false;
  const slotMinutes = Number(match[1]) * 60 + Number(match[2]);
  const nowMinutes = hour * 60 + minute;
  // No +24h wrap: the window belongs to the slot of THIS local date only. With a wrap
  // a slot after 21:00 would fire again just after midnight under the new local date.
  const elapsed = nowMinutes - slotMinutes;
  return elapsed >= 0 && elapsed < OWNER_DIGEST_CATCHUP_MINUTES;
}
