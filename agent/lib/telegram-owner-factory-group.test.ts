import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = mkdtempSync(join(tmpdir(), "owner-factory-group-"));
process.env.ASSISTANT_DATA_DIR = join(root, "data");
process.env.ASSISTANT_VAULT_DIR = join(root, "vault");
process.env.ASSISTANT_TIMEZONE = "UTC";
process.env.AGENT_LANGUAGE = "en";
process.env.TELEGRAM_ALLOWED_USER_IDS = "42";
process.env.TELEGRAM_ALLOWED_GROUP_IDS = "";
process.env.TELEGRAM_GROUP_PASSIVE_LOG = "0";
process.env.TELEGRAM_BOT_TOKEN = "990:fixture";
process.env.TELEGRAM_BOT_USERNAME = "factory_bot";

const allowlist = await import("./telegram-allowlist.ts");
const inbound = await import("./telegram-inbound.ts");
const { noticeSender } = await import("./outbox.ts");

const owner = "42";
const factoryChat = "-100900";
const vault = process.env.ASSISTANT_VAULT_DIR ?? "";

type InboundMessage = Parameters<typeof inbound.runTelegramInbound>[0];
type InboundEffects = Parameters<typeof inbound.runTelegramInbound>[1];

function restoreEnv(t: { after: (fn: () => void) => void }, key: string, value: string | undefined) {
  const old = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  const clear = (allowlist as { clearOwnerFactoryGroupMemberCountCache?: () => void })
    .clearOwnerFactoryGroupMemberCountCache;
  clear?.();
  t.after(() => {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
    clear?.();
  });
}

function factoryMessage(text: string, options: { userId?: string; isBot?: boolean; chatId?: string } = {}): InboundMessage {
  const userId = options.userId ?? owner;
  const chatId = options.chatId ?? factoryChat;
  return {
    attachments: [],
    caption: "",
    chat: { id: chatId, type: "supergroup" },
    from: { id: userId, isBot: options.isBot === true },
    messageId: "901",
    raw: {
      message_id: 901,
      chat: { id: Number(chatId), type: "supergroup" },
      from: { id: Number(userId), is_bot: options.isBot === true },
      text,
    },
    text,
  };
}

function harness(outcome: { count?: number; error?: boolean } = {}) {
  const countBodies: unknown[] = [];
  const sent: string[] = [];
  const effects: InboundEffects = {
    botUsername: "factory_bot",
    request: (method, body) => {
      if (method === "getChatMemberCount") {
        countBodies.push(body);
        if (outcome.error === true) return Promise.reject(new Error("Telegram unavailable"));
        return Promise.resolve({ body: { result: outcome.count ?? 4 } });
      }
      return Promise.resolve({ body: { result: {} } });
    },
    sendMessage: noticeSender((text) => {
      sent.push(String(text));
      return Promise.resolve(null);
    }),
    startTyping: () => Promise.resolve(),
    describeImage: () => Promise.resolve("unused"),
    chatModelSeesImages: () => Promise.resolve(false),
    transcribe: () => Promise.resolve("unused"),
    onAccepted: () => Promise.resolve(),
    onAbandoned: () => Promise.resolve(),
    consumeCancelledMark: () => false,
  };
  return { effects, countBodies, sent };
}

await test("allowlist helpers validate the configured owner and factory group id", () => {
  const env = {
    OWNER_FACTORY_GROUP_ID: ` ${factoryChat} `,
    OWNER_USER_ID: owner,
    TELEGRAM_ALLOWED_USER_IDS: "7, 42",
  };
  assert.equal(allowlist.ownerFactoryGroupId?.(env), factoryChat);
  assert.equal(allowlist.ownerFactoryGroupId?.({ OWNER_FACTORY_GROUP_ID: "100900" }), null);
  assert.equal(allowlist.ownerFactoryGroupId?.({ OWNER_FACTORY_GROUP_ID: "-0" }), null);
  assert.equal(allowlist.ownerFactoryGroupId?.({}), null);
  assert.equal(allowlist.OWNER_FACTORY_GROUP_MAX_MEMBERS, 4);
  assert.equal(allowlist.isOwnerUserId?.(owner, env, new Set(["7", "42"])), true);
  assert.equal(allowlist.isOwnerUserId?.("7", env, new Set(["7", "42"])), false);
  assert.equal(allowlist.isOwnerUserId?.(owner, { ...env, OWNER_USER_ID: "7" }, new Set(["7", "42"])), false);
  assert.equal(allowlist.isOwnerUserId?.(owner, { OWNER_USER_ID: owner }, new Set()), true);
  assert.equal(allowlist.isOwnerUserId?.("0", env, new Set(["0", "42"])), false);
});

await test("member-count verification caches only a verified small-group count", async () => {
  let clock = 1_000;
  let count = 4;
  let calls = 0;
  const options = {
    chatType: "supergroup",
    chatId: factoryChat,
    userId: owner,
    isBot: false,
    env: { OWNER_FACTORY_GROUP_ID: factoryChat, TELEGRAM_ALLOWED_USER_IDS: owner },
    allowedUsers: new Set([owner]),
    ttlMs: 60_000,
    now: () => clock,
    getChatMemberCount: () => {
      calls += 1;
      return Promise.resolve(count);
    },
  };
  const authorize = allowlist.isAuthorizedOwnerFactoryGroup;
  assert.equal(await authorize?.(options), true);
  count = 5;
  assert.equal(await authorize?.(options), true, "a verified count may serve its TTL");
  assert.equal(calls, 1);
  clock += 61_000;
  assert.equal(await authorize?.(options), false, "an over-large group fails closed after TTL");
  assert.equal(calls, 2);
  count = 4;
  assert.equal(await authorize?.(options), true, "failures are not cached");
  assert.equal(calls, 3);
});

await test("member-count API errors evict the cache and fail closed", async () => {
  let failing = true;
  let calls = 0;
  const options = {
    chatType: "group",
    chatId: factoryChat,
    userId: owner,
    isBot: false,
    env: { OWNER_FACTORY_GROUP_ID: factoryChat, TELEGRAM_ALLOWED_USER_IDS: owner },
    allowedUsers: new Set([owner]),
    getChatMemberCount: () => {
      calls += 1;
      return failing ? Promise.reject(new Error("timeout")) : Promise.resolve(1);
    },
  };
  const authorize = allowlist.isAuthorizedOwnerFactoryGroup;
  assert.equal(await authorize?.(options), false);
  failing = false;
  assert.equal(await authorize?.(options), true);
  assert.equal(calls, 2);
});

await test("a verified addressed owner factory message receives owner scope and the factory stamp", async (t) => {
  restoreEnv(t, "OWNER_FACTORY_GROUP_ID", factoryChat);
  const h = harness({ count: 4 });
  const turn = await inbound.runTelegramInbound(
    factoryMessage("@factory_bot prepare the factory note"),
    h.effects,
  );
  assert.ok(turn?.auth);
  assert.equal(turn.auth.attributes.iva_role, "owner");
  assert.equal(turn.auth.attributes.iva_scope_id, "owner");
  assert.equal(turn.auth.attributes.iva_scope_vault, vault);
  assert.equal(turn.auth.attributes.iva_owner_factory_group, "true");
  assert.deepEqual(h.countBodies, [{ chat_id: factoryChat }]);
});

await test("an unaddressed owner factory message never starts an owner turn", async (t) => {
  restoreEnv(t, "OWNER_FACTORY_GROUP_ID", factoryChat);
  const h = harness({ count: 4 });
  const turn = await inbound.runTelegramInbound(factoryMessage("ordinary private chatter"), h.effects);
  assert.equal(turn, null);
  assert.equal(h.countBodies.length, 0, "unaddressed chatter is not owner verification");
  assert.equal(h.sent.length, 0);
});

for (const entry of [
  { name: "OWNER_FACTORY_GROUP_ID unset", env: undefined, count: 4, countCalls: 0 },
  { name: "wrong configured group id", env: "-100901", count: 4, countCalls: 0 },
  { name: "wrong sender id", env: factoryChat, count: 4, countCalls: 0, userId: "43" },
  { name: "five members", env: factoryChat, count: 5, countCalls: 1 },
  { name: "member-count API error", env: factoryChat, count: 4, countCalls: 1, error: true },
  { name: "bot sender", env: factoryChat, count: 4, countCalls: 0, isBot: true },
] as const) {
  await test(`factory group fails closed: ${entry.name}`, async (t) => {
    restoreEnv(t, "OWNER_FACTORY_GROUP_ID", entry.env);
    const h = harness({ count: entry.count, error: "error" in entry && entry.error });
    const turn = await inbound.runTelegramInbound(
      factoryMessage("@factory_bot prepare the factory note", {
        userId: "userId" in entry ? entry.userId : owner,
        isBot: "isBot" in entry && entry.isBot,
      }),
      h.effects,
    );
    assert.equal(turn, null);
    assert.equal(h.countBodies.length, entry.countCalls);
    assert.equal(h.sent.length, 0);
  });
}

await test("when verification fails in an allowed group the turn remains ordinary untrusted group scope", async (t) => {
  restoreEnv(t, "OWNER_FACTORY_GROUP_ID", factoryChat);
  restoreEnv(t, "TELEGRAM_ALLOWED_GROUP_IDS", factoryChat);
  const h = harness({ count: 5 });
  const turn = await inbound.runTelegramInbound(
    factoryMessage("@factory_bot prepare the factory note"),
    h.effects,
  );
  assert.ok(turn?.auth);
  assert.equal(turn.auth.attributes.iva_role, "group");
  assert.equal(turn.auth.attributes.iva_scope_id, `group-${factoryChat}`);
  assert.equal(turn.auth.attributes.iva_owner_factory_group, undefined);
});
