import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

const source = new URL("./factory-handoff-relay.ts", import.meta.url);

void test("one turn's capability delegates only prepare and status to its pinned dispatcher", { timeout: 8000 }, async (t) => {
  assert.ok(existsSync(source), "missing planned parent broker: agent/lib/factory-handoff-relay.ts");
  const { startFactoryHandoffRelay: start } = await import("./factory-handoff-relay.ts");
  const calls: unknown[] = [];
  const result = { content: [{ type: "text", text: "prepared" }] } as const;
  const secret = "test-only-parent-credential";
  const logs: string[] = [];
  for (const key of ["log", "warn", "error", "info", "debug"] as const) {
    t.mock.method(console, key, (...args: unknown[]) => logs.push(args.join(" ")));
  }
  let fail = false;
  const relay = await start((name, args) => {
    calls.push([name, args]);
    if (fail) return Promise.reject(new Error(secret));
    return Promise.resolve(result);
  });
  t.after(() => relay.close());
  const other = await start(() => Promise.resolve().then(() => assert.fail("wrong turn's dispatcher")));
  t.after(() => other.close());
  assert.match(relay.url, /^http:\/\/127\.0\.0\.1:[1-9]\d*\/call$/u);
  assert.notEqual(other.url, relay.url);
  assert.ok(relay.token.length >= 32 && relay.token !== other.token, "expected fresh strong capability");

  const post = (body: BodyInit, token: string | null = relay.token, options: RequestInit = {}) => fetch(relay.url, {
    method: "POST", headers: { "content-type": "application/json", ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
    body, redirect: "error", signal: AbortSignal.timeout(1500), ...options,
  });
  const prepare = { name: "prepare_factory_handoff", arguments: { title: "Refresh", brief: "Document the fields." } };
  const status = { name: "read_factory_status", arguments: {} };
  for (const request of [prepare, status]) {
    const response = await post(JSON.stringify(request));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), result);
  }
  assert.deepEqual(calls, [prepare, status].map(r => [r.name, r.arguments]));

  const rejected = async (response: Response) => {
    assert.ok(response.status >= 400 && response.status < 500, `expected client rejection, got ${response.status}`);
    assert.ok(!(await response.text()).includes(relay.token), "reflected relay capability");
  };
  for (const token of [null, other.token]) await rejected(await post(JSON.stringify(status), token));
  for (const body of ["{", "null", "[]", ...[
    { name: "read_factory_status" }, { ...status, arguments: [] },
    { ...status, env: { IVA_CHAT_ID: "999" } },
    { ...prepare, name: "deliver_confirmed_handoff" }, { ...status, name: "toString" },
  ].map(v => JSON.stringify(v))]) await rejected(await post(body));

  // Valid JSON, no Content-Length: the limit must apply to bytes actually read.
  const chunks = Readable.from(['{"name":"prepare_factory_handoff","arguments":{"title":"x","brief":"', "x".repeat(65536), '"}}'].map(s => Buffer.from(s)));
  const streamed = { duplex: "half" } as RequestInit;
  await rejected(await post(Readable.toWeb(chunks) as ReadableStream<Uint8Array>, relay.token, streamed));
  assert.equal(calls.length, 2, "a rejected request reached the dispatcher");

  fail = true;
  const response = await post(JSON.stringify(status));
  assert.ok(response.status >= 500);
  const diagnostics = [await response.text(), ...logs].join("\n");
  for (const sensitive of [secret, relay.token]) assert.ok(!diagnostics.includes(sensitive), "credential in error diagnostics");

  await relay.close();
  const socket = connect(Number(new URL(relay.url).port), "127.0.0.1");
  try {
    await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" });
  } finally {
    socket.destroy();
  }
});

void test("relay and direct stage accept a 64 KiB prepare envelope but not one byte more", async (t) => {
  const { startFactoryHandoffRelay } = await import("./factory-handoff-relay.ts");
  const { stageHandoff } = await import("./factory-handoff.ts");
  const dir = await mkdtemp(join(tmpdir(), "factory-handoff-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const relay = await startFactoryHandoffRelay(() => Promise.resolve({ content: [{ type: "text", text: "ok" }] }));
  t.after(() => relay.close());

  const draft = {
    target_topic: "CTO", kind: "idea", title: "Note", summary: "",
    body: "界".repeat(16_384), source_refs: Array.from({ length: 10 }, () => "界".repeat(512)),
  };
  const envelope = () => JSON.stringify({ name: "prepare_factory_handoff", arguments: draft });
  const post = () => fetch(relay.url, {
    method: "POST", headers: { authorization: `Bearer ${relay.token}`, "content-type": "application/json" }, body: envelope(),
  });
  draft.summary = "x".repeat(64 * 1024 - Buffer.byteLength(envelope()));
  assert.equal((await post()).status, 200);
  assert.deepEqual((await stageHandoff(dir, draft)).draft, draft);

  draft.summary += "x";
  assert.equal((await post()).status, 413);
  await assert.rejects(stageHandoff(dir, draft), /Invalid handoff draft/u);
});

void test("relay admits exactly the shared owner factory tool allowlist", async (t) => {
  const { OWNER_FACTORY_TOOL_NAMES, startFactoryHandoffRelay } = await import("./factory-handoff-relay.ts");
  assert.ok(Array.isArray(OWNER_FACTORY_TOOL_NAMES), "shared owner factory allowlist is missing");
  assert.deepEqual([...OWNER_FACTORY_TOOL_NAMES], [
    "prepare_factory_handoff",
    "read_factory_status",
    "factory_enqueue_draft",
    "factory_prioritize",
    "factory_pause_slot",
    "factory_unblock_slot",
  ]);
  const calls: string[] = [];
  const relay = await startFactoryHandoffRelay((name) => {
    calls.push(name);
    return Promise.resolve({ content: [{ type: "text", text: "ok" }] });
  });
  t.after(() => relay.close());
  const post = (name: string) => fetch(relay.url, {
    method: "POST",
    headers: { authorization: `Bearer ${relay.token}`, "content-type": "application/json" },
    body: JSON.stringify({ name, arguments: {} }),
    redirect: "error",
  });
  for (const name of [...OWNER_FACTORY_TOOL_NAMES] as string[]) assert.equal((await post(name)).status, 200, name);
  assert.deepEqual(calls, [...OWNER_FACTORY_TOOL_NAMES]);
  for (const name of ["factory_delete_slot", "factory_enqueue_draft_ssh", "read_factory_status_extra", "constructor"]) {
    const response = await post(name);
    assert.equal(response.status, 400, name);
    await response.body?.cancel();
  }
  assert.deepEqual(calls, [...OWNER_FACTORY_TOOL_NAMES], "a lookalike tool reached the parent dispatcher");
});

void test("relay per-turn allowlist admits build_owner_digest only for pinned owner DMs and fails closed by default or on factory-group allowlists", async (t) => {
  const relayMod = (await import("./factory-handoff-relay.ts")) as Record<string, unknown>;
  const ownerDmTools = relayMod.OWNER_DM_RELAY_TOOL_NAMES as readonly string[] | undefined;
  assert.ok(
    Array.isArray(ownerDmTools) && ownerDmTools.includes("build_owner_digest"),
    "factory-handoff-relay.ts must export OWNER_DM_RELAY_TOOL_NAMES including build_owner_digest",
  );
  const { OWNER_FACTORY_TOOL_NAMES, startFactoryHandoffRelay } = await import("./factory-handoff-relay.ts");
  assert.equal(
    (OWNER_FACTORY_TOOL_NAMES as readonly string[]).includes("build_owner_digest"),
    false,
    "OWNER_FACTORY_TOOL_NAMES must stay factory-only so factory-group relays reject build_owner_digest",
  );

  // Default relay (no options) must reject build_owner_digest with 400.
  const defaultCalls: string[] = [];
  const defaultRelay = await startFactoryHandoffRelay((name) => {
    defaultCalls.push(name);
    return Promise.resolve({ content: [{ type: "text", text: "ok" }] });
  });
  t.after(() => defaultRelay.close());
  const postTo = (relay: { readonly url: string; readonly token: string }, name: string, args: Record<string, unknown> = {}) =>
    fetch(relay.url, {
      method: "POST",
      headers: { authorization: `Bearer ${relay.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name, arguments: args }),
      redirect: "error",
    });

  const defaultDigestRes = await postTo(defaultRelay, "build_owner_digest");
  assert.equal(defaultDigestRes.status, 400, "default relay must reject build_owner_digest");
  await defaultDigestRes.body?.cancel();
  assert.deepEqual(defaultCalls, []);

  // Explicit owner-DM allowlist admits build_owner_digest and factory tools, rejecting everything else.
  const startWithOpts = relayMod.startFactoryHandoffRelay as (
    callTool: (name: string, args: unknown) => Promise<unknown>,
    options?: { readonly allowedTools?: Iterable<string> },
  ) => Promise<{ readonly url: string; readonly token: string; close(): Promise<void> }>;

  const dmCalls: Array<[string, unknown]> = [];
  const dmRelay = await startWithOpts(
    (name, args) => {
      dmCalls.push([name, args]);
      return Promise.resolve({ content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }] });
    },
    { allowedTools: ownerDmTools },
  );
  t.after(() => dmRelay.close());

  const dmDigestRes = await postTo(dmRelay, "build_owner_digest", { blocks: ["posts"] });
  assert.equal(dmDigestRes.status, 200, "owner-DM relay must admit build_owner_digest");
  assert.deepEqual(await dmDigestRes.json(), {
    content: [{ type: "text", text: JSON.stringify({ ok: true, tool: "build_owner_digest" }) }],
  });
  const dmStatusRes = await postTo(dmRelay, "read_factory_status");
  assert.equal(dmStatusRes.status, 200);
  await dmStatusRes.body?.cancel();
  for (const denied of ["build_owner_digest_extra", "watchlist_add", "send_file", "constructor"]) {
    const res = await postTo(dmRelay, denied);
    assert.equal(res.status, 400, `owner-DM relay must reject ${denied}`);
    await res.body?.cancel();
  }
  assert.deepEqual(dmCalls, [
    ["build_owner_digest", { blocks: ["posts"] }],
    ["read_factory_status", {}],
  ]);

  // Explicit factory-group allowlist admits factory tools and rejects build_owner_digest.
  const groupCalls: string[] = [];
  const groupRelay = await startWithOpts(
    (name) => {
      groupCalls.push(name);
      return Promise.resolve({ content: [{ type: "text", text: "ok" }] });
    },
    { allowedTools: OWNER_FACTORY_TOOL_NAMES },
  );
  t.after(() => groupRelay.close());
  const groupDigestRes = await postTo(groupRelay, "build_owner_digest");
  assert.equal(groupDigestRes.status, 400, "factory-group relay must reject build_owner_digest");
  await groupDigestRes.body?.cancel();
  const groupStatusRes = await postTo(groupRelay, "read_factory_status");
  assert.equal(groupStatusRes.status, 200);
  await groupStatusRes.body?.cancel();
  assert.deepEqual(groupCalls, ["read_factory_status"]);

  // Unknown tool names in allowedTools fail closed explicitly.
  await assert.rejects(
    () => startWithOpts(() => Promise.resolve({}), { allowedTools: ["send_file"] }),
    /unsupported|allowed|relay/iu,
  );
});
