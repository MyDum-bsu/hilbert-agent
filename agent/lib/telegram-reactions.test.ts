import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  REACTION_TIMEOUT_MS,
  setTelegramReaction,
  telegramApiBaseUrl,
  telegramReactionSettings,
  TelegramTurnReactions,
  TELEGRAM_STANDARD_REACTION_EMOJIS,
} from "./telegram-reactions.ts";

const enabled = { HILBERT_ENABLED: "1" };
const defaults = { enabled: true, start: "🔥", done: "⚡", ack: "👍" };

void test("Bot API URL precedence and trailing slashes", () => {
  assert.equal(telegramApiBaseUrl({}), "https://api.telegram.org");
  const env = { TG_SIM_API_URL: "http://127.0.0.1:1///" };
  assert.equal(telegramApiBaseUrl(env), "http://127.0.0.1:1");
  assert.equal(
    telegramApiBaseUrl({
      ...env,
      TELEGRAM_API_BASE_URL: " http://127.0.0.1:2/api/ ",
    }),
    "http://127.0.0.1:2/api",
  );
  assert.equal(
    telegramApiBaseUrl(env, "http://127.0.0.1:3//"),
    "http://127.0.0.1:3",
  );
});

void test("official Telegram ReactionTypeEmoji set, including exact ZWJ forms", () => {
  const allowed = TELEGRAM_STANDARD_REACTION_EMOJIS;
  assert.equal(allowed.size, 73);
  for (const emoji of [
    "🔥",
    "⚡",
    "👍",
    "👌",
    "🎉",
    "🫡",
    "👀",
    "❤‍🔥",
    "👨‍💻",
    "🤷‍♀",
  ])
    assert.ok(allowed.has(emoji));
  for (const emoji of ["✨", "✅", "⚡️", "🔥🔥", "custom_emoji"])
    assert.ok(!allowed.has(emoji));
  // SHA-256 of sorted emoji alt attributes from the Bot API ReactionTypeEmoji row.
  assert.equal(
    createHash("sha256")
      .update([...allowed].sort().join(" "))
      .digest("hex"),
    "95f088792f6c1478d9a9e084c4a51889dc6db428f99fb2049bdbd226c8a98ae6",
  );
});

void test("Hilbert defaults, opt out and validated independent overrides", () => {
  assert.equal(telegramReactionSettings({}).enabled, false);
  assert.equal(
    telegramReactionSettings({ HILBERT_ENABLED: "0" }).enabled,
    false,
  );
  assert.equal(
    telegramReactionSettings({ ...enabled, HILBERT_STATUS_REACTIONS: "0" })
      .enabled,
    false,
  );
  assert.deepEqual(telegramReactionSettings(enabled), defaults);
  assert.deepEqual(
    telegramReactionSettings({
      ...enabled,
      HILBERT_REACTION_START_EMOJI: "",
      HILBERT_REACTION_DONE_EMOJI: "✨",
      HILBERT_REACTION_ACK_EMOJI: "ok",
    }),
    defaults,
  );
  assert.deepEqual(
    telegramReactionSettings({
      ...enabled,
      HILBERT_REACTION_START_EMOJI: " 👀 ",
      HILBERT_REACTION_DONE_EMOJI: "🎉",
      HILBERT_REACTION_ACK_EMOJI: "👌",
    }),
    { enabled: true, start: "👀", done: "🎉", ack: "👌" },
  );
});

function recorder() {
  const calls: unknown[] = [];
  const tg = {
    chatId: "42",
    request: (method: string, body?: Record<string, unknown>) => {
      calls.push([method, body]);
      return Promise.resolve({
        ok: true,
        status: 200,
        body: { ok: true, result: true },
      });
    },
  };
  return { tg, calls };
}

const reaction = (id: number, emoji?: string) => [
  "setMessageReaction",
  {
    chat_id: "42",
    message_id: id,
    reaction: emoji ? [{ type: "emoji", emoji }] : [],
  },
];

void test("invalid ids and unsupported reactions do not reach Telegram", async () => {
  const { tg, calls } = recorder();
  for (const id of [
    "",
    "0",
    "00",
    "-1",
    "1.5",
    "1e2",
    " 3",
    "NaN",
    "9007199254740992",
  ]) {
    assert.equal(await setTelegramReaction(tg, id, "🔥"), false);
  }
  assert.equal(await setTelegramReaction(tg, "7", "✨"), false);
  assert.deepEqual(calls, []);
  assert.equal(await setTelegramReaction(tg, "7", "👍"), true);
  assert.equal(await setTelegramReaction(tg, "7", null), true);
  assert.deepEqual(calls, [reaction(7, "👍"), reaction(7)]);
});

void test("reaction failures and a hanging request are non-throwing and bounded by five seconds", async (t) => {
  const { tg } = recorder();
  for (const request of [
    () => {
      throw new Error("synchronous");
    },
    () => Promise.reject(new Error("offline")),
    () => Promise.resolve({ ok: false, status: 400, body: { ok: false } }),
    () => Promise.resolve({ ok: true, status: 200, body: { ok: false } }),
    () => Promise.resolve({ ok: true, status: 200, body: null }),
  ]) {
    assert.equal(
      await setTelegramReaction({ ...tg, request }, "8", "🔥"),
      false,
    );
  }
  assert.equal(REACTION_TIMEOUT_MS, 5000);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hung = setTelegramReaction(
    { ...tg, request: () => new Promise<never>(() => {}) },
    "8",
    "🔥",
  );
  t.mock.timers.tick(5000);
  assert.equal(await hung, false);
});

void test("a queued message cannot steal the first turn's reaction; replays are harmless", async () => {
  const { tg, calls } = recorder();
  const turns = new TelegramTurnReactions();
  await turns.accept(tg, "42:", "first", "10", defaults);
  turns.bind("42:", "s", "t1", "10");
  await turns.accept(tg, "42:", "next", "11", defaults);
  turns.bind("42:", "s", "t1", "11");
  await turns.finish(tg, "unrelated", "t1");
  await turns.finish(tg, "s", "t1", true);
  await turns.finish(tg, "s", "t1", true);
  turns.bind("42:", "s", "t2", "11");
  await turns.finish(tg, "s", "t2");
  assert.deepEqual(calls, [
    reaction(10, "🔥"),
    reaction(11, "🔥"),
    reaction(10, "⚡"),
    reaction(11),
  ]);
});

void test("HITL continuation with old auth binds its ingress, abandonment clears only its own message", async () => {
  const { tg, calls } = recorder();
  const turns = new TelegramTurnReactions();
  await turns.accept(tg, "42:", "answer", "12", defaults);
  await turns.accept(tg, "42:", "dropped", "13", defaults);
  turns.bind("42:", "s", "continuation", "9", "answer");
  await turns.abandon(tg, "dropped");
  await turns.finish(tg, "s", "continuation", true);
  assert.deepEqual(calls, [
    reaction(12, "🔥"),
    reaction(13, "🔥"),
    reaction(13),
    reaction(12, "⚡"),
  ]);
});
