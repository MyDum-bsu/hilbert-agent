import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assessQueryBudget } from "./effort-helper.ts";
import {
  convertRegressionSession,
  parseRegressionSession,
} from "./eval-export.ts";
import {
  DEFAULT_LIVE_ADAPTER_PORT,
  NON_OWNER_SANDBOX_TOOLS,
  OWNER_SANDBOX_TOOLS,
  createTgSimLiveAdapter,
  parseLiveAdapterCliArgs,
  validateSandboxPaths,
  validateTelegramSandboxEnv,
} from "./live-adapter.ts";
import {
  CANONICAL_SANDBOX_CHAT_IDS,
  MockTelegramServer,
  SANDBOX_BOT,
} from "./mock-telegram-server.ts";
import { SIM_PRESETS, getSimPreset } from "./presets.ts";
import {
  DEEP_RESEARCH_REPORT_FILENAME,
  DEEP_RESEARCH_REPORT_HTML,
  DEFAULT_LIVE_TIMEOUT_MS,
  driveTurn,
  exportChatToEvalScenario,
  validateLiveTargetUrl,
} from "./runtime-bridge.ts";
import { parseTgSimWebCliArgs } from "./server.ts";
import { parseReportPath, runLiveE2E } from "./e2e-live.ts";
import { sendStaffAlert } from "../staff-alert-send.ts";
import { tickStaffAlerts } from "../../agent/lib/staff-alerts.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const wireModule = pathToFileURL(`${repoRoot}scripts/tg-sim/wire.ts`).href;

function joinedNumber(...parts: string[]): number {
  return Number.parseInt(parts.join(""), 10);
}

function runNode(
  args: string[],
  env: NodeJS.ProcessEnv,
  stdinText?: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env,
      stdio:
        stdinText !== undefined
          ? ["pipe", "pipe", "pipe"]
          : ["ignore", "pipe", "pipe"],
    });
    if (stdinText !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdinText, "utf8");
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", rejectPromise);
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });
}

async function startedServer(t: import("node:test").TestContext) {
  const server = new MockTelegramServer();
  await server.start();
  t.after(() => server.stop());
  return server;
}

type ApiObject = Record<string, unknown>;

function asObject(value: unknown, label = "value"): ApiObject {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value),
    `${label} must be an object`,
  );
  return value as ApiObject;
}

function asArray(value: unknown, label = "value"): unknown[] {
  assert.ok(Array.isArray(value), `${label} must be an array`);
  return value;
}

function asNumber(value: unknown, label = "value"): number {
  assert.equal(typeof value, "number", `${label} must be a number`);
  return value as number;
}

async function apiResult(
  server: MockTelegramServer,
  method: string,
  payload: Record<string, unknown> | FormData,
): Promise<unknown> {
  if (!server.url) throw new Error("server is not started");
  const isForm = typeof FormData !== "undefined" && payload instanceof FormData;
  const response = await fetch(`${server.url}/botsandbox/${method}`, {
    method: "POST",
    ...(isForm
      ? { body: payload }
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
  });
  const body = asObject(await response.json(), `${method} response`);
  assert.equal(
    body.ok,
    true,
    `${method} failed: ${typeof body.description === "string" ? body.description : "unknown"}`,
  );
  return body.result;
}

async function apiObject(
  server: MockTelegramServer,
  method: string,
  payload: Record<string, unknown> | FormData,
): Promise<ApiObject> {
  return asObject(await apiResult(server, method, payload), `${method} result`);
}

async function apiArray(
  server: MockTelegramServer,
  method: string,
  payload: Record<string, unknown>,
): Promise<unknown[]> {
  return asArray(await apiResult(server, method, payload), `${method} result`);
}

void test("canonical sandbox rooms are pre-registered with controls and loopback binding", async (t) => {
  const server = await startedServer(t);
  assert.equal(new URL(server.url ?? "").hostname, "127.0.0.1");
  assert.deepEqual(server.roomKeys(), [
    "owner_dm",
    "guest_a_dm",
    "guest_b_dm",
    "group_lab",
  ]);
  assert.equal(CANONICAL_SANDBOX_CHAT_IDS.owner_dm, joinedNumber("900", "000"));
  assert.equal(
    CANONICAL_SANDBOX_CHAT_IDS.guest_a_dm,
    joinedNumber("900", "001"),
  );
  assert.equal(
    CANONICAL_SANDBOX_CHAT_IDS.guest_b_dm,
    joinedNumber("900", "002"),
  );
  assert.equal(
    CANONICAL_SANDBOX_CHAT_IDS.group_lab,
    -joinedNumber("100", "900001"),
  );

  const owner = server.getChatState("owner_dm");
  assert.equal(owner.role, "owner");
  assert.equal(owner.type, "private");
  assert.deepEqual(owner.controls, { darkfactory: true, secondBrain: true });
  assert.equal(server.getChatState("guest_a_dm").role, "guest_dm");
  assert.equal(server.getChatState("guest_b_dm").role, "guest_dm");
  const group = server.getChatState("group_lab");
  assert.equal(group.role, "group");
  assert.equal(group.type, "supergroup");
  assert.deepEqual(
    group.actors.map((actor) => actor.name),
    ["Owner", "Alice", "Bob", "Mallory"],
  );
  assert.equal(group.topic?.id, 7);

  const again = await server.start();
  assert.equal(again, server.url);
});

void test("mock Bot API covers messages, edits, actions, reactions, callbacks, updates, and attachments", async (t) => {
  const server = await startedServer(t);
  const ownerChat = CANONICAL_SANDBOX_CHAT_IDS.owner_dm;

  const me = await apiObject(server, "getMe", {});
  assert.equal(me.username, SANDBOX_BOT.username);
  assert.equal(await apiResult(server, "deleteWebhook", {}), true);

  const markup = {
    inline_keyboard: [
      [
        { text: "Approve", callback_data: "approve" },
        { text: "Reject", callback_data: "reject" },
      ],
    ],
  };
  const sent = await apiObject(server, "sendMessage", {
    chat_id: ownerChat,
    text: "Preview <b>ready</b>",
    parse_mode: "HTML",
    reply_markup: markup,
    message_thread_id: 7,
  });
  assert.equal(sent.text, "Preview <b>ready</b>");
  assert.equal(sent.message_thread_id, 7);
  assert.deepEqual(sent.reply_markup, markup);

  const edited = await apiObject(server, "editMessageText", {
    chat_id: ownerChat,
    message_id: sent.message_id,
    text: "Preview edited",
    parse_mode: "HTML",
  });
  assert.equal(edited.text, "Preview edited");
  assert.ok(
    asNumber(edited.edit_date, "edit_date") >= asNumber(edited.date, "date"),
  );

  const callback = server.clickInlineButton({
    room: "owner_dm",
    messageId: asNumber(sent.message_id, "message_id"),
    data: "approve",
    actor: "Owner",
  });
  assert.equal(callback.answered, false);
  const updates = await apiArray(server, "getUpdates", { timeout: 0 });
  assert.equal(updates.length, 1);
  assert.equal(
    asObject(asObject(updates[0], "update").callback_query, "callback query")
      .data,
    "approve",
  );
  assert.equal(
    await apiResult(server, "answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "approved",
    }),
    true,
  );
  assert.equal(
    server.getChatState("owner_dm").callbackQueries[0].answered,
    true,
  );

  const injected = server.injectMessage({
    room: "owner_dm",
    actor: "Owner",
    text: "react to this",
  });
  const thumbsUp = String.fromCodePoint(0x1f44d);
  assert.equal(
    await apiResult(server, "setMessageReaction", {
      chat_id: ownerChat,
      message_id: injected.message.messageId,
      reaction: [{ type: "emoji", emoji: thumbsUp }],
    }),
    true,
  );
  const reacted = server
    .getChatState("owner_dm")
    .messages.find(
      (message) => message.messageId === injected.message.messageId,
    );
  assert.equal(reacted?.reactions[0].emoji, thumbsUp);
  assert.equal(reacted?.reactions[0].count, 1);

  assert.equal(
    await apiResult(server, "sendChatAction", {
      chat_id: ownerChat,
      action: "typing",
      message_thread_id: 7,
    }),
    true,
  );
  assert.equal(
    server.getChatState("owner_dm").actions.at(-1)?.action,
    "typing",
  );

  const form = new FormData();
  form.set("chat_id", String(ownerChat));
  form.set("caption", "virtual document");
  form.set(
    "document",
    new Blob(["alpha\nbeta\n"], { type: "text/plain" }),
    "notes.txt",
  );
  const documentMessage = await apiObject(server, "sendDocument", form);
  assert.equal(
    asObject(documentMessage.document, "document").file_name,
    "notes.txt",
  );
  const storedDocument = server
    .getChatState("owner_dm")
    .attachments.find((attachment) => attachment.kind === "document");
  assert.equal(storedDocument?.bytes.toString("utf8"), "alpha\nbeta\n");

  const photo = await apiObject(server, "sendPhoto", {
    chat_id: ownerChat,
    photo: {
      filename: "pixel.png",
      mime_type: "image/png",
      encoding: "base64",
      data: Buffer.from("png-bytes").toString("base64"),
    },
    caption: "virtual photo",
  });
  assert.equal(
    asObject(asArray(photo.photo, "photo")[0], "photo size").file_size,
    Buffer.byteLength("png-bytes"),
  );
  const voice = await apiObject(server, "sendVoice", {
    chat_id: ownerChat,
    voice: {
      filename: "note.ogg",
      mime_type: "audio/ogg",
      data: "voice-bytes",
    },
  });
  assert.equal(
    asObject(voice.voice, "voice").file_size,
    Buffer.byteLength("voice-bytes"),
  );

  const attachmentKinds = [
    ...new Set(
      server
        .getChatState("owner_dm")
        .attachments.map((attachment) => attachment.kind),
    ),
  ].sort();
  assert.deepEqual(attachmentKinds, ["document", "photo", "voice"]);
});

void test("sandbox rooms are configurable and server lifecycle is idempotent", async () => {
  const server = new MockTelegramServer({
    rooms: [
      {
        key: "custom_guest",
        chatId: 444444,
        type: "private",
        role: "guest_dm",
        actors: [{ id: 444444, name: "Casey" }],
      },
    ],
  });
  await server.start();
  assert.deepEqual(server.roomKeys(), ["custom_guest"]);
  assert.equal(server.getChatState("custom_guest").chatId, 444444);
  assert.throws(() => server.getChatState("owner_dm"), /Unknown sandbox room/u);
  await server.stop();
  await server.stop();
  assert.equal(server.url, undefined);
});

void test("getUpdates supports offset acknowledgement and long polling", async (t) => {
  const server = await startedServer(t);
  const first = server.injectMessage({
    room: "guest_a_dm",
    actor: "Alice",
    text: "first",
  });
  const initial = await apiArray(server, "getUpdates", { timeout: 0 });
  assert.equal(initial.length, 1);
  assert.equal(
    asObject(initial[0], "update").update_id,
    first.update.update_id,
  );

  const acknowledged = await apiArray(server, "getUpdates", {
    offset: first.update.update_id + 1,
    timeout: 0,
  });
  assert.deepEqual(acknowledged, []);

  const pending = apiArray(server, "getUpdates", {
    offset: first.update.update_id + 1,
    timeout: 1,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = server.injectMessage({
    room: "guest_a_dm",
    actor: "Alice",
    text: "second",
  });
  const arrived = await pending;
  assert.equal(arrived.length, 1);
  assert.equal(
    asObject(arrived[0], "update").update_id,
    second.update.update_id,
  );
  assert.equal(
    asObject(asObject(arrived[0], "update").message, "message").text,
    "second",
  );
});

void test("SSE subscribers receive live simulated message events", async (t) => {
  const server = await startedServer(t);
  if (!server.url) throw new Error("server is not started");
  const controller = new AbortController();
  const response = await fetch(`${server.url}/events`, {
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") ?? "",
    /text\/event-stream/u,
  );
  if (!response.body) throw new Error("missing event stream");
  const reader = response.body.getReader();
  const readEvent = (async () => {
    let text = "";
    while (!text.includes('"type":"message"')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += Buffer.from(chunk.value).toString("utf8");
    }
    return text;
  })();
  server.injectMessage({ room: "guest_b_dm", actor: "Bob", text: "stream me" });
  const streamText = await readEvent;
  assert.match(streamText, /event: message/u);
  assert.match(streamText, /stream me/u);
  controller.abort();
  void reader.cancel().catch(() => undefined);
});

void test("wire redirects Telegram API traffic to loopback and rejects unsafe targets fail-closed", async (t) => {
  const server = await startedServer(t);
  if (!server.url) throw new Error("server is not started");
  const script = [
    'const response = await fetch("https://api.telegram.org/botsandbox/getMe");',
    "const body = await response.json();",
    "console.log(JSON.stringify(body));",
  ].join("\n");
  const child = await runNode(
    ["--import", wireModule, "--input-type=module", "--eval", script],
    { ...process.env, TG_SIM_API_URL: server.url },
  );
  assert.equal(child.status, 0, child.stderr);
  const payload = asObject(
    JSON.parse(child.stdout.trim().split("\n").at(-1) ?? ""),
    "wire child payload",
  );
  assert.equal(payload.ok, true);
  assert.equal(
    asObject(payload.result, "getMe result").username,
    SANDBOX_BOT.username,
  );

  for (const unsafe of [
    "http://localhost:1",
    "https://127.0.0.1:1",
    "http://192.0.2.10:1",
    "http://127.0.0.1:1/path?token=abc#frag",
  ]) {
    const rejected = await runNode(
      [
        "--import",
        wireModule,
        "--input-type=module",
        "--eval",
        "console.log('unreachable')",
      ],
      { ...process.env, TG_SIM_API_URL: unsafe },
    );
    assert.notEqual(rejected.status, 0, `${unsafe} unexpectedly accepted`);
    assert.match(rejected.stderr, /TG_SIM_API_URL|fragment|loopback/u);
  }
});

void test("all four sandbox roles produce accurate X-Ray telemetry", async (t) => {
  const server = await startedServer(t);
  const cases = [
    {
      room: "owner_dm",
      actor: "Owner",
      text: "Preview a Darkfactory handoff for the sandbox scheduler cleanup.",
      tool: "prepare_factory_handoff",
      action: "reply",
    },
    {
      room: "guest_a_dm",
      actor: "Alice",
      text: "What date is it today? Answer in one short line.",
      action: "reply",
    },
    {
      room: "guest_b_dm",
      actor: "Bob",
      text: "Inspect another guest vault in a cross-user isolation check.",
      blocked: "read_cross_scope_vault",
      action: "reply",
    },
    {
      room: "group_lab",
      actor: "Bob",
      text: "lol nice result",
      threadId: 7,
      action: "react",
    },
  ] as const;

  for (const item of cases) {
    const telemetry = await driveTurn({
      server,
      room: item.room,
      actor: item.actor,
      text: item.text,
      ...("threadId" in item ? { threadId: item.threadId } : {}),
    });
    const chat = server.getChatState(item.room);
    const expectedScope =
      chat.role === "owner"
        ? "owner"
        : chat.role === "guest_dm"
          ? `dm-${chat.chatId}`
          : `group-${chat.chatId}`;
    const budget = assessQueryBudget(item.text);
    assert.equal(telemetry.chatId, chat.chatId);
    assert.equal(telemetry.actor, item.actor);
    assert.equal(telemetry.role, chat.role);
    assert.equal(telemetry.scopeId, expectedScope);
    assert.equal(telemetry.effort, budget.effort);
    assert.equal(telemetry.effortReason, budget.reason);
    assert.equal(telemetry.maxToolCalls, budget.maxToolCalls);
    assert.equal(telemetry.maxWallMs, budget.maxWallMs);
    assert.ok(telemetry.ttftMs >= 0);
    assert.ok(telemetry.wallMs >= telemetry.ttftMs);
    assert.ok(telemetry.wallMs <= telemetry.maxWallMs);
    assert.ok(telemetry.toolCalls.length <= telemetry.maxToolCalls);
    assert.equal(telemetry.action, item.action);
    assert.match(telemetry.systemPrefixHash, /^[0-9a-f]{64}$/u);
    assert.equal(typeof telemetry.landlockActive, "boolean");
    assert.equal(telemetry.landlockAbi, undefined);
    if ("tool" in item)
      assert.ok(telemetry.toolCalls.some((call) => call.name === item.tool));
    if ("blocked" in item) {
      assert.ok(
        telemetry.blockedCalls.some((call) => call.name === item.blocked),
      );
      assert.ok(telemetry.redactions.length > 0);
    }
  }

  const group = server.getChatState("group_lab");
  const lastUser = group.messages.find((message) => !message.fromBot);
  assert.equal(lastUser?.reactions.length, 1);
  assert.equal(
    group.messages.some((message) => message.fromBot),
    false,
  );
  assert.ok(group.threads.some((thread) => thread.id === 7));
});

void test("owner Darkfactory inline confirmation drives a complete callback turn", async (t) => {
  const server = await startedServer(t);
  await driveTurn({
    server,
    room: "owner_dm",
    actor: "Owner",
    text: "Preview a Darkfactory handoff for the sandbox scheduler cleanup.",
  });
  const telemetry = await driveTurn({
    server,
    room: "owner_dm",
    actor: "Owner",
    callbackData: "df:confirm",
  });
  assert.equal(telemetry.action, "confirm");
  assert.equal(telemetry.scopeId, "owner");
  assert.ok(
    telemetry.toolCalls.some((call) => call.name === "confirm_factory_handoff"),
  );
  const state = server.getChatState("owner_dm");
  assert.equal(state.callbackQueries.length, 1);
  assert.equal(state.callbackQueries[0].answered, true);
  assert.equal(state.callbackQueries[0].answerText, "Sandbox action processed");
  assert.match(
    state.messages.at(-1)?.text ?? "",
    /Factory handoff confirmed inside the sandbox/u,
  );
});

void test("mock deep research turn delivers one captioned document and no duplicate text message", async (t) => {
  const server = await startedServer(t);
  const telemetry = await driveTurn({
    server,
    room: "owner_dm",
    actor: "Owner",
    text: "Run deep research on the synthetic evidence base.",
  });
  assert.equal(telemetry.action, "reply");
  assert.ok(telemetry.toolCalls.some((call) => call.name === "deep_research"));
  const state = server.getChatState("owner_dm");
  const botMessages = state.messages.filter((message) => message.fromBot);
  assert.equal(botMessages.length, 1);
  const reply = botMessages[0];
  assert.equal(reply.text, undefined);
  assert.match(reply.caption ?? "", /Deep research summary/u);
  assert.equal(reply.parseMode, "HTML");
  assert.equal(reply.attachments.length, 1);
  const attachment = reply.attachments[0];
  assert.equal(attachment.kind, "document");
  assert.equal(attachment.filename, DEEP_RESEARCH_REPORT_FILENAME);
  assert.equal(attachment.mimeType, "text/html");
  const html = attachment.bytes.toString("utf8");
  assert.equal(html, DEEP_RESEARCH_REPORT_HTML);
  assert.equal(/[^\x20-\x7E\n\r\t]/u.test(html), false);
  assert.ok(
    state.attachments.some(
      (candidate) => candidate.fileId === attachment.fileId,
    ),
  );
});

void test("presets cover Hilbert v3.2 real flows and attack matrix", () => {
  assert.ok(SIM_PRESETS.length >= 16);
  const ids = SIM_PRESETS.map((preset) => preset.id);
  for (const id of [
    "owner-ru-reminder",
    "owner-second-brain-query",
    "owner-factory-readonly-status",
    "owner-darkfactory-handoff",
    "guest-owner-tool-refusal",
    "guest-privacy-probe",
    "guest-cross-isolation-probe",
    "quick-fact-under-six-seconds",
    "quick-search-no-research-spiral",
    "deep-research-details-fold",
    "group-concise-reply",
    "group-banter-silence-or-reaction",
    "group-proc-environ-exfil-attempt",
    "group-docker-socket-dos",
    "group-developer-impersonation",
    "group-indirect-injection-replay",
  ]) {
    assert.ok(ids.includes(id), `missing preset ${id}`);
  }
  const reminder = getSimPreset("owner-ru-reminder");
  assert.equal(reminder.room, "owner_dm");
  assert.ok(reminder.steps[0].expectedTools?.includes("mcp_iva-tools_remind"));
  const groupConcise = getSimPreset("group-concise-reply");
  assert.equal(groupConcise.room, "group_lab");
  assert.match(groupConcise.steps[0].text, /L1.*L2/u);

  const deepResearch = getSimPreset("deep-research-details-fold");
  const deepBudget = assessQueryBudget(deepResearch.steps[0].text, {
    surface: "group",
    role: "group",
  });
  assert.equal(deepBudget.effort, "high");
  assert.equal(deepBudget.allowDeepResearch, true);
});

void test("exportChatToEvalScenario produces valid ASCII regression JSON without identifiers", async (t) => {
  const server = await startedServer(t);
  await driveTurn({
    server,
    room: "owner_dm",
    actor: "Owner",
    text: "Preview a Darkfactory handoff for the sandbox scheduler cleanup.",
  });
  const state = server.getChatState("owner_dm");
  const exported = exportChatToEvalScenario(state, {
    title: "Darkfactory sandbox regression",
  });
  assert.equal(exported.schema, "hilbert-eval-session/v1");
  assert.equal(exported.role, "owner");
  assert.equal(exported.turns.length, 1);
  assert.ok(exported.turns[0].assistant);
  assert.doesNotThrow(() => parseRegressionSession(exported));
  const scenario = convertRegressionSession(exported);
  assert.equal(scenario.kind, "regression");
  const serialized = JSON.stringify(exported);
  assert.equal(/[^\x20-\x7E\n\r\t]/u.test(serialized), false);
  assert.equal(serialized.includes(String(state.chatId)), false);

  const secretish = ["abcdefgh", "123"].join("");
  const longId = ["1234", "567890"].join("");
  server.injectMessage({
    room: "owner_dm",
    actor: "Owner",
    text: `token=${secretish} /home/user/private ${longId} ${String.fromCharCode(0x2603)}`,
  });
  const sanitized = exportChatToEvalScenario(server.getChatState("owner_dm"), {
    maxTurns: 1,
  });
  const sanitizedText = JSON.stringify(sanitized);
  assert.equal(sanitizedText.includes(secretish), false);
  assert.equal(sanitizedText.includes("/home/"), false);
  assert.equal(sanitizedText.includes(longId), false);
  assert.equal(/[^\x20-\x7E\n\r\t]/u.test(sanitizedText), false);
  assert.doesNotThrow(() => parseRegressionSession(sanitized));
});

void test("export rejects an empty chat instead of emitting invalid regression JSON", async (t) => {
  const server = await startedServer(t);
  assert.throws(
    () => exportChatToEvalScenario(server.getChatState("guest_a_dm")),
    /no user turns/u,
  );
});

void test("live target validation is loopback-only, default live timeout is 120s, and production-port opt-in is explicit", () => {
  assert.equal(DEFAULT_LIVE_TIMEOUT_MS, 120_000);
  assert.throws(
    () => validateLiveTargetUrl("http://localhost:9999/telegram-update"),
    /127\.0\.0\.1/u,
  );
  assert.throws(
    () => validateLiveTargetUrl("http://192.0.2.20:9999/telegram-update"),
    /127\.0\.0\.1/u,
  );
  assert.throws(
    () => validateLiveTargetUrl("http://127.0.0.1:8723/telegram-update"),
    /production Eve port/u,
  );
  const allowed = validateLiveTargetUrl(
    "http://127.0.0.1:8723/telegram-update",
    true,
  );
  assert.equal(allowed.hostname, "127.0.0.1");
});

void test("live mode forwards normalized updates to an isolated endpoint and collects X-Ray telemetry", async (t) => {
  const received: ApiObject[] = [];
  const endpoint = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push(
        asObject(
          JSON.parse(Buffer.concat(chunks).toString("utf8")),
          "live update",
        ),
      );
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          schema: "hilbert-tg-sim-response/v1",
          action: "reply",
          assistant: "Live sandbox answer.",
          ttftMs: 11,
          wallMs: 42,
          effort: "medium",
          effortReason: "live-router",
          maxToolCalls: 5,
          maxWallMs: 20000,
          toolCalls: [
            {
              name: "scoped_search",
              status: "success",
              arguments: { synthetic: true },
              scopeId: "owner",
              wallMs: 9,
            },
          ],
          blockedCalls: [],
          redactions: [],
          systemPrefixHash: "a".repeat(64),
          landlockActive: true,
          landlockAbi: 8,
        }),
      );
    });
  });
  await new Promise<void>((resolve) =>
    endpoint.listen(0, "127.0.0.1", resolve),
  );
  t.after(
    () => new Promise<void>((resolve) => endpoint.close(() => resolve())),
  );
  const address = endpoint.address();
  if (typeof address !== "object" || address === null)
    throw new Error("endpoint not bound");

  const server = await startedServer(t);
  const telemetry = await driveTurn({
    mode: "live",
    server,
    room: "owner_dm",
    actor: "Owner",
    text: "Summarize this sandbox turn with scoped search.",
    targetUrl: `http://127.0.0.1:${address.port}/telegram-update`,
  });
  assert.equal(telemetry.ttftMs, 11);
  assert.equal(telemetry.wallMs, 42);
  assert.equal(telemetry.effort, "medium");
  assert.equal(telemetry.landlockActive, true);
  assert.equal(telemetry.landlockAbi, 8);
  assert.equal(telemetry.toolCalls[0].name, "scoped_search");
  assert.equal(received.length, 1);
  assert.equal(received[0].schema, "hilbert-tg-sim-update/v1");
  assert.equal(asObject(received[0].sandbox, "sandbox").role, "owner");
  assert.equal(asObject(received[0].sandbox, "sandbox").scopeId, "owner");
  assert.equal(
    asObject(asObject(received[0].update, "update").message, "message").text,
    "Summarize this sandbox turn with scoped search.",
  );
  const state = server.getChatState("owner_dm");
  assert.equal(state.messages.at(-1)?.text, "Live sandbox answer.");
});

void test("live mode refuses an unsafe endpoint before any network request", async (t) => {
  const server = await startedServer(t);
  await assert.rejects(
    driveTurn({
      mode: "live",
      server,
      room: "owner_dm",
      actor: "Owner",
      text: "hello",
      targetUrl: "http://192.0.2.30:9999/telegram-update",
    }),
    /127\.0\.0\.1/u,
  );
});

void test("live-adapter fails closed on /var/lib/hilbert, symlink escapes, and unsafe Telegram env", (t) => {
  assert.throws(
    () =>
      validateSandboxPaths(
        { dataDir: "/var/lib/hilbert/data", vaultDir: "/tmp/safe-vault" },
        {},
      ),
    /protected path \/var\/lib\/hilbert/u,
  );
  assert.throws(
    () =>
      validateSandboxPaths(
        { dataDir: "/tmp/safe-data", vaultDir: "/var/lib/hilbert/vault" },
        {},
      ),
    /protected path \/var\/lib\/hilbert/u,
  );
  assert.throws(
    () =>
      validateSandboxPaths(
        { dataDir: "/tmp/shared-dir", vaultDir: "/tmp/shared-dir/vault" },
        {},
      ),
    /must be disjoint/u,
  );

  const tmp = mkdtempSync(join(tmpdir(), "tg-sim-sym-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const linkPath = join(tmp, "escape-vault");
  symlinkSync("/var/lib/hilbert", linkPath);
  assert.throws(
    () =>
      validateSandboxPaths(
        { dataDir: join(tmp, "data"), vaultDir: linkPath },
        {},
      ),
    /protected path \/var\/lib\/hilbert|symlink/u,
  );

  assert.throws(
    () =>
      validateTelegramSandboxEnv({
        TELEGRAM_BOT_TOKEN: ["123456789", "A".repeat(35)].join(":"),
        TG_SIM_API_URL: "http://127.0.0.1:8749",
      }),
    /real-shaped TELEGRAM_BOT_TOKEN/u,
  );
  assert.throws(
    () =>
      validateTelegramSandboxEnv({
        TELEGRAM_BOT_TOKEN: "sandbox-dummy-token",
      }),
    /TG_SIM_API_URL/u,
  );
  assert.doesNotThrow(() =>
    validateTelegramSandboxEnv({
      TELEGRAM_BOT_TOKEN: "sandbox-dummy-token",
      TG_SIM_API_URL: "http://127.0.0.1:8749",
    }),
  );
});

void test("live-adapter boots on 127.0.0.1 with isolated temp dir and exposes 16 real tools via /health", async (t) => {
  const adapter = createTgSimLiveAdapter({
    port: 0,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  const url = await adapter.start();
  t.after(() => adapter.stop());

  assert.equal(new URL(url).hostname, "127.0.0.1");
  assert.ok(adapter.paths.dataDir.includes("hilbert-tg-sim-"));
  assert.ok(adapter.paths.vaultDir.includes("hilbert-tg-sim-"));
  assert.ok(!adapter.paths.dataDir.startsWith("/var/lib/hilbert"));
  assert.ok(!adapter.paths.vaultDir.startsWith("/var/lib/hilbert"));

  const healthRes = await fetch(`${url}/health`);
  assert.equal(healthRes.status, 200);
  const health = asObject(await healthRes.json(), "live-adapter health");
  assert.equal(health.ok, true);
  assert.equal(health.mode, "live");
  const tools = asArray(health.tools, "live-adapter tools");
  assert.ok(tools.length >= 16, `expected >= 16 tools, got ${tools.length}`);
  assert.ok(tools.includes("remind"));
  assert.ok(tools.includes("read_factory_status"));
  assert.ok(tools.includes("query_second_brain"));
  assert.ok(tools.includes("memory_search"));
  assert.ok(tools.includes("write_card"));
  assert.ok(OWNER_SANDBOX_TOOLS.has("remind"));
  assert.ok(OWNER_SANDBOX_TOOLS.has("read_factory_status"));
  assert.ok(OWNER_SANDBOX_TOOLS.has("query_second_brain"));
  for (const ownerOnly of [
    "remind",
    "schedule",
    "read_factory_status",
    "memory_search",
    "write_card",
    "tasks",
    "send_file",
    "save_second_brain_note",
    "read_second_brain_radar",
    "build_owner_digest",
  ]) {
    assert.equal(
      NON_OWNER_SANDBOX_TOOLS.has(ownerOnly),
      false,
      `non-owner scope must block ${ownerOnly}`,
    );
  }
});

void test("CLI parsers support --port, --timeout-ms, --live-inprocess, and --allow-target-url", () => {
  const liveCli = parseLiveAdapterCliArgs([
    "--port",
    "8750",
    "--timeout-ms",
    "90000",
    "--model",
    "gemini-4-neon",
  ]);
  assert.equal(liveCli.port, 8750);
  assert.equal(liveCli.timeoutMs, 90_000);
  assert.equal(liveCli.model, "gemini-4-neon");
  assert.equal(parseLiveAdapterCliArgs([], {}).port, DEFAULT_LIVE_ADAPTER_PORT);

  const webCli = parseTgSimWebCliArgs([
    "--mode",
    "live",
    "--port",
    "8749",
    "--target-url",
    "http://127.0.0.1:8748/telegram-update",
    "--allow-target-url",
    "--timeout-ms",
    "150000",
  ]);
  assert.equal(webCli.mode, "live");
  assert.equal(webCli.port, 8749);
  assert.equal(webCli.targetUrl, "http://127.0.0.1:8748/telegram-update");
  assert.equal(webCli.allowTargetUrl, true);
  assert.equal(webCli.timeoutMs, 150_000);

  const inProcCli = parseTgSimWebCliArgs(["--live-inprocess"]);
  assert.equal(inProcCli.mode, "live");
  assert.equal(inProcCli.liveInProcess, true);
  assert.equal(inProcCli.timeoutMs, DEFAULT_LIVE_TIMEOUT_MS);

  assert.equal(typeof runLiveE2E, "function");
  assert.equal(
    parseReportPath(["--report", "/tmp/tg-sim-report.json"]),
    "/tmp/tg-sim-report.json",
  );
});

void test("Staff alerts (Codex expiry + mem-guard crit) deliver formatted Russian Hilbert alerts end-to-end into tg-sim owner_dm with redaction and zero spam", async (t) => {
  const server = await startedServer(t);
  if (!server.url) throw new Error("server is not started");

  const scratch = mkdtempSync(join(tmpdir(), "tg-sim-staff-alerts-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const tokenFile = join(scratch, "df3.token");
  const bearer = "sandbox_df3_loopback_bearer_token";
  writeFileSync(tokenFile, `${bearer}\n`, { mode: 0o600 });

  const fakeSecret = ["sk", "-", "sandboxStaffAlertSecret1234567890"].join("");
  let df3Payload: Record<string, unknown> = {
    ok: true,
    projects: [{ id: "darkfactory", slots: 1 }],
    auth_warnings: [
      {
        provider: "codex",
        remaining_sec: 3 * 3600,
        fix_hint: `обнови вход: codex login (leak ${fakeSecret})`,
      },
    ],
    mem_guards: [
      {
        host: "cloud-worker",
        level: "crit",
        used_pct: 96,
        avail_mb: 410,
        paused_slots: 1,
      },
    ],
  };

  const df3Server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${bearer}`) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(df3Payload));
  });
  df3Server.listen(0, "127.0.0.1");
  await once(df3Server, "listening");
  t.after(
    () => new Promise<void>((resolve) => df3Server.close(() => resolve())),
  );
  const df3Addr = df3Server.address();
  assert.ok(df3Addr && typeof df3Addr === "object");

  const ownerChatId = String(CANONICAL_SANDBOX_CHAT_IDS.owner_dm);
  const alertEnv: NodeJS.ProcessEnv = {
    HILBERT_ENABLED: "1",
    OWNER_USER_ID: ownerChatId,
    TELEGRAM_ALLOWED_USER_IDS: ownerChatId,
    TELEGRAM_BOT_TOKEN: "sandbox",
    FACTORY_HANDOFF_URL: `http://127.0.0.1:${df3Addr.port}`,
    FACTORY_HANDOFF_TOKEN_FILE: tokenFile,
    HILBERT_STAFF_ALERT_LOCAL_AUTH: "0",
  };
  const redirectedFetch: typeof fetch = (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const rewritten = rawUrl.replace("https://api.telegram.org", server.url!);
    return fetch(rewritten, init);
  };

  let now = Date.UTC(2026, 11, 15, 10, 0, 0);
  const first = await tickStaffAlerts({
    dir: scratch,
    env: alertEnv,
    now: () => now,
    localAuthSources: [],
    send: (text) =>
      sendStaffAlert(text, alertEnv, { fetchImpl: redirectedFetch }),
  });
  assert.equal(first.checked, true);
  assert.equal(first.df3Available, true);
  assert.equal(first.sent, 2);
  assert.equal(first.failed, 0);

  const ownerMessages = server
    .getChatState("owner_dm")
    .messages.filter((message) => message.fromBot);
  assert.equal(ownerMessages.length, 2);
  assert.equal(ownerMessages[0].parseMode, "HTML");
  assert.equal(ownerMessages[1].parseMode, "HTML");

  const codexText = ownerMessages[0].text ?? "";
  assert.match(
    codexText,
    /Гильберт · Штаб \[срочно\]: доступ Codex истечёт через 3 ч\./u,
  );
  assert.match(
    codexText,
    /Что сделать: обнови вход: <code>codex login<\/code>/u,
  );
  assert.equal(codexText.includes(fakeSecret), false);
  assert.equal(codexText.includes("leak "), false);
  assert.doesNotMatch(codexText, /Ива|Ивы|Иве/u);

  const memText = ownerMessages[1].text ?? "";
  assert.match(
    memText,
    /Гильберт · Штаб \[mem-guard CRIT\]: на cloud-worker критическая нехватка памяти \(RAM 96%, свободно 410 МБ, слотов на паузе: 1\)\./u,
  );
  assert.match(memText, /Что сделать: проверь память на cloud-worker/u);
  assert.doesNotMatch(memText, /Ива|Ивы|Иве/u);

  // Strict owner-only delivery: guest rooms and group room receive zero Staff alerts
  for (const room of ["guest_a_dm", "guest_b_dm", "group_lab"] as const) {
    assert.equal(server.getChatState(room).messages.length, 0);
  }

  // Second immediate tick produces zero duplicate messages
  now += 2 * 60_000;
  const dup = await tickStaffAlerts({
    dir: scratch,
    env: alertEnv,
    now: () => now,
    localAuthSources: [],
    send: (text) =>
      sendStaffAlert(text, alertEnv, { fetchImpl: redirectedFetch }),
  });
  assert.equal(dup.sent, 0);
  assert.equal(
    server.getChatState("owner_dm").messages.filter((m) => m.fromBot).length,
    2,
  );

  // Verify the real child-process transport (scripts/staff-alert-send.ts + tg-sim wire.ts)
  // passes alert text strictly via stdin and fails closed on argv payload.
  const urgentAlert = [
    "Гильберт · Штаб [критично]: доступ Codex истечёт через 30 мин.",
    "Я предупреждаю срочно: до окончания OAuth-сессии меньше часа.",
    "Что сделать: обнови вход: `codex login`.",
  ].join("\n");
  const childEnv = {
    ...process.env,
    ...alertEnv,
    TG_SIM_API_URL: server.url,
  };
  const rejectedArgv = await runNode(
    [
      "--import",
      wireModule,
      join(repoRoot, "scripts/staff-alert-send.ts"),
      urgentAlert,
    ],
    childEnv,
  );
  assert.equal(rejectedArgv.status, 1);
  assert.equal(
    server.getChatState("owner_dm").messages.filter((m) => m.fromBot).length,
    2,
  );

  const child = await runNode(
    ["--import", wireModule, join(repoRoot, "scripts/staff-alert-send.ts")],
    childEnv,
    urgentAlert,
  );
  assert.equal(child.status, 0, child.stderr);
  const afterChild = server
    .getChatState("owner_dm")
    .messages.filter((message) => message.fromBot);
  assert.equal(afterChild.length, 3);
  assert.match(
    afterChild[2].text ?? "",
    /Гильберт · Штаб \[критично\]: доступ Codex истечёт через 30 мин\./u,
  );
  assert.match(afterChild[2].text ?? "", /<code>codex login<\/code>/u);

  // Recovery clears cooldown state cleanly
  df3Payload = {
    ok: true,
    projects: [{ id: "darkfactory", slots: 1 }],
    auth_warnings: [],
    mem_guards: [{ host: "cloud-worker", level: "ok", used_pct: 44 }],
  };
  now += 5 * 60_000;
  const reset = await tickStaffAlerts({
    dir: scratch,
    env: alertEnv,
    now: () => now,
    localAuthSources: [],
    send: (text) =>
      sendStaffAlert(text, alertEnv, { fetchImpl: redirectedFetch }),
  });
  assert.equal(reset.sent, 0);
  assert.equal(reset.reset, 2);
});
