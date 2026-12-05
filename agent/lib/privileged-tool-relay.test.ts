import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startPrivilegedToolRelay } from "./privileged-tool-relay.ts";
import { createSuperbotDispatcher, loadSuperbotEnv } from "../../scripts/mcp/superbot-tools.ts";
import { createIvaToolsDispatcher, loadIvaDotEnv } from "../../scripts/iva-acp-tools-mcp.ts";
import { sendFile } from "../tools/send_file.ts";

void test("privileged tool relay enforces allowlist, capability token, size bounds and zero credential leakage", { timeout: 8000 }, async (t) => {
  const calls: unknown[] = [];
  const secret = "super-secret-gemini-key-value";
  const result = { content: [{ type: "text", text: JSON.stringify({ ok: true, message_id: 77 }) }] };
  let fail = false;
  const relay = await startPrivilegedToolRelay(
    new Set(["generate_image", "send_file"]),
    (name, args) => {
      calls.push([name, args]);
      if (fail) return Promise.reject(new Error(`upstream failed with ${secret}`));
      return Promise.resolve(result);
    },
  );
  t.after(() => relay.close());

  const post = (body: string, token: string | null = relay.token) =>
    fetch(relay.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    });

  const okRes = await post(JSON.stringify({ name: "generate_image", arguments: { prompt: "hilbert hotel" } }));
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), result);

  // Unlisted tools, prototype keys, wrong tokens, and extra envelope keys must all reject cleanly.
  for (const bad of [
    JSON.stringify({ name: "prepare_factory_handoff", arguments: {} }),
    JSON.stringify({ name: "toString", arguments: {} }),
    JSON.stringify({ name: "generate_image", arguments: {}, chat_id: "999" }),
    JSON.stringify({ name: "generate_image", arguments: [] }),
  ]) {
    const r = await post(bad);
    assert.equal(r.status, 400);
  }
  assert.equal((await post(JSON.stringify({ name: "generate_image", arguments: {} }), null)).status, 403);
  assert.equal((await post(JSON.stringify({ name: "generate_image", arguments: {} }), "00".repeat(32))).status, 403);
  assert.equal(calls.length, 1);

  fail = true;
  const errRes = await post(JSON.stringify({ name: "send_file", arguments: { path: "a.png" } }));
  assert.equal(errRes.status, 502);
  const bodyText = await errRes.text();
  assert.ok(!bodyText.includes(secret) && !bodyText.includes(relay.token));

  await relay.close();
  const sock = connect(Number(new URL(relay.url).port), "127.0.0.1");
  try {
    await assert.rejects(once(sock, "connect"), { code: "ECONNREFUSED" });
  } finally {
    sock.destroy();
  }
});

void test("superbot-tools media relay forwards generate_image & owner query_second_brain without local fallback and blocks env injection", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "media-relay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, ".env");
  const relayUrl = "http://127.0.0.1:41234/call";
  const nonce = "ab".repeat(32);
  writeFileSync(envFile, `IVA_MEDIA_RELAY_URL=${relayUrl}\nIVA_MEDIA_RELAY_TOKEN=${nonce}\nIVA_TOOL_RELAY_URL=${relayUrl}\nIVA_TOOL_RELAY_TOKEN=${nonce}\n`);

  const targetEnv: NodeJS.ProcessEnv = { IVA_ENV_FILE: envFile };
  loadSuperbotEnv(dir, targetEnv);
  assert.equal(targetEnv.IVA_MEDIA_RELAY_URL, undefined);
  assert.equal(targetEnv.IVA_MEDIA_RELAY_TOKEN, undefined);
  assert.equal(targetEnv.IVA_TOOL_RELAY_URL, undefined);
  assert.equal(targetEnv.IVA_TOOL_RELAY_TOKEN, undefined);

  const ivaTargetEnv: NodeJS.ProcessEnv = { IVA_ENV_FILE: envFile };
  loadIvaDotEnv(dir, ivaTargetEnv);
  assert.equal(ivaTargetEnv.IVA_TOOL_RELAY_URL, undefined);
  assert.equal(ivaTargetEnv.IVA_TOOL_RELAY_TOKEN, undefined);

  const requests: Request[] = [];
  const fakeOk = { content: [{ type: "text", text: JSON.stringify({ ok: true, message_id: 99 }) }] };
  const dispatcher = createSuperbotDispatcher({
    env: {
      IVA_SCOPE_ROLE: "owner",
      IVA_SCOPE_ID: "owner",
      IVA_SCOPE_VAULT: dir,
      ASSISTANT_VAULT_DIR: dir,
      IVA_CHAT_ID: "701",
      IVA_USER_ID: "701",
      ENABLE_SECOND_BRAIN: "1",
      IVA_MEDIA_RELAY_URL: relayUrl,
      IVA_MEDIA_RELAY_TOKEN: nonce,
    },
    fetchImpl: (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(Response.json(fakeOk));
    },
  });

  // In relayed Landlock mode, owner gets query_second_brain without dead read_second_brain_radar.
  const toolNames = dispatcher.listTools().map((tool) => tool.name);
  assert.ok(toolNames.includes("query_second_brain"));
  assert.ok(!toolNames.includes("read_second_brain_radar"));

  for (const [name, args] of [
    ["generate_image", { prompt: "chalkboard theorem" }],
    ["query_second_brain", { query: "RLVR" }],
    ["react_emoji", { emoji: "🔥" }],
  ] as const) {
    assert.deepEqual(await dispatcher.callTool(name, args), fakeOk);
  }
  assert.equal(requests.length, 3);
  for (const req of requests) {
    assert.equal(req.url, relayUrl);
    assert.equal(req.headers.get("authorization"), `Bearer ${nonce}`);
  }

  // Guest scope cannot call owner-only send_gif even when media relay is configured.
  const guestRequests: Request[] = [];
  const guestDispatcher = createSuperbotDispatcher({
    env: {
      IVA_SCOPE_ROLE: "guest_dm",
      IVA_SCOPE_ID: "dm-42",
      IVA_SCOPE_VAULT: dir,
      ASSISTANT_VAULT_DIR: dir,
      IVA_CHAT_ID: "42",
      IVA_USER_ID: "42",
      IVA_MEDIA_RELAY_URL: relayUrl,
      IVA_MEDIA_RELAY_TOKEN: nonce,
    },
    fetchImpl: (input, init) => {
      guestRequests.push(new Request(input, init));
      return Promise.resolve(Response.json(fakeOk));
    },
  });
  const denied = await guestDispatcher.callTool("send_gif", { query: "applause" });
  assert.equal(denied.isError, true);
  assert.equal(JSON.parse(denied.content[0].text).error, "owner_only_tool");
  assert.equal(guestRequests.length, 0);
});

void test("iva-tools send_file relays to parent and parent enforces strict vault-only containment", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sendfile-relay-"));
  const vault = join(dir, "vault");
  const outside = join(dir, "outside.txt");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { mkdirSync } = await import("node:fs");
  mkdirSync(vault, { recursive: true });
  const inside = join(vault, "diagram.png");
  writeFileSync(inside, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  writeFileSync(outside, "top-secret-outside-vault");

  const relay = await startPrivilegedToolRelay(new Set(["send_file"]), async (_name, rawArgs) => {
    const args = rawArgs as { path: string; caption?: string; as?: "document" };
    const answer = await sendFile(args, { id: "701", threadId: null }, {
      allowedRootsOverride: [vault],
      vaultRootOverride: vault,
      tokenOverride: "12345:fake-token",
    });
    return {
      content: [{ type: "text", text: JSON.stringify(answer) }],
      ...(answer.ok ? {} : { isError: true }),
    };
  });
  t.after(() => relay.close());

  const originalFetch = globalThis.fetch;
  const telegramCalls: string[] = [];
  t.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.telegram.org/bot12345:fake-token/")) {
      telegramCalls.push(url);
      return Promise.resolve(Response.json({ ok: true, result: { message_id: 555 } }));
    }
    return originalFetch(input, init);
  });

  const savedEnv: Record<string, string | undefined> = {};
  const overrides: Record<string, string> = {
    IVA_SCOPE_ROLE: "owner",
    IVA_SCOPE_ID: "owner",
    IVA_SCOPE_VAULT: vault,
    ASSISTANT_VAULT_DIR: vault,
    IVA_USER_ID: "701",
    IVA_CHAT_ID: "701",
    IVA_TOOL_RELAY_URL: relay.url,
    IVA_TOOL_RELAY_TOKEN: relay.token,
  };
  for (const [k, v] of Object.entries(overrides)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const dispatcher = createIvaToolsDispatcher();
  const ok = await dispatcher.callTool("send_file", { path: inside, caption: "Hilbert diagram" });
  assert.ok(!ok.isError, ok.content[0].text);
  assert.equal(JSON.parse(ok.content[0].text).message_id, 555);
  assert.equal(telegramCalls.length, 1);

  // Outside-vault file MUST be rejected by parent vault-only containment even though it's in tmpdir().
  const escaped = await dispatcher.callTool("send_file", { path: outside });
  assert.equal(escaped.isError, true);
  assert.match(escaped.content[0].text, /отправлять можно только файлы из Vault/u);
  assert.equal(telegramCalls.length, 1);
});
