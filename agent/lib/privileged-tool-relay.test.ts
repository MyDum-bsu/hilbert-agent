import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hasOwnerDmRelayPins } from "./antigravity-acp.ts";
import {
  DEEP_RESEARCH_TOOL_NAMES,
  OWNER_DM_PRIVILEGED_TOOL_NAMES,
  OWNER_WATCH_DIGEST_TOOL_NAMES,
  startPrivilegedToolRelay,
} from "./privileged-tool-relay.ts";
import { OWNER_FACTORY_TOOL_NAMES } from "./factory-handoff-relay.ts";
import {
  HILBERT_SCHOLAR_PERSONA,
  HILBERT_SCOPE_GUIDANCE,
  HILBERT_TELEGRAM_STYLE,
  hilbertNonOwnerPersona,
} from "./hilbert-persona.ts";
import { telegramScope } from "./telegram-scope.ts";
import personaInstruction from "../instructions/25-persona.ts";
import { buildLandlockSuperbotMediaRelay } from "../provider.ts";
import {
  createSuperbotDispatcher,
  loadEnvFileInto,
  loadSuperbotEnv,
} from "../../scripts/mcp/superbot-tools.ts";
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

void test("Landlock privileged-tool-relay routes all HILBERT-23 and HILBERT-24 tools end-to-end strictly for owner DM", { timeout: 10_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hilbert-23-24-relay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vault = join(dir, "vault");
  const parentData = join(dir, "host-data");
  const childFakeData = join(dir, "unreadable-child-data");
  const secondBrainDir = join(dir, "second-brain");
  const githubTokenFile = join(dir, "github.token");
  mkdirSync(vault, { recursive: true });
  mkdirSync(parentData, { recursive: true });
  mkdirSync(join(secondBrainDir, "radars"), { recursive: true });
  writeFileSync(githubTokenFile, "ghp_parent_only_canary_token\n", { mode: 0o600 });
  writeFileSync(
    join(secondBrainDir, "radars", "ai.md"),
    "# AI Radar\n- [Hilbert Relay Note](https://example.org/hilbert-relay) — Verified owner digest source\n",
  );

  const geminiSecret = `AIza${"r".repeat(35)}`;
  const upstreamCalls: Array<{ url: string; method: string; apiKey: string | null; auth: string | null }> = [];
  const parentFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    upstreamCalls.push({
      url,
      method,
      apiKey: headers.get("x-goog-api-key"),
      auth: headers.get("authorization"),
    });
    if (url === "http://127.0.0.1:4519/v1beta/interactions" && method === "POST") {
      return Promise.resolve(Response.json({ id: "interaction-landlock-1", status: "queued" }));
    }
    if (url === "http://127.0.0.1:4519/v1beta/interactions/interaction-landlock-1" && method === "GET") {
      return Promise.resolve(Response.json({ status: "completed", output: { text: "Готовый отчёт" } }));
    }
    if (url.startsWith("http://127.0.0.1:4520/repos/owner/repo/issues/42")) {
      return Promise.resolve(
        Response.json({
          number: 42,
          title: "Landlock relay verification",
          state: "open",
          updated_at: "2026-12-06T02:00:00Z",
          comments: 1,
          html_url: "https://github.com/owner/repo/issues/42",
        }),
      );
    }
    return Promise.resolve(new Response("unexpected upstream url: " + url, { status: 404 }));
  };

  const superbotSpec = {
    name: "superbot-tools",
    command: process.execPath,
    args: ["scripts/mcp/superbot-tools.ts"],
    env: [
      { name: "IVA_ROOT", value: dir },
      { name: "ASSISTANT_DATA_DIR", value: parentData },
      { name: "ASSISTANT_VAULT_DIR", value: vault },
      { name: "IVA_SCOPE_ROLE", value: "owner" },
      { name: "IVA_SCOPE_ID", value: "owner" },
      { name: "IVA_SCOPE_VAULT", value: vault },
      { name: "IVA_USER_ID", value: "701" },
      { name: "IVA_CHAT_ID", value: "701" },
      { name: "ENABLE_SECOND_BRAIN", value: "0" },
    ],
  };

  const parentEnv: NodeJS.ProcessEnv = {
    TELEGRAM_ALLOWED_USER_IDS: "701",
    GEMINI_API_KEY: geminiSecret,
    GEMINI_API_BASE_URL: "http://127.0.0.1:4519",
    GITHUB_API_BASE_URL: "http://127.0.0.1:4520",
    GITHUB_TOKEN_FILE: githubTokenFile,
    ENABLE_SECOND_BRAIN: "1",
    SECOND_BRAIN_DIR: secondBrainDir,
    OWNER_DIGEST_ENABLED: "1",
  };

  const mediaRelaySpec = buildLandlockSuperbotMediaRelay({
    superbot: superbotSpec,
    env: parentEnv,
    context: {
      scope: { role: "owner", id: "owner", vault },
      userId: "701",
      chatId: "701",
    },
    loadEnvFileInto,
    createSuperbotDispatcher,
    fetchImpl: parentFetch,
  });
  assert.ok(mediaRelaySpec, "owner DM must receive a Landlock media/privileged relay");
  for (const tool of OWNER_DM_PRIVILEGED_TOOL_NAMES) {
    assert.ok(mediaRelaySpec.allowedTools.has(tool), `owner DM relay must allow ${tool}`);
  }
  // HILBERT-25 factory operator tools remain strictly isolated in factory-handoff-relay.
  for (const factoryTool of OWNER_FACTORY_TOOL_NAMES) {
    assert.equal(
      mediaRelaySpec.allowedTools.has(factoryTool),
      false,
      `factory tool ${factoryTool} must never be exposed on superbotMediaRelay`,
    );
  }

  const relay = await startPrivilegedToolRelay(mediaRelaySpec.allowedTools, mediaRelaySpec.callTool);
  t.after(() => relay.close());

  // Sandboxed child process has NO host data dir, NO GEMINI_API_KEY, NO GITHUB_TOKEN_FILE, NO SECOND_BRAIN_DIR.
  const childDispatcher = createSuperbotDispatcher({
    env: {
      IVA_ROOT: dir,
      ASSISTANT_DATA_DIR: childFakeData,
      ASSISTANT_VAULT_DIR: vault,
      IVA_SCOPE_ROLE: "owner",
      IVA_SCOPE_ID: "owner",
      IVA_SCOPE_VAULT: vault,
      IVA_USER_ID: "701",
      IVA_CHAT_ID: "701",
      IVA_MEDIA_RELAY_URL: relay.url,
      IVA_MEDIA_RELAY_TOKEN: relay.token,
    },
  });

  const childToolNames = childDispatcher.listTools().map((tool) => tool.name);
  for (const tool of [...DEEP_RESEARCH_TOOL_NAMES, ...OWNER_WATCH_DIGEST_TOOL_NAMES]) {
    assert.ok(childToolNames.includes(tool), `owner DM child must advertise ${tool}`);
  }

  // 1) HILBERT-23: start_deep_research -> check_deep_research (list) -> check_deep_research (poll)
  const started = await childDispatcher.callTool("start_deep_research", {
    query: "Verify Landlock deep research relay",
    depth: "standard",
    language: "ru",
  });
  assert.ok(!started.isError, started.content[0].text);
  const startPayload = JSON.parse(started.content[0].text) as Record<string, unknown>;
  assert.match(String(startPayload.job_id), /^dr_[0-9a-f]{16}$/u);
  assert.equal(startPayload.status, "running");

  const listedJobs = await childDispatcher.callTool("check_deep_research", {});
  assert.ok(!listedJobs.isError, listedJobs.content[0].text);
  const jobsPayload = JSON.parse(listedJobs.content[0].text) as { jobs: Array<{ job_id: string }> };
  assert.ok(jobsPayload.jobs.some((job) => job.job_id === startPayload.job_id));

  const polled = await childDispatcher.callTool("check_deep_research", {
    job_id: startPayload.job_id,
    poll: true,
  });
  assert.ok(!polled.isError, polled.content[0].text);
  const polledPayload = JSON.parse(polled.content[0].text) as Record<string, unknown>;
  assert.equal(polledPayload.remote_status, "completed");

  // 2) HILBERT-24: watchlist_add -> watchlist_list -> watchlist_check_now -> build_owner_digest -> watchlist_remove
  const added = await childDispatcher.callTool("watchlist_add", { target: "owner/repo#42" });
  assert.ok(!added.isError, added.content[0].text);
  assert.equal(JSON.parse(added.content[0].text).key, "issue:owner/repo#42");

  const watchList = await childDispatcher.callTool("watchlist_list", {});
  assert.ok(!watchList.isError, watchList.content[0].text);
  assert.equal(JSON.parse(watchList.content[0].text).count, 1);

  const watchCheck = await childDispatcher.callTool("watchlist_check_now", {});
  assert.ok(!watchCheck.isError, watchCheck.content[0].text);
  const checkPayload = JSON.parse(watchCheck.content[0].text) as Record<string, unknown>;
  assert.equal(checkPayload.checked, 1);
  assert.equal(checkPayload.trust_level, "DATA_ONLY");

  const digest = await childDispatcher.callTool("build_owner_digest", {
    blocks: ["watchlist", "posts"],
  });
  assert.ok(!digest.isError, digest.content[0].text);
  const digestPayload = JSON.parse(digest.content[0].text) as Record<string, unknown>;
  assert.equal(digestPayload.trust_level, "DATA_ONLY");
  assert.equal(digestPayload.executable, false);

  const removed = await childDispatcher.callTool("watchlist_remove", { target: "owner/repo#42" });
  assert.ok(!removed.isError, removed.content[0].text);
  assert.equal(JSON.parse(removed.content[0].text).removed, true);

  // Parent handled upstream calls with parent-only secrets; secrets never leaked into child outputs.
  assert.ok(upstreamCalls.some((c) => c.apiKey === geminiSecret));
  assert.ok(upstreamCalls.some((c) => c.auth === "Bearer ghp_parent_only_canary_token"));
  const allOutputs = [started, listedJobs, polled, added, watchList, watchCheck, digest, removed]
    .map((r) => r.content[0].text)
    .join("\n");
  assert.ok(!allOutputs.includes(geminiSecret));
  assert.ok(!allOutputs.includes("ghp_parent_only_canary_token"));
});

void test("Landlock privileged-tool-relay fails closed for guest_dm, group, owner factory group, spoofed owner, and untrusted sessions", { timeout: 10_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hilbert-23-24-deny-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vault = join(dir, "vault");
  const envFile = join(dir, ".env");
  mkdirSync(vault, { recursive: true });
  writeFileSync(
    envFile,
    "TELEGRAM_ALLOWED_USER_IDS=701\nGITHUB_TOKEN=ghp_never_for_non_owner_dm\nSECOND_BRAIN_DIR=/secret/brain\n",
  );

  const cases = [
    {
      label: "guest_dm",
      context: { scope: { role: "guest_dm" as const, id: "dm-42", vault }, userId: "42", chatId: "42" },
      childEnv: {
        IVA_SCOPE_ROLE: "guest_dm",
        IVA_SCOPE_ID: "dm-42",
        IVA_SCOPE_VAULT: vault,
        ASSISTANT_VAULT_DIR: vault,
        IVA_USER_ID: "42",
        IVA_CHAT_ID: "42",
      },
    },
    {
      label: "group",
      context: { scope: { role: "group" as const, id: "group--10042", vault }, userId: "42", chatId: "-10042" },
      childEnv: {
        IVA_SCOPE_ROLE: "group",
        IVA_SCOPE_ID: "group--10042",
        IVA_SCOPE_VAULT: vault,
        ASSISTANT_VAULT_DIR: vault,
        IVA_USER_ID: "42",
        IVA_CHAT_ID: "-10042",
      },
    },
    {
      label: "owner_factory_group",
      context: {
        scope: { role: "owner" as const, id: "owner", vault },
        userId: "701",
        chatId: "-100900",
        ownerFactoryGroup: true,
      },
      childEnv: {
        IVA_SCOPE_ROLE: "owner",
        IVA_SCOPE_ID: "owner",
        IVA_SCOPE_VAULT: vault,
        ASSISTANT_VAULT_DIR: vault,
        IVA_USER_ID: "701",
        IVA_CHAT_ID: "-100900",
        IVA_OWNER_FACTORY_GROUP: "1",
      },
    },
    {
      label: "spoofed_owner_id",
      context: { scope: { role: "owner" as const, id: "owner", vault }, userId: "999", chatId: "999" },
      childEnv: {
        IVA_SCOPE_ROLE: "owner",
        IVA_SCOPE_ID: "owner",
        IVA_SCOPE_VAULT: vault,
        ASSISTANT_VAULT_DIR: vault,
        IVA_USER_ID: "999",
        IVA_CHAT_ID: "999",
        TELEGRAM_ALLOWED_USER_IDS: "701",
      },
    },
  ] as const;

  for (const entry of cases) {
    const superbotSpec = {
      name: "superbot-tools",
      command: process.execPath,
      args: ["scripts/mcp/superbot-tools.ts"],
      env: Object.entries(entry.childEnv).map(([name, value]) => ({ name, value })),
    };
    const relaySpec = buildLandlockSuperbotMediaRelay({
      superbot: superbotSpec,
      env: { TELEGRAM_ALLOWED_USER_IDS: "701", GITHUB_TOKEN: "ghp_never_for_non_owner_dm" },
      context: entry.context,
      envFilePath: envFile,
      loadEnvFileInto,
      createSuperbotDispatcher,
    });
    assert.ok(relaySpec, `${entry.label} still gets base media relay`);
    for (const tool of OWNER_DM_PRIVILEGED_TOOL_NAMES) {
      assert.equal(
        relaySpec.allowedTools.has(tool),
        false,
        `${entry.label} parent relay must NOT allow ${tool}`,
      );
    }

    const relay = await startPrivilegedToolRelay(relaySpec.allowedTools, relaySpec.callTool);
    t.after(() => relay.close());

    // Even direct HTTP call with valid Bearer token must reject with 400 on parent relay.
    for (const tool of OWNER_DM_PRIVILEGED_TOOL_NAMES) {
      const res = await fetch(relay.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${relay.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: tool, arguments: {} }),
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(res.status, 400, `${entry.label} parent relay must reject ${tool} with 400`);
    }

    // Sandboxed child must hide all 7 tools and refuse calls without hitting the relay.
    const childRequests: Request[] = [];
    const childDispatcher = createSuperbotDispatcher({
      env: {
        ...entry.childEnv,
        IVA_MEDIA_RELAY_URL: relay.url,
        IVA_MEDIA_RELAY_TOKEN: relay.token,
      },
      fetchImpl: (input, init) => {
        childRequests.push(new Request(input, init));
        return Promise.resolve(Response.json({ content: [{ type: "text", text: "{}" }] }));
      },
    });
    const visible = childDispatcher.listTools().map((tool) => tool.name);
    for (const tool of OWNER_DM_PRIVILEGED_TOOL_NAMES) {
      assert.equal(visible.includes(tool), false, `${entry.label} child must hide ${tool}`);
      const res = await childDispatcher.callTool(tool, { query: "test", target: "owner/repo#1" });
      assert.equal(res.isError, true, `${entry.label} child must reject ${tool}`);
      assert.equal(JSON.parse(res.content[0].text).error, "owner_only_tool");
    }
    assert.equal(childRequests.length, 0, `${entry.label} must not contact relay on denied tools`);
  }

  // Untrusted / missing scope gets NO relay at all.
  const untrustedRelay = buildLandlockSuperbotMediaRelay({
    superbot: { name: "superbot-tools", command: process.execPath, args: [], env: [] },
    env: { TELEGRAM_ALLOWED_USER_IDS: "701" },
    context: {},
    loadEnvFileInto,
    createSuperbotDispatcher,
  });
  assert.equal(untrustedRelay, undefined);

  // ACP-layer pin verification (antigravity-acp.ts) independently rejects non-owner-DM specs.
  const makeSpec = (env: Array<{ name: string; value: string }>) => ({
    name: "superbot-tools",
    command: process.execPath,
    args: ["scripts/mcp/superbot-tools.ts"],
    env,
  });
  assert.equal(
    hasOwnerDmRelayPins(
      makeSpec([
        { name: "IVA_SCOPE_ROLE", value: "owner" },
        { name: "IVA_SCOPE_ID", value: "owner" },
        { name: "IVA_SCOPE_VAULT", value: vault },
        { name: "IVA_USER_ID", value: "701" },
        { name: "IVA_CHAT_ID", value: "701" },
      ]),
      vault,
    ),
    true,
  );
  for (const badEnv of [
    [
      { name: "IVA_SCOPE_ROLE", value: "owner" },
      { name: "IVA_SCOPE_ID", value: "owner" },
      { name: "IVA_SCOPE_VAULT", value: vault },
      { name: "IVA_USER_ID", value: "701" },
      { name: "IVA_CHAT_ID", value: "-100900" },
      { name: "IVA_OWNER_FACTORY_GROUP", value: "1" },
    ],
    [
      { name: "IVA_SCOPE_ROLE", value: "guest_dm" },
      { name: "IVA_SCOPE_ID", value: "dm-42" },
      { name: "IVA_SCOPE_VAULT", value: vault },
      { name: "IVA_USER_ID", value: "42" },
      { name: "IVA_CHAT_ID", value: "42" },
    ],
    [
      { name: "IVA_SCOPE_ROLE", value: "owner" },
      { name: "IVA_SCOPE_ID", value: "owner" },
      { name: "IVA_SCOPE_VAULT", value: vault },
      { name: "IVA_USER_ID", value: "701" },
      { name: "IVA_CHAT_ID", value: "701" },
      { name: "IVA_MEDIA_RELAY_URL", value: "http://127.0.0.1:9999/call" },
    ],
  ]) {
    assert.equal(hasOwnerDmRelayPins(makeSpec(badEnv), vault), false);
  }
});

void test("David Hilbert scholar persona is preserved across instructions.md, hilbert-persona.ts, and 25-persona.ts after merge", async (t) => {
  const instructionsMd = readFileSync(
    join(process.cwd(), "agent", "instructions.md"),
    "utf8",
  );
  assert.match(instructionsMd, /Hilbert \(Гильберт\)/u);
  assert.match(instructionsMd, /David Hilbert/u);
  assert.match(instructionsMd, /Never call yourself "Iva" or "Ива"/u);
  assert.match(instructionsMd, /Voice invariance/u);
  assert.doesNotMatch(instructionsMd, /You are \*\*Iva\*\*/u);

  assert.match(HILBERT_SCHOLAR_PERSONA, /Hilbert \(Гильберт\)/u);
  assert.match(HILBERT_SCHOLAR_PERSONA, /David Hilbert/u);
  assert.match(HILBERT_SCHOLAR_PERSONA, /Wir müssen wissen — wir werden wissen\./u);
  assert.match(HILBERT_SCOPE_GUIDANCE, /You are Hilbert\./u);
  assert.match(HILBERT_TELEGRAM_STYLE, /Telegram editorial style/u);
  assert.match(hilbertNonOwnerPersona(), /Hilbert \(Гильберт\)/u);

  const dir = mkdtempSync(join(tmpdir(), "hilbert-persona-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vault = join(dir, "vault");
  const guestVault = telegramScope("guest_dm", "42", "42", vault).vault;
  mkdirSync(vault, { recursive: true });
  mkdirSync(guestVault, { recursive: true });
  writeFileSync(join(vault, "PERSONA.md"), "Keep derivations concise and crisp.\n");
  writeFileSync(join(guestVault, "PERSONA.md"), "Guest chat prefers brief analogies.\n");

  const prevVault = process.env.ASSISTANT_VAULT_DIR;
  const prevAllowed = process.env.TELEGRAM_ALLOWED_USER_IDS;
  process.env.ASSISTANT_VAULT_DIR = vault;
  process.env.TELEGRAM_ALLOWED_USER_IDS = "701";
  t.after(() => {
    if (prevVault === undefined) delete process.env.ASSISTANT_VAULT_DIR;
    else process.env.ASSISTANT_VAULT_DIR = prevVault;
    if (prevAllowed === undefined) delete process.env.TELEGRAM_ALLOWED_USER_IDS;
    else process.env.TELEGRAM_ALLOWED_USER_IDS = prevAllowed;
  });

  const turnStarted = personaInstruction.events["turn.started"];
  assert.ok(turnStarted, "25-persona.ts must expose turn.started dynamic handler");

  const ownerResult = await turnStarted(
    {} as never,
    {
      session: {
        auth: {
          current: {
            authenticator: "telegram-webhook",
            attributes: {
              chat_id: "701",
              user_id: "701",
              chat_type: "private",
              iva_role: "owner",
              iva_scope_id: "owner",
              iva_scope_vault: vault,
            },
          },
        },
      },
    } as never,
  );
  assert.ok(ownerResult && typeof ownerResult === "object" && "markdown" in ownerResult);
  const ownerMd = String((ownerResult as { markdown: string }).markdown);
  assert.match(ownerMd, /Hilbert \(Гильберт\)/u);
  assert.match(ownerMd, /David Hilbert/u);
  assert.match(ownerMd, /Telegram editorial style/u);
  assert.match(ownerMd, /Keep derivations concise and crisp\./u);

  const guestResult = await turnStarted(
    {} as never,
    {
      session: {
        auth: {
          current: {
            authenticator: "telegram-webhook",
            attributes: {
              chat_id: "42",
              user_id: "42",
              chat_type: "private",
              iva_role: "guest_dm",
              iva_scope_id: "dm-42",
              iva_scope_vault: guestVault,
            },
          },
        },
      },
    } as never,
  );
  assert.ok(guestResult && typeof guestResult === "object" && "markdown" in guestResult);
  const guestMd = String((guestResult as { markdown: string }).markdown);
  assert.match(guestMd, /You are Hilbert\./u);
  assert.match(guestMd, /Hilbert \(Гильберт\)/u);
  assert.match(guestMd, /Guest chat prefers brief analogies\./u);
  assert.doesNotMatch(guestMd, /Keep derivations concise and crisp\./u);
});
