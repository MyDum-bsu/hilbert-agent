import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeHqLiaison } from "./hq_liaison.ts";

test("hq_liaison denies guests, stages brief, requires owner_confirmed, and dispatches to hq-relay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hilbert-hq-test-"));
  const env: NodeJS.ProcessEnv = {
    ASSISTANT_DATA_DIR: dir,
    HQ_RELAY_URL: "http://127.0.0.1:18742",
    HQ_RELAY_TOKEN: "tok-test",
  };
  try {
    const guestDenied = await executeHqLiaison(
      { action: "status" },
      { isOwner: false, env },
    );
    assert.equal(guestDenied.ok, false);

    const prepared = await executeHqLiaison(
      {
        action: "prepare_brief",
        target: "cto",
        kind: "cto_brief",
        title: "Add vector index benchmark",
        summary: "Benchmark hybrid vs FTS latency on cloud-worker",
        body: "Discussed in voice note; need benchmark before next release.",
      },
      { isOwner: true, env },
    );
    assert.equal(prepared.ok, true);
    const token = String(prepared.draft_token);
    assert.match(token, /^hf_[0-9a-f]{32}$/u);

    // Unconfirmed send must fail closed
    const unconfirmed = await executeHqLiaison(
      { action: "send_brief", draft_token: token, owner_confirmed: false },
      { isOwner: true, env },
    );
    assert.equal(unconfirmed.ok, false);

    // Confirmed send dispatches cleanly
    let receivedBody: Record<string, unknown> | null = null;
    const sent = await executeHqLiaison(
      { action: "send_brief", draft_token: token, owner_confirmed: true },
      {
        isOwner: true,
        env,
        fetchImpl: async (_url, init) => {
          receivedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(
            JSON.stringify({ ok: true, handoff: { idempotency_key: token, target: "cto" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
    assert.equal(sent.ok, true);
    assert.equal(receivedBody?.["owner_confirmed"], true);
    assert.equal(receivedBody?.["target"], "cto");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
