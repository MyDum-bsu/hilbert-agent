import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { tempDir } from "../fixtures/temp-dir.ts";
import type { TelegramQueueUpdate } from "../lib/telegram-queue.ts";

// Load the process-wide ALLOWED snapshot once, then change only the shared registry.
process.env.ASSISTANT_DATA_DIR = tempDir("hilbert-poller-");
process.env.OWNER_USER_ID = "1";
process.env.TELEGRAM_ALLOWED_USER_IDS = "1,2";
process.env.HILBERT_GUEST_USER_IDS = "3";
process.env.TELEGRAM_ALLOWED_GROUP_IDS = "-4";
process.env.OWNER_FACTORY_GROUP_ID = "-5";
process.env.TELEGRAM_BOT_TOKEN = "99:fixture";
const { ALLOWED } = await import("./config.ts");
const { routeMessageUpdate } = await import("./routing.ts");
const { admitTelegramUpdate } = await import("./inbox.ts");
const { grantGroupAccess, grantGuestAccess, revokeGroupAccess, revokeGuestAccess } =
  await import("#lib/hilbert-scope.ts");
const { default: manageAccess } = await import("../../agent/tools/manage_access.ts");

type Options = NonNullable<Parameters<typeof routeMessageUpdate>[1]>;

function message(id: number, chatId = id, isBot = false): TelegramQueueUpdate {
  return {
    update_id: id,
    message: {
      message_id: id, date: 1, text: "@test_bot hello", from: { id, is_bot: isBot },
      chat: { id: chatId, type: chatId < 0 ? "supergroup" : "private" },
    },
  };
}

function fixture(t: TestContext) {
  const previous = process.env;
  process.env = { ...previous, ASSISTANT_DATA_DIR: tempDir("hilbert-routing-") };
  t.after(() => { process.env = previous; });
  const queued: TelegramQueueUpdate[] = [];
  const delivered: TelegramQueueUpdate[] = [];
  const peers = () => new Set(["88"]);
  const options: Options = {
    botUsername: "test_bot", turnPolicyImpl: () => "queue", runningImpl: () => true,
    loadQueueImpl: () => ({ version: 1, queues: {} }), inFlight: new Map(),
    resetPendingImpl: () => false, listStatusesImpl: () => [], statusImpl: () => null,
    colleaguesEnabledImpl: () => false, peerBotIdsImpl: peers,
    enqueueImpl: (_key, item) => { queued.push(item); return { count: queued.length }; },
    deliverImpl: (item) => { delivered.push(item); return true; },
    acknowledgeImpl: () => {}, traceQueuedImpl: () => {}, alertResolvedImpl: () => {}, logImpl: () => {},
  };
  const route = (update: TelegramQueueUpdate, overrides?: Options) =>
    routeMessageUpdate(update, { ...options, ...overrides });
  return { route, queued, delivered };
}

void test("verified owner grants reach real inbox and busy routing without a restart; explicit sets stay isolated", async (t) => {
  const { route, queued, delivered } = fixture(t);
  const item = message(6);
  const admit = () => admitTelegramUpdate(item, { enqueueImpl: async () => {}, colleaguesEnabledImpl: () => false });
  const access = async (action: "grant_guest" | "revoke_guest") => {
    const result = await manageAccess.execute({ action, userId: "6" }, {
      abortSignal: new AbortController().signal,
      session: { id: "test", turn: { id: "t" }, auth: { initiator: null, current: {
        authenticator: "telegram-webhook", principalId: "telegram:1", principalType: "user", issuer: "telegram",
        attributes: {
          hilbert_role: "owner", chat_type: "private", chat_id: "1", user_id: "1",
          hilbert_user_id: "1", hilbert_chat_id: "1",
        },
      } } },
    });
    assert.ok(result.ok);
  };
  assert.equal(await admit(), "terminal-drop");
  assert.equal(await route(item), "dropped");
  await access("grant_guest");
  assert.equal(await admit(), "owned");
  assert.equal(await route(item), "queued");
  assert.equal(await route(item, { allowedUserIds: new Set(ALLOWED) }), "dropped");
  await access("revoke_guest");
  assert.equal(await admit(), "terminal-drop");
  assert.equal(await route(item), "dropped");
  assert.equal(await route(item, { runningImpl: () => false }), "dropped");
  assert.deepEqual(ALLOWED, new Set(["1", "2"]));
  assert.deepEqual(queued, [item]);
  assert.deepEqual(delivered, []);
});

void test("busy sender checks subtract both env sources, even for replies or callbacks already in the inbox", async (t) => {
  const { route, queued, delivered } = fixture(t);
  for (const id of [2, 3]) {
    const item = message(id);
    assert.equal(await route(item, { colleaguesEnabledImpl: () => true }), "queued");
    revokeGuestAccess(String(id));
    assert.equal(await route(item, { colleaguesEnabledImpl: () => true }), "dropped");
    item.message!.reply_to_message = { from: { id: 99, is_bot: true } };
    assert.equal(await route(item), "dropped");
    assert.equal(await route({ update_id: id, callback_query: {
      id: `tap-${id}`, from: item.message!.from, message: item.message, data: "eve:0",
    } }), "dropped");
    grantGuestAccess(String(id));
    assert.equal(await route(message(id)), "queued");
  }
  assert.equal(queued.length, 4);
  assert.equal(delivered.length, 0);
});

void test("registry group members queue when addressed; colleagues also queue unaddressed messages", async (t) => {
  const { route, queued } = fixture(t);
  const item = message(77, -7);
  assert.equal(await route(item), "dropped");
  grantGroupAccess("-7");
  assert.equal(await route(item), "queued");
  assert.equal(await route(item, { allowedUserIds: new Set() }), "dropped");
  item.message!.text = "group message";
  assert.equal(await route(item), "dropped");
  assert.equal(await route(item, { colleaguesEnabledImpl: () => true }), "queued");
  revokeGroupAccess("-7");
  assert.equal(await route(item, { colleaguesEnabledImpl: () => true }), "dropped");
  assert.equal(queued.length, 2);
});

void test("group revoke precedes the peer bypass, direct dispatch and busy queue, including in-flight queue reads", async (t) => {
  const { route, queued, delivered } = fixture(t);
  const enabled = { colleaguesEnabledImpl: () => true };
  const forbidden = () => assert.fail("revoked group reached peer admission or queue policy");
  for (const id of [-4, -5, -7]) {
    const peer = message(88, id, true);
    if (id === -7) grantGroupAccess(String(id));
    assert.equal(await route(peer, enabled), "queued");
    const guarded = { ...enabled, shouldQueueImpl: forbidden, peerBotIdsImpl: forbidden };
    assert.equal(await route(peer, { ...guarded, loadQueueImpl: () => {
      revokeGroupAccess(String(id));
      return { version: 1, queues: {} };
    } }), "dropped");
    for (const item of [peer, message(1, id), message(77, id)]) {
      assert.equal(await route(item, guarded), "dropped");
      assert.equal(await route(item, { ...guarded, runningImpl: () => false }), "dropped");
    }
    assert.equal(await route({ update_id: 42, callback_query: {
      id: "tap", from: { id: 1, is_bot: false }, message: peer.message, data: "eve:0",
    } }, guarded), "dropped");
    grantGroupAccess(String(id));
    assert.equal(await route(peer, enabled), "queued");
  }
  assert.equal(queued.length, 6);
  assert.equal(delivered.length, 0);
});
