/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import {
  REDACTED_SECRET_TOKEN,
  inboundSecretWarningNotice,
  scanAndRedactInboundSecrets,
} from "./inbound-secret-filter.ts";
import { noticeSender } from "./outbox.ts";
import { logPassiveGroupMessage } from "./telegram-group-passive.ts";
import {
  runTelegramInbound,
  type TelegramInboundEffects,
  type TelegramInboundMessage,
} from "./telegram-inbound.ts";
import { localStamp } from "./vault-daily.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));

function makeTestDirs(t: TestContext): {
  readonly root: string;
  readonly vault: string;
  readonly data: string;
} {
  const scratchBase = process.env.IVA_TEST_SCRATCH_DIR ?? (process.env.HOME === "/tmp" ? "/tmp/iva-test-scratch" : join(REPO_ROOT, ".scratch"));
  mkdirSync(scratchBase, { recursive: true });
  const root = mkdtempSync(join(scratchBase, "secret-filter-"));
  const vault = join(root, "vault");
  const data = join(root, "data");
  mkdirSync(vault, { recursive: true });
  mkdirSync(data, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, vault, data };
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
  const effects: TelegramInboundEffects = {
    botUsername: "hilbert_ai_bot",
    request: () => Promise.resolve({ body: { ok: true, result: {} } }),
    sendMessage: noticeSender((text) => {
      sent.push(text);
      return Promise.resolve();
    }),
    startTyping: () => Promise.resolve(),
    describeImage: () => Promise.resolve("image"),
    chatModelSeesImages: () => Promise.resolve(true),
    transcribe: () => Promise.resolve("voice"),
    onAccepted: () => Promise.resolve(),
    onAbandoned: () => Promise.resolve(),
    consumeCancelledMark: () => false,
  };
  return { sent, effects };
}

function makePrivateMessage(
  userId: number,
  text: string,
): TelegramInboundMessage {
  return {
    attachments: [],
    caption: "",
    chat: { id: String(userId), type: "private" },
    from: { id: String(userId), isBot: false, username: "dmitry" },
    messageId: "42",
    raw: {
      message_id: 42,
      chat: { id: userId, type: "private" },
      from: { id: userId, is_bot: false, username: "dmitry" },
      text,
    },
    text,
  };
}

test("scanAndRedactInboundSecrets detects and redacts Google, OpenAI/sk-, GitHub, Slack, Telegram, AWS, and PEM private keys", () => {
  const samples: Array<{
    readonly label: string;
    readonly secret: string;
    readonly expectedKind: string;
  }> = [
    {
      label: "Google API key",
      secret: "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz01234567",
      expectedKind: "google_api_key",
    },
    {
      label: "OpenAI sk- key",
      secret: "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456",
      expectedKind: "api_secret_key",
    },
    {
      label: "GitHub ghp_ token",
      secret: "ghp_1234567890abcdefABCDEF1234567890ab",
      expectedKind: "github_token",
    },
    {
      label: "Slack xoxb token",
      secret: "xoxb-123456789012-1234567890123-abcdefGHIJKL",
      expectedKind: "slack_token",
    },
    {
      label: "Telegram bot token",
      secret: "123456789:AAH_abcdefghijklmnopqrstuvwxyz12345",
      expectedKind: "telegram_bot_token",
    },
    {
      label: "PEM private key block",
      secret:
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtestkeybody\n-----END RSA PRIVATE KEY-----",
      expectedKind: "private_key",
    },
    {
      label: "Truncated PEM private key header",
      secret: "-----BEGIN PRIVATE KEY-----",
      expectedKind: "private_key",
    },
    {
      label: "AWS access key",
      secret: "AKIAIOSFODNN7EXAMPLE",
      expectedKind: "aws_access_key",
    },
  ];

  for (const sample of samples) {
    const input = `Привет, сохрани мой ключ ${sample.secret} пожалуйста`;
    const result = scanAndRedactInboundSecrets(input);
    assert.equal(result.detected, true, `should detect ${sample.label}`);
    assert.ok(
      result.kinds.includes(sample.expectedKind as never),
      `expected kind ${sample.expectedKind} for ${sample.label}, got ${result.kinds.join(",")}`,
    );
    assert.equal(result.redactedText.includes(sample.secret), false);
    assert.equal(result.redactedText.includes(REDACTED_SECRET_TOKEN), true);
  }
});

test("scanAndRedactInboundSecrets leaves benign messages, git SHAs, URLs, and short sk- words untouched", () => {
  const benignInputs = [
    "Привет! Как дела с проектом sk-learn и ML-моделью?",
    "Проверь коммит 3e89fff0123456789abcdef0123456789abcdef0 в репе",
    "Встреча в 14:30:00, ссылка https://t.me/channel/123456789",
    "Докажи лемму про ARO 1-closure envelope и softmax stability",
    "",
  ];
  for (const input of benignInputs) {
    const result = scanAndRedactInboundSecrets(input);
    assert.equal(result.detected, false, `false positive on: ${input}`);
    assert.equal(result.count, 0);
    assert.equal(result.redactedText, input);
  }
});

test("a secret-bearing text turn is abandoned, archived safely and warned about in Russian", async (t) => {
  const dirs = makeTestDirs(t);
  withEnv(t, {
    ASSISTANT_VAULT_DIR: dirs.vault,
    ASSISTANT_DATA_DIR: dirs.data,
    TELEGRAM_ALLOWED_USER_IDS: "777",
    TELEGRAM_ALLOWED_GROUP_IDS: "",
    AGENT_LANGUAGE: "ru",
  });

  const leakedGoogleKey = "AIzaSySecretKeyValueForTesting9988776655";
  const leakedTgToken = "987654321:AAH_FakeTelegramBotTokenSecret1234567";
  const { sent, effects } = makeHarness();

  const abandon = t.mock.fn(effects.onAbandoned);
  const turn = await runTelegramInbound(
    makePrivateMessage(
      777,
      `Вот мой ключ ${leakedGoogleKey} и бот ${leakedTgToken}`,
    ),
    { ...effects, onAbandoned: abandon },
  );

  assert.equal(turn, null, "even a context override leaves eve the original message");
  assert.equal(abandon.mock.callCount(), 1);

  // Verify daily file NEVER contains raw secrets!
  const dailyFile = join(dirs.vault, "daily", `${localStamp().date}.md`);
  const dailyContent = readFileSync(dailyFile, "utf8");
  assert.equal(dailyContent.includes(leakedGoogleKey), false);
  assert.equal(dailyContent.includes(leakedTgToken), false);
  assert.equal(dailyContent.includes(REDACTED_SECRET_TOKEN), true);

  // Verify concise Russian warning was sent to user
  assert.equal(sent.length, 1);
  assert.equal(sent[0], inboundSecretWarningNotice());
  assert.match(sent[0], /парол|токен|ключ/iu);
});

test("a secret in any command, rich, caption, buffered or batch text drops the entire turn", async (t) => {
  const dirs = makeTestDirs(t);
  withEnv(t, {
    ASSISTANT_VAULT_DIR: dirs.vault,
    ASSISTANT_DATA_DIR: dirs.data,
    TELEGRAM_ALLOWED_USER_IDS: "777",
  });
  const token = `ghp_${"x".repeat(36)}`;
  const clean = makePrivateMessage(777, "hello");
  const empty = makePrivateMessage(777, "");
  const messages = [
    ...["/task", "/tasks", "/digest"].map((cmd) => makePrivateMessage(777, `${cmd} ${token}`)),
    { ...empty, raw: { ...empty.raw, rich_message: { blocks: [{ type: "paragraph", text: token }] } } },
    { ...clean, caption: token, raw: { ...clean.raw, caption: token } },
    { ...clean, raw: { ...clean.raw, iva_buffered: [token] } },
    { ...clean, raw: { ...clean.raw, iva_parts: [clean.raw, { text: token }] } },
    { ...makePrivateMessage(777, token), raw: { iva_parts: [clean.raw, clean.raw] } },
  ];
  for (const message of messages) {
    const { sent, effects } = makeHarness();
    const abandon = t.mock.fn(effects.onAbandoned);
    assert.equal(await runTelegramInbound(message, { ...effects, onAbandoned: abandon }), null);
    assert.deepEqual(sent, [inboundSecretWarningNotice()]);
    assert.equal(abandon.mock.callCount(), 1);
  }
});

test("logPassiveGroupMessage redacts secrets before appending to daily log", (t) => {
  const dirs = makeTestDirs(t);
  withEnv(t, {
    ASSISTANT_VAULT_DIR: dirs.vault,
    ASSISTANT_DATA_DIR: dirs.data,
    TELEGRAM_ALLOWED_GROUP_IDS: "-100999",
    TELEGRAM_GROUP_PASSIVE_LOG: "1",
  });

  const leakedGhToken = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
  const res = logPassiveGroupMessage({
    chatType: "supergroup",
    chatId: "-100999",
    from: { id: 555, username: "vasya", isBot: false },
    text: `Пацаны вот токен ${leakedGhToken}`,
  });

  assert.equal(res.logged, true);
  if (res.logged) {
    assert.equal(res.text.includes(leakedGhToken), false);
    assert.equal(res.text.includes(REDACTED_SECRET_TOKEN), true);
    const dailyContent = readFileSync(res.path, "utf8");
    assert.equal(dailyContent.includes(leakedGhToken), false);
    assert.equal(dailyContent.includes(REDACTED_SECRET_TOKEN), true);
  }
});
