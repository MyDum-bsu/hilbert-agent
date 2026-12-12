import assert from "node:assert/strict";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setGuestStatus } from "#lib/access-registry.ts";
import { reminderDeliveryAllowed } from "#lib/reminder-authority.ts";
import { reminderContentFile, type Reminder } from "#lib/reminder-store.ts";
import {
  childPath,
  withRegularFile,
  withVaultDirectory,
} from "#lib/scoped-vault-files.ts";
import {
  mayTargetUsername,
  ownBotUsername,
} from "#lib/telegram-bot-identity.ts";
import { toolRole } from "#lib/tool-scope.ts";
import {
  createBrokerToolsDispatcher,
  ACP_MAX_IVA_TOOL_NAME_LENGTH,
} from "./iva-broker-stdio.ts";
import { directOwnerCommand } from "./poller/hilbert.ts";
import { readFile } from "../src/hilbert/brain-files.ts";
import { mcpRead } from "../src/hilbert/brain-mcp.ts";
import { readBounded, serviceUrl } from "../src/hilbert/io.ts";
import { mediaSetup } from "./fixtures/hilbert-media.ts";
import { offline, requestBody } from "./fixtures/hilbert-http.ts";

void test("a local identity cannot inherit Telegram routing and topic tools require a direct owner message", (t) => {
  const { turn } = mediaSetup(t);
  const { actor } = turn(3);
  assert.equal(toolRole(actor), "owner");
  assert.equal(toolRole({ ...actor, authenticator: "local-dev" }), null);
  assert.equal(
    toolRole({ ...actor, attributes: { ...actor.attributes, chat_id: "12" } }),
    null,
  );
  assert.equal(
    toolRole({
      ...actor,
      attributes: { ...actor.attributes, iva_role: "group" },
    }),
    null,
  );
  const msg = {
    chat: { type: "private", id: 11 },
    from: { id: 11, is_bot: false },
    message_thread_id: 5,
    message_id: 3,
    text: "/research release notes",
  };
  assert.equal(directOwnerCommand(msg)?.thread, "5");
  for (const change of [
    { from: { id: 22, is_bot: false } },
    { message_thread_id: 0 },
    { message_id: -4 },
    { forward_origin: {} },
    { via_bot: {} },
    { entities: [{ type: "pre" }] },
    { iva_parts: [] },
    { iva_buffered: true },
    { quote: {} },
  ])
    assert.equal(directOwnerCommand({ ...msg, ...change }), null);
});

void test("the bot name cache follows authenticated getMe IDs and retries failed discovery", async (t) => {
  mediaSetup(t);
  assert.equal(mayTargetUsername("mail@sample_bot"), false);
  assert.ok(mayTargetUsername("/help@sample_bot"));
  let calls = 0;
  const lookup = (id: number, username: string) => () => {
    calls++;
    return Promise.resolve({
      ok: true,
      result: { id, is_bot: true, username },
    });
  };
  process.env.TELEGRAM_BOT_TOKEN = "1:fixture";
  await assert.rejects(ownBotUsername(lookup(2, "other_bot")));
  assert.equal(await ownBotUsername(lookup(1, "sample_bot")), "sample_bot");
  assert.equal(await ownBotUsername(lookup(1, "ignored_bot")), "sample_bot");
  process.env.TELEGRAM_BOT_TOKEN = "2:fixture";
  assert.equal(await ownBotUsername(lookup(2, "next_bot")), "next_bot");
  assert.equal(calls, 3);
});

void test("guest text reminders require continuing authority and never inherit command or failure notification routes", async (t) => {
  const { root } = mediaSetup(t);
  const directory = join(root, "data");
  process.env.IVA_LANDLOCK_SANDBOX = "1";
  const row: Reminder = {
    id: "fixture",
    text: "test",
    schedule: { kind: "at", atMs: 1 },
    nextRunAtMs: 1,
    createdAt: 1,
    status: "pending",
    firedAt: null,
    delivered: null,
    error: null,
    chat: { id: "22", threadId: null },
  };
  assert.ok(!reminderDeliveryAllowed(row, false));
  await setGuestStatus(directory, "22", "approved");
  assert.ok(!reminderDeliveryAllowed(row, false));
  writeFileSync(
    reminderContentFile(directory),
    JSON.stringify({ fixture: "text" }),
  );
  assert.ok(reminderDeliveryAllowed(row, false));
  assert.ok(!reminderDeliveryAllowed(row, true));
  assert.ok(!reminderDeliveryAllowed(row, false, true));
  assert.ok(
    !reminderDeliveryAllowed(
      { ...row, chat: { id: "22", threadId: "7" } },
      false,
    ),
  );
  process.env.TELEGRAM_DIGEST_CHAT_ID = "22";
  assert.ok(!reminderDeliveryAllowed({ ...row, chat: null }, false));
  await setGuestStatus(directory, "22", "revoked");
  assert.ok(!reminderDeliveryAllowed(row, false));
});

void test(
  "open vault directory descriptors survive a path swap and Brain files reject aliases, oversize input and excess permissions",
  { skip: process.platform !== "linux" },
  (t) => {
    const { root, vault } = mediaSetup(t);
    const inside = join(vault, "cards");
    const moved = join(vault, "moved");
    mkdirSync(inside, { recursive: true });
    writeFileSync(join(inside, "note"), "inside", { mode: 0o600 });
    writeFileSync(join(root, "note"), "outside");
    const value = withVaultDirectory(vault, ["cards"], false, (dir) => {
      renameSync(inside, moved);
      symlinkSync(root, inside);
      assert.throws(() => childPath(dir, "../note"));
      return withRegularFile(childPath(dir, "note"), 0, (fd) =>
        readFileSync(fd, "utf8"),
      );
    });
    assert.equal(value, "inside");
    assert.throws(() => withVaultDirectory(vault, ["cards"], false, () => {}));
    assert.throws(() => readFile(join(inside, "note"), 16));
    const source = join(moved, "note");
    assert.equal(readFile(source, 6, true), "inside");
    assert.throws(() => readFile(source, 5));
    chmodSync(source, 0o640);
    assert.throws(() => readFile(source, 6, true));
    linkSync(source, join(root, "alias"));
    assert.throws(() => readFile(source, 32));
    assert.throws(() => withRegularFile(source, 0, () => {}));
  },
);

void test("MCP credentials never traverse ambiguous endpoints, redirects or unbounded bodies", async () => {
  for (const url of [
    "http://example.org/service",
    "https://user@example.org/service",
    "https://example.org/service?token=fixture",
    "https://example.org/x#y",
  ])
    assert.throws(() => serviceUrl(url));
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(5));
        controller.enqueue(new Uint8Array(4));
        controller.close();
      },
    }),
  );
  await assert.rejects(readBounded(response, 8), /too large/u);
  await assert.rejects(
    readBounded(Response.redirect("https://example.org"), 100),
  );
  let count = 0;
  await assert.rejects(
    mcpRead(
      "moc",
      { SECOND_BRAIN_MCP_URL: "https://example.org/mcp" },
      offline(() => {
        count++;
        return Response.json({});
      }),
      AbortSignal.timeout(500),
      [],
    ),
  );
  assert.equal(count, 0);
});

void test("the confined broker sends only the turn grant, filters invalid ACP tool names and suppresses upstream errors", async () => {
  const calls: Record<string, unknown>[] = [];
  const broker = createBrokerToolsDispatcher(
    "https://example.org/",
    "fixture",
    offline((url, init) => {
      assert.equal(init.redirect, "error");
      assert.equal(
        new Headers(init.headers).get("authorization"),
        "Bearer fixture",
      );
      calls.push(requestBody(init));
      if (url.endsWith("/list"))
        return Response.json({
          tools: [
            { name: "valid" },
            { name: "bad/path" },
            { name: "x".repeat(ACP_MAX_IVA_TOOL_NAME_LENGTH + 1) },
          ],
        });
      return new Response("sensitive upstream failure", { status: 403 });
    }),
  );
  assert.deepEqual(
    (await broker.listTools()).map((tool) => tool.name),
    ["valid"],
  );
  const reply = await broker.callTool("valid", { a: 1 });
  assert.equal(reply.isError, true);
  assert.doesNotMatch(JSON.stringify(reply), /sensitive|fixture/u);
  assert.deepEqual(calls, [
    {
      compact: true,
      excludeNativeHostTools: true,
      maxToolNameLength: ACP_MAX_IVA_TOOL_NAME_LENGTH,
    },
    { name: "valid", arguments: { a: 1 } },
  ]);
});
