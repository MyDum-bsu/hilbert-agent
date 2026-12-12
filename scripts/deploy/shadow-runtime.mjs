// Loaded only by shadow-check.py in a disposable, credential-free process.
import assert from "node:assert/strict";

assert.equal(process.env.IVA_HEALTH_PROBE, "1");
assert.equal(process.env.PORT, "0");
assert.equal(process.env.TELEGRAM_BOT_TOKEN, undefined);
globalThis.fetch = async () => {
  throw new Error("Network access disabled during rehearsal");
};

const { loadAgentApp } = await import("eve/core/server");
const app = await loadAgentApp(process.cwd());
assert.equal(app.agentConfig.turnScope("channel:telegram", null), null);
for (const name of [
  "query_second_brain",
  "read_second_brain_radar",
  "unified_search",
  "deep_research",
  "build_owner_digest",
  "generate_image",
  "edit_image",
  "send_gif",
  "search_knowledge_packs",
  "deep_scientific_search",
]) {
  assert.ok(app.tools.has(name), `Missing Hilbert tool ${name}`);
}

const { hilbertSoul } = await import("../../agent/lib/hilbert-persona.ts");
assert.match(hilbertSoul(), /Гильберт/u);
const { searchKnowledge } = await import("../../src/hilbert/reference.ts");
const result = await searchKnowledge({ query: "transformer", limit: 1 });
assert.equal(result.executable, false);
assert.equal(result.hits[0]?.domain, "machine_learning_ai");
