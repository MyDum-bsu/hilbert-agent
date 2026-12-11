// Owner morning digest: a deterministic, offline-first assembly of the four contracted
// blocks (watchlist deltas, curated AI posts, contests and Minsk events, ML/AI hiring
// dynamics) into one Telegram HTML message for the owner's private chat.
//
// Security contract:
//   - Delivery is exact-owner only: assertOwnerDigestTarget fails closed on any
//     non-owner role, group/negative chat id, guest id or chat/user mismatch.
//   - Every external string (Second Brain markdown, proxy payloads) is redacted and
//     sanitized inbound; a line that carries an attack signal is omitted, never echoed.
//   - The digest is DATA_ONLY and never executable; untrusted text is HTML-escaped and
//     only strict https links are rendered clickable.
//   - The only persistence is the vacancy snapshot inside the caller's dataDir
//     (`digest-vacancy-snapshot.json`, mode 0600, atomic write).
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeFileAtomicSync } from "./fs-atomic.ts";
import {
  openAndReadRegularTokenFile,
  readSafePublicProxyTokenFile,
} from "./owner-token-guard.ts";
import { hasInboundAttackSignal, sanitizeInbound } from "./security-gate.ts";
import { scanAndRedactInboundSecrets } from "./inbound-secret-filter.ts";
import { allowedTelegramUsers, isOwnerUserId } from "./telegram-allowlist.ts";
import { listWatchItems, pollWatchlist } from "./watchlist.ts";

// ── Owner target ─────────────────────────────────────────────────────────────

export const OWNER_DIGEST_TARGET_DENIED = "owner_digest_target_denied";

/** Typed fail-closed error for every owner-digest target violation. */
export class OwnerDigestTargetError extends Error {
  readonly code = OWNER_DIGEST_TARGET_DENIED;
  constructor(reason: string) {
    super(`${OWNER_DIGEST_TARGET_DENIED}: ${reason}`);
    this.name = "OwnerDigestTargetError";
  }
}

export type OwnerDigestTarget = {
  readonly role: "owner";
  readonly chatId: string;
  readonly userId: string;
};

const POSITIVE_ID = /^[1-9]\d*$/u;

/**
 * Normalizes the exact owner private-chat identity or throws fail-closed: the role
 * must be exactly "owner", both ids positive numeric, chat and user identical (a
 * private chat), and the user must be the canonical owner — the FIRST entry of
 * TELEGRAM_ALLOWED_USER_IDS when that list is configured (the same semantics as
 * ownerChat), never merely any allowlisted user. A configured OWNER_USER_ID must
 * also match, and the installation owner authorization is still enforced.
 */
export function assertOwnerDigestTarget(
  target: unknown,
  env: Readonly<Record<string, string | undefined>>,
): OwnerDigestTarget {
  if (typeof target !== "object" || target === null)
    throw new OwnerDigestTargetError("target is not an object");
  const raw = target as Record<string, unknown>;
  if (raw.role !== "owner") throw new OwnerDigestTargetError("role is not owner");
  const rawChatId = raw.chatId;
  const rawUserId = raw.userId;
  const chatId =
    typeof rawChatId === "string" || typeof rawChatId === "number"
      ? String(rawChatId).trim()
      : "";
  const userId =
    typeof rawUserId === "string" || typeof rawUserId === "number"
      ? String(rawUserId).trim()
      : "";
  if (!POSITIVE_ID.test(chatId)) throw new OwnerDigestTargetError("chat id is not a private positive id");
  if (!POSITIVE_ID.test(userId)) throw new OwnerDigestTargetError("user id is not a positive id");
  if (chatId !== userId) throw new OwnerDigestTargetError("chat id does not match user id");
  const allowlistRaw = (env.TELEGRAM_ALLOWED_USER_IDS ?? "").trim();
  if (allowlistRaw !== "") {
    const canonicalOwner =
      allowlistRaw.split(/[,\s]+/).map((id) => id.trim()).find(Boolean) ?? "";
    if (userId !== canonicalOwner)
      throw new OwnerDigestTargetError("user is not the canonical first allowlisted owner");
  }
  const ownerPin = (env.OWNER_USER_ID ?? "").trim();
  if (ownerPin !== "" && userId !== ownerPin)
    throw new OwnerDigestTargetError("user does not match OWNER_USER_ID");
  if (!isOwnerUserId(userId, env, allowedTelegramUsers(env)))
    throw new OwnerDigestTargetError("user is not the authorized owner");
  return { role: "owner", chatId, userId };
}

// ── Untrusted text pipeline ──────────────────────────────────────────────────

const SENSITIVE_KEY = /TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|CREDENTIAL/iu;

function secretValuesOf(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!SENSITIVE_KEY.test(key)) continue;
    const trimmed = (value ?? "").trim();
    const isSecretFile = /_FILE$/u.test(key);
    if (!isSecretFile && trimmed.length >= 8) values.push(trimmed);
    // *_TOKEN_FILE configuration carries only a path in env. Redact the file's
    // secret lines too; the path itself is trusted installation configuration,
    // never attacker input, and a read failure simply contributes no value.
    if (!isSecretFile || trimmed === "") continue;
    try {
      for (const line of readFileSync(trimmed, "utf8").split(/\r?\n/u)) {
        const secret = line.trim();
        if (secret.length >= 8) values.push(secret);
      }
    } catch {
      // No secret value is better than failing the digest on a missing optional file.
    }
  }
  return [...new Set(values)];
}

/**
 * One untrusted external line through secret redaction and the inbound gate.
 * Lines that the gate flags as attack-carrying are omitted entirely (null).
 */
function redactExternalText(line: string, secrets: readonly string[]): string {
  let redacted = line;
  for (const secret of secrets)
    if (secret.length >= 8) redacted = redacted.split(secret).join("[REDACTED_SECRET]");
  return scanAndRedactInboundSecrets(redacted).redactedText;
}

function cleanExternalLine(line: string, secrets: readonly string[]): string | null {
  const redacted = redactExternalText(line, secrets);
  const sanitized = sanitizeInbound(redacted, 2_000, { surface: "web" });
  if (sanitized.blocked || hasInboundAttackSignal(sanitized)) return null;
  return sanitized.text;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const SAFE_HTTPS_URL = /^https:\/\/[^\s<>"'\\]{1,300}$/u;

// ── Telegram wire form ───────────────────────────────────────────────────────

function decodeGeneratedHtmlEntities(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}

/** Escape every Markdown control character the Telegram converter treats specially. */
function escapeTelegramMarkdown(text: string): string {
  return decodeGeneratedHtmlEntities(text).replace(/([\\`*_[\]()#|~$&])/gu, "\\$1");
}

function markdownLinkTarget(url: string): string {
  return decodeGeneratedHtmlEntities(url).replaceAll("(", "%28").replaceAll(")", "%29");
}

// The URL bound is on source characters: an escaped ampersand still counts as one.
const GENERATED_HTML_TAG =
  /<a href="(https:\/\/(?:&amp;|&(?!amp;)|[^\s<>"'\\&]){1,300})">([^<]*)<\/a>|<b>([^<]*)<\/b>|<i>([^<]*)<\/i>|<blockquote expandable>|<\/blockquote>/gu;

/**
 * Converts this module's tightly constrained, already sanitized Telegram HTML into
 * the Markdown dialect expected by sendTelegramHtml/Outbox. The outbound converter
 * deliberately escapes pre-rendered HTML; sending this Markdown form is what makes
 * bold headings, italics, strict https links and expandable blockquotes arrive as real
 * Telegram entities. Untrusted text is escaped as Markdown before it is inserted.
 */
export function ownerDigestHtmlToMarkdown(html: string): string {
  let markdown = "";
  let position = 0;
  for (const match of html.matchAll(GENERATED_HTML_TAG)) {
    const index = match.index ?? 0;
    markdown += escapeTelegramMarkdown(html.slice(position, index));
    const [token, url, linkLabel, boldText, italicText] = match;
    if (typeof url === "string") {
      const label = escapeTelegramMarkdown(linkLabel ?? "");
      markdown += `[${label}](${markdownLinkTarget(url)})`;
    } else if (typeof boldText === "string") {
      markdown += `**${escapeTelegramMarkdown(boldText)}**`;
    } else if (typeof italicText === "string") {
      if (italicText.length > 0) markdown += `_${escapeTelegramMarkdown(italicText)}_`;
    } else if (token === "<blockquote expandable>") markdown += "<details>\n";
    else markdown += "\n</details>";
    position = index + token.length;
  }
  return markdown + escapeTelegramMarkdown(html.slice(position));
}

// ── Minsk events ─────────────────────────────────────────────────────────────

const MINSK_LOCATION = /minsk|belarus|минск|беларус/iu;
const OFFLINE_SIGNAL = /offline|оффлайн|офлайн/iu;
const EVENT_SIGNAL = /offline|meetup|hackathon|оффлайн|офлайн|митап|хакатон/iu;
const ONLINE_SIGNAL = /online|онлайн/iu;
const DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/u;
const URL_RE = /https?:\/\/[^\s<>"'\\)]+/u;
const DEADLINE_WORD = /deadline|дедлайн/iu;

export type MinskEvent = {
  readonly text: string;
  readonly url?: string;
  readonly date?: string;
  readonly deadline?: string;
};

/**
 * Offline Minsk/Belarus events from radar markdown, in Latin or Cyrillic. A line
 * qualifies only with a Minsk/Belarus location signal plus an offline/event signal;
 * online-only lines and non-Minsk lines are rejected. Dates, deadlines and links
 * are extracted where present.
 */
export function extractMinskEvents(
  markdown: string,
  _now?: number,
): readonly MinskEvent[] {
  void _now;
  const events: MinskEvent[] = [];
  for (const rawLine of markdown.split("\n")) {
    const line = rawLine.replace(/^\s*[-*•]\s*/u, "").trim();
    if (line === "") continue;
    if (!MINSK_LOCATION.test(line)) continue;
    if (!EVENT_SIGNAL.test(line)) continue;
    if (ONLINE_SIGNAL.test(line) && !OFFLINE_SIGNAL.test(line)) continue;
    const url = URL_RE.exec(line)?.[0];
    const date = DATE_RE.exec(line)?.[0];
    events.push({
      text: line,
      ...(url && SAFE_HTTPS_URL.test(url) ? { url } : {}),
      ...(date ? { date } : {}),
      ...(date && DEADLINE_WORD.test(line) ? { deadline: date } : {}),
    });
  }
  return events;
}

/** Hot contests/hackathons with a deadline signal, regardless of location. */
function extractHotContests(markdown: string): readonly MinskEvent[] {
  const events: MinskEvent[] = [];
  for (const rawLine of markdown.split("\n")) {
    const line = rawLine.replace(/^\s*[-*•]\s*/u, "").trim();
    if (line === "") continue;
    if (!/hackathon|contest|competition|хакатон|конкурс/iu.test(line)) continue;
    if (ONLINE_SIGNAL.test(line) && !OFFLINE_SIGNAL.test(line)) continue;
    const date = DATE_RE.exec(line)?.[0];
    if (!date && !DEADLINE_WORD.test(line)) continue;
    const url = URL_RE.exec(line)?.[0];
    events.push({
      text: line,
      ...(url && SAFE_HTTPS_URL.test(url) ? { url } : {}),
      ...(date ? { date } : {}),
      ...(date && DEADLINE_WORD.test(line) ? { deadline: date } : {}),
    });
  }
  return events;
}

// ── Vacancies ────────────────────────────────────────────────────────────────

export type VacancySnapshot = {
  readonly companies: readonly string[];
  readonly roles: readonly string[];
  readonly skills: Readonly<Record<string, number>>;
};

export type SkillMovement = {
  readonly skill: string;
  readonly previous: number;
  readonly current: number;
};

export type VacancyDiff = {
  readonly newCompanies: readonly string[];
  readonly newRoles: readonly string[];
  readonly risingSkills: readonly SkillMovement[];
  readonly coolingSkills: readonly SkillMovement[];
};

const LABELED_LINE = /^\s*(?:[-*•]\s*)?(company|role|skill)\s*:\s*(.+?)\s*$/iu;
const SKILL_COUNT = /^(.*?)\s*[—–\-:]\s*(\d+)\s*$/u;

/** Companies, roles and numeric skill counts from labeled vacancy markdown lines. */
export function parseVacancySnapshot(markdown: string): VacancySnapshot {
  const companies: string[] = [];
  const roles: string[] = [];
  const skills: Record<string, number> = {};
  for (const line of markdown.split("\n")) {
    const match = LABELED_LINE.exec(line);
    if (!match) continue;
    const label = (match[1] ?? "").toLowerCase();
    const value = (match[2] ?? "").trim();
    if (value === "") continue;
    if (label === "company") {
      if (!companies.includes(value)) companies.push(value);
    } else if (label === "role") {
      if (!roles.includes(value)) roles.push(value);
    } else {
      const counted = SKILL_COUNT.exec(value);
      if (!counted) continue;
      const skill = (counted[1] ?? "").trim();
      const count = Number(counted[2]);
      if (skill === "" || !Number.isSafeInteger(count)) continue;
      skills[skill] = (skills[skill] ?? 0) + count;
    }
  }
  return { companies, roles, skills };
}

/** Real movement only: new names, rising and cooling skill counts. */
export function diffVacancySnapshots(
  before: VacancySnapshot,
  after: VacancySnapshot,
): VacancyDiff {
  const newCompanies = after.companies.filter((name) => !before.companies.includes(name));
  const newRoles = after.roles.filter((name) => !before.roles.includes(name));
  const rising: SkillMovement[] = [];
  const cooling: SkillMovement[] = [];
  const keys = new Set([...Object.keys(before.skills), ...Object.keys(after.skills)]);
  for (const skill of keys) {
    const previous = before.skills[skill] ?? 0;
    const current = after.skills[skill] ?? 0;
    if (current > previous) rising.push({ skill, previous, current });
    else if (current < previous) cooling.push({ skill, previous, current });
  }
  const byDelta = (left: SkillMovement, right: SkillMovement) =>
    right.current - right.previous - (left.current - left.previous);
  return {
    newCompanies,
    newRoles,
    risingSkills: rising.sort(byDelta),
    coolingSkills: cooling.sort((a, b) => byDelta(b, a)),
  };
}

const SNAPSHOT_FILE = "digest-vacancy-snapshot.json";

function readVacancyBaseline(dataDir: string): VacancySnapshot | null {
  const file = join(dataDir, SNAPSHOT_FILE);
  if (!existsSync(file)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const raw = parsed as Record<string, unknown>;
    const companies = Array.isArray(raw.companies)
      ? raw.companies.filter((v): v is string => typeof v === "string")
      : [];
    const roles = Array.isArray(raw.roles)
      ? raw.roles.filter((v): v is string => typeof v === "string")
      : [];
    const skills: Record<string, number> = {};
    if (typeof raw.skills === "object" && raw.skills !== null)
      for (const [key, value] of Object.entries(raw.skills as Record<string, unknown>))
        if (typeof value === "number" && Number.isSafeInteger(value)) skills[key] = value;
    return { companies, roles, skills };
  } catch {
    return null;
  }
}

function writeVacancyBaseline(dataDir: string, snapshot: VacancySnapshot): void {
  const sortedSkills: Record<string, number> = {};
  for (const key of Object.keys(snapshot.skills).sort())
    sortedSkills[key] = snapshot.skills[key] ?? 0;
  writeFileAtomicSync(
    join(dataDir, SNAPSHOT_FILE),
    JSON.stringify({
      companies: [...snapshot.companies].sort(),
      roles: [...snapshot.roles].sort(),
      skills: sortedSkills,
    }),
    { mode: 0o600 },
  );
}

// ── Curated posts ────────────────────────────────────────────────────────────

const TME_LINK = /https:\/\/t\.me\/(?:c\/\d{1,20}\/\d{1,20}(?:\/\d{1,20})?|[A-Za-z0-9_]{1,64}\/\d{1,20})\b/u;

type CuratedPost = {
  readonly url: string;
  readonly summary?: string;
  readonly hotComment?: string;
  readonly takeaway?: string;
};

/** Posts carrying a direct t.me link, with their summary, hot comment and takeaway. */
function extractCuratedPosts(
  markdown: string,
  secrets: readonly string[],
): readonly CuratedPost[] {
  const posts: CuratedPost[] = [];
  let current: {
    url: string;
    summary?: string;
    hotComment?: string;
    adopt?: string;
    takeaway?: string;
  } | null = null;
  const flush = () => {
    if (current === null) return;
    posts.push({
      url: current.url,
      ...(current.summary ? { summary: current.summary } : {}),
      ...(current.hotComment ? { hotComment: current.hotComment } : {}),
      ...(current.adopt ?? current.takeaway
        ? { takeaway: current.adopt ?? current.takeaway ?? "" }
        : {}),
    });
    current = null;
  };
  for (const rawLine of markdown.split("\n")) {
    const line = rawLine.trim();
    const link = TME_LINK.exec(line);
    if (link) {
      flush();
      current = { url: link[0] };
      // Curated radar lines often carry the post summary on the same line as the
      // link (`- https://t.me/channel/12 — why it matters`). Keep that text as the
      // summary instead of reducing the post to a bare URL.
      const residue = line
        .replace(link[0], "")
        .replace(/^\s*(?:[-*•]\s*)?(?:link\s*:\s*)?/iu, "")
        .replace(/^\s*[—–-]\s*/u, "")
        .trim();
      if (residue !== "") {
        const cleaned = cleanExternalLine(residue, secrets);
        if (cleaned !== null && cleaned.trim() !== "") current.summary = cleaned;
      }
      continue;
    }
    if (current === null) continue;
    if (/^#{1,6}\s/u.test(line)) {
      flush();
      continue;
    }
    if (line === "") continue;
    const prefixed = /^(summary|hot\s*comment|adopt|takeaway)\s*:\s*(.+)$/iu.exec(line);
    if (!prefixed) continue;
    const cleaned = cleanExternalLine((prefixed[2] ?? "").trim(), secrets);
    if (cleaned === null || cleaned.trim() === "") continue;
    const field = (prefixed[1] ?? "").toLowerCase().replace(/\s+/u, "");
    if (field === "summary") current.summary ??= cleaned;
    else if (field === "hotcomment") current.hotComment ??= cleaned;
    else if (field === "adopt") current.adopt ??= cleaned;
    else current.takeaway ??= cleaned;
  }
  flush();
  return posts;
}

// ── Second Brain access ──────────────────────────────────────────────────────

function readBrainFile(brainDir: string, relative: string): string {
  try {
    const base = resolve(brainDir);
    const target = resolve(base, relative);
    if (target !== base && !target.startsWith(`${base}/`)) return "";
    return readFileSync(target, "utf8");
  } catch {
    return "";
  }
}

const PROXY_TEXT_CAP = 50_000;
const PROXY_BEARER_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/u;

/**
 * Strict owner proxy origin resolution, shared by every proxy read: https or literal
 * loopback http only, no userinfo/query/hash. Anything off-policy resolves to null.
 */
function resolveProxyOrigin(
  env: Readonly<Record<string, string | undefined>>,
): URL | null {
  try {
    const raw = (env.SECOND_BRAIN_PROXY_URL ?? "").trim();
    if (raw === "") return null;
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (
      url.protocol === "http:" &&
      url.hostname !== "localhost" &&
      url.hostname !== "[::1]" &&
      !/^127\.\d+\.\d+\.\d+$/u.test(url.hostname)
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

function readProxyTokenFile(
  rawPath: string | undefined,
): {
  readonly token: string;
  readonly realPath: string;
  readonly dev: number;
  readonly ino: number;
} | null {
  const opened = openAndReadRegularTokenFile(rawPath);
  if (opened === null) return null;
  const token = opened.rawText.replace(/\r?\n$/u, "");
  if (token === "" || !PROXY_BEARER_TOKEN.test(token)) return null;
  return {
    token,
    realPath: opened.realPath,
    dev: opened.stat.dev,
    ino: opened.stat.ino,
  };
}

/**
 * Strict `/radar/*` proxy resolution: requires a valid `OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE`
 * distinct from `SECOND_BRAIN_PROXY_TOKEN_FILE`. Never sends `public.token` to `/radar/*`.
 */
function resolveOwnerRadarProxy(
  env: Readonly<Record<string, string | undefined>>,
): { readonly url: URL; readonly token: string } | null {
  const url = resolveProxyOrigin(env);
  if (url === null) return null;
  const ownerFile = (env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE ?? "").trim();
  if (ownerFile === "") return null;
  const publicFile = (env.SECOND_BRAIN_PROXY_TOKEN_FILE ?? "").trim();
  if (publicFile !== "" && resolve(ownerFile) === resolve(publicFile)) return null;
  const ownerOpened = readProxyTokenFile(ownerFile);
  if (ownerOpened === null) return null;
  if (publicFile !== "") {
    try {
      if (ownerOpened.realPath === realpathSync(publicFile)) return null;
    } catch {
      // Ignore unreachable public path for realpath check.
    }
    try {
      const publicStat = statSync(publicFile);
      if (ownerOpened.dev === publicStat.dev && ownerOpened.ino === publicStat.ino) {
        return null;
      }
    } catch {
      // Ignore missing peer file when checking inode identity.
    }
    const publicOpened = readProxyTokenFile(publicFile);
    if (
      publicOpened !== null &&
      (ownerOpened.realPath === publicOpened.realPath ||
        (ownerOpened.dev === publicOpened.dev &&
          ownerOpened.ino === publicOpened.ino) ||
        ownerOpened.token === publicOpened.token)
    ) {
      return null;
    }
  }
  return { url, token: ownerOpened.token };
}

/**
 * Strict `/query` proxy resolution: prefers `SECOND_BRAIN_PROXY_TOKEN_FILE` (`public.token`),
 * atomically opening, alias-checking, and reading it from one pinned file descriptor so the
 * validated file and bearer bytes can never diverge, and falling back to
 * `OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE` only when no `SECOND_BRAIN_PROXY_TOKEN_FILE` is set.
 */
function resolveOwnerQueryProxy(
  env: Readonly<Record<string, string | undefined>>,
): { readonly url: URL; readonly token: string } | null {
  const url = resolveProxyOrigin(env);
  if (url === null) return null;
  const publicPath = (env.SECOND_BRAIN_PROXY_TOKEN_FILE ?? "").trim();
  if (publicPath !== "") {
    const publicToken = readSafePublicProxyTokenFile(
      publicPath,
      {
        CREDENTIALS_DIRECTORY: env.CREDENTIALS_DIRECTORY,
        SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE: env.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE,
      },
      {
        tokenPattern: PROXY_BEARER_TOKEN,
        trimMode: "trailing-newline",
      },
    );
    if (publicToken === null) return null;
    return { url, token: publicToken };
  }
  const ownerOpened = readProxyTokenFile(env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE);
  if (ownerOpened === null) return null;
  return { url, token: ownerOpened.token };
}

function proxyUrl(base: URL, path: string): URL {
  const url = new URL(base.href);
  url.pathname = url.pathname.replace(/\/$/u, "") + path;
  return url;
}

/** Untrusted proxy payload text: string data directly, object data as bounded leaf strings. */
function isFreshDate(rawDate: unknown, minDateIso?: string): boolean {
  if (!minDateIso) return true;
  if (typeof rawDate !== "string") return true;
  const iso = rawDate.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(iso)) return true;
  return iso >= minDateIso;
}

function stripFtsBrackets(text: string): string {
  return text.replace(/\[([^\]\n]{1,40})\]/gu, "$1");
}

function proxyDataToText(data: unknown, cap = PROXY_TEXT_CAP, minDateIso?: string): string {
  if (typeof data === "string") return data.slice(0, cap);
  const parts: string[] = [];
  let total = 0;
  const compact = (value: string): string => value.replace(/\s+/gu, " ").trim();
  const push = (line: string): void => {
    if (total >= cap) return;
    parts.push(line);
    total += line.length + 1;
  };
  const walk = (value: unknown, depth: number): void => {
    if (total >= cap || depth > 4) return;
    if (typeof value === "string") {
      push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 100)) walk(item, depth + 1);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const record = value as Record<string, unknown>;
    // Search hits are structured ({title,url,snippet,...}), not markdown. Render a
    // hit with a direct Telegram link into the same DATA_ONLY line shape as curated
    // radar markdown; multiline hit text is flattened so it cannot inject lines.
    if (typeof record.url === "string" && TME_LINK.test(record.url)) {
      if (!isFreshDate(record.posted_at ?? record.date, minDateIso)) return;
      const url = TME_LINK.exec(record.url)?.[0];
      if (url !== undefined) push(`Link: ${url}`);
      const title = typeof record.title === "string" ? compact(stripFtsBrackets(record.title)) : "";
      const snippet = typeof record.snippet === "string" ? compact(stripFtsBrackets(record.snippet)) : "";
      const summary = [title, snippet].filter((part) => part !== "").join(" — ");
      if (summary !== "") push(`Summary: ${summary}`);
      const hot = record.hot_comment ?? record.hotComment ?? record.comment;
      if (typeof hot === "string" && compact(hot) !== "")
        push(`Hot comment: ${compact(hot)}`);
      const adopt = record.adopt ?? record.takeaway;
      if (typeof adopt === "string" && compact(adopt) !== "")
        push(`Adopt: ${compact(adopt)}`);
      return;
    }
    if (typeof record.url === "string") {
      if (!isFreshDate(record.posted_at ?? record.date, minDateIso)) return;
      // Non-Telegram structured hits (contests/events) still need their title,
      // date, deadline, snippet and link on one markdown line: splitting them
      // into separate leaves would make offline/Minsk extraction impossible.
      const fields = [
        record.title,
        record.date,
        record.deadline,
        record.snippet,
        record.text,
        record.url,
      ]
        .filter((part): part is string => typeof part === "string")
        .map(compact)
        .filter((part) => part !== "");
      if (fields.length > 0) push(`- ${fields.join(" — ")}`);
      return;
    }
    for (const child of Object.values(record).slice(0, 100)) walk(child, depth + 1);
  };
  walk(data, 0);
  return parts.join("\n").slice(0, cap);
}

/**
 * Owner second-brain proxy radar read, under the same strict rules as the superbot
 * proxy client: strict origin, bearer token from the configured file, redirects never
 * followed, bounded text. Any failure — including a blocked or not-ok payload — reads
 * as no data.
 */
async function fetchOwnerProxyRadar(
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl: typeof fetch,
  path: string,
): Promise<string> {
  try {
    const proxy = resolveOwnerRadarProxy(env);
    if (proxy === null) return "";
    const response = await fetchImpl(proxyUrl(proxy.url, path), {
      method: "GET",
      headers: {
        authorization: `Bearer ${proxy.token}`,
        "x-iva-scope-role": "owner",
      },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok || response.redirected) return "";
    const payload: unknown = await response.json();
    if (typeof payload !== "object" || payload === null) return "";
    const record = payload as Record<string, unknown>;
    if (record.blocked === true) return "";
    if ("ok" in record && record.ok !== true) return "";
    const field = record.content ?? record.data;
    if (typeof field === "string") return field.slice(0, PROXY_TEXT_CAP);
    return "";
  } catch {
    return "";
  }
}

/**
 * Owner second-brain proxy `/query` read: POSTed as JSON with the same strict origin,
 * token, redirect and bounds policy as the radar reads. The answer is untrusted
 * DATA_ONLY text — string or object `data` are both reduced to bounded plain text.
 * A payload whose `ok` is not exactly true or whose `blocked` is true is failure-empty,
 * as is every transport or shape failure. Never a subprocess, never an execution.
 */
async function fetchOwnerProxyQuery(
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl: typeof fetch,
  query: string,
  options: { readonly days?: number; readonly now?: number } = {},
): Promise<string> {
  try {
    const proxy = resolveOwnerQueryProxy(env);
    if (proxy === null) return "";
    const days = options.days;
    const refNow = options.now ?? Date.now();
    const minDateIso =
      days !== undefined
        ? new Date(refNow - days * 86_400_000).toISOString().slice(0, 10)
        : `${new Date(refNow).getUTCFullYear()}-01-01`;
    const response = await fetchImpl(proxyUrl(proxy.url, "/query"), {
      method: "POST",
      headers: {
        authorization: `Bearer ${proxy.token}`,
        "content-type": "application/json",
        "x-iva-scope-role": "owner",
      },
      body: JSON.stringify({ query, ...(days !== undefined ? { days } : {}) }),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok || response.redirected) return "";
    const payload: unknown = await response.json();
    if (typeof payload !== "object" || payload === null) return "";
    const record = payload as Record<string, unknown>;
    if (record.ok !== true || record.blocked === true) return "";
    return proxyDataToText(record.data, PROXY_TEXT_CAP, minDateIso);
  } catch {
    return "";
  }
}

// ── Assembly ─────────────────────────────────────────────────────────────────

export type OwnerDigestDeps = {
  readonly dataDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly secondBrainDir?: string;
  readonly now?: number;
  readonly watchlistDeltas?: readonly { readonly html: string; readonly url?: string }[];
  readonly fetchImpl?: typeof fetch;
  readonly includeWatchlistCheck?: boolean;
  readonly blocks?: readonly string[];
};

export type OwnerDigestResult = {
  readonly send: boolean;
  readonly html: string;
  readonly trust_level: "DATA_ONLY";
  readonly executable: false;
};

const BLOCK_HEADINGS = {
  watchlist: "1. Watchlist deltas",
  posts: "2. Curated AI posts",
  events: "3. Contests and Minsk events",
  vacancies: "4. ML/AI hiring dynamics",
} as const;

type BlockName = keyof typeof BLOCK_HEADINGS;

const BLOCK_ORDER: readonly BlockName[] = ["watchlist", "posts", "events", "vacancies"];

const MAX_BLOCK_ITEMS = 12;
const EXPANDABLE_THRESHOLD = 1_800;

const DANGEROUS_HTML = /<\s*script|javascript:|on\w+\s*=/iu;

function sanitizeWatchDeltaHtml(html: string): string | null {
  if (DANGEROUS_HTML.test(html)) return null;
  const sanitized = sanitizeInbound(html, 2_000, { surface: "web" });
  if (sanitized.blocked || hasInboundAttackSignal(sanitized)) return null;
  return html;
}

async function watchlistBlock(deps: OwnerDigestDeps): Promise<string[]> {
  const env = deps.env ?? process.env;
  const injected = deps.watchlistDeltas;
  let deltas: readonly { readonly html: string; readonly url?: string }[] = injected ?? [];
  if (deps.includeWatchlistCheck === true) {
    try {
      const poll = await pollWatchlist(deps.dataDir, {
        env,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.now === undefined ? {} : { now: deps.now }),
      });
      deltas = [...poll.alerts, ...deltas];
    } catch {
      // A polling failure never blocks the rest of the digest.
    }
  }
  if (injected === undefined) {
    try {
      const stored = listWatchItems(deps.dataDir)
        .flatMap((item) => item.recentDeltas)
        .sort((left, right) => right.at - left.at)
        .slice(0, MAX_BLOCK_ITEMS);
      deltas = [...deltas, ...stored];
    } catch {
      // The store reads empty on any failure.
    }
  }
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const delta of deltas) {
    const html = sanitizeWatchDeltaHtml(delta.html);
    if (html === null) continue;
    if (seen.has(html)) continue;
    seen.add(html);
    lines.push(`• ${html}`);
    if (lines.length >= MAX_BLOCK_ITEMS) break;
  }
  return lines;
}


type StructuredRepoItem = {
  readonly label: string;
  readonly artifactUrl: string;
  readonly spread: string;
  readonly mentions: number;
  readonly date: string;
  readonly discussionUrl: string;
  readonly discussionLabel: string;
  readonly isPaper: boolean;
};

function extractBestTelegramLink(cell: string): { url: string; label: string } | null {
  const re = /\[([^\]]+)\]\((https:\/\/t\.me\/[^\s<>"'\\)]+)\)/gu;
  let fallback: { url: string; label: string } | null = null;
  for (const m of cell.matchAll(re)) {
    const rawLabel = (m[1] ?? "").trim();
    const url = (m[2] ?? "").trim();
    if (!SAFE_HTTPS_URL.test(url)) continue;
    const isPrivate = /^https:\/\/t\.me\/c\//u.test(url) || /^@?peer_\d+/u.test(rawLabel);
    const cleanLabel = isPrivate
      ? "обсуждение"
      : rawLabel.startsWith("@")
        ? rawLabel
        : `@${rawLabel}`;
    if (!isPrivate) return { url, label: cleanLabel };
    fallback ??= { url, label: cleanLabel };
  }
  return fallback;
}

function parseTopReposTableRows(
  markdown: string,
  secrets: readonly string[],
  minDateIso: string,
): readonly StructuredRepoItem[] {
  const items: StructuredRepoItem[] = [];
  const seen = new Set<string>();
  for (const rawLine of markdown.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) continue;
    const cols = line
      .slice(1, -1)
      .split(/(?<!\\)\|/u)
      .map((cell) => cell.trim().replaceAll("\\|", "|"));
    if (cols.length < 5) continue;
    const date = cols[3] ?? "";
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || date < minDateIso) continue;
    const artMatch = /^\[([^\]]+)\]\((https:\/\/[^\s<>"'\\)]+)\)$/u.exec(cols[0] ?? "");
    if (!artMatch) continue;
    const rawLabel = (artMatch[1] ?? "").trim();
    const artifactUrl = (artMatch[2] ?? "").trim();
    if (!SAFE_HTTPS_URL.test(artifactUrl) || seen.has(artifactUrl)) continue;
    const label = cleanExternalLine(rawLabel, secrets);
    if (!label) continue;
    const spread = cleanExternalLine((cols[1] ?? "").replace(/\s+/gu, " ").trim(), secrets) ?? "";
    const mentions = Number.parseInt((cols[2] ?? "").trim(), 10) || 0;
    const tg = extractBestTelegramLink(cols[4] ?? "");
    seen.add(artifactUrl);
    items.push({
      label,
      artifactUrl,
      spread,
      mentions,
      date,
      discussionUrl: tg?.url ?? "",
      discussionLabel: tg?.label ?? "",
      isPaper: /^arXiv:/iu.test(label) || /arxiv\.org|openreview\.net/iu.test(artifactUrl),
    });
  }
  const byRecency = (a: StructuredRepoItem, b: StructuredRepoItem) =>
    b.date.localeCompare(a.date) || b.mentions - a.mentions;
  const repos = items.filter((item) => !item.isPaper).sort(byRecency).slice(0, 5);
  const papers = items.filter((item) => item.isPaper).sort(byRecency).slice(0, 3);
  return [...repos, ...papers].sort(byRecency);
}

function renderStructuredRepos(items: readonly StructuredRepoItem[]): string[] {
  return items.map((item) => {
    const parts = [
      `<a href="${escapeHtml(item.artifactUrl)}"><b>${escapeHtml(item.label)}</b></a>`,
      escapeHtml(formatRuShortDate(item.date)),
    ];
    if (item.spread) parts.push(escapeHtml(item.spread));
    if (item.discussionUrl) {
      parts.push(
        `<a href="${escapeHtml(item.discussionUrl)}">${escapeHtml(item.discussionLabel)}</a>`,
      );
    }
    return `• ${parts.join(" · ")}`;
  });
}

type StructuredContestItem = {
  readonly verdict: string;
  readonly score: number;
  readonly title: string;
  readonly deadline: string;
  readonly impact: string;
  readonly siteUrl: string;
  readonly tgUrl: string;
};

function parseContestTableRows(
  markdown: string,
  secrets: readonly string[],
): readonly StructuredContestItem[] {
  const items: StructuredContestItem[] = [];
  const seen = new Set<string>();
  for (const rawLine of markdown.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) continue;
    const cols = line
      .slice(1, -1)
      .split(/(?<!\\)\|/u)
      .map((cell) => cell.trim().replaceAll("\\|", "|"));
    if (cols.length < 8) continue;
    const verdict = (cols[0] ?? "").replaceAll("*", "").trim().toUpperCase();
    if (verdict !== "GO") continue;
    const score = Number.parseInt((cols[1] ?? "").replaceAll("*", "").trim(), 10);
    if (!Number.isFinite(score)) continue;
    const title = cleanExternalLine((cols[2] ?? "").replaceAll("*", "").trim(), secrets);
    if (!title || seen.has(title)) continue;
    const rawDeadline = (cols[4] ?? "").trim();
    const deadline = cleanExternalLine(rawDeadline.slice(0, 70), secrets) ?? "";
    const rawImpact = (cols[5] ?? "").trim();
    const impact = cleanExternalLine(rawImpact.slice(0, 120), secrets) ?? "";
    const srcCol = cols[7] ?? "";
    const siteMatch = /\[site\]\((https:\/\/[^\s<>"'\\)]+)\)/iu.exec(srcCol);
    const tgMatch = /\[tg\d*\]\((https:\/\/t\.me\/[^\s<>"'\\)]+)\)/iu.exec(srcCol);
    const siteUrl = siteMatch?.[1] && SAFE_HTTPS_URL.test(siteMatch[1]) ? siteMatch[1] : "";
    const tgUrl = tgMatch?.[1] && SAFE_HTTPS_URL.test(tgMatch[1]) ? tgMatch[1] : "";
    seen.add(title);
    items.push({ verdict, score, title, deadline, impact, siteUrl, tgUrl });
  }
  return items.sort((a, b) => b.score - a.score).slice(0, 6);
}

function renderStructuredContests(items: readonly StructuredContestItem[]): string[] {
  return items.map((item) => {
    const titleHtml = item.siteUrl
      ? `<a href="${escapeHtml(item.siteUrl)}"><b>${escapeHtml(item.title)}</b></a>`
      : `<b>${escapeHtml(item.title)}</b>`;
    const parts = [`<b>[GO · ${item.score}]</b> ${titleHtml}`];
    if (item.deadline) parts.push(`<i>${escapeHtml(item.deadline)}</i>`);
    if (item.tgUrl) parts.push(`<a href="${escapeHtml(item.tgUrl)}">пост</a>`);
    return `• ${parts.join(" · ")}`;
  });
}

async function postsBlock(deps: OwnerDigestDeps): Promise<string[]> {
  const env = deps.env ?? process.env;
  const secrets = secretValuesOf(env);
  const enabled = (env.ENABLE_SECOND_BRAIN ?? "").trim() === "1";
  const brainDir = (deps.secondBrainDir ?? env.SECOND_BRAIN_DIR ?? "").trim();
  const refNow = deps.now ?? Date.now();
  const minRepoDate = new Date(refNow - 14 * 86_400_000).toISOString().slice(0, 10);
  let markdown = "";
  if (enabled && brainDir !== "") {
    markdown = [
      readBrainFile(brainDir, join("radars", "top-repos-and-tools.md")),
      readBrainFile(brainDir, join("radars", "projects-digest.md")),
      readBrainFile(brainDir, "MOC.md"),
    ].join("\n");
  }
  const localRepos = parseTopReposTableRows(markdown, secrets, minRepoDate);
  if (localRepos.length > 0) return renderStructuredRepos(localRepos);
  let posts = extractCuratedPosts(markdown, secrets);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  if (posts.length === 0 && (env.SECOND_BRAIN_PROXY_URL ?? "").trim() !== "") {
    const reposRadar = await fetchOwnerProxyRadar(env, fetchImpl, "/radar/repos");
    const remote = [
      reposRadar,
      await fetchOwnerProxyRadar(env, fetchImpl, "/radar/projects"),
      await fetchOwnerProxyRadar(env, fetchImpl, "/radar/moc"),
      await fetchOwnerProxyQuery(
        env,
        fetchImpl,
        "curated AI posts: notable recent AI/ML tool, model and repository posts with " +
          "direct t.me links, short summaries, hot comments and practical takeaways",
        { days: 14, ...(deps.now === undefined ? {} : { now: deps.now }) },
      ),
    ].join("\n");
    const remoteRepos = parseTopReposTableRows(reposRadar, secrets, minRepoDate);
    if (remoteRepos.length > 0) return renderStructuredRepos(remoteRepos);
    posts = extractCuratedPosts(remote, secrets);
  }
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const post of posts) {
    if (seen.has(post.url)) continue;
    seen.add(post.url);
    const channelMatch = /^https:\/\/t\.me\/([A-Za-z0-9_]{1,64})\/\d+/u.exec(post.url);
    const linkLabel = channelMatch ? `@${channelMatch[1]}` : post.url;
    const summaryText = post.summary ? stripFtsBrackets(post.summary).slice(0, 200) : "";
    const head = summaryText
      ? `• <a href="${post.url}">${escapeHtml(linkLabel)}</a> — ${escapeHtml(summaryText)}`
      : `• <a href="${post.url}">${escapeHtml(post.url)}</a>`;
    lines.push(head);
    if (post.hotComment) lines.push(`Hot comment: ${escapeHtml(post.hotComment)}`);
    if (post.takeaway) lines.push(`Adopt: ${escapeHtml(post.takeaway)}`);
    if (lines.length >= MAX_BLOCK_ITEMS * 3) break;
  }
  return lines;
}

function renderEvent(event: MinskEvent): string {
  const withoutUrl = event.url ? event.text.replace(event.url, "") : event.text;
  const collapsed = withoutUrl
    .replace(/[ \t]*[—–-][ \t]*$/u, "")
    .replace(/\s{2,}/gu, " ")
    .replace(/(?:\s*[—–-]\s*){2,}/gu, " — ")
    .trim()
    .replace(/[—–\s-]+$/u, "")
    .trim();
  let body = escapeHtml(collapsed);
  if (event.date) {
    const escapedDate = escapeHtml(event.date);
    body = body.replace(escapedDate, `<b>${escapedDate}</b>`);
  }
  const link = event.url
    ? ` <a href="${escapeHtml(event.url)}">${escapeHtml(event.url)}</a>`
    : "";
  return `• ${body}${link}`;
}

async function eventsBlock(deps: OwnerDigestDeps): Promise<string[]> {
  const env = deps.env ?? process.env;
  const secrets = secretValuesOf(env);
  const enabled = (env.ENABLE_SECOND_BRAIN ?? "").trim() === "1";
  const brainDir = (deps.secondBrainDir ?? env.SECOND_BRAIN_DIR ?? "").trim();
  let markdown = "";
  if (enabled && brainDir !== "")
    markdown = readBrainFile(brainDir, join("radars", "contests-and-opportunities.md"));
  const cleanedLines: string[] = [];
  for (const line of markdown.split("\n")) {
    const cleaned = cleanExternalLine(line, secrets);
    if (cleaned !== null) cleanedLines.push(cleaned);
  }
  const cleaned = cleanedLines.join("\n");
  let structuredContests = parseContestTableRows(cleaned, secrets);
  let minsk = extractMinskEvents(cleaned, deps.now);
  let hot =
    structuredContests.length > 0
      ? []
      : extractHotContests(cleaned).filter(
          (event) => !minsk.some((known) => known.text === event.text),
        );
  if (
    structuredContests.length + minsk.length + hot.length === 0 &&
    (env.SECOND_BRAIN_PROXY_URL ?? "").trim() !== ""
  ) {
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    const contestsRadar = await fetchOwnerProxyRadar(env, fetchImpl, "/radar/contests");
    const remoteQuery = await fetchOwnerProxyQuery(
      env,
      fetchImpl,
      "offline tech and AI meetups, hackathons and contests in Minsk and Belarus, " +
        "with dates, deadlines and links",
      { days: 30, ...(deps.now === undefined ? {} : { now: deps.now }) },
    );
    const contestsCleaned = contestsRadar
      .split("\n")
      .map((line) => cleanExternalLine(line, secrets))
      .filter((line): line is string => line !== null)
      .join("\n");
    structuredContests = parseContestTableRows(contestsCleaned, secrets);
    const remoteCleaned = [contestsRadar, remoteQuery]
      .join("\n")
      .split("\n")
      .map((line) => cleanExternalLine(line, secrets))
      .filter((line): line is string => line !== null)
      .join("\n");
    minsk = extractMinskEvents(remoteCleaned, deps.now).filter(
      (event) => !event.text.trim().startsWith("|"),
    );
    hot =
      structuredContests.length > 0
        ? []
        : extractHotContests(remoteCleaned).filter(
            (event) => !minsk.some((known) => known.text === event.text),
          );
  }
  const refNow = deps.now ?? Date.now();
  const minEventDate = `${new Date(refNow).getUTCFullYear()}-01-01`;
  const events = [...minsk, ...hot].filter(
    (event) => !event.date || event.date >= minEventDate,
  );
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    if (seen.has(event.text)) continue;
    seen.add(event.text);
    lines.push(renderEvent(event));
    if (lines.length >= MAX_BLOCK_ITEMS) break;
  }
  for (const line of renderStructuredContests(structuredContests)) {
    if (lines.length >= MAX_BLOCK_ITEMS) break;
    lines.push(line);
  }
  return lines;
}

function vacancyLinesFromDiff(diff: VacancyDiff): string[] {
  const lines: string[] = [];
  if (diff.newCompanies.length > 0)
    lines.push(`• New companies: ${escapeHtml(diff.newCompanies.join(", "))}`);
  if (diff.newRoles.length > 0)
    lines.push(`• New roles: ${escapeHtml(diff.newRoles.join(", "))}`);
  if (diff.risingSkills.length > 0)
    lines.push(
      `• Rising skills: ${escapeHtml(
        diff.risingSkills
          .map((move) => `${move.skill} ${move.previous} → ${move.current}`)
          .join(", "),
      )}`,
    );
  if (diff.coolingSkills.length > 0)
    lines.push(
      `• Cooling skills: ${escapeHtml(
        diff.coolingSkills
          .map((move) => `${move.skill} ${move.previous} → ${move.current}`)
          .join(", "),
      )}`,
    );
  return lines;
}

type StructuredVacancyItem = {
  readonly date: string;
  readonly company: string;
  readonly role: string;
  readonly meta: string;
  readonly skills: readonly string[];
  readonly url: string;
};

const RU_MONTHS = [
  "янв", "фев", "мар", "апр", "май", "июн",
  "июл", "авг", "сен", "окт", "ноя", "дек",
] as const;

function formatRuShortDate(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(isoDate);
  if (!m) return isoDate;
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  const mon = RU_MONTHS[monthIdx];
  return mon ? `${day} ${mon}` : isoDate;
}

function parseVacancyTableRows(
  markdown: string,
  secrets: readonly string[],
  minDateIso: string,
): readonly StructuredVacancyItem[] {
  const items: StructuredVacancyItem[] = [];
  const seenUrls = new Set<string>();
  for (const rawLine of markdown.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) continue;
    const cols = line
      .slice(1, -1)
      .split(/(?<!\\)\|/u)
      .map((cell) => cell.trim().replaceAll("\\|", "|"));
    if (cols.length < 5) continue;
    const date = cols[0] ?? "";
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || date < minDateIso) continue;
    const linkCol = cols.at(-1) ?? "";
    const urlMatch = /\((https:\/\/[^\s<>"'\\)]+)\)/u.exec(linkCol);
    const url = urlMatch?.[1] ?? "";
    if (!SAFE_HTTPS_URL.test(url) || seenUrls.has(url)) continue;
    const isNewSchema = cols.length >= 6;
    const rawCompany = (cols[1] ?? "").replaceAll("`", "").trim();
    const rawRole = (cols[2] ?? "").trim();
    const rawMeta = isNewSchema ? (cols[3] ?? "").trim() : "";
    const rawSkills = isNewSchema ? (cols[4] ?? "") : (cols[3] ?? "");
    const company = cleanExternalLine(rawCompany, secrets);
    const role = cleanExternalLine(rawRole, secrets);
    const meta = rawMeta && rawMeta !== "-" ? cleanExternalLine(rawMeta, secrets) : "";
    if (!company || !role) continue;
    const skills = rawSkills
      .split(",")
      .map((s) => s.replaceAll("`", "").trim())
      .filter((s) => s !== "" && s !== "-")
      .map((s) => cleanExternalLine(s, secrets))
      .filter((s): s is string => s !== null && s !== "");
    seenUrls.add(url);
    items.push({
      date,
      company,
      role,
      meta: meta ?? "",
      skills,
      url,
    });
  }
  items.sort((a, b) => b.date.localeCompare(a.date));
  return items;
}

function parseVacancyJsonItems(
  rawJson: string,
  secrets: readonly string[],
  minDateIso: string,
): readonly StructuredVacancyItem[] {
  if (!rawJson.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (typeof parsed !== "object" || parsed === null) return [];
    const itemsRaw = (parsed as Record<string, unknown>).items;
    if (!Array.isArray(itemsRaw)) return [];
    const out: StructuredVacancyItem[] = [];
    const seenUrls = new Set<string>();
    for (const raw of itemsRaw) {
      if (typeof raw !== "object" || raw === null) continue;
      const rec = raw as Record<string, unknown>;
      const date = typeof rec.date === "string" ? rec.date.slice(0, 10) : "";
      const url = typeof rec.url === "string" ? rec.url.trim() : "";
      if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || date < minDateIso) continue;
      if (!SAFE_HTTPS_URL.test(url) || seenUrls.has(url)) continue;
      const company = cleanExternalLine(String(rec.company ?? ""), secrets);
      const role = cleanExternalLine(String(rec.role ?? ""), secrets);
      if (!company || !role) continue;
      const metaRaw = [rec.level, rec.format]
        .filter((v): v is string => typeof v === "string" && v.trim() !== "")
        .join(" · ");
      const meta = metaRaw ? (cleanExternalLine(metaRaw, secrets) ?? "") : "";
      const skills = Array.isArray(rec.skills)
        ? rec.skills
            .filter((v): v is string => typeof v === "string" && v.trim() !== "")
            .map((v) => cleanExternalLine(v.trim(), secrets))
            .filter((v): v is string => v !== null && v !== "")
        : [];
      seenUrls.add(url);
      out.push({ date, company, role, meta, skills, url });
    }
    out.sort((a, b) => b.date.localeCompare(a.date));
    return out;
  } catch {
    return [];
  }
}

function renderStructuredVacancies(items: readonly StructuredVacancyItem[]): string[] {
  const lines: string[] = [];
  for (const item of items.slice(0, 10)) {
    const parts = [formatRuShortDate(item.date)];
    if (item.meta) parts.push(item.meta);
    if (item.skills.length > 0) parts.push(item.skills.slice(0, 3).join(", "));
    const tail = parts.join(" · ");
    lines.push(
      `• <a href="${escapeHtml(item.url)}">${escapeHtml(item.role)}</a> — <b>${escapeHtml(item.company)}</b> (${escapeHtml(tail)})`,
    );
  }
  return lines;
}

async function vacanciesBlock(deps: OwnerDigestDeps): Promise<string[]> {
  const env = deps.env ?? process.env;
  const secrets = secretValuesOf(env);
  const enabled = (env.ENABLE_SECOND_BRAIN ?? "").trim() === "1";
  const brainDir = (deps.secondBrainDir ?? env.SECOND_BRAIN_DIR ?? "").trim();
  const refNow = deps.now ?? Date.now();
  const cutoff14d = new Date(refNow - 14 * 86_400_000).toISOString().slice(0, 10);
  const yearFloor = `${new Date(refNow).getUTCFullYear()}-01-01`;
  const minDateIso = cutoff14d > yearFloor ? cutoff14d : yearFloor;

  let localJson = "";
  let markdown = "";
  if (enabled && brainDir !== "") {
    localJson = readBrainFile(brainDir, join("radars", "vacancies-and-skills.json"));
    markdown = readBrainFile(brainDir, join("radars", "vacancies-and-skills.md"));
  }
  const hasLocalSynthetic =
    parseVacancySnapshot(markdown).companies.length > 0 ||
    parseVacancySnapshot(markdown).roles.length > 0 ||
    Object.keys(parseVacancySnapshot(markdown).skills).length > 0;
  const localStructured =
    parseVacancyJsonItems(localJson, secrets, minDateIso).length > 0
      ? parseVacancyJsonItems(localJson, secrets, minDateIso)
      : parseVacancyTableRows(markdown, secrets, minDateIso);

  if (
    !hasLocalSynthetic &&
    localStructured.length === 0 &&
    (env.SECOND_BRAIN_PROXY_URL ?? "").trim() !== ""
  ) {
    markdown = await fetchOwnerProxyRadar(
      env,
      deps.fetchImpl ?? globalThis.fetch,
      "/radar/vacancies",
    );
  }
  const cleaned = markdown
    .split("\n")
    .map((line) => cleanExternalLine(line, secrets))
    .filter((line): line is string => line !== null)
    .join("\n");
  const structured =
    localStructured.length > 0
      ? localStructured
      : parseVacancyTableRows(cleaned, secrets, minDateIso);
  if (structured.length > 0) {
    return renderStructuredVacancies(structured);
  }
  const current = parseVacancySnapshot(cleaned);
  const baseline = readVacancyBaseline(deps.dataDir);
  const nonEmpty =
    current.companies.length > 0 ||
    current.roles.length > 0 ||
    Object.keys(current.skills).length > 0;
  if (baseline === null) {
    // First run: always persist the baseline silently — never a landscape overview
    // under the hiring-dynamics heading, never fake first-run movement. A scheduled
    // assembly (a fixed clock) omits the block entirely. An interactive assembly
    // (no schedule clock) carries exactly one truthful status line instead: the
    // hiring-dynamics block exists so the owner sees the watch is live, while the
    // landscape itself and any invented "movement" stay out of it.
    if (nonEmpty)
      try {
        writeVacancyBaseline(deps.dataDir, current);
      } catch {
        // A persistence failure must not block the rest of the digest.
      }
    if (!nonEmpty || deps.now !== undefined) return [];
    return [
      "• Hiring radar baseline recorded today — this block reports movement from the next digest.",
    ];
  }
  const diff = diffVacancySnapshots(baseline, current);
  const lines = vacancyLinesFromDiff(diff);
  if (
    nonEmpty ||
    baseline.companies.length > 0 ||
    baseline.roles.length > 0 ||
    Object.keys(baseline.skills).length > 0
  )
    try {
      writeVacancyBaseline(deps.dataDir, current);
    } catch {
      // As above: never block the digest on the snapshot write.
    }
  return lines;
}

/**
 * Assembles the morning digest in the exact contracted block order, omitting empty
 * blocks. All empty means `{send:false, html:""}`. Long output folds into Telegram
 * expandable blockquotes.
 */

type MorningBriefUpdate = {
  readonly title: string;
  readonly summary: string;
  readonly caveat: string;
  readonly url: string;
};

type StackDelta = MorningBriefUpdate & {
  readonly target: string;
  readonly verdict: "apply" | "watch" | "skip";
  readonly actionProposal: string;
};

type MorningBriefComment = {
  readonly topic: string;
  readonly summary: string;
  readonly url: string;
};

type MorningBriefVacancy = {
  readonly company: string;
  readonly role: string;
  readonly essence: string;
  readonly url: string;
};

type MorningBriefOpportunity = {
  readonly title: string;
  readonly summary: string;
  readonly url: string;
  readonly tgUrl: string;
};

type ParsedMorningBrief = {
  readonly referenceDate: string;
  readonly stackDeltas: readonly StackDelta[];
  readonly updates: readonly MorningBriefUpdate[];
  readonly insights: readonly MorningBriefUpdate[];
  readonly comments: readonly MorningBriefComment[];
  readonly vacancies: readonly MorningBriefVacancy[];
  readonly opportunities: readonly MorningBriefOpportunity[];
};

function safeUrl(val: unknown): string {
  const u = typeof val === "string" ? val.trim() : "";
  return SAFE_HTTPS_URL.test(u) ? u : "";
}

function normalizeDeltaVerdict(value: unknown): StackDelta["verdict"] {
  const verdict = typeof value === "string" ? value.trim().toLowerCase() : "";
  return verdict === "apply" || verdict === "skip" ? verdict : "watch";
}

function parseStackDelta(raw: unknown, secrets: readonly string[]): StackDelta | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const url = safeUrl(r.url);
  if (!url || !URL.canParse(url) || cleanExternalLine(url, secrets) !== url) return null;

  const clean = (value: unknown, limit: number): string => {
    if (typeof value !== "string") return "";
    const text = cleanExternalLine(value, secrets) ?? "";
    // The Telegram Markdown converter interprets fold directives before inline escaping.
    if (/<\/?(?:details|summary)\b/iu.test(text)) return "";
    return Array.from(text.trim().replace(/\s+/gu, " ")).slice(0, limit).join("");
  };
  const target = clean(r.target, 45);
  const title = clean(r.title, 85);
  const summary = clean(r.summary, 220);
  if (!target || !title || !summary) return null;
  return {
    target, title, summary, url,
    verdict: normalizeDeltaVerdict(r.verdict),
    actionProposal: clean(r.action_proposal, 180),
    caveat: clean(r.caveat, 120),
  };
}

function parseStackDeltas(raw: unknown, secrets: readonly string[]): StackDelta[] {
  const deltas: StackDelta[] = [];
  if (!Array.isArray(raw)) return deltas;
  for (const item of raw) {
    const delta = parseStackDelta(item, secrets);
    if (!delta) continue;
    deltas.push(delta);
    if (deltas.length === 5) break;
  }
  return deltas;
}

function parseMorningBriefJson(
  rawText: string,
  secrets: readonly string[],
  minRefDateIso: string,
): ParsedMorningBrief | null {
  if (!rawText || !rawText.trim().startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.schema !== "second-brain.morning-brief.v1" && obj.schema !== "second-brain.morning-brief.v2") return null;
  const referenceDate = typeof obj.reference_date === "string" ? obj.reference_date.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(referenceDate) || referenceDate < minRefDateIso) return null;

  const clean = (val: unknown, maxLen: number): string => {
    if (typeof val !== "string") return "";
    const c = cleanExternalLine(val.trim(), secrets);
    return c ? c.slice(0, maxLen) : "";
  };

  const parseUpdates = (arr: unknown, cap: number): MorningBriefUpdate[] => {
    const out: MorningBriefUpdate[] = [];
    if (!Array.isArray(arr)) return out;
    for (const raw of arr) {
      if (typeof raw !== "object" || raw === null) continue;
      const r = raw as Record<string, unknown>;
      const title = clean(r.title, 85);
      const summary = clean(r.summary, 240);
      const caveat = clean(r.caveat, 120);
      const url = safeUrl(r.url);
      if (!title || !summary || !url) continue;
      out.push({ title, summary, caveat, url });
      if (out.length >= cap) break;
    }
    return out;
  };

  const stackDeltas = parseStackDeltas(obj.stack_deltas, secrets);
  const updates = parseUpdates(obj.updates, 4);
  const insights = parseUpdates(obj.insights, 4);

  const comments: MorningBriefComment[] = [];
  if (Array.isArray(obj.comments)) {
    for (const raw of obj.comments) {
      if (typeof raw !== "object" || raw === null) continue;
      const r = raw as Record<string, unknown>;
      const topic = clean(r.topic, 75);
      const summary = clean(r.summary, 240);
      const url = safeUrl(r.url);
      if (!topic || !summary || !url) continue;
      comments.push({ topic, summary, url });
      if (comments.length >= 3) break;
    }
  }

  const vacancies: MorningBriefVacancy[] = [];
  if (Array.isArray(obj.vacancies)) {
    for (const raw of obj.vacancies) {
      if (typeof raw !== "object" || raw === null) continue;
      const r = raw as Record<string, unknown>;
      const company = clean(r.company, 50);
      const role = clean(r.role, 95);
      const essence = clean(r.essence, 150);
      const url = safeUrl(r.url);
      if (!company || !role || !url) continue;
      vacancies.push({ company, role, essence, url });
      if (vacancies.length >= 4) break;
    }
  }

  const opportunities: MorningBriefOpportunity[] = [];
  if (Array.isArray(obj.opportunities)) {
    for (const raw of obj.opportunities) {
      if (typeof raw !== "object" || raw === null) continue;
      const r = raw as Record<string, unknown>;
      const title = clean(r.title, 85);
      const summary = clean(r.summary, 180);
      const url = safeUrl(r.url);
      const tgUrl = safeUrl(r.tg_url);
      if (!title || !summary || !url) continue;
      opportunities.push({ title, summary, url, tgUrl });
      if (opportunities.length >= 2) break;
    }
  }

  const totalCount =
    stackDeltas.length + updates.length + insights.length + comments.length + vacancies.length + opportunities.length;
  if (totalCount < 2) return null;
  return { referenceDate, stackDeltas, updates, insights, comments, vacancies, opportunities };
}

function renderStackDelta(delta: StackDelta): string {
  const heading = `[${delta.verdict.toUpperCase()}] ${delta.target} - ${delta.title}`;
  const action = delta.actionProposal ? ` -&gt; ${escapeHtml(delta.actionProposal)}` : "";
  const caveat = delta.caveat ? ` <i>(${escapeHtml(delta.caveat)})</i>` : "";
  return `• <b>${escapeHtml(heading)}</b> — ${escapeHtml(delta.summary)}${action}${caveat} <a href="${escapeHtml(delta.url)}">[пост]</a>`;
}

function renderMorningBriefTelegramHtml(
  brief: ParsedMorningBrief,
  watchlistLines: readonly string[],
): string {
  const sections: string[] = [`☀️ <b>Утренний срез · ${escapeHtml(formatRuShortDate(brief.referenceDate))}</b>`];

  if (watchlistLines.length > 0) {
    sections.push(`🔔 <b>Обновления по трекам</b>\n${watchlistLines.join("\n")}`);
  }
  const actionable = brief.stackDeltas.filter((d) => d.verdict !== "skip");
  if (actionable.length > 0) {
    sections.push(`🎯 <b>Дельта для нашего стека</b>\n${actionable.map(renderStackDelta).join("\n")}`);
  }
  if (brief.updates.length > 0) {
    const lines = brief.updates.map((u) => {
      const cav = u.caveat ? ` <i>(${escapeHtml(u.caveat)})</i>` : "";
      return `• <b>${escapeHtml(u.title)}</b> — ${escapeHtml(u.summary)}${cav} <a href="${escapeHtml(u.url)}">[пост]</a>`;
    });
    sections.push(`🚀 <b>Обновы продуктов и моделей</b>\n${lines.join("\n")}`);
  }
  if (brief.insights.length > 0) {
    const lines = brief.insights.map((u) => {
      const cav = u.caveat ? ` <i>(${escapeHtml(u.caveat)})</i>` : "";
      return `• <b>${escapeHtml(u.title)}</b> — ${escapeHtml(u.summary)}${cav} <a href="${escapeHtml(u.url)}">[тред]</a>`;
    });
    sections.push(`💡 <b>Инсайты, идеи и практика</b>\n${lines.join("\n")}`);
  }
  if (brief.comments.length > 0) {
    const lines = brief.comments.map(
      (c) =>
        `• <b>${escapeHtml(c.topic)}</b> — ${escapeHtml(c.summary)} <a href="${escapeHtml(c.url)}">[коммент]</a>`,
    );
    sections.push(`💬 <b>Ценные комменты из чатов</b>\n${lines.join("\n")}`);
  }
  if (brief.vacancies.length > 0) {
    const lines = brief.vacancies.map((v) => {
      const ess = v.essence ? ` — ${escapeHtml(v.essence)}` : "";
      return `• <b>${escapeHtml(v.company)}</b> · ${escapeHtml(v.role)}${ess} <a href="${escapeHtml(v.url)}">[пост]</a>`;
    });
    sections.push(`💼 <b>Вакансии ML/LLM</b>\n${lines.join("\n")}`);
  }
  if (brief.opportunities.length > 0) {
    const lines = brief.opportunities.map((o) => {
      const tg = o.tgUrl ? ` · <a href="${escapeHtml(o.tgUrl)}">[пост]</a>` : "";
      return `• <b>${escapeHtml(o.title)}</b> — ${escapeHtml(o.summary)} <a href="${escapeHtml(o.url)}">[сайт]</a>${tg}`;
    });
    sections.push(`🎯 <b>Стоит глянуть</b>\n${lines.join("\n")}`);
  }

  return sections.join("\n\n");
}

async function tryEditorialMorningBrief(deps: OwnerDigestDeps): Promise<string | null> {
  if (deps.blocks !== undefined) return null;
  const env = deps.env ?? process.env;
  const secrets = secretValuesOf(env);
  const enabled = (env.ENABLE_SECOND_BRAIN ?? "").trim() === "1";
  const brainDir = (deps.secondBrainDir ?? env.SECOND_BRAIN_DIR ?? "").trim();
  const refNow = deps.now ?? Date.now();
  const minRefDateIso = new Date(refNow - 3 * 86_400_000).toISOString().slice(0, 10);

  let rawJson = "";
  if (enabled && brainDir !== "") {
    rawJson = readBrainFile(brainDir, join("radars", "morning-brief.json"));
  }
  if (!rawJson && (env.SECOND_BRAIN_PROXY_URL ?? "").trim() !== "") {
    rawJson = await fetchOwnerProxyRadar(
      env,
      deps.fetchImpl ?? globalThis.fetch,
      "/radar/morning-brief",
    );
  }
  if (!rawJson) return null;
  const brief = parseMorningBriefJson(rawJson, secrets, minRefDateIso);
  if (!brief) return null;
  const watchlistLines = await watchlistBlock(deps);
  return renderMorningBriefTelegramHtml(brief, watchlistLines);
}

export async function assembleOwnerMorningDigest(
  deps: OwnerDigestDeps,
): Promise<OwnerDigestResult> {
  const editorialHtml = await tryEditorialMorningBrief(deps);
  if (editorialHtml !== null) {
    return {
      send: true,
      html: editorialHtml,
      trust_level: "DATA_ONLY",
      executable: false,
    };
  }
  const filter = new Set(
    (deps.blocks ?? BLOCK_ORDER).filter((name): name is BlockName =>
      Object.hasOwn(BLOCK_HEADINGS, name),
    ),
  );
  const sections: { name: BlockName; lines: string[] }[] = [];
  for (const name of BLOCK_ORDER) {
    if (!filter.has(name)) continue;
    const lines =
      name === "watchlist"
        ? await watchlistBlock(deps)
        : name === "posts"
          ? await postsBlock(deps)
          : name === "events"
            ? await eventsBlock(deps)
            : await vacanciesBlock(deps);
    if (lines.length > 0) sections.push({ name, lines });
  }
  if (sections.length === 0)
    return { send: false, html: "", trust_level: "DATA_ONLY", executable: false };
  let total = 0;
  for (const section of sections)
    for (const line of section.lines) total += line.length;
  const expandable = total > EXPANDABLE_THRESHOLD;
  const parts: string[] = [];
  for (const section of sections) {
    const body = section.lines.join("\n");
    parts.push(
      expandable
        ? `<b>${BLOCK_HEADINGS[section.name]}</b>\n<blockquote expandable>${body}</blockquote>`
        : `<b>${BLOCK_HEADINGS[section.name]}</b>\n${body}`,
    );
  }
  return {
    send: true,
    html: parts.join("\n\n"),
    trust_level: "DATA_ONLY",
    executable: false,
  };
}
