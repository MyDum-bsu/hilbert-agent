import assert from "node:assert/strict";
import test from "node:test";
import type { TelegramInboundMessage } from "./telegram-inbound.ts";
import { isStandaloneAck, zeroLlmBypass } from "./zero-llm-bypass.ts";

function plain(
  text: string,
  fields: Record<string, unknown> = {},
): TelegramInboundMessage {
  return {
    messageId: "9",
    chat: { type: "private", id: "42" },
    from: { id: "42", isBot: false },
    attachments: [],
    caption: "",
    text,
    raw: {
      text,
      message_id: 9,
      from: { is_bot: false, id: 42 },
      chat: { type: "private", id: 42 },
      ...fields,
    },
  };
}

const idle = { isChatConfirmedIdle: true };

void test("only standalone RU/EN/emoji acknowledgements, at most 24 characters", () => {
  for (const text of [
    "спасибо",
    " Спасибо! ",
    "ОК",
    "окей",
    "понял",
    "Поняла.",
    "принято",
    "благодарю",
    "ок, спасибо",
    "Спасибо! 🙏",
    "thank you",
    "OK!",
    "Okay",
    "thanks",
    "Thx",
    "Got it.",
    "understood",
    "noted",
    "👍",
    "👌",
    "🙏",
    "❤️",
    "🫡",
    "ok".padEnd(24),
  ]) {
    assert.ok(isStandaloneAck(text), text);
    assert.equal(zeroLlmBypass(plain(text), idle), "ack", text);
  }
  for (const text of [
    "",
    " ",
    "?",
    "ок?",
    "ок？",
    "OK?!",
    "да",
    "yes",
    "нет",
    "no",
    "go",
    "ок, запускай",
    "спасибо, но",
    "Спасибо! Позвони",
    "ok next",
    "ok\nнет",
    "ты понял",
    "ok".padEnd(25),
    "ок https://a.ru",
    "👍 t.me/x",
    "ok.io",
    "ok\u200b",
    "\uFEFFok",
    "👍?",
    "#ok",
    "/ok",
    "/rules",
    "окей, а что дальше?",
  ]) {
    assert.equal(isStandaloneAck(text), false, text);
  }
});

void test("/rules accepts only the exact command and this bot's optional username", () => {
  const bot = { ...idle, botUsername: "hilbert_bot" };
  assert.equal(zeroLlmBypass(plain("/rules"), idle), "rules");
  assert.equal(zeroLlmBypass(plain("/rules@hilbert_bot"), idle), null);
  for (const [text, offset, length] of [
    ["/rules", 0, 6],
    ["/rules@hilbert_bot", 0, 18],
    ["  /rules@Hilbert_Bot", 2, 18],
  ] as const) {
    const entities = [{ type: "bot_command", offset, length }];
    assert.equal(zeroLlmBypass(plain(text, { entities }), bot), "rules", text);
    assert.equal(zeroLlmBypass(plain(text, { entities: [] }), bot), "rules");
  }
  for (const text of [
    "\n/rules",
    "/rules ",
    "/rules\n",
    "/RULES",
    "/rules@assistant",
    "/rules add",
    "/rules?",
    "rules",
  ]) {
    assert.equal(zeroLlmBypass(plain(text), bot), null, text);
  }
});

void test("only one exact bot_command span can bypass, never on an ack", () => {
  const command = { type: "bot_command", offset: 0, length: 6 };
  const bot = { ...idle, botUsername: "hilbert_bot" };
  for (const text of ["спасибо", "ок", "/rules@other_bot"]) {
    const entities = [{ ...command, length: text.length }];
    assert.equal(zeroLlmBypass(plain(text, { entities }), bot), null, text);
  }
  for (const entities of [
    [null],
    [{ ...command, offset: 1 }],
    [{ ...command, length: 5 }],
    [command, command],
    [command, { ...command, type: "url" }],
    [command, { ...command, type: "text_link" }],
    [command, { ...command, type: "bold" }],
  ]) {
    assert.equal(zeroLlmBypass(plain("/rules", { entities }), idle), null);
  }
});

for (const text of ["спасибо", "/rules"]) {
  void test(`${text}: positive idle proof, private human sender and a single plain text carrier required`, () => {
    const base = plain(text);
    for (const proof of [
      {},
      { isChatConfirmedIdle: false },
      { ...idle, receivedDuringTurn: true },
      { ...idle, peerBotIds: new Set(["42"]) },
    ]) {
      assert.equal(zeroLlmBypass(base, proof), null);
    }
    for (const patch of [
      { chat: { id: "-1", type: "group" } },
      { chat: { id: "-1", type: "supergroup" } },
      { chat: { id: "-1", type: "channel" } },
      { from: undefined },
      { from: { id: "42", isBot: true } },
      { caption: text },
      { attachments: [{}] },
      { replyToMessage: {} },
    ])
      assert.equal(
        zeroLlmBypass({ ...base, ...patch }, idle),
        null,
        JSON.stringify(patch),
      );
    for (const fields of [
      { from: { id: 42, is_bot: true } },
      { from: { id: 42 } },
      { from: { id: 11, is_bot: false } },
      { iva_peer_bot_from: { botId: "42" } },
      { via_bot: {} },
      { sender_business_bot: {} },
      { iva_buffered: ["previous"] },
      { iva_parts: [base.raw, base.raw] },
      { iva_parts: [null, base.raw] },
      { iva_button_tap: true },
      { text: "mismatch" },
      { caption: "hidden" },
      { photo: [{ file_id: "p" }] },
      { document: {} },
      { voice: {} },
      { animation: {} },
      { sticker: {} },
      { video: {} },
      { location: {} },
      { venue: {} },
      { poll: {} },
      { contact: {} },
      { rich_message: {} },
      { forward_origin: {} },
      { forward_from: {} },
      { is_automatic_forward: true },
      { forward_date: 123 },
      { reply_to_message: {} },
      { external_reply: {} },
      { reply_to_story: {} },
      { quote: {} },
      { entities: [{ type: "url", offset: 0, length: text.length }] },
      { entities: [{ type: "text_link", url: "https://example.com" }] },
      { entities: [{ type: "bold", offset: 0, length: text.length }] },
      { entities: [{ type: "bot_command" }] },
      { entities: {} },
      { caption_entities: [{ type: "url" }] },
      { link_preview_options: { url: "https://example.com" } },
      { unknown_content: "other" },
    ])
      assert.equal(
        zeroLlmBypass(plain(text, fields), idle),
        null,
        JSON.stringify(fields),
      );
    assert.ok(
      zeroLlmBypass(
        plain(text, { entities: [], date: 123, iva_bot_id: "1" }),
        idle,
      ),
    );
  });
}
