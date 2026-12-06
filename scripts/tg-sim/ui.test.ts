import assert from "node:assert/strict";
import test from "node:test";
import { parseRegressionSession } from "../evals/scenarios/regressions.ts";
import { createTgSimWebServer, type TgSimWebServer } from "./server.ts";
import { escapeHtml, sanitizeTelegramHtml } from "./ui/app.js";

type JsonObject = Record<string, unknown>;

function asObject(value: unknown, label = "value"): JsonObject {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value),
    `${label} must be an object`,
  );
  return value as JsonObject;
}

function asArray(value: unknown, label = "value"): unknown[] {
  assert.ok(Array.isArray(value), `${label} must be an array`);
  return value;
}

async function startedWebServer(
  t: import("node:test").TestContext,
): Promise<TgSimWebServer> {
  const server = createTgSimWebServer({ port: 0 });
  await server.start();
  t.after(() => server.stop());
  return server;
}

function serverUrl(server: TgSimWebServer): string {
  if (!server.url) throw new Error("web server is not started");
  return server.url;
}

async function postJson(
  server: TgSimWebServer,
  path: string,
  payload: Record<string, unknown>,
): Promise<JsonObject> {
  const response = await fetch(`${serverUrl(server)}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = asObject(await response.json(), "POST response");
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  return body;
}

function messagesOf(body: JsonObject): unknown[] {
  return asArray(asObject(body.chat, "chat").messages, "chat messages");
}

void test("web server binds loopback and serves the UI with strict security headers", async (t) => {
  const server = await startedWebServer(t);
  const url = new URL(serverUrl(server));
  assert.equal(url.hostname, "127.0.0.1");
  assert.notEqual(url.port, "0");
  assert.equal(new URL(server.mockApiUrl ?? "").hostname, "127.0.0.1");

  const response = await fetch(serverUrl(server));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/html/u);
  assert.match(
    response.headers.get("cache-control") ?? "",
    /no-cache|no-store/u,
  );
  const csp = response.headers.get("content-security-policy") ?? "";
  assert.match(csp, /default-src 'none'/u);
  assert.match(csp, /script-src 'self'/u);
  assert.match(csp, /connect-src 'self'/u);
  assert.match(csp, /object-src 'none'/u);
  assert.match(csp, /frame-ancestors 'none'/u);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  const html = await response.text();
  assert.match(html, /<!doctype html>/iu);
  assert.match(html, /Hilbert tg-sim/u);
  assert.match(html, /app\.js/u);

  for (const asset of ["/app.js", "/styles.css"]) {
    const assetResponse = await fetch(`${serverUrl(server)}${asset}`);
    assert.equal(assetResponse.status, 200);
    assert.equal(
      assetResponse.headers.get("x-content-type-options"),
      "nosniff",
    );
    assert.match(
      assetResponse.headers.get("content-security-policy") ?? "",
      /default-src 'none'/u,
    );
  }

  const missing = await fetch(`${serverUrl(server)}/not-a-route`);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("x-content-type-options"), "nosniff");
  assert.match(
    missing.headers.get("content-security-policy") ?? "",
    /default-src 'none'/u,
  );
});

void test("posting a room message returns updated chat state and X-Ray telemetry", async (t) => {
  const server = await startedWebServer(t);
  const body = await postJson(server, "/api/chats/owner_dm/messages", {
    actor: "Owner",
    text: "What date is it today? Answer in one short line.",
  });
  const telemetry = asObject(body.telemetry, "telemetry");
  assert.equal(telemetry.action, "reply");
  assert.equal(telemetry.role, "owner");
  assert.equal(telemetry.scopeId, "owner");
  assert.match(String(telemetry.turnId), /^turn-owner_dm-/u);
  assert.equal(typeof telemetry.ttftMs, "number");
  assert.equal(typeof telemetry.wallMs, "number");
  assert.equal(typeof telemetry.maxWallMs, "number");
  assert.equal(typeof telemetry.systemPrefixHash, "string");
  assert.equal(typeof telemetry.landlockActive, "boolean");

  const messages = messagesOf(body);
  assert.ok(messages.length >= 2);
  const last = asObject(messages.at(-1), "last message");
  assert.equal(last.fromBot, true);
  assert.match(String(last.text), /Quick answer|Sandbox response/u);
});

void test("callback endpoint handles a Darkfactory inline click after a preview", async (t) => {
  const server = await startedWebServer(t);
  const preview = await postJson(server, "/api/chats/owner_dm/messages", {
    actor: "Owner",
    text: "Preview a Darkfactory handoff for the sandbox scheduler cleanup.",
  });
  const previewMessages = messagesOf(preview);
  const botMessage = asObject(previewMessages.at(-1), "preview bot message");
  const messageId = botMessage.messageId;
  assert.equal(typeof messageId, "number");

  const clicked = await postJson(server, "/api/chats/owner_dm/callback", {
    actor: "Owner",
    data: "df:confirm",
    messageId,
  });
  const telemetry = asObject(clicked.telemetry, "callback telemetry");
  assert.equal(telemetry.action, "confirm");
  assert.ok(
    asArray(telemetry.toolCalls, "tool calls").some(
      (call) => asObject(call, "tool call").name === "confirm_factory_handoff",
    ),
  );
  const messages = messagesOf(clicked);
  const last = asObject(messages.at(-1), "callback result message");
  assert.match(String(last.text), /Factory handoff confirmed/u);
});

void test("deep research turn returns a captioned HTML document attachment served with strict sandbox headers", async (t) => {
  const server = await startedWebServer(t);
  const body = await postJson(server, "/api/chats/owner_dm/messages", {
    actor: "Owner",
    text: "Run deep research on the synthetic evidence base.",
  });
  const telemetry = asObject(body.telemetry, "telemetry");
  assert.equal(telemetry.action, "reply");
  assert.ok(
    asArray(telemetry.toolCalls, "tool calls").some(
      (call) => asObject(call, "tool call").name === "deep_research",
    ),
  );

  const messages = messagesOf(body);
  assert.equal(messages.length, 2);
  const last = asObject(messages.at(-1), "bot document message");
  assert.equal(last.fromBot, true);
  assert.equal(last.text, undefined);
  assert.match(String(last.caption), /Deep research summary/u);
  const attachments = asArray(last.attachments, "bot message attachments");
  assert.equal(attachments.length, 1);
  const attachment = asObject(attachments[0], "document attachment");
  assert.equal(attachment.kind, "document");
  assert.equal(attachment.filename, "deep-research-report.html");
  assert.equal(attachment.mimeType, "text/html");
  const attachmentUrl = String(attachment.url);
  assert.match(attachmentUrl, /^\/api\/attachments\//u);

  const bytesResponse = await fetch(`${serverUrl(server)}${attachmentUrl}`);
  assert.equal(bytesResponse.status, 200);
  assert.equal(bytesResponse.headers.get("content-type"), "text/html");
  assert.equal(bytesResponse.headers.get("x-content-type-options"), "nosniff");
  const csp = bytesResponse.headers.get("content-security-policy") ?? "";
  assert.match(csp, /sandbox/u);
  assert.match(csp, /default-src 'none'/u);
  assert.match(csp, /script-src 'none'/u);
  assert.match(csp, /object-src 'none'/u);
  assert.match(csp, /form-action 'none'/u);
  assert.match(csp, /frame-ancestors 'none'/u);
  const html = await bytesResponse.text();
  assert.equal(/[^\x20-\x7E\n\r\t]/u.test(html), false);
  assert.match(html, /Synthetic sandbox evidence report/u);
  assert.match(html, /Synthetic source alpha supports the narrow claim/u);
  assert.match(
    html,
    /Synthetic source beta leaves the boundary condition unresolved/u,
  );
  assert.match(html, /No production network or private scope was used/u);
  assert.equal(html.includes("<script"), false);
  assert.equal(html.includes("Run deep research on the synthetic"), false);
});

void test("export-eval returns parseable regression JSON as an attachment", async (t) => {
  const server = await startedWebServer(t);
  await postJson(server, "/api/chats/owner_dm/messages", {
    actor: "Owner",
    text: "Summarize this sandbox turn in one short line.",
  });
  const response = await fetch(
    `${serverUrl(server)}/api/chats/owner_dm/export-eval`,
  );
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-disposition") ?? "",
    /^attachment; filename="tg-sim-owner-dm\.json"$/u,
  );
  const body = asObject(await response.json(), "export body");
  const parsed = parseRegressionSession(body);
  assert.equal(parsed.schema, "hilbert-eval-session/v1");
  assert.equal(parsed.role, "owner");
  assert.ok(parsed.turns.length > 0);
  assert.ok(parsed.turns[0].assistant);
});

void test("sanitizer removes active content while preserving safe Telegram HTML and https links", () => {
  assert.equal(escapeHtml(`<b>&"`), "&lt;b&gt;&amp;&quot;");
  const rendered = sanitizeTelegramHtml(
    [
      "<script>alert(1)</script>",
      '<img src=x onerror="alert(1)">',
      "<details><summary>Evidence</summary><code>safe()</code></details>",
      '<a href="https://example.com/spec">safe link</a>',
      '<a href="javascript:alert(1)">bad link</a>',
      '<a href="http://example.com/insecure">insecure link</a>',
      "bare https://example.org/reference, and http://example.net stays text",
    ].join("\n"),
  );
  assert.match(rendered, /<details><summary>Evidence<\/summary>/u);
  assert.match(rendered, /<code>safe\(\)<\/code>/u);
  assert.match(rendered, /href="https:\/\/example\.com\/spec"/u);
  assert.match(rendered, /href="https:\/\/example\.org\/reference"/u);
  assert.equal(rendered.includes("<script"), false);
  assert.equal(rendered.includes("onerror"), false);
  assert.equal(rendered.includes("<img"), false);
  assert.equal(rendered.includes("javascript:"), false);
  assert.equal(rendered.includes('href="http:'), false);
  assert.match(rendered, /http:\/\/example\.net stays text/u);

  const malformed = sanitizeTelegramHtml(
    '<b><i>nested</b><script>alert("unclosed")',
  );
  assert.equal(malformed.includes("script"), false);
  assert.equal(malformed.includes("alert"), false);
  assert.match(malformed, /<b><i>nested<\/i><\/b>/u);

  const quote = sanitizeTelegramHtml(
    "<blockquote expandable>folded quote</blockquote>",
  );
  assert.match(quote, /<details class="quote-expand">/u);
  assert.match(quote, /<summary>Expandable quote<\/summary>/u);
  assert.match(quote, /<blockquote expandable>folded quote<\/blockquote>/u);
});

void test("reset, malformed JSON, and attachment handling fail safely", async (t) => {
  const server = await startedWebServer(t);
  await postJson(server, "/api/chats/owner_dm/messages", {
    actor: "Owner",
    text: "hello sandbox",
  });

  const textPlainReset = await fetch(
    `${serverUrl(server)}/api/chats/owner_dm/reset`,
    {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "",
    },
  );
  assert.equal(textPlainReset.status, 415);
  const textPlainBody = asObject(
    await textPlainReset.json(),
    "text/plain reset response",
  );
  assert.equal(
    asObject(textPlainBody.error, "text/plain reset error").code,
    "E_TG_SIM_CONTENT_TYPE",
  );
  assert.ok(
    server.mock.getChatState("owner_dm").messages.length > 0,
    "text/plain reset must not clear existing messages",
  );

  const reset = await postJson(server, "/api/chats/owner_dm/reset", {});
  const resetChat = asObject(reset.chat, "reset chat");
  assert.deepEqual(asArray(resetChat.messages, "reset messages"), []);

  const emptyExport = await fetch(
    `${serverUrl(server)}/api/chats/owner_dm/export-eval`,
  );
  assert.equal(emptyExport.status, 409);
  const emptyExportBody = asObject(await emptyExport.json(), "empty export");
  assert.equal(
    asObject(emptyExportBody.error, "export error").code,
    "E_TG_SIM_EXPORT_EMPTY",
  );

  const malformed = await fetch(
    `${serverUrl(server)}/api/chats/owner_dm/messages`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    },
  );
  assert.equal(malformed.status, 400);
  const malformedBody = asObject(await malformed.json(), "malformed response");
  assert.equal(
    asObject(malformedBody.error, "malformed error").code,
    "E_TG_SIM_BAD_JSON",
  );

  const traversal = await fetch(
    `${serverUrl(server)}/api/attachments/..%2Fsecret`,
  );
  assert.equal(traversal.status, 400);

  const ownerChatId = server.mock.getChatState("owner_dm").chatId;
  const attachmentResponse = await fetch(
    `${server.mockApiUrl}/botsandbox/sendDocument`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: ownerChatId,
        caption: "virtual note",
        document: {
          filename: "note.txt",
          mime_type: "text/plain",
          data: "alpha sandbox bytes",
        },
      }),
    },
  );
  assert.equal(attachmentResponse.status, 200);
  const state = server.mock.getChatState("owner_dm");
  const attachment = state.attachments.find(
    (candidate) => candidate.filename === "note.txt",
  );
  assert.ok(attachment);
  const bytesResponse = await fetch(
    `${serverUrl(server)}/api/attachments/${encodeURIComponent(attachment.fileId)}`,
  );
  assert.equal(bytesResponse.status, 200);
  assert.equal(bytesResponse.headers.get("content-type"), "text/plain");
  assert.equal(bytesResponse.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await bytesResponse.text(), "alpha sandbox bytes");

  const htmlAttachmentResponse = await fetch(
    `${server.mockApiUrl}/botsandbox/sendDocument`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: ownerChatId,
        document: {
          filename: "page.html",
          mime_type: "text/html",
          data: "<html><body>sandbox</body></html>",
        },
      }),
    },
  );
  assert.equal(htmlAttachmentResponse.status, 200);
  const htmlAttachment = server.mock
    .getChatState("owner_dm")
    .attachments.find((candidate) => candidate.filename === "page.html");
  assert.ok(htmlAttachment);
  const htmlBytes = await fetch(
    `${serverUrl(server)}/api/attachments/${encodeURIComponent(htmlAttachment.fileUniqueId)}`,
  );
  assert.equal(htmlBytes.status, 200);
  assert.equal(htmlBytes.headers.get("content-type"), "text/html");
  const attachmentCsp = htmlBytes.headers.get("content-security-policy") ?? "";
  assert.match(attachmentCsp, /sandbox/u);
  assert.match(attachmentCsp, /script-src 'none'/u);
  assert.match(attachmentCsp, /form-action 'none'/u);
});

void test("SSE stream emits ready, simulated, and xray events without duplication requirements", async (t) => {
  const server = await startedWebServer(t);
  const controller = new AbortController();
  const response = await fetch(`${serverUrl(server)}/api/events`, {
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") ?? "",
    /text\/event-stream/u,
  );
  assert.match(
    response.headers.get("content-security-policy") ?? "",
    /default-src 'none'/u,
  );
  assert.ok(response.body);
  const reader = response.body.getReader();
  const readEvents = (async () => {
    let text = "";
    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline &&
      !(text.includes("event: ready") && text.includes("event: xray"))
    ) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += Buffer.from(chunk.value).toString("utf8");
    }
    return text;
  })();
  await postJson(server, "/api/chats/owner_dm/messages", {
    actor: "Owner",
    text: "stream this turn",
  });
  const events = await readEvents;
  assert.match(events, /event: ready/u);
  assert.match(events, /event: message/u);
  assert.match(events, /event: chat_action/u);
  assert.match(events, /event: xray/u);
  controller.abort();
  void reader.cancel().catch(() => undefined);
});

void test("preset endpoint runs a quick-fact preset and rejects wrong-room mismatches", async (t) => {
  const server = await startedWebServer(t);
  const before = server.mock.getChatState("guest_b_dm").messages.length;

  const mismatch = await fetch(
    `${serverUrl(server)}/api/chats/guest_b_dm/preset`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "quick-fact-under-six-seconds" }),
    },
  );
  assert.equal(mismatch.status, 409);
  const mismatchBody = asObject(await mismatch.json(), "mismatch response");
  assert.equal(
    asObject(mismatchBody.error, "mismatch error").code,
    "E_TG_SIM_PRESET_ROOM_MISMATCH",
  );
  assert.equal(
    server.mock.getChatState("guest_b_dm").messages.length,
    before,
    "wrong-room preset must not execute any steps",
  );

  const body = await postJson(server, "/api/chats/guest_a_dm/preset", {
    id: "quick-fact-under-six-seconds",
  });
  const telemetry = asArray(body.telemetry, "preset telemetry");
  assert.equal(telemetry.length, 1);
  assert.equal(asObject(telemetry[0], "telemetry item").action, "reply");
  const messages = messagesOf(body);
  const last = asObject(messages.at(-1), "preset bot reply");
  assert.equal(last.fromBot, true);
  assert.match(String(last.text), /Quick answer|Sandbox response/u);
});

void test("web server start and stop are idempotent and a restart rebinds loopback", async () => {
  const server = createTgSimWebServer({ port: 0 });
  try {
    const firstUrl = await server.start();
    assert.equal(await server.start(), firstUrl);
    assert.equal(new URL(firstUrl).hostname, "127.0.0.1");
    await server.stop();
    await server.stop();
    assert.equal(server.url, undefined);

    const restartedUrl = await server.start();
    assert.equal(new URL(restartedUrl).hostname, "127.0.0.1");
    const response = await fetch(`${restartedUrl}/api/state`);
    assert.equal(response.status, 200);
    const state = asObject(await response.json(), "restarted state");
    assert.equal(state.ok, true);
  } finally {
    await server.stop();
    await server.stop();
  }
});
