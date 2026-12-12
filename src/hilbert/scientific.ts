// Deep multi-source scientific search for the Hilbert scholar persona (HILBERT-07).
//
// Parallel primary-source adapters (arXiv Atom API, OpenAlex, Semantic Scholar,
// Crossref, Wikipedia REST, optional zero-key web search) behind dependency-injected fetchers: every adapter takes
// `fetchImpl` explicitly, so the whole module is offline-testable with mocked responses.
// Sources run concurrently with per-source timeouts and degrade gracefully — one dead
// source never voids the rest.
//
// Security contract:
//   - Every URL passes assertPublicHttpUrl before any fetch: http/https only, no loopback,
//     no RFC1918, no link-local, no cloud metadata, no IPv6 local/ULA.
//     Redirects are refused (redirect: "error") so a pinned public host cannot bounce the
//     request onto an internal address. User input is only ever a query parameter, never
//     a URL component.
//   - Zero shell execution anywhere in this module.
//   - Returned citations are verbatim source metadata; nothing is synthesized.

import { utf16Prefix } from "../../packages/secret-redaction/source-text.ts";

export type DeepSearchSource =
  "arxiv" | "openalex" | "semantic_scholar" | "crossref" | "wikipedia" | "web";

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
const MAX_RESPONSE_BYTES = 1024 * 1024;

// ── SSRF guard ──

export class SsrfBlockedError extends Error {
  readonly code = "ssrf_blocked" as const;
  constructor(url: string, reason: string) {
    super(`ssrf_blocked: ${reason} (${utf16Prefix(url, 80)})`);
    this.name = "SsrfBlockedError";
  }
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => {
    if (!/^\d{1,3}$/u.test(part)) return -1;
    return Number(part);
  });
  if (octets.some((octet) => octet < 0 || octet > 255)) return null;
  return octets as [number, number, number, number];
}

function isPrivateIpv4(
  octets: readonly [number, number, number, number] | readonly number[],
): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // RFC1918
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local including cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT RFC6598
  if (a === 192 && b === 0 && octets[2] === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && octets[2] === 2) return true; // documentation prefix
  if (a === 192 && b === 88 && octets[2] === 99) return true; // deprecated 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark networks
  if (a === 198 && b === 51 && octets[2] === 100) return true; // documentation prefix
  if (a === 203 && b === 0 && octets[2] === 113) return true; // documentation prefix
  if (a >= 224) return true; // multicast, reserved and broadcast space
  return false;
}

/** Parses a canonical or expanded IPv6 literal into its eight 16-bit words. */
function parseIpv6(host: string): number[] | null {
  let value = host.toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (!value.includes(":")) return null;
  let tail: number[] = [];
  const lastColon = value.lastIndexOf(":");
  const maybeIpv4 = lastColon === -1 ? "" : value.slice(lastColon + 1);
  if (maybeIpv4.includes(".")) {
    const bytes = parseIpv4(maybeIpv4);
    if (!bytes) return null;
    tail = [
      ((bytes[0] << 8) | bytes[1]) & 0xffff,
      ((bytes[2] << 8) | bytes[3]) & 0xffff,
    ];
    value = value.slice(0, lastColon);
  }
  const sides = value.split("::");
  if (sides.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const fields = side.split(":").map((field) => {
      if (!/^[0-9a-f]{1,4}$/u.test(field)) return Number.NaN;
      return Number.parseInt(field, 16);
    });
    return fields.some((field) => Number.isNaN(field)) ? null : fields;
  };
  const left = parseSide(sides[0] ?? "");
  const right = parseSide(sides[1] ?? "");
  if (left === null || right === null) return null;
  const missing = 8 - left.length - right.length - tail.length;
  if (sides.length === 1 && missing !== 0) return null;
  if (sides.length === 2 && missing < 0) return null;
  const zeros = Array.from({ length: Math.max(0, missing) }, () => 0);
  const words = [...left, ...zeros, ...right, ...tail];
  return words.length === 8 ? words : null;
}

function ipv4FromWords(high: number, low: number): number[] {
  return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff];
}

function isBlockedIpv6Words(words: readonly number[]): boolean {
  if (words.every((word) => word === 0)) return true; // unspecified ::
  if (words.slice(0, 7).every((word) => word === 0) && words[7] === 1)
    return true; // ::1
  if ((words[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((words[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((words[0] & 0xff00) === 0xff00) return true; // multicast
  if (words[0] === 0x2001 && words[1] === 0x0db8) return true; // documentation prefix
  if (words[0] === 0x2002) return true; // 6to4 transition embedding can obscure IPv4 space
  if (words[0] === 0x2001 && words[1] === 0x0000) return true; // Teredo transition embedding
  const firstFiveZero = words.slice(0, 5).every((word) => word === 0);
  if (firstFiveZero && words[5] === 0) {
    // Deprecated IPv4-compatible form ::a.b.c.d. Block the whole embedding family:
    // even a public spelling is unnecessary here and only expands parser ambiguity.
    return true;
  }
  if (firstFiveZero && words[5] === 0xffff) {
    return isPrivateIpv4(ipv4FromWords(words[6], words[7]));
  }
  if (
    words[0] === 0x0064 &&
    words[1] === 0xff9b &&
    words.slice(2, 6).every((word) => word === 0)
  ) {
    return isPrivateIpv4(ipv4FromWords(words[6], words[7])); // NAT64 embedded IPv4
  }
  return false;
}

function isBlockedIpv6(host: string): boolean {
  const words = parseIpv6(host);
  // An unparseable colon-host is not a public literal we can reason about: fail closed.
  if (!words) return true;
  return isBlockedIpv6Words(words);
}

export function isPrivateOrLocalHost(hostname: string): boolean {
  if (!hostname) return true;
  const host = hostname.toLowerCase().replace(/\.$/u, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "ip6-localhost" || host === "ip6-loopback") return true;
  if (host === "metadata.google.internal" || host.endsWith(".internal"))
    return true;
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
    throw new SsrfBlockedError(
      rawUrl,
      `scheme ${parsed.protocol} is not http/https`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError(rawUrl, "embedded credentials");
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new SsrfBlockedError(
      rawUrl,
      `private or local host ${parsed.hostname}`,
    );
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

function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array> {
  return (
    value !== null &&
    typeof value === "object" &&
    Symbol.asyncIterator in value &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[
      Symbol.asyncIterator
    ] === "function"
  );
}

/** Reads a bounded response body; oversized source payloads fail only their source. */
async function boundedResponseText(
  response: FetchResult,
  maxBytes = MAX_RESPONSE_BYTES,
): Promise<string> {
  const body = (response as unknown as { body?: unknown }).body;
  if (isAsyncIterable(body)) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new Error("source response too large");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes)
    throw new Error("source response too large");
  return text;
}

async function boundedResponseJson(response: FetchResult): Promise<unknown> {
  return JSON.parse(await boundedResponseText(response)) as unknown;
}

function citationHttpUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  try {
    return assertPublicHttpUrl(raw.trim()).href;
  } catch {
    return "";
  }
}

async function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  source: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${source} timed out`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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
  const re = new RegExp(
    `<(?:[a-z]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-z]+:)?${tag}>`,
    "u",
  );
  const match = re.exec(block);
  return match ? match[1] : null;
}

function xmlTagAll(block: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "gu");
  return [...block.matchAll(re)].map((m) => m[1]);
}

// ── adapters ──

function clip(text: string): string {
  return text.length > MAX_ABSTRACT_CHARS
    ? `${utf16Prefix(text, MAX_ABSTRACT_CHARS)}…`
    : text;
}

export async function searchArxiv(
  query: string,
  limit: number,
  yearFrom: number | null,
  fetchImpl: typeof fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ScientificCitation[]> {
  // arXiv query syntax: all:"terms" sorted by relevance; the date filter uses submittedDate.
  const dateClause = yearFrom
    ? `+AND+submittedDate:[${yearFrom}01010000+TO+999912312359]`
    : "";
  const article =
    /^(?:(?:https?:\/\/)?arxiv\.org\/(?:abs|pdf)\/|arxiv:\s*)?(\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?$/iu.exec(
      query,
    );
  const url = article
    ? "https://export.arxiv.org/api/query?id_list=" + article[1]
    : `https://export.arxiv.org/api/query?search_query=all:%22${encodeURIComponent(query)}%22${dateClause}` +
      `&start=0&max_results=${Math.max(1, Math.min(limit, 50))}&sortBy=relevance&sortOrder=descending`;
  const response = await guardedFetch(fetchImpl, url, timeoutMs);
  const xml = await boundedResponseText(response);
  const citations: ScientificCitation[] = [];
  for (const entryMatch of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gu)) {
    const entry = entryMatch[1];
    const rawId = xmlTag(entry, "id") ?? "";
    const arxivMatch = /^https?:\/\/arxiv\.org\/abs\/([^\s<]+)$/u.exec(rawId);
    if (
      article &&
      arxivMatch?.[1] !== article[1] &&
      arxivMatch?.[1].replace(/v\d+$/u, "") !== article[1]
    )
      continue;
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
      url: arxivMatch
        ? `https://arxiv.org/abs/${arxivMatch[1]}`
        : citationHttpUrl(rawId),
      abstract: clip(stripTags(xmlTag(entry, "summary") ?? "")),
      source: "arxiv",
      ...(arxivMatch ? { arxivId: arxivMatch[1] } : {}),
      ...(normalizeDoi(stripTags(doiRaw ?? ""))
        ? { doi: normalizeDoi(stripTags(doiRaw ?? "")) }
        : {}),
    });
  }
  return citations.filter(
    (citation) => citation.title.length > 0 && citation.url.length > 0,
  );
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
  const trimmed = raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "")
    .replace(/^doi:\s*/iu, "")
    .toLowerCase();
  return /^10\.\d{4,9}\/\S+$/u.test(trimmed) ? trimmed : undefined;
}

export async function searchOpenAlex(
  query: string,
  limit: number,
  yearFrom: number | null,
  fetchImpl: typeof fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ScientificCitation[]> {
  const filter = yearFrom
    ? `&filter=from_publication_date:${yearFrom}-01-01`
    : "";
  const url =
    `https://api.openalex.org/works?search=${encodeURIComponent(query)}` +
    `&per-page=${Math.max(1, Math.min(limit, 50))}${filter}&sort=relevance_score:desc`;
  const response = await guardedFetch(fetchImpl, url, timeoutMs);
  const payload = (await boundedResponseJson(response)) as {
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
        return typeof author?.display_name === "string"
          ? author.display_name
          : "";
      })
      .filter(Boolean);
    const primary = row.primary_location as
      { source?: { display_name?: unknown } | null } | null | undefined;
    const landing = (
      primary as { landing_page_url?: unknown } | null | undefined
    )?.landing_page_url;
    citations.push({
      title: row.display_name,
      authors,
      year:
        typeof row.publication_year === "number" ? row.publication_year : null,
      venue:
        typeof primary?.source?.display_name === "string"
          ? primary.source.display_name
          : "",
      url:
        typeof row.id === "string"
          ? citationHttpUrl(row.id)
          : typeof landing === "string"
            ? citationHttpUrl(landing)
            : "",
      abstract: clip(
        abstractFromInvertedIndex(
          row.abstract_inverted_index as Record<string, number[]> | null,
        ),
      ),
      source: "openalex",
      ...(normalizeDoi(row.doi as string | null)
        ? { doi: normalizeDoi(row.doi as string | null) }
        : {}),
      ...(typeof row.cited_by_count === "number"
        ? { citationCount: row.cited_by_count }
        : {}),
    });
  }
  return citations.filter((c) => c.url.length > 0);
}

function normalizeExternalArxivId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim().toLowerCase();
  const match =
    /(?:arxiv\.org\/(?:abs|pdf)\/|arxiv:)?(\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?/u.exec(
      value,
    );
  return match?.[1];
}

export async function searchSemanticScholar(
  query: string,
  limit: number,
  yearFrom: number | null,
  fetchImpl: typeof fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ScientificCitation[]> {
  const fields =
    "title,authors,year,venue,url,abstract,externalIds,citationCount,publicationDate";
  const yearClause = yearFrom ? `&year=${yearFrom}-` : "";
  const url =
    `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(query)}` +
    `&limit=${Math.max(1, Math.min(limit, 50))}&fields=${encodeURIComponent(fields)}${yearClause}`;
  const response = await guardedFetch(fetchImpl, url, timeoutMs);
  const payload = (await boundedResponseJson(response)) as {
    data?: Array<Record<string, unknown>>;
  };
  const rows = Array.isArray(payload.data) ? payload.data : [];
  const citations: ScientificCitation[] = [];
  for (const row of rows) {
    if (typeof row.title !== "string" || !row.title.trim()) continue;
    const external = (row.externalIds ?? {}) as Record<string, unknown>;
    const doi = normalizeDoi(
      typeof external.DOI === "string" ? external.DOI : undefined,
    );
    const arxivId = normalizeExternalArxivId(external.ArXiv);
    const urlValue =
      citationHttpUrl(row.url) ||
      (doi
        ? `https://doi.org/${doi}`
        : arxivId
          ? `https://arxiv.org/abs/${arxivId}`
          : "");
    if (!urlValue) continue;
    const authors = (Array.isArray(row.authors) ? row.authors : [])
      .map((author) => {
        const record = author as { name?: unknown };
        return typeof record.name === "string" ? record.name.trim() : "";
      })
      .filter(Boolean)
      .slice(0, 30);
    citations.push({
      title: row.title.trim(),
      authors,
      year:
        typeof row.year === "number" && Number.isInteger(row.year)
          ? row.year
          : typeof row.publicationDate === "string" &&
              /^\d{4}/u.test(row.publicationDate)
            ? Number(row.publicationDate.slice(0, 4))
            : null,
      venue: typeof row.venue === "string" ? row.venue : "Semantic Scholar",
      url: urlValue,
      abstract: clip(
        typeof row.abstract === "string"
          ? row.abstract.replace(/\s+/gu, " ").trim()
          : "",
      ),
      source: "semantic_scholar",
      ...(doi ? { doi } : {}),
      ...(arxivId ? { arxivId } : {}),
      ...(typeof row.citationCount === "number" && row.citationCount >= 0
        ? { citationCount: Math.trunc(row.citationCount) }
        : {}),
    });
  }
  return citations;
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
  const payload = (await boundedResponseJson(response)) as {
    message?: { items?: Array<Record<string, unknown>> };
  };
  const rows = Array.isArray(payload.message?.items)
    ? payload.message.items
    : [];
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
      Array.isArray(dateParts) &&
      Array.isArray(dateParts[0]) &&
      typeof dateParts[0][0] === "number"
        ? dateParts[0][0]
        : null;
    const container = Array.isArray(row["container-title"])
      ? row["container-title"]
      : [];
    citations.push({
      title,
      authors,
      year,
      venue: typeof container[0] === "string" ? container[0] : "",
      url:
        typeof row.URL === "string"
          ? citationHttpUrl(row.URL)
          : typeof row.DOI === "string" && row.DOI
            ? `https://doi.org/${row.DOI}`
            : "",
      abstract: clip(
        stripTags(typeof row.abstract === "string" ? row.abstract : ""),
      ),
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
  const payload = (await boundedResponseJson(searchResponse)) as {
    pages?: Array<{ key?: unknown; title?: unknown; excerpt?: unknown }>;
  };
  const pages = Array.isArray(payload.pages) ? payload.pages : [];
  const citations: ScientificCitation[] = [];
  const summaries = await Promise.allSettled(
    pages.slice(0, limit).map(async (page) => {
      const key = typeof page.key === "string" ? page.key : "";
      if (!key) return null;
      const summaryUrl = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(key)}`;
      const summaryResponse = await guardedFetch(
        fetchImpl,
        summaryUrl,
        timeoutMs,
      );
      const summary = (await boundedResponseJson(summaryResponse)) as {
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
          typeof summary.timestamp === "string" &&
          /^\d{4}/u.test(summary.timestamp)
            ? Number(summary.timestamp.slice(0, 4))
            : null,
        venue: "Wikipedia",
        url:
          typeof pageUrl === "string" && pageUrl
            ? citationHttpUrl(pageUrl)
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
    if (result.status === "fulfilled" && result.value)
      citations.push(result.value);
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
  const payload = (await boundedResponseJson(response)) as {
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
  const push = (title: string, rawLink: string, excerpt: string) => {
    const link = citationHttpUrl(rawLink);
    if (
      !link ||
      citations.length >= limit ||
      citations.some((c) => c.url === link)
    )
      return;
    citations.push({
      title: utf16Prefix(title, 200),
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
        push(utf16Prefix(item.Text, 120), item.FirstURL, item.Text);
      }
    }
  }
  return citations;
}

// ── dedup + ranking ──

export function normalizeTitle(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function dedupeKey(
  citation: Pick<ScientificCitation, "title"> & Partial<ScientificCitation>,
): string {
  if (citation.doi) return `doi:${citation.doi.toLowerCase()}`;
  if (citation.arxivId)
    return `arxiv:${citation.arxivId.replace(/v\d+$/u, "")}`;
  return `title:${normalizeTitle(citation.title)}`;
}

const SOURCE_WEIGHT: Record<DeepSearchSource, number> = {
  arxiv: 1,
  openalex: 1,
  semantic_scholar: 0.97,
  crossref: 0.95,
  wikipedia: 0.8,
  web: 0.55,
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
      authors:
        existing.authors.length > 0 ? existing.authors : citation.authors,
      year: existing.year ?? citation.year,
      venue: existing.venue || citation.venue,
      abstract: existing.abstract || citation.abstract,
      doi: existing.doi ?? citation.doi,
      arxivId: existing.arxivId ?? citation.arxivId,
      citationCount:
        existing.citationCount !== undefined ||
        citation.citationCount !== undefined
          ? Math.max(existing.citationCount ?? 0, citation.citationCount ?? 0)
          : undefined,
    });
  }
  // Also collapse cross-source key mismatches: the same paper can arrive once with a
  // DOI and once without (e.g. arXiv preprint vs. Crossref record). Normalized-title
  // equality merges them into the first surviving slot instead of listing it twice.
  const mergeInto = (
    base: ScientificCitation,
    extra: ScientificCitation,
  ): ScientificCitation => ({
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

export interface RankCitationsContext {
  readonly query?: string;
  readonly domains?: readonly string[];
}

function lexicalTerms(value: string): string[] {
  return [
    ...new Set(
      normalizeTitle(value)
        .split(" ")
        .filter((term) => term.length > 1),
    ),
  ];
}

function termMatches(
  term: string,
  haystack: string,
  tokens: ReadonlySet<string>,
): boolean {
  return term.includes(" ") ? haystack.includes(term) : tokens.has(term);
}

/**
 * Lexical relevance is intentionally transparent: query-term coverage dominates,
 * exact phrases receive a small bonus, and optional scientific domains bias ranking
 * without filtering out otherwise relevant primary sources.
 */
export function citationRelevance(
  citation: Pick<ScientificCitation, "title" | "abstract" | "venue">,
  query: string,
  domains: readonly string[] = [],
): number {
  const haystack = normalizeTitle(
    `${citation.title} ${citation.abstract} ${citation.venue}`,
  );
  if (!haystack) return 0;
  const tokens = new Set(haystack.split(" ").filter(Boolean));
  const queryTerms = lexicalTerms(query);
  const domainTerms = lexicalTerms(domains.join(" ")).filter(
    (term) => !queryTerms.includes(term),
  );
  const hits = (terms: readonly string[]) =>
    terms.filter((term) => termMatches(term, haystack, tokens)).length;
  const queryScore =
    queryTerms.length > 0 ? hits(queryTerms) / queryTerms.length : 0;
  const domainScore =
    domainTerms.length > 0 ? hits(domainTerms) / domainTerms.length : 0;
  const exact =
    normalizeTitle(query) && haystack.includes(normalizeTitle(query))
      ? 0.15
      : 0;
  return Math.min(1, queryScore * 0.7 + domainScore * 0.15 + exact);
}

export function rankCitations(
  citations: readonly ScientificCitation[],
  now = new Date(),
  context: RankCitationsContext = {},
): ScientificCitation[] {
  const currentYear = now.getUTCFullYear();
  const scored = citations.map((citation, index) => {
    const relevance = context.query
      ? citationRelevance(citation, context.query, context.domains ?? [])
      : 1 / (1 + Math.floor(index / 5)); // compatibility prior when no query context is supplied
    const impact = Math.min(
      1,
      Math.log10((citation.citationCount ?? 0) + 1) / 5,
    );
    const age =
      citation.year === null ? 10 : Math.max(0, currentYear - citation.year);
    const recency = Math.max(0, 1 - age / 20);
    const score =
      (0.5 * relevance + 0.3 * impact + 0.2 * recency) *
      SOURCE_WEIGHT[citation.source];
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
  const domains: string[] = [];
  if (args.domains !== undefined) {
    if (!Array.isArray(args.domains) || args.domains.length > 12) {
      throw new TypeError(
        "domains must be an array of at most 12 scientific domain strings",
      );
    }
    for (const domain of args.domains) {
      if (typeof domain !== "string" || !domain.trim() || domain.length > 120) {
        throw new TypeError(
          "domains must be non-empty scientific domain strings",
        );
      }
      domains.push(domain.trim());
    }
  }
  if (args.max_results !== undefined) {
    if (
      typeof args.max_results !== "number" ||
      !Number.isFinite(args.max_results) ||
      !Number.isInteger(args.max_results) ||
      args.max_results < 1
    ) {
      throw new TypeError("max_results must be a positive integer");
    }
  }
  if (
    args.year_from !== undefined &&
    (typeof args.year_from !== "number" ||
      !Number.isInteger(args.year_from) ||
      args.year_from < 1500 ||
      args.year_from > 2200)
  ) {
    throw new TypeError(
      "year_from must be an integer year between 1500 and 2200",
    );
  }
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(
    1,
    Math.min(30_000, Math.trunc(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)),
  );
  const max = Math.min(
    MAX_RESULTS_CAP,
    args.max_results ?? DEFAULT_MAX_RESULTS,
  );
  const yearFrom = args.year_from ?? null;
  const includeWeb = args.include_web !== false;

  const jobs: Array<
    readonly [DeepSearchSource, () => Promise<ScientificCitation[]>]
  > = [
    ["arxiv", () => searchArxiv(query, max, yearFrom, fetchImpl, timeoutMs)],
    [
      "openalex",
      () => searchOpenAlex(query, max, yearFrom, fetchImpl, timeoutMs),
    ],
    [
      "semantic_scholar",
      () => searchSemanticScholar(query, max, yearFrom, fetchImpl, timeoutMs),
    ],
    [
      "crossref",
      () => searchCrossref(query, max, yearFrom, fetchImpl, timeoutMs),
    ],
    [
      "wikipedia",
      () => searchWikipedia(query, Math.min(max, 5), fetchImpl, timeoutMs),
    ],
    ...(includeWeb
      ? [["web", () => searchWeb(query, max, fetchImpl, timeoutMs)] as const]
      : []),
  ];
  const settled = await Promise.allSettled(
    jobs.map(([source, run]) => withTimeout(run(), timeoutMs, source)),
  );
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
  const yearFiltered = yearFrom
    ? collected.filter(
        (citation) => citation.year === null || citation.year >= yearFrom,
      )
    : collected;
  const deduped = dedupeCitations(yearFiltered);
  const ranked = rankCitations(deduped, deps.now ?? new Date(), {
    query,
    domains,
  });
  return {
    query,
    citations: ranked.slice(0, max),
    sources_queried: sourcesQueried,
    sources_failed: sourcesFailed,
  };
}
