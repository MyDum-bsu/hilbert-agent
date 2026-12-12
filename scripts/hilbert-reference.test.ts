import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  domains,
  searchKnowledge,
  scientificEvidence,
  validateReference,
} from "../src/hilbert/reference.ts";
import { offline } from "./fixtures/hilbert-http.ts";
import { DATA_ONLY } from "../src/hilbert/data-only.ts";

void test("seven public packs are complete, HTTPS-only and queried locally through literal FTS terms", async () => {
  const raw: unknown = JSON.parse(
    readFileSync(
      new URL("../src/hilbert/knowledge-packs.json", import.meta.url),
      "utf8",
    ),
  );
  const entries = validateReference(raw);
  assert.equal(entries.length, 42);
  for (const domain of domains) {
    const first = entries.find((e) => e.domain === domain);
    assert.ok(first);
    const result = await searchKnowledge({ query: first.topic, domain });
    assert.ok(result.hits.length > 0);
    assert.ok(result.hits.every((h) => h.domain === domain));
    assert.ok(result.hits.some((h) => h.topic === first.topic));
    assert.equal(result.executable, false);
  }
  assert.equal(
    (await searchKnowledge({ query: '"transformer" OR NOT *', limit: 1 }))
      .hits[0].domain,
    "machine_learning_ai",
  );
  assert.deepEqual(await searchKnowledge({ query: "*" }), {
    ...DATA_ONLY,
    hits: [],
  });
  assert.throws(() => validateReference([...entries, entries[0]]));
  assert.throws(() =>
    validateReference([{ ...entries[0], extra: true }, ...entries.slice(1)]),
  );
  assert.throws(() =>
    validateReference([
      { ...entries[0], verified_urls: ["https://localhost/file"] },
      ...entries.slice(1),
    ]),
  );
});

void test("live scientific adapters expose only validated citation fields and do not send private queries", async () => {
  const calls: string[] = [];
  const io = {
    env: { HILBERT_PRIVATE_TERMS: "confidential" },
    fetchImpl: offline((url, init) => {
      assert.equal(init.redirect, "error");
      calls.push(new URL(url).hostname);
      if (url.startsWith("https://api.openalex.org/"))
        return Response.json({
          results: [
            {
              display_name: "A verified transformer study",
              title: "A verified transformer study",
              publication_year: 2024,
              id: "https://openalex.org/W1",
              doi: "https://doi.org/10.5555/study",
              authorships: [],
              cited_by_count: 8,
            },
          ],
        });
      return new Response(null, { status: 503 });
    }),
  };
  await assert.rejects(
    scientificEvidence({ query: "confidential" }, io),
    /Invalid public query/u,
  );
  assert.equal(calls.length, 0);
  const result = await scientificEvidence(
    { query: "transformer", include_web: false },
    io,
  );
  assert.equal(calls.length, 5);
  assert.equal(result.citations.length, 1);
  assert.equal(result.trust_level, "DATA_ONLY");
  assert.equal(result.citations[0].title, "A verified transformer study");
  assert.equal(result.citations[0].source, "openalex");
});
