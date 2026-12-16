import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import fc from "fast-check";
import { Client, type MessageStreamEvent, type StreamHandle } from "./client.ts";
import { startIvaServer } from "./server.ts";
import { SessionManager } from "./sessions.ts";
import { SandboxOutputFilter, loadSandboxCanary } from "./sandbox-output-filter.ts";
import { extractToolResultMeta } from "./tool-broker.ts";
import { EMPTY_FILE_SHA256, withFileLock } from "../../../agent/lib/safe-fs.ts";
import { buildHilbertScope } from "../../../agent/lib/hilbert-scope.ts";
import { addBehaviorRule, removeBehaviorRule } from "../../../agent/lib/hilbert-behavior.ts";
import {
  acpBwrapArgs,
  openAcpSeccompFd,
  ensureScopeAcpHome,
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

// The transport, model middleware, session persistence, broker and HTTP client
// run unmodified. Only the remote model and external services are fixtures.
async function fixture(t: TestContext, instructions: string[] = []) {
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
    HILBERT_ACP_BWRAP_SCOPE: "0",
    IVA_ACP_REQUIRE_BROKER_GRANT: "1",
    IVA_DISABLE_CONNECTIONS: "1",
    IVA_DISABLE_SCHEDULES: "1",
    IVA_DISABLE_CATCHUP: "1",
    EVE_DEV: "1",
    TELEGRAM_WIDGETS: "never",
    HQ_DRY_RUN: "1",
    MODEL_PROVIDER: "antigravity",
    ANTIGRAVITY_MODEL: "gemini-4-neon",
    ANTIGRAVITY_COMMAND: join(dir, "agy.mjs"),
    ANTIGRAVITY_PERMISSIONS: "sandbox",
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
  write(
    join(dir, "agent/agent.ts"),
    `
    import {makeTextModel} from "${resolve("agent/provider.ts")}";
    export default {model:{__eveKind:"dynamic",events:{"step.started":(_ev,ctx)=>({
      model:makeTextModel({model:"gemini-4-neon",provider:"antigravity",sessionId:ctx.session.id,chatModelSeesImages:async()=>true})
    })}}};
  `,
  );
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
  const start = () => startIvaServer({ rootDir: dir, host: "127.0.0.1", port: 0 });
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
  return { srv, api, owner, guest, env, host: origin(), register, prompts, turns, restart };
}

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
    acpBwrapScope: false,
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

void test("manual compaction uses a dedicated ACP session without any MCP servers", async (t) => {
  const { owner, srv, env } = await fixture(t);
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
});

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

void test("nested bwrap enforces RO vault, private OAuth, isolated mounts, seccomp and Landlock TCP binds", (t) => {
  const dir = temp(t);
  const core = join(dir, "core-home"),
    vault = join(dir, "shared/data/scopes/dm-9"),
    root = join(dir, "runtime");
  const binary = join(dir, "probe");
  mkdirSync(root);
  mkdirSync(vault, { recursive: true });
  const secretPaths = [
    "core-home/sandbox-canary.txt",
    "core-home/scopes/owner/private",
    "shared/vault/private",
    "shared/data/sessions/private",
    "shared/data/hilbert-access.json",
    "shared/data/hq-drafts.json",
    "shared/data/custom/private",
    "shared/data/tool-outputs/private",
  ].map((file) => join(dir, file));
  for (const path of secretPaths) write(path, "hidden");
  write(join(dir, "credential"), "hidden");
  secretPaths.push("/run/hilbert-sandbox-creds/core.bearer");
  for (const name of ["antigravity-oauth-token", "credential-user-scope"])
    write(join(core, ".gemini/antigravity-cli", name), "template");
  const home = ensureScopeAcpHome("dm-9", core);
  const token = join(home, ".gemini/antigravity-cli/antigravity-oauth-token");
  assert.equal(statSync(token).mode & 0o777, 0o600);
  writeFileSync(token, "refreshed");
  ensureScopeAcpHome("dm-9", core);
  assert.equal(readFileSync(token, "utf8"), "refreshed");
  assert.throws(() => ensureScopeAcpHome("../owner", core));
  const args = acpBwrapArgs(vault, home, root);
  assert.equal(args[args.indexOf("--seccomp") + 1], "3");
  assert.ok(args.includes("/opt/hilbert-sandbox-bin/agy"));
  const source = `
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <stdio.h>

static int check_tcp_bind(unsigned short port) {
  int fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (fd == -1) return 1;
  struct sockaddr_in addr = {
    .sin_family = AF_INET,
    .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
    .sin_port = htons(port),
  };
  int result = bind(fd, (struct sockaddr *)&addr, sizeof(addr));
  if (port == 0) {
    socklen_t len = sizeof(addr);
    if (result != 0 || listen(fd, 1) != 0 ||
        getsockname(fd, (struct sockaddr *)&addr, &len) != 0 || !addr.sin_port) {
      perror("ephemeral TCP listener");
      return 1;
    }
  } else if (result != -1 || errno != EACCES) {
    fprintf(stderr, "bind(127.0.0.1:%u) expected EACCES, got %d (errno %d)\\n", port, result, errno);
    return 1;
  }
  return close(fd);
}

int main(void) {
  int calls[] = {SYS_io_uring_setup, SYS_io_uring_enter, SYS_io_uring_register};
  for (int i = 0; i < 3; i++)
    if (syscall(calls[i], -1, 0, 0, 0, 0, 0) != -1 || errno != EPERM) return 10+i;
  if (check_tcp_bind(0)) return 13;
  if (check_tcp_bind(18742)) return 14;
  if (check_tcp_bind(8725)) return 15;
  if(open("blocked",O_CREAT|O_WRONLY,0600)!=-1 || errno!=EROFS) return 20;
  int token = open("${token}", O_RDWR);
  if (token == -1 || write(token, "new-token", 9) != 9 || close(token)) return 21;
  if(getenv("GEMINI_API_KEY")||getenv("ASSISTANT_BEARER"))return 22;
  ${secretPaths.map((path) => 'if(access("' + path + '",F_OK)!=-1 || errno!=ENOENT)return 23;').join("\n")}
  puts("EPERM x3 TCP :0 OK EACCES x2 EROFS ENOENT"); return 0;
}`;
  const cc = spawnSync("/usr/bin/gcc", ["-x", "c", "-", "-o", binary], {
    input: source,
    encoding: "utf8",
  });
  assert.equal(cc.status, 0, cc.stderr);
  const fd = openAcpSeccompFd();
  try {
    assert.ok(statSync("/proc/self/fd/" + fd).nlink === 0);
  } finally {
    closeSync(fd);
  }
  // bwrap closes inherited fds. Open the unlinked BPF inside the outer namespace.
  const outer = spawnSync(
    "/usr/bin/bwrap",
    [
      "--unshare-pid",
      "--proc",
      "/proc",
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
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--bind",
      dir,
      dir,
      "--ro-bind",
      process.cwd(),
      process.cwd(),
      "--ro-bind",
      process.execPath,
      process.execPath,
      "--ro-bind",
      binary,
      "/opt/hilbert-sandbox-bin/agy",
      "--ro-bind",
      join(dir, "credential"),
      secretPaths.at(-1)!,
      "--chdir",
      process.cwd(),
      "--",
      process.execPath,
      "--input-type=module",
      "-e",
      `
      import {spawnSync} from "node:child_process";
      import {openAcpSeccompFd} from "./agent/lib/antigravity-acp.ts";
      const child=spawnSync("/usr/bin/bwrap",${JSON.stringify(args)},{stdio:["ignore","inherit","inherit",openAcpSeccompFd()]});
      process.exitCode=child.status??99;`,
    ],
    { encoding: "utf8", env: { GEMINI_API_KEY: "polluted", ASSISTANT_BEARER: "polluted" } },
  );
  assert.equal(outer.status, 0, outer.stderr);
  assert.match(outer.stdout, /EPERM x3 TCP :0 OK EACCES x2 EROFS ENOENT/u);
  assert.equal(readFileSync(token, "utf8"), "new-token");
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
