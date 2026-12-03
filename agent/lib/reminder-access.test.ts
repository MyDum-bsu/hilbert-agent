import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { beforeEach } from "node:test";
import {
  buildAcpMcpServerSpecs,
  createIvaToolsDispatcher,
} from "../../scripts/iva-acp-tools-mcp.ts";
import remind from "../tools/remind.ts";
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

void test("guest MCP advertises personal text reminders, not task reminders", async () => {
  const tools = await createIvaToolsDispatcher().listTools();
  const tool = tools.find((entry) => entry.name === "remind");
  assert.ok(tool, "a guest DM can request a personal text reminder");
  assert.doesNotMatch(JSON.stringify(tool.inputSchema), /"task"/);
});

for (const role of ["guest_dm", "group"] as const) {
  void test(`${role}: MCP does not advertise privileged tools`, async () => {
    if (role === "group") asGroup();
    const forbidden =
      role === "group"
        ? ["remind", "schedule", "send_file"]
        : ["schedule", "send_file"];
    const names = (await createIvaToolsDispatcher().listTools()).map(
      (tool) => tool.name,
    );
    assert.deepEqual(
      names.filter((name) => forbidden.includes(name)),
      [],
    );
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
function direct(
  input: Parameters<typeof remind.execute>[0],
  attrs: Record<string, string>,
) {
  const ctx = {
    abortSignal: new AbortController().signal,
    session: {
      auth: {
        initiator: null,
        current: { authenticator: "telegram-webhook", attributes: attrs },
      },
    },
  };
  return remind.execute(input, ctx as Parameters<typeof remind.execute>[1]);
}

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
