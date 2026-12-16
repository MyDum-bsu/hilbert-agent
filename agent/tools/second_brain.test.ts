import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { callSecondBrain, filterGuestSharedPayload } from "./second_brain.ts";
import {
  DEFAULT_OPS_ALERT_COOLDOWN_MS,
  evaluateOpsAlerts,
} from "../lib/ops-alerts.ts";

test("guest and group scopes cannot execute owner-only Second Brain actions", async () => {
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

test("reports explicit diagnostic error when Second Brain MCP endpoint is unreachable", async () => {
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

test("live stdio sb-mcp search returns hits for owner and shared-only for guests", async (t) => {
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

test("filterGuestSharedPayload is strictly fail-closed and strips private/unstructured fields", () => {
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
  const snippet = String(hits[0]?.snippet ?? "");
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
    ["\"/home/alice/Private Folder\"", "\"[path]\""],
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
    const out = String((res.hits as Array<Record<string, unknown>>)[0]?.snippet ?? "");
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

test("ops alerts fire once on ok->crit transition and suppress 30-min spam", () => {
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
