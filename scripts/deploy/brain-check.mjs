// Optional integration rehearsal against a reviewed, isolated v4 source tree.
// No production index, inherited MCP endpoint, model or Telegram dependency.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { brainContradictions, queryBrain } from "../../src/hilbert/brain.ts";
import { unifiedSearch } from "../../src/hilbert/search.ts";
import { verifyEvidence } from "../../src/hilbert/verify.ts";

assert.ok(
  process.getuid() && process.argv.length === 3,
  "Run unprivileged with the path to an isolated second-brain source tree",
);
const root = resolve(process.argv[2]);
const load = (name) => import(pathToFileURL(join(root, "src", name)));
// Use synthetic scopes even when the builder has a configured registry.
// Set them before the v4 policy module reads its startup environment.
const project = "hilbert";
process.env.SB_PROJECTS = project + ",comparison";
const { PROJECTS } = await load("memory/policy.mjs");
const { openMemory } = await load("memory/store.mjs");
const { createTools } = await load("agent/tools.mjs");
const { serveHttp } = await load("agent/http.mjs");
const dir = mkdtempSync(join(tmpdir(), "brain-probe-"));
const db = join(dir, "test.sqlite");
const common = {
  layer: "semantic",
  kind: "fact",
  source: "synthetic",
  event_time: "2026-01-01",
};
function seed(scope, records) {
  const writer = openMemory(db, { writable: true, project: scope });
  try {
    writer.ingest(
      records.map((record) => ({ ...common, project: scope, ...record })),
    );
  } finally {
    writer.close();
  }
}

let server, memory;
try {
  seed("shared", [
    { id: "shared1", text: "Synthetic recall glossary", title: "Glossary" },
  ]);
  const other = PROJECTS.find(
    (scope) => !["shared", "all", project].includes(scope),
  );
  assert.ok(other, "v4 test needs an unrelated project");
  seed(other, [
    { id: "unrelated", text: "Synthetic recall excluded", title: "Excluded" },
  ]);
  seed(project, [
    {
      id: "t1",
      text: "Synthetic recall metric Alpha at 30",
      title: "Alpha 30",
      ref: "https://example.org/1",
      claim_key: "hypothesis",
      value: "30",
    },
    {
      id: "t2",
      text: "Synthetic recall metric Alpha at 50",
      title: "Alpha 50",
      claim_key: "hypothesis",
      value: "50",
      edges: [{ relation: "contradicts", to: "t1" }],
    },
  ]);
  memory = openMemory(db, { project });
  // v4 requires an explicit positive port and validates the HTTP Host header.
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  const token = randomBytes(32).toString("hex");
  const file = join(dir, "credential");
  writeFileSync(file, token, { mode: 0o600 });
  server = serveHttp({ tools: createTools(memory, { project }), port, token });
  await once(server, "listening");
  const endpoint = "http://127.0.0.1:" + port + "/mcp";
  const transports = {
    stdio: {
      SECOND_BRAIN_MCP_COMMAND: join(root, "bin/sb-mcp.mjs"),
      SECOND_BRAIN_MCP_DB: db,
    },
    http: { SECOND_BRAIN_MCP_URL: endpoint, SECOND_BRAIN_MCP_TOKEN_FILE: file },
  };
  for (const [name, transport] of Object.entries(transports)) {
    const opened = new Set();
    const closing = [];
    const options = {
      role: "owner",
      env: { ENABLE_SECOND_BRAIN: "1", HOME: dir, ...transport },
      fetchImpl: async (url, init) => {
        assert.equal(String(url), endpoint);
        const signal = init?.signal;
        assert.ok(
          signal instanceof AbortSignal,
          "Missing MCP request deadline",
        );
        const request = fetch(url, { ...init, signal });
        if (init.method === "DELETE") {
          const id = new Headers(init.headers).get("mcp-session-id");
          closing.push(
            request.then(
              (res) => (res.status === 204 ? id : null),
              () => null,
            ),
          );
          return request;
        }
        const response = await request;
        const id = response.headers.get("mcp-session-id");
        if (id) opened.add(id);
        return response;
      },
    };
    const query = "synthetic recall";
    for (const mode of ["fts", "hybrid"]) {
      const before = performance.now();
      const result = await queryBrain({ query, mode }, options);
      assert.ok(result.ok, name + " " + mode + " failed");
      assert.deepEqual(result.data.map((hit) => hit.id).sort(), [
        "shared1",
        "t1",
        "t2",
      ]);
      console.log(name, mode, Math.round(performance.now() - before), "ms");
    }
    const { hits } = await unifiedSearch(
      { query, sources: ["brain"] },
      options,
    );
    const verified = await verifyEvidence(
      hits,
      () => assert.fail("Unexpected network probe"),
      new AbortController().signal,
      () => false,
      options.env,
    );
    assert.equal(verified.length, 3);
    assert.ok(verified.some((row) => row.recordId === "t2" && !row.url));
    assert.ok(verified.every((row) => row.verifiedBy === "index"));
    assert.equal((await brainContradictions(options)).length, 1);
    await new Promise((resolve) => setImmediate(resolve));
    const closed = await Promise.all(closing);
    assert.ok(
      closed.length === opened.size &&
        new Set(closed).size === opened.size &&
        closed.every((id) => opened.has(id)),
      "A v4 HTTP session was not released",
    );
    if (opened.size) console.log("Released", closed.length, "v4 sessions.");
  }
  console.log(
    "Passed both transports, project isolation, local citations and contradiction lookup.",
  );
} finally {
  server?.close();
  memory?.close();
  rmSync(dir, { recursive: true, force: true });
}
