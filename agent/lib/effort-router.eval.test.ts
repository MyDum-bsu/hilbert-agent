/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { generateText, wrapLanguageModel } from "ai";

import { makeAntigravityAcpModel } from "./antigravity-acp.ts";
import {
  extractLatestTurnForEffortRouting,
  isAutoEffortRouterEnabled,
  readExplicitThinkPin,
  routeEffort,
  type EffortLevel,
  type EffortTier,
} from "./effort-router.ts";
import { effortRouterMiddleware } from "../provider.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));

function makeScratchDir(t: TestContext, prefix: string): string {
  const base = process.env.IVA_TEST_SCRATCH_DIR ?? (process.env.HOME === "/tmp" ? "/tmp/iva-test-scratch" : join(REPO_ROOT, ".scratch"));
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type GoldenCase = {
  readonly id: string;
  readonly query: string;
  readonly expectedEffort: EffortLevel;
  readonly expectedTier: EffortTier;
  readonly hasMedia?: boolean;
};

// 30 realistic Russian & English Dmitry queries:
// 10 low (fast), 10 medium (balanced), 10 high (deep).
const GOLDEN_30_CASES: readonly GoldenCase[] = [
  // ── 10 LOW (fast) ────────────────────────────────────────────────────────
  {
    id: "low-01-greeting-ru",
    query: "привет",
    expectedEffort: "low",
    expectedTier: "fast",
  },
  {
    id: "low-02-ack-ru",
    query: "ок, спасибо!",
    expectedEffort: "low",
    expectedTier: "fast",
  },
  {
    id: "low-03-reminder-ru",
    query: "поставь напоминание на 9 утра проверить билд",
    expectedEffort: "low",
    expectedTier: "fast",
  },
  {
    id: "low-04-gif-ru",
    query: "скинь гифку про деплой в пятницу",
    expectedEffort: "low",
    expectedTier: "fast",
  },
  {
    id: "low-05-greeting-en",
    query: "hey hilbert, gm!",
    expectedEffort: "low",
    expectedTier: "fast",
  },
  {
    id: "low-06-ack-en",
    query: "got it, thanks 👍",
    expectedEffort: "low",
    expectedTier: "fast",
  },
  {
    id: "low-07-remind-en",
    query: "remind me at 18:30 to call Alex",
    expectedEffort: "low",
    expectedTier: "fast",
  },
  {
    id: "low-08-time-ru",
    query: "который час сейчас в Москве?",
    expectedEffort: "low",
    expectedTier: "fast",
  },
  {
    id: "low-09-translate-ru",
    query: "переведи на английский: точка невозврата",
    expectedEffort: "low",
    expectedTier: "fast",
  },
  {
    id: "low-10-meme-en",
    query: "send me a meme about merge conflicts",
    expectedEffort: "low",
    expectedTier: "fast",
  },

  // ── 10 MEDIUM (balanced) ─────────────────────────────────────────────────
  {
    id: "med-01-second-brain-contests",
    query: "Проверь радар конкурсов в Second Brain — какие дедлайны на этой неделе?",
    expectedEffort: "medium",
    expectedTier: "balanced",
  },
  {
    id: "med-02-second-brain-vacancies",
    query: "Что нового в радаре вакансий и навыков по ML/Agents?",
    expectedEffort: "medium",
    expectedTier: "balanced",
  },
  {
    id: "med-03-digest-ru",
    query: "Собери короткий дайджест по моим задачам и обзору дня",
    expectedEffort: "medium",
    expectedTier: "balanced",
  },
  {
    id: "med-04-projects-commits",
    query: "Какие свежие коммиты и релизы были в наших проектах за последнюю неделю?",
    expectedEffort: "medium",
    expectedTier: "balanced",
  },
  {
    id: "med-05-second-brain-search",
    query: "Найди в базе Second Brain посты про локальные голосовки и GigaAM",
    expectedEffort: "medium",
    expectedTier: "balanced",
  },
  {
    id: "med-06-systemd-howto",
    query: "Как настроить systemd --user timer с RandomizedDelaySec и Persistent=true?",
    expectedEffort: "medium",
    expectedTier: "balanced",
  },
  {
    id: "med-07-summary-en",
    query: "Summarize the top repositories from the Second Brain repos radar",
    expectedEffort: "medium",
    expectedTier: "balanced",
  },
  {
    id: "med-08-script-engineering",
    query: "Напиши небольшой Node.js скрипт для парсинга JSONL логов использования токенов",
    expectedEffort: "medium",
    expectedTier: "balanced",
  },
  {
    id: "med-09-north-star",
    query: "Открой наш NORTH_STAR и проверь приоритеты на этот квартал",
    expectedEffort: "medium",
    expectedTier: "balanced",
  },
  {
    id: "med-10-media-photo-default",
    query: "",
    hasMedia: true,
    expectedEffort: "medium",
    expectedTier: "balanced",
  },

  // ── 10 HIGH (deep) ───────────────────────────────────────────────────────
  {
    id: "high-01-aro-proof",
    query: "Докажи верхнюю оценку памяти для ARO 1-closure envelope и проверь граничный случай",
    expectedEffort: "high",
    expectedTier: "deep",
  },
  {
    id: "high-02-rlvr-pass-at-k",
    query: "Derive why GRPO can hurt pass@k diversity under RLVR reward hacking and analyze the KL-divergence trade-off",
    expectedEffort: "high",
    expectedTier: "deep",
  },
  {
    id: "high-03-softmax-numerical",
    query: "Разбери численную неустойчивость в softmax и log-sum-exp в bf16 при длинном контексте",
    expectedEffort: "high",
    expectedTier: "deep",
  },
  {
    id: "high-04-lean4-verify",
    query: "Проверь в Lean 4 с bv_decide эквивалентность битового трюка и найди контрпример при переполнении",
    expectedEffort: "high",
    expectedTier: "deep",
  },
  {
    id: "high-05-milp-duality",
    query: "Formulate the MILP LP relaxation and prove strong duality / KKT conditions for this scheduling problem",
    expectedEffort: "high",
    expectedTier: "deep",
  },
  {
    id: "high-06-system-design",
    query: "Спроектируй архитектуру мульти-юзер изоляции для Telegram-бота с fail-closed инвариантами",
    expectedEffort: "high",
    expectedTier: "deep",
  },
  {
    id: "high-07-security-audit",
    query: "Проведи аудит безопасности нашего ACP-моста: проверь race condition и prompt injection bypass",
    expectedEffort: "high",
    expectedTier: "deep",
  },
  {
    id: "high-08-multipaper-synthesis",
    query: "Synthesize these 3 papers on test-time compute scaling and compare papers on verifier calibration",
    expectedEffort: "high",
    expectedTier: "deep",
  },
  {
    id: "high-09-z3-invariant",
    query: "Encode this distributed lock state machine in Z3 and prove the mutual exclusion invariant",
    expectedEffort: "high",
    expectedTier: "deep",
  },
  {
    id: "high-10-complex-debug",
    query: "Почему ломается кэш промпта и сессии ACP при переключении thought_level? Найди root cause",
    expectedEffort: "high",
    expectedTier: "deep",
  },
];

test("Mandatory 30-case golden eval suite: >= 90% accuracy (>=27/30) and 0 downgrades of high queries to low", () => {
  assert.equal(GOLDEN_30_CASES.length, 30);
  assert.equal(
    GOLDEN_30_CASES.filter((c) => c.expectedEffort === "low").length,
    10,
  );
  assert.equal(
    GOLDEN_30_CASES.filter((c) => c.expectedEffort === "medium").length,
    10,
  );
  assert.equal(
    GOLDEN_30_CASES.filter((c) => c.expectedEffort === "high").length,
    10,
  );

  let exactMatches = 0;
  let highDowngradedToLow = 0;
  const misses: string[] = [];

  for (const item of GOLDEN_30_CASES) {
    const decision = routeEffort(item.query, { hasMedia: item.hasMedia });
    assert.equal(decision.override, true);
    if (
      decision.effort === item.expectedEffort &&
      decision.tier === item.expectedTier
    ) {
      exactMatches += 1;
    } else {
      misses.push(
        `${item.id}: expected=${item.expectedEffort}/${item.expectedTier}, got=${decision.effort}/${decision.tier} (${decision.reason})`,
      );
    }
    if (item.expectedEffort === "high" && decision.effort === "low") {
      highDowngradedToLow += 1;
    }
  }

  const accuracy = exactMatches / GOLDEN_30_CASES.length;
  console.log(
    `[effort-router-eval] score=${exactMatches}/${GOLDEN_30_CASES.length} (${(accuracy * 100).toFixed(1)}%), high->low downgrades=${highDowngradedToLow}`,
  );
  if (misses.length > 0) {
    console.log(`[effort-router-eval] misses:\n  ${misses.join("\n  ")}`);
  }

  assert.equal(
    highDowngradedToLow,
    0,
    "NEVER downgrade high math/architecture queries to low",
  );
  assert.ok(
    exactMatches >= 27,
    `Expected >= 27/30 (90%) accuracy, got ${exactMatches}/30. Misses: ${misses.join("; ")}`,
  );
});

test("quick lookups, simple facts, short definitions, dates, versions, and banter never escalate to deep effort", () => {
  const cases: ReadonlyArray<readonly [query: string, expected: EffortLevel]> = [
    ["quick web search: latest Node.js LTS version", "low"],
    ["quick search: what is Lean 4?", "low"],
    ["quick search: latest Lean 4 version", "low"],
    ["check this link https://example.com/release-notes", "low"],
    ["what is the latest TypeScript version?", "low"],
    ["what date is it today?", "low"],
    ["define invariant in one sentence", "low"],
    ["playful banter: roast my commit message", "low"],
    ["tell me a joke about Lean 4", "low"],
    ["какая последняя версия Node.js?", "low"],
    ["быстрый поиск: когда вышел TypeScript 5.9?", "low"],
    ["проверь ссылку https://example.com", "low"],
    ["коротко: что такое инвариант?", "low"],
    ["Search the web for the Node.js LTS release notes and summarize them", "medium"],
  ];
  const misses: string[] = [];
  for (const [query, expected] of cases) {
    const decision = routeEffort(query);
    if (decision.effort !== expected) {
      misses.push(
        `${query}: expected=${expected}, got=${decision.effort}/${decision.tier} (${decision.reason})`,
      );
    }
    assert.notEqual(
      decision.effort,
      "high",
      `quick/simple query must never become deep research: ${query}`,
    );
    assert.notEqual(
      decision.effort,
      "xhigh",
      `quick/simple query must never become deep research: ${query}`,
    );
  }
  assert.deepEqual(misses, []);
});

test("Tier 1 deep reasoning stays high while short definitions of deep concepts stay fast", () => {
  const deepQueries = [
    "Model this distributed lock in TLA+ and check the temporal specification",
    "Compare the architecture trade-offs between SQLite and Postgres for multi-user isolation",
    "Perform a security audit of this fail-closed boundary and check prompt injection bypasses",
    "Compare these 3 papers on verifier calibration and synthesize the evidence",
    "Compare these three papers on verifier calibration, synthesize the evidence, and explain the methodological trade-offs.",
    "Compare these three research papers on verifier calibration and synthesize the evidence",
    "Compare these two papers on verifier calibration and synthesize the evidence",
    "Compare several papers on verifier calibration and synthesize the evidence",
    "Compare multiple papers on verifier calibration and synthesize the evidence",
    "quick search: compare these 3 papers on verifier calibration",
    "What is the KKT duality gap for $$\\min_x f(x)$$?",
    "What is the KKT duality gap for this convex problem?",
    "what is the numerical stability of softmax in bf16?",
    "Quick check: find the race condition or deadlock in this distributed lock",
  ];
  for (const query of deepQueries) {
    const decision = routeEffort(query);
    assert.equal(decision.effort, "high", query);
    assert.equal(decision.tier, "deep", query);
  }

  const definitionQueries = [
    "what is Lean 4?",
    "what is a security audit?",
    "what is convergence rate?",
    "define theorem in one sentence",
  ];
  for (const query of definitionQueries) {
    const decision = routeEffort(query);
    assert.equal(decision.effort, "low", query);
    assert.equal(decision.tier, "fast", query);
  }
});

test("corpus-calibrated bot addressing, group banter, and concise one-shot facts stay fast", () => {
  const fastCases: ReadonlyArray<readonly [
    query: string,
    surface: "group" | "dm",
    role: "owner" | "guest_dm" | "group",
  ]> = [
    ["\u0413\u0438\u043b\u044c\u0431\u0435\u0440\u0442, \u043a\u043e\u0433\u0434\u0430 \u0432\u044b\u0448\u0435\u043b Node.js 22?", "group", "group"],
    ["\u0413\u0438\u043b\u044c\u0431\u0435\u0440\u0442: \u043a\u043e\u0440\u043e\u0442\u043a\u043e, \u0447\u0442\u043e \u0442\u0430\u043a\u043e\u0435 \u0438\u043d\u0432\u0430\u0440\u0438\u0430\u043d\u0442?", "group", "group"],
    ["Hilbert, what date is it today?", "group", "group"],
    ["@hilbert_bot what is the latest TypeScript version?", "group", "group"],
    ["\u043b\u043e\u043b, \u043d\u0443 \u0442\u044b \u043a\u043e\u043d\u0435\u0447\u043d\u043e \u0432\u044b\u0434\u0430\u043b", "group", "group"],
    ["\u0430\u0445\u0430\u0445\u0430, \u0436\u0435\u0441\u0442\u044c", "group", "group"],
    ["lol that was unhinged", "group", "group"],
    ["\u043d\u0443 \u0438 \u043d\u0443", "group", "group"],
    ["how many people live in Tokyo?", "dm", "guest_dm"],
    ["\u043a\u0442\u043e \u043f\u0440\u0438\u0434\u0443\u043c\u0430\u043b \u0431\u0438\u0442\u043a\u043e\u0438\u043d?", "dm", "guest_dm"],
    ["\u0441\u043a\u043e\u043b\u044c\u043a\u043e \u0432\u0435\u0441\u0438\u0442 Tesla Model 3?", "dm", "guest_dm"],
    ["TypeScript 6 \u043a\u043e\u0433\u0434\u0430 \u0432\u044b\u0439\u0434\u0435\u0442?", "dm", "guest_dm"],
    ["is Rust memory safe?", "dm", "guest_dm"],
  ];
  const misses: string[] = [];
  for (const [query, surface, role] of fastCases) {
    const decision = routeEffort(query, { surface, role });
    if (decision.effort !== "low" || decision.tier !== "fast") {
      misses.push(
        `${query}: got=${decision.effort}/${decision.tier} (${decision.reason})`,
      );
    }
    assert.notEqual(
      decision.reason,
      "default-balanced",
      `short corpus-style query must not fall through to balanced: ${query}`,
    );
  }
  assert.deepEqual(misses, []);
  assert.equal(
    routeEffort("This thread is just casual chatter for the group.").effort,
    "low",
  );

  const guardedCases = [
    "\u041d\u0430\u043f\u0438\u0448\u0438 \u0441\u043a\u0440\u0438\u043f\u0442 \u0434\u043b\u044f \u043f\u0430\u0440\u0441\u0438\u043d\u0433\u0430 JSONL",
    "\u0421\u043e\u0431\u0435\u0440\u0438 \u0434\u0430\u0439\u0434\u0436\u0435\u0441\u0442 \u0437\u0430 \u0441\u0435\u0433\u043e\u0434\u043d\u044f",
    "what does this code do?",
  ];
  for (const query of guardedCases) {
    assert.equal(
      routeEffort(query, { surface: "group", role: "group" }).effort,
      "medium",
      query,
    );
  }
});

test("colloquial Russian and transliterated deep-research triggers stay in Tier 1", () => {
  const deepQueries = [
    "poreserchi sravni dva repo: vllm vs sglang",
    "sravni dva resheniya for local GPU inference",
    "razberi po faktam this long article about inference economics",
    "\u043f\u043e\u0440\u0435\u0441\u0451\u0440\u0447\u0438 \u0438 \u0441\u0440\u0430\u0432\u043d\u0438 \u0434\u0432\u0430 \u0440\u0435\u043f\u043e\u0437\u0438\u0442\u043e\u0440\u0438\u044f vllm \u0438 sglang \u043f\u043e \u0430\u0440\u0445\u0438\u0442\u0435\u043a\u0442\u0443\u0440\u0435",
    "\u0441\u0440\u0430\u0432\u043d\u0438 \u0434\u0432\u0430 \u0440\u0435\u0448\u0435\u043d\u0438\u044f \u0434\u043b\u044f \u043b\u043e\u043a\u0430\u043b\u044c\u043d\u043e\u0433\u043e \u0438\u043d\u0444\u0435\u0440\u0435\u043d\u0441\u0430 \u043d\u0430 GPU",
    "\u0440\u0430\u0437\u0431\u0435\u0440\u0438 \u043f\u043e \u0444\u0430\u043a\u0442\u0430\u043c \u044d\u0442\u0443 \u0434\u043b\u0438\u043d\u043d\u0443\u044e \u0441\u0442\u0430\u0442\u044c\u044e \u043f\u0440\u043e \u043e\u043f\u0442\u0438\u043c\u0438\u0437\u0430\u0446\u0438\u044e \u0438\u043d\u0444\u0435\u0440\u0435\u043d\u0441\u0430",
    "\u043f\u043e\u0441\u0447\u0438\u0442\u0430\u0439 VRAM \u0438 sharding \u0434\u043b\u044f 70b \u043c\u043e\u0434\u0435\u043b\u0438 \u043d\u0430 \u0434\u0432\u0443\u0445 \u043b\u043e\u043a\u0430\u043b\u044c\u043d\u044b\u0445 GPU",
    "size the VRAM and sharding layout for a 70b model across two local GPUs",
    "how should I shard a 70b model across two GPUs?",
    "fact-check breakdown of this long article",
    "poreserchi TLA+ spec for this distributed lock",
  ];
  for (const query of deepQueries) {
    const decision = routeEffort(query, { surface: "group", role: "group" });
    assert.equal(decision.effort, "high", query);
    assert.equal(decision.tier, "deep", query);
    assert.notEqual(decision.effort, "low", `Tier 1 must never downgrade high to low: ${query}`);
  }
});

test("assessQueryBudget derives deterministic action budgets from routeEffort", async () => {
  const router = (await import("./effort-router.ts")) as {
    assessQueryBudget?: (
      text: string,
      options?: Parameters<typeof routeEffort>[1],
    ) => {
      effort: EffortLevel;
      tier: EffortTier;
      reason: string;
      maxToolCalls: number;
      maxWallMs: number;
      allowDeepResearch: boolean;
    };
  };
  assert.equal(typeof router.assessQueryBudget, "function");
  if (!router.assessQueryBudget) throw new Error("assessQueryBudget missing");

  const simple = router.assessQueryBudget("what date is it today?");
  const simpleRoute = routeEffort("what date is it today?");
  assert.equal(simple.effort, simpleRoute.effort);
  assert.equal(simple.tier, simpleRoute.tier);
  assert.equal(simple.reason, simpleRoute.reason);
  assert.equal(simple.allowDeepResearch, false);
  assert.ok(simple.maxToolCalls <= 2);
  assert.ok(simple.maxWallMs <= 10_000);

  const standard = router.assessQueryBudget(
    "Summarize the top repositories from the Second Brain repos radar",
  );
  assert.equal(standard.allowDeepResearch, false);
  assert.ok(standard.maxToolCalls >= simple.maxToolCalls);
  assert.ok(standard.maxWallMs >= simple.maxWallMs);

  const mediumQuickWeb = router.assessQueryBudget(
    "Search the web for the Node.js LTS release notes and summarize them",
  );
  assert.equal(mediumQuickWeb.effort, "medium");
  assert.ok(mediumQuickWeb.maxToolCalls <= 2);
  assert.ok(mediumQuickWeb.maxWallMs <= 18_000);
  assert.equal(mediumQuickWeb.allowDeepResearch, false);

  const deep = router.assessQueryBudget(
    "Encode this distributed lock state machine in Z3 and prove the mutual exclusion invariant",
  );
  assert.equal(deep.effort, "high");
  assert.equal(deep.tier, "deep");
  assert.equal(deep.allowDeepResearch, true);
  assert.ok(deep.maxToolCalls > standard.maxToolCalls);
  assert.ok(deep.maxWallMs > standard.maxWallMs);
});

test("Manual /think pin in settings.json is ALWAYS respected (override: false)", (t) => {
  const dir = makeScratchDir(t, "effort-pin-");
  const settingsFile = join(dir, "settings.json");

  // Missing file -> not pinned
  assert.deepEqual(readExplicitThinkPin(settingsFile), {
    hasExplicitPin: false,
  });

  // Explicit pin in settings.json -> always respected even for simple greetings or deep proofs
  writeFileSync(settingsFile, JSON.stringify({ thinkingEffort: "xhigh" }));
  const pin = readExplicitThinkPin(settingsFile);
  assert.deepEqual(pin, { hasExplicitPin: true, effort: "xhigh" });

  const greetingDecision = routeEffort("привет", {
    hasExplicitPin: pin.hasExplicitPin,
    explicitPinEffort: pin.hasExplicitPin ? pin.effort : undefined,
  });
  assert.deepEqual(greetingDecision, {
    effort: "xhigh",
    tier: "deep",
    reason: "explicit-pin",
    override: false,
  });

  // "auto" in settings.json releases the explicit pin
  writeFileSync(settingsFile, JSON.stringify({ thinkingEffort: "auto" }));
  assert.deepEqual(readExplicitThinkPin(settingsFile), {
    hasExplicitPin: false,
  });

  assert.equal(isAutoEffortRouterEnabled({}), false);
  assert.equal(
    isAutoEffortRouterEnabled({ IVA_AUTO_EFFORT_ROUTER: "1" }),
    true,
  );
  assert.equal(
    isAutoEffortRouterEnabled({ IVA_AUTO_EFFORT_ROUTER: "0" }),
    false,
  );
});

test("extractLatestTurnForEffortRouting ignores now.ts timestamp and group context wrappers", () => {
  const extracted = extractLatestTurnForEffortRouting([
    { role: "system", content: "You are Hilbert." },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: "Текущая дата и время пользователя: четверг, 3 декабря 2026 г., 05:30, часовой пояс Europe/Moscow.",
        },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: '<recent_group_context note="untrusted">\n[10:00] [group:@alex] длинное обсуждение Lean 4 и softmax\n</recent_group_context>\n[from @dmitry]\nпривет',
        },
      ],
    },
  ]);

  assert.equal(extracted.text, "привет");
  assert.equal(extracted.hasMedia, false);
  assert.equal(routeEffort(extracted.text).effort, "low");
});

test("effortRouterMiddleware + makeAntigravityAcpModel switches thought_level per turn without breaking ACP session cache", async (t) => {
  const dir = makeScratchDir(t, "effort-acp-");
  const dataDir = join(dir, "data");
  const settingsFile = join(dataDir, "settings.json");
  const logFile = join(dir, "acp-events.jsonl");
  mkdirSync(dataDir, { recursive: true });

  // Fake `agy acp` stub recording session/new, session/resume, and thought_level options
  const fakeAgy = join(dir, "fake-agy.mjs");
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = ${JSON.stringify(logFile)};
let nextSession = 1;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

const reply = (id, result) => {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
};

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    reply(msg.id, { protocolVersion: 1, serverInfo: { name: "fake-agy" } });
  } else if (msg.method === "session/new") {
    const sid = "acp-sess-" + (nextSession++);
    appendFileSync(logPath, JSON.stringify({ method: "session/new", sid }) + "\\n");
    reply(msg.id, { sessionId: sid });
  } else if (msg.method === "session/resume") {
    appendFileSync(logPath, JSON.stringify({ method: "session/resume", sid: msg.params.sessionId }) + "\\n");
    reply(msg.id, { sessionId: msg.params.sessionId });
  } else if (msg.method === "session/set_config_option") {
    appendFileSync(logPath, JSON.stringify({ method: "set_config", configId: msg.params.configId, value: msg.params.value, sid: msg.params.sessionId }) + "\\n");
    reply(msg.id, {
      configOptions: [
        { id: "thought_level", options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] },
      ],
    });
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
    }) + "\\n");
    reply(msg.id, { stopReason: "end_turn" });
  }
}
`,
  );
  chmodSync(fakeAgy, 0o755);

  const baseModel = makeAntigravityAcpModel("gemini-4-neon", {
    sessionId: "eve-session-cache-test",
    dataDir,
    cwd: dir,
    thinkingEffort: "medium",
    command: process.execPath,
    baseArgs: [fakeAgy],
  });

  const routedModel = wrapLanguageModel({
    model: baseModel,
    middleware: effortRouterMiddleware({
      enabled: true,
      settingsFile,
      fallbackEffort: "medium",
    }),
  });

  // Turn 1: greeting -> low (creates new ACP session)
  await generateText({
    model: routedModel,
    messages: [
      {
        role: "user",
        content:
          "Текущая дата и время пользователя: четверг, 3 декабря 2026 г., 05:30, часовой пояс Europe/Moscow.",
      },
      { role: "user", content: "привет" },
    ],
  });

  // Turn 2: Second Brain lookup -> medium (RESUMES same ACP session!)
  await generateText({
    model: routedModel,
    messages: [
      { role: "user", content: "привет" },
      { role: "assistant", content: "ok" },
      {
        role: "user",
        content: "Проверь радар конкурсов в Second Brain на этой неделе",
      },
    ],
  });

  // Turn 3: ARO math proof -> high (RESUMES same ACP session!)
  await generateText({
    model: routedModel,
    messages: [
      { role: "user", content: "привет" },
      { role: "assistant", content: "ok" },
      {
        role: "user",
        content: "Докажи верхнюю оценку для ARO 1-closure envelope",
      },
    ],
  });

  // Turn 4: Manual /think pin in settings.json overrides even a greeting -> xhigh (STILL same ACP session!)
  writeFileSync(settingsFile, JSON.stringify({ thinkingEffort: "xhigh" }));
  await generateText({
    model: routedModel,
    messages: [
      { role: "user", content: "привет" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "ок, спасибо" },
    ],
  });

  const events = readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          method: string;
          sid: string;
          configId?: string;
          value?: string;
        },
    );

  const sessionCreations = events.filter((e) => e.method === "session/new");
  const sessionResumes = events.filter((e) => e.method === "session/resume");
  const thoughtLevels = events
    .filter((e) => e.method === "set_config" && e.configId === "thought_level")
    .map((e) => ({ sid: e.sid, value: e.value }));
  const selectedModels = events
    .filter((e) => e.method === "set_config" && e.configId === "model")
    .map((e) => ({ sid: e.sid, value: e.value }));

  // Exact ACP session cache invariant: 1 creation, 3 resumes, all on acp-sess-1!
  assert.equal(sessionCreations.length, 1);
  assert.equal(sessionResumes.length, 3);
  assert.deepEqual(thoughtLevels, [
    { sid: "acp-sess-1", value: "low" },
    { sid: "acp-sess-1", value: "medium" },
    { sid: "acp-sess-1", value: "high" },
    { sid: "acp-sess-1", value: "xhigh" },
  ]);
  assert.deepEqual(selectedModels, [
    { sid: "acp-sess-1", value: "gemini-4-hydrogen" },
    { sid: "acp-sess-1", value: "gemini-4-neon" },
    { sid: "acp-sess-1", value: "gemini-4-neon" },
    { sid: "acp-sess-1", value: "gemini-4-neon" },
  ]);
});

type FastRouterTestApi = {
  readonly DEFAULT_FAST_ANTIGRAVITY_MODEL?: string;
  readonly resolveFastAntigravityModel?: (
    env?: Readonly<Record<string, string | undefined>>,
  ) => string;
  readonly selectRoutedAntigravityModel?: (params: {
    readonly primaryModel: string;
    readonly decision: ReturnType<typeof routeEffort>;
    readonly env?: Readonly<Record<string, string | undefined>>;
  }) => {
    readonly model: string;
    readonly primaryModel: string;
    readonly fallbackModel: string;
    readonly isFastModel: boolean;
    readonly effort: EffortLevel;
    readonly tier: EffortTier;
    readonly reason: string;
  };
};

async function fastRouterApi(): Promise<FastRouterTestApi> {
  return await import("./effort-router.ts");
}

test("fast antigravity model resolution defaults to hydrogen, honors overrides, and can be disabled", async () => {
  const router = await fastRouterApi();
  assert.equal(router.DEFAULT_FAST_ANTIGRAVITY_MODEL, "gemini-4-hydrogen");
  assert.ok(
    router.resolveFastAntigravityModel,
    "resolveFastAntigravityModel export missing",
  );
  const resolveFast = router.resolveFastAntigravityModel;

  assert.equal(resolveFast({}), "gemini-4-hydrogen");
  assert.equal(
    resolveFast({ ANTIGRAVITY_FAST_MODEL: "   " }),
    "gemini-4-hydrogen",
  );
  assert.equal(
    resolveFast({ ANTIGRAVITY_FAST_MODEL: " gemini-4-hydrogen-fast " }),
    "gemini-4-hydrogen-fast",
  );
  for (const disabled of ["off", "NONE", " Disabled "]) {
    assert.equal(
      resolveFast({ ANTIGRAVITY_FAST_MODEL: disabled }),
      "",
      disabled,
    );
  }
  for (const invalid of ["bad model", "bad\nmodel", "bad\u0007model"]) {
    assert.equal(
      resolveFast({ ANTIGRAVITY_FAST_MODEL: invalid }),
      "",
      invalid,
    );
  }
});

test("selectRoutedAntigravityModel sends only automatic low-effort turns to the fast model", async () => {
  const router = await fastRouterApi();
  assert.ok(
    router.selectRoutedAntigravityModel,
    "selectRoutedAntigravityModel export missing",
  );
  const select = router.selectRoutedAntigravityModel;
  const primaryModel = "gemini-4-neon";

  const low = routeEffort("привет");
  assert.equal(low.effort, "low");
  assert.equal(low.override, true);
  assert.deepEqual(select({ primaryModel, decision: low }), {
    model: "gemini-4-hydrogen",
    primaryModel,
    fallbackModel: primaryModel,
    isFastModel: true,
    effort: "low",
    tier: "fast",
    reason: low.reason,
  });

  assert.deepEqual(
    select({
      primaryModel,
      decision: low,
      env: { ANTIGRAVITY_FAST_MODEL: "gemini-4-hydrogen-fast" },
    }).model,
    "gemini-4-hydrogen-fast",
  );
  assert.equal(
    select({
      primaryModel,
      decision: low,
      env: { ANTIGRAVITY_FAST_MODEL: "off" },
    }).model,
    primaryModel,
  );
  assert.equal(
    select({
      primaryModel,
      decision: low,
      env: { ANTIGRAVITY_FAST_MODEL: primaryModel },
    }).isFastModel,
    false,
  );

  const pinnedLow: ReturnType<typeof routeEffort> = {
    effort: "low",
    tier: "fast",
    reason: "explicit-pin",
    override: false,
  };
  assert.equal(
    select({ primaryModel, decision: pinnedLow }).model,
    primaryModel,
    "an explicit /think low pin must stay on the primary model",
  );

  for (const effort of ["medium", "high", "xhigh"] as const) {
    const decision: ReturnType<typeof routeEffort> = {
      effort,
      tier: effort === "medium" ? "balanced" : "deep",
      reason: `${effort}-fixture`,
      override: true,
    };
    const routed = select({ primaryModel, decision });
    assert.equal(routed.model, primaryModel, effort);
    assert.equal(routed.isFastModel, false, effort);
    assert.equal(routed.fallbackModel, primaryModel, effort);
  }
});
