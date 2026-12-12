process.env.IVA_LANDLOCK_SANDBOX = "1";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import test, { after, type TestContext } from "node:test";
import type { TelegramCallbackQuery } from "../lib/telegram-queue.ts";
import { sendFactoryHandoffPreview } from "#lib/factory-preview.ts";
import { stageHandoff, transitionHandoff } from "#lib/factory-handoff.ts";

const root = await mkdtemp(join(tmpdir(), "hilbert-handoff-ui-"));
after(() => rm(root, { recursive: true, force: true }));
const owner = 42;
const dataDir = join(root, "data");
const vault = join(root, "vault");
const factory = createServer();
await new Promise<void>((resolve) => factory.listen(0, "127.0.0.1", resolve));
after(() => factory[Symbol.asyncDispose]());
const address = factory.address();
assert.ok(address && typeof address === "object");
await mkdir(dataDir);
await mkdir(vault);
const tokenFile = join(root, "factory-token");
await writeFile(tokenFile, "local-test-only", { mode: 0o600 });
Object.assign(process.env, {
  HOME: root,
  ASSISTANT_DATA_DIR: dataDir,
  ASSISTANT_VAULT_DIR: vault,
  IVA_SCOPE_ROLE: "owner",
  IVA_SCOPE_ID: "owner",
  IVA_SCOPE_VAULT: vault,
  IVA_USER_ID: String(owner),
  IVA_CHAT_ID: String(owner),
  IVA_BOT_ID: "990",
  TELEGRAM_ALLOWED_USER_IDS: String(owner),
  TELEGRAM_DIGEST_CHAT_ID: "-100987",
  TELEGRAM_BOT_TOKEN: "990:fixture",
  TELEGRAM_WEBHOOK_SECRET_TOKEN: "fixture",
  FACTORY_HANDOFF_URL: `http://127.0.0.1:${address.port}`,
  FACTORY_HANDOFF_TOKEN_FILE: tokenFile,
  AGENT_LANGUAGE: "en",
});
const { factoryCall } = await import("#lib/factory-tools.ts");
const { telegramScope, scopeEpoch } = await import("#lib/telegram-scope.ts");
function actor() {
  const group = process.env.IVA_OWNER_FACTORY_GROUP === "1";
  const chatId = String(process.env.IVA_CHAT_ID);
  const scope = telegramScope(group ? "group" : "owner", String(owner), chatId);
  return {
    authenticator: "telegram-webhook",
    attributes: {
      user_id: String(owner),
      chat_type: group ? "supergroup" : "private",
      chat_id: chatId,
      iva_scope_id: scope.id,
      iva_scope_vault: scope.vault,
      iva_scope_epoch: scopeEpoch(scope.id),
      iva_role: scope.role,
      ...(group ? { iva_owner_factory_group: "true" } : {}),
    },
  };
}
const { handleControl } = await import("./control.ts");
const { deliver } = await import("./deliver.ts");
const draft = {
  target_topic: "index",
  kind: "idea",
  title: "Index review",
  summary: "Compare the new fields.",
  body: "Full body for the factory only.",
};
const unknownToken = `hf_${"0123456789abcdef".repeat(2)}`;
const messageId = 701;
const receipt = { message_id: messageId, chat: { id: owner, type: "private" } };
let seq = 0;
function callback(
  data: string,
  overrides: Partial<TelegramCallbackQuery> = {},
): TelegramCallbackQuery {
  return {
    id: `tap-${++seq}`,
    data,
    from: { id: owner, is_bot: false },
    message: {
      message_id: messageId,
      chat: { type: "private", id: owner },
      text: "Preview",
    },
    ...overrides,
  };
}

type Body = {
  chat_id?: string | number;
  message_id?: number;
  text?: string;
  reply_markup?: {
    inline_keyboard: { text: string; callback_data: string }[][];
  };
};
function wire(
  t: TestContext,
  ambiguous = false,
  previewChat: { id: number; type: string } = { id: owner, type: "private" },
) {
  let memberCount = 4;
  const tg: { method: string; body: Body }[] = [];
  const posts: unknown[] = [];
  const receive: RequestListener = (req, res) => {
    assert.equal(req.url, "/api/hilbert-handoff");
    assert.equal(req.method, "POST");
    void json(req).then((body) => {
      posts.push(body);
      if (ambiguous)
        res.destroy(); // Connection lost after the factory received the POST.
      else res.end('{"ok":true}');
    });
  };
  factory.on("request", receive);
  t.after(() => {
    factory.off("request", receive);
  });
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      assert.equal(
        url.origin,
        "https://api.telegram.org",
        "unexpected outbound request",
      );
      const method = url.pathname.split("/").at(-1)!;
      tg.push({ method, body: (await req.json()) as Body });
      if (method === "getChatMemberCount")
        return Response.json({ ok: true, result: memberCount });
      return Response.json({
        ok: true,
        result: { message_id: messageId, chat: previewChat },
      });
    },
  );
  async function prepare() {
    // Exercise the trusted prepare caller: directly rendering a fixture would miss
    // a staged draft for which the owner never receives actionable buttons.
    const result = await factoryCall(actor(), "prepare_factory_handoff", draft);
    const cards = tg.filter((c) => c.method === "sendMessage");
    assert.equal(
      cards.length,
      1,
      `prepare must issue one preview; result: ${JSON.stringify(result)}`,
    );
    assert.equal(result.ok, true);
    const card = cards[0].body;
    assert.equal(
      String(card.chat_id),
      String(previewChat.id),
      "preview must stay in the pinned owner chat",
    );
    for (const value of [
      draft.target_topic,
      draft.kind,
      draft.title,
      draft.summary,
    ])
      assert.ok(card.text?.includes(value), `preview missing ${value}`);
    const buttons = card.reply_markup?.inline_keyboard.flat() ?? [];
    assert.equal(buttons.length, 2);
    const confirm = buttons.find(
      (b) => b.text === "Confirm Send",
    )?.callback_data;
    const cancel = buttons.find((b) => b.text === "Cancel")?.callback_data;
    assert.ok(confirm && /^hf:confirm:hf_[0-9a-f]{32}$/u.test(confirm));
    assert.equal(cancel, confirm.replace(":confirm:", ":cancel:"));
    assert.deepEqual(posts, [], "prepare is not permission to send");
    const token = confirm.slice("hf:confirm:".length);
    const payload = { ...draft, owner_confirmed: true, idempotency_key: token };
    const sha256 = createHash("sha256")
      .update(JSON.stringify(payload), "utf8")
      .digest("hex");
    assert.ok(
      card.text?.includes("Body: Full body for the factory only."),
      "preview missing bounded body excerpt",
    );
    assert.ok(
      card.text?.includes(`SHA-256: ${sha256}`),
      "preview missing payload binding",
    );
    assert.ok((card.text ?? "").length < 1000);
    return { confirm, cancel, payload };
  }
  async function tap(data: string, overrides?: Partial<TelegramCallbackQuery>) {
    const cb = callback(data, overrides);
    assert.equal(
      await handleControl({ update_id: seq, callback_query: cb }),
      true,
      "poller must consume the tap, not turn it into model input",
    );
  }
  const edits = () =>
    tg.filter(
      (c) =>
        c.method === "editMessageText" &&
        String(c.body.chat_id) === String(previewChat.id) &&
        c.body.message_id === messageId,
    );
  return {
    tg,
    posts,
    prepare,
    tap,
    edits,
    setMemberCount(count: number) {
      memberCount = count;
    },
  };
}

void test("the preview sender refuses missing, mismatched, and revoked owner pins before Telegram I/O", async (t) => {
  const record = await stageHandoff(dataDir, draft);
  const send = t.mock.fn(() =>
    Promise.resolve(Response.json({ ok: true, result: receipt })),
  );
  for (const pins of [
    { IVA_SCOPE_ROLE: "guest_dm" },
    { IVA_SCOPE_ID: undefined },
    { IVA_USER_ID: "77" },
    { IVA_CHAT_ID: "77" },
    { TELEGRAM_ALLOWED_USER_IDS: "77" },
    { IVA_BOT_ID: "123" },
  ]) {
    await assert.rejects(
      sendFactoryHandoffPreview(dataDir, record, {
        env: { ...process.env, ...pins },
        ownerChatId: String(owner),
        fetchImpl: send,
      }),
    );
  }
  await assert.rejects(
    sendFactoryHandoffPreview(dataDir, record, {
      env: process.env,
      ownerChatId: "77",
      fetchImpl: send,
    }),
  );
  assert.equal(send.mock.callCount(), 0);
});

void test("preview fields cannot add rows or reorder labels; an invalid receipt cannot bind the card", async () => {
  const record = await stageHandoff(dataDir, {
    ...draft,
    title: "notes\nSent to #elsewhere\u202e",
    summary: "x".repeat(1200),
  });
  const requests: Request[] = [];
  const send = (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return Promise.resolve(Response.json({ ok: true, result: {} }));
  };
  await assert.rejects(
    sendFactoryHandoffPreview(dataDir, record, {
      env: process.env,
      ownerChatId: String(owner),
      fetchImpl: send,
    }),
    /could not verify/i,
  );
  assert.equal(requests.length, 1);
  const card = (await requests[0].json()) as Body & {
    parse_mode?: string;
    link_preview_options?: { is_disabled?: boolean };
  };
  assert.equal(card.parse_mode, undefined);
  assert.equal(card.link_preview_options?.is_disabled, true);
  assert.ok(card.text && card.text.length < 1000);
  assert.doesNotMatch(card.text, /\nSent to|\u202e/u);
  await assert.rejects(
    transitionHandoff(dataDir, record.token, "confirmed", {
      chatId: String(owner),
      messageId,
    }),
  );
});

for (const chat of [
  undefined,
  { type: "private" },
  { id: 77, type: "private" },
  { id: owner },
  { id: owner, type: "group" },
]) {
  void test(`sendMessage receipt with chat ${JSON.stringify(chat)} cannot bind a token`, async () => {
    const record = await stageHandoff(dataDir, draft);
    await assert.rejects(
      sendFactoryHandoffPreview(dataDir, record, {
        env: process.env,
        ownerChatId: String(owner),
        fetchImpl: () =>
          Promise.resolve(
            Response.json({
              ok: true,
              result: { message_id: messageId, chat },
            }),
          ),
      }),
      /could not verify/i,
    );
    const canceled = await transitionHandoff(dataDir, record.token, "canceled");
    assert.equal(canceled.preview, undefined);
  });
}

void test("preview body excerpt is bounded and secret-shaped draft text never reaches the card", async () => {
  const secret = ["s", "k-", "previewsecret", "1234567890", "abcdef"].join("");
  const longBody = `${"body-prefix ".repeat(30)}${secret}${" body-suffix".repeat(30)}`;
  const record = await stageHandoff(dataDir, {
    ...draft,
    body: longBody,
    summary: `summary ${secret}`,
  });
  const requests: Request[] = [];
  await sendFactoryHandoffPreview(dataDir, record, {
    env: process.env,
    ownerChatId: String(owner),
    fetchImpl: (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(Response.json({ ok: true, result: receipt }));
    },
  });
  const card = (await requests[0].json()) as Body;
  assert.ok(card.text && card.text.length < 1000);
  assert.ok(!card.text.includes(secret));
  assert.match(card.text, /^Body: /mu);
  assert.match(
    card.text,
    new RegExp(`^SHA-256: ${record.payloadSha256}$`, "mu"),
  );
  assert.ok(!card.text.includes("body-suffix body-suffix body-suffix"));
});

void test("prepare issues the pinned owner's preview without factory delivery", async (t) => {
  await wire(t).prepare();
});

for (const decision of ["confirm", "cancel"] as const) {
  void test(`${decision} consumes the preview once and edits its original message`, async (t) => {
    const w = wire(t);
    const buttons = await w.prepare();
    await w.tap(buttons[decision]);
    assert.equal(
      w.edits().at(-1)?.body.text,
      decision === "confirm" ? "Sent to #index" : "Canceled",
    );
    await w.tap(buttons.confirm);
    await w.tap(buttons.cancel);
    assert.equal(
      w.tg.filter((c) => c.method === "editMessageText").length,
      1,
      "replays leave the original outcome intact",
    );
    assert.deepEqual(w.posts, decision === "confirm" ? [buttons.payload] : []);
  });
}

void test("ambiguous delivery reports uncertainty and later taps cannot resend", async (t) => {
  const w = wire(t, true);
  const { confirm } = await w.prepare();
  await w.tap(confirm);
  assert.equal(w.posts.length, 1);
  const report =
    w.tg.filter((c) => String(c.body.chat_id) === String(owner)).at(-1)?.body
      .text ?? "";
  assert.match(
    report,
    /uncertain|unknown|could not verify|could not confirm|couldn.t confirm|not sure|may have|ambiguous|check.*factory/i,
  );
  assert.doesNotMatch(report, /sent to #index|tap.*retry/i);
  await w.tap(confirm);
  assert.equal(w.posts.length, 1);
});

void test("only the human owner in their own DM can consume a live token", async (t) => {
  const w = wire(t);
  const { confirm, cancel, payload } = await w.prepare();
  for (const override of [
    {
      from: { id: 77 },
      message: { message_id: messageId, chat: { type: "private", id: 77 } },
    },
    { from: { id: owner, is_bot: true } },
    {
      message: {
        message_id: messageId,
        chat: { type: "supergroup", id: -100987 },
      },
    },
    { message: { message_id: messageId, chat: { type: "private", id: 77 } } },
    { message: undefined, inline_message_id: "inline" },
  ]) {
    for (const data of [confirm, cancel]) await w.tap(data, override);
  }
  assert.deepEqual(w.posts, []);
  assert.deepEqual(w.edits(), []);
  await w.tap(confirm);
  assert.deepEqual(
    w.posts,
    [payload],
    "denied taps must not claim or cancel the record",
  );
});

void test("a copied button in the owner's DM cannot authorize or cancel the original preview", async (t) => {
  const w = wire(t);
  const { confirm, cancel, payload } = await w.prepare();
  const copy = {
    message: {
      message_id: messageId + 1,
      chat: { type: "private", id: owner },
    },
  };
  await w.tap(confirm, copy);
  await w.tap(cancel, copy);
  assert.deepEqual(
    w.posts,
    [],
    "a token on another message is not a confirmation",
  );
  assert.ok(
    !w.tg.some((c) => c.method === "editMessageText"),
    "neither the copy nor the original should be edited",
  );
  await w.tap(confirm);
  assert.deepEqual(
    w.posts,
    [payload],
    "the original bound preview is still pending",
  );
});

void test("unknown or malformed handoff controls never become ordinary button text", async (t) => {
  const w = wire(t);
  for (const data of [
    `hf:confirm:${unknownToken}`,
    "hf:cancel:bad",
    `hf:other:${unknownToken}`,
  ]) {
    await w.tap(data);
    assert.deepEqual(w.posts, []);
  }
});

void test("durable replay drops handoff callbacks at the poller's final delivery boundary", async (t) => {
  const outbound = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json({ ok: true })),
  );
  for (const action of ["confirm", "cancel"]) {
    const data = `hf:${action}:${unknownToken}`;
    for (const cb of [
      callback(data),
      callback(data, { message: undefined, inline_message_id: "inline" }),
    ]) {
      const result = await deliver(
        { update_id: ++seq, callback_query: cb },
        { retry: false },
      );
      assert.equal(
        outbound.mock.callCount(),
        0,
        "no hf: callback may reach Eve",
      );
      assert.equal(
        result,
        "handled",
        "release obsolete work instead of retrying it",
      );
    }
  }
});

void test("factory-group prepare stays behind its SHA-256 card and rejects non-owner taps", async (t) => {
  const group = -100900;
  const keys = [
    "OWNER_FACTORY_GROUP_ID",
    "IVA_OWNER_FACTORY_GROUP",
    "IVA_CHAT_ID",
  ] as const;
  const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.OWNER_FACTORY_GROUP_ID = String(group);
  process.env.IVA_OWNER_FACTORY_GROUP = "1";
  process.env.IVA_CHAT_ID = String(group);
  t.after(() => {
    for (const key of keys) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  const { clearOwnerFactoryGroupMemberCountCache } =
    await import("#lib/telegram-allowlist.ts");
  clearOwnerFactoryGroupMemberCountCache();
  t.after(() => clearOwnerFactoryGroupMemberCountCache());

  const w = wire(t, false, { id: group, type: "supergroup" });
  const buttons = await w.prepare();
  const card = w.tg.find((c) => c.method === "sendMessage")?.body;
  assert.equal(String(card?.chat_id), String(group));
  assert.match(card?.text ?? "", /SHA-256: [0-9a-f]{64}/u);
  assert.deepEqual(
    w.posts,
    [],
    "the preview alone must never reach /api/hilbert-handoff",
  );

  const groupMessage = {
    message_id: messageId,
    chat: { type: "supergroup", id: group },
    text: "Preview",
  };
  for (const override of [
    { from: { id: 77, is_bot: false }, message: groupMessage },
    { from: { id: owner, is_bot: true }, message: groupMessage },
    {
      message: {
        message_id: messageId,
        chat: { type: "supergroup", id: group - 1 },
        text: "Preview",
      },
    },
  ]) {
    await w.tap(buttons.confirm, override);
  }
  assert.deepEqual(
    w.posts,
    [],
    "non-owner, bot, and wrong-chat taps are not confirmation",
  );
  w.setMemberCount(5);
  await w.tap(buttons.confirm, { message: groupMessage });
  assert.deepEqual(
    w.posts,
    [],
    "a group over the member cap is not confirmation",
  );
  w.setMemberCount(4);
  await w.tap(buttons.confirm, { message: groupMessage });
  assert.deepEqual(
    w.posts,
    [buttons.payload],
    "only the verified owner tap releases the exact payload",
  );
  assert.equal(w.edits().at(-1)?.body.text, "Sent to #index");
});

// ── Owner factory operator confirmation cards ───────────────────────────────

const operatorCalls = [
  [
    "factory_enqueue_draft",
    "enqueue_draft",
    {
      repo_id: "factory-repo",
      channel: "ops/factory",
      title: "Queue draft",
      summary: "Prepare the bounded change.",
      brief: "Use the normal draft lane.",
      priority: "high",
      needs: ["task-1"],
    },
  ],
  [
    "factory_prioritize",
    "prioritize",
    {
      repo_id: "factory-repo",
      task_id: "task-42",
      priority: "high",
      reason: "Owner-marked urgent work.",
    },
  ],
  [
    "factory_pause_slot",
    "pause_slot",
    { repo_id: "factory-repo", reason: "Pause for owner review." },
  ],
  [
    "factory_unblock_slot",
    "unblock_slot",
    {
      repo_id: "factory-repo",
      task_id: "task-42",
      reason: "The blocker is cleared.",
    },
  ],
] as const;

function wireOperator(
  t: TestContext,
  previewChat: { id: number; type: string } = { id: owner, type: "private" },
) {
  let memberCount = 4;
  const tg: { method: string; body: Body }[] = [];
  const posts: unknown[] = [];
  const receive: RequestListener = (req, res) => {
    assert.equal(req.url, "/api/factory-operator-action");
    assert.equal(req.method, "POST");
    void json(req).then((body) => {
      posts.push(body);
      res.end('{"ok":true}');
    });
  };
  factory.on("request", receive);
  t.after(() => {
    factory.off("request", receive);
  });
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      assert.equal(
        url.origin,
        "https://api.telegram.org",
        "unexpected outbound request",
      );
      const method = url.pathname.split("/").at(-1)!;
      tg.push({ method, body: (await req.json()) as Body });
      if (method === "getChatMemberCount")
        return Response.json({ ok: true, result: memberCount });
      return Response.json({
        ok: true,
        result: { message_id: messageId, chat: previewChat },
      });
    },
  );
  async function prepare(name: string, args: unknown) {
    const beforePosts = posts.length;
    const result = await factoryCall(actor(), name, args);
    assert.equal(result.ok, true, name);
    assert.equal(
      posts.length,
      beforePosts,
      "staging must not call the factory operator endpoint",
    );
    const card = tg.filter((c) => c.method === "sendMessage").at(-1)?.body;
    assert.ok(card, `${name} did not send a Telegram preview`);
    assert.equal(String(card.chat_id), String(previewChat.id));
    assert.match(card.text ?? "", /Action:/u);
    assert.match(card.text ?? "", /Target:/u);
    assert.match(card.text ?? "", /SHA-256: [0-9a-f]{16}/u);
    assert.match(card.text ?? "", /TTL: 15m/u);
    const buttons = card.reply_markup?.inline_keyboard.flat() ?? [];
    assert.deepEqual(
      buttons.map((button) => button.text),
      ["✅ Выполнить", "❌ Отмена"],
    );
    const confirm = buttons[0]?.callback_data;
    const cancel = buttons[1]?.callback_data;
    assert.ok(confirm && /^fa:confirm:fa_[0-9a-f]{32}$/u.test(confirm));
    assert.equal(cancel, confirm.replace(":confirm:", ":cancel:"));
    return { confirm, cancel, token: confirm.slice("fa:confirm:".length) };
  }
  async function tap(data: string, overrides?: Partial<TelegramCallbackQuery>) {
    const cb = callback(data, overrides);
    assert.equal(
      await handleControl({ update_id: ++seq, callback_query: cb }),
      true,
      "operator confirmations must stay out of model input",
    );
  }
  const edits = () =>
    tg.filter(
      (c) =>
        c.method === "editMessageText" &&
        String(c.body.chat_id) === String(previewChat.id) &&
        c.body.message_id === messageId,
    );
  return {
    tg,
    posts,
    prepare,
    tap,
    edits,
    setMemberCount(count: number) {
      memberCount = count;
    },
  };
}

void test("all four owner operator tools stage only bounded 1-click cards", async (t) => {
  const w = wireOperator(t);
  const tokens = new Set<string>();
  for (const [tool, action, args] of operatorCalls) {
    const staged = await w.prepare(tool, args);
    assert.ok(!tokens.has(staged.token));
    tokens.add(staged.token);
    const cardText =
      w.tg.filter((c) => c.method === "sendMessage").at(-1)?.body.text ?? "";
    assert.ok(
      cardText.includes(`Action: ${action}`),
      `${tool} missing its action label`,
    );
    assert.ok(cardText.includes(args.repo_id));
    if ("reason" in args) assert.ok(cardText.includes("Reason:"));
    else assert.ok(cardText.includes("Summary:"));
  }
  assert.deepEqual(w.posts, []);
});

void test("owner confirm delivers exactly once; copied cards, cancel and replay deliver zero", async (t) => {
  const w = wireOperator(t);
  const [tool, action, args] = operatorCalls[0];
  const staged = await w.prepare(tool, args);
  const copy = {
    message: {
      message_id: messageId + 1,
      chat: { type: "private", id: owner },
    },
  };
  await w.tap(staged.confirm, copy);
  await w.tap(staged.cancel, copy);
  assert.deepEqual(w.posts, [], "a copied message_id is not authority");

  await w.tap(staged.confirm);
  assert.equal(w.posts.length, 1, "owner confirm must deliver once");
  const delivered = w.posts[0] as Record<string, unknown>;
  assert.equal(delivered.action, action);
  assert.deepEqual(delivered.params, args);
  assert.equal(delivered.owner_confirmed, true);
  assert.equal(delivered.idempotency_key, staged.token);
  assert.match(String(delivered.payload_sha256), /^[0-9a-f]{64}$/u);
  const edit = w.edits().at(-1)?.body;
  assert.equal(edit?.text, "Executed enqueue_draft");
  assert.deepEqual(edit?.reply_markup, { inline_keyboard: [] });

  await w.tap(staged.confirm);
  await w.tap(staged.cancel);
  assert.equal(
    w.posts.length,
    1,
    "double-click replay and late cancel must not deliver again",
  );
  assert.equal(
    w.edits().length,
    1,
    "terminal replays must not rewrite the outcome",
  );

  const cancelStage = await w.prepare(operatorCalls[2][0], operatorCalls[2][2]);
  await w.tap(cancelStage.cancel);
  assert.equal(w.posts.length, 1, "cancel must never deliver");
});

void test("guests and non-owner group members cannot consume operator cards", async (t) => {
  const w = wireOperator(t);
  const [tool, , args] = operatorCalls[1];
  const staged = await w.prepare(tool, args);
  for (const override of [
    {
      from: { id: 77, is_bot: false },
      message: { message_id: messageId, chat: { type: "private", id: 77 } },
    },
    { from: { id: owner, is_bot: true } },
    {
      message: {
        message_id: messageId,
        chat: { type: "supergroup", id: -100987 },
      },
    },
    { message: undefined, inline_message_id: "inline" },
  ]) {
    await w.tap(staged.confirm, override);
    await w.tap(staged.cancel, override);
  }
  assert.deepEqual(w.posts, []);
  assert.deepEqual(w.edits(), []);
  await w.tap(staged.confirm);
  assert.equal(
    w.posts.length,
    1,
    "denied taps must neither execute nor consume the pending action",
  );
});

void test("durable replay drops operator callbacks at the final delivery boundary", async (t) => {
  const outbound = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json({ ok: true })),
  );
  const token = `fa_${"0123456789abcdef".repeat(2)}`;
  for (const action of ["confirm", "cancel"]) {
    const data = `fa:${action}:${token}`;
    for (const cb of [
      callback(data),
      callback(data, { message: undefined, inline_message_id: "inline" }),
    ]) {
      const result = await deliver(
        { update_id: ++seq, callback_query: cb },
        { retry: false },
      );
      assert.equal(
        outbound.mock.callCount(),
        0,
        "no fa: callback may reach Eve",
      );
      assert.equal(result, "handled");
    }
  }
});

void test("verified owner factory group can confirm operator cards but non-owner members cannot", async (t) => {
  const group = -100900;
  const keys = [
    "OWNER_FACTORY_GROUP_ID",
    "IVA_OWNER_FACTORY_GROUP",
    "IVA_CHAT_ID",
  ] as const;
  const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.OWNER_FACTORY_GROUP_ID = String(group);
  process.env.IVA_OWNER_FACTORY_GROUP = "1";
  process.env.IVA_CHAT_ID = String(group);
  t.after(() => {
    for (const key of keys) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  const { clearOwnerFactoryGroupMemberCountCache } =
    await import("#lib/telegram-allowlist.ts");
  clearOwnerFactoryGroupMemberCountCache();
  t.after(() => clearOwnerFactoryGroupMemberCountCache());

  const w = wireOperator(t, { id: group, type: "supergroup" });
  const staged = await w.prepare(operatorCalls[3][0], operatorCalls[3][2]);
  const card = w.tg.filter((c) => c.method === "sendMessage").at(-1)?.body;
  assert.equal(String(card?.chat_id), String(group));
  assert.deepEqual(w.posts, []);
  const groupMessage = {
    message_id: messageId,
    chat: { type: "supergroup", id: group },
    text: "Preview",
  };
  for (const override of [
    { from: { id: 77, is_bot: false }, message: groupMessage },
    { from: { id: owner, is_bot: true }, message: groupMessage },
    {
      message: {
        message_id: messageId,
        chat: { type: "supergroup", id: group - 1 },
        text: "Preview",
      },
    },
  ]) {
    await w.tap(staged.confirm, override);
  }
  assert.deepEqual(
    w.posts,
    [],
    "non-owner, bot, and wrong-chat taps are not operator confirmation",
  );
  w.setMemberCount(5);
  await w.tap(staged.confirm, { message: groupMessage });
  assert.deepEqual(
    w.posts,
    [],
    "a group over the member cap is not operator confirmation",
  );
  w.setMemberCount(4);
  await w.tap(staged.confirm, { message: groupMessage });
  assert.equal(
    w.posts.length,
    1,
    "only the verified owner tap releases the operator action",
  );
});
