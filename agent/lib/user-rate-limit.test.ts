/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { setGuestStatus } from "./access-registry.ts";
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

function makeMessage(userId: number, chatId: number, text: string): TelegramInboundMessage {
  const type = chatId < 0 ? "supergroup" : "private";
  return {
    attachments: [],
    caption: "",
    chat: { id: String(chatId), type },
    from: { id: String(userId), isBot: false },
    messageId: "11",
    raw: {
      message_id: 11,
      chat: { id: chatId, type },
      from: { id: userId, is_bot: false },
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

test("createUserRateLimiter enforces sliding window and char cap per non-owner user, never throttling the owner role", () => {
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

function setupInbound(t: TestContext) {
  const dirs = makeTestDirs(t);
  resetDefaultUserRateLimiter();
  t.after(() => resetDefaultUserRateLimiter());

  withEnv(t, {
    ASSISTANT_VAULT_DIR: dirs.vault,
    ASSISTANT_DATA_DIR: dirs.data,
    TELEGRAM_ALLOWED_USER_IDS: "10",
    TELEGRAM_ALLOWED_GROUP_IDS: "-100777,-100778",
    IVA_EXTERNAL_MAX_TURNS_PER_HOUR: "2",
    IVA_EXTERNAL_MAX_CHARS: "50",
    AGENT_LANGUAGE: "ru",
  });

  return { ...makeHarness(), dataDir: dirs.data };
}

test("runTelegramInbound caps each group sender, including the owner, before accepting a turn", async (t) => {
  const { sent, getAccepted, effects } = setupInbound(t);
  const longText = `@friends_iva_bot ${"а".repeat(60)}`;
  for (const sender of [202, 10]) {
    const post = (text: string) => runTelegramInbound(makeMessage(sender, -100777, text), effects);
    const accepted = getAccepted();
    const notices = sent.length;
    assert.equal(await post(longText), null);
    assert.equal(getAccepted(), accepted);
    assert.equal(sent.length, notices + 1);
    assert.match(sent[notices], /лимит 50 символов/u);
    assert.equal(sent[notices].includes("\n"), false);

    assert.ok(await post("@friends_iva_bot привет 1"));
    assert.ok(await post("@friends_iva_bot привет 2"));
    assert.equal(await post("@friends_iva_bot привет 3"), null);
    assert.equal(getAccepted(), accepted + 2);
    assert.equal(sent.length, notices + 2);
    assert.match(sent[notices + 1], /лимит 2\/час/u);
    assert.equal(sent[notices + 1].includes("\n"), false);
  }
});

test("runTelegramInbound exempts owner DMs from both caps", async (t) => {
  const { sent, getAccepted, effects } = setupInbound(t);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(await runTelegramInbound(makeMessage(10, 10, `${"д".repeat(80)} ${i}`), effects));
  }
  assert.equal(getAccepted(), 4);
  assert.deepEqual(sent, []);
});

test("a sender has independent turn quotas in each group and in their guest DM", async (t) => {
  const { sent, getAccepted, effects, dataDir } = setupInbound(t);
  await setGuestStatus(dataDir, "202", "approved");
  for (const chat of [-100777, -100778, 202]) {
    const post = (n: number) => runTelegramInbound(makeMessage(202, chat, `@friends_iva_bot привет ${n}`), effects);
    assert.ok(await post(1), `first turn in ${chat}`);
    assert.ok(await post(2));
    assert.equal(await post(3), null);
    assert.match(sent.at(-1) ?? "", /лимит 2\/час/u);
  }
  assert.equal(getAccepted(), 6);
  assert.equal(sent.length, 3);
});
