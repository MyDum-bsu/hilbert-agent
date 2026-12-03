/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { noticeSender } from "./outbox.ts";
import {
  runTelegramInbound,
  type TelegramInboundEffects,
  type TelegramInboundMessage,
} from "./telegram-inbound.ts";
import {
  DEFAULT_EXTERNAL_MAX_CHARS,
  DEFAULT_EXTERNAL_MAX_TURNS_PER_HOUR,
  RATE_LIMIT_WINDOW_MS,
  createUserRateLimiter,
  resetDefaultUserRateLimiter,
  resolveExternalRateLimitConfig,
} from "./user-rate-limit.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));

function makeTestDirs(t: TestContext): {
  readonly vault: string;
  readonly data: string;
} {
  const scratchBase = process.env.IVA_TEST_SCRATCH_DIR ?? (process.env.HOME === "/tmp" ? "/tmp/iva-test-scratch" : join(REPO_ROOT, ".scratch"));
  mkdirSync(scratchBase, { recursive: true });
  const root = mkdtempSync(join(scratchBase, "rate-limit-"));
  const vault = join(root, "vault");
  const data = join(root, "data");
  mkdirSync(vault, { recursive: true });
  mkdirSync(data, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { vault, data };
}

function withEnv(
  t: TestContext,
  overrides: Readonly<Record<string, string | undefined>>,
): void {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, prev] of saved) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });
}

function makeHarness() {
  const sent: string[] = [];
  let accepted = 0;
  const effects: TelegramInboundEffects = {
    botUsername: "friends_iva_bot",
    request: () => Promise.resolve({ body: { ok: true, result: {} } }),
    sendMessage: noticeSender((text) => {
      sent.push(text);
      return Promise.resolve();
    }),
    startTyping: () => Promise.resolve(),
    describeImage: () => Promise.resolve("image"),
    chatModelSeesImages: () => Promise.resolve(true),
    transcribe: () => Promise.resolve("voice"),
    onAccepted: () => {
      accepted += 1;
      return Promise.resolve();
    },
    onAbandoned: () => Promise.resolve(),
    consumeCancelledMark: () => false,
  };
  return { sent, getAccepted: () => accepted, effects };
}

function makeGroupMessage(
  userId: number,
  text: string,
  username = "guest",
): TelegramInboundMessage {
  return {
    attachments: [],
    caption: "",
    chat: { id: "-100777", type: "supergroup", title: "Пацаны" },
    from: { id: String(userId), isBot: false, username },
    messageId: "11",
    raw: {
      message_id: 11,
      chat: { id: -100777, type: "supergroup", title: "Пацаны" },
      from: { id: userId, is_bot: false, username },
      text,
    },
    text,
  };
}

test("resolveExternalRateLimitConfig defaults to 20 turns/hour and 4000 chars and parses valid env overrides", () => {
  assert.deepEqual(resolveExternalRateLimitConfig({}), {
    maxTurnsPerHour: DEFAULT_EXTERNAL_MAX_TURNS_PER_HOUR,
    maxChars: DEFAULT_EXTERNAL_MAX_CHARS,
    windowMs: RATE_LIMIT_WINDOW_MS,
  });
  assert.deepEqual(
    resolveExternalRateLimitConfig({
      IVA_EXTERNAL_MAX_TURNS_PER_HOUR: "5",
      IVA_EXTERNAL_MAX_CHARS: "500",
    }),
    {
      maxTurnsPerHour: 5,
      maxChars: 500,
      windowMs: RATE_LIMIT_WINDOW_MS,
    },
  );
  // Invalid values fall back safely
  assert.deepEqual(
    resolveExternalRateLimitConfig({
      IVA_EXTERNAL_MAX_TURNS_PER_HOUR: "-3",
      IVA_EXTERNAL_MAX_CHARS: "abc",
    }),
    {
      maxTurnsPerHour: DEFAULT_EXTERNAL_MAX_TURNS_PER_HOUR,
      maxChars: DEFAULT_EXTERNAL_MAX_CHARS,
      windowMs: RATE_LIMIT_WINDOW_MS,
    },
  );
});

test("createUserRateLimiter enforces sliding window and char cap per non-owner user, never throttling owners", () => {
  const limiter = createUserRateLimiter();
  const env = {
    IVA_EXTERNAL_MAX_TURNS_PER_HOUR: "2",
    IVA_EXTERNAL_MAX_CHARS: "100",
    AGENT_LANGUAGE: "ru",
  };
  const t0 = 1_700_000_000_000;

  // Owner is NEVER throttled regardless of count or length
  for (let i = 0; i < 10; i += 1) {
    const ownerDecision = limiter.checkAndConsume({
      userId: "1",
      isOwner: true,
      textLength: 50_000,
      nowMs: t0 + i * 1000,
      env,
    });
    assert.equal(ownerDecision.allowed, true);
  }
  assert.equal(limiter.activeCount("1", t0 + 10_000), 0);

  // Non-owner message length cap rejects without consuming turn quota
  const tooLong = limiter.checkAndConsume({
    userId: "200",
    isOwner: false,
    textLength: 101,
    nowMs: t0,
    env,
  });
  assert.equal(tooLong.allowed, false);
  if (!tooLong.allowed) {
    assert.equal(tooLong.reason, "message_too_long");
    assert.equal(tooLong.limit, 100);
    assert.equal(tooLong.notice.includes("\n"), false);
  }
  assert.equal(limiter.activeCount("200", t0), 0);

  // Two allowed turns within the hour
  const first = limiter.checkAndConsume({
    userId: "200",
    isOwner: false,
    textLength: 40,
    nowMs: t0,
    env,
  });
  assert.equal(first.allowed, true);
  const second = limiter.checkAndConsume({
    userId: "200",
    isOwner: false,
    textLength: 40,
    nowMs: t0 + 60_000,
    env,
  });
  assert.equal(second.allowed, true);

  // Third turn within the same hour is blocked with polite 1-line notice
  const third = limiter.checkAndConsume({
    userId: "200",
    isOwner: false,
    textLength: 40,
    nowMs: t0 + 120_000,
    env,
  });
  assert.equal(third.allowed, false);
  if (!third.allowed) {
    assert.equal(third.reason, "rate_limited");
    assert.equal(third.notice.includes("\n"), false);
  }

  // Different non-owner user has an independent bucket
  const otherUser = limiter.checkAndConsume({
    userId: "201",
    isOwner: false,
    textLength: 40,
    nowMs: t0 + 120_000,
    env,
  });
  assert.equal(otherUser.allowed, true);

  // After the sliding window elapses past the first turn, user 200 is allowed again
  const afterWindow = limiter.checkAndConsume({
    userId: "200",
    isOwner: false,
    textLength: 40,
    nowMs: t0 + RATE_LIMIT_WINDOW_MS + 1,
    env,
  });
  assert.equal(afterWindow.allowed, true);
});

test("runTelegramInbound throttles non-owner group users without calling LLM while never throttling owner", async (t) => {
  const dirs = makeTestDirs(t);
  resetDefaultUserRateLimiter();
  t.after(() => resetDefaultUserRateLimiter());

  withEnv(t, {
    ASSISTANT_VAULT_DIR: dirs.vault,
    ASSISTANT_DATA_DIR: dirs.data,
    TELEGRAM_ALLOWED_USER_IDS: "10",
    TELEGRAM_ALLOWED_GROUP_IDS: "-100777",
    IVA_EXTERNAL_MAX_TURNS_PER_HOUR: "2",
    IVA_EXTERNAL_MAX_CHARS: "50",
    AGENT_LANGUAGE: "ru",
  });

  const { sent, getAccepted, effects } = makeHarness();

  // 1. Non-owner over char limit: polite 1-line Russian notice, null turn, no onAccepted
  const longText = `@friends_iva_bot ${"а".repeat(60)}`;
  const rejectedLong = await runTelegramInbound(
    makeGroupMessage(202, longText, "petya"),
    effects,
  );
  assert.equal(rejectedLong, null);
  assert.equal(getAccepted(), 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /лимит 50 символов/u);
  assert.equal(sent[0].includes("\n"), false);

  // 2. Non-owner two valid turns succeed, third is rate-limited
  const ok1 = await runTelegramInbound(
    makeGroupMessage(202, "@friends_iva_bot привет 1", "petya"),
    effects,
  );
  const ok2 = await runTelegramInbound(
    makeGroupMessage(202, "@friends_iva_bot привет 2", "petya"),
    effects,
  );
  const blocked3 = await runTelegramInbound(
    makeGroupMessage(202, "@friends_iva_bot привет 3", "petya"),
    effects,
  );
  assert.ok(ok1 !== null);
  assert.ok(ok2 !== null);
  assert.equal(blocked3, null);
  assert.equal(getAccepted(), 2);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /лимит 2\/час/u);
  assert.equal(sent[1].includes("\n"), false);

  // 3. Owner in same group is NEVER throttled even with >50 chars and >2 turns
  for (let i = 0; i < 4; i += 1) {
    const ownerTurn = await runTelegramInbound(
      makeGroupMessage(10, `@friends_iva_bot ${"д".repeat(80)} ${i}`, "owner"),
      effects,
    );
    assert.ok(ownerTurn !== null);
  }
  assert.equal(getAccepted(), 6);
});
