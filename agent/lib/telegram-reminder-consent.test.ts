import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";
import "../../scripts/lib/ts-esm-hooks.ts";
import type { TelegramInboundEffects } from "./telegram-inbound.ts";

const guest = "73";
const owner = "42";
const root = tempDir("iva-reminder-consent-");
const vault = join(root, "vault");
const scope = `dm-${guest}`;
const scopeVault = join(root, "scopes", scope);
mkdirSync(vault);
mkdirSync(scopeVault, { recursive: true });
Object.assign(process.env, {
  MODEL_PROVIDER: "antigravity",
  ASSISTANT_DATA_DIR: root,
  ASSISTANT_VAULT_DIR: vault,
  TELEGRAM_ALLOWED_USER_IDS: owner,
  IVA_LANDLOCK_SANDBOX: "1",
  ANTIGRAVITY_PERMISSIONS: "sandbox",
});
const { runTelegramInbound } = await import("./telegram-inbound.ts");
const { noticeSender } = await import("./outbox.ts");

const { default: remind } = await import("../tools/remind.ts");
const store = await import("./reminder-store.ts");

beforeEach((t) => {
  assert.ok("mock" in t); // This hook only wraps tests, not suites.
  const dataDir = tempDir("iva-consent-turn-");
  writeFileSync(
    join(dataDir, "access-registry.json"),
    JSON.stringify({
      guests: { [guest]: { status: "approved" } },
      groups: {},
      invites: {},
    }),
    { mode: 0o600 },
  );
  t.mock.property(process, "env", {
    ...process.env,
    ASSISTANT_DATA_DIR: dataDir,
  });
  delete process.env.IVA_REMINDER_REQUESTED;
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("consent checks must not use the network"),
  );
});

const noop = () => Promise.resolve();
const noMedia = () => assert.fail("a text DM must not invoke media processing");
const effects: TelegramInboundEffects = {
  request: noMedia,
  describeImage: noMedia,
  transcribe: noMedia,
  chatModelSeesImages: noMedia,
  sendMessage: noticeSender(noop),
  startTyping: noop,
  onAccepted: noop,
  onAbandoned: noop,
  consumeCancelledMark: () => false,
};

const english = "Remind me in 30 minutes to call the clinic.";
const cases = [
  ["direct EN", english, {}, true],
  [
    "direct RU",
    "Напомни мне через 30 минут позвонить в поликлинику.",
    {},
    true,
  ],
  ["plan, not a request", "I'm calling the clinic in 30 minutes.", {}, false],
  ["negation", "Don't remind me to call the clinic.", {}, false],
  [
    "forward of the same EN request",
    english,
    {
      forward_origin: {
        type: "hidden_user",
        sender_user_name: "Friend",
        date: 1700000000,
      },
    },
    false,
  ],
  [
    "request only in reply context",
    "Thanks!",
    { reply_to_message: { message_id: 1, text: english } },
    false,
  ],
  [
    "untrusted claim in raw message",
    "How are you?",
    { iva_reminder_requested: "true" },
    false,
  ],
] as const;
for (const [label, text, extra, expected] of cases) {
  void test(`Telegram guest claim: ${label}`, async () => {
    const turn = await runTelegramInbound(
      {
        messageId: "2",
        chat: { id: guest, type: "private" },
        from: { id: guest, isBot: false },
        attachments: [],
        caption: "",
        text,
        raw: {
          message_id: 2,
          chat: { id: Number(guest), type: "private" },
          from: { id: Number(guest), is_bot: false },
          text,
          ...extra,
        },
      },
      effects,
    );
    assert.ok(
      turn?.auth,
      "approved non-owner DM should produce an authenticated turn",
    );
    assert.equal(turn.auth.authenticator, "telegram-webhook");
    assert.equal(turn.auth.attributes.iva_role, "guest_dm");
    assert.equal(
      turn.auth.attributes.iva_reminder_requested === "true",
      expected,
    );

    if (text === english) {
      const result = await execute(turn.auth, add);
      assert.equal(result.ok, expected);
      assert.deepEqual(
        (await store.list()).map((r) => [r.chat?.id, r.text]),
        expected ? [[guest, add.text]] : [],
      );
    }
  });
}

function actor(claim?: string) {
  return {
    authenticator: "telegram-webhook",
    attributes: {
      iva_role: "guest_dm",
      iva_scope_id: scope,
      iva_scope_vault: scopeVault,
      iva_scope_epoch: "0",
      user_id: guest,
      chat_id: guest,
      chat_type: "private",
      ...(claim === undefined ? {} : { iva_reminder_requested: claim }),
    },
  };
}

const add = {
  action: "add",
  content: "text",
  text: "Review design",
  at: "in 30m",
} as const;
type Input = Parameters<typeof remind.execute>[0];
function execute(current: unknown, input: Input, initiator: unknown = current) {
  const ctx = {
    abortSignal: new AbortController().signal,
    session: { auth: { current, initiator } },
  };
  return remind.execute(input, ctx as Parameters<typeof remind.execute>[1]);
}

void test("neither a stale initiator nor a model-supplied flag grants new consent", async () => {
  process.env.IVA_REMINDER_REQUESTED = "1";
  const forged = {
    ...add,
    iva_reminder_requested: "true",
    IVA_REMINDER_REQUESTED: "1",
  };
  for (const who of [
    actor("false"),
    actor(),
    null,
    {
      ...actor("true"),
      attributes: { ...actor("true").attributes, chat_id: owner },
    },
  ]) {
    assert.equal((await execute(who, forged, actor("true"))).ok, false);
  }
  assert.equal(
    (await execute(actor("true"), { ...add, content: "task" })).ok,
    false,
  );
  assert.deepEqual(await store.list(), []);
});

void test("a guest can list and remove only their own text reminders after explicit consent", async () => {
  const own = await execute(actor("true"), add);
  assert.ok(own.ok);
  const ownerActor = {
    authenticator: "telegram-webhook",
    attributes: {
      iva_role: "owner",
      iva_scope_id: "owner",
      iva_scope_vault: vault,
      iva_scope_epoch: "0",
      user_id: owner,
      chat_id: owner,
      chat_type: "private",
    },
  };
  assert.ok((await execute(ownerActor, { ...add, text: "owner-only" })).ok);
  const rows = await store.list();
  assert.equal(rows.length, 2);
  const other = rows.find((r) => r.chat?.id === owner)!;
  const personal = rows.find((r) => r.chat?.id === guest)!;
  const view = await execute(actor(), { action: "list" });
  assert.ok(view.ok && "reminders" in view);
  assert.deepEqual(
    view.reminders.map((r) => r.id),
    [personal.id],
  );
  assert.equal(
    (await execute(actor(), { action: "remove", id: other.id })).ok,
    false,
  );
  assert.ok((await execute(actor(), { action: "remove", id: personal.id })).ok);
  assert.deepEqual(
    (await store.list()).map((r) => r.id),
    [other.id],
  );
});
