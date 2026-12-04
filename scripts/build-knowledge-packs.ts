// Offline CLI: validate the curated knowledge-packs/*.json tree and build the
// read-only FTS5 index (node:sqlite, BM25) consumed by the search_knowledge_packs
// MCP tool. Deterministic: same pack bytes → same logical index content.
//
// Usage:
//   node scripts/build-knowledge-packs.ts [--packs-dir DIR] [--out FILE]
//
// Defaults: --packs-dir knowledge-packs --out knowledge-packs/index.sqlite
// Exits non-zero with the offending file named when validation fails.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildKnowledgePackIndex,
  loadKnowledgePackEntries,
} from "../agent/lib/knowledge-packs.ts";

function parseArgs(argv: readonly string[]): { packsDir: string; out: string } {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  let packsDir = resolve(root, "knowledge-packs");
  let out = resolve(root, "knowledge-packs", "index.sqlite");
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--packs-dir" && argv[i + 1]) {
      packsDir = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--out" && argv[i + 1]) {
      out = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/build-knowledge-packs.ts [--packs-dir DIR] [--out FILE]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { packsDir, out };
}

export function main(argv: readonly string[] = process.argv.slice(2)): void {
  const { packsDir, out } = parseArgs(argv);
  // Validation runs first and throws before a single byte is written.
  const validated = loadKnowledgePackEntries(packsDir);
  const summary = buildKnowledgePackIndex(packsDir, out);
  const domains = new Set(validated.map((entry) => entry.domain));
  console.log(
    `knowledge-packs: validated ${summary.entries} entries across ${summary.domains} domains (${[...domains].sort().join(", ")})`,
  );
  console.log(`knowledge-packs: index written to ${out} (read-only FTS5)`);
}

try {
  main();
} catch (error) {
  console.error(`build-knowledge-packs failed: ${(error as Error).message}`);
  process.exit(1);
}
