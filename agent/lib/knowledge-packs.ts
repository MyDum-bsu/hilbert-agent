// Curated multi-domain science knowledge packs (HILBERT-07): strict validation,
// deterministic offline FTS5 index builds and read-only BM25 search over node:sqlite.
//
// The packs are public, hand-curated science knowledge (mathematics, ML/AI, physics,
// computer science systems, optimization & statistics, biology & neuroscience,
// economics & game theory). They carry zero private owner data, which is why the
// search tool is exposed to owner, guest_dm and group scopes alike. The built index
// is opened read-only at query time; building is a separate offline CLI step
// (scripts/build-knowledge-packs.ts).
import { chmodSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

export const KNOWLEDGE_DOMAINS = [
  "mathematics",
  "machine_learning_ai",
  "physics",
  "computer_science_systems",
  "optimization_statistics",
  "biology_neuroscience",
  "economics_game_theory",
] as const;

export type KnowledgeDomain = (typeof KNOWLEDGE_DOMAINS)[number];

export interface KnowledgePackEntry {
  readonly domain: KnowledgeDomain;
  readonly topic: string;
  readonly key_concepts: readonly string[];
  readonly canonical_theorems_or_laws: readonly string[];
  readonly classic_and_modern_references: readonly string[];
  readonly verified_urls: readonly string[];
}

export type KnowledgeSearchHit = KnowledgePackEntry;

const ENTRY_KEYS = [
  "domain",
  "topic",
  "key_concepts",
  "canonical_theorems_or_laws",
  "classic_and_modern_references",
  "verified_urls",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringList(value: unknown, min: number): value is string[] {
  return Array.isArray(value) && value.length >= min && value.every(isNonEmptyString);
}

function isPublicHttpUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  const octets = host.split(".");
  if (octets.length === 4 && octets.every((o) => /^\d{1,3}$/u.test(o))) {
    const [a, b] = octets.map(Number);
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
  }
  if (host.includes(":")) return false; // no IPv6 literals in curated references
  return true;
}

function invalid(source: string, reason: string): Error {
  return new Error(`Invalid knowledge pack ${source}: ${reason}`);
}

/** Strict structural validation of one pack file. Throws with the source file name. */
export function validateKnowledgePack(raw: unknown, source: string): KnowledgePackEntry[] {
  if (!isRecord(raw) || !Array.isArray(raw.entries)) {
    throw invalid(source, "top level must be an object with an entries array");
  }
  if (raw.entries.length === 0) throw invalid(source, "entries array is empty");
  return raw.entries.map((value, index) => {
    const at = `entry ${index}`;
    if (!isRecord(value)) throw invalid(source, `${at} is not an object`);
    for (const key of Object.keys(value)) {
      if (!(ENTRY_KEYS as readonly string[]).includes(key)) {
        throw invalid(source, `${at} has unexpected field ${JSON.stringify(key)}`);
      }
    }
    const domain = value.domain;
    if (typeof domain !== "string" || !(KNOWLEDGE_DOMAINS as readonly string[]).includes(domain)) {
      throw invalid(source, `${at} has unknown domain ${JSON.stringify(domain)}`);
    }
    if (!isNonEmptyString(value.topic)) throw invalid(source, `${at} has an empty topic`);
    for (const key of ["key_concepts", "canonical_theorems_or_laws", "classic_and_modern_references"] as const) {
      if (!isStringList(value[key], 1)) throw invalid(source, `${at}.${key} must be a non-empty string array`);
    }
    if (!isStringList(value.verified_urls, 1)) {
      throw invalid(source, `${at}.verified_urls must be a non-empty string array`);
    }
    for (const url of value.verified_urls) {
      if (!isPublicHttpUrl(url)) throw invalid(source, `${at} url is not a public http(s) url: ${url.slice(0, 80)}`);
    }
    for (const key of ENTRY_KEYS) {
      if (value[key] === undefined) throw invalid(source, `${at} is missing ${key}`);
    }
    return {
      domain: domain as KnowledgeDomain,
      topic: (value.topic).trim(),
      key_concepts: value.key_concepts as string[],
      canonical_theorems_or_laws: value.canonical_theorems_or_laws as string[],
      classic_and_modern_references: value.classic_and_modern_references as string[],
      verified_urls: value.verified_urls,
    };
  });
}

/**
 * Loads every *.json pack in a directory, strictly validated, in deterministic
 * order (file name, then topic) so index builds are reproducible.
 */
export function loadKnowledgePackEntries(dir: string): KnowledgePackEntry[] {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  if (files.length === 0) throw new Error(`No knowledge pack JSON files in ${dir}`);
  const entries: KnowledgePackEntry[] = [];
  for (const file of files) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dir, file), "utf8"));
    } catch (error) {
      throw invalid(file, `unreadable JSON: ${(error as Error).message.slice(0, 80)}`);
    }
    entries.push(...validateKnowledgePack(raw, file));
  }
  return [...entries].sort(
    (a, b) =>
      a.domain.localeCompare(b.domain) ||
      a.topic.localeCompare(b.topic) ||
      a.key_concepts[0].localeCompare(b.key_concepts[0]),
  );
}

type SqliteDatabase = import("node:sqlite").DatabaseSync;

function openSqlite(path: string, readOnly = false): SqliteDatabase {
  // node:sqlite is built into Node 24 and needs no runtime dependency; ESM has no
  // global require, hence createRequire — the same seam memory_search.ts uses.
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  return new DatabaseSync(path, readOnly ? { readOnly: true } : {});
}

export interface KnowledgePackBuildSummary {
  readonly entries: number;
  readonly domains: number;
}

/**
 * Validates every pack, then writes a fresh FTS5 index. The build is offline and
 * deterministic: entries insert in canonical sorted order inside one transaction,
 * into a temporary file that is atomically renamed over the target and chmodded
 * read-only. A validation failure throws before any bytes are written.
 */
export function buildKnowledgePackIndex(packDir: string, outFile: string): KnowledgePackBuildSummary {
  const entries = loadKnowledgePackEntries(packDir); // throws before writing on invalid input
  const tmp = `${outFile}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  const db = openSqlite(tmp);
  try {
    db.exec("BEGIN");
    db.exec(
      "CREATE VIRTUAL TABLE entries USING fts5(domain UNINDEXED, topic, key_concepts, theorems, refs, urls)",
    );
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)").run("schema", "1");
    db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)").run("entries", String(entries.length));
    const insert = db.prepare(
      "INSERT INTO entries(domain, topic, key_concepts, theorems, refs, urls) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const entry of entries) {
      insert.run(
        entry.domain,
        entry.topic,
        entry.key_concepts.join("\n"),
        entry.canonical_theorems_or_laws.join("\n"),
        entry.classic_and_modern_references.join("\n"),
        entry.verified_urls.join("\n"),
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* the transaction may already be rolled back */
    }
    db.close();
    rmSync(tmp, { force: true });
    throw error;
  }
  db.close();
  renameSync(tmp, outFile);
  chmodSync(outFile, 0o444);
  return { entries: entries.length, domains: new Set(entries.map((e) => e.domain)).size };
}

function ftsQueryFor(query: string): string {
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9а-яё_]+/giu)
    .map((t) => t.trim())
    .filter(Boolean);
  // Every token is double-quoted (FTS5 phrase literal). Tokens join with OR for
  // recall; bm25 ordering in the SELECT does the precision work (rows matching
  // more tokens in heavier columns rank first).
  return tokens.map((token) => `"${token.replace(/"/gu, '""')}"`).join(" OR ");
}

export interface KnowledgeSearchArgs {
  readonly query: string;
  readonly domain?: string;
  readonly limit?: number;
}

/**
 * BM25-ranked read-only search over the built pack index. The database is opened
 * with readOnly: true — writes through this path fail at the sqlite layer, which
 * assertReadOnlyIndex pins. Zero private data: the index is curated public science.
 */
export function searchKnowledgePacks(
  indexFile: string,
  args: KnowledgeSearchArgs,
): KnowledgeSearchHit[] {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (
    args.limit !== undefined &&
    (typeof args.limit !== "number" ||
      !Number.isFinite(args.limit) ||
      !Number.isInteger(args.limit) ||
      args.limit < 0)
  ) {
    throw new TypeError("limit must be a non-negative integer");
  }
  const limit = Math.min(20, args.limit ?? 5);
  if (!query || limit === 0) return [];
  const match = ftsQueryFor(query);
  if (!match) return [];
  if (
    args.domain !== undefined &&
    (typeof args.domain !== "string" || !(KNOWLEDGE_DOMAINS as readonly string[]).includes(args.domain))
  ) {
    throw new TypeError(`domain must be one of ${KNOWLEDGE_DOMAINS.join(", ")}`);
  }
  const domain = args.domain;
  const db = openSqlite(indexFile, true);
  try {
    const rows = db
      .prepare(
        `SELECT domain, topic, key_concepts, theorems, refs, urls FROM entries
         WHERE entries MATCH ?${domain ? " AND domain = ?" : ""}
         ORDER BY bm25(entries, 2.0, 6.0, 3.0, 2.0, 1.0) LIMIT ?`,
      )
      .all(...(domain ? [match, domain, limit] : [match, limit])) as Array<{
      domain: string;
      topic: string;
      key_concepts: string;
      theorems: string;
      refs: string;
      urls: string;
    }>;
    return rows.map((row) => ({
      domain: row.domain as KnowledgeDomain,
      topic: row.topic,
      key_concepts: row.key_concepts.split("\n").filter(Boolean),
      canonical_theorems_or_laws: row.theorems.split("\n").filter(Boolean),
      classic_and_modern_references: row.refs.split("\n").filter(Boolean),
      verified_urls: row.urls.split("\n").filter(Boolean),
    }));
  } finally {
    db.close();
  }
}

/** Verification seam: proves the built index refuses writes when opened read-only. */
export function assertReadOnlyIndex(indexFile: string): void {
  const db = openSqlite(indexFile, true);
  try {
    let threw = false;
    try {
      db.prepare("INSERT INTO entries(domain, topic, key_concepts, theorems, refs, urls) VALUES (?, ?, ?, ?, ?, ?)").run(
        "x",
        "x",
        "x",
        "x",
        "x",
        "x",
      );
    } catch {
      threw = true;
    }
    if (!threw) throw new Error(`Index ${indexFile} accepted a write through the read-only path`);
  } finally {
    db.close();
  }
}
