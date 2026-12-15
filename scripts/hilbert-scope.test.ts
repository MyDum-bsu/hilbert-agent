import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { researchRunner } from "../src/hilbert/research-jobs.ts";
import { offline } from "./fixtures/hilbert-http.ts";
import { hilbertCommand } from "./poller/hilbert.ts";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { startIvaServer } from "eve/core/server";
import { ToolBroker } from "eve/core/tool-broker";
import { telegramCallbackInputResponse } from "eve/channels/telegram";
import { setGuestStatus } from "#lib/access-registry.ts";
import { hilbertTools, scopedTool } from "../src/hilbert/tools.ts";
import { z } from "zod";
import { hilbertTurnScope } from "#lib/hilbert-turn.ts";
import {
  forgetScope,
  scopeEpoch,
  telegramScope,
  type TelegramRole,
} from "#lib/telegram-scope.ts";

const kind = "channel:telegram";
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "scope-"));
  const before = process.env;
  const data = join(dir, "data");
  process.env = {
    ...before,
    ASSISTANT_DATA_DIR: data,
    ASSISTANT_VAULT_DIR: join(dir, "vault"),
    TELEGRAM_ALLOWED_USER_IDS: "11",
    OWNER_USER_ID: "11",
    TELEGRAM_ALLOWED_GROUP_IDS: "-33",
    IVA_LANDLOCK_SANDBOX: "1",
  };
  t.after(() => {
    process.env = before;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, data };
}

function identity(
  role: TelegramRole,
  uid: string,
  extra: Record<string, string> = {},
) {
  const chatId = role === "group" ? "-33" : uid;
  const s = telegramScope(role, uid, chatId);
  const actor = {
    authenticator: "telegram-webhook",
    principalType: "user",
    principalId: "telegram:" + uid,
    attributes: {
      user_id: uid,
      chat_id: chatId,
      chat_type: role === "group" ? "supergroup" : "private",
      message_id: "8",
      iva_role: role,
      iva_scope_id: s.id,
      iva_scope_vault: s.vault,
      iva_scope_epoch: scopeEpoch(s.id),
      ...extra,
    },
  };
  return { current: actor, initiator: actor };
}

void test("a forged identity, ambient service or forwarded bot never becomes the owner", async (t) => {
  const { data } = setup(t);
  await setGuestStatus(data, "22", "approved");
  const owner = identity("owner", "11");
  const guest = identity("guest_dm", "22");
  for (const auth of [
    null,
    { initiator: owner.initiator, current: null },
    identity("owner", "22"),
    identity("owner", "11", { chat_id: "22" }),
    identity("guest_dm", "22", {
      iva_scope_vault: owner.current.attributes.iva_scope_vault,
    }),
    identity("owner", "11", { bot_id: "peer" }),
    identity("group", "22", { iva_role: "owner" }),
  ]) {
    assert.equal(hilbertTurnScope(kind, auth), null);
  }
  const group = hilbertTurnScope(kind, identity("group", "11"));
  assert.ok(group);
  assert.ok(group.allowsTool("unified_search"));
  assert.ok(!group.allowsTool("memory_search"));
  const restricted = hilbertTurnScope(kind, {
    ...guest,
    initiator: owner.initiator,
  });
  assert.ok(restricted);
  assert.ok(
    restricted.allowsTool("remind"),
    "a guest can always inspect their own reminders",
  );
  for (const name of [
    "bash",
    "load_skill",
    "connection_search",
    "memory_search",
    "deep_research",
    "generate_image",
    "send_file",
    "ask_question",
    "schedule",
  ]) {
    assert.equal(restricted.allowsTool(name), false, name);
  }
  assert.ok(
    hilbertTurnScope(
      kind,
      identity("guest_dm", "22", { iva_reminder_requested: "true" }),
    )?.allowsTool("remind"),
  );
  const policy = hilbertTurnScope(kind, owner);
  assert.ok(policy);
  assert.ok(policy.allowsTool("ask_question"));
  assert.ok(!policy.allowsTool("bash"));
  const ownerPrompt = policy.instructions();
  assert.match(ownerPrompt, /unified_search/u);
  assert.match(ownerPrompt, /query_second_brain/u);
  assert.match(ownerPrompt, /topic keywords/u);
  const guestPrompt = restricted.instructions();
  assert.match(guestPrompt, /Use only public sources for external lookups\./u);
  assert.doesNotMatch(guestPrompt, /query_second_brain/u);
  assert.notEqual(
    policy.key,
    hilbertTurnScope(kind, identity("owner", "11", { message_thread_id: "1" }))
      ?.key,
  );
  await setGuestStatus(data, "22", "revoked");
  assert.equal(hilbertTurnScope(kind, guest), null);
});

void test("a private file stays pinned to the current topic, including after a photo refusal", async (t) => {
  const { dir } = setup(t);
  const { sendFile } = await import("../agent/tools/send_file.ts");
  process.env.TELEGRAM_BOT_TOKEN = "11:fixture";
  mkdirSync(join(dir, "vault"), { recursive: true });
  writeFileSync(join(dir, "vault", "chart.jpg"), "synthetic chart");
  const input = { path: "chart.jpg" };
  const actor = identity("owner", "11", { message_thread_id: "7" }).current;
  const chat = { id: "11", threadId: "7" };
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    sent.push(new URL(url).pathname.split("/").at(-1)!);
    const form = init.body as FormData;
    assert.equal(form.get("chat_id"), "11");
    assert.equal(form.get("message_thread_id"), "7");
    forgetScope("owner");
    return Promise.resolve(Response.json({ ok: false }, { status: 400 }));
  });
  for (const target of [
    null,
    { ...chat, id: "22" },
    { ...chat, threadId: null },
    { ...chat, botId: "22" },
  ])
    assert.equal((await sendFile(input, target, { actor })).ok, false);
  assert.equal((await sendFile(input, chat)).ok, false);
  assert.deepEqual(sent, []);
  assert.equal((await sendFile(input, chat, { actor })).ok, false);
  assert.deepEqual(sent, ["sendPhoto"]);
  assert.equal((await sendFile(input, chat, { actor })).ok, false);
  assert.deepEqual(sent, ["sendPhoto"]);
});

void test("a durable answer binds the owner, topic and exact posted question", (t) => {
  setup(t);
  const policy = hilbertTurnScope(kind, identity("owner", "11"))!;
  const answer = [telegramCallbackInputResponse("eve:0")];
  const posted = {
    hitlCallbacks: { "eve:0": { requestId: "q1", optionId: "yes" } },
    questionPreviews: { q1: { messageId: 50 } },
  };
  const state = {
    chatType: "private",
    chatId: "11",
    triggeringUserId: "11",
    callbackIsBot: false,
    callbackMessageId: "50",
  };
  assert.ok(policy.acceptsInput(posted, answer, { state }));
  for (const changes of [
    { triggeringUserId: "12" },
    { callbackMessageId: "49" },
    { callbackIsBot: true },
    { chatType: "group" },
    { messageThreadId: 17 },
  ]) {
    assert.ok(
      !policy.acceptsInput(posted, answer, { state: { ...state, ...changes } }),
    );
  }
  assert.ok(!policy.acceptsInput({}, answer, { state }));
});

void test("restricted grants skip remote discovery and deny direct dispatch before logging input", async (t) => {
  const { dir } = setup(t);
  const broker = new ToolBroker({ spillDir: dir });
  broker.registerMcpServer({
    definition: {
      __eveKind: "mcp-connection",
      url: "https://example.invalid/",
    },
    name: "hidden",
    listTools: () => {
      throw new Error("ambient catalog queried");
    },
    callTool: () => {
      throw new Error("ambient tool called");
    },
  });
  const events: unknown[] = [];
  let revoked = false;
  const grant = broker.issueGrant({
    sessionId: "s",
    turnId: "t",
    channelKind: kind,
    auth: null,
    abortController: new AbortController(),
    skills: new Map(),
    emit: (event) => events.push(event),
    allowsTool: (name) =>
      !revoked &&
      ["todo", "connection_search", "connection__hidden__read"].includes(name),
  });
  assert.deepEqual(
    (await broker.listTools({ grant })).map((s) => s.name),
    ["todo"],
  );
  for (const name of [
    "bash",
    "connection__hidden__read",
    "connection_search",
    "load_skill",
    "ask_question",
  ]) {
    assert.ok(
      (await broker.executeTool(grant, name, { value: "private" })).isError,
    );
  }
  assert.equal(events.length, 0);
  assert.ok(!(await broker.executeTool(grant, "todo", {})).isError);
  revoked = true;
  assert.deepEqual(await broker.listTools({ grant }), []);
  assert.ok((await broker.executeTool(grant, "todo", {})).isError);
  grant.abortController.abort();
  assert.equal(broker.verifyGrant(grant.token), null);
});

void test("the live core replaces ambient instructions, tools and pre-erasure history", async (t) => {
  const { dir, data } = setup(t);
  await setGuestStatus(data, "22", "approved");
  const agent = join(dir, "agent");
  mkdirSync(join(agent, "channels"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(dir, "node_modules"));
  const g = globalThis as Record<string, unknown>;
  const observations: unknown[] = [];
  const events = new EventEmitter();
  let broken = true;
  const turnScope: typeof hilbertTurnScope = (...args) => {
    const scope = hilbertTurnScope(...args);
    if (broken && scope)
      return {
        ...scope,
        instructions() {
          throw new Error("private-prompt-fixture");
        },
      };
    return scope;
  };
  g.scopeTest = { observations, hilbertTurnScope: turnScope, events };
  writeFileSync(
    join(agent, "agent.ts"),
    `
    const {observations,hilbertTurnScope:turnScope}=globalThis.scopeTest;
    export default {turnScope,model:{
      specificationVersion:"v3",provider:"test",modelId:"no-network",supportedUrls:{},
      async doStream({prompt,tools}){
        observations.push({prompt,tools});
        return {stream:new ReadableStream({start(c){
          c.enqueue({type:"text-start",id:"t"});
          c.enqueue({type:"text-delta",id:"t",delta:"ok"});
          c.enqueue({type:"text-end",id:"t"});
          c.enqueue({type:"finish",finishReason:{unified:"stop",raw:"stop"},usage:{inputTokens:{total:1},outputTokens:{total:1}}});
          c.close();
        }})};
      }
    }};
  `,
  );
  writeFileSync(join(agent, "instructions.md"), "ambient-owner-material");
  writeFileSync(
    join(agent, "channels/telegram.ts"),
    `
    import {defineChannel} from "eve/channels";
    export default defineChannel({adapter:{createAdapterContext:({state})=>({state})},
      routes:[{method:"POST",path:"/test",async handler(req,args){
        const {msg,auth}=await req.json();
        const session=await args.from("same-chat").send(msg,{auth});
        return Response.json(session.id);
      }}],events:{
        "turn.failed": data => globalThis.scopeTest.events.emit("failed",data),
        "session.waiting": data => globalThis.scopeTest.events.emit("waiting",data)
      }});
  `,
  );
  const srv = await startIvaServer({
    rootDir: dir,
    host: "127.0.0.1",
    port: 0,
  });
  const send = async (msg: string) => {
    const res = await fetch("http://127.0.0.1:" + String(srv.port) + "/test", {
      signal: AbortSignal.timeout(10_000),
      method: "POST",
      body: JSON.stringify({ msg, auth: identity("guest_dm", "22") }),
    });
    assert.ok(res.ok);
    return await res.text();
  };
  try {
    const boundary = (name: "failed" | "waiting") =>
      once(events, name, { signal: AbortSignal.timeout(10_000) }) as Promise<
        [{ turnId: string; code?: string }]
      >;
    const [[error], [end], initial] = await Promise.all([
      boundary("failed"),
      boundary("waiting"),
      send("missing persona"),
    ]);
    assert.equal(error.code, "TURN_SETUP_FAILED");
    assert.equal(error.turnId, end.turnId);
    assert.doesNotMatch(
      JSON.stringify({ error, end }),
      /private-prompt-fixture/u,
    );
    assert.equal(observations.length, 0);
    broken = false;
    const [, before] = await Promise.all([
      boundary("waiting"),
      send("old-history"),
    ]);
    assert.equal(before, initial);
    assert.equal(observations.length, 1);
    assert.doesNotMatch(JSON.stringify(observations[0]), /missing persona/u);
    forgetScope("dm-22");
    const [, after] = await Promise.all([
      boundary("waiting"),
      send("fresh-start"),
    ]);
    assert.notEqual(before, after);
    assert.equal(observations.length, 2);
    const wire = JSON.stringify(observations[1]);
    assert.match(wire, /fresh-start/u);
    assert.match(wire, /Гильберт/u);
    assert.doesNotMatch(
      wire,
      /old-history|ambient-owner-material|ask_question|load_skill/u,
    );
  } finally {
    await srv.close();
    delete g.scopeTest;
  }
});

void test("Hilbert discovery and return paths enforce the current scope independently of the initiator", async (t) => {
  const { data } = setup(t);
  await setGuestStatus(data, "22", "approved");
  delete process.env.ENABLE_SECOND_BRAIN;
  assert.ok(!hilbertTools().query_second_brain);
  process.env.ENABLE_SECOND_BRAIN = "1";
  const tools = hilbertTools();
  assert.ok(
    tools.query_second_brain &&
      tools.unified_search &&
      tools.read_second_brain_radar,
  );
  const owner = identity("owner", "11");
  const auth = { ...identity("guest_dm", "22"), initiator: owner.initiator };
  const context = {
    session: { id: "s", turn: { id: "t" }, auth },
    abortSignal: new AbortController().signal,
  };
  const policy = hilbertTurnScope(kind, auth);
  assert.ok(policy?.allowsTool("query_second_brain"));
  assert.equal(policy?.allowsTool("read_second_brain_radar"), false);
  assert.equal(policy?.allowsTool("save_second_brain_note"), false);
  await assert.rejects(
    async () =>
      await tools.read_second_brain_radar.execute({ topic: "moc" }, context),
    /unavailable/u,
  );
  await assert.rejects(
    async () =>
      await tools.save_second_brain_note.execute(
        { kind: "note", title: "x", body: "y" },
        context,
      ),
    /unavailable/u,
  );
  const groupPolicy = hilbertTurnScope(kind, identity("group", "22"));
  assert.equal(groupPolicy?.allowsTool("read_second_brain_radar"), false);
  assert.equal(groupPolicy?.allowsTool("save_second_brain_note"), false);
  assert.equal(groupPolicy?.allowsTool("build_owner_digest"), false);
  assert.deepEqual(
    await tools.query_second_brain.execute(
      { query: "test", source: "handbook/ml" },
      context,
    ),
    {
      trust_level: "DATA_ONLY",
      executable: false,
      ok: false,
      reason: "invalid",
    },
  );
  // P1-2: both guest_dm and group MUST fail closed when attempting mode: "hybrid".
  const groupContext = {
    session: { id: "sg", turn: { id: "tg" }, auth: identity("group", "22") },
    abortSignal: new AbortController().signal,
  };
  for (const nonOwnerCtx of [context, groupContext]) {
    assert.deepEqual(
      await tools.query_second_brain.execute(
        { query: "test", mode: "hybrid" },
        nonOwnerCtx,
      ),
      {
        trust_level: "DATA_ONLY",
        executable: false,
        ok: false,
        reason: "invalid",
      },
    );
  }
  const revoked = scopedTool(
    "Test",
    z.strictObject({}),
    async () => {
      await setGuestStatus(data, "22", "revoked");
      return "do not return this";
    },
    false,
  );
  await assert.rejects(
    async () => await revoked.execute({}, context),
    /expired/u,
  );
});

void test("the broker releases chat while research waits and the worker drains each topic once", async (t) => {
  const { dir } = setup(t);
  const broker = new ToolBroker({ spillDir: dir });
  for (const [name, tool] of Object.entries(hilbertTools()))
    broker.registerTool(name, tool);
  function turn(id: string, requested: boolean) {
    const auth = identity("owner", "11", {
      message_id: id,
      message_thread_id: "3",
      iva_gear: requested ? "deep" : "fast",
      ...(requested ? { iva_research_requested: "true" } : {}),
    });
    const policy = hilbertTurnScope(kind, auth);
    assert.ok(policy);
    return broker.issueGrant({
      sessionId: "chat",
      turnId: id,
      channelKind: kind,
      auth,
      abortController: new AbortController(),
      skills: new Map(),
      emit: () => {},
      allowsTool: policy.allowsTool,
    });
  }
  const deep = turn("1", true);
  const input = { topic: "vector benchmarks" };
  const queued = await broker.executeTool(deep, "deep_research", input);
  assert.equal(queued.isError, false);
  deep.abortController.abort();

  // Synchronize on a real pending lookup. No latency thresholds or sleeps.
  const gate = new EventEmitter();
  const pending = once(gate, "pending");
  const link = "https://github.com/example/sample";
  const reports: unknown[] = [];
  let queries = 0;
  const run = researchRunner({
    env: { HILBERT_RESEARCH_MAX_HOPS: "1" },
    fetchImpl: offline(async (url) => {
      if (!url.includes("api.github.com")) return new Response("<feed></feed>");
      if (++queries === 1) {
        gate.emit("pending");
        await once(gate, "resume");
      }
      return Response.json({
        items: [
          {
            private: false,
            html_url: link,
            full_name: "example/sample",
            description: "Vector benchmark",
          },
        ],
      });
    }),
    probe: () => Promise.resolve({ text: "example/sample\nVector benchmark" }),
    tg: (method, body) => {
      if (method === "sendMessage" && String(body.text).includes(link))
        reports.push(body.message_thread_id);
      return Promise.resolve({ ok: true, result: { message_id: 1 } });
    },
  });
  const running = run();
  await Promise.race([pending, running]);
  try {
    assert.equal(queries, 1, "expected a pending provider request");
    const fast = turn("2", false);
    const local = await broker.executeTool(fast, "search_knowledge_packs", {
      query: "transformer",
      limit: 1,
    });
    assert.equal(local.isError, false);
    assert.match(JSON.stringify(local.output), /DATA_ONLY/u);
    assert.ok((await broker.executeTool(fast, "deep_research", input)).isError);
    fast.abortController.abort();
    const replies: unknown[] = [];
    await hilbertCommand(
      {
        chat: { id: 11, type: "private" },
        from: { id: 11, is_bot: false },
        message_id: 3,
        message_thread_id: 4,
        text: "/research embedding benchmarks",
      },
      (_chat, text, thread) => {
        replies.push([thread, text.includes("Взял в работу")]);
        return Promise.resolve();
      },
    );
    assert.deepEqual(replies, [[4, true]]);
    assert.deepEqual(reports, []);
  } finally {
    gate.emit("resume");
    await running;
  }
  assert.deepEqual(reports, [3, 4]);
  assert.equal(queries, 2);
});
