process.env.IVA_LANDLOCK_SANDBOX = "1";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { TelegramQueueUpdate } from "../lib/telegram-queue.ts";

const root = mkdtempSync(join(tmpdir(), "factory-group-access-"));
const owner = 42;
const factoryChat = -100900;
Object.assign(process.env, {
  HOME: root,
  ASSISTANT_DATA_DIR: join(root, "data"),
  ASSISTANT_VAULT_DIR: join(root, "vault"),
  AGENT_LANGUAGE: "en",
  TELEGRAM_ALLOWED_USER_IDS: String(owner),
  TELEGRAM_ALLOWED_GROUP_IDS: "",
  TELEGRAM_BOT_USERNAME: "factory_bot",
  TELEGRAM_BOT_TOKEN: "990:fixture",
  TELEGRAM_WEBHOOK_SECRET_TOKEN: "fixture",
  OWNER_FACTORY_GROUP_ID: String(factoryChat),
});

const { accessIngress } = await import("./access-control.ts");
const { admitTelegramUpdate } = await import("./inbox.ts");
const { routeMessageUpdate } = await import("./routing.ts");
const allowlist = await import("#lib/telegram-allowlist.ts");

test.after(() => rmSync(root, { recursive: true, force: true }));

let seq = 900;
function update(
  text: string,
  userId = owner,
  chat = factoryChat,
): TelegramQueueUpdate {
  return {
    update_id: ++seq,
    message: {
      message_id: 91,
      date: 1_700_000_000,
      text,
      from: { id: userId, is_bot: false },
      chat: { id: chat, type: "supergroup", title: "Factory" },
    },
  };
}

function mockMemberCount(t: TestContext, count: number) {
  const methods: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        input instanceof Request
          ? input.url
          : input instanceof URL
            ? input.href
            : input;
      methods.push(url.slice(url.lastIndexOf("/") + 1));
      assert.equal(init?.method, "POST");
      return Promise.resolve(Response.json({ ok: true, result: count }));
    },
  );
  t.after(() => {
    (
      allowlist as { clearOwnerFactoryGroupMemberCountCache?: () => void }
    ).clearOwnerFactoryGroupMemberCountCache?.();
  });
  return methods;
}

await test("access ingress admits only an addressed human owner message in the configured factory group", async (t) => {
  const methods = mockMemberCount(t, 4);
  assert.equal(
    await accessIngress(update("@factory_bot prepare a card")),
    "inbox",
  );
  assert.equal(await accessIngress(update("ordinary chatter")), "consumed");
  assert.equal(
    await accessIngress(update("@factory_bot prepare a card", owner + 1)),
    "consumed",
  );
  assert.equal(
    await accessIngress(
      update("@factory_bot prepare a card", owner, factoryChat - 1),
    ),
    "consumed",
  );
  assert.deepEqual(
    methods.filter((method) => method === "getChatMemberCount"),
    ["getChatMemberCount"],
  );
});

await test("durable inbox admission owns the addressed factory-group message for final inbound verification", async () => {
  const enqueued: string[] = [];
  assert.equal(
    await admitTelegramUpdate(update("@factory_bot prepare a card"), {
      botUsername: "factory_bot",
      enqueueImpl: (key) => {
        enqueued.push(key);
        return Promise.resolve();
      },
    }),
    "owned",
  );
  assert.equal(enqueued.length, 1);
  assert.equal(
    await admitTelegramUpdate(update("ordinary chatter"), {
      botUsername: "factory_bot",
      enqueueImpl: () => Promise.resolve(),
    }),
    "terminal-drop",
  );
});

await test("busy routing retains addressed factory-group owner messages for final verification", async () => {
  const routeBusy = (candidate: TelegramQueueUpdate) =>
    routeMessageUpdate(candidate, {
      turnPolicyImpl: () => "queue",
      runningImpl: () => true,
      loadQueueImpl: () => ({ version: 1, queues: {} }),
      deliverImpl: () => assert.fail("a busy chat must not bypass its queue"),
      enqueueImpl: () => ({ count: 1 }),
      acknowledgeImpl: () => {},
      allowedUserIds: new Set([String(owner)]),
      allowedGroupIds: new Set(),
      botUsername: "factory_bot",
      logImpl: () => {},
      traceQueuedImpl: () => {},
    });
  assert.equal(
    await routeBusy(update("@factory_bot prepare a card")),
    "queued",
  );
  assert.equal(await routeBusy(update("ordinary chatter")), "dropped");
  assert.equal(
    await routeBusy(update("@factory_bot prepare a card", owner + 1)),
    "dropped",
  );
});

await test("an empty reply carrier is not explicit factory-group addressing", async () => {
  const emptyReply = update("", owner);
  emptyReply.message!.reply_to_message = {
    message_id: 88,
    from: { id: 990, is_bot: true },
    chat: { id: factoryChat, type: "supergroup" },
  };
  assert.equal(await accessIngress(emptyReply), "consumed");
  assert.equal(
    await admitTelegramUpdate(emptyReply, {
      botUsername: "factory_bot",
      enqueueImpl: () => Promise.resolve(),
    }),
    "terminal-drop",
  );
});
