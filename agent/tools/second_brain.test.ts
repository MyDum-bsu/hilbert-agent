import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { extractToolResultMeta } from "eve/core/tool-broker";
import secondBrainConnection from "../connections/second-brain.ts";
import { callSecondBrain, filterGuestSharedPayload } from "./second_brain.ts";
import {
  DEFAULT_OPS_ALERT_COOLDOWN_MS,
  evaluateOpsAlerts,
} from "../lib/ops-alerts.ts";

void test("Hilbert disables the raw Second Brain connection even with an MCP URL", async (t) => {
  t.mock.property(process, "env", {
    ...process.env,
    SECOND_BRAIN_MCP_URL: "http://localhost/mcp",
    HILBERT_ENABLED: "1",
  });
  const reason = secondBrainConnection.unconfiguredReason!;
  assert.match(String(await reason()), /built-in second_brain/u);
  process.env.HILBERT_ENABLED = "0";
  assert.equal(await reason(), null);
  delete process.env.SECOND_BRAIN_MCP_URL;
  assert.match(String(await reason()), /SECOND_BRAIN_MCP_URL not set/u);
});

void test("guest and group scopes cannot execute owner-only Second Brain actions", async () => {
  for (const action of ["ask", "timeline", "contradictions", "cite", "stats"] as const) {
    const res = await callSecondBrain(
      { action, query: "test" },
      { isGuestOrGroup: true, env: {} },
    );
    assert.equal(res.ok, false);
    assert.equal(res.trust_level, "DATA_ONLY");
    assert.equal(res.executable, false);
    assert.match(String(res.error), /owner-only/i);
  }
});

void test("reports explicit diagnostic error when Second Brain MCP endpoint is unreachable", async () => {
  const res = await callSecondBrain(
    { action: "search", query: "test" },
    {
      isGuestOrGroup: false,
      env: { SECOND_BRAIN_MCP_URL: "http://127.0.0.1:1/mcp" },
    },
  );
  assert.equal(res.ok, false);
  assert.match(String(res.error), /Second Brain MCP failed/i);
  assert.ok(typeof res.hint === "string" && res.hint.includes("127.0.0.1:1"));
});

void test("live stdio sb-mcp search returns hits for owner and shared-only for guests", async (t) => {
  const localSb = join(homedir(), "projects", "personal-intel", "bin", "sb-mcp.mjs");
  if (!existsSync(localSb)) {
    t.skip("local sb-mcp.mjs not installed");
    return;
  }
  const ownerRes = await callSecondBrain(
    { action: "search", query: "Паша Злой", limit: 3 },
    {
      isGuestOrGroup: false,
      env: { ...process.env, SECOND_BRAIN_MCP_URL: "", SECOND_BRAIN_MCP_COMMAND: localSb },
    },
  );
  assert.equal(ownerRes.ok, true, JSON.stringify(ownerRes));
  assert.equal(ownerRes.transport, "stdio");
  assert.equal(ownerRes.trust_level, "DATA_ONLY");
  const data = ownerRes.data as { hits?: unknown[] };
  assert.ok(Array.isArray(data.hits) && data.hits.length > 0, "expected real Second Brain hits");

  const guestRes = await callSecondBrain(
    { action: "search", query: "Осинара", limit: 2 },
    {
      isGuestOrGroup: true,
      env: { ...process.env, SECOND_BRAIN_MCP_URL: "", SECOND_BRAIN_MCP_COMMAND: localSb },
    },
  );
  assert.equal(guestRes.ok, true, JSON.stringify(guestRes));
  assert.equal(guestRes.project, "shared");
});

void test("filterGuestSharedPayload is strictly fail-closed and strips private/unstructured fields", () => {
  // Unstructured text or missing hits array -> fail closed
  const textDrop = filterGuestSharedPayload({ text: "secret /home/owner/private.md" });
  assert.deepEqual(textDrop.hits, []);
  assert.equal(textDrop.count, 0);

  // Mixed hits: missing project and private project are dropped; paths/URLs redacted; unknown keys stripped
  const filtered = filterGuestSharedPayload({
    debug_path: "/home/mydum/secret",
    hits: [
      { title: "No project", snippet: "must drop" },
      { project: "personal", title: "Private", snippet: "owner secret" },
      {
        project: "shared",
        title: "Public note",
        snippet: [
          "See _https://example.org?token=TEST_,",
          "https://example.org/O'Neil?token=TEST2,",
          "https://example.org/a(b)?token=TEST3,",
          "path=/home/alice/private.txt,",
          "/home/Иван(1)/private.txt,",
          "/data/Alice Smith/private.txt,",
          "/home/alice/Private Notes.txt,",
          "C:\\Users\\Alice Smith\\private.txt,",
          "C:\\Users\\me\\docs",
        ].join(" "),
        file_path: "/home/owner/vault/a.md",
        extra_secret: "should not appear",
        score: 0.91,
      },
    ],
  });
  const hits = filtered.hits as Array<Record<string, unknown>>;
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.project, "shared");
  assert.equal(hits[0]?.title, "Public note");
  assert.equal(hits[0]?.file_path, undefined);
  assert.equal(hits[0]?.extra_secret, undefined);
  const snippet = hits[0]?.snippet as string;
  for (const forbidden of [
    "example.org",
    "O'Neil",
    "token=TEST",
    "alice",
    "Alice",
    "Smith",
    "Private",
    "Notes.txt",
    "private.txt",
    "Иван",
    "Users",
  ]) {
    assert.equal(snippet.includes(forbidden), false, `leaked ${forbidden} in: ${snippet}`);
  }
  assert.equal(filtered.debug_path, undefined);

  // Exact-output regression matrix: verifies BOTH zero leaks AND preservation of ordinary prose
  const exactCases: Array<[string, string]> = [
    ["_https://example.org?token=TEST_", "_[url]"],
    ["See _https://example.org/O'Neil?token=TEST_", "See _[url]"],
    ["/data/Alice Smith/private.txt", "[path]"],
    ["/home/alice/Private Notes.txt and ok", "[path] and ok"],
    ["C:\\Users\\Alice Smith\\Private Notes.txt", "[path]"],
    ["C:\\Private Notes.txt", "[path]"],
    ['"/home/alice/Private Folder"', '"[path]"'],
    ["/data/report.v1.private.txt", "[path]"],
    ["C:\\Users\\Alice\\report.v1.private.txt", "[path]"],
    ["/data/John Paul Van Smith/private.txt", "[path]"],
    ["C:\\Users\\John Paul Van Smith\\private.txt", "[path]"],
    ["/data/John Paul Van Smith.txt", "[path]"],
    ["/data/Acme.Inc Smith/private.txt", "[path]"],
    ["/data/John.Smith Payroll.pdf", "[path]"],
    ["/data/Alice/private/", "[path]"],
    ["C:\\Users\\John.Smith Payroll\\private.txt", "[path]"],
    ["/data/Private Archive.001", "[path]"],
    ["/data/Payroll for Alice.pdf", "[path]"],
    ["/data/Отчёт для Ивана.pdf", "[path]"],
    ["/data/a.txt is v1.2 today", "[path] is v1.2 today"],
    ["/data/noext is v1.2 today", "[path] is v1.2 today"],
    ["See /data/report.v1.private.txt.", "See [path]."],
    ["/data/a.txt and keep this text /data/b.txt", "[path] and keep this text [path]"],
    ["Use /help to see commands or /start to begin.", "Use /help to see commands or /start to begin."],
    ["Обычный текст про LLM/RAG и 10/20", "Обычный текст про LLM/RAG и 10/20"],
  ];
  for (const [raw, expected] of exactCases) {
    const res = filterGuestSharedPayload({ hits: [{ project: "shared", snippet: raw }] });
    const out = (res.hits as { snippet: string }[])[0]?.snippet;
    assert.equal(out, expected, `unexpected sanitization for: ${raw}`);
  }

  // Linearity check across 4k / 8k / 16k punctuation runs: O(n) median stays well under 15ms
  const medianMs = (n: number): number => {
    const snippet = `/data/${",".repeat(n)}x`;
    const samples: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      const t0 = performance.now();
      const res = filterGuestSharedPayload({ hits: [{ project: "shared", snippet }] });
      samples.push(performance.now() - t0);
      assert.equal((res.hits as Array<Record<string, unknown>>)[0]?.snippet, "[path]");
    }
    samples.sort((a, b) => a - b);
    return samples[3];
  };
  const m4k = medianMs(4_000);
  const m8k = medianMs(8_000);
  const m16k = medianMs(16_000);
  assert.ok(m4k < 15 && m8k < 15 && m16k < 15, `expected linear <15ms median, got 4k=${m4k} 8k=${m8k} 16k=${m16k}`);
});

void test("ops alerts fire once on ok->crit transition and suppress 30-min spam", () => {
  const t0 = 1_700_000_000_000;
  const sig = { key: "mem:cloud-hub", severity: "crit" as const, summary: "RAM 95%" };

  const first = evaluateOpsAlerts({
    state: { version: 1, mutedUntilMs: 0, entries: {} },
    signals: [sig],
    nowMs: t0,
  });
  assert.equal(first.toSend.length, 1);

  // 30 minutes later: MUST stay silent!
  const after30m = evaluateOpsAlerts({
    state: first.nextState,
    signals: [sig],
    nowMs: t0 + 30 * 60_000,
  });
  assert.equal(after30m.toSend.length, 0);

  // 6 hours later: allowed again if still crit
  const after6h = evaluateOpsAlerts({
    state: after30m.nextState,
    signals: [sig],
    nowMs: t0 + DEFAULT_OPS_ALERT_COOLDOWN_MS,
  });
  assert.equal(after6h.toSend.length, 1);

  // Muted: silent
  const muted = evaluateOpsAlerts({
    state: { ...after6h.nextState, mutedUntilMs: t0 + 24 * 60 * 60_000 },
    signals: [{ key: "mem:cloud-brain", severity: "crit", summary: "RAM 96%" }],
    nowMs: t0 + DEFAULT_OPS_ALERT_COOLDOWN_MS + 60_000,
  });
  assert.equal(muted.toSend.length, 0);
});

function mockHttpMcp(t: TestContext, reply: Record<string, unknown>) {
  const dir = mkdtempSync("/tmp/hilbert-sb-");
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(dir + "/token", "read-only");
  const env = {
    HILBERT_SANDBOX_SCOPED_AUTH: "1",
    SECOND_BRAIN_MCP_URL: "http://localhost/mcp",
    SECOND_BRAIN_MCP_TOKEN: "polluted",
    SECOND_BRAIN_MCP_TOKEN_FILE: dir + "/token",
  };
  const args: Record<string, unknown>[] = [];
  globalThis.fetch = (_url, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer read-only");
    const req = JSON.parse(init?.body as string) as {
      id: number;
      method: string;
      params: { arguments: Record<string, unknown> };
    };
    const result = (data: unknown) =>
      Promise.resolve(Response.json({ jsonrpc: "2.0", id: req.id, result: data }));
    if (req.method === "initialize")
      return result({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "test", version: "1" },
      });
    if (req.method === "tools/list")
      return result({
        tools: ["search", "timeline", "contradictions"].map((name) => ({
          name: "sb_" + name,
          inputSchema: {
            type: "object",
            properties: { entity: {}, limit: {}, project: {}, query: {} },
          },
        })),
      });
    if (req.method === "tools/call") {
      args.push(req.params.arguments);
      return result(reply);
    }
    return Promise.resolve(new Response(null, { status: 202 }));
  };
  return { env, args };
}

void test("large Second Brain digests fit inline without changing broker hit counts", async (t) => {
  const text = 'Данные "🧠"\n'.repeat(1_000);
  const hits = Array.from({ length: 15 }, (_, i) => ({
    id: String(i),
    ref: `https://example.org/${i}`,
    text,
    search_context: text,
    entities: [{ name: text }],
  }));
  const { env } = mockHttpMcp(t, {
    content: [],
    structuredContent: { hits, related: [{ text }] },
  });
  const result = await callSecondBrain(
    { action: "search", query: "digest", mode: "deep", limit: hits.length },
    { env, isGuestOrGroup: false },
  );
  assert.equal(result.ok, true);
  const bytes = Buffer.byteLength(JSON.stringify(result));
  assert.ok(bytes <= 10 * 1024, `expected inline output, got ${bytes} bytes`);
  assert.equal(result.truncated, true);
  const data = result.data as { hits: typeof hits };
  assert.equal(data.hits.length, hits.length);
  assert.equal(extractToolResultMeta("second_brain", result).hitsCount, hits.length);
  for (const [index, hit] of data.hits.entries()) {
    assert.equal(hit.id, hits[index].id);
    assert.equal(hit.ref, hits[index].ref);
    assert.ok(hit.text.length > 0 && hit.text.length <= 500);
    assert.ok((hit.search_context?.length ?? 0) <= 500);
  }
});

void test("oversized MCP text and errors stay bounded and preserve their status", async (t) => {
  const text = "🧠".repeat(6_000);
  const reply = { isError: false, content: [{ type: "text", text }] };
  const { env } = mockHttpMcp(t, reply);
  const search = () =>
    callSecondBrain(
      { action: "search", query: "digest", project: "shared" },
      { env, isGuestOrGroup: false },
    );
  const result = await search();
  assert.equal(result.ok, true);
  assert.equal(result.project, "shared");
  assert.equal(result.tool, "sb_search");
  assert.equal(result.transport, "http");
  assert.match((result.data as { text: string }).text, /^🧠/u);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 10 * 1024);

  t.mock.method(console, "error", () => undefined);
  reply.isError = true;
  const failure = await search();
  assert.equal(failure.ok, false);
  assert.equal(failure.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(failure)) <= 10 * 1024);
});

void test("HTTP MCP validates entity and limits and separates empty shared hits from missing project", async (t) => {
  const data: { hits: unknown[] } = { hits: [] };
  const { env, args } = mockHttpMcp(t, { content: [], structuredContent: data });
  const owner = { env, isGuestOrGroup: false };
  for (const action of ["timeline", "contradictions"] as const) {
    const entity = "a".repeat(256);
    for (const invalid of ["", entity + "b"])
      assert.equal(
        (await callSecondBrain({ action, entity: invalid }, owner)).error,
        "invalid_entity",
      );
    assert.equal((await callSecondBrain({ action, entity, limit: 10 }, owner)).ok, true);
    assert.equal(args.at(-1)?.entity, entity);
    assert.equal(args.at(-1)?.limit, 10);
  }
  assert.equal(
    (await callSecondBrain({ action: "contradictions", entity: "a", limit: 11 }, owner)).error,
    "invalid_limit",
  );
  const search = () =>
    callSecondBrain({ action: "search", query: "query" }, { env, isGuestOrGroup: true });
  const empty = await search();
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.data, { hits: [], count: 0 });
  data.hits = [{ title: "missing" }];
  assert.equal((await search()).error, "guest_payload_missing_project");
  data.hits = [
    { title: "private", project: "owner" },
    { title: "public", project: "shared" },
  ];
  const shared = await search();
  assert.equal(args.at(-1)?.project, "shared");
  assert.deepEqual(shared.data, { hits: [{ title: "public", project: "shared" }], count: 1 });
});
