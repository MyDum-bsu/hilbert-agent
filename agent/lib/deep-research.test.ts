import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import * as dr from "./deep-research.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const KEY = `AIza${"x".repeat(35)}`;
const TOKEN = "123456:deep-research-test-token";
const BASE = "http://127.0.0.1:4499";

function makeDataDir(t: TestContext): string {
  const base = join(REPO_ROOT, ".scratch");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "deep-research-test-"));
  const data = join(root, "data");
  mkdirSync(join(data, "superbot-scratch"), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return data;
}

function writeStore(dataDir: string, jobs: readonly unknown[]): void {
  writeFileSync(
    join(dataDir, "deep-research-jobs.json"),
    JSON.stringify({ version: 1, jobs }, null, 2),
    { mode: 0o600 },
  );
}

function jobRecord(
  overrides: Record<string, unknown> = {},
): dr.DeepResearchJob {
  return {
    jobId: "dr_0123456789abcdef",
    interactionId: "interaction-fixed",
    model: "deep-research-preview-04-2026",
    depth: "standard",
    query: "test query",
    language: "ru",
    status: "running",
    scopeRole: "owner",
    scopeId: "owner",
    chatId: "701",
    userId: "701",
    estimatedEur: 0.2,
    createdAt: NOW - 1_000,
    updatedAt: NOW - 1_000,
    ...overrides,
  };
}

function env(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    GEMINI_API_KEY: KEY,
    GEMINI_API_BASE_URL: BASE,
    TELEGRAM_BOT_TOKEN: TOKEN,
    ...overrides,
  };
}

function fetchUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function jsonBody(init: RequestInit | undefined): unknown {
  if (typeof init?.body !== "string")
    throw new Error("expected a string JSON request body");
  return JSON.parse(init.body);
}

function requestText(init: RequestInit | undefined): string {
  const parsed = jsonBody(init) as { text?: unknown };
  if (typeof parsed.text !== "string")
    throw new Error("expected a text field in the JSON request body");
  return parsed.text;
}

function ownerStart(
  query = "Исследуй новые методы верификации",
): dr.StartDeepResearchJobInput {
  return {
    query,
    scopeRole: "owner",
    scopeId: "owner",
    chatId: "701",
    userId: "701",
  };
}

void test("startDeepResearchJob uses header auth, background mode and stores no API key", async (t) => {
  const dataDir = makeDataDir(t);
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: fetchUrl(input), init });
    return Promise.resolve(
      Response.json({ id: "interaction-abc123", status: "queued" }),
    );
  }) as typeof fetch;

  const job = await dr.startDeepResearchJob(dataDir, ownerStart(), {
    env: env(),
    fetchImpl,
    now: () => NOW,
  });

  assert.match(job.jobId, /^dr_[0-9a-f]{16}$/u);
  assert.equal(job.status, "running");
  assert.equal(job.interactionId, "interaction-abc123");
  assert.equal(job.model, "deep-research-preview-04-2026");
  assert.equal(job.depth, "standard");
  assert.equal(job.estimatedEur, 0.2);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.origin, BASE);
  assert.equal(url.pathname, "/v1beta/interactions");
  assert.equal(url.search, "");
  assert.equal(calls[0].init?.method, "POST");
  assert.equal(new Headers(calls[0].init?.headers).get("x-goog-api-key"), KEY);
  assert.equal((calls[0].init as { redirect?: string }).redirect, "error");
  assert.deepEqual(jsonBody(calls[0].init), {
    model: "deep-research-preview-04-2026",
    input: "Исследуй новые методы верификации",
    background: true,
  });

  const storePath = join(dataDir, "deep-research-jobs.json");
  assert.equal(statSync(storePath).mode & 0o777, 0o600);
  const stored = readFileSync(storePath, "utf8");
  assert.ok(
    !stored.includes(KEY),
    "persisted job store must not contain the API key",
  );
  assert.match(stored, /interaction-abc123/u);
});

void test("the Gemini key can come from GEMINI_API_ENV_FILE and is never placed in the URL", async (t) => {
  const dataDir = makeDataDir(t);
  const keyFile = join(dataDir, "superbot-scratch", "gemini.env");
  writeFileSync(keyFile, `GEMINI_API_KEY=${KEY}\n`, { mode: 0o600 });
  const calls: string[] = [];
  const job = await dr.startDeepResearchJob(dataDir, ownerStart(), {
    env: { GEMINI_API_ENV_FILE: keyFile, GEMINI_API_BASE_URL: BASE },
    fetchImpl: (input: string | URL | Request) => {
      calls.push(fetchUrl(input));
      return Promise.resolve(
        Response.json({ name: "interactions/named-1", status: "pending" }),
      );
    },
    now: () => NOW,
  });
  assert.equal(job.interactionId, "interactions/named-1");
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].includes("key="));
  assert.ok(!calls[0].includes(KEY));
});

void test("the interactions base URL fails closed except for Google or literal loopback", async () => {
  for (const baseUrl of [
    "https://evil.example",
    "http://localhost:4499",
    "http://127.0.0.1:4499/path",
    "http://user:pass@127.0.0.1:4499",
    "http://127.0.0.1:4499?x=1",
    "http://127.0.0.1:4499#fragment",
    "https://generativelanguage.googleapis.com.evil.example",
  ]) {
    let requests = 0;
    await assert.rejects(
      dr.startDeepResearchInteraction(
        { prompt: "test", model: "deep-research-preview-04-2026" },
        {
          env: { GEMINI_API_KEY: KEY, GEMINI_API_BASE_URL: baseUrl },
          fetchImpl: () => {
            requests += 1;
            return Promise.reject(new Error("must not fetch"));
          },
        },
      ),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === "invalid_base_url",
    );
    assert.equal(requests, 0, baseUrl);
  }
});

void test("pollDeepResearchInteraction normalizes statuses and extracts report text and citations", async () => {
  const report = "Найдено [метод](https://example.org/method).";
  const payload = {
    status: "in_progress",
    outputs: [{ text: report }],
    output: { text: "fallback output" },
    citations: [{ title: "Paper", url: "https://example.org/paper" }],
    groundingMetadata: {
      groundingChunks: [
        { web: { title: "Grounding", uri: "https://example.org/ground" } },
      ],
    },
  };
  const result = await dr.pollDeepResearchInteraction("interaction-abc123", {
    env: env(),
    fetchImpl: (input: string | URL | Request, init?: RequestInit) => {
      assert.equal(
        fetchUrl(input),
        `${BASE}/v1beta/interactions/interaction-abc123`,
      );
      assert.equal(init?.method ?? "GET", "GET");
      assert.equal(new Headers(init?.headers).get("x-goog-api-key"), KEY);
      return Promise.resolve(Response.json(payload));
    },
  });
  assert.equal(result.status, "running");
  assert.equal(result.reportText, report);
  assert.deepEqual(
    result.citations.map((citation: { url: string }) => citation.url).sort(),
    [
      "https://example.org/ground",
      "https://example.org/method",
      "https://example.org/paper",
    ],
  );

  for (const [wire, expected] of [
    ["completed", "completed"],
    ["succeeded", "completed"],
    ["cancelled", "failed"],
    ["error", "failed"],
    ["queued", "running"],
  ] as const) {
    const normalized = await dr.pollDeepResearchInteraction(
      "interaction-abc123",
      {
        env: env(),
        fetchImpl: () =>
          Promise.resolve(
            Response.json({ status: wire, output: { text: "x" } }),
          ),
      },
    );
    assert.equal(normalized.status, expected);
  }
});

void test("interaction response bodies are capped at two MiB", async () => {
  await assert.rejects(
    dr.pollDeepResearchInteraction("interaction-abc123", {
      env: env(),
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              status: "completed",
              output: { text: "x".repeat(2 * 1024 * 1024) },
            }),
          ),
        ),
    }),
    /too_large|response_too_large/u,
  );
});

void test("max depth is owner-only and guest count, budget and concurrency caps fail closed", async (t) => {
  const dataDir = makeDataDir(t);
  const guestStart: dr.StartDeepResearchJobInput = {
    query: "guest research",
    depth: "max",
    scopeRole: "guest_dm",
    scopeId: "dm-42",
    chatId: "42",
    userId: "42",
  } as const;
  let requests = 0;
  const fetchImpl = (() => {
    requests += 1;
    return Promise.resolve(
      Response.json({ id: "interaction-should-not-start" }),
    );
  }) as typeof fetch;
  await assert.rejects(
    dr.startDeepResearchJob(dataDir, guestStart, {
      env: env(),
      fetchImpl,
      now: () => NOW,
    }),
    (error: unknown) =>
      (error as { code?: string }).code === "owner_only_max_depth",
  );
  assert.equal(requests, 0);

  const guestTerminal = jobRecord({
    jobId: "dr_aaaaaaaaaaaaaaaa",
    status: "completed",
    scopeRole: "guest_dm",
    scopeId: "dm-42",
    chatId: "42",
    userId: "42",
    completedAt: NOW - 500,
  });
  writeStore(dataDir, [guestTerminal]);
  await assert.rejects(
    dr.startDeepResearchJob(
      dataDir,
      { ...guestStart, depth: "standard" },
      { env: env(), fetchImpl, now: () => NOW },
    ),
    (error: unknown) =>
      (error as { code?: string }).code === "guest_daily_cap_exceeded",
  );

  writeStore(dataDir, [guestTerminal]);
  await assert.rejects(
    dr.startDeepResearchJob(
      dataDir,
      { ...guestStart, depth: "standard" },
      {
        env: env({
          DEEP_RESEARCH_GUEST_DAILY_CAP: "2",
          DEEP_RESEARCH_GUEST_BUDGET_EUR: "0.2",
        }),
        fetchImpl,
        now: () => NOW,
      },
    ),
    (error: unknown) =>
      (error as { code?: string }).code === "guest_daily_budget_exceeded",
  );

  const runningGuest = jobRecord({
    jobId: "dr_bbbbbbbbbbbbbbbb",
    scopeRole: "guest_dm",
    scopeId: "dm-42",
    chatId: "42",
    userId: "42",
  });
  writeStore(dataDir, [runningGuest]);
  await assert.rejects(
    dr.startDeepResearchJob(
      dataDir,
      { ...guestStart, depth: "standard" },
      {
        env: env({
          DEEP_RESEARCH_GUEST_DAILY_CAP: "2",
          DEEP_RESEARCH_GUEST_BUDGET_EUR: "0.5",
        }),
        fetchImpl,
        now: () => NOW,
      },
    ),
    (error: unknown) =>
      (error as { code?: string }).code === "scope_concurrency_exceeded",
  );
  assert.equal(requests, 0);
});

void test("global EUR and global concurrency caps reserve owner budget before any request", async (t) => {
  const dataDir = makeDataDir(t);
  writeStore(dataDir, [
    jobRecord({
      jobId: "dr_cccccccccccccccc",
      status: "completed",
      completedAt: NOW - 100,
    }),
  ]);
  let requests = 0;
  const fetchImpl = (() => {
    requests += 1;
    return Promise.resolve(
      Response.json({ id: "interaction-should-not-start" }),
    );
  }) as typeof fetch;
  await assert.rejects(
    dr.startDeepResearchJob(dataDir, ownerStart(), {
      env: env({ DEEP_RESEARCH_DAILY_BUDGET_EUR: "0.2" }),
      fetchImpl,
      now: () => NOW,
    }),
    (error: unknown) =>
      (error as { code?: string }).code === "global_daily_budget_exceeded",
  );

  writeStore(dataDir, [
    jobRecord({ jobId: "dr_1111111111111111" }),
    jobRecord({ jobId: "dr_2222222222222222" }),
    jobRecord({ jobId: "dr_3333333333333333" }),
  ]);
  await assert.rejects(
    dr.startDeepResearchJob(dataDir, ownerStart(), {
      env: env(),
      fetchImpl,
      now: () => NOW,
    }),
    (error: unknown) =>
      (error as { code?: string }).code === "global_concurrency_exceeded",
  );
  assert.equal(requests, 0);
});

void test("scope isolation returns jobs only to their owning scope", (t) => {
  const dataDir = makeDataDir(t);
  writeStore(dataDir, [
    jobRecord({
      jobId: "dr_aaaaaaaaaaaaaa01",
      interactionId: "owner-interaction",
    }),
    jobRecord({
      jobId: "dr_aaaaaaaaaaaaaa02",
      interactionId: "guest-interaction",
      scopeRole: "guest_dm",
      scopeId: "dm-42",
      chatId: "42",
      userId: "42",
    }),
  ]);
  const ownerScope = {
    scopeRole: "owner",
    scopeId: "owner",
    chatId: "701",
  } as const;
  const guestScope = {
    scopeRole: "guest_dm",
    scopeId: "dm-42",
    chatId: "42",
  } as const;
  const otherGuest = {
    scopeRole: "guest_dm",
    scopeId: "dm-43",
    chatId: "43",
  } as const;
  assert.equal(
    dr.getDeepResearchJob(dataDir, "dr_aaaaaaaaaaaaaa01", ownerScope)
      ?.interactionId,
    "owner-interaction",
  );
  assert.equal(
    dr.getDeepResearchJob(dataDir, "dr_aaaaaaaaaaaaaa02", guestScope)
      ?.interactionId,
    "guest-interaction",
  );
  assert.equal(
    dr.getDeepResearchJob(dataDir, "dr_aaaaaaaaaaaaaa01", guestScope),
    null,
  );
  assert.equal(
    dr.getDeepResearchJob(dataDir, "dr_aaaaaaaaaaaaaa02", ownerScope),
    null,
  );
  assert.equal(
    dr.getDeepResearchJob(dataDir, "dr_aaaaaaaaaaaaaa02", otherGuest),
    null,
  );
  assert.deepEqual(
    dr
      .listDeepResearchJobs(dataDir, guestScope)
      .map((job: { jobId: string }) => job.jobId),
    ["dr_aaaaaaaaaaaaaa02"],
  );
});

void test("formatDeepResearchDelivery makes a bounded Russian summary and CSP-safe HTML", () => {
  const report = [
    "# Верификация агентов",
    "",
    "- Формальные доказательства снизили число скрытых регрессий на 42%.",
    "- Контрпримеры нашли граничное переполнение в двух реализациях.",
    "- Комбинация Lean и property tests дала воспроизводимые проверки.",
    "- Стоимость проверки остаётся ниже 0,20 EUR на задачу.",
    "",
    "<script>alert(1)</script>",
    "Ссылка: https://example.org/full-report.",
  ].join("\n");
  const delivery = dr.formatDeepResearchDelivery(jobRecord(), report, [
    { title: "Paper", url: "https://example.org/paper" },
    { title: "bad", url: "javascript:alert(1)" },
  ]);
  assert.equal(delivery.htmlFilename, "deep-research-dr_0123456789abcdef.html");
  assert.ok(delivery.summaryText.length <= 1200);
  assert.match(delivery.summaryText, /Ключевые выводы/u);
  assert.ok((delivery.summaryText.match(/^- /gmu) ?? []).length >= 3);
  assert.match(delivery.summaryText, /https:\/\/example\.org\/paper/u);
  assert.ok(!delivery.summaryText.includes("alert(1)"));
  assert.match(
    delivery.html,
    /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">/u,
  );
  assert.ok(!delivery.html.includes("<script>"));
  assert.ok(delivery.html.includes("&lt;script&gt;"));
  assert.ok(delivery.html.includes('href="https://example.org/paper"'));
  assert.ok(!delivery.html.includes('href="javascript:'));
});

void test("pollDeepResearchJobs is a zero-network fast path when no jobs are running", async (t) => {
  const dataDir = makeDataDir(t);
  writeStore(dataDir, [
    jobRecord({ status: "completed", deliveredAt: NOW - 100 }),
  ]);
  let requests = 0;
  const result = await dr.pollDeepResearchJobs({
    dataDir,
    env: {},
    fetchImpl: () => {
      requests += 1;
      return Promise.reject(new Error("network must stay idle"));
    },
    now: () => NOW,
  });
  assert.deepEqual(result, {
    checked: 0,
    completed: 0,
    failed: 0,
    timedOut: 0,
    delivered: 0,
  });
  assert.equal(requests, 0);
});

void test("pollDeepResearchJobs delivers a completed report once and removes the scratch attachment", async (t) => {
  const dataDir = makeDataDir(t);
  writeStore(dataDir, [
    jobRecord({
      interactionId: "interaction-complete",
      chatId: "-10042",
      threadId: "77",
      scopeRole: "group",
      scopeId: "group--10042",
      userId: "42",
    }),
  ]);
  const reportWithSecret = [
    "# Отчёт",
    "",
    "- Первый проверенный вывод с числом 7.",
    "- Второй проверенный вывод с числом 11.",
    "- Третий проверенный вывод с числом 13.",
    `Эхо ключа ${KEY}`,
    "<script>alert('x')</script>",
  ].join("\n");
  const telegram: Array<{ method: string; body: unknown }> = [];
  let interactionRequests = 0;
  const fetchImpl = ((
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = fetchUrl(input);
    if (url === `${BASE}/v1beta/interactions/interaction-complete`) {
      interactionRequests += 1;
      assert.equal(new Headers(init?.headers).get("x-goog-api-key"), KEY);
      return Promise.resolve(
        Response.json({
          status: "completed",
          outputs: [{ text: reportWithSecret }],
          citations: [
            { title: "Источник", url: "https://example.org/evidence" },
          ],
        }),
      );
    }
    if (url === `https://api.telegram.org/bot${TOKEN}/sendMessage`) {
      telegram.push({ method: "sendMessage", body: jsonBody(init) });
      return Promise.resolve(
        Response.json({ ok: true, result: { message_id: 10 } }),
      );
    }
    if (url === `https://api.telegram.org/bot${TOKEN}/sendDocument`) {
      telegram.push({ method: "sendDocument", body: init?.body });
      return Promise.resolve(
        Response.json({ ok: true, result: { message_id: 11 } }),
      );
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;

  const result = await dr.pollDeepResearchJobs({
    dataDir,
    env: env(),
    fetchImpl,
    now: () => NOW,
  });
  assert.deepEqual(result, {
    checked: 1,
    completed: 1,
    failed: 0,
    timedOut: 0,
    delivered: 1,
  });
  assert.equal(interactionRequests, 1);
  assert.deepEqual(
    telegram.map((call) => call.method),
    ["sendMessage", "sendDocument"],
  );
  const message = telegram[0].body as Record<string, unknown>;
  assert.equal(message.chat_id, "-10042");
  assert.equal(message.message_thread_id, "77");
  assert.match(String(message.text), /Ключевые выводы/u);
  assert.ok(!String(message.text).includes(KEY));
  const form = telegram[1].body as FormData;
  assert.equal(form.get("chat_id"), "-10042");
  assert.equal(form.get("message_thread_id"), "77");
  const document = form.get("document") as File;
  assert.equal(document.name, "deep-research-dr_0123456789abcdef.html");
  const html = await document.text();
  assert.match(html, /Content-Security-Policy/u);
  assert.ok(!html.includes(KEY));
  assert.ok(!html.includes("<script>"));
  assert.equal(
    readdirSync(join(dataDir, "superbot-scratch")).filter((name) =>
      name.endsWith(".html"),
    ).length,
    0,
  );

  const stored = JSON.parse(
    readFileSync(join(dataDir, "deep-research-jobs.json"), "utf8"),
  ) as {
    jobs: Array<Record<string, unknown>>;
  };
  assert.equal(stored.jobs[0].status, "completed");
  assert.equal(stored.jobs[0].deliveredAt, NOW);
  assert.equal(
    stored.jobs[0].htmlFilename,
    "deep-research-dr_0123456789abcdef.html",
  );
  assert.ok(!JSON.stringify(stored).includes(KEY));

  const before = interactionRequests + telegram.length;
  const second = await dr.pollDeepResearchJobs({
    dataDir,
    env: env(),
    fetchImpl,
    now: () => NOW + 1_000,
  });
  assert.deepEqual(second, {
    checked: 0,
    completed: 0,
    failed: 0,
    timedOut: 0,
    delivered: 0,
  });
  assert.equal(interactionRequests + telegram.length, before);
});

void test("pollDeepResearchJobs handles remote failure with one concise notice", async (t) => {
  const dataDir = makeDataDir(t);
  writeStore(dataDir, [jobRecord({ interactionId: "interaction-failed" })]);
  const sent: string[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = fetchUrl(input);
    if (url === `${BASE}/v1beta/interactions/interaction-failed`) {
      return Promise.resolve(
        Response.json({ status: "failed", error: { code: "upstream_failed" } }),
      );
    }
    if (url === `https://api.telegram.org/bot${TOKEN}/sendMessage`) {
      sent.push(requestText(init));
      return Promise.resolve(
        Response.json({ ok: true, result: { message_id: 12 } }),
      );
    }
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  }) as typeof fetch;
  const result = await dr.pollDeepResearchJobs({
    dataDir,
    env: env(),
    fetchImpl,
    now: () => NOW,
  });
  assert.deepEqual(result, {
    checked: 1,
    completed: 0,
    failed: 1,
    timedOut: 0,
    delivered: 0,
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /ошибк|не удалось/u);
  const stored = JSON.parse(
    readFileSync(join(dataDir, "deep-research-jobs.json"), "utf8"),
  ) as {
    jobs: Array<Record<string, unknown>>;
  };
  assert.equal(stored.jobs[0].status, "failed");
  assert.equal(stored.jobs[0].errorCode, "upstream_failed");
});

void test("pollDeepResearchJobs times out stale running jobs without polling the API", async (t) => {
  const dataDir = makeDataDir(t);
  writeStore(dataDir, [
    jobRecord({
      createdAt: NOW - 25 * 60_000 - 1,
      updatedAt: NOW - 25 * 60_000 - 1,
    }),
  ]);
  const sent: string[] = [];
  let interactionRequests = 0;
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = fetchUrl(input);
    if (url.startsWith(`${BASE}/v1beta/interactions/`))
      interactionRequests += 1;
    if (url === `https://api.telegram.org/bot${TOKEN}/sendMessage`) {
      sent.push(requestText(init));
      return Promise.resolve(
        Response.json({ ok: true, result: { message_id: 13 } }),
      );
    }
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  }) as typeof fetch;
  const result = await dr.pollDeepResearchJobs({
    dataDir,
    env: env(),
    fetchImpl,
    now: () => NOW,
  });
  assert.deepEqual(result, {
    checked: 1,
    completed: 0,
    failed: 0,
    timedOut: 1,
    delivered: 0,
  });
  assert.equal(interactionRequests, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /таймаут|не заверш/u);
  const stored = JSON.parse(
    readFileSync(join(dataDir, "deep-research-jobs.json"), "utf8"),
  ) as {
    jobs: Array<Record<string, unknown>>;
  };
  assert.equal(stored.jobs[0].status, "timed_out");

  const second = await dr.pollDeepResearchJobs({
    dataDir,
    env: env(),
    fetchImpl,
    now: () => NOW + 1_000,
  });
  assert.deepEqual(second, {
    checked: 0,
    completed: 0,
    failed: 0,
    timedOut: 0,
    delivered: 0,
  });
  assert.equal(sent.length, 1);
});
