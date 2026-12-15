import { isRecord } from "../../packages/guards/index.ts";
import { redact } from "../../packages/secret-redaction/index.ts";
import { sanitizeNonOwnerOutput } from "../../agent/lib/output-privacy-guard.ts";
import { scanAndRedactInboundSecrets } from "../../agent/lib/inbound-secret-filter.ts";
import { queryBrain, type BrainOptions } from "./brain.ts";
import { containsPeer } from "./brain-contract.ts";
import { DATA_ONLY, gateEvidence } from "./data-only.ts";
import { credentials, deadline, readJson, type Env } from "./io.ts";
import {
  hasPrivateTerm,
  textAliases,
  withoutMarkup,
} from "../../packages/secret-redaction/source-text.ts";
import {
  assertPublicHttpUrl,
  searchArxiv,
  isPrivateOrLocalHost,
} from "./scientific.ts";

export const SOURCES = ["brain", "web", "arxiv", "github"] as const;
export type SearchSource = (typeof SOURCES)[number];
export type Provider =
  Exclude<SearchSource, "web"> | "google" | "brave" | "tavily";
export type Evidence = {
  title: string;
  excerpt: string;
} & (
  | { source: Provider; url: string; recordId?: never }
  | { source: "brain"; recordId: string; url?: never }
);

// sb-mcp defaults ref to an opaque record ID. These references are suitable
// for an owner lookup, never for network resolution or provider submission.
export function indexReference(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_./:+@-]{0,255}$/u.test(raw) &&
    !raw.includes("..") &&
    !raw.includes("//") &&
    !/^(?:file|https?|data|javascript|ftp|tel|mailto):/iu.test(raw) &&
    !containsPeer(raw)
  );
}
export interface SearchRequest {
  query: string;
  sources?: SearchSource[];
  limit?: number;
}
export interface SearchOptions extends BrainOptions {
  authorize?: (provider: Provider) => boolean;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

export function citationUrl(value: unknown): string | null {
  // Preserve provider bytes, including case, query order, encoding and fragments.
  if (
    typeof value !== "string" ||
    value.length > 1800 ||
    // Reserve room for a label after escaping ampersands in an HTML href.
    value.replaceAll("&", "&amp;").length > 3000 ||
    !value.startsWith("https://") ||
    containsPeer(value) ||
    /[\p{Cc}\p{Cf}\s<>"`\\]/u.test(value)
  )
    return null;
  try {
    const url = assertPublicHttpUrl(value);
    if (
      !url.hostname.includes(".") ||
      !!url.port ||
      url.hostname.endsWith(".") ||
      (/^(?:www\.)?(?:t\.me|telegram\.me)$/iu.test(url.hostname) &&
        /^\/(?:c\/|\+|joinchat\/)/iu.test(url.pathname)) ||
      /(?:\.local|\.lan|\.home|\.corp)\.?$/iu.test(url.hostname) ||
      [...url.searchParams.keys()].some((k) =>
        /^(?:access_token|token|api[_-]?key|password|sig|signature|x-amz-signature)$/iu.test(
          k,
        ),
      )
    )
      return null;
    return value;
  } catch {
    return null;
  }
}

// Compare the HTTPS request target used by the verifier. Fragments and
// empty query markers never reach the server. Keep citation bytes for display.
export function citationKey(link: string) {
  const url = new URL(link);
  return url.origin + url.pathname + url.search;
}

export function publicQuery(
  value: unknown,
  env: Env,
  max = 300,
  secrets = credentials(env),
): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    return false;
  const variants = textAliases(value, "query");
  if (!variants || hasPrivateTerm(variants, env.HILBERT_PRIVATE_TERMS))
    return false;
  for (const candidate of variants) {
    if (
      !candidate.trim() ||
      candidate.trimStart().startsWith("-") ||
      /[\p{Cc}\p{Cf}]/u.test(candidate) ||
      !safePublicText(candidate, max, secrets)
    )
      return false;
  }
  return true;
}

function safePublicText(unwrapped: string, max: number, secrets: string[]) {
  if (
    redact(unwrapped, secrets) !== unwrapped ||
    scanAndRedactInboundSecrets(unwrapped).detected ||
    !gateEvidence(unwrapped, max)
  )
    return false;
  if (
    /(?:^|[^\p{L}\p{N}])(?:file:|\/(?:home|etc|var|srv|run|opt|Users)\/)|(?:^|[^a-z0-9])peer_|\b(?:localhost|[\w.-]+\.(?:local|lan|internal|home|corp))\b/iu.test(
      unwrapped,
    )
  )
    return false;
  for (const [url] of unwrapped.matchAll(/https?:\/\/[^\s<>"']+/giu)) {
    if (!citationUrl(url.replace(/^http:/iu, "https:"))) return false;
  }
  for (const [ip] of unwrapped.matchAll(
    /\b\d{1,3}(?:\.\d{1,3}){3}\b|\[[a-f0-9:]+\]/giu,
  )) {
    if (isPrivateOrLocalHost(ip)) return false;
  }
  return true;
}

function cleanEvidence(
  source: Provider,
  raw: Record<string, unknown>,
  secrets: string[],
  owner: boolean,
): Evidence[] {
  const clean = (v: unknown, n: number) => {
    if (typeof v !== "string") return "";
    const text = redact(v, secrets);
    return (
      gateEvidence(
        owner ? text : sanitizeNonOwnerOutput(text).text,
        n,
      )?.trim() ?? ""
    );
  };
  const url = citationUrl(raw.url);

  const title = clean(
    typeof raw.title === "string" ? withoutMarkup(raw.title) : raw.title,
    240,
  );
  const excerpt = clean(
    typeof raw.excerpt === "string" ? withoutMarkup(raw.excerpt) : raw.excerpt,
    850,
  );
  if (
    !title ||
    title.includes("BLOCKED_UNTRUSTED_SNIPPET") ||
    excerpt.includes("BLOCKED_UNTRUSTED_SNIPPET")
  )
    return [];
  if (!url) {
    const id = raw.recordId;
    if (
      !owner ||
      source !== "brain" ||
      raw.url !== undefined ||
      !excerpt ||
      !indexReference(id) ||
      id !== clean(id, 256)
    )
      return [];
    return [{ source, recordId: id, title, excerpt }];
  }
  if (url !== clean(url, 1800)) return [];
  if (
    source === "arxiv" &&
    !/^https:\/\/arxiv\.org\/abs\/(?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?$/iu.test(
      url,
    )
  )
    return [];
  if (
    source === "github" &&
    !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/u.test(url)
  )
    return [];
  return [{ source, url, title, excerpt }];
}

export const INTERACTIVE_SEARCH_DEADLINE_MS = 10_000;
export const BACKGROUND_SEARCH_DEADLINE_MS = 18_000;
export const DEFAULT_GROUNDING_MODEL = "gemini-3.5-flash-lite";
export const ALLOWED_GROUNDING_MODELS = new Set<string>([
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash",
  "gemini-4-neon",
]);

export function resolveGroundingModel(env: Env): string | undefined {
  const raw = env.HILBERT_SEARCH_MODEL;
  if (raw === undefined || raw === "") return DEFAULT_GROUNDING_MODEL;
  const trimmed = raw.trim();
  return ALLOWED_GROUNDING_MODELS.has(trimmed) ? trimmed : undefined;
}

export function webProvider(env: Env): Provider | undefined {
  const configured = env.HILBERT_WEB_PROVIDER;
  if (env.GEMINI_API_KEY && (!configured || configured === "google")) {
    if (!resolveGroundingModel(env)) return undefined;
    return "google";
  }
  if (env.BRAVE_API_KEY && (!configured || configured === "brave"))
    return "brave";
  if (env.TAVILY_API_KEY && (!configured || configured === "tavily"))
    return "tavily";
}

// Only take annotated passages. Never emit model-supplied URLs from the prose.
export function groundedPassages(response: unknown) {
  if (
    !isRecord(response) ||
    (response.status !== undefined && response.status !== "completed")
  )
    return [];
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return records(response.steps)
    .filter((step) => step.type === "model_output")
    .flatMap((step) =>
      records(step.content).flatMap((part) => {
        const text = part.text;
        if (
          part.type !== "text" ||
          typeof text !== "string" ||
          /\p{Cs}/u.test(text)
        )
          return [];
        // Interactions returns UTF-8 byte ranges, including for Cyrillic and
        // emoji. Discard annotations cutting through a code point.
        const bytes = Buffer.from(text, "utf8");
        return records(part.annotations)
          .slice(0, 48)
          .flatMap((note) => {
            const { start_index: start, end_index: end } = note;
            if (
              note.type !== "url_citation" ||
              typeof start !== "number" ||
              typeof end !== "number" ||
              !Number.isInteger(start) ||
              !Number.isInteger(end) ||
              start < 0 ||
              end <= start ||
              end > bytes.length ||
              end - start > 8192
            )
              return [];
            const url = citationUrl(note.url);
            if (!url) return [];
            try {
              const excerpt = decoder.decode(bytes.subarray(start, end));
              return [
                { title: note.title ?? new URL(url).hostname, url, excerpt },
              ];
            } catch {
              return [];
            }
          });
      }),
    );
}

const repoPattern =
  /^(?:(?:https:\/\/)?github\.com\/)?([a-z\d][a-z\d-]{0,38})\/([a-z\d_][\w.-]{0,99})\/?$/iu;
const arxivPattern =
  /^(?:(?:https?:\/\/)?arxiv\.org\/(?:abs|pdf)\/|arxiv:\s*)?(\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?$/iu;

function autoSources(query: string): SearchSource[] {
  if (arxivPattern.test(query)) return ["arxiv"];
  if (repoPattern.test(query)) return ["github"];
  const list: SearchSource[] = ["brain", "web"];
  if (
    /arxiv|paper|preprint|исследован|стать[яиею]|теорем|препринт/iu.test(query)
  )
    list.push("arxiv");
  if (/github|repos?|code|library|библиотек|репозитор|код|релиз/iu.test(query))
    list.push("github");
  return list;
}

async function requestRows(
  provider: Provider,
  query: string,
  limit: number,
  options: SearchOptions,
  signal: AbortSignal,
) {
  const { env = process.env, fetchImpl = globalThis.fetch } = options;
  const get = async (url: string, init: RequestInit = {}) =>
    readJson(
      await fetchImpl(url, { ...init, signal, redirect: "error" }),
      1024 * 1024,
    );
  const post = (url: string, headers: Record<string, string>, body: unknown) =>
    get(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  switch (provider) {
    case "brain": {
      const preferHybrid = options.role === "owner";
      let reply = await queryBrain(
        { query, limit, mode: preferHybrid ? "hybrid" : "fts" },
        { ...options, signal },
      );
      if (
        preferHybrid &&
        !signal.aborted &&
        ((!reply.ok && reply.reason === "unavailable") ||
          (reply.ok && reply.data.length === 0))
      ) {
        const fallback = await queryBrain(
          { query, limit, mode: "fts" },
          { ...options, signal },
        );
        if (fallback.ok || !reply.ok) reply = fallback;
      }
      if (!reply.ok) throw new Error("Second Brain unavailable");
      return reply.data.map((h) => ({
        title: h.title || h.source_slug || h.source || h.id,
        recordId:
          reply.source === "second-brain" &&
          (h.project === (env.SECOND_BRAIN_MCP_PROJECT || "hilbert") ||
            h.project === "shared")
            ? h.id
            : undefined,
        url:
          h.url ??
          h.link ??
          h.source_url ??
          h.tg_url ??
          (indexReference(h.ref) ? undefined : h.ref),
        excerpt: h.snippet ?? h.text ?? h.excerpt,
      }));
    }
    case "arxiv": {
      const articles = await searchArxiv(
        query,
        limit,
        null,
        (url, init) => fetchImpl(url, { ...init, signal }),
        options.background ? 8000 : 2000,
      );
      return articles.map((h) => ({
        title: h.title,
        url: h.url,
        excerpt: h.abstract,
      }));
    }
    case "github": {
      const repo = query.match(repoPattern);
      const base = "https://api.github.com/";
      const path = repo
        ? "repos/" + repo[1] + "/" + repo[2]
        : "search/repositories?" +
          new URLSearchParams({ q: query, per_page: String(limit) }).toString();
      const response = await get(base + path, {
        headers: {
          "User-Agent": "hilbert-search",
          Accept: "application/vnd.github+json",
        },
      });
      const items = repo
        ? records([response])
        : isRecord(response)
          ? records(response.items)
          : [];
      return items
        .filter(
          (h) =>
            h.private === false &&
            typeof h.full_name === "string" &&
            h.html_url === "https://github.com/" + h.full_name &&
            (!repo ||
              h.full_name.toLowerCase() ===
                (repo[1] + "/" + repo[2]).toLowerCase()),
        )
        .map((h) => ({
          title: h.full_name,
          url: h.html_url,
          excerpt: h.description,
        }));
    }
    case "brave": {
      const params = new URLSearchParams({
        q: query,
        count: String(limit),
        safesearch: "strict",
      });
      const response = await get(
        "https://api.search.brave.com/res/v1/web/search?" + params.toString(),
        {
          headers: { "X-Subscription-Token": env.BRAVE_API_KEY! },
        },
      );
      return isRecord(response) && isRecord(response.web)
        ? records(response.web.results).map((h) => ({
            title: h.title,
            url: h.url,
            excerpt: h.description,
          }))
        : [];
    }
    case "tavily": {
      const response = await post(
        "https://api.tavily.com/search",
        { Authorization: "Bearer " + env.TAVILY_API_KEY! },
        {
          query,
          max_results: limit,
          search_depth: "basic",
          include_answer: false,
        },
      );
      return isRecord(response)
        ? records(response.results).map((h) => ({
            title: h.title,
            url: h.url,
            excerpt: h.content,
          }))
        : [];
    }
    case "google": {
      const model = resolveGroundingModel(env);
      if (!model) throw new Error("Unsupported grounding model");
      const response = await post(
        "https://generativelanguage.googleapis.com/v1beta/interactions",
        { "x-goog-api-key": env.GEMINI_API_KEY!, "Api-Revision": "2026-05-20" },
        {
          model,
          input: query,
          store: false,
          tools: [{ type: "google_search" }],
        },
      );
      return groundedPassages(response);
    }
  }
}

export async function unifiedSearch(
  input: SearchRequest,
  options: SearchOptions,
) {
  const env = options.env ?? process.env;
  const query = input.query.trim();
  const requested = [
    ...new Set(input.sources?.length ? input.sources : autoSources(query)),
  ];
  const limit = input.limit ?? 6;
  const valid =
    Number.isInteger(limit) &&
    limit > 0 &&
    limit <= 16 &&
    requested.every((s) => SOURCES.includes(s));
  if (!valid || !publicQuery(query, env) || options.signal?.aborted)
    return {
      ...DATA_ONLY,
      ok: false,
      hits: [] as Evidence[],
      unavailable: requested,
    };
  const signal = deadline(
    options.background
      ? BACKGROUND_SEARCH_DEADLINE_MS
      : INTERACTIVE_SEARCH_DEADLINE_MS,
    options.signal,
  );
  const secrets = credentials(env);
  const rows = await Promise.all(
    requested.map(async (source) => {
      // A guest or group can use the public index and open scientific
      // services, never the owner's billable web account.
      if (source === "web" && options.role !== "owner") return null;
      const provider = source === "web" ? webProvider(env) : source;
      if (!provider || options.authorize?.(provider) === false) return null;
      try {
        const raw = await requestRows(provider, query, limit, options, signal);
        signal.throwIfAborted();
        return raw
          .slice(0, limit * 3)
          .flatMap((h) =>
            cleanEvidence(provider, h, secrets, options.role === "owner"),
          )
          .slice(0, limit);
      } catch {
        return null;
      }
    }),
  );
  const hits: Evidence[] = [];
  const seen = new Set<string>();
  // Round-robin keeps one fast or prolific source from crowding out the rest.
  for (let n = 0; n < limit; n++)
    for (const row of rows) {
      const item = row?.[n];
      if (!item || hits.length >= limit) continue;
      const key =
        item.url === undefined
          ? "brain:" + item.recordId
          : citationKey(item.url);
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push(item);
    }
  const unavailable = requested.filter((_, i) => rows[i] === null);
  return {
    ...DATA_ONLY,
    ok: unavailable.length < requested.length,
    hits,
    unavailable,
  };
}
