import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { beforeEach } from "node:test";
import {
  buildAcpMcpServerSpecs,
  createIvaToolsDispatcher,
} from "../../scripts/iva-acp-tools-mcp.ts";
import remind, { type RemindAnswer } from "../tools/remind.ts";
import * as store from "./reminder-store.ts";

const guest = "42";
const owner = "701";
const group = "-100777";
const request = {
  action: "add",
  content: "text",
  text: "Call the clinic",
  at: "in 30m",
} as const;

beforeEach((t) => {
  assert.ok("mock" in t); // TestContext, not SuiteContext.
  const dir = mkdtempSync(join(tmpdir(), "iva-reminder-access-"));
  const vault = join(dir, "vault");
  const scopeVault = join(dirname(vault), "scopes", `dm-${guest}`);
  mkdirSync(scopeVault, { recursive: true });
  t.mock.property(process, "env", {
    ...process.env,
    ASSISTANT_DATA_DIR: dir,
    ASSISTANT_VAULT_DIR: vault,
    TELEGRAM_DIGEST_CHAT_ID: owner,
    TELEGRAM_ALLOWED_USER_IDS: owner,
    IVA_SCOPE_ROLE: "guest_dm",
    IVA_SCOPE_ID: `dm-${guest}`,
    IVA_SCOPE_VAULT: scopeVault,
    IVA_USER_ID: guest,
    IVA_CHAT_ID: guest,
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
});

void test("the iva-tools launch spec carries the trusted scope and guest proxy settings", async () => {
  const dataDir = process.env.ASSISTANT_DATA_DIR!;
  const vaultDir = process.env.ASSISTANT_VAULT_DIR!;
  const attributes = {
    iva_role: "guest_dm",
    iva_scope_id: `dm-${guest}`,
    iva_scope_vault: join(dirname(vaultDir), "scopes", `dm-${guest}`),
    chat_type: "private",
    user_id: guest,
    chat_id: guest,
  };
  const proxy = {
    SECOND_BRAIN_PROXY_URL: "http://127.0.0.1:9876",
    SECOND_BRAIN_PROXY_TOKEN_FILE: join(dataDir, "proxy-token"),
    GUEST_IMAGE_DAILY_CAP: "3",
  };
  for (const key of [
    "IVA_CHAT_ID",
    "IVA_USER_ID",
    "IVA_SCOPE_ROLE",
    "IVA_SCOPE_ID",
    "IVA_SCOPE_VAULT",
  ])
    delete process.env[key];
  Object.assign(process.env, proxy);
  const options = { dataDir, vaultDir, chatId: attributes.chat_id, attributes };
  const servers = await buildAcpMcpServerSpecs(options);
  const spec = servers.find((server) => server.name === "iva-tools");
  assert.ok(spec);
  const env = Object.fromEntries(
    spec.env.map(({ name, value }) => [name, value]),
  );
  const expected = {
    IVA_CHAT_ID: attributes.chat_id,
    IVA_USER_ID: attributes.user_id,
    IVA_SCOPE_ROLE: attributes.iva_role,
    IVA_SCOPE_ID: attributes.iva_scope_id,
    IVA_SCOPE_VAULT: attributes.iva_scope_vault,
    ...proxy,
  };
  assert.deepEqual(
    Object.fromEntries(Object.keys(expected).map((key) => [key, env[key]])),
    expected,
  );
});

function asGroup() {
  process.env.IVA_SCOPE_ROLE = "group";
  process.env.IVA_SCOPE_ID = `group-${group}`;
  process.env.IVA_SCOPE_VAULT = join(
    dirname(process.env.ASSISTANT_VAULT_DIR!), "scopes",
    `group-${group}`,
  );
  process.env.IVA_CHAT_ID = group;
}

async function seed(id: string, chatId: string | null) {
  await store.add({
    id,
    text: `Private note ${id}`,
    content: "text",
    chat: chatId === null ? null : { id: chatId, threadId: null },
    schedule: { kind: "at", atMs: Date.now() + 3_600_000 },
  });
}

void test("guest MCP advertises the scholar toolset and personal text reminders only after an explicit request", async () => {
  delete process.env.IVA_REMINDER_REQUESTED;
  assert.deepEqual((await createIvaToolsDispatcher().listTools()).map((entry) => entry.name).sort(), [
    "memory_search",
    "web_search",
  ]);
  process.env.IVA_REMINDER_REQUESTED = "1";
  const tools = await createIvaToolsDispatcher().listTools();
  assert.deepEqual(tools.map((entry) => entry.name).sort(), [
    "memory_search",
    "remind",
    "web_search",
  ]);
  const tool = tools.find((entry) => entry.name === "remind");
  assert.ok(tool, "a guest DM can request a personal text reminder");
  assert.doesNotMatch(JSON.stringify(tool.inputSchema), /"task"/);
  for (const privileged of ["bash", "schedule", "tasks", "goal", "helper", "write_card", "send_file"]) {
    assert.ok(!tools.some((entry) => entry.name === privileged), privileged);
  }
});

for (const role of ["guest_dm", "group"] as const) {
  void test(`${role}: MCP does not advertise privileged tools`, async () => {
    if (role === "group") asGroup();
    const forbidden = [
      "bash", "schedule", "tasks", "goal", "helper", "write_card", "send_file",
      ...(role === "group" ? ["remind"] : []),
    ];
    const names = (await createIvaToolsDispatcher().listTools()).map(
      (tool) => tool.name,
    );
    assert.deepEqual(
      names.filter((name) => forbidden.includes(name)),
      [],
    );
    for (const required of ["memory_search", "web_search"]) {
      assert.ok(names.includes(required), `${role} is missing ${required}`);
    }
  });

  void test(`${role}: send_file is denied before the Telegram sender checks credentials`, async () => {
    if (role === "group") asGroup();
    delete process.env.TELEGRAM_BOT_TOKEN;
    const result = await createIvaToolsDispatcher().callTool("send_file", {
      path: "example.txt",
    });
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content[0].text, /TELEGRAM_BOT_TOKEN/);
  });

  void test(`${role}: a direct schedule call cannot enqueue a shell job`, async () => {
    if (role === "group") asGroup();
    const result = await createIvaToolsDispatcher().callTool("schedule", {
      action: "add",
      command: "true",
      at: "in 1h",
    });
    assert.deepEqual(
      await store.list(store.commandFile()),
      [],
      "no command may be persisted",
    );
    assert.equal(result.isError, true);
  });
}

void test("group MCP rejects even a direct text reminder request", async () => {
  asGroup();
  const result = await createIvaToolsDispatcher().callTool("remind", request);
  assert.deepEqual(await store.list(), []);
  assert.equal(result.isError, true);
});

void test("guest MCP rejects task reminders even when called by name", async () => {
  const result = await createIvaToolsDispatcher().callTool("remind", {
    ...request,
    content: "task",
  });
  assert.deepEqual(await store.list(), []);
  assert.equal(result.isError, true);
});

void test("guest MCP creates, lists and removes only its authenticated chat's reminders", async () => {
  await seed("owner-default", null);
  await seed("owner-dm", owner);
  await seed("other-guest", "43");
  process.env.IVA_REMINDER_REQUESTED = "1";
  const mcp = createIvaToolsDispatcher();
  const added = await mcp.callTool("remind", request);
  assert.ok(!added.isError, added.content[0]?.text);
  const mine = (await store.list()).find((row) => row.text === request.text);
  assert.equal(mine?.chat?.id, guest);
  const listed = await mcp.callTool("remind", { action: "list" });
  assert.ok(!listed.isError, listed.content[0]?.text);
  const view = JSON.parse(listed.content[0].text) as {
    count: number;
    reminders: { id: string }[];
  };
  assert.deepEqual(
    view.reminders.map((row) => row.id),
    [mine.id],
  );
  assert.equal(view.count, 1);
  const removed = await mcp.callTool("remind", {
    action: "remove",
    id: mine.id,
  });
  assert.ok(!removed.isError, removed.content[0]?.text);
  assert.deepEqual((await store.list()).map((row) => row.id).sort(), [
    "other-guest",
    "owner-default",
    "owner-dm",
  ]);
});

// Exercise the Eve entry point without the MCP validator or dispatcher in front of it.
async function direct(
  input: Parameters<typeof remind.execute>[0],
  attrs: Record<string, string>,
  authenticator = "telegram-webhook",
): Promise<RemindAnswer> {
  const ctx = {
    abortSignal: new AbortController().signal,
    session: {
      auth: {
        initiator: null,
        current: { authenticator, attributes: attrs },
      },
    },
  };
  const answer = await remind.execute(input, ctx as Parameters<typeof remind.execute>[1]);
  assert.ok("ok" in answer, "remind returns a concrete answer, not a stream");
  return answer;
}

void test("actual owner DM can add a task via native Eve and its production MCP launch without guest consent", async () => {
  const { runTelegramInbound } = await import("./telegram-inbound.ts");
  const { noticeSender } = await import("./outbox.ts");
  const text = "Remind me in 30 minutes to call the clinic.";
  const noop = () => Promise.resolve();
  const noMedia = () => assert.fail("unexpected media request in text DM");
  const turn = await runTelegramInbound({
    messageId: "2", chat: { id: owner, type: "private" }, from: { id: owner, isBot: false },
    attachments: [], caption: "", text, raw: { message_id: 2, chat: { id: Number(owner), type: "private" },
      from: { id: Number(owner), is_bot: false }, text },
  }, { request: noMedia, describeImage: noMedia, transcribe: noMedia, chatModelSeesImages: noMedia,
    sendMessage: noticeSender(noop), startTyping: noop, onAccepted: noop, onAbandoned: noop, consumeCancelledMark: () => false });
  assert.ok(turn?.auth);
  assert.equal(turn.auth.attributes.iva_role, "owner");
  assert.equal(turn.auth.attributes.iva_reminder_requested, undefined);
  const task = { ...request, content: "task" } as const;
  const answer = await direct(task, turn.auth.attributes, turn.auth.authenticator);
  assert.ok(answer.ok, JSON.stringify(answer));

  const { stepModelChoice } = await import("../agent.ts");
  const { resolveAntigravityMcpServers } = await import("../provider.ts");
  const choice = stepModelChoice({ session: { id: `telegram:${owner}`, auth: { current: turn.auth, initiator: turn.auth } } });
  const spec = (await resolveAntigravityMcpServers(process.env, choice)).find(s => s.name === "iva-tools");
  assert.ok(spec);
  delete process.env.IVA_REMINDER_REQUESTED;
  Object.assign(process.env, Object.fromEntries(spec.env.map(e => [e.name, e.value])));
  const mcp = createIvaToolsDispatcher();
  assert.ok((await mcp.listTools()).some(tool => tool.name === "schedule"));
  const result = await mcp.callTool("remind", task);
  assert.ok(!result.isError, result.content[0]?.text);
  assert.deepEqual((await store.list()).map(r => [r.chat?.id, store.reminderContent(r)]), [[owner, "task"], [owner, "task"]]);
});

void test("only authenticated local turns get owner reminder access without Telegram attributes", async () => {
  for (const auth of ["iva-bearer", "local-dev"]) assert.ok((await direct(request, {}, auth)).ok);
  for (const auth of ["none", "telegram-webhook"]) assert.equal((await direct(request, {}, auth)).ok, false);
  assert.equal((await direct(request, guestAttrs(), "iva-bearer")).ok, false);
  assert.equal((await direct({ action: "list" }, { chat_id: owner })).ok, false);
  assert.deepEqual((await store.list()).map(row => row.chat), [null, null]);
});

void test("chat-only legacy MCP requires an allowlisted owner and never rescues a partial scope", async () => {
  for (const key of ["IVA_SCOPE_ROLE", "IVA_SCOPE_ID", "IVA_SCOPE_VAULT", "IVA_USER_ID", "IVA_REMINDER_REQUESTED"]) delete process.env[key];
  // A notification destination alone is not owner authorization.
  process.env.TELEGRAM_DIGEST_CHAT_ID = guest;
  for (const id of [guest, group, ""]) {
    process.env.IVA_CHAT_ID = id;
    assert.deepEqual(await createIvaToolsDispatcher().listTools(), []);
    assert.deepEqual(await buildAcpMcpServerSpecs({ chatId: id }), []);
  }
  process.env.IVA_CHAT_ID = owner;
  assert.ok((await buildAcpMcpServerSpecs({ chatId: owner })).some(s => s.name === "iva-tools"));
  assert.deepEqual(await buildAcpMcpServerSpecs({ chatId: owner, attributes: {} }), []);
  const result = await createIvaToolsDispatcher().callTool("remind", { ...request, content: "task" });
  assert.ok(!result.isError, result.content[0]?.text);
  process.env.IVA_SCOPE_ROLE = "owner";
  assert.deepEqual(await createIvaToolsDispatcher().listTools(), []);
  assert.deepEqual((await store.list()).map(row => row.chat?.id), [owner]);
});

function guestAttrs() {
  return {
    iva_role: "guest_dm",
    iva_scope_id: `dm-${guest}`,
    iva_scope_vault: process.env.IVA_SCOPE_VAULT!,
    chat_type: "private",
    user_id: guest,
    chat_id: guest,
  };
}

void test("direct remind cannot remove foreign rows by known ID", async () => {
  for (const [id, chat] of [
    ["owner-default", null],
    ["owner-dm", owner],
    ["other-guest", "43"],
  ] as const) {
    await seed(id, chat);
    const answer = await direct({ action: "remove", id }, guestAttrs());
    assert.ok(
      (await store.list()).some((row) => row.id === id),
      `foreign row ${id} must survive`,
    );
    assert.equal(answer.ok, false);
  }
});

void test("guest without authenticated chat cannot fall back to the owner's notification chat", async () => {
  delete process.env.IVA_CHAT_ID;
  const answer = await direct(request, {
    iva_role: "guest_dm",
    iva_scope_id: `dm-${guest}`,
    iva_scope_vault: process.env.IVA_SCOPE_VAULT!,
    chat_type: "private",
    user_id: guest,
  });
  assert.deepEqual(await store.list(), []);
  assert.equal(answer.ok, false);
});

void test("direct remind enforces the authenticated group role without MCP", async () => {
  const answer = await direct(request, {
    iva_role: "group",
    iva_scope_id: `group-${group}`,
    iva_scope_vault: join(dirname(process.env.ASSISTANT_VAULT_DIR!), "scopes", `group-${group}`),
    chat_type: "supergroup",
    user_id: guest,
    chat_id: group,
  });
  assert.deepEqual(await store.list(), []);
  assert.equal(answer.ok, false);
});
