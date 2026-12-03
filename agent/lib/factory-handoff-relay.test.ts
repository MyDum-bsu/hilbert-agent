import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { Readable } from "node:stream";
import test from "node:test";
import type { IvaToolsDispatcher } from "../../scripts/iva-acp-tools-mcp.ts";

type Relay = { url: string; token: string; close(): Promise<void> };
type Start = (callTool: IvaToolsDispatcher["callTool"]) => Promise<Relay>;
const source = new URL("./factory-handoff-relay.ts", import.meta.url);

void test("one turn's capability delegates only prepare and status to its pinned dispatcher", { timeout: 8000 }, async (t) => {
  assert.ok(existsSync(source), "missing planned parent broker: agent/lib/factory-handoff-relay.ts");
  const { startFactoryHandoffRelay: start }: { startFactoryHandoffRelay: Start } = await import(source.href);
  const calls: unknown[] = [];
  const result = { content: [{ type: "text", text: "prepared" }] } as const;
  const secret = "test-only-parent-credential";
  const logs: string[] = [];
  for (const key of ["log", "warn", "error", "info", "debug"] as const) {
    t.mock.method(console, key, (...args: unknown[]) => logs.push(args.join(" ")));
  }
  let fail = false;
  const relay = await start(async (name, args) => {
    calls.push([name, args]);
    if (fail) throw new Error(secret);
    return result;
  });
  t.after(() => relay.close());
  const other = await start(async () => assert.fail("wrong turn's dispatcher"));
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
