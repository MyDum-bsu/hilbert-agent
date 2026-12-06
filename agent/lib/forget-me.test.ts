/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { eraseUserMemory, parseForgetMeCommand } from "./forget-me.ts";
import { noticeSender } from "./outbox.ts";
import {
  runTelegramInbound,
  type TelegramInboundEffects,
  type TelegramInboundMessage,
} from "./telegram-inbound.ts";
import { resetDefaultUserRateLimiter } from "./user-rate-limit.ts";
import { resolveScopeVaultDir } from "./access-registry.ts";
import { authorizedDelivery, deliveryStamp } from "./scoped-prompt.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));

function makeTestVault(t: TestContext): {
  readonly root: string;
  readonly vault: string;
  readonly data: string;
} {
  const scratchBase = process.env.IVA_TEST_SCRATCH_DIR ?? (process.env.HOME === "/tmp" ? "/tmp/iva-test-scratch" : join(REPO_ROOT, ".scratch"));
  mkdirSync(scratchBase, { recursive: true });
  const root = mkdtempSync(join(scratchBase, "forget-me-"));
  const vault = join(root, "vault");
  const data = join(root, "data");
  mkdirSync(join(vault, "daily"), { recursive: true });
  mkdirSync(join(vault, "people"), { recursive: true });
  mkdirSync(join(vault, "users", "501"), { recursive: true });
  mkdirSync(join(vault, "users", "502"), { recursive: true });
  mkdirSync(join(vault, "users", "10"), { recursive: true });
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

test("parseForgetMeCommand recognizes bare, bot-addressed, and confirmed variants", () => {
  assert.deepEqual(parseForgetMeCommand("/forget_me"), { confirmed: false });
  assert.deepEqual(parseForgetMeCommand("/forget_me@hilbert_ai_bot"), {
    confirmed: false,
  });
  assert.deepEqual(parseForgetMeCommand("/forget_me confirm"), {
    confirmed: true,
  });
  assert.deepEqual(parseForgetMeCommand("/forget_me@hilbert_ai_bot CONFIRM"), {
    confirmed: true,
  });
  assert.deepEqual(parseForgetMeCommand("/forget_me подтверждаю"), {
    confirmed: true,
  });
  assert.equal(parseForgetMeCommand("/forget_me_not"), null);
  assert.equal(parseForgetMeCommand("hello /forget_me"), null);
});

test("eraseUserMemory erases only the requesting non-owner user's folder and ID-attributed daily entries, never shared person cards", (t) => {
  const { vault } = makeTestVault(t);
  withEnv(t, { AGENT_LANGUAGE: "ru" });

  writeFileSync(join(vault, "CORE.md"), "# Owner Core\n");
  writeFileSync(join(vault, "users", "501", "notes.md"), "alex private notes");
  writeFileSync(join(vault, "users", "502", "notes.md"), "bob private notes");
  writeFileSync(join(vault, "people", "friend-alex_dev.md"), "Alex profile");
  writeFileSync(join(vault, "people", "bob.md"), "Bob profile");
  writeFileSync(
    join(vault, "daily", "2026-12-03.md"),
    [
      "## 10:00 [group:@alex_dev#501]",
      "Моё сообщение от Алекса",
      "",
      "## 10:05 [group:@bob]",
      "Сообщение от Боба должно остаться",
      "",
      "## 10:10 [group:user:501]",
      "Второе сообщение Алекса по userId",
      "",
    ].join("\n"),
  );

  const res = eraseUserMemory({
    userId: "501",
    username: "alex_dev",
    isOwner: false,
    confirmed: false,
    vaultDir: vault,
  });

  assert.equal(res.status, "erased");
  if (res.status === "erased") {
    assert.equal(res.removedUserDir, true);
    assert.deepEqual(res.removedPeopleFiles, []);
    assert.deepEqual(res.scrubbedDailyFiles, ["2026-12-03.md"]);
    assert.equal(res.scrubbedDailyEntries, 2);
  }

  // User 501 artifacts are gone
  assert.equal(existsSync(join(vault, "users", "501")), false);
  assert.equal(existsSync(join(vault, "people", "friend-alex_dev.md")), true);

  // Other users' data and owner CORE.md remain untouched
  assert.equal(existsSync(join(vault, "CORE.md")), true);
  assert.equal(existsSync(join(vault, "users", "502", "notes.md")), true);
  assert.equal(existsSync(join(vault, "people", "bob.md")), true);

  const dailyAfter = readFileSync(
    join(vault, "daily", "2026-12-03.md"),
    "utf8",
  );
  assert.equal(dailyAfter.includes("Алекса"), false);
  assert.equal(dailyAfter.includes("Сообщение от Боба должно остаться"), true);
});

test("eraseUserMemory protects owner personal vault unless explicitly confirmed and rejects unsafe IDs", (t) => {
  const { vault } = makeTestVault(t);
  withEnv(t, { AGENT_LANGUAGE: "ru" });

  writeFileSync(join(vault, "CORE.md"), "# Owner Core\n");
  writeFileSync(join(vault, "PERSONA.md"), "# Hilbert Persona\n");
  writeFileSync(join(vault, "users", "10", "scratch.md"), "owner user dir");
  writeFileSync(
    join(vault, "daily", "2026-12-03.md"),
    "## 09:00 [user:10]\nСекретная заметка владельца\n\n## 09:05 [group:@bob]\nРеплика Боба\n\n## 09:10 [text]\nUnattributed entry\n",
  );

  // Path traversal attempt is rejected
  const bad = eraseUserMemory({
    userId: "../10",
    isOwner: false,
    confirmed: true,
    vaultDir: vault,
  });
  assert.equal(bad.status, "invalid_user");
  assert.equal(existsSync(join(vault, "users", "10", "scratch.md")), true);

  // Owner without confirm: nothing deleted!
  const unconfirmed = eraseUserMemory({
    userId: "10",
    username: "dmitry",
    isOwner: true,
    confirmed: false,
    vaultDir: vault,
  });
  assert.equal(unconfirmed.status, "confirmation_required");
  assert.match(unconfirmed.notice, /\/forget_me confirm/u);
  assert.equal(existsSync(join(vault, "users", "10", "scratch.md")), true);
  assert.match(
    readFileSync(join(vault, "daily", "2026-12-03.md"), "utf8"),
    /Секретная заметка владельца/u,
  );

  // Owner with confirm: scrubs owner daily + user dir, keeps CORE.md, PERSONA.md, and others
  const confirmed = eraseUserMemory({
    userId: "10",
    username: "dmitry",
    isOwner: true,
    confirmed: true,
    vaultDir: vault,
  });
  assert.equal(confirmed.status, "erased");
  if (confirmed.status === "erased") {
    assert.equal(confirmed.removedUserDir, true);
    assert.equal(confirmed.scrubbedDailyEntries, 1);
  }
  assert.equal(existsSync(join(vault, "CORE.md")), true);
  assert.equal(existsSync(join(vault, "PERSONA.md")), true);
  assert.equal(existsSync(join(vault, "users", "10")), false);
  const dailyAfter = readFileSync(
    join(vault, "daily", "2026-12-03.md"),
    "utf8",
  );
  assert.equal(dailyAfter.includes("Секретная заметка владельца"), false);
  assert.equal(dailyAfter.includes("Реплика Боба"), true);
  assert.equal(dailyAfter.includes("Unattributed entry"), true);
});

test("runTelegramInbound refuses /forget_me without erasing data when the sender is rate-limited", async (t) => {
  const { vault, data } = makeTestVault(t);
  resetDefaultUserRateLimiter();
  t.after(() => resetDefaultUserRateLimiter());

  withEnv(t, {
    ASSISTANT_VAULT_DIR: vault,
    ASSISTANT_DATA_DIR: data,
    TELEGRAM_ALLOWED_USER_IDS: "10",
    TELEGRAM_ALLOWED_GROUP_IDS: "-100777",
    IVA_EXTERNAL_MAX_TURNS_PER_HOUR: "1",
    AGENT_LANGUAGE: "ru",
  });

  writeFileSync(join(vault, "people", "alex_dev.md"), "Alex");
  writeFileSync(
    join(vault, "daily", "2026-12-03.md"),
    "## 11:00 [group:@alex_dev]\nПривет пацаны\n",
  );

  const { sent, getAccepted, effects } = makeHarness();

  const makeGroupMsg = (text: string): TelegramInboundMessage => ({
    attachments: [],
    caption: "",
    chat: { id: "-100777", type: "supergroup", title: "Пацаны" },
    from: { id: "501", isBot: false, username: "alex_dev" },
    messageId: "77",
    raw: {
      message_id: 77,
      chat: { id: -100777, type: "supergroup", title: "Пацаны" },
      from: { id: 501, is_bot: false, username: "alex_dev" },
      text,
    },
    text,
  });

  // Exhaust user 501's 1 turn/hour quota first
  const turn1 = await runTelegramInbound(
    makeGroupMsg("@friends_iva_bot привет"),
    effects,
  );
  assert.ok(turn1 !== null);
  assert.equal(getAccepted(), 1);

  // The rate-limit decision must precede any erasure I/O.
  const forgetTurn = await runTelegramInbound(
    makeGroupMsg("/forget_me@friends_iva_bot"),
    effects,
  );
  assert.equal(forgetTurn, null);
  assert.equal(getAccepted(), 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Слишком много запросов|Too many requests/iu);
  assert.equal(existsSync(join(vault, "people", "alex_dev.md")), true);
  assert.equal(existsSync(join(vault, "users", "501")), true);
});


test("eraseUserMemory removes every observation log generation in the scope vault", (t) => {
  const { vault } = makeTestVault(t);
  for (const name of [
    "observations.jsonl",
    "observations.jsonl.1",
    "observations.jsonl.2",
  ]) {
    writeFileSync(join(vault, name), "{\"memory\":true}\n", { mode: 0o600 });
  }
  const res = eraseUserMemory({
    userId: "501",
    isOwner: false,
    confirmed: false,
    vaultDir: vault,
  });
  assert.equal(res.status, "erased");
  for (const name of [
    "observations.jsonl",
    "observations.jsonl.1",
    "observations.jsonl.2",
  ]) {
    assert.equal(existsSync(join(vault, name)), false, `${name} survived`);
  }
});

test("/forget_me clears the scoped in-memory turn cache for the same scope vault", async (t) => {
  const { vault, data } = makeTestVault(t);
  resetDefaultUserRateLimiter();
  t.after(() => resetDefaultUserRateLimiter());
  withEnv(t, {
    ASSISTANT_VAULT_DIR: vault,
    ASSISTANT_DATA_DIR: data,
    TELEGRAM_ALLOWED_USER_IDS: "10",
    TELEGRAM_ALLOWED_GROUP_IDS: "-100777",
    AGENT_LANGUAGE: "en",
  });
  const scopeId = "group--100777";
  const scopeVault = resolveScopeVaultDir(vault, scopeId);
  mkdirSync(scopeVault, { recursive: true, mode: 0o700 });

  const userText = (text: string) => ({
    role: "user" as const,
    content: [{ type: "text" as const, text }],
  });
  const first = "first scoped memory marker";
  const second = "second scoped memory marker";
  authorizedDelivery([userText(first)], deliveryStamp([first], scopeId));
  const seeded = authorizedDelivery(
    [
      userText(first),
      {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "scoped reply" }],
      },
      userText(second),
    ],
    deliveryStamp([second], scopeId),
  );
  assert.ok(JSON.stringify(seeded).includes(first), "test setup did not seed scoped memory");

  const text = "/forget_me";
  const forgetMessage: TelegramInboundMessage = {
    attachments: [],
    caption: "",
    chat: { id: "-100777", type: "supergroup", title: "Scoped group" },
    from: { id: "501", isBot: false, username: "alex_dev" },
    messageId: "78",
    raw: {
      message_id: 78,
      chat: { id: -100777, type: "supergroup", title: "Scoped group" },
      from: { id: 501, is_bot: false, username: "alex_dev" },
      text,
    },
    text,
  };
  const result = await runTelegramInbound(forgetMessage, makeHarness().effects);
  assert.equal(result, null);

  const third = "third scoped memory marker";
  const after = authorizedDelivery(
    [
      userText(second),
      {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "later reply" }],
      },
      userText(third),
    ],
    deliveryStamp([third], scopeId),
  );
  assert.ok(!JSON.stringify(after).includes(first), "forgotten scoped memory was rendered again");
});
