import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { factoryCall, factoryTools } from "./factory-tools.ts";
import { hilbertTurnScope } from "./hilbert-turn.ts";
import {
  configuredProjectTopics,
  parseProjectTopics,
  parseProjectTopicsStrict,
  resolveActorProjectTopic,
  resolveOwnerProjectTopic,
} from "./project-topics.ts";
import { clearOwnerFactoryGroupMemberCountCache } from "./telegram-allowlist.ts";
import { scopeEpoch, telegramScope } from "./telegram-scope.ts";

function setupEnv(t: TestContext, extra: Record<string, string> = {}) {
  const root = join(
    tmpdir(),
    `hilbert-topics-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  const before = process.env;
  const dataDir = join(root, "data");
  const vaultDir = join(root, "vault");
  process.env = {
    ...before,
    ASSISTANT_DATA_DIR: dataDir,
    ASSISTANT_VAULT_DIR: vaultDir,
    IVA_LANDLOCK_SANDBOX: "1",
    OWNER_USER_ID: "42",
    TELEGRAM_ALLOWED_USER_IDS: "42",
    TELEGRAM_ALLOWED_GROUP_IDS: "",
    OWNER_FACTORY_GROUP_ID: "-100900",
    TELEGRAM_BOT_TOKEN: "990:fixture",
    AGENT_LANGUAGE: "en",
    ...extra,
  };
  clearOwnerFactoryGroupMemberCountCache();
  t.after(async () => {
    clearOwnerFactoryGroupMemberCountCache();
    process.env = before;
    await rm(root, { recursive: true, force: true });
  });
  return { root, dataDir, vaultDir };
}

function factoryGroupActor(
  userId: string,
  chatId: string,
  threadId?: string,
  extra: Record<string, string> = {},
) {
  const scope = telegramScope("group", userId, chatId);
  return {
    authenticator: "telegram-webhook",
    principalType: "user",
    principalId: `telegram:${chatId}:${userId}`,
    attributes: {
      user_id: userId,
      chat_id: chatId,
      chat_type: "supergroup",
      message_id: "10",
      iva_role: "group",
      iva_scope_id: scope.id,
      iva_scope_vault: scope.vault,
      iva_scope_epoch: scopeEpoch(scope.id),
      iva_owner_factory_group: "true",
      ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
      ...extra,
    },
  };
}

void test("parseProjectTopics supports JSON and CSV and fails closed on invalid input", () => {
  const fromJson = parseProjectTopicsStrict(
    '{"101":"autoresearcher","202":"armwrestling-world-model","303":"mo-grader","404":"darkfactory"}',
  );
  assert.equal(fromJson.size, 4);
  assert.equal(fromJson.get("101"), "autoresearcher");
  assert.equal(fromJson.get("202"), "armwrestling-world-model");
  assert.equal(fromJson.get("303"), "mo-grader");
  assert.equal(fromJson.get("404"), "darkfactory");

  const fromCsv = parseProjectTopicsStrict(
    "101=autoresearcher, 202:mo-grader; 303=darkfactory",
  );
  assert.equal(fromCsv.size, 3);
  assert.equal(fromCsv.get("202"), "mo-grader");

  assert.equal(parseProjectTopics(undefined).size, 0);
  assert.equal(parseProjectTopics("   ").size, 0);

  for (const invalid of [
    '["101","autoresearcher"]',
    '{"0":"darkfactory"}',
    '{"-5":"darkfactory"}',
    '{"101":"UPPERCASE"}',
    '{"101":"../escape"}',
    '{"101":"darkfactory","101":"mo-grader"}',
    '{"__proto__":"darkfactory"}',
    '{"101":123}',
    "{broken-json",
    "101=darkfactory,101=mo-grader",
    "bad-entry-without-separator",
    "101=bad project",
  ]) {
    assert.throws(
      () => parseProjectTopicsStrict(invalid),
      `expected strict rejection for ${invalid}`,
    );
    assert.equal(
      parseProjectTopics(invalid).size,
      0,
      `expected fail-closed empty map for ${invalid}`,
    );
  }
});

void test("configuredProjectTopics and resolveOwnerProjectTopic require OWNER_FACTORY_GROUP_ID and human owner", () => {
  const baseEnv = {
    OWNER_USER_ID: "42",
    TELEGRAM_ALLOWED_USER_IDS: "42",
    OWNER_FACTORY_GROUP_ID: "-100900",
    HILBERT_PROJECT_TOPICS: '{"101":"autoresearcher","202":"darkfactory"}',
  };
  assert.equal(configuredProjectTopics(baseEnv).get("101"), "autoresearcher");
  // Without OWNER_FACTORY_GROUP_ID, topics fail closed.
  assert.equal(
    configuredProjectTopics({
      ...baseEnv,
      OWNER_FACTORY_GROUP_ID: undefined,
    }).size,
    0,
  );
  assert.equal(
    configuredProjectTopics({
      ...baseEnv,
      OWNER_FACTORY_GROUP_ID: "42", // positive ID is not a group
    }).size,
    0,
  );

  // Valid owner in configured topic
  assert.deepEqual(
    resolveOwnerProjectTopic({
      chatType: "supergroup",
      chatId: "-100900",
      userId: "42",
      messageThreadId: 101,
      isBot: false,
      env: baseEnv,
    }),
    { threadId: "101", projectId: "autoresearcher" },
  );

  // Zero guest, bot, wrong-chat, private-chat, or unmapped-thread access
  for (const denied of [
    {
      chatType: "supergroup",
      chatId: "-100900",
      userId: "99",
      messageThreadId: 101,
    },
    {
      chatType: "supergroup",
      chatId: "-100900",
      userId: "42",
      isBot: true,
      messageThreadId: 101,
    },
    {
      chatType: "supergroup",
      chatId: "-100901",
      userId: "42",
      messageThreadId: 101,
    },
    { chatType: "private", chatId: "42", userId: "42", messageThreadId: 101 },
    {
      chatType: "supergroup",
      chatId: "-100900",
      userId: "42",
      messageThreadId: 999,
    },
    {
      chatType: "supergroup",
      chatId: "-100900",
      userId: "42",
      messageThreadId: undefined,
    },
  ]) {
    assert.equal(
      resolveOwnerProjectTopic({ ...denied, env: baseEnv }),
      null,
      `expected null for ${JSON.stringify(denied)}`,
    );
  }
});

void test("hilbertTurnScope isolates session continuity per project topic and keeps DATA_ONLY + confirmation rules", (t) => {
  setupEnv(t, {
    HILBERT_PROJECT_TOPICS: '{"101":"autoresearcher","202":"mo-grader"}',
  });

  const autoActor = factoryGroupActor("42", "-100900", "101");
  const graderActor = factoryGroupActor("42", "-100900", "202");
  const autoTurn = hilbertTurnScope("channel:telegram", {
    current: autoActor,
    initiator: autoActor,
  });
  const graderTurn = hilbertTurnScope("channel:telegram", {
    current: graderActor,
    initiator: graderActor,
  });
  assert.ok(autoTurn && graderTurn);
  assert.notEqual(autoTurn.key, graderTurn.key);
  assert.match(autoTurn.key, /project:autoresearcher/u);
  assert.match(graderTurn.key, /project:mo-grader/u);

  const instr = autoTurn.instructions();
  assert.match(instr, /autoresearcher/u);
  assert.match(instr, /DATA_ONLY/u);
  assert.match(instr, /Never auto-enqueue casual brainstorming/u);
  assert.ok(autoTurn.allowsTool("read_factory_status"));
  assert.ok(autoTurn.allowsTool("prepare_factory_handoff"));
  assert.ok(autoTurn.allowsTool("send_plan_report"));
  assert.ok(autoTurn.allowsTool("send_file"));
  assert.equal(autoTurn.allowsTool("memory_search"), false);

  // Re-mapping the same thread ID to another project isolates history key.
  process.env.HILBERT_PROJECT_TOPICS = '{"101":"darkfactory"}';
  const remappedTurn = hilbertTurnScope("channel:telegram", {
    current: autoActor,
    initiator: autoActor,
  });
  assert.ok(remappedTurn);
  assert.notEqual(remappedTurn.key, autoTurn.key);
  assert.match(remappedTurn.key, /project:darkfactory/u);

  // Guest in another allowed group never resolves a project topic or factory tools.
  process.env.TELEGRAM_ALLOWED_GROUP_IDS = "-100777";
  const guestGroupScope = telegramScope("group", "77", "-100777");
  const guestGroupActor = {
    authenticator: "telegram-webhook",
    principalType: "user",
    principalId: "telegram:-100777:77",
    attributes: {
      user_id: "77",
      chat_id: "-100777",
      chat_type: "supergroup",
      message_id: "12",
      message_thread_id: "101",
      iva_role: "group",
      iva_scope_id: guestGroupScope.id,
      iva_scope_vault: guestGroupScope.vault,
      iva_scope_epoch: scopeEpoch(guestGroupScope.id),
    },
  };
  assert.equal(resolveActorProjectTopic(guestGroupActor), null);
  const guestTurn = hilbertTurnScope("channel:telegram", {
    current: guestGroupActor,
    initiator: guestGroupActor,
  });
  assert.ok(guestTurn);
  assert.equal(guestTurn.allowsTool("read_factory_status"), false);
  assert.equal(guestTurn.allowsTool("prepare_factory_handoff"), false);
  assert.equal(guestTurn.allowsTool("send_plan_report"), false);
  assert.equal(guestTurn.allowsTool("send_file"), false);
});

void test("factoryCall auto-filters status, defaults handoff target_topic, and routes preview cards to the bound topic", async (t) => {
  const { root, dataDir } = setupEnv(t, {
    HILBERT_PROJECT_TOPICS: '{"101":"autoresearcher","202":"darkfactory"}',
  });
  await mkdir(dataDir, { recursive: true });
  const tokenFile = join(root, "bridge-token");
  await writeFile(tokenFile, "topic_test_bearer_token", { mode: 0o600 });

  const statusRequests: string[] = [];
  const server = createServer((req, res) => {
    statusRequests.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        project_filter: "autoresearcher",
        projects: [{ id: "autoresearcher", slots: 1 }],
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  process.env.FACTORY_HANDOFF_URL = `http://127.0.0.1:${addr.port}`;
  process.env.FACTORY_HANDOFF_TOKEN_FILE = tokenFile;

  const tgBodies: { method: string; body: Record<string, unknown> }[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const method = new URL(req.url).pathname.split("/").at(-1)!;
      const body = (await req.json()) as Record<string, unknown>;
      tgBodies.push({ method, body });
      if (method === "getChatMemberCount")
        return Response.json({ ok: true, result: 3 });
      return Response.json({
        ok: true,
        result: {
          message_id: 501,
          chat: { id: -100900, type: "supergroup" },
        },
      });
    },
  );

  const actor = factoryGroupActor("42", "-100900", "101");

  // 1. read_factory_status automatically applies ?project=autoresearcher and returns DATA_ONLY
  const statusRes = (await factoryCall(actor, "read_factory_status", {})) as {
    ok: boolean;
    trust_level: string;
    executable: boolean;
    project: string;
    status: Record<string, unknown>;
  };
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.trust_level, "DATA_ONLY");
  assert.equal(statusRes.executable, false);
  assert.equal(statusRes.project, "autoresearcher");
  assert.deepEqual(statusRequests, [
    "GET /api/factory-status?project=autoresearcher",
  ]);

  // 2. read_factory_status rejects cross-project query inside bound topic
  await assert.rejects(
    factoryCall(actor, "read_factory_status", { project: "darkfactory" }),
    /restricted to bound project topic/u,
  );

  // 3. prepare_factory_handoff defaults target_topic to autoresearcher and posts preview to thread 101
  const staged = await factoryCall(actor, "prepare_factory_handoff", {
    kind: "spec_draft",
    title: "Add eval suite",
    summary: "Run deterministic metrics",
    body: "Measure p95 latency on benchmark set.",
  });
  assert.deepEqual(staged, { ok: true, pendingConfirmation: true });
  const sendMsg = tgBodies.find((entry) => entry.method === "sendMessage");
  assert.ok(sendMsg);
  assert.equal(sendMsg.body.chat_id, "-100900");
  assert.equal(sendMsg.body.message_thread_id, 101);
  assert.match(String(sendMsg.body.text), /#autoresearcher/u);

  // 4. prepare_factory_handoff rejects cross-project target_topic inside bound topic
  await assert.rejects(
    factoryCall(actor, "prepare_factory_handoff", {
      target_topic: "darkfactory",
      kind: "idea",
      title: "Wrong project",
      summary: "Should fail",
      body: "Must stay scoped to autoresearcher.",
    }),
    /must match bound project topic/u,
  );
  // Staging a handoff never dispatches a POST to df3 without explicit owner confirmation.
  assert.deepEqual(statusRequests, [
    "GET /api/factory-status?project=autoresearcher",
  ]);
});

void test("project topics degrade gracefully to read-only / draft mode when df3 bridge is offline, paused, or unconfigured", async (t) => {
  const { root, dataDir } = setupEnv(t, {
    HILBERT_PROJECT_TOPICS: '{"101":"autoresearcher","202":"darkfactory"}',
  });
  await mkdir(dataDir, { recursive: true });
  const tokenFile = join(root, "bridge-token");
  await writeFile(tokenFile, "topic_offline_bearer_token", { mode: 0o600 });

  t.mock.method(
    globalThis,
    "fetch",
    (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const method = new URL(req.url).pathname.split("/").at(-1)!;
      if (method === "getChatMemberCount")
        return Promise.resolve(Response.json({ ok: true, result: 3 }));
      return Promise.resolve(
        Response.json({ ok: true, result: { message_id: 601 } }),
      );
    },
  );

  const actor = factoryGroupActor("42", "-100900", "101");

  // 1. Unconfigured df3 bridge (FACTORY_HANDOFF_URL unset): read_factory_status works in read-only/draft mode
  delete process.env.FACTORY_HANDOFF_URL;
  delete process.env.FACTORY_HANDOFF_TOKEN_FILE;
  const unconfiguredTools = factoryTools();
  assert.ok(unconfiguredTools.read_factory_status);
  assert.equal(unconfiguredTools.prepare_factory_handoff, undefined);
  const unconfiguredStatus = (await factoryCall(
    actor,
    "read_factory_status",
    {},
  )) as Record<string, unknown>;
  assert.equal(unconfiguredStatus.ok, true);
  assert.equal(unconfiguredStatus.trust_level, "DATA_ONLY");
  assert.equal(unconfiguredStatus.executable, false);
  assert.equal(unconfiguredStatus.available, false);
  assert.equal(unconfiguredStatus.mode, "read_only_draft");
  assert.equal(unconfiguredStatus.project, "autoresearcher");
  assert.equal(unconfiguredStatus.status, null);
  assert.equal(unconfiguredStatus.reason, "df3_bridge_not_configured");
  await assert.rejects(
    factoryCall(actor, "prepare_factory_handoff", {
      kind: "idea",
      title: "Draft",
      summary: "Should fail when bridge unconfigured",
      body: "No live bridge configured.",
    }),
    /Factory tool unavailable/u,
  );

  // 2. Configured df3 bridge that is offline (port closed -> ECONNREFUSED): graceful read_only_draft
  const closed = createServer();
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const closedAddr = closed.address();
  assert.ok(closedAddr && typeof closedAddr === "object");
  const closedPort = closedAddr.port;
  await new Promise<void>((resolve, reject) =>
    closed.close((err) => (err ? reject(err) : resolve())),
  );
  process.env.FACTORY_HANDOFF_URL = `http://127.0.0.1:${closedPort}`;
  process.env.FACTORY_HANDOFF_TOKEN_FILE = tokenFile;

  const offlineStatus = (await factoryCall(
    actor,
    "read_factory_status",
    {},
  )) as Record<string, unknown>;
  assert.equal(offlineStatus.ok, true);
  assert.equal(offlineStatus.trust_level, "DATA_ONLY");
  assert.equal(offlineStatus.executable, false);
  assert.equal(offlineStatus.available, false);
  assert.equal(offlineStatus.mode, "read_only_draft");
  assert.equal(offlineStatus.project, "autoresearcher");
  assert.equal(offlineStatus.status, null);
  assert.equal(offlineStatus.reason, "df3_bridge_offline");

  // Cross-project query still fails closed even while df3 is offline!
  await assert.rejects(
    factoryCall(actor, "read_factory_status", { project: "darkfactory" }),
    /restricted to bound project topic/u,
  );

  // 3. Configured df3 bridge reporting paused project: available=true, mode="paused_read_only"
  const pausedServer = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        project_filter: "autoresearcher",
        projects: [{ id: "autoresearcher", slots: 0, paused: true }],
      }),
    );
  });
  pausedServer.listen(0, "127.0.0.1");
  await once(pausedServer, "listening");
  t.after(() => pausedServer[Symbol.asyncDispose]());
  const pausedAddr = pausedServer.address();
  assert.ok(pausedAddr && typeof pausedAddr === "object");
  process.env.FACTORY_HANDOFF_URL = `http://127.0.0.1:${pausedAddr.port}`;

  const pausedStatus = (await factoryCall(
    actor,
    "read_factory_status",
    {},
  )) as Record<string, unknown>;
  assert.equal(pausedStatus.ok, true);
  assert.equal(pausedStatus.available, true);
  assert.equal(pausedStatus.mode, "paused_read_only");
  assert.equal(pausedStatus.project, "autoresearcher");
});
