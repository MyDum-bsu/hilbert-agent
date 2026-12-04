/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registration; async doubles preserve the I/O boundary. */
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";

// Red-test seam: missing implementation must surface as an assertion failure.
const mod = await import("./knowledge-packs.ts").catch(() => null);

test("knowledge-packs module exists", () => {
  assert.ok(mod, "agent/lib/knowledge-packs.ts must exist");
});

const packs = mod!;

function validEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    domain: "mathematics",
    topic: "Gradient descent",
    key_concepts: ["convexity", "learning rate"],
    canonical_theorems_or_laws: ["Convex functions converge to global minimum"],
    classic_and_modern_references: ["Cauchy 1847"],
    verified_urls: ["https://en.wikipedia.org/wiki/Gradient_descent"],
    ...overrides,
  };
}

function writePack(dir: string, name: string, entries: unknown[]): void {
  writeFileSync(join(dir, name), JSON.stringify({ entries }, null, 2));
}

test("validateKnowledgePack accepts a well-formed entry", () => {
  const entries = packs.validateKnowledgePack({ entries: [validEntry()] }, "test.json");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].topic, "Gradient descent");
  assert.equal(entries[0].domain, "mathematics");
});

test("validateKnowledgePack rejects malformed entries with the source name", () => {
  const bad: Array<[unknown, string]> = [
    [{ entries: [validEntry({ topic: "" })] }, "empty topic"],
    [{ entries: [validEntry({ key_concepts: "not-an-array" })] }, "non-array key_concepts"],
    [{ entries: [validEntry({ verified_urls: ["javascript:alert(1)"] })] }, "non-http url"],
    [{ entries: [validEntry({ verified_urls: ["http://169.254.169.254/x"] })] }, "metadata url"],
    [{ entries: [validEntry({ domain: "astrology" })] }, "unknown domain"],
    [{ entries: [validEntry({ extra_field: 1 })] }, "unexpected field"],
    [{ entries: [] }, "empty entries"],
    [{}, "missing entries key"],
  ];
  for (const [raw, label] of bad) {
    assert.throws(() => packs.validateKnowledgePack(raw, "bad.json"), /bad\.json/u, label);
  }
});

test("all seven required domains are covered", () => {
  assert.deepEqual(
    [...packs.KNOWLEDGE_DOMAINS].sort(),
    [
      "biology_neuroscience",
      "computer_science_systems",
      "economics_game_theory",
      "machine_learning_ai",
      "mathematics",
      "optimization_statistics",
      "physics",
    ],
  );
});

function fixturePackDir(): string {
  const dir = tempDir("kpack-fixture-");
  writePack(dir, "mathematics.json", [
    validEntry(),
    validEntry({
      topic: "Bayes theorem",
      key_concepts: ["conditional probability", "prior", "posterior"],
      canonical_theorems_or_laws: ["P(A|B) = P(B|A) P(A) / P(B)"],
      classic_and_modern_references: ["Bayes 1763"],
      verified_urls: ["https://en.wikipedia.org/wiki/Bayes%27_theorem"],
    }),
  ]);
  writePack(dir, "physics.json", [
    validEntry({
      domain: "physics",
      topic: "Noether's theorem",
      key_concepts: ["symmetry", "conservation law"],
      canonical_theorems_or_laws: ["Every differentiable symmetry yields a conserved current"],
      classic_and_modern_references: ["Noether 1918"],
      verified_urls: ["https://en.wikipedia.org/wiki/Noether%27s_theorem"],
    }),
  ]);
  return dir;
}

test("buildKnowledgePackIndex builds a searchable FTS5 index offline", () => {
  const dir = fixturePackDir();
  const out = join(tempDir("kpack-out-"), "index.sqlite");
  const summary = packs.buildKnowledgePackIndex(dir, out);
  assert.equal(summary.entries, 3);
  assert.equal(summary.domains, 2);

  const hits = packs.searchKnowledgePacks(out, { query: "gradient descent" });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].topic, "Gradient descent");
  assert.equal(hits[0].domain, "mathematics");
  assert.deepEqual(hits[0].key_concepts, ["convexity", "learning rate"]);

  const bayes = packs.searchKnowledgePacks(out, { query: "posterior" });
  assert.equal(bayes[0]?.topic, "Bayes theorem");
});

test("searchKnowledgePacks honors the domain filter and limit", () => {
  const dir = fixturePackDir();
  const out = join(tempDir("kpack-out-dom-"), "index.sqlite");
  packs.buildKnowledgePackIndex(dir, out);
  const hits = packs.searchKnowledgePacks(out, {
    query: "theorem",
    domain: "physics",
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].topic, "Noether's theorem");
  const none = packs.searchKnowledgePacks(out, {
    query: "theorem",
    domain: "physics",
    limit: 0,
  });
  assert.equal(none.length, 0);
});

test("searchKnowledgePacks ranks the more relevant topic first (BM25)", () => {
  const dir = tempDir("kpack-bm25-");
  writePack(dir, "mathematics.json", [
    validEntry({
      topic: "Entropy",
      key_concepts: ["information theory", "entropy", "entropy"],
      canonical_theorems_or_laws: ["Shannon entropy"],
      classic_and_modern_references: ["Shannon 1948"],
      verified_urls: ["https://en.wikipedia.org/wiki/Entropy_(information_theory)"],
    }),
    validEntry({
      topic: "Graph theory",
      key_concepts: ["vertices", "edges"],
      canonical_theorems_or_laws: ["Euler characteristic"],
      classic_and_modern_references: ["Euler 1736"],
      verified_urls: ["https://en.wikipedia.org/wiki/Graph_theory"],
    }),
  ]);
  const out = join(tempDir("kpack-bm25-out-"), "index.sqlite");
  packs.buildKnowledgePackIndex(dir, out);
  const hits = packs.searchKnowledgePacks(out, { query: "entropy" });
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].topic, "Entropy");
});

test("the index file opens read-only and rejects writes", () => {
  const dir = fixturePackDir();
  const out = join(tempDir("kpack-ro-"), "index.sqlite");
  packs.buildKnowledgePackIndex(dir, out);
  packs.assertReadOnlyIndex(out);
});

test("build validation fails before writing when a pack is invalid", () => {
  const dir = tempDir("kpack-bad-");
  writePack(dir, "mathematics.json", [validEntry({ topic: "" })]);
  const out = join(tempDir("kpack-bad-out-"), "index.sqlite");
  assert.throws(() => packs.buildKnowledgePackIndex(dir, out), /mathematics\.json/u);
});

test("rebuilds are deterministic in logical content", () => {
  const dir = fixturePackDir();
  const out1 = join(tempDir("kpack-det1-"), "index.sqlite");
  const out2 = join(tempDir("kpack-det2-"), "index.sqlite");
  packs.buildKnowledgePackIndex(dir, out1);
  packs.buildKnowledgePackIndex(dir, out2);
  const rows1 = packs.searchKnowledgePacks(out1, { query: "theorem", limit: 10 });
  const rows2 = packs.searchKnowledgePacks(out2, { query: "theorem", limit: 10 });
  assert.deepEqual(rows1, rows2);
});

test("the shipped knowledge-packs/ tree validates and covers all domains", () => {
  const repoPacksDir = join(import.meta.dirname, "..", "..", "knowledge-packs");
  const entries = packs.loadKnowledgePackEntries(repoPacksDir);
  assert.ok(entries.length >= 35, `expected at least 35 curated entries, got ${entries.length}`);
  const covered = new Set(entries.map((e) => e.domain));
  for (const domain of packs.KNOWLEDGE_DOMAINS) {
    assert.ok(covered.has(domain), `missing domain ${domain}`);
  }
  for (const entry of entries) {
    assert.ok(entry.key_concepts.length > 0, entry.topic);
    assert.ok(entry.canonical_theorems_or_laws.length > 0, entry.topic);
    assert.ok(entry.classic_and_modern_references.length > 0, entry.topic);
    assert.ok(entry.verified_urls.length > 0, entry.topic);
  }
});

test("shipped index builds and answers a query per domain offline", () => {
  const repoPacksDir = join(import.meta.dirname, "..", "..", "knowledge-packs");
  const out = join(tempDir("kpack-shipped-"), "index.sqlite");
  const summary = packs.buildKnowledgePackIndex(repoPacksDir, out);
  assert.ok(summary.entries >= 35);
  const hits = packs.searchKnowledgePacks(out, { query: "transformer attention" });
  assert.ok(hits.length >= 1, "machine learning entries must answer a transformer query");
});

test("build-knowledge-packs CLI validates and builds offline", async () => {
  const { execFileSync } = await import("node:child_process");
  const out = join(tempDir("kpack-cli-"), "index.sqlite");
  const stdout = execFileSync(
    process.execPath,
    [
      join(import.meta.dirname, "..", "..", "scripts", "build-knowledge-packs.ts"),
      "--out",
      out,
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.match(stdout, /entries/u);
  const hits = mod!.searchKnowledgePacks(out, { query: "entropy information" });
  assert.ok(hits.length >= 1);
});

test("build-knowledge-packs CLI exits non-zero on invalid input", async () => {
  const { execFileSync } = await import("node:child_process");
  const bad = tempDir("kpack-cli-bad-");
  writePack(bad, "mathematics.json", [validEntry({ topic: "" })]);
  const out = join(tempDir("kpack-cli-bad-out-"), "index.sqlite");
  assert.throws(() =>
    execFileSync(
      process.execPath,
      [
        join(import.meta.dirname, "..", "..", "scripts", "build-knowledge-packs.ts"),
        "--packs-dir",
        bad,
        "--out",
        out,
      ],
      { encoding: "utf8", timeout: 30_000, stdio: "pipe" },
    ),
  );
});

test("searchKnowledgePacks rejects malformed limits and unknown domains explicitly", () => {
  const dir = fixturePackDir();
  const out = join(tempDir("kpack-input-"), "index.sqlite");
  packs.buildKnowledgePackIndex(dir, out);
  assert.throws(
    () => packs.searchKnowledgePacks(out, { query: "theorem", limit: Number.NaN }),
    /limit/u,
  );
  assert.throws(
    () => packs.searchKnowledgePacks(out, { query: "theorem", limit: -1 }),
    /limit/u,
  );
  assert.throws(
    () => packs.searchKnowledgePacks(out, { query: "theorem", domain: "astrology" }),
    /domain/u,
  );
});

test("the repository ships a built read-only FTS5 index so the MCP tool works offline", () => {
  const index = join(import.meta.dirname, "..", "..", "knowledge-packs", "index.sqlite");
  assert.equal(existsSync(index), true, "knowledge-packs/index.sqlite must be built and shipped");
  const hits = packs.searchKnowledgePacks(index, { query: "transformer attention", limit: 2 });
  assert.ok(hits.length >= 1, "the shipped index answers an offline scientific query");
});

test("superbot search_knowledge_packs tool is available to owner, guest_dm and group", async () => {
  const repoRoot = join(import.meta.dirname, "..", "..");
  const out = join(tempDir("kpack-superbot-"), "index.sqlite");
  mod!.buildKnowledgePackIndex(join(repoRoot, "knowledge-packs"), out);
  const { createSuperbotDispatcher } = await import("../../scripts/mcp/superbot-tools.ts");
  for (const role of ["owner", "guest_dm", "group"] as const) {
    const dispatcher = createSuperbotDispatcher({
      env: {
        IVA_SCOPE_ROLE: role,
        IVA_SCOPE_ID: role === "owner" ? "owner" : "dm-123",
        KNOWLEDGE_PACKS_INDEX: out,
        IVA_ROOT: repoRoot,
      },
    });
    const names = dispatcher.listTools().map((t) => t.name);
    assert.ok(names.includes("search_knowledge_packs"), `${role}: ${names.join(",")}`);
    const result = await dispatcher.callTool("search_knowledge_packs", {
      query: "gradient descent optimization",
      limit: 3,
    });
    assert.notEqual(result.isError, true, `${role} call failed`);
    const payload = JSON.parse(result.content[0].text) as { results: unknown[] };
    assert.ok(payload.results.length >= 1, `${role} got no hits`);
  }
});
