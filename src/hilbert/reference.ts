import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { DATA_ONLY, gateEvidence } from "./data-only.ts";
import { citationUrl, publicQuery } from "./search.ts";
import { deepScientificSearch, type DeepSearchArgs } from "./scientific.ts";
import { credentials, deadline, type IO } from "./io.ts";
import { redact } from "../../packages/secret-redaction/index.ts";
import { sanitizeNonOwnerOutput } from "../../agent/lib/output-privacy-guard.ts";

export const domains = [
  "mathematics",
  "machine_learning_ai",
  "physics",
  "computer_science_systems",
  "optimization_statistics",
  "biology_neuroscience",
  "economics_game_theory",
] as const;
const line = z
  .string()
  .trim()
  .min(1)
  .max(600)
  .refine((s) => !!gateEvidence(s, 600));
const lines = z.array(line).min(1).max(32);
const entry = z.strictObject({
  domain: z.enum(domains),
  topic: line,
  key_concepts: lines,
  canonical_theorems_or_laws: lines,
  classic_and_modern_references: lines,
  verified_urls: z
    .array(z.string().refine((url) => citationUrl(url) === url))
    .min(1)
    .max(12),
});
const catalog = z.array(entry).min(1).max(500);
export function validateReference(raw: unknown) {
  const entries = catalog.parse(raw);
  if (
    new Set(entries.map((row) => row.domain)).size !== domains.length ||
    new Set(entries.map((row) => row.topic)).size !== entries.length
  )
    throw new Error("Incomplete or duplicate reference entries");
  return entries;
}

// Build a tiny in-memory BM25 index on the first reference query. Only the
// packaged public corpus can enter it. No index file, installer or vault I/O.
async function openIndex() {
  const { DatabaseSync } = await import("node:sqlite");
  const raw: unknown = JSON.parse(
    readFileSync(new URL("./knowledge-packs.json", import.meta.url), "utf8"),
  );
  const entries = validateReference(raw);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE VIRTUAL TABLE science USING fts5(domain UNINDEXED, topic, terms, entry UNINDEXED)",
    );
    const write = db.prepare("INSERT INTO science VALUES (?, ?, ?, ?)");
    for (const row of entries)
      write.run(
        row.domain,
        row.topic,
        [
          ...row.key_concepts,
          ...row.canonical_theorems_or_laws,
          ...row.classic_and_modern_references,
        ].join(" "),
        JSON.stringify(row),
      );
    db.exec("PRAGMA query_only = ON");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
let index: Promise<DatabaseSync> | undefined;
export const localInput = z.strictObject({
  query: z.string().trim().min(1).max(300),
  domain: z.enum(domains).optional(),
  limit: z.number().int().min(1).max(10).optional(),
});

export async function searchKnowledge(input: z.infer<typeof localInput>) {
  const { query, domain, limit } = localInput.parse(input);
  const terms = [...new Set(query.match(/[\p{L}\p{N}]{2,48}/gu) ?? [])].slice(
    0,
    12,
  );
  if (!terms.length) return { ...DATA_ONLY, hits: [] };
  const db = await (index ??= openIndex());
  const match = terms.map((term) => '"' + term + '"').join(" OR ");
  const rows = db
    .prepare(
      "SELECT entry FROM science WHERE science MATCH ? AND (? IS NULL OR domain = ?) ORDER BY bm25(science, 0, 4, 1), rowid LIMIT ?",
    )
    .all(match, domain ?? null, domain ?? null, limit ?? 5);
  return {
    ...DATA_ONLY,
    hits: rows.map((row) => {
      if (typeof row.entry !== "string")
        throw new Error("Invalid reference row");
      return entry.parse(JSON.parse(row.entry) as unknown);
    }),
  };
}

export async function scientificEvidence(input: DeepSearchArgs, io: IO = {}) {
  const env = io.env ?? process.env;
  if (!publicQuery(input.query, env)) throw new Error("Invalid public query");
  const signal = deadline(8500, io.signal);
  const result = await deepScientificSearch(input, {
    timeoutMs: 8000,
    fetchImpl: (url, init) =>
      (io.fetchImpl ?? fetch)(url, {
        ...init,
        redirect: "error",
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      }),
  });
  const secrets = credentials(env);
  const safe = (s: string) =>
    gateEvidence(sanitizeNonOwnerOutput(redact(s, secrets)).text, 700)?.trim();
  const citations = result.citations.flatMap((c) => {
    const url = citationUrl(c.url);
    const title = safe(c.title);
    if (!title || !url || url !== safe(url)) return [];
    return [
      {
        title,
        url,
        source: c.source,
        year: c.year,
        abstract: safe(c.abstract) ?? "",
        authors: c.authors.slice(0, 5).map(safe).filter(Boolean),
      },
    ];
  });
  return { ...DATA_ONLY, citations, unavailable: result.sources_failed };
}
