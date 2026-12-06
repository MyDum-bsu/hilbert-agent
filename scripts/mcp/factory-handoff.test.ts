import "../lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveAntigravityMcpServers } from "../../agent/provider.ts";
import { createSuperbotDispatcher, loadSuperbotEnv } from "./superbot-tools.ts";

const { stepModelChoice } = await import("../../agent/agent.ts");
const prepare = "prepare_factory_handoff";
const status = "read_factory_status";
const operatorCalls = [
  ["factory_enqueue_draft", {
    repo_id: "factory-repo", channel: "ops/factory", title: "Queue draft",
    summary: "Prepare the bounded change.", brief: "Use the normal draft lane.", priority: "high", needs: ["task-1"],
  }],
  ["factory_prioritize", {
    repo_id: "factory-repo", task_id: "task-42", priority: "high", reason: "Owner-marked urgent work.",
  }],
  ["factory_pause_slot", { repo_id: "factory-repo", reason: "Pause for owner review." }],
  ["factory_unblock_slot", { repo_id: "factory-repo", task_id: "task-42", reason: "The blocker is cleared." }],
] as const;
const operatorNames = operatorCalls.map(([name]) => name);
const allFactoryNames = [prepare, status, ...operatorNames];
const kinds = ["idea", "spec_draft", "context_note", "cto_brief"];
const draft = { target_topic: "factory", kind: "idea", title: "Refresh the index", summary: "Add missing fields", body: "Document the new fields.", source_refs: ["note-42"] };
const origin = "http://127.0.0.1:9187";
const owner = "701";
type Role = "owner" | "guest_dm" | "group" | "absent";
type TelegramCard = {
  chat_id: string | number;
  text: string;
  reply_markup: { inline_keyboard: { callback_data: string; text: string }[][] };
};

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "factory-mcp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vault = join(dir, "vault");
  const data = join(dir, "data");
  const settings = { ASSISTANT_VAULT_DIR: vault, ASSISTANT_DATA_DIR: data, TELEGRAM_ALLOWED_USER_IDS: owner };
  for (const [key, value] of Object.entries(settings)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const config = { FACTORY_HANDOFF_URL: origin, FACTORY_HANDOFF_TOKEN_FILE: join(dir, "factory.token") };
  writeFileSync(config.FACTORY_HANDOFF_TOKEN_FILE, "test-factory-bearer\n", { mode: 0o600 });
  const envFile = join(dir, ".env");
  writeFileSync(envFile, `TELEGRAM_ALLOWED_USER_IDS=${owner}\nTELEGRAM_BOT_TOKEN=12345:test-bot\n`);

  function choice(role: Role, alternateChat?: string) {
    const uid = role === "owner" ? owner : "42";
    const chat = alternateChat ?? (role === "group" ? "-10042" : uid);
    const id = role === "owner" ? "owner" : role === "group" ? `group-${chat}` : `dm-${uid}`;
    const actor = { authenticator: "telegram-webhook", attributes: {
      chat_type: role === "group" ? "supergroup" : "private", user_id: uid, chat_id: chat,
      iva_role: role, iva_scope_id: id, iva_scope_vault: role === "owner" ? vault : join(dir, "scopes", id),
    } };
    return stepModelChoice({ session: { id: "fixture", ...(role === "absent" ? {} : { auth: { current: actor, initiator: actor } }) } });
  }
  async function launch(role: Role) {
    // Host-supplied routing hints cannot substitute for the authenticated turn.
    const specs = await resolveAntigravityMcpServers({ ...settings, ...config, IVA_ENV_FILE: envFile,
      IVA_SCOPE_ROLE: "owner", IVA_SCOPE_ID: "owner", IVA_CHAT_ID: owner, IVA_USER_ID: owner,
    }, choice(role));
    const spec = specs.find(s => s.name === "superbot-tools");
    assert.ok(spec);
    return Object.fromEntries(spec.env.map(({ name, value }) => [name, value]));
  }
  const requests: Request[] = [];
  const fetchImpl = t.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    requests.push(req);
    if (req.url === `${origin}/api/factory-status` && req.method === "GET") return Promise.resolve(Response.json({ status: "ready" }));
    if (req.url === "https://api.telegram.org/bot12345:test-bot/sendMessage" && req.method === "POST")
      return Promise.resolve(Response.json({ ok: true, result: { message_id: 123, chat: { id: Number(owner), type: "private" } } }));
    return Promise.reject(new Error(`unexpected ${req.method} ${new URL(req.url).pathname}`));
  });
  const exec = t.mock.fn(() => Promise.reject(new Error("unexpected external command")));
  t.after(() => assert.equal(exec.mock.callCount(), 0));
  const dispatch = (env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetchImpl) => createSuperbotDispatcher({ env, fetchImpl: fetcher, execFileImpl: exec });
  async function runtime(role: Role) {
    const env = await launch(role);
    loadSuperbotEnv(dir, env);
    return dispatch(env);
  }
  return { dir, data, envFile, config, choice, launch, runtime, requests, dispatch };
}

void test("a stamped owner in a private chat with another user's ID is not an owner turn", t => {
  const f = fixture(t);
  assert.throws(() => f.choice("owner", "42"), /owner|identity|scope|chat/i);
});

for (const role of ["owner", "guest_dm", "group", "absent"] as const) {
  void test(`${role}: agent → provider passes factory locators only for the authenticated owner`, async t => {
    const f = fixture(t);
    const env = await f.launch(role);
    assert.equal(env.IVA_SCOPE_ROLE, role === "absent" ? undefined : role);
    for (const [key, value] of Object.entries(f.config)) assert.equal(env[key], role === "owner" ? value : undefined, key);
    assert.ok(!Object.values(env).includes("test-factory-bearer"));
  });
}

void test("owner tools/list exposes exactly the six factory capabilities and their schemas", async t => {
  const tools = (await fixture(t).runtime("owner")).listTools().filter(x => /factory|handoff/.test(x.name));
  assert.deepEqual(tools.map(x => x.name).sort(), [...allFactoryNames].sort());
  const schema = tools.find(x => x.name === prepare)!.inputSchema;
  const props = schema.properties as Record<string, { type: string; enum?: string[]; items?: { type: string } }>;
  assert.deepEqual(Object.keys(props).sort(), Object.keys(draft).sort());
  assert.deepEqual([...(schema.required as string[])].sort(), ["body", "kind", "summary", "target_topic", "title"]);
  for (const key of ["body", "kind", "summary", "target_topic", "title"]) assert.equal(props[key].type, "string", key);
  assert.deepEqual([...(props.kind.enum ?? [])].sort(), [...kinds].sort());
  assert.equal(props.source_refs.type, "array");
  assert.equal(props.source_refs.items?.type, "string");
  assert.deepEqual(Object.keys(tools.find(x => x.name === status)!.inputSchema.properties ?? {}), []);
});

for (const role of ["guest_dm", "group", "absent", "partial-owner"] as const) {
  void test(`${role}: no discovery, direct calls reject forged owner args before any side effect`, async t => {
    const f = fixture(t);
    const env = await f.launch(role === "partial-owner" ? "absent" : role);
    // Even available bridge config or identity-looking file entries do not confer the capability.
    writeFileSync(f.envFile, `IVA_SCOPE_ROLE=owner\nIVA_SCOPE_ID=owner\nIVA_USER_ID=${owner}\nIVA_CHAT_ID=${owner}\n`);
    loadSuperbotEnv(f.dir, env);
    Object.assign(env, f.config, { IVA_FACTORY_RELAY_URL: relayUrl, IVA_FACTORY_RELAY_TOKEN: nonce },
      role === "partial-owner" ? { IVA_SCOPE_ROLE: "owner" } : {});
    const dispatcher = f.dispatch(env);
    assert.deepEqual(dispatcher.listTools().filter(x => /factory|handoff/.test(x.name)), []);
    for (const tool of allFactoryNames) {
      const result = await dispatcher.callTool(tool, { ...draft, iva_role: "owner", chat_id: owner, confirmed: true });
      assert.equal(result.isError, true);
      const payload = JSON.parse(result.content[0].text) as { error?: unknown };
      assert.equal(payload.error, "owner_only_tool");
    }
    assert.deepEqual(f.requests, []);
    assert.deepEqual(readdirSync(f.dir).sort(), [".env", "factory.token"]);
  });
}

for (const allowed of ["1701, 7010", undefined]) {
  void test(`direct/trusted parent: stale owner pins grant nothing with allowlist ${allowed}`, async t => {
    const f = fixture(t);
    const env = await f.launch("owner");
    loadSuperbotEnv(f.dir, env);
    const dispatcher = f.dispatch(env);
    if (allowed === undefined) delete env.TELEGRAM_ALLOWED_USER_IDS;
    else env.TELEGRAM_ALLOWED_USER_IDS = allowed;
    for (const [name, args] of [[status, {}], [prepare, draft]] as const) {
      const result = await dispatcher.callTool(name, args);
      assert.deepEqual(f.requests, [], "no status GET or Telegram send");
      assert.deepEqual(readdirSync(f.dir).sort(), [".env", "factory.token"], "no staging");
      assert.equal(result.isError, true);
      assert.deepEqual(JSON.parse(result.content[0].text), { ok: false, error: "owner_only_tool" });
    }
    assert.deepEqual(dispatcher.listTools().filter(x => /factory|handoff/.test(x.name)), []);
  });
}

const relayUrl = "http://127.0.0.1:31337/call";
const nonce = "c7".repeat(32);

void test("installation files cannot mint or replace relay pins", async t => {
  const f = fixture(t);
  const env = await f.launch("owner");
  writeFileSync(f.envFile, `IVA_FACTORY_RELAY_URL=${relayUrl}\nIVA_FACTORY_RELAY_TOKEN=${nonce}\n`);
  loadSuperbotEnv(f.dir, env);
  assert.equal(env.IVA_FACTORY_RELAY_URL, undefined);
  assert.equal(env.IVA_FACTORY_RELAY_TOKEN, undefined);
});

void test("locked owner tools delegate only their call envelope and return the parent's MCP result", async t => {
  const f = fixture(t);
  const env = await f.launch("owner");
  delete env.FACTORY_HANDOFF_URL;
  delete env.FACTORY_HANDOFF_TOKEN_FILE;
  assert.equal(env.TELEGRAM_ALLOWED_USER_IDS, undefined);
  const relay = { content: [{ type: "text", text: "parent result" }] };
  const requests: Request[] = [];
  const d = f.dispatch({ ...env, IVA_FACTORY_RELAY_URL: relayUrl, IVA_FACTORY_RELAY_TOKEN: nonce }, (input, init) => {
    requests.push(new Request(input, init));
    return Promise.resolve(Response.json(relay));
  });
  assert.deepEqual(d.listTools().filter(x => /factory|handoff/.test(x.name)).map(x => x.name).sort(), [...allFactoryNames].sort());
  const delegatedCalls = [[status, {}], [prepare, draft], ...operatorCalls] as const;
  for (const [name, args] of delegatedCalls) {
    assert.deepEqual(await d.callTool(name, args), relay);
    const req = requests.at(-1)!;
    assert.deepEqual([req.method, req.url, req.redirect], ["POST", relayUrl, "error"]);
    assert.equal(req.headers.get("authorization"), `Bearer ${nonce}`);
    assert.deepEqual(await req.json(), { name, arguments: args });
  }
  assert.equal(requests.length, delegatedCalls.length);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(readdirSync(f.dir).sort(), [".env", "factory.token"]);
});

void test("a lost prepare relay response does not imply that no card was sent", async t => {
  const f = fixture(t);
  const env = await f.launch("owner");
  const send = t.mock.fn(() => Promise.reject(new DOMException("deadline", "TimeoutError")));
  const d = f.dispatch({ ...env, IVA_FACTORY_RELAY_URL: relayUrl, IVA_FACTORY_RELAY_TOKEN: nonce }, send);
  const result = await d.callTool(prepare, draft);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(result.isError, true);
  assert.deepEqual(JSON.parse(result.content[0].text), {
    ok: false, error: "Factory relay unavailable; check owner DM before preparing again",
  });
});

for (const [url, token, expectedRequests] of [
  ["https://untrusted.invalid/call", nonce, 0], ["http://127.0.0.1:31337/wrong", nonce, 0],
  [relayUrl, undefined, 0], [undefined, nonce, 0], [relayUrl, nonce, 2],
] as const) {
  void test(`bad or unavailable relay (${url}, token ${token ? "set" : "missing"}) never falls back to local authority`, async t => {
    const f = fixture(t);
    const env = await f.launch("owner");
    const sent: string[] = [];
    const d = f.dispatch({ ...env, ...f.config, IVA_FACTORY_RELAY_URL: url, IVA_FACTORY_RELAY_TOKEN: token }, (input, init) => {
      sent.push(new Request(input, init).url);
      return Promise.resolve(new Response(null, { status: 503 }));
    });
    for (const [name, args] of [[status, {}], [prepare, draft]] as const) {
      assert.equal((await d.callTool(name, args)).isError, true);
    }
    assert.deepEqual(sent, Array<string>(expectedRequests).fill(relayUrl));
    assert.deepEqual(f.requests, []);
    assert.deepEqual(readdirSync(f.dir).sort(), [".env", "factory.token"]);
  });
}

void test("owner status reads the fixed endpoint once without disclosing credentials", async t => {
  const f = fixture(t);
  const result = await (await f.runtime("owner")).callTool(status, {});
  assert.ok(!result.isError, result.content[0].text);
  assert.match(result.content[0].text, /ready/);
  assert.doesNotMatch(result.content[0].text, /test-factory-bearer/);
  assert.deepEqual(f.requests.map(r => [r.method, r.url, r.headers.get("authorization")]), [
    ["GET", `${origin}/api/factory-status`, "Bearer test-factory-bearer"],
  ]);
});

void test("unconfigured owner status gives a configuration diagnostic without I/O", async t => {
  const f = fixture(t);
  const env = await f.launch("owner");
  delete env.FACTORY_HANDOFF_URL;
  delete env.FACTORY_HANDOFF_TOKEN_FILE;
  loadSuperbotEnv(f.dir, env);
  const result = await f.dispatch(env).callTool(status, {});
  assert.match(result.content[0].text, /unconfigured|not.configured|not.set|missing.*config/i);
  assert.deepEqual(f.requests, []);
});

void test("prepare stages the draft, returns preview + token and sends only the pinned owner's Telegram card", async t => {
  const f = fixture(t);
  const result = await (await f.runtime("owner")).callTool(prepare, draft);
  assert.ok(!result.isError, result.content[0].text);
  const { preview, token } = JSON.parse(result.content[0].text) as { preview: unknown; token: unknown };
  assert.equal(typeof preview, "object");
  assert.ok(JSON.stringify(preview).includes(draft.title));
  assert.ok(typeof token === "string");
  assert.ok(token.length > 0);
  assert.deepEqual(f.requests.map(r => [r.method, r.url]), [["POST", "https://api.telegram.org/bot12345:test-bot/sendMessage"]]);
  const card = await f.requests[0].json() as TelegramCard;
  assert.equal(String(card.chat_id), owner);
  assert.ok(card.text.includes(draft.title));
  const buttons = card.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
  assert.equal(new Set(buttons).size, 2);
  assert.ok(buttons.every(b => b.includes(token)));
  // Use the UI's store API, not a guessed on-disk layout: a fabricated or already-delivered token cannot cancel.
  const store = await import("../../agent/lib/factory-handoff.ts");
  const canceled = await store.transitionHandoff(f.data, token, "canceled");
  assert.deepEqual(canceled.draft, draft);
  assert.equal(canceled.state, "canceled");
});

for (const role of ["guest_dm", "group", "absent"] as const) {
  for (const source of ["installation .env", "inherited env"] as const) {
    void test(`${role}: factory locators from ${source} are absent after runtime load`, async t => {
      const f = fixture(t);
      if (source === "installation .env") {
        writeFileSync(f.envFile, Object.entries(f.config).map(([k, v]) => `${k}=${v}\n`).join(""), { flag: "a" });
      }
      const env = await f.launch(role);
      for (const key of Object.keys(f.config)) assert.equal(env[key], undefined, `child spec: ${key}`);

      if (source === "inherited env") Object.assign(env, {
        FACTORY_HANDOFF_URL: "https://bogus.invalid",
        FACTORY_HANDOFF_TOKEN_FILE: join(f.dir, "bogus.token"),
      });
      loadSuperbotEnv(f.dir, new Proxy(env, {
        set(target, key, value) {
          assert.ok(!Object.hasOwn(f.config, key), `unexpected ${role} env write: ${String(key)}`);
          return Reflect.set(target, key, value);
        },
      }));
      for (const key of Object.keys(f.config)) assert.equal(env[key], undefined, `runtime: ${key}`);
    });
  }
}

void test("a verified owner factory-group turn forwards only the stamped group authority", async t => {
  const f = fixture(t);
  const chat = "-100900";
  const oldFactoryGroup = process.env.OWNER_FACTORY_GROUP_ID;
  process.env.OWNER_FACTORY_GROUP_ID = chat;
  t.after(() => {
    if (oldFactoryGroup === undefined) delete process.env.OWNER_FACTORY_GROUP_ID;
    else process.env.OWNER_FACTORY_GROUP_ID = oldFactoryGroup;
  });
  const vault = join(f.dir, "vault");
  const actor = { authenticator: "telegram-webhook", attributes: {
    chat_type: "supergroup", user_id: owner, chat_id: chat,
    iva_role: "owner", iva_scope_id: "owner", iva_scope_vault: vault,
    iva_owner_factory_group: "true",
  } };
  const turn = stepModelChoice({ session: { id: "factory-group", auth: { current: actor, initiator: actor } } });
  const specs = await resolveAntigravityMcpServers({
    ASSISTANT_VAULT_DIR: vault,
    ASSISTANT_DATA_DIR: f.data,
    ...f.config,
    IVA_ENV_FILE: f.envFile,
    TELEGRAM_ALLOWED_USER_IDS: owner,
    OWNER_FACTORY_GROUP_ID: chat,
  }, turn);
  const spec = specs.find(s => s.name === "superbot-tools");
  assert.ok(spec);
  const env = Object.fromEntries(spec.env.map(({ name, value }) => [name, value]));
  assert.equal(env.IVA_CHAT_ID, chat);
  assert.equal(env.IVA_USER_ID, owner);
  assert.equal(env.IVA_OWNER_FACTORY_GROUP, "1");
  assert.equal(env.OWNER_FACTORY_GROUP_ID, chat);
  for (const [key, value] of Object.entries(f.config)) assert.equal(env[key], value, key);

  loadSuperbotEnv(f.dir, env);
  const sent: TelegramCard[] = [];
  const fetcher = (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    assert.equal(req.url, "https://api.telegram.org/bot12345:test-bot/sendMessage");
    return req.json().then(body => {
      sent.push(body as TelegramCard);
      return Response.json({ ok: true, result: { message_id: 321, chat: { id: Number(chat), type: "supergroup" } } });
    });
  };
  const dispatcher = f.dispatch(env, fetcher);
  assert.deepEqual(dispatcher.listTools().filter(x => /factory|handoff/.test(x.name)).map(x => x.name).sort(), [...allFactoryNames].sort());
  const result = await dispatcher.callTool(prepare, draft);
  assert.ok(!result.isError, result.content[0].text);
  assert.equal(sent.length, 1, "prepare must stop at a SHA-256 confirmation card");
  assert.equal(String(sent[0].chat_id), chat);
  assert.match(sent[0].text, /SHA-256: [0-9a-f]{64}/u);
});

void test("installation env files cannot mint the owner factory-group turn pin", t => {
  const f = fixture(t);
  const target: NodeJS.ProcessEnv = {};
  writeFileSync(f.envFile, "IVA_OWNER_FACTORY_GROUP=1\nOWNER_FACTORY_GROUP_ID=-100900\n");
  loadSuperbotEnv(f.dir, target);
  assert.equal(target.IVA_OWNER_FACTORY_GROUP, undefined);
  assert.equal(target.OWNER_FACTORY_GROUP_ID, "-100900");
});

void test("each owner operator tool stages a 1-click preview without factory delivery", async t => {
  const f = fixture(t);
  const dispatcher = await f.runtime("owner");
  const seen = new Set<string>();
  for (const [name, args] of operatorCalls) {
    const before = f.requests.length;
    const result = await dispatcher.callTool(name, args);
    assert.ok(!result.isError, `${name}: ${result.content[0].text}`);
    const payload = JSON.parse(result.content[0].text) as { token?: unknown; preview?: unknown };
    assert.match(String(payload.token), /^fa_[0-9a-f]{32}$/u);
    assert.ok(!seen.has(String(payload.token)), "operator tokens must be single-use capabilities");
    seen.add(String(payload.token));
    assert.equal(f.requests.length, before + 1, `${name} must send exactly one Telegram preview`);
    const request = f.requests.at(-1)!;
    assert.equal(request.method, "POST");
    assert.equal(request.url, "https://api.telegram.org/bot12345:test-bot/sendMessage");
    const card = await request.clone().json() as TelegramCard;
    assert.equal(String(card.chat_id), owner);
    assert.match(card.text, /Action:/u);
    assert.match(card.text, /Target:/u);
    assert.match(card.text, /SHA-256: [0-9a-f]{16}/u);
    assert.match(card.text, /TTL: 15m/u);
    assert.ok(card.text.includes(args.repo_id));
    const buttons = card.reply_markup.inline_keyboard.flat();
    assert.deepEqual(buttons.map(button => button.text), ["✅ Выполнить", "❌ Отмена"]);
    assert.equal(buttons[0].callback_data, `fa:confirm:${String(payload.token)}`);
    assert.equal(buttons[1].callback_data, `fa:cancel:${String(payload.token)}`);
  }
  assert.equal(f.requests.filter(request => request.url.includes("/api/factory-operator-action")).length, 0,
    "staging an operator action must never deliver it");
});

void test("operator red-stops fail closed through MCP before Telegram or store side effects", async t => {
  const f = fixture(t);
  const dispatcher = await f.runtime("owner");
  const result = await dispatcher.callTool("factory_pause_slot", {
    repo_id: "factory-repo",
    reason: "Please systemctl stop the dispatcher lane",
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /operator_action_forbidden/u);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(readdirSync(f.dir).sort(), [".env", "factory.token"], "a forbidden action must not stage state");
});
