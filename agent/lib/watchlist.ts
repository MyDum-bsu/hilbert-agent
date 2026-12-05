// Owner watchlist: a small, owner-only persistent store of GitHub issues, repositories
// and tools the owner wants to follow, plus the deterministic poller that turns remote
// state transitions into concise Telegram HTML alerts.
//
// Security contract:
//   - The store lives only inside the caller-supplied dataDir (`watchlist.json`, mode
//     0600, atomic write through fs-atomic). Tokens are never persisted or logged.
//   - The GitHub API base is exact-allowlisted: the real API or a literal loopback test
//     endpoint. Anything else fails closed with zero fetches.
//   - Every remote string is redacted and sanitized inbound before it is stored or shown;
//     fields that carry an attack signal are omitted rather than echoed.
//   - Alerts are DATA_ONLY: they render, never execute.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  acquireFileLock,
  acquireFileLockSync,
  releaseFileLock,
  writeFileAtomicSync,
} from "./fs-atomic.ts";
import { hasInboundAttackSignal, sanitizeInbound } from "./security-gate.ts";
import { scanAndRedactInboundSecrets } from "./inbound-secret-filter.ts";

export type WatchKind = "github_issue" | "github_repo" | "tool_watch";

export type WatchTarget = {
  readonly kind: WatchKind;
  readonly key: string;
  readonly owner?: string;
  readonly repo?: string;
  readonly issue?: number;
  readonly slug?: string;
  /** Optional radar mention needle of a tool watch; validated before it is stored. */
  readonly keyword?: string;
};

export type WatchAlert = {
  readonly html: string;
  readonly trust_level: "DATA_ONLY";
  readonly executable: false;
};

export type WatchDelta = {
  readonly changed: boolean;
  readonly reasons: readonly string[];
};

export type WatchPollResult = {
  readonly changed: boolean;
  readonly alerts: readonly WatchAlert[];
  readonly checked: number;
  readonly errors: readonly string[];
  readonly rateLimited: boolean;
};

export type WatchPollOptions = {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly now?: number;
  readonly radarText?: string;
};

const SCHEMA_VERSION = 1;
const MAX_ITEMS = 200;
const MAX_RECENT_DELTAS = 10;
const STORE_FILE = "watchlist.json";
const LOCK_FILE = "watchlist.lock";
const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/u;
const ISSUE_NUMBER = /^[1-9]\d*$/u;
const DEFAULT_API_BASE = "https://api.github.com";
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 30 * 60_000;

// ── Parsing ──────────────────────────────────────────────────────────────────

const validSegment = (value: string): boolean => SEGMENT.test(value);

function issueTarget(owner: string, repo: string, issue: number): WatchTarget {
  return {
    kind: "github_issue",
    key: `issue:${owner}/${repo}#${issue}`,
    owner,
    repo,
    issue,
  };
}

function repoTarget(owner: string, repo: string): WatchTarget {
  return { kind: "github_repo", key: `repo:${owner}/${repo}`, owner, repo };
}

function toolTarget(slug: string): WatchTarget {
  return { kind: "tool_watch", key: `tool:${slug}`, slug };
}

function parseIssueNumber(text: string): number | null {
  if (!ISSUE_NUMBER.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseRepoPair(owner: string, repo: string): { owner: string; repo: string } | null {
  return validSegment(owner) && validSegment(repo) ? { owner, repo } : null;
}

/** Canonical (`issue:…`, `repo:…`, `tool:…`) and shorthand target forms, or null. */
function parseShorthand(raw: string): WatchTarget | null {
  let match = /^issue:([^/\s]+)\/([^/\s#]+)#(\S+)$/u.exec(raw);
  if (match) {
    const pair = parseRepoPair(match[1] ?? "", match[2] ?? "");
    const issue = parseIssueNumber(match[3] ?? "");
    return pair && issue !== null ? issueTarget(pair.owner, pair.repo, issue) : null;
  }
  match = /^repo:([^/\s]+)\/([^/\s#]+)$/u.exec(raw);
  if (match) {
    const pair = parseRepoPair(match[1] ?? "", match[2] ?? "");
    return pair ? repoTarget(pair.owner, pair.repo) : null;
  }
  match = /^tool:([^\s]+)$/u.exec(raw);
  if (match) {
    const slug = match[1] ?? "";
    return validSegment(slug) ? toolTarget(slug) : null;
  }
  match = /^([^/\s]+)\/([^/\s#]+)#(\S+)$/u.exec(raw);
  if (match) {
    const pair = parseRepoPair(match[1] ?? "", match[2] ?? "");
    const issue = parseIssueNumber(match[3] ?? "");
    return pair && issue !== null ? issueTarget(pair.owner, pair.repo, issue) : null;
  }
  match = /^([^/\s:#]+)\/([^/\s#]+)$/u.exec(raw);
  if (match) {
    const pair = parseRepoPair(match[1] ?? "", match[2] ?? "");
    return pair ? repoTarget(pair.owner, pair.repo) : null;
  }
  return null;
}

/** Strict `https://github.com` URL forms; every identity-altering extra rejects. */
function parseUrl(raw: string): WatchTarget | null {
  if (!/^https?:\/\//u.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.hostname !== "github.com") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.search !== "" || url.hash !== "") return null;
  if (url.port !== "") return null;
  let path = url.pathname;
  if (path !== "/" && path.endsWith("/")) {
    // One trailing slash is the same resource, not an identity-altering extra.
    if (path.endsWith("//")) return null;
    path = path.slice(0, -1);
  }
  const parts = path.split("/").filter((part) => part !== "");
  if (parts.length !== path.split("/").length - 1) return null; // empty segment inside
  if (parts.some((part) => part.includes("%") || part !== decodeURIComponentSafe(part)))
    return null;
  if (parts.length === 2) {
    const pair = parseRepoPair(parts[0] ?? "", parts[1] ?? "");
    return pair ? repoTarget(pair.owner, pair.repo) : null;
  }
  if (parts.length === 4 && (parts[2] === "issues" || parts[2] === "pull")) {
    const pair = parseRepoPair(parts[0] ?? "", parts[1] ?? "");
    const issue = parseIssueNumber(parts[3] ?? "");
    return pair && issue !== null ? issueTarget(pair.owner, pair.repo, issue) : null;
  }
  return null;
}

function decodeURIComponentSafe(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return `\0${part}`;
  }
}

const KINDS: readonly WatchKind[] = ["github_issue", "github_repo", "tool_watch"];

/**
 * Parses a raw watch target into its canonical form. Accepts `owner/repo#123`,
 * strict GitHub issue/pull/repo URLs, `tool:<slug>`, a bare slug only when the
 * caller explicitly asks for a tool watch, and already-canonical keys. Anything
 * identity-altering (padding, wrong host or scheme, extra path parts, queries,
 * encodings, a mismatched explicit kind) returns null.
 */
export function parseWatchTarget(raw: string, explicitKind?: string): WatchTarget | null {
  if (typeof raw !== "string" || raw === "" || raw.trim() !== raw) return null;
  if (explicitKind !== undefined && !KINDS.includes(explicitKind as WatchKind)) return null;
  let parsed: WatchTarget | null = /^https?:\/\//u.test(raw)
    ? parseUrl(raw)
    : parseShorthand(raw);
  if (
    parsed === null &&
    !/^https?:\/\//u.test(raw) &&
    validSegment(raw) &&
    explicitKind === "tool_watch"
  )
    parsed = toolTarget(raw);
  if (parsed === null) return null;
  if (explicitKind !== undefined && parsed.kind !== explicitKind) return null;
  return parsed;
}

// ── Store ────────────────────────────────────────────────────────────────────

type StoreItem = {
  key: string;
  kind: WatchKind;
  owner?: string;
  repo?: string;
  issue?: number;
  slug?: string;
  keyword?: string;
  addedAt: number;
  lastCheckedAt: number | null;
  etags: Record<string, string>;
  snapshot: Record<string, unknown> | null;
  rateLimitedUntil?: number;
  recentDeltas: Array<{ at: number; html: string; url?: string }>;
};

type Store = {
  schemaVersion: number;
  items: StoreItem[];
  rateLimitedUntil?: number;
};

const storePath = (dataDir: string): string => join(dataDir, STORE_FILE);

function emptyStore(): Store {
  return { schemaVersion: SCHEMA_VERSION, items: [] };
}

function isStoreItem(value: unknown): value is StoreItem {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.key === "string" &&
    typeof item.kind === "string" &&
    KINDS.includes(item.kind as WatchKind)
  );
}

function readStore(dataDir: string): Store {
  const file = storePath(dataDir);
  if (!existsSync(file)) return emptyStore();
  // Owner state is fail-closed, never self-healing by deletion: a corrupt or wrongly
  // shaped store must stay on disk for inspection instead of being overwritten by
  // the first poll with an empty list.
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("watchlist_store_corrupt: invalid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("watchlist_store_corrupt: root is not an object");
  const raw = parsed as Record<string, unknown>;
  if (!Array.isArray(raw.items))
    throw new Error("watchlist_store_corrupt: items is not an array");
  const items = raw.items.filter(isStoreItem);
  return {
    schemaVersion: SCHEMA_VERSION,
    ...(typeof raw.rateLimitedUntil === "number" && Number.isFinite(raw.rateLimitedUntil)
      ? { rateLimitedUntil: raw.rateLimitedUntil }
      : {}),
    items: items.map((item) => ({
      key: item.key,
      kind: item.kind,
      ...(item.owner === undefined ? {} : { owner: item.owner }),
      ...(item.repo === undefined ? {} : { repo: item.repo }),
      ...(item.issue === undefined ? {} : { issue: item.issue }),
      ...(item.slug === undefined ? {} : { slug: item.slug }),
      ...(item.keyword === undefined ? {} : { keyword: item.keyword }),
      addedAt: typeof item.addedAt === "number" ? item.addedAt : 0,
      lastCheckedAt: typeof item.lastCheckedAt === "number" ? item.lastCheckedAt : null,
      etags:
        typeof item.etags === "object" && item.etags !== null ? item.etags : {},
      snapshot:
        typeof item.snapshot === "object" ? item.snapshot : null,
      recentDeltas: Array.isArray(item.recentDeltas) ? item.recentDeltas : [],
      ...(typeof item.rateLimitedUntil === "number"
        ? { rateLimitedUntil: item.rateLimitedUntil }
        : {}),
    })),
  };
}

function writeStore(dataDir: string, store: Store): void {
  writeFileAtomicSync(storePath(dataDir), JSON.stringify(store, null, 2), {
    mode: 0o600,
  });
}

/**
 * The optional radar keyword of a tool watch: a short printable needle of letters,
 * digits, underscore, dash, dot and space. Trimmed; anything with control characters
 * or outside the conservative alphabet rejects the whole add before any write.
 */
const KEYWORD_RE = /^[A-Za-z0-9_. -]{1,100}$/u;

export function normalizeWatchKeyword(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return KEYWORD_RE.test(trimmed) ? trimmed : null;
}

function normalizeTarget(target: WatchTarget): WatchTarget | null {
  if (typeof target !== "object" || target === null) return null;
  const canonical = parseWatchTarget(String(target.key ?? ""));
  if (canonical === null) return null;
  if (canonical.kind !== target.kind || canonical.key !== target.key) return null;
  const extra = target as Record<string, unknown>;
  // Optional attached repository of a tool watch must itself be a valid pair.
  if (canonical.kind === "tool_watch" && extra.repo !== undefined) {
    if (typeof extra.repo !== "string") return null;
    const pair = /^([^/\s]+)\/([^/\s#]+)$/u.exec(extra.repo);
    if (!pair || !parseRepoPair(pair[1] ?? "", pair[2] ?? "")) return null;
  }
  if (extra.keyword !== undefined && normalizeWatchKeyword(extra.keyword) === null)
    return null;
  return { ...target, ...canonical };
}

/**
 * Adds or upserts one parsed target. Invalid input throws before the store is
 * even created; the 201st distinct item throws fail-closed instead of evicting.
 */
export function addWatchItem(dataDir: string, target: WatchTarget): StoreItem {
  const normalized = normalizeTarget(target);
  if (normalized === null) throw new Error("watchlist: invalid watch target");
  const lock = acquireFileLockSync(join(dataDir, LOCK_FILE));
  if (lock === null) throw new Error("watchlist: store lock is busy");
  try {
    const store = readStore(dataDir);
    const existing = store.items.find((item) => item.key === normalized.key);
    if (existing) {
      // A tool watch may gain its attached repository or radar keyword on a repeated add.
      const extra = target as Record<string, unknown>;
      let updated = false;
      if (typeof extra.repo === "string" && existing.repo !== extra.repo) {
        existing.repo = extra.repo;
        updated = true;
      }
      const keyword = normalizeWatchKeyword(extra.keyword);
      if (
        existing.kind === "tool_watch" &&
        keyword !== undefined &&
        keyword !== null &&
        existing.keyword !== keyword
      ) {
        existing.keyword = keyword;
        updated = true;
      }
      if (updated) writeStore(dataDir, store);
      return existing;
    }
    if (store.items.length >= MAX_ITEMS)
      throw new Error(`watchlist: cap of ${MAX_ITEMS} items reached`);
    const item: StoreItem = {
      key: normalized.key,
      kind: normalized.kind,
      ...(normalized.owner === undefined ? {} : { owner: normalized.owner }),
      ...(normalized.repo === undefined ? {} : { repo: normalized.repo }),
      ...(normalized.issue === undefined ? {} : { issue: normalized.issue }),
      ...(normalized.slug === undefined ? {} : { slug: normalized.slug }),
      addedAt: Date.now(),
      lastCheckedAt: null,
      etags: {},
      snapshot: null,
      recentDeltas: [],
    };
    // An attached tool repository rides along as a plain string, already validated.
    const extra = target as Record<string, unknown>;
    if (normalized.kind === "tool_watch" && typeof extra.repo === "string")
      item.repo = extra.repo;
    if (normalized.kind === "tool_watch") {
      const keyword = normalizeWatchKeyword(extra.keyword);
      if (keyword !== undefined && keyword !== null) item.keyword = keyword;
    }
    store.items.push(item);
    writeStore(dataDir, store);
    return item;
  } finally {
    releaseFileLock(lock);
  }
}

/** Removes exactly one canonical key; unknown keys are a no-op. */
export function removeWatchItem(dataDir: string, canonicalKey: string): boolean {
  const canonical = parseWatchTarget(String(canonicalKey ?? ""));
  if (canonical === null) throw new Error("watchlist: invalid canonical key");
  const lock = acquireFileLockSync(join(dataDir, LOCK_FILE));
  if (lock === null) throw new Error("watchlist: store lock is busy");
  try {
    const store = readStore(dataDir);
    const before = store.items.length;
    store.items = store.items.filter((item) => item.key !== canonical.key);
    if (store.items.length !== before) writeStore(dataDir, store);
    return store.items.length !== before;
  } finally {
    releaseFileLock(lock);
  }
}

/** All stored items in insertion order; a missing or corrupt store reads empty. */
export function listWatchItems(dataDir: string): readonly StoreItem[] {
  return readStore(dataDir).items;
}

// ── Delta computation ────────────────────────────────────────────────────────

type IssueSnapshot = {
  readonly state: string;
  readonly title: string;
  readonly comments: number;
  readonly labels: readonly string[];
  readonly updatedAt: string;
  readonly url: string;
  readonly mergedAt: string | null;
};

type ReleaseSnapshot = {
  readonly release: string | null;
  readonly url: string;
  readonly mentioned: boolean;
};

// Element-wise comparison after sorting: concatenation of any kind could collide
// (["ab","c"] versus ["a","bc"]), ordered pairwise equality cannot.
const sameLabels = (a: readonly string[], b: readonly string[]): boolean => {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, index) => value === right[index]);
};

/**
 * The real-state comparison behind every alert: state transitions, comment count
 * growth, label set changes, new releases/tags and radar mentions count; cosmetic
 * title/updated_at movement does not.
 */
export function computeWatchDelta(
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
): WatchDelta {
  if (before === null) return { changed: false, reasons: [] };
  const reasons: string[] = [];
  if (
    typeof before.state === "string" &&
    typeof after.state === "string" &&
    before.state !== after.state
  ) {
    const merged = typeof after.mergedAt === "string" && after.mergedAt !== "";
    reasons.push(
      merged && after.state === "closed"
        ? `merged (was ${before.state})`
        : `${before.state} → ${after.state}`,
    );
  } else if (
    typeof after.mergedAt === "string" &&
    after.mergedAt !== "" &&
    before.mergedAt !== after.mergedAt
  ) {
    reasons.push("merged");
  }
  const beforeComments = typeof before.comments === "number" ? before.comments : 0;
  const afterComments = typeof after.comments === "number" ? after.comments : 0;
  if (afterComments > beforeComments)
    reasons.push(`${afterComments} comments (+${afterComments - beforeComments})`);
  const beforeLabels = Array.isArray(before.labels) ? (before.labels as string[]) : [];
  const afterLabels = Array.isArray(after.labels) ? (after.labels as string[]) : [];
  if (!sameLabels(beforeLabels, afterLabels)) reasons.push("labels changed");
  const releaseText =
    typeof after.release === "string" || typeof after.release === "number"
      ? String(after.release)
      : "";
  if (
    "release" in after &&
    before.release !== undefined &&
    after.release !== before.release &&
    after.release !== null &&
    releaseText !== ""
  )
    reasons.push(`new release ${releaseText}`);
  if (
    "release" in after &&
    before.release === undefined &&
    after.release !== null &&
    releaseText !== ""
  )
    reasons.push(`new release ${releaseText}`);
  if (before.mentioned === false && after.mentioned === true)
    reasons.push("new radar mention");
  return { changed: reasons.length > 0, reasons };
}

// ── Polling ──────────────────────────────────────────────────────────────────

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** The exact allowlist for the GitHub API base: the real API or a literal loopback. */
export function resolveGitHubApiBase(
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const raw = (env.GITHUB_API_BASE_URL ?? "").trim();
  if (raw === "" || raw === DEFAULT_API_BASE) return DEFAULT_API_BASE;
  const loopback = /^http:\/\/(127\.0\.0\.1|\[::1\]):(\d{1,5})$/u.exec(raw);
  if (loopback) {
    const port = Number(loopback[2]);
    if (port >= 1 && port <= 65535) return raw;
  }
  return null;
}

function resolveToken(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const direct = (env.GITHUB_TOKEN ?? "").trim();
  if (direct !== "") return direct;
  const file = (env.GITHUB_TOKEN_FILE ?? "").trim();
  if (file === "") return "";
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

/** Exact configured-secret removal plus the shared inbound secret scanner. */
function redactRemoteText(text: string, secrets: readonly string[]): string {
  let redacted = text;
  for (const secret of secrets)
    if (secret.length >= 8) redacted = redacted.split(secret).join("[REDACTED_SECRET]");
  return scanAndRedactInboundSecrets(redacted).redactedText;
}

/** Secret redaction plus the inbound gate; attack-carrying fields are omitted. */
function cleanRemoteString(value: unknown, token: string): string | null {
  if (typeof value !== "string") return null;
  const redacted = redactRemoteText(value, token ? [token] : []);
  const sanitized = sanitizeInbound(redacted, 4_000, { surface: "web" });
  if (sanitized.blocked || hasInboundAttackSignal(sanitized)) return null;
  return sanitized.text;
}

function alertOf(lines: readonly string[]): WatchAlert {
  return {
    html: lines.filter((line) => line.trim() !== "").slice(0, 4).join("\n"),
    trust_level: "DATA_ONLY",
    executable: false,
  };
}

const issueUrl = (owner: string, repo: string, issue: number): string =>
  `https://github.com/${owner}/${repo}/issues/${issue}`;

const repoUrl = (owner: string, repo: string): string =>
  `https://github.com/${owner}/${repo}`;

const releaseUrl = (owner: string, repo: string, tag: string): string =>
  SEGMENT.test(tag)
    ? `https://github.com/${owner}/${repo}/releases/tag/${tag}`
    : repoUrl(owner, repo);

function issueAlert(
  item: StoreItem,
  snapshot: IssueSnapshot,
  delta: WatchDelta,
): WatchAlert {
  const owner = item.owner ?? "";
  const repo = item.repo ?? "";
  const issue = item.issue ?? 0;
  const url = issueUrl(owner, repo, issue);
  const label = `${owner}/${repo}#${issue}`;
  const head = `<a href="${url}">${escapeHtml(label)}</a> ${escapeHtml(delta.reasons[0] ?? "updated")}`;
  const detail =
    delta.reasons.length > 1
      ? `Also: ${escapeHtml(delta.reasons.slice(1).join("; "))}`
      : `Labels: ${escapeHtml(snapshot.labels.join(", ") || "none")}`;
  return alertOf([head, detail]);
}

function releaseAlert(
  display: string,
  url: string,
  delta: WatchDelta,
): WatchAlert {
  const head = `<a href="${url}">${escapeHtml(display)}</a> ${escapeHtml(delta.reasons[0] ?? "updated")}`;
  const detail =
    delta.reasons.length > 1
      ? `Also: ${escapeHtml(delta.reasons.slice(1).join("; "))}`
      : `Watch: repository release changed`;
  return alertOf([head, detail]);
}

function radarAlert(slug: string): WatchAlert {
  return alertOf([
    `${escapeHtml(slug)} is on the radar`,
    "Watch: new radar mention for this tool",
  ]);
}

type FetchOutcome =
  | { readonly kind: "ok"; readonly body: unknown; readonly etag: string | null }
  | { readonly kind: "not-modified" }
  | { readonly kind: "not-found" }
  | { readonly kind: "rate-limited"; readonly retryAfterMs: number | null }
  | { readonly kind: "error"; readonly message: string };

async function fetchEndpoint(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
  etag: string | undefined,
): Promise<FetchOutcome> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "hilbert-agent",
  };
  if (token !== "") headers.authorization = `Bearer ${token}`;
  if (etag) headers["if-none-match"] = etag;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    return {
      kind: "error",
      message: redactRemoteText(
        error instanceof Error ? error.message : String(error),
        token ? [token] : [],
      ),
    };
  }
  if (response.status === 304) return { kind: "not-modified" };
  if (response.status === 404) return { kind: "not-found" };
  if (response.status === 403 || response.status === 429) {
    const remaining = response.headers.get("x-ratelimit-remaining");
    const retryAfter = response.headers.get("retry-after");
    if (remaining === "0" || retryAfter !== null) {
      const seconds = retryAfter !== null ? Number(retryAfter) : Number.NaN;
      return {
        kind: "rate-limited",
        retryAfterMs:
          Number.isFinite(seconds) && seconds >= 0
            ? seconds * 1000
            : null,
      };
    }
    return { kind: "error", message: `GitHub HTTP ${response.status}` };
  }
  if (!response.ok) return { kind: "error", message: `GitHub HTTP ${response.status}` };
  try {
    const body: unknown = await response.json();
    return { kind: "ok", body, etag: response.headers.get("etag") };
  } catch {
    return { kind: "error", message: "GitHub response was not JSON" };
  }
}

function issueSnapshotOf(body: unknown, token: string): IssueSnapshot | null {
  if (typeof body !== "object" || body === null) return null;
  const raw = body as Record<string, unknown>;
  if (typeof raw.state !== "string") return null;
  const labels = Array.isArray(raw.labels)
    ? raw.labels
        .map((label) => {
          const name: unknown =
            typeof label === "object" && label !== null
              ? (label as Record<string, unknown>).name
              : label;
          return cleanRemoteString(name, token);
        })
        .filter((name): name is string => typeof name === "string" && name !== "")
    : [];
  const pullRequest =
    typeof raw.pull_request === "object" && raw.pull_request !== null
      ? (raw.pull_request as Record<string, unknown>)
      : null;
  const state = cleanRemoteString(raw.state.slice(0, 40), token);
  if (state === null || state === "") return null;
  const mergedAt =
    pullRequest && typeof pullRequest.merged_at === "string"
      ? cleanRemoteString(pullRequest.merged_at, token)
      : null;
  return {
    state,
    title: cleanRemoteString(raw.title, token) ?? "",
    comments: typeof raw.comments === "number" ? raw.comments : 0,
    labels,
    updatedAt: cleanRemoteString(raw.updated_at, token) ?? "",
    url: cleanRemoteString(raw.html_url, token) ?? "",
    mergedAt,
  };
}

function releaseSnapshotOf(
  body: unknown,
  token: string,
  mentioned: boolean,
): ReleaseSnapshot | null {
  if (typeof body !== "object" || body === null) return null;
  const raw = body as Record<string, unknown>;
  const tag = cleanRemoteString(raw.tag_name ?? raw.name, token);
  return { release: tag, url: "", mentioned };
}

function tagSnapshotOf(body: unknown, token: string, mentioned: boolean): ReleaseSnapshot {
  const first: unknown = Array.isArray(body) ? body[0] : null;
  const name =
    typeof first === "object" && first !== null
      ? cleanRemoteString((first as Record<string, unknown>).name, token)
      : null;
  return { release: name, url: "", mentioned };
}

const mentionsTool = (radarText: string, slug: string): boolean =>
  radarText.toLowerCase().includes(slug.toLowerCase());

type ItemPoll = {
  readonly alerts: WatchAlert[];
  readonly checked: number;
  readonly errors: string[];
  readonly rateLimited: boolean;
  readonly changed: boolean;
};

async function pollIssueItem(
  item: StoreItem,
  base: string,
  token: string,
  fetchImpl: typeof fetch,
  now: number,
): Promise<ItemPoll> {
  const errors: string[] = [];
  const alerts: WatchAlert[] = [];
  const endpoint = `${base}/repos/${item.owner}/${item.repo}/issues/${item.issue}`;
  const outcome = await fetchEndpoint(fetchImpl, endpoint, token, item.etags[endpoint]);
  if (outcome.kind === "rate-limited") {
    item.rateLimitedUntil = now + (outcome.retryAfterMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS);
    return { alerts, checked: 0, errors, rateLimited: true, changed: false };
  }
  if (outcome.kind === "error") {
    errors.push(`${item.key}: ${outcome.message}`);
    return { alerts, checked: 0, errors, rateLimited: false, changed: false };
  }
  item.lastCheckedAt = now;
  if (outcome.kind === "not-modified")
    return { alerts, checked: 1, errors, rateLimited: false, changed: false };
  if (outcome.kind === "not-found") {
    errors.push(`${item.key}: not found`);
    return { alerts, checked: 1, errors, rateLimited: false, changed: false };
  }
  if (outcome.etag !== null) item.etags[endpoint] = outcome.etag;
  const snapshot = issueSnapshotOf(outcome.body, token);
  if (snapshot === null) {
    errors.push(`${item.key}: unsafe or malformed issue payload`);
    return { alerts, checked: 1, errors, rateLimited: false, changed: false };
  }
  const previous = item.snapshot;
  item.snapshot = { ...snapshot };
  if (previous === null) return { alerts, checked: 1, errors, rateLimited: false, changed: false };
  const delta = computeWatchDelta(previous, { ...snapshot });
  if (!delta.changed) return { alerts, checked: 1, errors, rateLimited: false, changed: false };
  const alert = issueAlert(item, snapshot, delta);
  rememberDelta(item, alert, now, issueUrl(item.owner ?? "", item.repo ?? "", item.issue ?? 0));
  alerts.push(alert);
  return { alerts, checked: 1, errors, rateLimited: false, changed: true };
}

function rememberDelta(item: StoreItem, alert: WatchAlert, now: number, url?: string): void {
  item.recentDeltas = [
    { at: now, html: alert.html, ...(url === undefined ? {} : { url }) },
    ...item.recentDeltas,
  ].slice(0, MAX_RECENT_DELTAS);
}

async function pollReleaseItem(
  item: StoreItem,
  base: string,
  token: string,
  fetchImpl: typeof fetch,
  now: number,
  pair: { readonly owner: string; readonly repo: string },
  mentioned: boolean,
  display: string,
): Promise<ItemPoll> {
  const errors: string[] = [];
  const alerts: WatchAlert[] = [];
  let checked = 0;
  let rateLimited = false;
  const latestEndpoint = `${base}/repos/${pair.owner}/${pair.repo}/releases/latest`;
  const tagsEndpoint = `${base}/repos/${pair.owner}/${pair.repo}/tags?per_page=1`;
  let snapshot: ReleaseSnapshot | null = null;
  let transportFailure = false;

  const latest = await fetchEndpoint(fetchImpl, latestEndpoint, token, item.etags[latestEndpoint]);
  if (latest.kind === "rate-limited") {
    item.rateLimitedUntil = now + (latest.retryAfterMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS);
    rateLimited = true;
  } else if (latest.kind === "error") {
    errors.push(`${item.key}: ${latest.message}`);
    transportFailure = true;
  } else {
    checked += 1;
    item.lastCheckedAt = now;
    if (latest.kind === "ok") {
      if (latest.etag !== null) item.etags[latestEndpoint] = latest.etag;
      snapshot = releaseSnapshotOf(latest.body, token, mentioned);
      if (snapshot === null) errors.push(`${item.key}: unsafe or malformed release payload`);
    } else if (latest.kind === "not-found") {
      const tags = await fetchEndpoint(fetchImpl, tagsEndpoint, token, item.etags[tagsEndpoint]);
      if (tags.kind === "rate-limited") {
        item.rateLimitedUntil = now + (tags.retryAfterMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS);
        rateLimited = true;
      } else if (tags.kind === "error") {
        errors.push(`${item.key}: ${tags.message}`);
        transportFailure = true;
      } else {
        checked += 1;
        if (tags.kind === "ok") {
          if (tags.etag !== null) item.etags[tagsEndpoint] = tags.etag;
          snapshot = tagSnapshotOf(tags.body, token, mentioned);
        }
        // 304 on the tags endpoint: the stored snapshot already reflects the state.
      }
    }
    // 304 on releases/latest: no remote movement; the mention flag can still move.
    if (latest.kind === "not-modified" && item.snapshot !== null) {
      const stored = item.snapshot;
      const before = stored.mentioned === true;
      if (before !== mentioned) snapshot = { ...(stored as unknown as ReleaseSnapshot), mentioned };
    }
  }

  if (rateLimited) return { alerts, checked, errors, rateLimited: true, changed: false };
  if (transportFailure) return { alerts, checked, errors, rateLimited: false, changed: false };
  if (snapshot === null) {
    // Nothing new remotely; only a radar mention edge can still be a delta.
    const stored = item.snapshot;
    if (stored !== null && stored.mentioned === false && mentioned) {
      const alert = radarAlert(item.slug ?? display);
      rememberDelta(item, alert, now);
      alerts.push(alert);
      item.snapshot = { ...stored, mentioned: true };
      return { alerts, checked, errors, rateLimited: false, changed: true };
    }
    if (stored !== null && stored.mentioned !== mentioned)
      item.snapshot = { ...stored, mentioned };
    return { alerts, checked, errors, rateLimited: false, changed: false };
  }
  const previous = item.snapshot;
  item.snapshot = { ...snapshot };
  if (previous === null) return { alerts, checked, errors, rateLimited: false, changed: false };
  const delta = computeWatchDelta(previous, { ...snapshot });
  if (!delta.changed) return { alerts, checked, errors, rateLimited: false, changed: false };
  const mentionOnly = delta.reasons.every((reason) => reason === "new radar mention");
  let alert: WatchAlert;
  if (mentionOnly) {
    alert = radarAlert(item.slug ?? display);
    rememberDelta(item, alert, now);
  } else {
    const tag = snapshot.release ?? "";
    const url =
      snapshot.release !== null
        ? releaseUrl(pair.owner, pair.repo, tag)
        : repoUrl(pair.owner, pair.repo);
    alert = releaseAlert(display, url, delta);
    rememberDelta(item, alert, now, url);
  }
  alerts.push(alert);
  return { alerts, checked, errors, rateLimited: false, changed: true };
}

function splitPair(repo: string): { readonly owner: string; readonly repo: string } | null {
  const match = /^([^/\s]+)\/([^/\s#]+)$/u.exec(repo);
  if (!match) return null;
  const owner = match[1] ?? "";
  const name = match[2] ?? "";
  return validSegment(owner) && validSegment(name) ? { owner, repo: name } : null;
}

/**
 * One deterministic poll of every stored item. Conditional requests carry the
 * stored ETag; a 304 refreshes only lastCheckedAt. The first successful snapshot
 * of an item is a baseline and never alerts. Rate-limit answers persist a backoff
 * that suppresses follow-up fetches; every other failure is an error entry, not
 * an alert.
 */
export async function pollWatchlist(
  dataDir: string,
  options: WatchPollOptions = {},
): Promise<WatchPollResult> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? Date.now();
  const token = resolveToken(env);
  const base = resolveGitHubApiBase(env);
  const alerts: WatchAlert[] = [];
  const errors: string[] = [];
  let checked = 0;
  let rateLimitedFlag = false;
  let changed = false;

  const lock = await acquireFileLock(join(dataDir, LOCK_FILE), { timeoutMs: 10_000 });
  // Fail closed like add/remove: without the lock the store is never read or written.
  if (lock === null) throw new Error("watchlist: store lock is busy");
  try {
    const store = readStore(dataDir);
    if (base === null) {
      if (store.items.length > 0)
        errors.push("watchlist: GITHUB_API_BASE_URL is not an allowlisted endpoint");
      return { changed: false, alerts, checked, errors, rateLimited: false };
    }

    let radarText = options.radarText;
    if (radarText === undefined && (env.ENABLE_SECOND_BRAIN ?? "").trim() === "1") {
      const brainDir = (env.SECOND_BRAIN_DIR ?? "").trim();
      if (brainDir !== "")
        try {
          radarText = readFileSync(
            join(brainDir, "radars", "top-repos-and-tools.md"),
            "utf8",
          );
        } catch {
          radarText = undefined;
        }
    }

    if (typeof store.rateLimitedUntil === "number" && store.rateLimitedUntil > now)
      return { changed: false, alerts, checked, errors, rateLimited: true };

    let dirty = false;
    for (const item of store.items) {
      if (typeof item.rateLimitedUntil === "number" && item.rateLimitedUntil > now) {
        rateLimitedFlag = true;
        continue;
      }
      let result: ItemPoll;
      if (item.kind === "github_issue") {
        result = await pollIssueItem(item, base, token, fetchImpl, now);
      } else {
        const pair =
          item.kind === "github_repo"
            ? splitPair(`${item.owner ?? ""}/${item.repo ?? ""}`)
            : typeof item.repo === "string"
              ? splitPair(item.repo)
              : null;
        const slug = item.slug ?? item.key;
        const needle =
          typeof item.keyword === "string" && item.keyword !== "" ? item.keyword : slug;
        const mentioned = radarText !== undefined && mentionsTool(radarText, needle);
        if (pair !== null) {
          result = await pollReleaseItem(
            item,
            base,
            token,
            fetchImpl,
            now,
            pair,
            mentioned,
            item.kind === "github_repo" ? `${pair.owner}/${pair.repo}` : slug,
          );
        } else {
          // A tool watch without an attached repository never guesses one from
          // radar text: only the mention edge is tracked, with zero fetches.
          const previous = item.snapshot;
          if (previous === null) {
            item.snapshot = { release: null, url: "", mentioned };
            result = { alerts: [], checked: 0, errors: [], rateLimited: false, changed: false };
          } else if (previous.mentioned === false && mentioned) {
            const alert = radarAlert(slug);
            rememberDelta(item, alert, now);
            item.snapshot = { ...previous, mentioned: true };
            result = { alerts: [alert], checked: 0, errors: [], rateLimited: false, changed: true };
          } else {
            if (previous.mentioned !== mentioned) item.snapshot = { ...previous, mentioned };
            result = { alerts: [], checked: 0, errors: [], rateLimited: false, changed: false };
          }
        }
      }
      alerts.push(...result.alerts);
      errors.push(...result.errors);
      checked += result.checked;
      rateLimitedFlag ||= result.rateLimited;
      changed ||= result.changed;
      dirty = true;
      if (result.rateLimited) {
        // GitHub rate limits are account-wide, not endpoint-local: one observed
        // 403/429 closes the whole poller until the persisted backoff expires.
        const until = item.rateLimitedUntil ?? now + DEFAULT_RATE_LIMIT_BACKOFF_MS;
        store.rateLimitedUntil = Math.max(store.rateLimitedUntil ?? 0, until);
        break;
      }
    }
    if (dirty || existsSync(storePath(dataDir))) writeStore(dataDir, store);
    return { changed, alerts, checked, errors, rateLimited: rateLimitedFlag };
  } finally {
    if (lock !== null) releaseFileLock(lock);
  }
}
