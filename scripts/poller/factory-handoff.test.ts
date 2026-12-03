import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import type { TelegramCallbackQuery } from "../lib/telegram-queue.ts";

const root = await mkdtemp(join(tmpdir(), "hilbert-handoff-ui-"));
after(() => rm(root, { recursive: true, force: true }));
const owner = 42;
const dataDir = join(root, "data");
const vault = join(root, "vault");
const factory = "http://127.0.0.1:9187";
await mkdir(dataDir);
await mkdir(vault);
const tokenFile = join(root, "factory-token");
await writeFile(tokenFile, "local-test-only", { mode: 0o600 });
Object.assign(process.env, {
  HOME: root, ASSISTANT_DATA_DIR: dataDir, ASSISTANT_VAULT_DIR: vault,
  IVA_SCOPE_ROLE: "owner", IVA_SCOPE_ID: "owner", IVA_SCOPE_VAULT: vault,
  IVA_USER_ID: String(owner), IVA_CHAT_ID: String(owner), IVA_BOT_ID: "990",
  TELEGRAM_ALLOWED_USER_IDS: String(owner), TELEGRAM_DIGEST_CHAT_ID: "-100987",
  TELEGRAM_BOT_TOKEN: "990:fixture", TELEGRAM_WEBHOOK_SECRET_TOKEN: "fixture",
  FACTORY_HANDOFF_URL: factory, FACTORY_HANDOFF_TOKEN_FILE: tokenFile,
  AGENT_LANGUAGE: "en",
});
const { createSuperbotDispatcher } = await import("../mcp/superbot-tools.ts");
const { handleControl } = await import("./control.ts");
const { deliver } = await import("./deliver.ts");
const draft = {
  target_topic: "index", kind: "idea", title: "Index review", summary: "Compare the new fields.",
  body: "Full body for the factory only.",
};
const unknownToken = `hf_${"0123456789abcdef".repeat(2)}`;
const messageId = 701;
let seq = 0;
function callback(data: string, overrides: Partial<TelegramCallbackQuery> = {}): TelegramCallbackQuery {
  return {
    id: `tap-${++seq}`, data, from: { id: owner, is_bot: false },
    message: { message_id: messageId, chat: { type: "private", id: owner }, text: "Preview" },
    ...overrides,
  };
}

type Body = {
  chat_id?: string | number; message_id?: number; text?: string;
  reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
};
function wire(t: TestContext, ambiguous = false) {
  const tg: { method: string; body: Body }[] = [];
  const posts: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (req.url === `${factory}/api/hilbert-handoff` && req.method === "POST") {
      posts.push(await req.json());
      if (ambiguous) throw new TypeError("connection closed after write");
      return Response.json({ ok: true });
    }
    assert.equal(url.origin, "https://api.telegram.org", "unexpected outbound request");
    tg.push({ method: url.pathname.split("/").at(-1)!, body: await req.json() as Body });
    return Response.json({ ok: true, result: { message_id: messageId } });
  });
  async function prepare() {
    // Exercise the trusted prepare caller: directly rendering a fixture would miss
    // a staged draft for which the owner never receives actionable buttons.
    const result = await createSuperbotDispatcher({ env: process.env }).callTool("prepare_factory_handoff", draft);
    const cards = tg.filter(c => c.method === "sendMessage");
    assert.equal(cards.length, 1, `prepare must issue one preview; result: ${JSON.stringify(result.content)}`);
    assert.ok(!result.isError);
    const card = cards[0].body;
    assert.equal(String(card.chat_id), String(owner), "never send the preview to the digest group");
    for (const value of [draft.target_topic, draft.kind, draft.title, draft.summary])
      assert.ok(card.text?.includes(value), `preview missing ${value}`);
    assert.ok(!card.text?.includes(draft.body));
    const buttons = card.reply_markup?.inline_keyboard.flat() ?? [];
    assert.equal(buttons.length, 2);
    const confirm = buttons.find(b => b.text === "Confirm Send")?.callback_data;
    const cancel = buttons.find(b => b.text === "Cancel")?.callback_data;
    assert.ok(confirm && /^hf:confirm:hf_[0-9a-f]{32}$/u.test(confirm));
    assert.equal(cancel, confirm.replace(":confirm:", ":cancel:"));
    assert.deepEqual(posts, [], "prepare is not permission to send");
    const token = confirm.slice("hf:confirm:".length);
    return { confirm, cancel: cancel!, payload: { ...draft, owner_confirmed: true, idempotency_key: token } };
  }
  async function tap(data: string, overrides?: Partial<TelegramCallbackQuery>) {
    const cb = callback(data, overrides);
    assert.equal(await handleControl({ update_id: seq, callback_query: cb }), true,
      "poller must consume the tap, not turn it into model input");
  }
  const edits = () => tg.filter(c => c.method === "editMessageText" &&
    String(c.body.chat_id) === String(owner) && c.body.message_id === messageId);
  return { tg, posts, prepare, tap, edits };
}

void test("prepare issues the pinned owner's preview without factory delivery", async t => {
  await wire(t).prepare();
});

for (const decision of ["confirm", "cancel"] as const) {
  void test(`${decision} consumes the preview once and edits its original message`, async t => {
    const w = wire(t);
    const buttons = await w.prepare();
    await w.tap(buttons[decision]);
    assert.equal(w.edits().at(-1)?.body.text, decision === "confirm" ? "Sent to #index" : "Canceled");
    await w.tap(buttons.confirm);
    await w.tap(buttons.cancel);
    assert.deepEqual(w.posts, decision === "confirm" ? [buttons.payload] : []);
  });
}

void test("ambiguous delivery reports uncertainty and later taps cannot resend", async t => {
  const w = wire(t, true);
  const { confirm } = await w.prepare();
  await w.tap(confirm);
  assert.equal(w.posts.length, 1);
  const report = w.tg.filter(c => String(c.body.chat_id) === String(owner)).at(-1)?.body.text ?? "";
  assert.match(report, /uncertain|unknown|could not verify|could not confirm|couldn.t confirm|not sure|may have|ambiguous|check.*factory/i);
  assert.doesNotMatch(report, /sent to #index|tap.*retry/i);
  await w.tap(confirm);
  assert.equal(w.posts.length, 1);
});

void test("only the human owner in their own DM can consume a live token", async t => {
  const w = wire(t);
  const { confirm, cancel, payload } = await w.prepare();
  for (const override of [
    { from: { id: 77 }, message: { message_id: messageId, chat: { type: "private", id: 77 } } },
    { from: { id: owner, is_bot: true } },
    { message: { message_id: messageId, chat: { type: "supergroup", id: -100987 } } },
    { message: { message_id: messageId, chat: { type: "private", id: 77 } } },
    { message: undefined, inline_message_id: "inline" },
  ]) {
    for (const data of [confirm, cancel]) await w.tap(data, override);
  }
  assert.deepEqual(w.posts, []);
  assert.deepEqual(w.edits(), []);
  await w.tap(confirm);
  assert.deepEqual(w.posts, [payload], "denied taps must not claim or cancel the record");
});

void test("a copied button in the owner's DM cannot authorize or cancel the original preview", async t => {
  const w = wire(t);
  const { confirm, cancel, payload } = await w.prepare();
  const copy = { message: { message_id: messageId + 1, chat: { type: "private", id: owner } } };
  await w.tap(confirm, copy);
  await w.tap(cancel, copy);
  assert.deepEqual(w.posts, [], "a token on another message is not a confirmation");
  await w.tap(confirm);
  assert.deepEqual(w.posts, [payload], "the original bound preview is still pending");
});

void test("unknown or malformed handoff controls never become ordinary button text", async t => {
  const w = wire(t);
  for (const data of [`hf:confirm:${unknownToken}`, "hf:cancel:bad", `hf:other:${unknownToken}`]) {
    await w.tap(data);
    assert.deepEqual(w.posts, []);
  }
});

void test("durable replay drops handoff callbacks at the poller's final delivery boundary", async t => {
  const outbound = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
  for (const action of ["confirm", "cancel"]) {
    const data = `hf:${action}:${unknownToken}`;
    for (const cb of [callback(data), callback(data, { message: undefined, inline_message_id: "inline" })]) {
      const result = await deliver({ update_id: ++seq, callback_query: cb }, { retry: false });
      assert.equal(outbound.mock.callCount(), 0, "no hf: callback may reach Eve");
      assert.equal(result, "handled", "release obsolete work instead of retrying it");
    }
  }
});
