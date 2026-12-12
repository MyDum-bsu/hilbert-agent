// All transports apply the same gate to each record before packing it.
import { sanitizeNonOwnerOutput } from "../../agent/lib/output-privacy-guard.ts";
import { sanitizeInbound } from "../../agent/lib/security-gate.ts";
import { isRecord } from "../../packages/guards/index.ts";
import { redact } from "../../packages/secret-redaction/index.ts";
import { containsPeer, publicHit, type BrainQuery } from "./brain-contract.ts";

export const DATA_ONLY = {
  trust_level: "DATA_ONLY",
  executable: false,
} as const;

const SEARCH_DATA_BYTES = 12_000;
const MAX_HIT_STRING_CHARS = 1_000;
const MAX_HIT_OBJECT_FIELDS = 16;
const MAX_HIT_ARRAY_ITEMS = 8;
const MAX_HIT_DEPTH = 4;
// External evidence has no authority. Even a single override attempt is
// enough to drop a field, including an otherwise well-formed search title.
export function gateEvidence(text: string, max: number) {
  if (!text.isWellFormed()) return null;
  const gate = sanitizeInbound(text, max, { surface: "web" });
  return gate.blocked ||
    gate.flags.some(
      (flag) =>
        flag.startsWith("overrides=") || flag.startsWith("role-markers="),
    )
    ? null
    : gate.text;
}

function cleanHitText(text: string, secrets: string[]) {
  // Redact before any length bound so a boundary cannot split a credential. The
  // web surface preserves ordinary multilingual corpus text while still giving
  // a blocking verdict, and the proxy fails that field closed explicitly.
  const secretless = redact(text, secrets).trim();
  const internalless = sanitizeNonOwnerOutput(secretless).text;
  return (
    gateEvidence(internalless, MAX_HIT_STRING_CHARS) ??
    "[BLOCKED_UNTRUSTED_SNIPPET]"
  );
}

function cleanHitValue(value: unknown, secrets: string[], depth = 0): unknown {
  if (typeof value === "string") return cleanHitText(value, secrets);
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean" || value === null) return value;
  if (depth >= MAX_HIT_DEPTH) return undefined;
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_HIT_ARRAY_ITEMS)
      .map((item) => cleanHitValue(item, secrets, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (value !== null && typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(
      0,
      MAX_HIT_OBJECT_FIELDS,
    )) {
      if (
        ["__proto__", "prototype", "constructor"].includes(key) ||
        key.length > 80
      )
        continue;
      // Keys are untrusted hit fields too: keep only keys that survive the
      // same redaction/sanitization pass unchanged, then bound their shape.
      if (cleanHitText(key, secrets) !== key || !/^[A-Za-z0-9_.-]+$/u.test(key))
        continue;
      const cleaned = cleanHitValue(item, secrets, depth + 1);
      if (cleaned !== undefined) clean[key] = cleaned;
    }
    return clean;
  }
  return undefined;
}

export function boundedSearchHits(
  rawHits: unknown[],
  limit: number,
  secrets: string[],
) {
  const hits: Record<string, unknown>[] = [];
  // Measure the exact object returned to callers. An oversized hit is dropped
  // as a unit; JSON is never cut in the middle or allowed to cross the client budget.
  for (const rawHit of rawHits) {
    if (hits.length >= limit) break;
    if (!isRecord(rawHit) || !publicHit(rawHit)) continue;
    const clean = cleanHitValue(rawHit, secrets);
    if (!isRecord(clean)) continue;
    const candidate = [...hits, clean];
    if (
      Buffer.byteLength(
        JSON.stringify({ count: candidate.length, hits: candidate }),
        "utf8",
      ) > SEARCH_DATA_BYTES
    )
      continue;
    hits.push(clean);
  }
  return hits;
}

export function ensureData(value: unknown, proxy = false) {
  if (
    !isRecord(value) ||
    // Do not let a wrapper hide private provenance. Screen individual
    // records separately so one bad hit cannot suppress its public siblings.
    !publicHit({
      ...value,
      data: null,
      hits: null,
      results: null,
      clusters: null,
    }) ||
    value.blocked === true ||
    value.isError === true ||
    ((proxy || "ok" in value) && value.ok !== true) ||
    ((proxy || "trust_level" in value) && value.trust_level !== "DATA_ONLY") ||
    ((proxy || "executable" in value) && value.executable !== false)
  )
    throw new Error("Invalid data envelope");
  return value;
}

export function extractHits(
  raw: unknown,
  query: Pick<BrainQuery, "limit" | "kind" | "source" | "corpus">,
  secrets: string[],
  includeNativeKinds = false,
) {
  const value = Array.isArray(raw) ? { hits: raw } : ensureData(raw);
  const body = isRecord(value.data) ? ensureData(value.data) : value;
  let hits = body.hits ?? body.results ?? value.hits;
  if (Array.isArray(value.data)) hits = value.data;
  // Older vaultsvc versions wrapped plain post lines in a DATA_ONLY envelope.
  if (!hits && typeof value.data === "string") {
    if (Buffer.byteLength(value.data) > 12_000) throw new Error("Invalid data");
    hits = value.data
      .split("\n")
      .filter((line) => line.trim() && !containsPeer(line))
      .map((title) => ({ title }));
  }
  if (!Array.isArray(hits)) throw new Error("Missing hits");
  return boundedSearchHits(
    hits.filter(
      (hit) =>
        isRecord(hit) &&
        (includeNativeKinds ||
          hit.kind === undefined ||
          hit.kind === query.kind) &&
        (hit.doc_kind === undefined || hit.doc_kind === query.kind) &&
        (!query.source ||
          !(hit.source_slug ?? hit.source) ||
          (hit.source_slug ?? hit.source) === query.source) &&
        (!query.corpus || !hit.corpus || hit.corpus === query.corpus),
    ),
    query.limit,
    secrets,
  );
}
