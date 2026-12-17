import "../../scripts/lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { AuthPrincipal } from "eve";
import type { RouteHandlerArgs, Session } from "eve/channels";
import type { TelegramChannelState } from "eve/channels/telegram";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";

const root = tempDir("hilbert-channel-");
const data = join(root, "data");
const vault = join(root, "vault");
const token = "000000000:TEST_LOCAL_ONLY";
const secret = "local-only";
mkdirSync(join(data, "run-status.d"), { recursive: true });
mkdirSync(vault);
Object.assign(process.env, {
  ASSISTANT_DATA_DIR: data,
  ASSISTANT_VAULT_DIR: vault,
  TELEGRAM_BOT_TOKEN: token,
  TELEGRAM_WEBHOOK_SECRET_TOKEN: secret,
  TELEGRAM_ALLOWED_USER_IDS: "42,43",
  OWNER_USER_ID: "42",
  TELEGRAM_ALLOWED_GROUP_IDS: "-45",
  AGENT_LANGUAGE: "en",
  HILBERT_ENABLED: "1",
  HILBERT_STATUS_REACTIONS: "1",
  HILBERT_REACTION_START_EMOJI: "🔥",
  HILBERT_REACTION_DONE_EMOJI: "⚡",
  HILBERT_REACTION_ACK_EMOJI: "👍",
  TELEGRAM_API_BASE_URL: "http://127.0.0.1:1///",
});

const { createTelegramChannel } = await import("./telegram.ts");
const {
  addTelegramQueueReceipt,
  TELEGRAM_ACCEPTANCE_KIND_HEADER,
  TELEGRAM_ACCEPTANCE_ROUTE,
} = await import("../lib/telegram-acceptance-wire.ts");
const { getChatStatus, isChatStatusConfirmedFree } =
  await import("../lib/run-status.ts");
const { closeTelegramAcceptedTyping } =
  await import("../lib/telegram-draft.ts");

type Turn = { state: TelegramChannelState; principal: AuthPrincipal };
type Call = {
  url: string;
  body: Record<string, unknown>;
  signal?: AbortSignal | null;
};
const emoji = (value: string) => [{ type: "emoji", emoji: value }];
const reactions = (calls: Call[]) =>
  calls
    .filter(({ url }) => url.endsWith("/setMessageReaction"))
    .map(({ body }) => [body.message_id, body.reaction]);
let sequence = 0;

// Drive the real webhook, inbound pipeline, adapter and channel event handlers.
// The only Core boundary is from(...).send/respond: count every requested turn.
function harness(
  overrides: NodeJS.ProcessEnv = {},
  reply?: (call: Call) => Response | Promise<Response>,
  live = false,
) {
  const calls: Call[] = [];
  const turns: Turn[] = [];
  const fetched: typeof fetch = (input, init) => {
    assert.ok(typeof init?.body === "string");
    const call = {
      url: input instanceof Request ? input.url : String(input),
      body: JSON.parse(init.body) as Record<string, unknown>,
      signal: init?.signal,
    };
    calls.push(call);
    return Promise.resolve(
      reply?.(call) ?? Response.json({ ok: true, result: true }),
    );
  };
  const channel = createTelegramChannel({
    env: () => ({ ...process.env, ...overrides }),
    api: live ? undefined : { fetch: fetched },
  });
  const session: Session = {
    id: `session-${++sequence}`,
    cancel: () => Promise.resolve({ status: "cancelled" }),
    reset: () => assert.fail("unexpected session reset"),
    respond: () => assert.fail("unexpected HITL response"),
  };
  async function post(fields: Record<string, unknown>, durable = false) {
    const path = durable ? TELEGRAM_ACCEPTANCE_ROUTE : "/eve/v1/telegram";
    const route = channel.routes.find(
      (r) => r.transport !== "websocket" && r.path === path,
    );
    assert.ok(route && route.transport !== "websocket");
    const pending: Promise<unknown>[] = [];
    const args: RouteHandlerArgs<TelegramChannelState> = {
      from: () => ({
        send: (_message, options) => {
          assert.ok(
            options?.state && options.auth && "principalId" in options.auth,
          );
          turns.push({ state: options.state, principal: options.auth });
          return Promise.resolve(session);
        },
        respond: () => assert.fail("unexpected respond"),
        compact: () => assert.fail("unexpected compact"),
        clear: () => assert.fail("unexpected clear"),
        reset: () => assert.fail("unexpected reset"),
        cancel: () => session.cancel(),
      }),
      attachSession: () => session,
      resolveSession: () => Promise.resolve(undefined),
      waitUntil: (task) => pending.push(task),
    };
    const update = {
      update_id: ++sequence,
      message: {
        message_id: sequence,
        date: 1_750_000_000,
        chat: { id: 42, type: "private" },
        from: { id: 42, is_bot: false },
        ...fields,
      },
    };
    const request = new Request(`http://127.0.0.1${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": secret,
      },
      body: JSON.stringify(durable ? addTelegramQueueReceipt(update) : update),
    });
    const response = await route.handler(request, args);
    assert.ok(response.ok, `${path}: ${response.status}`);
    await Promise.all(pending);
    return response;
  }
  async function start(index = 0) {
    const { state, principal } = turns[index];
    const turnId = `turn-${index}`;
    const current = {
      id: session.id,
      auth: { current: principal, initiator: principal },
    };
    const adapter = channel.adapter.createAdapterContext({
      state,
      session: current,
    });
    const ctx = {
      session: current,
      channel: { kind: "channel:telegram" },
      getSandbox: () => Promise.reject(new Error("unexpected sandbox")),
    };
    const events = channel.events!;
    await events["turn.started"]!({ turnId }, adapter, ctx);
    return {
      answer: () =>
        events["message.completed"]!(
          { turnId, stepIndex: 0, message: "Reply" },
          adapter,
          ctx,
        ),
      finish: (
        name:
          | "turn.completed"
          | "turn.cancelled"
          | "turn.failed"
          | "session.failed",
      ) =>
        events[name]!(
          { turnId, sessionId: session.id, message: "test failure" },
          adapter,
          ctx,
        ),
    };
  }
  return { calls, post, turns, start };
}

void test("loopback: uncached media, outbound reply, 🔥 → ⚡ and same-chat thanks without a Core turn", async (t) => {
  const calls: Call[] = [];
  const server = createServer((req, res) => {
    void text(req).then((payload) => {
      const url = req.url ?? "";
      const body = payload
        ? (JSON.parse(payload) as Record<string, unknown>)
        : {};
      calls.push({ url, body });
      if (url.startsWith("/file/")) return res.end("local document");
      const result = url.endsWith("/getFile")
        ? { file_path: "docs/local.txt" }
        : true;
      res.end(JSON.stringify({ ok: true, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const realFetch = globalThis.fetch;
  const escaped: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith(`${base}/`)) {
        escaped.push(url);
        return Promise.reject(new Error("non-loopback transport"));
      }
      return realFetch(input, init);
    },
  );
  const h = harness(
    {
      TELEGRAM_API_BASE_URL: `${base}///`,
      TG_SIM_API_URL: "http://127.0.0.1:2",
    },
    undefined,
    true,
  );
  await h.post({
    message_id: 101,
    document: { file_name: "local.txt", file_id: "f", mime_type: "text/plain" },
  });
  assert.deepEqual(reactions(calls), [[101, emoji("🔥")]]);
  assert.equal(h.turns.length, 1);
  assert.ok(calls.some((c) => c.url === `/bot${token}/getFile`));
  assert.ok(calls.some((c) => c.url === `/file/bot${token}/docs/local.txt`));
  const turn = await h.start();
  await turn.answer();
  await turn.finish("turn.completed");
  assert.ok(
    calls.some(
      (c) => c.url === `/bot${token}/sendMessage` && c.body.text === "Reply",
    ),
  );
  assert.equal(getChatStatus("42:")?.status, "idle");
  assert.equal(isChatStatusConfirmedFree("42:"), true);
  const before = calls.length;
  await h.post({ message_id: 102, text: "спасибо" });
  const accepted = await h.post({ message_id: 103, text: "👍" }, true);
  assert.equal(
    accepted.headers.get(TELEGRAM_ACCEPTANCE_KIND_HEADER),
    "handled",
  );
  assert.equal(h.turns.length, 1);
  assert.equal(
    calls.slice(before).filter((c) => !c.url.endsWith("/setMessageReaction"))
      .length,
    0,
  );
  assert.deepEqual(reactions(calls), [
    [101, emoji("🔥")],
    [101, emoji("⚡")],
    [102, emoji("👍")],
    [103, emoji("👍")],
  ]);
  assert.deepEqual(escaped, []);
});

void test("chat stays busy until the delayed ⚡ reaction settles", async () => {
  const chatKey = "42:";
  const freeWhilePending: boolean[] = [];
  const h = harness({}, async ({ url, body }) => {
    if (
      url.endsWith("/setMessageReaction") &&
      isDeepStrictEqual(body.reaction, emoji("⚡"))
    ) {
      freeWhilePending.push(isChatStatusConfirmedFree(chatKey));
      await delay(40);
      freeWhilePending.push(isChatStatusConfirmedFree(chatKey));
    }
    return Response.json({ ok: true, result: true });
  });
  await h.post({ message_id: 106, text: "hello" });
  const turn = await h.start();
  assert.equal(isChatStatusConfirmedFree(chatKey), false);
  await turn.finish("turn.completed");
  assert.deepEqual(freeWhilePending, [false, false]);
  assert.equal(isChatStatusConfirmedFree(chatKey), true);
});

void test("rejected completion clears the start, rejected acknowledgement sends only local text", async () => {
  const h = harness(
    {
      TELEGRAM_API_BASE_URL: undefined,
      TG_SIM_API_URL: "http://127.0.0.1:5009///",
    },
    ({ body }) => {
      if (JSON.stringify(body.reaction)?.match(/⚡|👍/u))
        return Response.json(
          { ok: false, description: "REACTION_INVALID" },
          { status: 400 },
        );
      return Response.json({ ok: true, result: true });
    },
  );
  await h.post({ message_id: 104, text: "hello" });
  const turn = await h.start();
  await turn.finish("turn.completed");
  await h.post({ message_id: 105, text: "понял" });
  assert.equal(h.turns.length, 1);
  assert.deepEqual(reactions(h.calls), [
    [104, emoji("🔥")],
    [104, emoji("⚡")],
    [104, []],
    [105, emoji("👍")],
  ]);
  assert.deepEqual(
    h.calls
      .filter((c) => c.url.endsWith("/sendMessage"))
      .map((c) => c.body.text),
    ["Принято 👍"],
  );
  for (const call of h.calls) {
    assert.ok(call.url.startsWith(`http://127.0.0.1:5009/bot${token}/`));
    if (call.url.endsWith("/setMessageReaction"))
      assert.ok(call.signal instanceof AbortSignal);
  }
});

void test("cancellation, failure, session failure and media abandonment clear the owner's reaction", async () => {
  for (const event of [
    "turn.cancelled",
    "turn.failed",
    "session.failed",
  ] as const) {
    const h = harness();
    await h.post({ message_id: 110, text: "please review" });
    const turn = await h.start();
    await turn.finish(event);
    assert.deepEqual(
      reactions(h.calls),
      [
        [110, emoji("🔥")],
        [110, []],
      ],
      event,
    );
  }
  const h = harness({}, (call) =>
    call.url.endsWith("/getFile")
      ? Response.json(
          { ok: false, description: "file is too big" },
          { status: 400 },
        )
      : Response.json({ ok: true, result: true }),
  );
  await h.post({ message_id: 111, voice: { file_id: "too-big" } });
  assert.deepEqual(reactions(h.calls), [
    [111, emoji("🔥")],
    [111, []],
  ]);
  assert.equal(h.turns.length, 0);
  assert.equal(isChatStatusConfirmedFree("42:"), true);
});

void test("queued owner replies stay attached to their own turn and clear if the session drops the queue", async () => {
  for (const event of ["turn.completed", "session.failed"] as const) {
    const h = harness();
    await h.post({ message_id: 112, text: "review this" });
    const first = await h.start();
    await h.post({ message_id: 113, text: "ок" });
    assert.equal(h.turns.length, 2, "busy input cannot bypass");
    await first.finish(event);
    if (event === "turn.completed") {
      assert.equal(
        isChatStatusConfirmedFree("42:"),
        false,
        "queued input remains",
      );
      await (await h.start(1)).finish("turn.cancelled");
    }
    assert.deepEqual(reactions(h.calls), [
      [112, emoji("🔥")],
      [113, emoji("🔥")],
      [112, event === "turn.completed" ? emoji("⚡") : []],
      [113, []],
    ]);
    assert.equal(isChatStatusConfirmedFree("42:"), true);
  }
});

void test("an exception between acceptance and dispatch clears the start and releases the claim", async (t) => {
  const blocked = join(root, "not-a-vault");
  writeFileSync(blocked, "not a directory");
  const original = process.env;
  process.env = { ...original, ASSISTANT_VAULT_DIR: blocked };
  t.after(() => {
    process.env = original;
  });
  const h = harness();
  await assert.rejects(
    h.post({ message_id: 115, text: "hello" }),
    /ENOTDIR|EEXIST/u,
  );
  assert.deepEqual(reactions(h.calls), [
    [115, emoji("🔥")],
    [115, []],
  ]);
  assert.equal(h.turns.length, 0);
  assert.equal(isChatStatusConfirmedFree("42:"), true);
});

void test("custom owner reactions, local /rules, non-owner exclusions and opt-out", async () => {
  const h = harness({
    TELEGRAM_BOT_USERNAME: "Hilbert_Bot",
    HILBERT_REACTION_START_EMOJI: "👀",
    HILBERT_REACTION_DONE_EMOJI: "🎉",
    HILBERT_REACTION_ACK_EMOJI: "👌",
  });
  await h.post({ message_id: 120, text: "hello" });
  await (await h.start()).finish("turn.completed");
  await h.post({ message_id: 121, text: "thanks" });
  const dir = join(data, "custom/agent/instructions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "hilbert-rules.md"), "- Be concise\n");
  await h.post({
    message_id: 122,
    text: "/rules",
    entities: [{ type: "bot_command", offset: 0, length: 6 }],
  });
  await h.post({
    message_id: 123,
    text: "/rules@hilbert_bot",
    entities: [{ type: "bot_command", offset: 0, length: 18 }],
  });
  assert.equal(h.turns.length, 1);
  assert.equal(h.calls.filter((c) => c.body.text === "• Be concise").length, 2);
  assert.deepEqual(reactions(h.calls), [
    [120, emoji("👀")],
    [120, emoji("🎉")],
    [121, emoji("👌")],
  ]);
  for (const [env, fields] of [
    [{ HILBERT_ENABLED: "0" }, {}],
    [{ HILBERT_STATUS_REACTIONS: "0" }, {}],
    [{}, { message_id: "not-numeric" }],
    [
      {},
      { from: { id: 43, is_bot: false }, chat: { id: 43, type: "private" } },
    ],
    [{}, { chat: { id: -45, type: "supergroup" }, text: "/task item" }],
  ] as const) {
    const other = harness(env);
    await other.post({ text: "hello", ...fields });
    assert.equal(other.turns.length, 1);
    await (await other.start()).finish("turn.completed");
    assert.deepEqual(reactions(other.calls), []);
  }
  const group = harness();
  await group.post({ chat: { id: -45, type: "group" }, text: "ок" });
  assert.deepEqual(group.turns, []);
  assert.deepEqual(reactions(group.calls), []);
});

void test("invalid command spans and additional entities go to Core", async () => {
  const command = { type: "bot_command", offset: 0, length: 6 };
  for (const [text, entities] of [
    ["спасибо", [{ ...command, length: 7 }]],
    ["/rules", [{ ...command, offset: 1 }]],
    ["/rules", [{ ...command, length: 5 }]],
    ["/rules", [command, { ...command, type: "url" }]],
    ["/rules", [command, { ...command, type: "bold" }]],
    [
      "/rules",
      [command, { ...command, type: "text_link", url: "https://example.org/" }],
    ],
  ] as const) {
    const h = harness();
    await h.post({ text, entities });
    assert.equal(h.turns.length, 1, JSON.stringify({ text, entities }));
    await (await h.start()).finish("turn.completed");
  }
});

void test("queue and steer both decline bypass for corrupt, busy, stale, pending, retiring, retry and queued state", async () => {
  let thread = 1000;
  for (const turnPolicy of ["queue", "steer"]) {
    writeFileSync(join(data, "settings.json"), JSON.stringify({ turnPolicy }));
    for (const status of [
      "{bad",
      { status: "unknown" },
      { status: "running", ingressId: "pending", updatedAt: Date.now() },
      { status: "running", sessionId: "s", turnId: "t", updatedAt: Date.now() },
      { status: "running", sessionId: "s", updatedAt: 1 },
      {
        status: "idle",
        pendingInputRequestIds: ["pending"],
        pendingInputSessionId: "s",
      },
      { status: "idle", pendingInputRequestIds: ["orphan"] },
      { status: "idle", queuedIngressId: "q" },
      { status: "idle", restartRetryData: "retry" },
      {
        status: "idle",
        retireAfterTurn: { replayMs: 1, sessionId: "s", turnId: "t" },
      },
    ]) {
      const key = `42:${++thread}`;
      writeFileSync(
        join(
          data,
          "run-status.d",
          `${Buffer.from(key).toString("base64url")}.json`,
        ),
        typeof status === "string" ? status : JSON.stringify(status),
      );
      const h = harness();
      await h.post({
        message_thread_id: thread,
        text: thread % 2 ? "ок" : "/rules",
      });
      assert.equal(
        h.turns.length,
        1,
        `${turnPolicy} ${JSON.stringify(status)}`,
      );
      assert.deepEqual(reactions(h.calls), [[sequence, emoji("🔥")]]);
      closeTelegramAcceptedTyping({
        chatId: "42",
        messageThreadId: thread,
        request: () => assert.fail("unexpected request"),
      });
    }
    const free = harness();
    await free.post({ message_thread_id: ++thread, text: "ок" });
    assert.equal(free.turns.length, 0);
    assert.deepEqual(reactions(free.calls), [[sequence, emoji("👍")]]);
  }
});
