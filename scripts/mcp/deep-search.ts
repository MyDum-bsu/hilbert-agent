// Deep multi-source scientific search for the Hilbert scholar persona (HILBERT-07).
//
// Parallel primary-source adapters (arXiv Atom API, OpenAlex, Crossref, Wikipedia REST,
// optional zero-key web search) behind dependency-injected fetchers: every adapter takes
// `fetchImpl` explicitly, so the whole module is offline-testable with mocked responses.
// Sources run concurrently with per-source timeouts and degrade gracefully — one dead
// source never voids the rest.
//
// Security contract:
//   - Every URL passes assertPublicHttpUrl before any fetch: http/https only, no loopback,
//     no RFC1918, no link-local, no cloud metadata (169.254.169.254), no IPv6 local/ULA.
//     Redirects are refused (redirect: "error") so a pinned public host cannot bounce the
//     request onto an internal address. User input is only ever a query parameter, never
//     a URL component.
//   - Zero shell execution anywhere in this module.
//   - Returned citations are verbatim source metadata; nothing is synthesized.

export type DeepSearchSource = "arxiv" | "openalex" | "crossref" | "wikipedia" | "web";

export interface ScientificCitation {
  readonly title: string;
  readonly authors: readonly string[];
  readonly year: number | null;
  readonly venue: string;
  readonly url: string;
  readonly abstract: string;
  readonly source: DeepSearchSource;
  readonly doi?: string;
  readonly arxivId?: string;
  readonly citationCount?: number;
}

export interface DeepSearchArgs {
  readonly query: string;
  readonly domains?: readonly string[];
  readonly max_results?: number;
  readonly year_from?: number;
  readonly include_web?: boolean;
}

export interface DeepSearchResult {
  readonly query: string;
  readonly citations: ScientificCitation[];
  readonly sources_queried: string[];
  readonly sources_failed: string[];
}

export interface DeepSearchDeps {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly now?: Date;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESULTS = 8;
const MAX_RESULTS_CAP = 20;
const MAX_ABSTRACT_CHARS = 600;

// ── SSRF guard ──

export class SsrfBlockedError extends Error {
  readonly code = "ssrf_blocked" as const;
  constructor(url: string, reason: string) {
    super(`ssrf_blocked: ${reason} (${url.slice(0, 80)})`);
    this.name = "SsrfBlockedError";
  }
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((p) => {
    if (!/^\d{1,3}$/u.test(p)) return -1;
    return Number(p);
  });
  if (octets.some((o) => o < 0 || o > 255)) return null;
  return octets as [number, number, number, number];
}

function isPrivateIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // RFC1918
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local incl. 169.254.169.254 metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT RFC6598
  return false;
}

function normalizeIpv6(host: string): string {
  return host.replace(/^\[/u, "").replace(/\]$/u, "").toLowerCase();
}

function isBlockedIpv6(host: string): boolean {
  const h = normalizeIpv6(host);
  if (h === "::1" || h === "::" || h === "0:0:0:0:0:0:0:1") return true;
  if (h.startsWith("fe80:") || h.startsWith("fe90:") || h.startsWith("fea0:") || h.startsWith("feb0:")) return true;
  if (/^f[cd]/u.test(h)) return true; // fc00::/7 unique-local
  // IPv4-mapped IPv6 (::ffff:127.0.0.1 or ::ffff:7f00:1 forms).
  const mapped = /::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(h);
  if (mapped) {
    const octets = parseIpv4(mapped[1]);
    if (octets && isPrivateIpv4(octets)) return true;
  }
  const mappedHex = /::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(h);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    const octets: [number, number, number, number] = [
      (hi >> 8) & 0xff,
      hi & 0xff,
      (lo >> 8) & 0xff,
      lo & 0xff,
    ];
    if (isPrivateIpv4(octets)) return true;
  }
  return false;
}

export function isPrivateOrLocalHost(hostname: string): boolean {
  if (!hostname) return true;
  const host = hostname.toLowerCase().replace(/\.$/u, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "ip6-localhost" || host === "ip6-loopback") return true;
  if (host.includes(":") || host.startsWith("[")) return isBlockedIpv6(host);
  const octets = parseIpv4(host);
  if (octets) return isPrivateIpv4(octets);
  return false;
}

/**
 * Fail-closed URL admission for every outbound fetch in this module. Throws
 * SsrfBlockedError for non-http(s) schemes and for hosts inside loopback,
 * RFC1918, link-local, CGNAT or cloud-metadata ranges. The WHATWG parser
 * normalizes decimal/hex/octal IPv4 spellings before we inspect the hostname.
 */
export function assertPublicHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError(rawUrl, "unparseable URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfBlockedError(rawUrl, `scheme ${parsed.protocol} is not http/https`);
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError(rawUrl, "embedded credentials");
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new SsrfBlockedError(rawUrl, `private or local host ${parsed.hostname}`);
  }
  return parsed;
}

type FetchResult = {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
};

async function guardedFetch(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<FetchResult> {
  assertPublicHttpUrl(url);
  const response = (await fetchImpl(url, {
    headers: { "User-Agent": "hilbert-deep-search/1.0 (scientific citations)" },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  })) as unknown as FetchResult;
  if (!response.ok) throw new Error(`source returned HTTP ${response.status}`);
  return response;
}

// ── small XML helpers for the arXiv Atom feed (zero external deps) ──

function xmlUnescape(text: string): string {
  return text
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&amp;/gu, "&");
}

function stripTags(text: string): string {
  return xmlUnescape(text.replace(/<[^>]+>/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
}

function xmlTag(block: string, tag: string): string | null {
  // Matches both plain and namespaced tags (<title> / <arxiv:doi>); the first occurrence wins.
  const re = new RegExp(`<(?:[a-z]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-z]+:)?${tag}>`, "u");
  const match = re.exec(block);
  return match ? match[1] : null;
}

function xmlTagAll(block: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "gu");
  return [...block.matchAll(re)].map((m) => m[1]);
}

// ── adapters ──

function clip(text: string): string {
  return text.length > MAX_ABSTRACT_CHARS ? `${text.slice(0, MAX_ABSTRACT_CHARS)}…` : text;
}

export async function searchArxiv(
  query: string,
  limit: number,
  yearFrom: number | null,
  fetchImpl: typeof fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ScientificCitation[]> {
  // arXiv query syntax: all:"terms" sorted by relevance; the date filter uses submittedDate.
  const dateClause = yearFrom ? `+AND+submittedDate:[${yearFrom}01010000+TO+999912312359]` : "";
  const url =
    `https://export.arxiv.org/api/query?search_query=all:%22${encodeURIComponent(query)}%22${dateClause}` +
    `&start=0&max_results=${Math.max(1, Math.min(limit, 50))}&sortBy=relevance&sortOrder=descending`;
  const response = await guardedFetch(fetchImpl, url, timeoutMs);
  const xml = await response.text();
  const citations: ScientificCitation[] = [];
  for (const entryMatch of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gu)) {
    const entry = entryMatch[1];
    const rawId = xmlTag(entry, "id") ?? "";
    const arxivMatch = /arxiv\.org\/abs\/([^\s<]+)/u.exec(rawId);
    const titleRaw = xmlTag(entry, "title") ?? "";
    const published = xmlTag(entry, "published") ?? "";
    const authors = xmlTagAll(entry, "author")
      .map((a) => stripTags(xmlTag(a, "name") ?? ""))
      .filter(Boolean);
    const doiRaw = xmlTag(entry, "doi");
    citations.push({
      title: stripTags(titleRaw),
      authors,
      year: /^\d{4}/u.test(published) ? Number(published.slice(0, 4)) : null,
      venue: "arXiv",
      url: arxivMatch ? `https://arxiv.org/abs/${arxivMatch[1]}` : rawId.trim(),
      abstract: clip(stripTags(xmlTag(entry, "summary") ?? "")),
      source: "arxiv",
      ...(arxivMatch ? { arxivId: arxivMatch[1] } : {}),
      ...(normalizeDoi(stripTags(doiRaw ?? "")) ? { doi: normalizeDoi(stripTags(doiRaw ?? "")) } : {}),
    });
  }
  return citations;
}

function abstractFromInvertedIndex(
  index: Record<string, number[]> | null | undefined,
): string {
  if (!index) return "";
  const positions: Array<[number, string]> = [];
  for (const [word, places] of Object.entries(index)) {
    for (const place of places) positions.push([place, word]);
  }
  positions.sort((a, b) => a[0] - b[0]);
  return positions.map(([, word]) => word).join(" ");
}

function normalizeDoi(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "");
  return trimmed ? trimmed.toLowerCase() : undefined;
}

export async function searchOpenAlex(
  query: string,
  limit: number,
  yearFrom: number | null,
  fetchImpl: typeof fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ScientificCitation[]> {
  const filter = yearFrom ? `&filter=from_publication_date:${yearFrom}-01-01` : "";
  const url =
    `https://api.openalex.org/works?search=${encodeURIComponent(query)}` +
    `&per-page=${Math.max(1, Math.min(limit, 50))}${filter}&sort=relevance_score:desc`;
  const response = await guardedFetch(fetchImpl, url, timeoutMs);
  const payload = (await response.json()) as {
    results?: Array<Record<string, unknown>>;
  };
  const rows = Array.isArray(payload.results) ? payload.results : [];
  const citations: ScientificCitation[] = [];
  for (const row of rows) {
    if (typeof row.display_name !== "string" || !row.display_name) continue;
    const authorships = Array.isArray(row.authorships) ? row.authorships : [];
    const authors = authorships
      .map((a) => {
        const author = (a as { author?: { display_name?: unknown } }).author;
        return typeof author?.display_name === "string" ? author.display_name : "";
      })
      .filter(Boolean);
    const primary = row.primary_location as
      | { source?: { display_name?: unknown } | null }
      | null
      | undefined;
    const landing = (primary as { landing_page_url?: unknown } | null | undefined)
      ?.landing_page_url;
    citations.push({
      title: row.display_name,
      authors,
      year: typeof row.publication_year === "number" ? row.publication_year : null,
      venue:
        typeof primary?.source?.display_name === "string"
          ? primary.source.display_name
          : "",
      url:
        typeof row.id === "string"
          ? row.id
          : typeof landing === "string"
            ? landing
            : "",
      abstract: clip(
        abstractFromInvertedIndex(
          row.abstract_inverted_index as Record<string, number[]> | null,
        ),
      ),
      source: "openalex",
      ...(normalizeDoi(row.doi as string | null) ? { doi: normalizeDoi(row.doi as string | null) } : {}),
      ...(typeof row.cited_by_count === "number" ? { citationCount: row.cited_by_count } : {}),
    });
  }
  return citations.filter((c) => c.url.length > 0);
}

export async function searchCrossref(
  query: string,
  limit: number,
  yearFrom: number | null,
  fetchImpl: typeof fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ScientificCitation[]> {
  const filter = yearFrom ? `&filter=from-pub-date:${yearFrom}-01-01` : "";
  const url =
    `https://api.crossref.org/works?query=${encodeURIComponent(query)}` +
    `&rows=${Math.max(1, Math.min(limit, 50))}${filter}&select=DOI,title,author,issued,container-title,URL,abstract,is-referenced-by-count`;
  const response = await guardedFetch(fetchImpl, url, timeoutMs);
  const payload = (await response.json()) as {
    message?: { items?: Array<Record<string, unknown>> };
  };
  const rows = Array.isArray(payload.message?.items) ? payload.message.items : [];
  const citations: ScientificCitation[] = [];
  for (const row of rows) {
    const titles = Array.isArray(row.title) ? row.title : [];
    const title = typeof titles[0] === "string" ? titles[0] : "";
    if (!title) continue;
    const authors = (Array.isArray(row.author) ? row.author : [])
      .map((a) => {
        const rec = a as { given?: unknown; family?: unknown };
        return [rec.given, rec.family]
          .filter((part): part is string => typeof part === "string")
          .join(" ");
      })
      .filter(Boolean);
    const dateParts = (row.issued as { "date-parts"?: unknown } | undefined)?.[
      "date-parts"
    ];
    const year =
      Array.isArray(dateParts) && Array.isArray(dateParts[0]) && typeof dateParts[0][0] === "number"
        ? (dateParts[0][0])
        : null;
    const container = Array.isArray(row["container-title"]) ? row["container-title"] : [];
    citations.push({
      title,
      authors,
      year,
      venue: typeof container[0] === "string" ? container[0] : "",
      url:
        typeof row.URL === "string"
          ? row.URL
          : typeof row.DOI === "string" && row.DOI
            ? `https://doi.org/${row.DOI}`
            : "",
      abstract: clip(stripTags(typeof row.abstract === "string" ? row.abstract : "")),
      source: "crossref",
      ...(normalizeDoi(row.DOI as string | undefined)
        ? { doi: normalizeDoi(row.DOI as string | undefined) }
        : {}),
      ...(typeof row["is-referenced-by-count"] === "number"
        ? { citationCount: row["is-referenced-by-count"] }
        : {}),
    });
  }
  return citations.filter((c) => c.url.length > 0);
}

export async function searchWikipedia(
  query: string,
  limit: number,
  fetchImpl: typeof fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ScientificCitation[]> {
  const lang = /[Ѐ-ӿ]/u.test(query) ? "ru" : "en";
  const searchUrl =
    `https://${lang}.wikipedia.org/w/rest.php/v1/search/page` +
    `?q=${encodeURIComponent(query)}&limit=${Math.max(1, Math.min(limit, 10))}`;
  const searchResponse = await guardedFetch(fetchImpl, searchUrl, timeoutMs);
  const payload = (await searchResponse.json()) as {
    pages?: Array<{ key?: unknown; title?: unknown; excerpt?: unknown }>;
  };
  const pages = Array.isArray(payload.pages) ? payload.pages : [];
  const citations: ScientificCitation[] = [];
  const summaries = await Promise.allSettled(
    pages.slice(0, limit).map(async (page) => {
      const key = typeof page.key === "string" ? page.key : "";
      if (!key) return null;
      const summaryUrl = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(key)}`;
      const summaryResponse = await guardedFetch(fetchImpl, summaryUrl, timeoutMs);
      const summary = (await summaryResponse.json()) as {
        title?: unknown;
        extract?: unknown;
        timestamp?: unknown;
        content_urls?: { desktop?: { page?: unknown } };
      };
      const pageUrl = summary.content_urls?.desktop?.page;
      return {
        title:
          typeof summary.title === "string"
            ? summary.title
            : typeof page.title === "string"
              ? page.title
              : key.replace(/_/gu, " "),
        authors: [] as string[],
        year:
          typeof summary.timestamp === "string" && /^\d{4}/u.test(summary.timestamp)
            ? Number(summary.timestamp.slice(0, 4))
            : null,
        venue: "Wikipedia",
        url:
          typeof pageUrl === "string" && pageUrl
            ? pageUrl
            : `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(key)}`,
        abstract: clip(
          stripTags(
            typeof summary.extract === "string"
              ? summary.extract
              : typeof page.excerpt === "string"
                ? page.excerpt
                : "",
          ),
        ),
        source: "wikipedia" as const,
      };
    }),
  );
  for (const result of summaries) {
    if (result.status === "fulfilled" && result.value) citations.push(result.value);
  }
  return citations;
}

async function searchWeb(
  query: string,
  limit: number,
  fetchImpl: typeof fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ScientificCitation[]> {
  const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
  const response = await guardedFetch(fetchImpl, url, timeoutMs);
  const payload = (await response.json()) as {
    AbstractText?: unknown;
    AbstractURL?: unknown;
    Heading?: unknown;
    RelatedTopics?: Array<{
      Text?: unknown;
      FirstURL?: unknown;
      Topics?: Array<{ Text?: unknown; FirstURL?: unknown }>;
    }>;
  };
  const citations: ScientificCitation[] = [];
  const push = (title: string, link: string, excerpt: string) => {
    if (!link || citations.length >= limit || citations.some((c) => c.url === link)) return;
    citations.push({
      title: title.slice(0, 200),
      authors: [],
      year: null,
      venue: "web",
      url: link,
      abstract: clip(stripTags(excerpt)),
      source: "web",
    });
  };
  if (typeof payload.AbstractURL === "string" && payload.AbstractURL) {
    push(
      typeof payload.Heading === "string" ? payload.Heading : query,
      payload.AbstractURL,
      typeof payload.AbstractText === "string" ? payload.AbstractText : "",
    );
  }
  for (const topic of payload.RelatedTopics ?? []) {
    const flat = topic.Topics ?? [topic];
    for (const item of flat) {
      if (typeof item.FirstURL === "string" && typeof item.Text === "string") {
        push(item.Text.slice(0, 120), item.FirstURL, item.Text);
      }
    }
  }
  return citations;
}

// ── dedup + ranking ──

export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9а-яё ]+/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function dedupeKey(
  citation: Pick<ScientificCitation, "title"> & Partial<ScientificCitation>,
): string {
  if (citation.doi) return `doi:${citation.doi.toLowerCase()}`;
  if (citation.arxivId) return `arxiv:${citation.arxivId.replace(/v\d+$/u, "")}`;
  return `title:${normalizeTitle(citation.title)}`;
}

const SOURCE_PRIORITY: Record<DeepSearchSource, number> = {
  arxiv: 0,
  openalex: 1,
  crossref: 2,
  wikipedia: 3,
  web: 4,
};

export function dedupeCitations(
  citations: readonly ScientificCitation[],
): ScientificCitation[] {
  const byKey = new Map<string, ScientificCitation>();
  for (const citation of citations) {
    const key = dedupeKey(citation);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, citation);
      continue;
    }
    // Merge: the earlier (higher-priority source) copy wins the slot; missing
    // fields are filled from the duplicate, citation counts take the max.
    byKey.set(key, {
      ...existing,
      authors: existing.authors.length > 0 ? existing.authors : citation.authors,
      year: existing.year ?? citation.year,
      venue: existing.venue || citation.venue,
      abstract: existing.abstract || citation.abstract,
      doi: existing.doi ?? citation.doi,
      arxivId: existing.arxivId ?? citation.arxivId,
      citationCount:
        existing.citationCount !== undefined || citation.citationCount !== undefined
          ? Math.max(existing.citationCount ?? 0, citation.citationCount ?? 0)
          : undefined,
    });
  }
  // Also collapse cross-source key mismatches: the same paper can arrive once with a
  // DOI and once without (e.g. arXiv preprint vs. Crossref record). Normalized-title
  // equality merges them into the first surviving slot instead of listing it twice.
  const mergeInto = (base: ScientificCitation, extra: ScientificCitation): ScientificCitation => ({
    ...base,
    authors: base.authors.length > 0 ? base.authors : extra.authors,
    year: base.year ?? extra.year,
    venue: base.venue || extra.venue,
    abstract: base.abstract || extra.abstract,
    doi: base.doi ?? extra.doi,
    arxivId: base.arxivId ?? extra.arxivId,
    citationCount:
      base.citationCount !== undefined || extra.citationCount !== undefined
        ? Math.max(base.citationCount ?? 0, extra.citationCount ?? 0)
        : undefined,
  });
  const titleIndex = new Map<string, number>();
  const result: ScientificCitation[] = [];
  for (const citation of byKey.values()) {
    const titleKey = normalizeTitle(citation.title);
    const at = titleKey ? titleIndex.get(titleKey) : undefined;
    if (at === undefined) {
      if (titleKey) titleIndex.set(titleKey, result.length);
      result.push(citation);
      continue;
    }
    result[at] = mergeInto(result[at], citation);
  }
  return result;
}

export function rankCitations(
  citations: readonly ScientificCitation[],
  now = new Date(),
): ScientificCitation[] {
  const currentYear = now.getUTCFullYear();
  const scored = citations.map((citation, index) => {
    const relevance = 1 / (1 + Math.floor(index / 5)); // soft position prior within the merged list
    const impact = Math.min(1, Math.log10((citation.citationCount ?? 0) + 1) / 5);
    const age = citation.year === null ? 10 : Math.max(0, currentYear - citation.year);
    const recency = Math.max(0, 1 - age / 20);
    const sourceWeight = [1, 1, 0.95, 0.8, 0.55][SOURCE_PRIORITY[citation.source]];
    const score = (0.5 * relevance + 0.3 * impact + 0.2 * recency) * sourceWeight;
    return { citation, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.citation);
}

// ── orchestrator ──

export async function deepScientificSearch(
  args: DeepSearchArgs,
  deps: DeepSearchDeps = {},
): Promise<DeepSearchResult> {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) throw new TypeError("query is required");
  if (query.length > 300) throw new TypeError("query exceeds 300 characters");
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRaw = typeof args.max_results === "number" ? Math.trunc(args.max_results) : DEFAULT_MAX_RESULTS;
  const max = Math.max(1, Math.min(MAX_RESULTS_CAP, maxRaw));
  const yearFrom =
    typeof args.year_from === "number" && Number.isInteger(args.year_from) && args.year_from >= 1900 && args.year_from <= 2100
      ? args.year_from
      : null;
  const includeWeb = args.include_web !== false;

  const jobs: Array<readonly [DeepSearchSource, () => Promise<ScientificCitation[]>]> = [
    ["arxiv", () => searchArxiv(query, max, yearFrom, fetchImpl, timeoutMs)],
    ["openalex", () => searchOpenAlex(query, max, yearFrom, fetchImpl, timeoutMs)],
    ["crossref", () => searchCrossref(query, max, yearFrom, fetchImpl, timeoutMs)],
    ["wikipedia", () => searchWikipedia(query, Math.min(max, 5), fetchImpl, timeoutMs)],
    ...(includeWeb
      ? [["web", () => searchWeb(query, max, fetchImpl, timeoutMs)] as const]
      : []),
  ];
  const settled = await Promise.allSettled(jobs.map(([, run]) => run()));
  const collected: ScientificCitation[] = [];
  const sourcesQueried: string[] = [];
  const sourcesFailed: string[] = [];
  settled.forEach((result, index) => {
    const source = jobs[index][0];
    if (result.status === "fulfilled") {
      sourcesQueried.push(source);
      collected.push(...result.value);
    } else {
      sourcesFailed.push(source);
    }
  });
  const deduped = dedupeCitations(collected);
  const ranked = rankCitations(deduped, deps.now ?? new Date());
  return {
    query,
    citations: ranked.slice(0, max),
    sources_queried: sourcesQueried,
    sources_failed: sourcesFailed,
  };
}
