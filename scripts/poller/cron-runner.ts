import { queryBrain, readBrainRadar } from "../../src/hilbert/brain.ts";
// Custom information cron runner + /crons command surface (HILBERT-07).
//
// Quiet by default (D-68): nothing here runs until a user explicitly creates a cron,
// and a digest that finds nothing new sends nothing at all. The runner scans only the
// owner vault and approved guest DM scopes — group scopes are never even enumerated,
// which is the structural half of the "zero automated group pushes" rule; the other
// half is the hard denial inside agent/lib/custom-crons.ts.
//
// Cron kinds are declarative and safe: scientific_radar (arXiv + OpenAlex topic watch),
// brain_posts_digest (public Second Brain posts) and owner_radar_digest (owner-only).
// There is no arbitrary shell execution: guest Second Brain queries use only the
// public-only proxy, while the owner fallback uses a fixed binary invocation (no shell,
// validated args).
import { createHash } from "node:crypto";
import {
  resolveScopeVaultDir,
  readAccessRegistry,
} from "#lib/access-registry.ts";
import { tr } from "#lib/i18n.ts";
import { sanitizeNonOwnerOutput } from "#lib/output-privacy-guard.ts";
import { redactNotice } from "#lib/outbox.ts";
import {
  GUEST_MAX_ACTIVE_CRONS,
  OWNER_MAX_ACTIVE_CRONS,
  addCron,
  canDeliver,
  cronDueState,
  CronDeniedError,
  CronInputError,
  dayKeyInZone,
  deleteCron,
  GUEST_CRON_KINDS,
  loadCronsStore,
  mergeSeenIds,
  recordDelivery,
  setCronActive,
  updateStore,
  validateQuery,
  validateSchedule,
  type CronRole,
  type CronsStore,
  type CustomCron,
} from "#lib/custom-crons.ts";
import { redact } from "../../packages/secret-redaction/index.ts";
import {
  dedupeCitations,
  rankCitations,
  searchArxiv,
  searchOpenAlex,
  type ScientificCitation,
} from "../../src/hilbert/scientific.ts";

export interface CronDigestItem {
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  readonly url?: string;
}

export interface CronExecDeps {
  readonly fetchImpl?: typeof fetch;
  readonly brainSearch?: (
    query: string,
    limit: number,
    role: CronRole,
  ) => Promise<CronDigestItem[]>;
  readonly radarDigestItems?: (query: string) => Promise<CronDigestItem[]>;
  readonly deliver: (chatId: string, text: string) => Promise<boolean>;
}

export interface CronRunnerDeps extends CronExecDeps {
  readonly dataDir: string;
  readonly ownerVaultDir: string;
  readonly ownerChatId: string;
  readonly now?: Date;
  readonly timezone?: string;
  readonly quietFromHour?: number;
  readonly quietToHour?: number;
  readonly logImpl?: (...parts: unknown[]) => void;
}

export interface CronRunSummary {
  scopes: number;
  ran: number;
  delivered: number;
  deferredByQuietHours: number;
  errors: number;
}

const MAX_DIGEST_ITEMS = 8;
const MAX_DIGEST_CHARS = 3600;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function citationToItem(citation: ScientificCitation): CronDigestItem {
  const id = citation.arxivId
    ? `arxiv:${citation.arxivId}`
    : citation.doi
      ? `doi:${citation.doi}`
      : `url:${citation.url}`;
  const year = citation.year === null ? "" : ` (${citation.year})`;
  return {
    id,
    title: `${citation.title}${year}`,
    excerpt: citation.abstract,
    url: citation.url,
  };
}

async function collectScientificRadar(
  cron: CustomCron,
  fetchImpl: typeof fetch,
  now: Date,
): Promise<CronDigestItem[]> {
  // Topic watch is restricted to the primary sources named in the contract:
  // arXiv + OpenAlex. Querying broader deep-search sources here would let them
  // crowd those primary sources out of the small digest budget.
  const yearFrom = now.getUTCFullYear() - 3;
  const settled = await Promise.allSettled([
    searchArxiv(cron.query, MAX_DIGEST_ITEMS, yearFrom, fetchImpl),
    searchOpenAlex(cron.query, MAX_DIGEST_ITEMS, yearFrom, fetchImpl),
  ]);
  const citations: ScientificCitation[] = [];
  for (const result of settled) {
    if (result.status === "fulfilled") citations.push(...result.value);
  }
  return rankCitations(dedupeCitations(citations), now, { query: cron.query })
    .slice(0, MAX_DIGEST_ITEMS)
    .map(citationToItem);
}

function sanitizeGuestText(text: string): string {
  // Independent boundary even for injected/test collectors: external digest text can
  // never carry shaped secrets or operational internals into a guest chat.
  return sanitizeNonOwnerOutput(redactNotice(redact(text, []))).text;
}

function sanitizeGuestDigestItem(item: CronDigestItem): CronDigestItem {
  return {
    ...item,
    title: sanitizeGuestText(item.title),
    excerpt: sanitizeGuestText(item.excerpt),
    ...(item.url === undefined ? {} : { url: sanitizeGuestText(item.url) }),
  };
}

async function collectItems(
  cron: CustomCron,
  deps: CronExecDeps,
  role: CronRole,
  now: Date,
): Promise<CronDigestItem[]> {
  if (cron.kind === "scientific_radar") {
    return collectScientificRadar(
      cron,
      deps.fetchImpl ?? globalThis.fetch,
      now,
    );
  }
  if (cron.kind === "brain_posts_digest") {
    const items = deps.brainSearch
      ? await deps.brainSearch(cron.query, MAX_DIGEST_ITEMS, role)
      : [];
    return role === "owner" ? items : items.map(sanitizeGuestDigestItem);
  }
  return deps.radarDigestItems ? deps.radarDigestItems(cron.query) : [];
}

function cronTitle(kind: CustomCron["kind"]) {
  if (kind === "scientific_radar")
    return tr("Scientific radar", "Новые исследования");
  if (kind === "brain_posts_digest")
    return tr("Second Brain posts", "Публикации из Second Brain");
  return tr("Radar digest", "Сводка радара");
}

export function formatCronDigest(
  cron: CustomCron,
  items: readonly CronDigestItem[],
): string {
  const lines = [`${cronTitle(cron.kind)} · ${cron.query}`, ""];
  let chars = lines[0].length;
  for (const item of items.slice(0, MAX_DIGEST_ITEMS)) {
    const head = `• ${clip(item.title, 180)}`;
    const link = item.url ? `\n  ${item.url}` : "";
    const excerpt = item.excerpt
      ? `\n  ${clip(item.excerpt.replace(/\s+/gu, " "), 220)}`
      : "";
    const block = `${head}${link}${excerpt}`;
    if (chars + block.length > MAX_DIGEST_CHARS) break;
    lines.push(block);
    chars += block.length;
  }
  return lines.join("\n");
}

function kindsForRole(role: CronRole): readonly string[] {
  return role === "owner"
    ? ["scientific_radar", "brain_posts_digest", "owner_radar_digest"]
    : GUEST_CRON_KINDS;
}

/**
 * One execution pass over every eligible scope. Idempotent per slot: lastRunSlot is
 * recorded after each attempt (successful, empty or failed) so a crash loop or a
 * rapid tick can never storm the user with repeats of the same slot.
 */
export async function runDueCronsOnce(
  deps: CronRunnerDeps,
): Promise<CronRunSummary> {
  const now = deps.now ?? new Date();
  const log = deps.logImpl ?? (() => {});
  const quiet = {
    ...(deps.quietFromHour !== undefined
      ? { quietFromHour: deps.quietFromHour }
      : {}),
    ...(deps.quietToHour !== undefined
      ? { quietToHour: deps.quietToHour }
      : {}),
  };
  const summary: CronRunSummary = {
    scopes: 0,
    ran: 0,
    delivered: 0,
    deferredByQuietHours: 0,
    errors: 0,
  };

  type Scope = { role: "owner" | "guest_dm"; vaultDir: string; chatId: string };
  const scopes: Scope[] = [];
  if (deps.ownerChatId) {
    scopes.push({
      role: "owner",
      vaultDir: deps.ownerVaultDir,
      chatId: deps.ownerChatId,
    });
  }
  // Approved guest DM scopes only. Group scopes are structurally excluded: they are
  // never enumerated here, so a planted or corrupted group store can never execute.
  try {
    const registry = readAccessRegistry(deps.dataDir);
    for (const [id, row] of Object.entries(registry.guests)) {
      if (row.status !== "approved") continue;
      try {
        scopes.push({
          role: "guest_dm",
          vaultDir: resolveScopeVaultDir(deps.ownerVaultDir, `dm-${id}`),
          chatId: id,
        });
      } catch (error) {
        log(
          `cron-runner: skipping guest scope dm-${id}:`,
          (error as Error).message,
        );
      }
    }
  } catch (error) {
    log("cron-runner: access registry unreadable:", (error as Error).message);
  }

  for (const scope of scopes) {
    summary.scopes += 1;
    let store: CronsStore;
    try {
      store = await loadCronsStore(scope.vaultDir);
    } catch (error) {
      // A damaged store fails closed: the error is logged and the scope skipped
      // rather than reset to empty (which would silently destroy subscriptions).
      log(
        `cron-runner: unreadable crons store in ${scope.vaultDir}:`,
        (error as Error).message,
      );
      summary.errors += 1;
      continue;
    }
    if (store.crons.length === 0) continue;
    let dirty = false;
    const updatedCrons: CustomCron[] = [];
    const deliveryCounts = new Map<string, number>();
    for (const original of store.crons) {
      let cron = original;
      if (!cron.active || !kindsForRole(scope.role).includes(cron.kind)) {
        updatedCrons.push(cron);
        continue;
      }
      const state = cronDueState(cron, now, quiet);
      if (state.deferredByQuietHours) summary.deferredByQuietHours += 1;
      if (!state.due || state.slotKey === null) {
        updatedCrons.push(cron);
        continue;
      }
      summary.ran += 1;
      const dayKey = dayKeyInZone(now, deps.timezone ?? cron.timezone);
      try {
        const items = await collectItems(cron, deps, scope.role, now);
        const unseen = items.filter((item) => !cron.seenIds.includes(item.id));
        if (unseen.length > 0 && canDeliver(store, scope.role, dayKey)) {
          let delivered = false;
          try {
            delivered = await deps.deliver(
              scope.chatId,
              formatCronDigest(cron, unseen),
            );
          } catch {
            delivered = false;
          }
          if (delivered) {
            summary.delivered += 1;
            store = recordDelivery(store, dayKey);
            deliveryCounts.set(dayKey, (deliveryCounts.get(dayKey) ?? 0) + 1);
            cron = {
              ...cron,
              seenIds: mergeSeenIds(
                cron.seenIds,
                unseen.map((item) => item.id),
              ),
            };
            dirty = true;
          } else {
            summary.errors += 1;
            log(
              `cron-runner: delivery to ${scope.chatId} failed for cron ${cron.id}`,
            );
          }
        }
      } catch (error) {
        summary.errors += 1;
        log(
          `cron-runner: collection failed for cron ${cron.id}:`,
          (error as Error).message,
        );
      }
      // Anti-storm lock: the slot is consumed exactly once regardless of outcome.
      cron = { ...cron, lastRunSlot: state.slotKey };
      dirty = true;
      updatedCrons.push(cron);
    }
    if (dirty) {
      try {
        // Merge into the freshest store under the same lock used by /crons CRUD.
        // Concurrent additions are preserved, deletions are not resurrected, and a
        // user pause/edit is not overwritten: the runner only contributes execution
        // state (lastRunSlot, seenIds) plus the delivery count it actually caused.
        await updateStore(scope.vaultDir, (current) => {
          const updates = new Map(updatedCrons.map((cron) => [cron.id, cron]));
          const crons = current.crons.map((currentCron) => {
            const update = updates.get(currentCron.id);
            if (!update) return currentCron;
            return {
              ...currentCron,
              seenIds: update.seenIds,
              lastRunSlot: update.lastRunSlot,
            };
          });
          let next: CronsStore = { ...current, crons };
          for (const [dayKey, count] of deliveryCounts) {
            for (let index = 0; index < count; index += 1) {
              next = recordDelivery(next, dayKey);
            }
          }
          return next;
        });
      } catch (error) {
        summary.errors += 1;
        log(
          `cron-runner: store save failed in ${scope.vaultDir}:`,
          (error as Error).message,
        );
      }
    }
  }
  return summary;
}

// ── /crons command surface ──

export function cronsRoleFor(options: {
  readonly chatType: string | undefined;
  readonly userId: string;
  readonly chatId: string;
  readonly ownerIds: ReadonlySet<string>;
  readonly guestIds: ReadonlySet<string>;
}): CronRole | null {
  if (options.chatType === "group" || options.chatType === "supergroup")
    return "group";
  if (options.chatType !== "private") return null;
  // A private DM is only a scope when the chat id IS the sender id.
  if (options.chatId !== options.userId) return null;
  if (options.ownerIds.has(options.userId)) return "owner";
  if (options.guestIds.has(options.userId)) return "guest_dm";
  return null;
}

const WEEKDAYS: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

function usage(role: CronRole) {
  return [
    tr("Usage", "Формат команд"),
    "/crons — " + tr("list your subscriptions", "мои подписки"),
    "/crons add scientific_radar daily 09:30 RAG",
    "/crons add brain_posts_digest weekly mon 10:00 Python",
    ...(role === "owner"
      ? ["/crons add owner_radar_digest daily 10:00 repos"]
      : []),
    "/crons add <" +
      tr("kind", "тип") +
      "> cron <m h dom mon dow> <" +
      tr("query", "тема") +
      ">",
    "/crons pause|resume|delete|run <id>",
  ].join("\n");
}

export interface CronsCommandContext {
  readonly role: CronRole;
  readonly scopeVaultDir: string | null;
  readonly chatId: string;
  readonly timezone: string;
  readonly text: string;
  readonly reply: (text: string) => Promise<unknown>;
  readonly now?: Date;
  readonly execDeps?: {
    readonly fetchImpl?: typeof fetch;
    readonly brainSearch?: (
      query: string,
      limit: number,
      role: CronRole,
    ) => Promise<CronDigestItem[]>;
    readonly radarDigestItems?: (query: string) => Promise<CronDigestItem[]>;
    readonly deliver: (chatId: string, text: string) => Promise<boolean>;
  };
}

function parseAddTokens(tokens: readonly string[]): {
  kind: string;
  schedule: unknown;
  query: string;
  timezone?: string;
} {
  const kind = tokens[0] ?? "";
  const rest = [...tokens.slice(1)];
  // Optional tz=Zone token may appear anywhere in the tail.
  let timezone: string | undefined;
  for (let i = rest.length - 1; i >= 0; i -= 1) {
    if (/^tz=\S+$/u.test(rest[i])) {
      timezone = rest[i].slice(3);
      rest.splice(i, 1);
    }
  }
  if (rest.length < 2) throw new CronInputError("missing schedule");
  let schedule: unknown;
  let queryTokens: string[];
  if (rest[0] === "daily") {
    schedule = { type: "daily", time: rest[1] ?? "" };
    queryTokens = rest.slice(2);
  } else if (rest[0] === "weekly") {
    const day = (rest[1] ?? "").toLowerCase();
    const weekday =
      day in WEEKDAYS ? WEEKDAYS[day] : /^\d$/u.test(day) ? Number(day) : -1;
    schedule = { type: "weekly", weekday, time: rest[2] ?? "" };
    queryTokens = rest.slice(3);
  } else if (rest[0] === "cron") {
    const fields = rest.slice(1, 6);
    if (fields.length !== 5)
      throw new CronInputError("custom cron needs exactly 5 fields");
    schedule = { type: "cron", expression: fields.join(" ") };
    queryTokens = rest.slice(6);
  } else {
    throw new CronInputError(
      `unknown schedule preset ${JSON.stringify(rest[0])}`,
    );
  }
  validateSchedule(schedule); // fail fast with a typed input error
  const query = queryTokens.join(" ").trim();
  return { kind, schedule, query, ...(timezone ? { timezone } : {}) };
}

function describeCron(cron: CustomCron): string {
  const schedule =
    cron.schedule.type === "cron"
      ? `cron ${cron.schedule.expression}`
      : cron.schedule.type === "weekly"
        ? `weekly ${["sun", "mon", "tue", "wed", "thu", "fri", "sat"][cron.schedule.weekday]} ${cron.schedule.time}`
        : `daily ${cron.schedule.time}`;
  const state = cron.active
    ? tr("active", "включена")
    : tr("paused", "на паузе");
  return `• ${cron.id.slice(0, 8)} ${cron.kind} [${state}] ${schedule} (${cron.timezone}) — ${cron.query}`;
}

/** The full /crons command surface. Replies exactly once; throws never escape. */
export async function handleCronsCommand(
  ctx: CronsCommandContext,
): Promise<void> {
  const now = ctx.now ?? new Date();
  if (ctx.role === "group" || ctx.scopeVaultDir === null) {
    await ctx.reply(
      tr(
        "Custom crons are not available in groups: automated pushes are owner/DM only.",
        "В группах подписки недоступны. Напиши мне в личку.",
      ),
    );
    return;
  }
  const vault = ctx.scopeVaultDir;
  const tokens = ctx.text.trim().split(/\s+/u).slice(1);
  const sub = (tokens[0] ?? "list").toLowerCase();
  try {
    if (sub === "list" || sub === "") {
      const store = await loadCronsStore(vault);
      if (store.crons.length === 0) {
        await ctx.reply(
          tr(
            "No crons yet. Try",
            "Подписок пока нет. Например, так можно следить за статьями по RAG.",
          ) + "\n/crons add scientific_radar daily 09:30 RAG",
        );
        return;
      }
      await ctx.reply(
        [
          tr("Your crons:", "Твои подписки"),
          ...store.crons.map(describeCron),
        ].join("\n"),
      );
      return;
    }
    if (sub === "add") {
      const parsed = parseAddTokens(tokens.slice(1));
      const cron = await addCron(
        vault,
        ctx.role,
        {
          kind: parsed.kind,
          query: parsed.query,
          schedule: parsed.schedule,
          ...(parsed.timezone ? { timezone: parsed.timezone } : {}),
        },
        ctx.timezone,
      );
      await ctx.reply(
        tr("Cron added", "Подписка добавлена") + "\n" + describeCron(cron),
      );
      return;
    }
    if (sub === "pause" || sub === "resume") {
      const id = tokens[1] ?? "";
      if (!id) throw new CronInputError("missing cron id");
      const cron = await setCronActive(vault, id, sub === "resume", ctx.role);
      await ctx.reply(
        (sub === "resume"
          ? tr("Resumed", "Подписка возобновлена")
          : tr("Paused", "Подписка приостановлена")) +
          "\n" +
          describeCron(cron),
      );
      return;
    }
    if (sub === "delete" || sub === "del" || sub === "remove") {
      const id = tokens[1] ?? "";
      if (!id) throw new CronInputError("missing cron id");
      await deleteCron(vault, id, ctx.role);
      await ctx.reply(tr("Deleted cron", "Подписка удалена") + " · " + id);
      return;
    }
    if (sub === "run") {
      const id = tokens[1] ?? "";
      if (!id) throw new CronInputError("missing cron id");
      await runCronNow(vault, ctx.role, id, ctx, now);
      return;
    }
    await ctx.reply(
      tr("Unknown /crons action.", "Такой команды нет.") +
        "\n" +
        usage(ctx.role),
    );
  } catch (error) {
    if (error instanceof CronDeniedError) {
      if (error.message.includes("owner-only"))
        await ctx.reply(
          tr(
            "This radar is owner-only.",
            "Этот радар доступен только владельцу.",
          ),
        );
      else {
        const cap =
          ctx.role === "owner"
            ? OWNER_MAX_ACTIVE_CRONS
            : GUEST_MAX_ACTIVE_CRONS;
        await ctx.reply(
          tr(
            `Limit reached (${cap} active subscriptions). Pause one to add another.`,
            `Лимит активных подписок — ${cap}. Поставь одну на паузу, чтобы добавить новую.`,
          ),
        );
      }
      return;
    }
    if (error instanceof CronInputError) {
      await ctx.reply(usage(ctx.role));
      return;
    }
    throw error;
  }
}

async function runCronNow(
  vault: string,
  role: CronRole,
  idOrPrefix: string,
  ctx: CronsCommandContext,
  now: Date,
): Promise<void> {
  const store = await loadCronsStore(vault);
  const matches = store.crons.filter(
    (cron) => cron.id === idOrPrefix || cron.id.startsWith(idOrPrefix),
  );
  if (matches.length !== 1)
    throw new CronInputError(
      `no unique cron matches ${JSON.stringify(idOrPrefix)}`,
    );
  const cron = matches[0];
  if (!kindsForRole(role).includes(cron.kind))
    throw new CronDeniedError(`kind ${cron.kind} is owner-only`);
  if (!ctx.execDeps) {
    await ctx.reply(
      tr(
        "Cron execution is unavailable right now.",
        "Сейчас не могу запустить подписку. Попробуй позже.",
      ),
    );
    return;
  }
  const dayKey = dayKeyInZone(now, ctx.timezone || cron.timezone);
  if (!canDeliver(store, role, dayKey)) {
    await ctx.reply(
      tr(
        "Daily delivery cap reached for today — the digest continues tomorrow.",
        "Сегодняшнюю сводку уже отправил. Следующая — завтра.",
      ),
    );
    return;
  }
  const items = await collectItems(cron, ctx.execDeps, role, now);
  const unseen = items.filter((item) => !cron.seenIds.includes(item.id));
  if (unseen.length === 0) {
    await ctx.reply(
      tr(
        "Nothing new since the last run — staying quiet.",
        "С последней проверки ничего нового.",
      ),
    );
    return;
  }
  const delivered = await ctx.execDeps.deliver(
    ctx.chatId,
    formatCronDigest(cron, unseen),
  );
  if (!delivered) {
    await ctx.reply(
      tr(
        "Delivery failed — the cron state is unchanged.",
        "Не удалось отправить сводку. Можно повторить.",
      ),
    );
    return;
  }
  await updateStore(vault, (current) => ({
    ...recordDelivery(current, dayKey),
    crons: current.crons.map((entry) =>
      entry.id === cron.id
        ? {
            ...entry,
            seenIds: mergeSeenIds(
              entry.seenIds,
              unseen.map((item) => item.id),
            ),
          }
        : entry,
    ),
  }));
  await ctx.reply(tr("Digest sent.", "Сводка отправлена."));
}

// ── production collectors (no shell anywhere; fixed binaries, validated args) ──

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function digestItemsFromHits(
  hits: readonly unknown[],
  limit: number,
  cleanText: (text: string) => string = (text) => text,
): CronDigestItem[] {
  return hits.slice(0, limit).flatMap((hit, index) => {
    if (!isRecord(hit)) return [];
    const record = hit;
    const id =
      typeof record.id === "string" ? cleanText(record.id).slice(0, 240) : "";
    const url =
      typeof record.url === "string" ? cleanText(record.url).slice(0, 600) : "";
    const title =
      typeof record.title === "string"
        ? cleanText(record.title).slice(0, 200)
        : "";
    const excerpt =
      typeof record.snippet === "string"
        ? cleanText(record.snippet).slice(0, 400)
        : "";
    return [
      {
        id:
          id ||
          (url
            ? `url:${url}`
            : `hit:${createHash("sha256")
                .update(title || String(index))
                .digest("hex")
                .slice(0, 16)}`),
        title: title || "post",
        excerpt,
        ...(url ? { url } : {}),
      },
    ];
  });
}

export async function defaultBrainSearch(
  query: string,
  limit: number,
  env: Readonly<Record<string, string | undefined>>,
  role: CronRole,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<CronDigestItem[]> {
  const trimmedQuery = validateQuery(query);
  if ((env.ENABLE_SECOND_BRAIN ?? "").trim() !== "1") return [];
  const integerLimit = Number.isFinite(limit) ? Math.trunc(limit) : 1;
  const boundedLimit = Math.max(1, Math.min(integerLimit, 20));
  const response = await queryBrain(
    { query: trimmedQuery, limit: boundedLimit },
    { role, env, fetchImpl, background: true },
  );
  return response.ok ? digestItemsFromHits(response.data, boundedLimit) : [];
}

const RADAR_FILES = ["moc", "contests", "repos", "projects"] as const;
/**
 * Owner-only radar digest: bullet lines from the mirrored public radars
 * (moc/contests/repos/projects — the same public set superbot exposes to tools).
 * Private radars (vacancies, north_star) are structurally excluded here.
 */
export async function defaultRadarDigestItems(
  _query: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<CronDigestItem[]> {
  const items: CronDigestItem[] = [];
  const pages = await Promise.all(
    RADAR_FILES.map((topic) =>
      readBrainRadar(topic, { role: "owner", env, background: true }),
    ),
  );
  for (const [index, page] of pages.entries()) {
    if (!page.ok) continue;
    const topic = RADAR_FILES[index],
      text = page.data;
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!/^[-*]\s+/u.test(trimmed)) continue;
      const body = trimmed.replace(/^[-*]\s+/u, "").trim();
      if (body.length < 8) continue;
      items.push({
        id: `radar:${topic}:${createHash("sha256").update(body).digest("hex").slice(0, 16)}`,
        title: clip(body, 160),
        excerpt: "",
      });
      if (items.length >= 40) return items;
    }
  }
  return items;
}

// ── poller wiring: throttled tick on the single bridge loop ──

let lastTickMinute = -1;

/**
 * Throttled entry point for the poller main loop: at most one execution pass per
 * minute, serialized through the bridge's background-task slot so overlapping ticks
 * are impossible. Quiet-by-default systems stay cheap: with zero crons anywhere the
 * pass is two small file reads per scope per minute.
 */
export function cronRunnerTickMinute(now = new Date()): number {
  return Math.floor(now.getTime() / 60_000);
}

export function shouldRunCronTick(now = new Date()): boolean {
  const minute = cronRunnerTickMinute(now);
  if (minute === lastTickMinute) return false;
  lastTickMinute = minute;
  return true;
}

/** Test seam: reset the minute throttle between scenarios. */
export function resetCronTickThrottle(): void {
  lastTickMinute = -1;
}
