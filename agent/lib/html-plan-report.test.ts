import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  deliverHtmlPlanReport,
  escapeHtml,
  HTML_PLAN_CSP,
  renderHtmlPlanReport,
  writeHtmlPlanReport,
  type HtmlPlanReportInput,
} from "./html-plan-report.ts";
import { scopeEpoch, telegramScope } from "./telegram-scope.ts";

function setupEnv(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "hilbert-html-plan-"));
  const before = process.env;
  process.env = {
    ...before,
    ASSISTANT_DATA_DIR: join(root, "data"),
    ASSISTANT_VAULT_DIR: join(root, "vault"),
    IVA_LANDLOCK_SANDBOX: "1",
    OWNER_USER_ID: "42",
    TELEGRAM_ALLOWED_USER_IDS: "42",
    OWNER_FACTORY_GROUP_ID: "-100900",
    HILBERT_PROJECT_TOPICS: '{"101":"autoresearcher","202":"darkfactory"}',
    TELEGRAM_BOT_TOKEN: "990:fixture",
  };
  t.after(() => {
    process.env = before;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, vault: join(root, "vault") };
}

const samplePlan: HtmlPlanReportInput = {
  project: "autoresearcher",
  title: "Q4 Eval Harness & Bridge Roadmap",
  summary:
    "Structured comparison of benchmark gaps and proposed execution DAG.",
  status: "approval_required",
  generatedAt: "2026-12-13T19:00:00Z",
  sections: [
    {
      heading: "Architecture Constraints",
      body: "Keep deterministic checks offline.\n\nNo paid APIs in automated test loops.",
      bullets: ["SQLite WAL single source of truth", "Cross-family L2 critic"],
    },
  ],
  gaps: [
    {
      area: "Bridge Auth",
      current: "No loopback token file",
      target: "0600 bearer token + timing-safe verify",
      severity: "P0",
      ownerAction: "Provision /etc/df3/bridge.token",
    },
    {
      area: "Status Budget",
      current: "Verbose dump > 10 KiB",
      target: "Strict <= 4096 byte JSON",
      severity: "P1",
    },
  ],
  dag: [
    {
      id: "T01",
      title: "Implement df3 bridge",
      role: "worker",
      priority: 2,
      status: "queued",
      acceptance: "go test -race ./internal/bridge/... passes",
    },
    {
      id: "T02",
      title: "Wire Hilbert project topics",
      role: "worker",
      priority: 2,
      deps: ["T01"],
      acceptance: "Targeted node tests pass",
    },
    {
      id: "T03",
      title: "Cross-repo loopback E2E proof",
      role: "release",
      priority: 1,
      deps: ["T01", "T02"],
    },
  ],
  openQuestions: [
    {
      id: "Q1",
      question: "Approve Wave 1 execution on cloud-worker?",
      options: ["Approve T01+T02", "Defer T02"],
      recommendation: "Approve T01+T02",
    },
  ],
  nextStep: "Reply with confirmation to stage T01 via prepare_factory_handoff.",
};

void test("renderHtmlPlanReport is self-contained, responsive dark/light, and has zero external URLs or scripts", () => {
  const html = renderHtmlPlanReport(samplePlan);
  assert.match(html, /^<!doctype html>/iu);
  assert.ok(html.includes(HTML_PLAN_CSP));
  assert.ok(html.includes("color-scheme: light dark"));
  assert.ok(html.includes("@media (prefers-color-scheme: dark)"));
  assert.ok(html.includes("@media (max-width: 640px)"));
  assert.ok(html.includes("DATA_ONLY"));
  assert.ok(html.includes("Wave 1"));
  assert.ok(html.includes("Wave 2"));
  assert.ok(html.includes("Wave 3"));
  assert.ok(html.includes("← T01"));
  assert.ok(html.includes("Bridge Auth"));
  assert.ok(html.includes("Owner Decisions Required"));

  // Strict offline/no-script invariants
  assert.doesNotMatch(html, /<script/iu);
  assert.doesNotMatch(html, /https?:\/\//iu);
  assert.doesNotMatch(html, /javascript:/iu);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/iu);
  assert.doesNotMatch(html, /<(?:iframe|object|embed|link|img)\b/iu);
});

void test("renderHtmlPlanReport strictly escapes HTML/XSS/bidi payloads and redacts secrets", () => {
  const secret = ["s", "k-", "plansecret", "1234567890", "abcdef"].join("");
  const xss = `<script>alert("xss")</script>'&\u202e`;
  const html = renderHtmlPlanReport({
    project: "darkfactory",
    title: `Plan ${xss}`,
    summary: `Summary with ${secret} and ${xss}`,
    sections: [
      {
        heading: `Heading ${xss}`,
        body: `Body ${xss}`,
        bullets: [`Bullet ${xss}`],
      },
    ],
    gaps: [
      {
        area: `Area ${xss}`,
        current: `Cur ${xss}`,
        target: `Tgt ${xss}`,
        severity: "P0",
        ownerAction: `Act ${xss}`,
      },
    ],
    dag: [
      { id: "A", title: `Node ${xss}`, deps: ["B"] },
      { id: "B", title: "Cycle safe node", deps: ["A"] },
    ],
    openQuestions: [
      {
        question: `Question ${xss}`,
        options: [`Opt ${xss}`],
        recommendation: `Rec ${xss}`,
      },
    ],
    nextStep: `Next ${xss}`,
  });

  assert.doesNotMatch(html, /<script>/iu);
  assert.doesNotMatch(html, /\u202e/u);
  assert.ok(!html.includes(secret));
  assert.ok(html.includes("[REDACTED_SECRET]"));
  assert.ok(html.includes(escapeHtml('<script>alert("xss")</script>')));
});

void test("deliverHtmlPlanReport writes 0600 file in scoped vault and sends via send_file in both owner DM and project topic", async (t) => {
  const { vault } = setupEnv(t);

  // 1. Direct writeHtmlPlanReport check
  const written = writeHtmlPlanReport(
    vault,
    samplePlan,
    new Date("2026-12-13T19:15:30Z"),
  );
  assert.match(
    written.relativePath,
    /^attachments\/2026-12-13\/plan-autoresearcher-191530-[0-9a-f]{8}\.html$/u,
  );
  const fullPath = join(vault, written.relativePath);
  assert.equal(statSync(fullPath).mode & 0o7777, 0o600);
  assert.equal(readFileSync(fullPath, "utf8"), written.html);

  // 2. Deliver via real send_file in owner project forum topic
  const uploads: {
    chatId: FormDataEntryValue | null;
    threadId: FormDataEntryValue | null;
    fileName: string;
    html: string;
  }[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData;
      const doc = form.get("document") as File;
      uploads.push({
        chatId: form.get("chat_id"),
        threadId: form.get("message_thread_id"),
        fileName: doc.name,
        html: await doc.text(),
      });
      return Response.json({ ok: true, result: { message_id: 888 } });
    },
  );

  const groupScope = telegramScope("group", "42", "-100900");
  const topicActor = {
    authenticator: "telegram-webhook",
    principalType: "user",
    attributes: {
      user_id: "42",
      chat_id: "-100900",
      chat_type: "supergroup",
      message_id: "55",
      message_thread_id: "101",
      iva_role: "group",
      iva_scope_id: groupScope.id,
      iva_scope_vault: groupScope.vault,
      iva_scope_epoch: scopeEpoch(groupScope.id),
      iva_owner_factory_group: "true",
    },
  };

  // Mismatched project inside #autoresearcher topic fails closed
  const mismatch = await deliverHtmlPlanReport(
    { ...samplePlan, project: "darkfactory" },
    { id: "-100900", threadId: "101" },
    { actor: topicActor },
  );
  assert.equal(mismatch.ok, false);
  assert.equal(uploads.length, 0);

  // Omitted project defaults to autoresearcher and delivers via sendDocument to thread 101
  const sent = await deliverHtmlPlanReport(
    { ...samplePlan, project: undefined },
    { id: "-100900", threadId: "101" },
    { actor: topicActor },
  );
  assert.equal(sent.ok, true);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].chatId, "-100900");
  assert.equal(uploads[0].threadId, "101");
  assert.match(uploads[0].fileName, /^plan-autoresearcher-.*\.html$/u);
  assert.ok(uploads[0].html.includes("#autoresearcher"));

  // 3. Guest cannot deliver an HTML plan report
  const guestScope = telegramScope("guest_dm", "77", "77");
  const guestActor = {
    authenticator: "telegram-webhook",
    principalType: "user",
    attributes: {
      user_id: "77",
      chat_id: "77",
      chat_type: "private",
      message_id: "60",
      iva_role: "guest_dm",
      iva_scope_id: guestScope.id,
      iva_scope_vault: guestScope.vault,
      iva_scope_epoch: scopeEpoch(guestScope.id),
    },
  };
  const denied = await deliverHtmlPlanReport(
    samplePlan,
    { id: "77", threadId: null },
    { actor: guestActor },
  );
  assert.equal(denied.ok, false);
  assert.equal(uploads.length, 1);
});

void test("offline Russian HTML plan report works cleanly on mobile/Telegram even when df3 is paused/unconfigured", async (t) => {
  setupEnv(t);
  delete process.env.FACTORY_HANDOFF_URL;
  delete process.env.FACTORY_HANDOFF_TOKEN_FILE;

  const uploads: { fileName: string; html: string }[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData;
      const doc = form.get("document") as File;
      uploads.push({ fileName: doc.name, html: await doc.text() });
      return Response.json({ ok: true, result: { message_id: 991 } });
    },
  );

  const groupScope = telegramScope("group", "42", "-100900");
  const topicActor = {
    authenticator: "telegram-webhook",
    principalType: "user",
    attributes: {
      user_id: "42",
      chat_id: "-100900",
      chat_type: "supergroup",
      message_id: "56",
      message_thread_id: "101",
      iva_role: "group",
      iva_scope_id: groupScope.id,
      iva_scope_vault: groupScope.vault,
      iva_scope_epoch: scopeEpoch(groupScope.id),
      iva_owner_factory_group: "true",
    },
  };

  const sent = await deliverHtmlPlanReport(
    {
      title: "План релиза Hilbert v3.1",
      summary:
        "Автономный мобильный отчёт для обсуждения в топике даже при остановленном df3.",
      status: "draft",
      sections: [
        {
          heading: "Ключевые шаги",
          bullets: [
            "Проверить изоляцию топиков",
            "Отправлять HTML без внешних ресурсов",
          ],
        },
      ],
    },
    { id: "-100900", threadId: "101" },
    { actor: topicActor },
  );
  assert.equal(sent.ok, true);
  assert.equal(uploads.length, 1);
  const { html } = uploads[0];
  assert.ok(html.includes('<html lang="ru">'));
  assert.ok(html.includes("План релиза Hilbert v3.1"));
  assert.ok(html.includes("-webkit-text-size-adjust: 100%"));
  assert.ok(html.includes("safe-area-inset-bottom"));
  assert.doesNotMatch(html, /<script/iu);
  assert.doesNotMatch(html, /https?:\/\//iu);
  assert.doesNotMatch(html, /<(?:iframe|object|embed|link|img)\b/iu);
});
