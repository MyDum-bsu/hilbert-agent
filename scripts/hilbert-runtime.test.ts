import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { isRecord } from "../packages/guards/index.ts";

// Exercise the real app, including Telegram authentication, inbound classification,
// scoped prompts, grant discovery and delivery. Only the model and Bot API are doubles.
void test("only a direct owner request grants research or image tools for that Telegram turn", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "hilbert-chat-"));
  for (const name of ["data", "vault", "locks"])
    mkdirSync(join(home, name), { mode: 0o700 });
  const prior = process.env;
  const secret = () => randomBytes(24).toString("hex");
  const token = "93:" + secret();
  const key = secret();
  process.env = {
    PATH: prior.PATH,
    TMPDIR: home,
    HOME: home,
    IVA_ROOT: process.cwd(),
    ASSISTANT_DATA_DIR: join(home, "data"),
    ASSISTANT_VAULT_DIR: join(home, "vault"),
    IVA_LOCK_DIR: join(home, "locks"),
    IVA_ENV_FILE: join(home, ".env"),
    IVA_HEALTH_PROBE: "1",
    IVA_STATS: "off",
    MODEL_PROVIDER: "antigravity",
    ANTIGRAVITY_MODEL: "gemini-4-neon",
    IVA_LANDLOCK_SANDBOX: "1",
    HILBERT_ENABLED: "1",
    ENABLE_SECOND_BRAIN: "1",
    AGENT_LANGUAGE: "ru",
    ASSISTANT_TIMEZONE: "UTC",
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_WEBHOOK_SECRET_TOKEN: key,
    ASSISTANT_BEARER: secret(),
    TELEGRAM_BOT_USERNAME: "hilbert_test_bot",
    TELEGRAM_ALLOWED_USER_IDS: "11",
    OWNER_USER_ID: "11",
  };
  t.after(() => {
    process.env = prior;
    rmSync(home, { recursive: true, force: true });
  });

  const delivered = new EventEmitter();
  const local = globalThis.fetch;
  const bot = {
    id: 93,
    is_bot: true,
    username: "hilbert_test_bot",
    first_name: "Hilbert",
  };
  const blocked: string[] = [];
  let responseId = 100;
  t.mock.method(
    globalThis,
    "fetch",
    async (url: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(url, init);
      const target = new URL(request.url);
      if (
        target.origin !== "https://api.telegram.org" ||
        !target.pathname.startsWith("/bot" + token + "/")
      ) {
        blocked.push(target.protocol);
        throw new Error("Offline rehearsal");
      }
      const method = target.pathname.split("/").at(-1);
      if (method === "getMe") return Response.json({ ok: true, result: bot });
      if (method !== "sendMessage")
        return Response.json({ ok: true, result: true });
      const body: unknown = await request.json();
      assert.ok(isRecord(body));
      const chat = { id: Number(body.chat_id), type: "private" };
      if (body.text === "Готово") delivered.emit("reply", chat.id);
      return Response.json({
        ok: true,
        result: {
          chat,
          from: bot,
          message_id: ++responseId,
          date: Math.floor(Date.now() / 1000),
          text: body.text,
        },
      });
    },
  );

  const { loadAgentApp, startIvaServer } = await import("eve/core/server");
  const app = await loadAgentApp(process.cwd());
  const model = new MockLanguageModelV3({
    doStream: () =>
      Promise.resolve({
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "Готово" },
            { type: "text-end", id: "t" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: {
                  total: 1,
                  noCache: 1,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
            },
          ],
        }),
      }),
  });
  const original = app.agentConfig.model;
  Object.assign(app.agentConfig, { model });
  t.after(() => {
    Object.assign(app.agentConfig, { model: original });
  });
  const server = await startIvaServer({ host: "127.0.0.1", port: 0 });
  let update = 0;
  async function send(id: number, text: string, auth = key, forwarded = false) {
    const date = Math.floor(Date.now() / 1000);
    const message = {
      chat: { id, type: "private" },
      from: { id, is_bot: false, first_name: "Demo" },
      date,
      message_id: ++update,
      text,
      ...(forwarded
        ? {
            forward_origin: {
              type: "hidden_user",
              date,
              sender_user_name: "Example",
            },
          }
        : {}),
    };
    const res = await local(
      "http://127.0.0.1:" + server.port + "/eve/v1/telegram",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": auth,
        },
        body: JSON.stringify({ update_id: update, message }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    await res.arrayBuffer();
    return res.status;
  }
  try {
    assert.equal(await send(11, "PrivateControl", "wrong"), 401);
    assert.equal(await send(22, "PrivateControl"), 200);
    const turns = [
      ["Привет", false, []],
      ["Копни глубже: методы индексации", false, ["deep_research"]],
      ["Нарисуй схему", false, ["generate_image"]],
      ["Нарисуй схему", true, []],
      ["Как дела?", false, []],
    ] as const;
    for (const [text, forwarded, grants] of turns) {
      const reply = once(delivered, "reply", {
        signal: AbortSignal.timeout(15_000),
      });
      const [ids, status] = await Promise.all([
        reply,
        send(11, text, key, forwarded),
      ]);
      assert.equal(status, 200);
      assert.deepEqual(ids, [11]);
      const call = model.doStreamCalls.at(-1);
      assert.ok(call);
      const prompt = JSON.stringify(call.prompt);
      assert.match(prompt, /Гильберт/u);
      assert.doesNotMatch(prompt, /PrivateControl/u);
      const names = call.tools?.map((tool) => tool.name) ?? [];
      assert.ok(names.includes("unified_search"));
      assert.deepEqual(
        names.filter((name) =>
          [
            "bash",
            "schedule",
            "generate_image",
            "edit_image",
            "deep_research",
          ].includes(name),
        ),
        grants,
      );
    }
    assert.equal(model.doStreamCalls.length, turns.length);
    assert.deepEqual(blocked, []);
  } finally {
    await server.close();
  }
});
