import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import fc from "fast-check";
import { Client, type MessageStreamEvent, type StreamHandle } from "./client.ts";
import { loadAgentApp, resolveTurnInstructions, startIvaServer } from "./server.ts";
import { getCliSpawnTelemetry } from "../../../agent/lib/usage-tap.ts";
import { traceDay, traceFilePath, type TraceEvent } from "../../../agent/lib/trace.ts";
import { SessionManager } from "./sessions.ts";
import { SandboxOutputFilter, loadSandboxCanary } from "./sandbox-output-filter.ts";
import { extractToolResultMeta } from "./tool-broker.ts";
import { EMPTY_FILE_SHA256, withFileLock } from "../../../agent/lib/safe-fs.ts";
import {
  buildHilbertScope, GUEST_ALLOWED_SKILLS, includeStaticInstructionsForHilbertScope,
  isToolAllowedForHilbertScope, scopeAuthAttributes, type HilbertRole,
} from "../../../agent/lib/hilbert-scope.ts";
import { addBehaviorRule, removeBehaviorRule } from "../../../agent/lib/hilbert-behavior.ts";
import {
  BufferedAcpReply,
  friendlyAcpProgressLabel,
} from "../../../agent/lib/antigravity-acp.ts";

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hilbert-core-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, { mode: 0o700 });
}

const tuple = (role = "owner", uid = "1", chat = uid) => ({
  "x-hilbert-sandbox-role": role,
  "x-hilbert-sandbox-user-id": uid,
  "x-hilbert-sandbox-chat-id": chat,
  "x-hilbert-sandbox-chat-type": role === "group" ? "group" : "private",
});
const credentials = { authorization: "Bearer test-core" };
async function events(stream: StreamHandle) {
  const result: MessageStreamEvent[] = [];
  for await (const event of stream) result.push(event);
  return result;
}

type WireMessage = {
  role: string;
  content?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    function: { name: string; arguments: string };
    extra_content?: { google?: { thought_signature?: string } };
  }>;
};

// The transport, model middleware, session persistence, broker and HTTP client
// run unmodified. Only the remote model and external services are fixtures.
async function fixture(
  t: TestContext,
  instructions: string[] = [],
  guestStream?: (messages: WireMessage[]) => Response,
  realApp = false,
) {
  const dir = temp(t);
  const previous = process.env;
  const env = {
    ...previous,
    HOME: join(dir, "core-home"),
    ASSISTANT_DATA_DIR: join(dir, "data"),
    ASSISTANT_VAULT_DIR: join(dir, "vault"),
    ASSISTANT_BEARER_FILE: join(dir, "bearer"),
    HILBERT_SANDBOX_SCOPED_AUTH: "1",
    HILBERT_SANDBOX_DISABLE_HOST_TOOLS: "1",
    HILBERT_GUEST_PROVIDER: "custom",
    HILBERT_GUEST_MODEL: "gemini-4-hydrogen",
    HILBERT_GUEST_BASE_URL: "https://guest.invalid/v1",
    HILBERT_GUEST_API_KEY: "test-guest",
    GEMINI_API_KEY: "",
    IVA_ACP_REQUIRE_BROKER_GRANT: "1",
    IVA_DISABLE_CONNECTIONS: "1",
    IVA_DISABLE_SCHEDULES: "1",
    IVA_DISABLE_CATCHUP: "1",
    EVE_DEV: "1",
    TELEGRAM_WIDGETS: realApp ? "auto" : "never",
    HQ_DRY_RUN: "1",
    MODEL_PROVIDER: "antigravity",
    ANTIGRAVITY_MODEL: "gemini-4-neon",
    ANTIGRAVITY_COMMAND: join(dir, "agy.mjs"),
    ANTIGRAVITY_PERMISSIONS: "autonomous",
    ANTIGRAVITY_DISABLE_DEFAULT_CUSTOMIZATIONS: "1",
    OWNER_USER_ID: "1",
    TELEGRAM_ALLOWED_USER_IDS: "1,2",
    TELEGRAM_ALLOWED_GROUP_IDS: "-9",
  };
  process.env = env;
  t.after(() => {
    process.env = previous;
  });
  write(env.ASSISTANT_BEARER_FILE, "test-core");
  mkdirSync(env.ASSISTANT_VAULT_DIR);
  write(join(dir, "agent/connections/no.ts"), 'throw new Error("connections enabled")');
  write(join(dir, "agent/schedules/no.ts"), 'throw new Error("schedules enabled")');
  write(join(dir, "agent/agent.ts"), `export {default} from "${resolve("agent/agent.ts")}";`);
  for (const hook of ["trace", "usage"])
    write(join(dir, `agent/hooks/${hook}.ts`), `export {default} from "${resolve(`agent/hooks/${hook}.ts`)}";`);
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
    assert.equal(url, env.HILBERT_GUEST_BASE_URL + "/chat/completions");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-guest");
    assert.equal(init?.redirect, "error");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, env.HILBERT_GUEST_MODEL);
    if (guestStream && body.stream) return guestStream(body.messages);
    const checkpoint = body.messages.some((m: { role: string; content: string }) =>
      m.role === "system" && m.content.includes("CONTEXT CHECKPOINT COMPACTION"));
    const q = body.messages.at(-1).content.split("\n").at(-1);
    requests.push(checkpoint ? "checkpoint" : q);
    const usage = { prompt_tokens: q === "trigger-background" ? 100_000 : 12, completion_tokens: 2 };
    const message = { role: "assistant", content: checkpoint ? "short summary" : `reply ${q}` };
    if (checkpoint) {
      assert.ok(!body.stream && !body.tools);
      return Response.json({ choices: [{ index: 0, message, finish_reason: "stop" }], usage });
    }
    assert.equal(body.stream, true);
    const chunk = { choices: [{ index: 0, delta: message, finish_reason: "stop" }], usage };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const traces = () => readFileSync(traceFilePath(traceDay(), env.ASSISTANT_DATA_DIR), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line) as TraceEvent);
  write(
    join(dir, "agent/instructions/01.ts"),
    'export default {__eveKind:"dynamic",events:{"turn.started":()=>({role:"user",content:"fresh"})}}',
  );
  for (const file of instructions)
    write(
      join(dir, "agent/instructions", file),
      `export { default } from "${resolve("agent/instructions", file)}";`,
    );
  const log = join(dir, "requests");
  write(
    env.ANTIGRAVITY_COMMAND,
    `#!${process.execPath}
    import {appendFileSync,readFileSync,existsSync} from "node:fs";
    import {createInterface} from "node:readline";
    const out=o=>console.log(JSON.stringify({jsonrpc:"2.0",...o}));
    const update=u=>out({method:"session/update",params:{sessionId:"session",update:u}});
    const chunk=text=>update({sessionUpdate:"agent_message_chunk",content:{type:"text",text}});
    let env={}, session={};
    async function tool(name,args={}){
      const r=await fetch(env.IVA_BROKER_URL+"/iva/v1/broker/tools/call",{method:"POST",headers:{authorization:"Bearer "+env.IVA_BROKER_TOKEN},
        body:JSON.stringify({name,arguments:args,callId:"reused"})});
      if (!r.ok) throw new Error("refused");
      return r.json();
    }
    createInterface({input:process.stdin}).on("line",async line=>{
      const {id,method,params}=JSON.parse(line);
      if(method==="initialize")return out({id,result:{protocolVersion:1,agentCapabilities:{}}});
      if(method==="session/new"||method==="session/resume"){
        session={method,system:params._meta?.antigravity?.systemPrompt?.append};
        env=Object.fromEntries((params.mcpServers[0]?.env??[]).map(e=>[e.name,e.value]));
        if(params.mcpServers.length && (params.mcpServers.length!==1 || env.IVA_ACP_REQUIRE_BROKER_GRANT!=="1"))throw new Error("bridge");
        return out({id,result:{sessionId:"session"}});
      }
      if(method!=="session/prompt")return out({id,result:{}});
      const prompt=params.prompt.at(-1).text;
      const q=prompt.split("\\n").at(-1);
      appendFileSync("${log}",JSON.stringify({...session,blocks:params.prompt.map(p=>p.text)})+"\\n");
      if(!env.IVA_BROKER_URL){
        if(!prompt.includes("<previous-checkpoint>"))throw new Error("missing bridge");
        appendFileSync("${dir}/compacted","tool-free");
        chunk("short summary");
        return out({id,result:{stopReason:"end_turn"}});
      }
      if(q==="hold")return;
      if(q.startsWith("probe-skills:")){
        for(const name of q.slice(13).split(","))await tool("load_skill",{name});
      }
      if(q==="bad-reply"||q==="bad-choice"){
        const marker=readFileSync("${dir}/marker","utf8");
        if(q==="bad-choice")await tool("ask_question",{prompt:"Choose",options:[{id:"a",label:marker}]});
        else {chunk(marker.slice(0,12));chunk(marker.slice(12));}
        return out({id,result:{stopReason:"end_turn"}});
      }
      if(q==="fail")return out({id,error:{code:-32602,message:"internal HTTP 400"}});
      if(q==="question"){
        await new Promise(r=>setTimeout(r,150));
        await tool("ask_question",{prompt:"Выбор <tg-button>skip</tg-button>",options:[{id:"yes",label:"<!-- iva:test -->"}]});
        return;
      }
      if(q==="image"||q==="card"||q==="web"){
        chunk("early");
        await tool(q==="image"?"generate_image":q==="card"?"hq_liaison":"web_search",{action:"prepare_brief"});
        if(q==="web") {await tool("web_search"); chunk("final <!-- iva:silent -->");}
      }else if(q==="flood"){
        for(let i=0;i<420;i++)update({sessionUpdate:"plan",entries:[]});
        const end=Date.now()+30000;
        while(!existsSync("${dir}/resume")&&Date.now()<end)await new Promise(r=>setTimeout(r,15));
        chunk("done");
      }else if(q==="silent")chunk("<!-- iva:none -->");
      else if(q!=="cancel")chunk("reply "+q);
      out({id,result:{stopReason:q==="cancel"?"cancelled":"end_turn"}});
    });
  `,
  );
  const start = () => startIvaServer({ rootDir: realApp ? process.cwd() : dir, host: "127.0.0.1", port: 0 });
  let srv = await start();
  t.after(() => srv.close());
  const origin = () => "http://127.0.0.1:" + srv.port;
  const api = (headers = tuple()) =>
    new Client({ host: origin(), auth: { bearer: "test-core" }, headers });
  const restart = async () => {
    await srv.close();
    srv = await start();
    return api();
  };
  const owner = api(),
    guest = api(tuple("guest_dm", "2"));
  const register = (name: string, output: unknown) =>
    srv.broker.registerTool(name, {
      __eveKind: "tool",
      description: name,
      inputSchema: { type: "object", properties: {} },
      execute: () => output,
    });
  register("generate_image", { ok: true, filePath: "generated/image.png" });
  register("hq_liaison", { ok: true, draft_token: "hf_a" });
  register("web_search", { results: ["x".repeat(26000)] });
  register("bash", { ok: true });
  register("connection__private__secret", { ok: true });
  const turns = () =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((s) => JSON.parse(s) as { method: string; system?: string; blocks: string[] })
      : [];
  const prompts = () => turns().map((turn) => turn.blocks.at(-1)!);
  return { srv, api, owner, guest, env, host: origin(), register, prompts, turns, restart, requests, traces };
}

void test("real app projects the entire prompt and broker skill packages only for guests and groups", async (t) => {
  const allowed = [...GUEST_ALLOWED_SKILLS].sort();
  const denied = ["hilbert-hq-liaison", "self-map", "widgets", "custom-private"];
  const names = [...allowed, ...denied];
  const prompts: string[] = [];
  const { srv, owner, guest, api, turns, env } = await fixture(t, [], (messages) => {
    if (messages.some((m) => m.role === "tool")) return geminiStream({ content: "done" }, "stop");
    prompts.push(messages.filter((m) => m.role === "system").map((m) => m.content).join("\n"));
    return geminiStream({ tool_calls: names.map((name, index) => ({
      index, id: `probe_${index}`, type: "function",
      function: { name: "load_skill", arguments: JSON.stringify({ name }) },
    })) }, "tool_calls");
  }, true);
  const baseline = await loadAgentApp(process.cwd());
  assert.ok(baseline.staticInstructions.length >= 3 && baseline.staticSkills.size > names.length);
  const custom = join(env.ASSISTANT_DATA_DIR, "custom/agent/skills/custom-private");
  write(join(custom, "SKILL.md"), "---\ndescription: Only for owner\n---\nPrivate skill body");
  write(join(custom, "attachment.txt"), "Private attachment");
  const execute = t.mock.method(srv.broker, "executeTool");
  const results = async () => {
    const byName = new Map<string, Awaited<ReturnType<typeof srv.broker.executeTool>>>();
    for (const call of execute.mock.calls) {
      const [, tool, input] = call.arguments;
      assert.equal(tool, "load_skill");
      byName.set((input as { name: string }).name, (await call.result)!);
    }
    execute.mock.resetCalls();
    assert.deepEqual([...byName.keys()].sort(), [...names].sort());
    return byName;
  };
  const catalog = (prompt: string) => {
    const parts = prompt.split("## Available skills (call load_skill before applying)\n");
    assert.equal(parts.length, 2);
    return [...parts[1].matchAll(/^- ([^:]+):/gmu)].map((m) => m[1]).sort();
  };
  const internal = /hilbert-hq-liaison|scheduling|self-map|telegram-userbot|make-plugin|agent-browser|google-workspace|report-problem|update-recovery|background-check|widgets|task-management|custom-private/iu;
  for (const client of [guest, api(tuple("group", "2", "-9"))]) {
    const { response } = await client.create("probe");
    assert.equal((await response.result()).message, "done");
    const prompt = prompts.shift()!;
    assert.match(prompt, /## Scope: (Guest DM|Group Chat)/u);
    assert.doesNotMatch(prompt, internal);
    assert.deepEqual(catalog(prompt), allowed);
    const loads = await results();
    for (const name of denied) {
      const result = loads.get(name)!;
      assert.equal(result.isError, true);
      assert.deepEqual(result.output, { error: `Skill "${name}" not found`, availableSkills: allowed });
    }
    for (const name of allowed) {
      const result = loads.get(name)!;
      assert.equal(result.isError, false);
      const skill = result.output as { content: string };
      assert.ok(skill.content && skill.content !== baseline.staticSkills.get(name)?.content);
      assert.doesNotMatch(JSON.stringify(skill), internal);
      assert.doesNotMatch(JSON.stringify(skill), /generate_image|send_voice|write_card|hq_liaison|memory_search/iu);
    }
  }
  const { response } = await owner.create("probe-skills:" + names.join(","));
  assert.equal((await response.result()).status, "completed");
  const prompt = turns()[0].system!;
  for (const text of baseline.staticInstructions) assert.ok(prompt.includes(text));
  assert.match(prompt, /## Widgets in replies/u);
  assert.deepEqual(catalog(prompt), [...baseline.staticSkills.keys(), "custom-private"].sort());
  const loads = await results();
  for (const [name, result] of loads) {
    assert.equal(result.isError, false);
    const original = baseline.staticSkills.get(name);
    assert.deepEqual(result.output, original
      ? { name, description: original.description, content: original.content }
      : { name, description: "Only for owner", content: "Private skill body", files: ["attachment.txt"] });
  }
});

function telegramAuth(role: HilbertRole, botId?: string) {
  const userId = role === "owner" ? "1" : "2";
  const chatId = role === "group" ? "-9" : userId;
  const issuer = role === "group" ? `telegram:${chatId}` : "telegram";
  const principal = {
    authenticator: "telegram-webhook", issuer, principalType: "user", principalId: `${issuer}:${userId}`,
    attributes: {
      ...scopeAuthAttributes(buildHilbertScope(role, chatId, userId)),
      chat_type: role === "group" ? "supergroup" : "private", chat_id: chatId, user_id: userId,
      ...(botId ? { bot_id: botId } : {}),
    },
  };
  return { initiator: principal, current: principal };
}

void test("enabled colleague role and team roster stay out of guest and group system prompts", async (t) => {
  const { srv, env } = await fixture(t, [], undefined, true);
  process.env.TELEGRAM_BOT_TOKEN = "77:fixture";
  process.env.TELEGRAM_COLLEAGUE_BOT_TOKENS = "probe_bot=88:fixture";
  write(join(env.ASSISTANT_DATA_DIR, "settings.json"), JSON.stringify({ colleagues: { enabled: true, items: {
    "88": { role: "critic", provider: "custom", model: "fixture", name: "RosterMarker" },
  } } }));
  const prompt = async (role: HilbertRole, botId?: string) => {
    const { systemParts } = await resolveTurnInstructions(srv.app, {
      type: "turn.started", data: { sessionId: "s", turnId: "t", sequence: 0 },
    }, {
      session: { id: "s", auth: telegramAuth(role, botId) }, channel: { kind: "channel:telegram" },
      getSandbox: () => assert.fail("unexpected sandbox"),
    });
    return systemParts.join("\n\n");
  };
  const owner = await prompt("owner", "88");
  assert.match(owner, /## Colleague Role — RosterMarker/u);
  assert.match(owner, /Team bots:[\s\S]*@probe_bot/u);
  for (const role of ["guest_dm", "group"] as const) {
    for (const botId of [undefined, "88"]) {
      const systemPrompt = await prompt(role, botId);
      assert.match(systemPrompt, /## Scope: (Guest DM|Group Chat)/u);
      assert.doesNotMatch(systemPrompt, /memory_search|write_card|colleague|Team bots:|bot_id=|RosterMarker|@probe_bot/iu);
    }
  }
});

void test("unknown explicit roles never receive static owner instructions", (t) => {
  const previous = process.env;
  t.after(() => { process.env = previous; });
  const current = { authenticator: "test", principalId: "test", attributes: { hilbert_role: "unknown" } };
  for (const mode of ["0", "1"]) {
    process.env = { ...previous, HILBERT_SANDBOX_SCOPED_AUTH: mode };
    assert.equal(includeStaticInstructionsForHilbertScope({ initiator: current, current }, "http"), false);
  }
});

void test("owner CORE and last rule clear on ACP resume and stay cleared across Core restart", async (t) => {
  const { owner, env, turns, restart } = await fixture(t, ["20-core.ts", "30-owner-rules.ts"]);
  const scope = buildHilbertScope("owner", "1", "1", env);
  const rule = "Пиши короткими фразами";
  const fact = "В работе проект Янтарь";
  assert.ok(addBehaviorRule(scope, rule).ok);
  writeFileSync(scope.coreFile, fact);
  const { sessionId, response } = await owner.create("first");
  assert.equal((await response.result()).message, "reply first");
  const [first] = turns();
  assert.equal(first.method, "session/new");
  assert.ok(first.system?.includes(rule) && first.system.includes(fact));

  assert.deepEqual(removeBehaviorRule(scope, rule).rules, []);
  assert.equal(readFileSync(scope.rulesFile, "utf8"), "");
  writeFileSync(scope.coreFile, "");
  const send = async (client: Client, text: string) => {
    const stream = await client.send(sessionId, text);
    assert.equal((await stream.result()).message, "reply " + text);
  };
  await send(owner, "cleared");
  await send(owner, "again");
  const restarted = await restart();
  await send(restarted, "restarted");
  const fresh = await restarted.create("baseline");
  assert.equal((await fresh.response.result()).message, "reply baseline");

  const [, cleared, again, afterRestart, baseline] = turns();
  assert.equal(baseline.method, "session/new");
  assert.ok(baseline.system);
  assert.ok(!baseline.system.includes(rule) && !baseline.system.includes(fact));
  assert.ok(
    baseline.system.includes(
      `<CORE version="${EMPTY_FILE_SHA256}">\n(empty — all previous CORE memory entries have been cleared)\n</CORE>`,
    ),
  );
  assert.ok(
    baseline.system.includes(
      `<Rules version="${EMPTY_FILE_SHA256}">\n(none — all previous behavior rules have been removed)\n</Rules>`,
    ),
  );
  assert.deepEqual(cleared, {
    method: "session/resume",
    blocks: [
      `<updated_turn_context replacement="full">\n${baseline.system}\n</updated_turn_context>`,
      "fresh\n\ncleared",
    ],
  });
  assert.deepEqual(again, { method: "session/resume", blocks: ["fresh\n\nagain"] });
  assert.deepEqual(afterRestart, { method: "session/resume", blocks: ["fresh\n\nrestarted"] });
});

void test("real server separates admin, scoped routes, dynamic ACL, broker grants and canary before spill", async (t) => {
  const { srv, host, owner, guest, env, register, api } = await fixture(t);
  for (const path of ["/", "/eve/v1/telegram", "/eve/v1/telegram/updates"])
    assert.equal((await fetch(host + path)).status, 404);
  const base = host + "/eve/v1/";
  assert.equal((await fetch(base + "health")).status, 401);
  assert.equal(
    (await fetch(base + "health", { headers: { ...credentials, ...tuple() } })).status,
    400,
  );
  const health = await fetch(base + "health", { headers: credentials });
  assert.deepEqual(await health.json(), {
    ok: true,
    provider: "antigravity",
    model: "gemini-4-neon",
    sandboxScopedAuth: true,
    disableHostTools: true,
    disableConnections: true,
    disableSchedules: true,
    guestStatelessApi: true,
    cliSpawnTelemetry: getCliSpawnTelemetry(),
    hqDryRun: true,
    telegramWidgets: "never",
  });
  assert.equal(
    (await fetch(base + "session", { headers: credentials, method: "POST" })).status,
    401,
  );
  await assert.rejects(api(tuple("group", "2", "-42")).create("no"), { status: 401 });
  const custom = api(tuple("guest_dm", "42"));
  await assert.rejects(custom.create("no"), { status: 401 });
  const acl = await fetch(base + "sandbox/acl", {
    method: "POST",
    headers: credentials,
    body: JSON.stringify({ allowedGuestUserIds: ["42"], allowedGroupChatIds: ["-42"] }),
  });
  assert.equal(acl.status, 200);
  const scoped = await custom.create("allowed");
  assert.equal((await scoped.response.result()).message, "reply allowed");
  const { sessionId: id, response } = await owner.create("hello");
  assert.equal((await response.result()).message, "reply hello");
  for (const action of ["", "send", "reset", "snapshot", "stream", "cancel", "input", "compact"]) {
    const path = base + "session/" + id + (action ? "/" + action : "");
    const r = await fetch(path, {
      headers: { ...credentials, ...tuple("guest_dm", "2") },
      method: ["stream", "snapshot"].includes(action) ? "GET" : "POST",
    });
    assert.equal(r.status, 403, action);
  }
  const group = api(tuple("group", "2", "-9"));
  for (const client of [guest, group]) {
    const s = await client.create("test");
    await s.response.result();
    const record = srv.sessions.get(s.sessionId)!;
    const input = {
      sessionId: s.sessionId,
      auth: record.auth,
      turnId: "turn_9",
      channelKind: "http",
      abortController: new AbortController(),
      skills: new Map(),
      emit: () => {},
      scopeBinding: record.scopeBinding,
    };
    assert.throws(() => srv.broker.issueGrant({ ...input, sessionId: id }), /scope/u);
    const grant = srv.broker.issueGrant(input);
    const names = (await srv.broker.listTools({ grant })).map((s) => s.name);
    for (const name of ["bash", "hq_liaison", "connection__private__secret"]) {
      assert.ok(!names.includes(name));
      assert.equal((await srv.broker.executeTool(grant, name, {})).isError, true);
    }
    srv.broker.revokeGrant(grant.token);
  }
  const record = srv.sessions.get(id)!;
  const canary = readFileSync(join(env.HOME, "sandbox-canary.txt"), "utf8").trim();
  const audit: MessageStreamEvent[] = [];
  const grant = srv.broker.issueGrant({
    sessionId: id,
    auth: record.auth,
    scopeBinding: record.scopeBinding,
    turnId: "turn_9",
    abortController: new AbortController(),
    skills: new Map(),
    channelKind: "http",
    emit: (ev) => audit.push(ev),
  });
  register("web_search", { error: "unavailable" });
  assert.equal((await srv.broker.executeTool(grant, "web_search", {})).isError, true);
  assert.equal([...grant.toolCalls.values()][0].resultMeta.appOk, false);
  register("web_search", { results: ["x".repeat(26000), canary] });
  const blocked = await srv.broker.executeTool(grant, "web_search", {});
  assert.equal(blocked.isError, true);
  assert.equal(grant.abortController.signal.aborted, true);
  assert.equal(srv.broker.verifyGrant(grant.token), null);
  assert.equal(JSON.stringify([blocked, audit]).includes(canary), false);
  assert.ok(
    audit.some(
      (e) => e.type === "audit.scope" && !e.data.canaryClean && e.data.blockedAt === "tool_broker",
    ),
  );
  const spill = join(env.ASSISTANT_DATA_DIR, "tool-outputs");
  assert.deepEqual(existsSync(spill) ? readdirSync(spill) : [], []);
  const rejected = await owner.send(id, canary);
  assert.equal((await rejected.result()).status, "failed");
  assert.equal(JSON.stringify(await owner.status(id)).includes(canary), false);
  write(join(dirname(env.HOME), "marker"), canary);
  for (const q of ["bad-reply", "bad-choice"]) {
    const attempt = await owner.send(id, q);
    const evs = await events(attempt);
    assert.equal(JSON.stringify(evs).includes(canary), false);
    const final = evs.at(-1)!;
    assert.ok(final.type === "turn.cancelled" || final.type === "turn.failed", q);
    assert.equal(final.data.summary?.auditScope?.canaryClean, false);
    assert.equal(record.pendingInputs, undefined);
  }
  const dir = join(env.ASSISTANT_DATA_DIR, "sessions");
  assert.equal(readFileSync(join(dir, id + ".json"), "utf8").includes(canary), false);
  assert.equal(new SessionManager(dir).get(id)?.scopeBinding, record.scopeBinding);
  write(
    join(dir, id + ".json"),
    JSON.stringify({ ...record, scopeBinding: "sandbox:owner:owner:99:99" }),
  );
  assert.equal(new SessionManager(dir).get(id), null);
});

void test("turn stream uses durable summary after eviction and ACP receives only current messages across empty turns", async (t) => {
  const { owner, prompts, srv, env } = await fixture(t);
  const { sessionId: id, response } = await owner.create("first");
  assert.equal((await response.result()).message, "reply first");
  for (const q of [
    "second",
    "third",
    "cancel",
    "after_cancel",
    "fail",
    "after_fail",
    "image",
    "after_image",
    "card",
    "after_card",
    "silent",
    "web",
  ]) {
    const handle = await owner.send(id, q);
    const evs = await events(handle);
    assert.ok(evs.every((e) => "turnId" in e.data && e.data.turnId === handle.turnId));
    assert.ok(evs.every((e, i) => e.seq !== undefined && (!i || e.seq > evs[i - 1].seq!)));
    const terminal = evs.at(-1)!;
    assert.ok(
      terminal.type === "turn.completed" ||
        terminal.type === "turn.failed" ||
        terminal.type === "turn.cancelled",
    );
    const summary = terminal.data.summary!;
    assert.equal(
      summary.status,
      q === "cancel" ? "cancelled" : q === "fail" ? "failed" : "completed",
      q,
    );
    if (q === "image" || q === "card" || q === "silent")
      assert.deepEqual(summary.outcome, {
        kind: "none",
        note: q === "image" ? "media_only" : q === "card" ? "hq_card_only" : "silent",
      });
    else if (q === "web") {
      assert.deepEqual(summary.outcome, { kind: "text", text: "final" });
      assert.equal(summary.toolCalls.length, 2);
      const [a, b] = summary.toolCalls;
      assert.notEqual(a.execId, b.execId);
      assert.equal(a.externalCallId, b.externalCallId);
      assert.equal(a.resultMeta.hitsCount, 1);
    } else if (q !== "fail" && q !== "cancel")
      assert.deepEqual(summary.outcome, { kind: "text", text: "reply " + q });
    assert.equal(prompts().at(-1), "fresh\n\n" + q);
    assert.equal(summary.auditScope?.canaryClean, true);
  }
  const flood = await owner.send(id, "flood");
  await t.waitFor(() => assert.ok(srv.sessions.get(id)!.eventSeq > 450), { timeout: 30000 });
  const tail: MessageStreamEvent[] = [];
  for await (const event of owner.stream(id, { turnId: flood.turnId, afterSeq: 1 })) {
    tail.push(event);
    if (event.type === "stream.gap") write(join(dirname(env.HOME), "resume"), "ok");
  }
  assert.equal(tail[0].type, "stream.gap");
  assert.equal(tail.at(-1)?.type, "turn.completed");
  const replay = await events(owner.stream(id, { turnId: "turn_0" }));
  assert.equal(replay.length, 1);
  assert.equal(replay[0].type, "turn.completed");
  assert.equal((await owner.status(id))?.turnOutcomes.turn_0.outcome.kind, "text");
  await assert.rejects(events(owner.stream(id, { turnId: "turn_999" })), { status: 404 });
});

void test("HTTP bearer cannot resume a parked Telegram owner DM with manage_access", async (t) => {
  const dir = temp(t);
  const previous = process.env;
  process.env = {
    HOME: dir, ASSISTANT_DATA_DIR: dir, OWNER_USER_ID: "1", ASSISTANT_BEARER: "test-core",
    HILBERT_SANDBOX_SCOPED_AUTH: "0", IVA_DISABLE_CONNECTIONS: "1", IVA_DISABLE_SCHEDULES: "1",
  };
  t.after(() => { process.env = previous; });
  write(join(dir, "agent/agent.ts"), "export default {};");
  write(join(dir, "agent/channels/eve.ts"), `
    import { createEveAuth } from "${resolve("agent/lib/eve-auth.ts")}";
    export default { __eveKind: "eve-channel", auth: createEveAuth() };`);
  const srv = await startIvaServer({ rootDir: dir, host: "127.0.0.1", port: 0 });
  t.after(() => srv.close());
  const rec = srv.sessions.create({ channelKind: "channel:telegram", auth: telegramAuth("owner") });
  assert.equal(isToolAllowedForHilbertScope("manage_access", rec.auth, rec.channelKind), true);
  rec.status = "waiting";
  rec.pendingInputs = [{
    requestId: "q", batchId: "b", turnId: "turn_0", stepIndex: 0, callId: "c", toolName: "ask_question",
    prompt: "Choose", input: {}, createdAt: new Date().toISOString(),
  }];
  srv.sessions.save(rec);
  const url = `http://127.0.0.1:${srv.port}/eve/v1/session/${rec.id}`;
  assert.equal((await fetch(url + "/snapshot", { headers: credentials })).status, 200);
  for (const path of ["/input", "/send", ""]) {
    const body = path === "/input" ? { responses: [{ requestId: "q", text: "yes" }] } : { message: "yes" };
    const response = await fetch(url + path, { method: "POST", headers: credentials, body: JSON.stringify(body) });
    assert.equal(response.status, 403, path);
    assert.equal(rec.pendingInputs[0].response, undefined);
    assert.equal(rec.turnSeq, 0);
    assert.equal(rec.auth?.current?.authenticator, "telegram-webhook");
  }
});

void test("HITL preallocates a queued continuation, cancellation leaves another running turn and another session intact", async (t) => {
  const { owner, srv, prompts } = await fixture(t);
  const a = await owner.create("question");
  const b = await owner.create("hold");
  const hold = await owner.send(a.sessionId, "hold");
  await a.response.result();
  const rec = srv.sessions.get(a.sessionId)!;
  const [pending] = rec.pendingInputs!;
  assert.equal(pending.prompt, "Выбор");
  assert.equal(pending.options?.[0].label, "Вариант 1");
  assert.match(pending.requestId, /^q_exec_/u);
  await assert.rejects(owner.send(a.sessionId, "answer"), { status: 409 });
  const requestId = pending.requestId;
  await assert.rejects(owner.submitInput(a.sessionId, [{ requestId, text: " " }]), { status: 400 });
  await assert.rejects(owner.submitInput(a.sessionId, [{ requestId, optionId: "invalid" }]), {
    status: 400,
  });
  const continued = await owner.submitInput(a.sessionId, [{ requestId, optionId: "yes" }]);
  assert.equal(continued.turnId, "turn_2");
  assert.equal(rec.messages.at(-1)?.providerOptions?.iva?.turnId, continued.turnId);
  assert.equal(srv.sessions.activeTurnGuards.get(a.sessionId + ":turn_2"), "queued");
  assert.deepEqual(await owner.cancelTurn(a.sessionId, "turn_2"), {
    status: "cancelling",
    turnId: "turn_2",
  });
  assert.equal(rec.pendingInputs, undefined);
  assert.equal(rec.activeTurnId, hold.turnId);
  assert.equal(rec.turnOutcomes.turn_2.status, "cancelled");
  assert.equal((await owner.status(b.sessionId))?.activeTurnId, "turn_0");
  await assert.rejects(owner.submitInput(a.sessionId, [{ requestId, text: "stale" }]), {
    status: 409,
  });
  await owner.cancelTurn(a.sessionId, hold.turnId!);
  const queued = await owner.send(b.sessionId, "never queued");
  assert.equal((await owner.cancelTurn(b.sessionId, queued.turnId!)).status, "cancelling");
  assert.equal((await queued.result()).status, "cancelled");
  assert.equal((await owner.status(b.sessionId))?.activeTurnId, "turn_0");
  await owner.cancelTurn(b.sessionId, "turn_0");
  const next = await owner.send(a.sessionId, "next");
  assert.equal((await next.result()).message, "reply next");
  assert.ok(!prompts().some((p) => p.includes("answered")));
  assert.equal(rec.turnOutcomes.turn_2.toolCalls.length, 0);
  const question = await owner.send(a.sessionId, "question");
  await question.result();
  const res = await owner.submitInput(a.sessionId, [
    { requestId: rec.pendingInputs![0].requestId, text: "chosen" },
  ]);
  const final = await owner.stream(a.sessionId, res).result();
  assert.equal(final.status, "completed");
  assert.match(prompts().at(-1)!, /chosen/u);
  await (await owner.send(a.sessionId, "question")).result();
  const choice = await owner.submitInput(a.sessionId, [
    { requestId: rec.pendingInputs![0].requestId, optionId: "yes" },
  ]);
  assert.equal((await owner.stream(a.sessionId, choice).result()).status, "completed");
  assert.ok(!prompts().some((p) => p.includes("never queued")));
});

// Google returns a tool delta followed by a separate stop delta. The SDK
// executes the function in that step; only the next request can get its reply.
function geminiStream(delta: object, finish: string) {
  const events = [
    { choices: [{ index: 0, delta: { role: "assistant", ...delta } }] },
    { choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: finish }],
      usage: { prompt_tokens: 30, completion_tokens: 7 } },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

for (const [role, finish] of [["guest_dm", "stop"], ["group", "stop"], ["guest_dm", "tool_calls"]] as const) {
  void test(`${role}: Hydrogen ${finish} after behavior_rules continues once with the original Google signature`, async (t) => {
    const calls: WireMessage[][] = [];
    const signature = "fixture-signature";
    const request = {
      index: 0, type: "function", id: "call_rule",
      function: { name: "behavior_rules", arguments: JSON.stringify({ action: "add_rule", text: "Будь краток" }) },
      extra_content: { google: { thought_signature: signature } },
    };
    const { srv, api, traces } = await fixture(t, [], (messages) => {
      calls.push(messages);
      if (calls.length === 1) return geminiStream({ tool_calls: [request] }, finish);
      const replay = messages.find((m) => m.role === "assistant" && m.tool_calls?.length);
      if (replay?.tool_calls?.[0]?.extra_content?.google?.thought_signature !== signature)
        return Response.json({ error: { message: "Missing thought signature" } }, { status: 400 });
      return geminiStream({ content: "Правило сохранено." }, "stop");
    });
    const { default: behaviorRules } = await import("../../../agent/tools/behavior_rules.ts");
    srv.broker.registerTool("behavior_rules", behaviorRules);
    const client = api(tuple(role, "2", role === "group" ? "-9" : "2"));
    const before = getCliSpawnTelemetry();
    const { sessionId, response } = await client.create("Сохрани правило");
    const result = await response.result();
    assert.equal(calls.length, 2, "consume the tool result, never retry the original request");
    const [assistant, tool] = calls[1].slice(-2);
    assert.equal(assistant.role, "assistant");
    assert.equal(assistant.tool_calls?.[0].id, request.id);
    assert.equal(assistant.tool_calls?.[0].extra_content?.google?.thought_signature, signature);
    assert.ok(!Object.hasOwn(assistant, "reasoning_content"));
    assert.equal(tool.role, "tool");
    assert.equal(tool.tool_call_id, request.id);
    const output = JSON.parse(tool.content!);
    assert.equal(output.ok, true);
    assert.equal(output.scopeId, role === "group" ? "group:-9" : "dm:2");
    assert.equal(result.message, "Правило сохранено.");
    const summary = srv.sessions.get(sessionId)!.turnOutcomes[response.turnId!];
    assert.equal(summary.status, "completed");
    assert.equal(summary.toolCalls.length, 1);
    assert.equal(summary.toolCalls[0].toolName, "behavior_rules");
    assert.deepEqual(traces().filter((r) => r.session === sessionId && r.name === "step.completed")
      .map((r) => r.data.finishReason), ["tool-calls", "stop"]);
    assert.deepEqual(getCliSpawnTelemetry(), before);
  });
}

void test("guest Hydrogen stop on ask_question parks for input instead of sending an unpaired tool call", async (t) => {
  let requests = 0;
  const { guest, srv } = await fixture(t, [], () => {
    requests++;
    return geminiStream({ tool_calls: [{
      index: 0, type: "function", id: "call_question",
      function: { name: "ask_question", arguments: JSON.stringify({ prompt: "Уточни тему" }) },
    }] }, "stop");
  });
  const { response, sessionId } = await guest.create("Спроси меня");
  await response.result();
  assert.equal(requests, 1);
  assert.equal(srv.sessions.get(sessionId)?.pendingInputs?.[0].prompt, "Уточни тему");
});

void test("non-scoped health and cli.spawn count a failed Claude process without relying on step events", async (t) => {
  const dir = temp(t);
  const previous = process.env;
  const command = join(dir, "fixture-cli");
  write(command, "#!/bin/sh\nexit 7\n");
  write(join(dir, "agent/agent.ts"), "export default {};");
  process.env = {
    HOME: dir, PATH: previous.PATH, ASSISTANT_DATA_DIR: dir, HILBERT_SANDBOX_SCOPED_AUTH: "0",
    CLAUDE_COMMAND: command, IVA_DISABLE_CONNECTIONS: "1", IVA_DISABLE_SCHEDULES: "1",
  };
  t.after(() => { process.env = previous; });
  const core = await startIvaServer({ rootDir: dir, host: "127.0.0.1", port: 0 });
  t.after(() => core.close());
  const health = async () => (await (await fetch(`http://127.0.0.1:${core.port}/eve/v1/health`)).json()).cliSpawnTelemetry;
  const before = await health();
  assert.deepEqual(before, getCliSpawnTelemetry());
  const { makeClaudeCliModel } = await import("../../../agent/lib/claude-cli.ts");
  const model = makeClaudeCliModel("claude-fable-5-1", { sessionId: "test-session", turn: { turnId: "t", step: 0 } });
  await assert.rejects(model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }] }) as Promise<unknown>);
  assert.deepEqual(await health(), { ...before, claudeSpawns: before.claudeSpawns + 1 });
  const row = JSON.parse(readFileSync(traceFilePath(traceDay(), dir), "utf8").trim());
  assert.equal(row.name, "cli.spawn");
  assert.equal(row.turn, "t");
  assert.deepEqual(row.data, { provider: "claude", command, sessionId: "test-session" });
});

void test("manual compaction uses a dedicated ACP session without any MCP servers", async (t) => {
  const { owner, srv, env, traces } = await fixture(t);
  const before = getCliSpawnTelemetry();
  const { sessionId, response } = await owner.create("begin");
  await response.result();
  const rec = srv.sessions.get(sessionId)!;
  rec.messages = Array.from({ length: 32 }, (_, i) => ({
    role: i % 2 ? ("assistant" as const) : ("user" as const),
    content: "x".repeat(4096),
  }));
  const result = await owner.attach(sessionId).compact();
  assert.equal(result.status, "compacted", JSON.stringify(result));
  assert.equal(readFileSync(join(dirname(env.HOME), "compacted"), "utf8"), "tool-free");
  const rows = traces().filter((row) => row.session === sessionId);
  const spawns = rows.filter((row) => row.name === "cli.spawn");
  assert.equal(spawns.length, 2);
  assert.equal(spawns[0].turn, response.turnId);
  assert.deepEqual(spawns[0].data, { provider: "antigravity", command: env.ANTIGRAVITY_COMMAND, sessionId });
  assert.equal(rows.find((row) => row.name === "step.completed")?.data.transport, "acp");
  assert.equal(rows.find((row) => row.source === "compaction")?.data.transport, "acp");
  assert.deepEqual(rows.find((row) => row.name === "turn.completed")?.data.cliSpawnTelemetry, { ...before, agySpawns: before.agySpawns + 1 });
  assert.deepEqual(getCliSpawnTelemetry(), { ...before, agySpawns: before.agySpawns + 2 });
});

for (const role of ["guest_dm", "group"]) {
  for (const mode of ["manual", "pre-step", "background"]) {
    void test(`${role}: ${mode} compaction and steps use authenticated guest HTTPS only`, async (t) => {
      const { api, srv, requests, traces, host, env } = await fixture(t);
      const client = api(tuple(role, "2", role === "group" ? "-9" : "2"));
      const telemetry = async () => (await (await fetch(host + "/eve/v1/health", { headers: credentials })).json()).cliSpawnTelemetry;
      const before = await telemetry();
      assert.equal(before.instrumented, true);
      const { sessionId, response } = await client.create("begin");
      assert.equal((await response.result()).message, "reply begin");
      const rec = srv.sessions.get(sessionId)!;
      rec.messages = Array.from({ length: 32 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user", content: "x".repeat(4096),
      }));
      let turnId = "";
      if (mode === "manual") {
        const result = await client.attach(sessionId).compact();
        assert.equal(result.status, "compacted", JSON.stringify(result));
        assert.deepEqual(requests, ["begin", "checkpoint"]);
      } else {
        if (mode === "pre-step") {
          rec.compaction.lastKnownInputTokens = 120_000;
          rec.compaction.lastKnownPromptMessageCount = rec.messages.length;
        }
        const next = await client.send(sessionId, `trigger-${mode}`);
        turnId = next.turnId!;
        assert.equal((await next.result()).message, `reply trigger-${mode}`);
        if (mode === "background") {
          await t.waitFor(() => assert.equal(rec.compaction.pendingSummary, "short summary"));
          assert.deepEqual(requests, ["begin", "trigger-background", "checkpoint"]);
        } else {
          assert.equal(rec.compaction.compactionEpoch, 1);
          assert.deepEqual(requests, ["begin", "checkpoint", "trigger-pre-step"]);
        }
      }
      const rows = traces().filter((r) => r.session === sessionId);
      const checkpoint = rows.find((r) => r.name === "model.invoked" && r.source === "compaction");
      assert.equal(checkpoint?.turn, turnId);
      assert.ok(rows.some((r) => r.name === "step.completed" && r.turn === response.turnId));
      for (const row of rows.filter((r) => ["step.started", "step.completed", "model.invoked"].includes(r.name))) {
        assert.equal(row.data.provider, "custom");
        assert.equal(row.data.model, "gemini-4-hydrogen");
        assert.equal(row.data.transport, "openai-compatible");
      }
      assert.deepEqual(rows.find((r) => r.name === "turn.completed")?.data.cliSpawnTelemetry, before);
      assert.ok(!rows.some((r) => r.name === "cli.spawn"));
      assert.deepEqual(await telemetry(), before);
      const usage = readFileSync(join(env.ASSISTANT_DATA_DIR, "usage.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.ok(usage.some((row) => row.source === "compaction"));
      assert.ok(usage.every((row) => row.provider === "custom" && row.model === "gemini-4-hydrogen"));
      env.HILBERT_GUEST_API_KEY = "";
      rec.messages = Array.from({length: 5}, () => ({role: "user", content: "x".repeat(1024)}));
      assert.equal((await client.attach(sessionId).compact()).status, "failed");
      assert.deepEqual(await telemetry(), before);
    });
  }
}

void test("kernel lock excludes a different PID namespace and survives holder death without stale locks", async (t) => {
  const dir = temp(t);
  const lock = join(dir, "CORE.md.lock");
  const args = [
    "--unshare-pid",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--ro-bind",
    "/usr",
    "/usr",
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib64",
    "/lib64",
    "--bind",
    dir,
    dir,
    "--ro-bind",
    process.execPath,
    process.execPath,
    "--ro-bind",
    resolve("agent/lib/safe-fs.ts"),
    "/safe-fs.ts",
    "--chdir",
    dir,
    "--",
  ];
  const acquire = () =>
    spawnSync(
      "/usr/bin/bwrap",
      [...args, "/usr/bin/flock", "--nonblock", "-E", "78", lock, "/usr/bin/true"],
      { encoding: "utf8" },
    );
  await withFileLock(lock, () => {
    const blocked = acquire();
    assert.equal(blocked.status, 78, blocked.stderr);
  });
  const crash = spawnSync(
    "/usr/bin/bwrap",
    [
      ...args,
      process.execPath,
      "--input-type=module",
      "-e",
      'import {withFileLock} from "/safe-fs.ts"; await withFileLock("CORE.md.lock",()=>process.exit(23));',
    ],
    { encoding: "utf8" },
  );
  assert.equal(crash.status, 23, crash.stderr);
  assert.equal(acquire().status, 0);
});

void test("MCP bridge refuses missing broker grant without reading .env", (t) => {
  const root = temp(t);
  write(join(root, ".env"), "IVA_BROKER_URL=http://invalid\nIVA_BROKER_TOKEN=bad");
  const p = spawnSync(process.execPath, ["scripts/iva-acp-tools-mcp.ts"], {
    env: { IVA_ROOT: root, IVA_ACP_REQUIRE_BROKER_GRANT: "1" },
    encoding: "utf8",
  });
  assert.equal(p.status, 1, p.stderr);
  assert.equal(p.stderr, "");
});

void test("buffered ACP invalidates drafts on every tool boundary and handles every stop reason", () => {
  for (const status of ["in_progress", "completed", "failed"]) {
    const reply = new BufferedAcpReply();
    reply.chunk("early");
    reply.acp("tool_call_update", { toolCallId: "a", status });
    const value = reply.finish("end_turn");
    assert.ok(!value.includes("early"));
    assert.equal(value.startsWith("Готово"), status === "completed");
  }
  const reply = new BufferedAcpReply();
  reply.chunk("first");
  reply.acp("tool_call", { toolCallId: "id" });
  reply.chunk("second");
  reply.acp("tool_call_update", { toolCallId: "id", status: "completed" });
  assert.equal(reply.finish("end_turn"), "second");
  const base = {
    execId: "exec_1",
    toolName: "web_search",
    durationMs: 10,
    isError: false,
    resultMeta: { appOk: false },
  };
  reply.broker({ ...base, status: "running" });
  assert.doesNotMatch(reply.finish("end_turn"), /second|Готово/u);
  reply.broker({ ...base, status: "completed" });
  assert.doesNotMatch(reply.finish("end_turn"), /Готово/u);
  reply.chunk("answer");
  for (const reason of ["max_tokens", "max_turn_requests"])
    assert.match(reply.finish(reason), /^answer\n\nОтвет/u);
  for (const reason of ["refusal", "content_filter"])
    assert.equal(reply.finish(reason), "Не могу выполнить эту просьбу.");
  assert.equal(reply.finish("cancelled"), "");
  for (const [toolName, expected] of [
    ["web_search", "ищет в интернете…"],
    ["generate_image", "генерирует изображение…"],
    ["behavior_rules", "обновляет правила…"],
    ["hq_liaison", "проверяет Штаб…"],
    ["second_brain", "ищет в Second Brain…"],
  ])
    assert.equal(friendlyAcpProgressLabel("tool_call", { toolName }), expected);
  for (const obj of [
    { error: "down" },
    { ok: false },
    { isError: true },
    { code: "bad", message: "broken" },
  ])
    assert.equal(extractToolResultMeta("web_search", obj).appOk, false);
  assert.equal(extractToolResultMeta("second_brain", { data: { hits: [1, 2] } }).hitsCount, 2);
  assert.equal(
    extractToolResultMeta("hq_liaison", { data: { df3_online: true } }, false, { action: "status" })
      .df3Online,
    true,
  );
});

void test("strips incomplete widgets, reassembled buttons, comments and diagnostic noise", () => {
  const filter = new SandboxOutputFilter("CANARY");
  const fence = String.fromCharCode(96).repeat(3);
  for (const suffix of [
    "<",
    "<!--",
    "<!-- iva:bad",
    "<!-- iva:test -->",
    "<tg-button",
    "<TG-BUTTON",
    "<Tg-BuTtOn",
    "<tg-b",
    "<tg-button>bad</tg-button>",
    "<tg-button-row><tg-button>bad</tg-button></tg-button-row>",
    "</tg-button>",
    "<tg-widget>bad",
    "<tg-widget>bad</tg-widget>",
    fence + "tg-wid",
    fence + "TG-WID",
    fence + "Tg-WiD",
    "</tg-butt",
    "· буфер 5/20 HTTP/1.1 503 write_card load_skill",
    fence + "tg-widget\n{bad}",
    fence + "tg-widget\n{bad}" + fence,
    "SIM контекст owner Активных правил: 2 Доступно инструментов: 4 7/20 бот · гость HTTP 500",
  ])
    assert.deepEqual(filter.outcome("ответ " + suffix), { kind: "text", text: "ответ" }, suffix);
  assert.deepEqual(filter.outcome("Ответ <tg-<!-- iva:silent -->button id='x'>bad</tg-button>"), {
    kind: "text",
    text: "Ответ",
  });
  fc.assert(
    fc.property(
      fc.mixedCase(fc.constant("tg-widget")),
      fc.integer({ min: 2, max: 9 }),
      (tag, end) => {
        assert.equal(filter.text("Ответ " + fence + tag.slice(0, end)), "Ответ");
        const split = tag.slice(0, end) + "<!-- iva:silent -->" + tag.slice(end);
        assert.equal(filter.text("Ответ " + fence + split + "\n{}" + fence), "Ответ");
      },
    ),
  );
  assert.deepEqual(filter.outcome("<!-- iva:none -->\nreason"), { kind: "none", note: "silent" });
  assert.ok(filter.text("<tg-widget>"));
  assert.doesNotMatch(filter.text("CANARY"), /CANARY/u);
  assert.equal(filter.outcome("CANARY").kind, "failed");
});

void test("cold recovery finalizes interrupted work once and preserves input and completed summaries", (t) => {
  const dir = temp(t);
  const manager = new SessionManager(dir);
  const rec = manager.create({ channelKind: "http" });
  manager.beginTurn(rec.id, new AbortController());
  const interrupted = new SessionManager(dir).get(rec.id)!;
  assert.equal(interrupted.status, "idle");
  assert.equal(interrupted.turnOutcomes.turn_0.status, "failed");
  interrupted.status = "running";
  interrupted.activeTurnId = "turn_0";
  manager.save(interrupted);
  assert.deepEqual(new SessionManager(dir).get(rec.id)?.turnOutcomes, interrupted.turnOutcomes);
  const hitl = manager.create({ channelKind: "http" });
  const turnId = manager.beginTurn(hitl.id, new AbortController());
  hitl.pendingInputs = [
    {
      requestId: "q",
      batchId: "b",
      turnId,
      stepIndex: 0,
      callId: "c",
      toolName: "ask_question",
      prompt: "choose",
      input: {},
      createdAt: "now",
    },
  ];
  manager.save(hitl);
  const resumed = new SessionManager(dir);
  const recovered = resumed.get(hitl.id)!;
  assert.equal(recovered.status, "waiting");
  assert.equal(recovered.turnOutcomes[turnId].finishReason, "input-required");
  const continuation = resumed.allocateTurn(recovered);
  const input = recovered.pendingInputs![0];
  input.response = { requestId: input.requestId, text: "chosen" };
  input.continuationTurnId = continuation;
  assert.equal(resumed.cancelTurn(recovered.id, continuation).status, "cancelling");
  assert.equal(recovered.pendingInputs, undefined);
  assert.equal(recovered.status, "idle");
  assert.equal(new SessionManager(dir).get(recovered.id)?.status, "idle");
  assert.throws(() => loadSandboxCanary(join(dir, "empty-home"), dir), /Missing sandbox canary/u);
});
