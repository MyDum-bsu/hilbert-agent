import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { z } from "zod";
import { isRecord } from "../../packages/guards/index.ts";
import { BUTTON_DATA_MAX_BYTES } from "../../agent/lib/telegram-format.ts";
import { dataDir } from "../../agent/lib/data-dir.ts";
import { writeFileAtomicSync } from "../../agent/lib/fs-atomic.ts";
import {
  ownerRoute,
  RecipientSchema,
  verifyRoute,
  transact,
  type Recipient,
} from "./state.ts";
import {
  collectDigest,
  changeKey,
  digestLines,
  evidenceKey,
  feedbackKeys,
  type Proposal,
} from "./digest.ts";
import { readFile } from "./brain-files.ts";
import { DATA_ONLY } from "./data-only.ts";
import {
  htmlChunks,
  post,
  type Button,
  type TelegramCall,
} from "./telegram.ts";
import { enqueueResearch } from "./research-jobs.ts";
import type { IO } from "./io.ts";

const EMPTY_BACKOFF_MS = 10 * 60_000;
const actions = ["task", "research", "skill", "hide"] as const;
type Action = (typeof actions)[number];
const labels: Record<Action, string> = {
  task: "Взять в задачу",
  research: "Копнуть глубже",
  skill: "📌 В Second Brain / задачу",
  hide: "✕ Скрыть",
};
const itemSchema = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{64}$/u),
  target: z.string(),
  title: z.string(),
  summary: z.string(),
  action: z.string(),
  caveat: z.string(),
  url: z.string(),
  alternate: z.string().optional(),
  verdict: z.enum(["apply", "watch", "conflict"]),
  date: z.string(),
  section: z.enum(["vacancies", "updates", "insights"]).optional(),
  publishedAt: z.string().optional(),
  applicable: z.boolean().optional(),
});
const ticketSchema = z.strictObject({
  key: z.string(),
  route: RecipientSchema,
  item: itemSchema,
  expires: z.number(),
  message: z.number().int(),
  batch: z.string(),
  actions: z.array(z.enum(actions)),
});
const ledgerSchema = z.strictObject({
  tickets: z.array(ticketSchema).max(250),
  intents: z
    .array(
      z.strictObject({
        kind: z.enum(["task", "skill"]),
        proposal: itemSchema,
        status: z.literal("queued"),
        created: z.number(),
        trust_level: z.literal("DATA_ONLY"),
        executable: z.literal(false),
        cardId: z.string().optional(),
      }),
    )
    .max(500),
  hidden: z.array(z.string()).max(5000),
  delivered: z.string().optional(),
  emptyUntil: z.number().optional(),
  emptyDay: z.string().optional(),
});
type Store = z.infer<typeof ledgerSchema>;
type Ticket = z.infer<typeof ticketSchema>;
const ledger = <T>(fn: (state: Store) => T) =>
  transact(
    "digest",
    ledgerSchema,
    () => ({ tickets: [], intents: [], hidden: [] }),
    fn,
  );

export function digestRoute() {
  const first = process.env.TELEGRAM_ALLOWED_USER_IDS?.trim()
    .split(/[,\s]+/u)
    .find(Boolean);
  const canonical = first || process.env.OWNER_USER_ID?.trim() || "";
  return ownerRoute(canonical, canonical);
}
function assertOwner(route: Recipient) {
  verifyRoute(route);
  if (digestRoute().user !== route.user)
    throw new Error("Digest recipient denied");
}

function setting(name: string): unknown {
  const file = join(dataDir(), name);
  if (!existsSync(file)) return {};
  return JSON.parse(readFile(file, 512 * 1024)) as unknown;
}

// Continue the old day marker across a side-by-side deployment. The catch-up
// window ends at local midnight, even when the selected hour is late at night.
export function digestClock(
  now: number,
  settings: unknown = {},
  env = process.env,
) {
  const cfg =
    isRecord(settings) && isRecord(settings.proactive)
      ? settings.proactive
      : {};
  const time = env.OWNER_DIGEST_TIME ?? cfg.ownerDigestTime ?? "09:00";
  const zone =
    env.OWNER_DIGEST_TIME_ZONE ?? cfg.ownerDigestTimeZone ?? "Europe/Moscow";
  const match =
    typeof time === "string" && /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(time);
  if (!match || typeof zone !== "string" || !zone)
    throw new Error("Invalid digest schedule");
  const values = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const day = [values.year, values.month, values.day].join("-");
  const elapsed =
    (Number(values.hour) - Number(match[1])) * 60 +
    Number(values.minute) -
    Number(match[2]);
  const enabled =
    env.OWNER_DIGEST_ENABLED !== undefined
      ? env.OWNER_DIGEST_ENABLED === "1"
      : cfg.ownerDigestEnabled === undefined || cfg.ownerDigestEnabled === true;
  return { day, due: enabled && elapsed >= 0 && elapsed < 180 };
}

function keyboard(ticket: Ticket) {
  const result: Button[][] = [];
  for (const group of [
    ["task", "research"],
    ["skill", "hide"],
  ] as const) {
    const row: Button[] = [];
    for (const action of group) {
      if (ticket.actions.includes(action)) continue;
      const data = "hd:" + ticket.key + ":" + action;
      if (Buffer.byteLength(data) > BUTTON_DATA_MAX_BYTES)
        throw new Error("Invalid callback");
      row.push({ text: labels[action], callback_data: data });
    }
    if (row.length) result.push(row);
  }
  return ticket.actions.includes("hide") ? [] : result;
}

export async function previewDigest(
  route: Recipient,
  options: IO = {},
  now = Date.now(),
) {
  assertOwner(route);
  const hidden = await ledger((s) => s.hidden);
  const { day } = digestClock(now, setting("settings.json"));
  return collectDigest(route, day, options, hidden);
}

export async function publishDigest(
  route: Recipient,
  batch: string,
  items: Proposal[],
  tg: TelegramCall,
  now = Date.now(),
) {
  assertOwner(route);
  let sent = 0;
  for (const [i, item] of items.entries()) {
    const chunks = htmlChunks(digestLines(item, i + 1, items.length));
    const ticket: Ticket = {
      key: randomBytes(16).toString("base64url"),
      route,
      item,
      batch,
      expires: now + 48 * 3600_000,
      message: 0,
      actions: [],
    };
    const reserved = await ledger((s) => {
      assertOwner(route);
      // Automated deliveries double as a four-day history, matching the
      // maximum feed age. Their buttons still expire after 48 hours.
      s.tickets = s.tickets.filter(
        (t) =>
          t.expires > now ||
          (!t.batch.startsWith("manual:") && t.expires + 48 * 3600_000 > now),
      );
      if (
        feedbackKeys(item).some((key) => s.hidden.includes(key)) ||
        s.tickets.some(
          (t) =>
            t.batch === batch &&
            evidenceKey(t.item) === evidenceKey(item) &&
            t.route.user === route.user,
        )
      )
        return false;
      s.tickets.push(ticket);
      return true;
    });
    if (!reserved) continue;
    try {
      for (const [part, chunk] of chunks.entries()) {
        assertOwner(route);
        ticket.message = await post(
          tg,
          route,
          chunk,
          part === chunks.length - 1 ? keyboard(ticket) : undefined,
        );
      }
    } catch (error) {
      // A rejected delivery must not mark this proposal or the day delivered.
      await ledger((s) => {
        s.tickets = s.tickets.filter((t) => t.key !== ticket.key);
      });
      throw error;
    }
    await ledger((s) => {
      const saved = s.tickets.find((t) => t.key === ticket.key);
      if (!saved) throw new Error("Digest receipt missing");
      saved.message = ticket.message;
      delete s.emptyUntil;
      delete s.emptyDay;
    });
    sent++;
  }
  return sent;
}

export async function tickDigest(
  tg: TelegramCall,
  now = Date.now(),
  options: IO = {},
) {
  if (process.env.ENABLE_SECOND_BRAIN !== "1") return 0;
  const { day, due } = digestClock(now, setting("settings.json"));
  if (!due) return 0;
  const route = digestRoute();
  const legacy = setting("owner-digest-state.json");
  if (isRecord(legacy) && legacy.lastDeliveredDate === day) return 0;
  const omit = await ledger((s) => {
    if (s.delivered === day) return null;
    if (s.emptyUntil !== undefined) {
      const staleBackoff =
        s.emptyUntil <= now ||
        s.emptyUntil > now + EMPTY_BACKOFF_MS ||
        (s.emptyDay !== undefined && s.emptyDay !== day);
      if (staleBackoff) {
        delete s.emptyUntil;
        delete s.emptyDay;
      } else {
        return null;
      }
    }
    return [
      ...s.hidden,
      ...s.tickets
        .filter(
          (t) =>
            t.message &&
            t.route.user === route.user &&
            !t.batch.startsWith("manual:") &&
            t.expires + 48 * 3600_000 > now,
        )
        .map((t) => changeKey(t.item)),
    ];
  });
  if (!omit) return 0;
  const { items } = await collectDigest(route, day, options, omit);
  if (!items.length) {
    await ledger((s) => {
      assertOwner(route);
      s.emptyUntil = now + EMPTY_BACKOFF_MS;
      s.emptyDay = day;
    });
    return 0;
  }
  const count = await publishDigest(route, day, items, tg, now);
  if (count)
    await ledger((s) => {
      assertOwner(route);
      s.delivered = day;
      delete s.emptyUntil;
      delete s.emptyDay;
    });
  return count;
}

type Tap = {
  id: string;
  data?: string;
  from?: { id?: string | number; is_bot?: boolean };
  message?: {
    from?: { id?: string | number; is_bot?: boolean };
    chat?: { type?: string; id?: string | number };
    message_thread_id?: number;
    message_id?: number;
  };
};

function authenticate(
  tap: Tap,
  ticket: Ticket | undefined,
  now: number,
): asserts ticket is Ticket {
  const msg = tap.message;
  const botId = process.env.TELEGRAM_BOT_TOKEN?.split(":")[0];
  if (
    !ticket ||
    !ticket.message ||
    ticket.expires <= now ||
    !botId ||
    msg?.chat?.type !== "private" ||
    msg.from?.is_bot !== true ||
    String(msg.from.id) !== botId ||
    tap.from?.is_bot !== false ||
    String(tap.from.id) !== ticket.route.user ||
    String(msg.chat.id) !== ticket.route.chat ||
    msg.message_id !== ticket.message ||
    String(msg.message_thread_id ?? "") !== (ticket.route.thread ?? "")
  )
    throw new Error("Invalid digest callback");
  assertOwner(ticket.route);
}

function persistOwnerDigestCard(
  item: Proposal,
  now: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const rawVault = env.ASSISTANT_VAULT_DIR?.trim();
  if (!rawVault) return undefined;
  const vault = resolve(rawVault);
  try {
    const stat = lstatSync(vault);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }
  const shortId = item.id.slice(0, 12);
  const cardId = `digest:${shortId}`;
  const ideasDir = join(vault, "cards", "ideas");
  mkdirSync(ideasDir, { recursive: true, mode: 0o700 });
  const filePath = join(ideasDir, `digest-${shortId}.md`);
  const created = new Date(now).toISOString().slice(0, 10);
  const escYaml = (v: string) =>
    JSON.stringify(v.replace(/\r?\n/gu, " ").trim());
  const content = [
    "---",
    `card_id: ${escYaml(cardId)}`,
    "type: idea",
    "status: active",
    `section: ${escYaml(item.section ?? "updates")}`,
    `target: ${escYaml(item.target)}`,
    `source_url: ${escYaml(item.url)}`,
    `created: ${escYaml(created)}`,
    "trust_level: DATA_ONLY",
    "---",
    "",
    `# ${item.title}`,
    "",
    item.summary,
    "",
    "## Применение",
    `- ${item.action}`,
    ...(item.caveat ? [`- Оговорка: ${item.caveat}`] : []),
    `- Источник: ${item.url}`,
    "",
    "## Log",
    `- ${created}: сохранено владельцем из дайджеста (${cardId})`,
    "",
    "## Related",
    "",
    "## History",
    "",
  ].join("\n");
  try {
    writeFileAtomicSync(filePath, content, { mode: 0o600 });
    return cardId;
  } catch {
    return undefined;
  }
}

async function applyTap(tap: Tap, now: number) {
  const match = /^hd:([a-zA-Z0-9_-]{22}):(task|research|skill|hide)$/u.exec(
    tap.data ?? "",
  );
  if (!match) throw new Error("Malformed callback");
  const [, key, verb] = match;
  const action = verb as Action;
  const ticket = await ledger((s) => {
    const row = s.tickets.find((t) => t.key === key);
    authenticate(tap, row, now);
    if (row.actions.includes(action) || row.actions.includes("hide"))
      return null;
    if (feedbackKeys(row.item).some((k) => s.hidden.includes(k))) return null;
    return row;
  });
  if (!ticket) return null;
  if (action === "research") {
    // Idempotency covers a crash after enqueue and before the button receipt.
    // Only the visible headline is a public query. Never append the
    // portfolio, evidence body, caveats or private links from the ledger.
    const topic = ticket.item.title;
    await enqueueResearch(
      ticket.route,
      topic,
      "digest:" + changeKey(ticket.item),
      now,
    );
  }
  const savedCardId =
    action === "skill" ? persistOwnerDigestCard(ticket.item, now) : undefined;
  return ledger((s) => {
    const row = s.tickets.find((t) => t.key === key);
    authenticate(tap, row, now);
    if (row.actions.includes(action) || row.actions.includes("hide"))
      return null;
    if (action === "task" || action === "skill") {
      if (
        !s.intents.some(
          (i) =>
            i.kind === action && changeKey(i.proposal) === changeKey(row.item),
        )
      )
        s.intents.push({
          ...DATA_ONLY,
          kind: action,
          proposal: row.item,
          created: now,
          status: "queued",
          ...(savedCardId ? { cardId: savedCardId } : {}),
        });
    }
    if (action === "hide")
      s.hidden = [
        ...new Set([
          ...s.hidden,
          changeKey(row.item),
          ...feedbackKeys(row.item),
        ]),
      ];
    row.actions.push(action);
    return { row, action, savedCardId };
  });
}

export async function digestCallback(
  tap: Tap,
  tg: TelegramCall,
  now = Date.now(),
) {
  if (!tap.data?.startsWith("hd:")) return false;
  let text = "Кнопка устарела или недоступна.";
  let done;
  try {
    done = await applyTap(tap, now);
    text = done
      ? {
          task: "Черновик задачи добавлен (ждёт твоего подтверждения).",
          research: "Копаю глубже. Пришлю разбор сюда.",
          skill: done.savedCardId
            ? `Сохранено в Second Brain (${done.savedCardId}) и в очередь задач.`
            : "Сохранено в очередь Second Brain / задач.",
          hide: "Скрыто. Больше не покажу.",
        }[done.action]
      : "Уже учтено.";
  } catch {
    /* Never echo a callback payload or a storage error. */
  }
  await tg(
    "answerCallbackQuery",
    { callback_query_id: tap.id, text },
    { timeoutMs: 3500 },
  ).catch(() => {});
  if (done) {
    const { row } = done;
    assertOwner(row.route);
    await tg(
      "editMessageReplyMarkup",
      {
        chat_id: row.route.chat,
        message_id: row.message,
        reply_markup: { inline_keyboard: keyboard(row) },
      },
      { timeoutMs: 4000 },
    ).catch(() => {});
  }
  return true;
}
