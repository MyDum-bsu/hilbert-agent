process.env.IVA_LANDLOCK_SANDBOX = "1";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, beforeEach, type TestContext } from "node:test";
import type { TelegramQueueUpdate } from "../lib/telegram-queue.ts";

const root = await mkdtemp(join(tmpdir(), "iva-poller-access-"));
const dataDir = join(root, "data");
const ownerVault = join(root, "vault");
const owner = 42;
const knownGroup = -1007001;
const username = "access_fixture_bot";
Object.assign(process.env, {
  HOME: root,
  ASSISTANT_DATA_DIR: dataDir,
  ASSISTANT_VAULT_DIR: ownerVault,
  AGENT_LANGUAGE: "en",
  TELEGRAM_ALLOWED_USER_IDS: String(owner),
  TELEGRAM_DIGEST_CHAT_ID: String(owner),
  TELEGRAM_ALLOWED_GROUP_IDS: String(knownGroup),
  TELEGRAM_BOT_USERNAME: `@${username}`,
  TELEGRAM_BOT_TOKEN: "990:fixture",
  TELEGRAM_WEBHOOK_SECRET_TOKEN: "fixture",
});
const { processTelegramUpdate, routeMessageUpdate, main } =
  await import("./main.ts");
const { admitTelegramUpdate } = await import("./inbox.ts");
const { handleControl } = await import("./control.ts");
const { deliver } = await import("./deliver.ts");
const { setGuestStatus } = await import("#lib/access-registry.ts");
const { shouldQueueBusyUpdate, parseTelegramUpdates } =
  await import("../lib/telegram-queue.ts");
const { acquireTelegramProcessLock } = await import("./process-lock.ts");

beforeEach(async () => {
  await rm(dataDir, { force: true, recursive: true });
  await mkdir(join(dataDir, "trace"), { recursive: true });
  process.env.TELEGRAM_ALLOWED_GROUP_IDS = "";
});
after(() => rm(root, { force: true, recursive: true }));

let seq = 0;
function message(uid: number, text: string, chat = uid): TelegramQueueUpdate {
  return {
    update_id: ++seq,
    message: {
      message_id: seq,
      date: 1700000000,
      text,
      from: { id: uid, is_bot: false, first_name: `User${uid}` },
      chat:
        chat < 0
          ? { id: chat, type: "supergroup", title: `Room${-chat}` }
          : { id: chat, type: "private" },
    },
  };
}
function tap(data: string, uid = owner, chat = uid): TelegramQueueUpdate {
  const card = message(uid, "Access", chat);
  return {
    update_id: card.update_id,
    callback_query: {
      id: `tap-${seq}`,
      from: { id: uid },
      data,
      message: card.message,
    },
  };
}

type Button = { text: string; callback_data?: string };
type Body = {
  chat_id?: number | string;
  text?: string;
  reply_markup?: { inline_keyboard: Button[][] };
};
function bridge(t: TestContext) {
  const calls: Body[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    const body = JSON.parse(
      typeof init.body === "string" ? init.body : "",
    ) as Body;
    calls.push(body);
    return Promise.resolve(
      Response.json({
        ok: true,
        result: url.endsWith("/getMe")
          ? { id: 990, username, is_bot: true }
          : { message_id: calls.length },
      }),
    );
  });
  return async (update: TelegramQueueUpdate) => {
    calls.length = 0;
    const inbox: number[] = [];
    const result = await processTelegramUpdate(update, update.update_id, {
      admitImpl: (item) =>
        admitTelegramUpdate(item, {
          enqueueImpl: (_key, admitted) => {
            inbox.push(admitted.update_id);
            return Promise.resolve();
          },
        }),
      saveOffsetImpl: async () => {},
      logImpl: () => {},
    });
    assert.equal(result.ingressBlocked, false);
    const responses = calls.slice();
    return {
      inbox,
      to: (id: number) =>
        responses.filter((c) => String(c.chat_id) === String(id)),
    };
  };
}
function action(cards: Body[], label: RegExp): string {
  const buttons = cards.flatMap(
    (c) => c.reply_markup?.inline_keyboard.flat() ?? [],
  );
  const data = buttons.find((b) => label.test(b.text))?.callback_data;
  assert.ok(
    data && data.startsWith("acc:"),
    `expected an access button matching ${label}`,
  );
  return data;
}
async function admission(update: TelegramQueueUpdate) {
  return admitTelegramUpdate(update, { enqueueImpl: async () => {} });
}
function busy(update: TelegramQueueUpdate) {
  return shouldQueueBusyUpdate(update, {
    allowedUserIds: new Set([String(owner)]),
    botUsername: username,
  });
}
async function assertAccess(uid: number, allowed: boolean, chat = uid) {
  const update = message(
    uid,
    chat === uid ? "hello" : "Hilbert, are you there?",
    chat,
  );
  assert.equal(
    await admission(update),
    allowed ? "owned" : "terminal-drop",
    "fresh durable inbox policy",
  );
  const queued = await routeMessageUpdate(update, {
    turnPolicyImpl: () => "queue",
    runningImpl: () => true,
    loadQueueImpl: () => ({ version: 1, queues: {} }),
    deliverImpl: () => assert.fail("a busy chat must not bypass its queue"),
    enqueueImpl: () => ({ count: 1 }),
    acknowledgeImpl: () => {},
    logImpl: () => {},
    traceQueuedImpl: () => {},
  });
  assert.equal(queued === "queued", allowed, "fresh busy queue policy");
}

void test("owner invite deep link is redeemable once; welcome, vault and revoke take effect immediately", async (t) => {
  const send = bridge(t);
  const guest = 71;
  const invite = await send(message(owner, "/invite Workshop"));
  const token = /https:\/\/t\.me\/access_fixture_bot\?start=([\w-]+)/u.exec(
    JSON.stringify(invite.to(owner)),
  )?.[1];
  assert.ok(token, "owner /invite must send a Telegram start deep link");
  assert.deepEqual(invite.inbox, []);
  const claimed = await send(message(guest, `/start ${token}`));
  assert.deepEqual(claimed.inbox, []);
  assert.ok(claimed.to(guest).length, "redeeming guest receives a welcome");
  const revoke = action(claimed.to(owner), /revoke|remove/i);
  assert.ok(
    (
      await stat(join(dirname(ownerVault), "scopes", `dm-${guest}`))
    ).isDirectory(),
    "redeeming creates the guest's own vault",
  );
  await assertAccess(guest, true);
  await send(message(72, `/start ${token}`));
  await assertAccess(72, false);
  await send(tap(revoke));
  await assertAccess(guest, false);
});

for (const [target, id] of [
  ["guest", 73],
  ["group", -1008001],
] as const) {
  void test(`exact access callback data for a ${target}`, async (t) => {
    const send = bridge(t);
    const request =
      target === "guest"
        ? message(id, "hello")
        : message(75, `@${username} hello`, id);
    const cards = (await send(request)).to(owner);
    assert.equal(
      action(cards, /approve|allow/i),
      `acc:approve_${target}:${id}`,
    );
    assert.equal(action(cards, /deny|reject/i), `acc:deny_${target}:${id}`);
    const approved = await send(tap(`acc:approve_${target}:${id}`));
    assert.equal(
      action(approved.to(owner), /revoke|remove/i),
      `acc:revoke_${target}:${id}`,
    );
  });
}

for (const decision of ["approve", "deny"] as const) {
  void test(`pending DM is notified once; owner can ${decision} from live /access`, async (t) => {
    const send = bridge(t);
    const uid = decision === "approve" ? 73 : 74;
    const first = await send(message(uid, "hello"));
    assert.deepEqual(first.inbox, []);
    assert.equal(first.to(uid).length, 1, "first DM gets a pending notice");
    action(first.to(owner), /approve|allow/i);
    action(first.to(owner), /deny|reject/i);
    const repeat = await send(message(uid, "hello again"));
    assert.deepEqual(repeat.to(uid), []);
    assert.deepEqual(repeat.to(owner), []);
    const summary = await send(message(owner, "/access"));
    const cards = summary.to(owner);
    assert.match(JSON.stringify(cards), new RegExp(String(uid)));
    const button = action(
      cards,
      decision === "approve" ? /approve|allow/i : /deny|reject/i,
    );
    await send(tap(button, uid));
    await send(tap(button, owner, knownGroup));
    await assertAccess(uid, false);
    await send(tap(button));
    await assertAccess(uid, decision === "approve");
    const afterDecision = await send(message(owner, "/access"));
    const remaining = afterDecision
      .to(owner)
      .flatMap((c) => c.reply_markup?.inline_keyboard.flat() ?? []);
    assert.ok(
      !remaining.some((b) => b.callback_data === button),
      "decided request no longer appears as pending",
    );
    if (decision === "approve") {
      for (const command of ["/invite backdoor", "/access"]) {
        const forbidden = await send(message(uid, command));
        assert.deepEqual(forbidden.inbox, []);
        assert.doesNotMatch(
          JSON.stringify(forbidden.to(uid)),
          /\?start=|acc:/u,
        );
      }
      await send(tap(action(afterDecision.to(owner), /revoke|remove/i)));
      await assertAccess(uid, false);
    }
  });
}

for (const trigger of ["mention", "my_chat_member"] as const) {
  void test(`unknown group ${trigger} requests owner approval without posting to the group`, async (t) => {
    const send = bridge(t);
    const gid = trigger === "mention" ? -1008001 : -1008002;
    const member = 75;
    const quiet = await send(message(member, "ordinary chatter", gid));
    assert.deepEqual(quiet.inbox, []);
    assert.deepEqual(quiet.to(owner), []);
    assert.deepEqual(quiet.to(gid), []);
    const update = message(member, `@${username} hello`, gid);
    if (trigger === "my_chat_member") {
      const bot = { id: 990, is_bot: true, first_name: "Hilbert", username };
      update.my_chat_member = {
        chat: update.message?.chat,
        from: update.message?.from,
        date: 1700000000,
        old_chat_member: { status: "left", user: bot },
        new_chat_member: { status: "member", user: bot },
      };
      delete update.message;
    }
    const parsed = parseTelegramUpdates([update]);
    const item = parsed?.[0];
    assert.ok(
      item && "update" in item,
      "Bot API update must survive ingress parsing",
    );
    const requested = await send(item.update);
    assert.deepEqual(requested.to(gid), []);
    assert.deepEqual(requested.inbox, []);
    const approve = action(requested.to(owner), /approve|allow/i);
    const again = await send(message(member, `@${username} please`, gid));
    assert.deepEqual(again.to(owner), []);
    assert.deepEqual(again.to(gid), []);
    await send(tap(approve));
    await assertAccess(member, true, gid);
    const summary = await send(message(owner, "/access"));
    await send(tap(action(summary.to(owner), /revoke|remove/i)));
    await assertAccess(member, false, gid);
  });
}

for (const gate of ["inbox", "busy queue"] as const) {
  void test(`${gate} accepts direct name addresses but not ordinary group chatter`, async () => {
    process.env.TELEGRAM_ALLOWED_GROUP_IDS = String(knownGroup);
    for (const [text, expected] of [
      [`@${username} hello`, true],
      ["Hilbertian methods", false],
      ["Hilbert is here", false],
      ["They asked Hilbert, not me", false],
      ["Гильберт уже здесь", false],
      ["Спроси у гильберта", false],
      ["Hilbert, are you there?", true],
      ["Гильберт, ты здесь?", true],
    ] as const) {
      const update = message(76, text, knownGroup);
      const allowed =
        gate === "inbox" ? (await admission(update)) === "owned" : busy(update);
      assert.equal(allowed, expected, text);
    }
  });
}

void test("third-person name chatter neither requests access nor posts in the group", async (t) => {
  const send = bridge(t);
  for (const allowed of ["", String(knownGroup)]) {
    process.env.TELEGRAM_ALLOWED_GROUP_IDS = allowed;
    const chatter = await send(
      message(76, "They asked Hilbert, not me", knownGroup),
    );
    assert.deepEqual(chatter.inbox, []);
    assert.deepEqual(chatter.to(owner), []);
    assert.deepEqual(chatter.to(knownGroup), []);
  }
});

void test("an incomplete membership event is rejected by ingress validation", () => {
  const item = parseTelegramUpdates([
    { update_id: 204, my_chat_member: { chat: { id: 1 } } },
  ])?.[0];
  assert.ok(item && "skipped" in item);
});

void test("even an owner admin command cannot post a usage report to an unapproved group", async (t) => {
  const send = bridge(t);
  const gid = -1009001;
  const result = await send(message(owner, "/usage", gid));
  assert.deepEqual(result.to(gid), [], "unapproved groups stay silent");
  assert.deepEqual(result.inbox, []);
});

void test("owner callbacks from group messages cannot enter the durable inbox", async () => {
  assert.equal(
    await admission(tap("iva_unknown:button", owner, knownGroup)),
    "terminal-drop",
  );
});

void test("unknown acc:* callbacks in the owner's DM never become model input", async (t) => {
  assert.deepEqual((await bridge(t)(tap("acc:obsolete:99"))).inbox, []);
});

void test("direct control never dispatches a guest or a group admin action", async (t) => {
  await setGuestStatus(dataDir, "71", "approved");
  process.env.TELEGRAM_ALLOWED_GROUP_IDS = String(knownGroup);
  const fetch = t.mock.method(globalThis, "fetch", () =>
    assert.fail("unexpected API call"),
  );
  for (const update of [
    message(71, "/usage"),
    message(owner, "/usage", knownGroup),
    message(owner, "/invite", 71),
    tap("iva_menu:r:o", 71),
    tap("iva_update:do", owner, knownGroup),
    tap("acc:approve_guest:71", owner, 71),
  ])
    assert.equal(await handleControl(update), true);
  assert.equal(fetch.mock.callCount(), 0);
});

void test("a matching owner DM still reaches the legacy command and button handlers", async () => {
  const replies: number[] = [];
  assert.equal(
    await handleControl(message(owner, "/start"), {
      replyImpl: (id) => {
        replies.push(id!);
        return Promise.resolve({ message_id: 1 });
      },
    }),
    true,
  );
  assert.deepEqual(replies, [owner]);
  const button = tap("ordinary choice");
  assert.equal(
    await handleControl(button, {
      ackImpl: () => Promise.resolve({ ok: true }),
    }),
    false,
  );
  assert.equal(button.callback_query, undefined);
  assert.equal(await admission(button), "owned");
});

void test("retrying an invite sends the same configured deep link, without minting another", async (t) => {
  const links: string[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    assert.ok(
      url.endsWith("/sendMessage"),
      "configured username does not require getMe",
    );
    links.push(
      (JSON.parse(typeof init.body === "string" ? init.body : "") as Body)
        .text!,
    );
    return Response.json({ ok: links.length > 1 });
  });
  const invite = message(owner, "/invite");
  const process = () =>
    processTelegramUpdate(invite, invite.update_id, {
      admitImpl: () => assert.fail("invite is never model input"),
      saveOffsetImpl: async () => {},
    });
  assert.equal((await process()).ingressBlocked, true);
  assert.equal((await process()).ingressBlocked, false);
  assert.equal(links.length, 2);
  assert.match(links[0], /https:\/\/t\.me\/access_fixture_bot\?start=inv_\w+/u);
  assert.equal(links[0], links[1]);
});

void test("an approval retry resumes the failed welcome without sending a second owner card", async (t) => {
  const uid = 71;
  const chats: string[] = [];
  let failWelcome = false;
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    if (!url.endsWith("/sendMessage")) return Response.json({ ok: true });
    const body = JSON.parse(
      typeof init.body === "string" ? init.body : "",
    ) as Body;
    chats.push(String(body.chat_id));
    return Response.json({
      ok: !(failWelcome && String(body.chat_id) === String(uid)),
    });
  });
  await handleControl(message(uid, "hello"));
  chats.length = 0;
  const approve = tap(`acc:approve_guest:${uid}`);
  failWelcome = true;
  await assert.rejects(handleControl(approve), /not delivered/u);
  failWelcome = false;
  assert.equal(await handleControl(approve), true);
  assert.deepEqual(chats, [String(owner), String(uid), String(uid)]);
  assert.equal(await handleControl(tap(`acc:approve_guest:${uid}`)), true);
  assert.equal(chats.length, 3, "an obsolete pending card has no effect");
});

void test("delivery rechecks the grant between HTTP attempts and discards queued access taps", async (t) => {
  const uid = 71;
  await setGuestStatus(dataDir, String(uid), "approved");
  const post = t.mock.method(globalThis, "fetch", async () => {
    await setGuestStatus(dataDir, String(uid), "revoked");
    return new Response(null, { status: 503 });
  });
  assert.equal(
    await deliver(message(uid, "hello"), { boundedAttempts: 2 }),
    "handled",
  );
  assert.equal(await deliver(tap("acc:approve_guest:71")), "handled");
  assert.equal(await admission(tap("acc:approve_guest:71")), "terminal-drop");
  assert.equal(post.mock.callCount(), 1);
  await assertAccess(uid, false);
});

void test("the long poll explicitly subscribes to my_chat_member", async (t) => {
  const lease = await acquireTelegramProcessLock({
    testGuard: {
      identity: `access-${process.pid}`,
      directory: join(root, "guard"),
    },
  });
  t.after(() => lease.close());
  let subscribed: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(typeof init.body === "string" ? init.body : "") as {
      timeout?: number;
      allowed_updates?: string[];
    };
    if (url.endsWith("/getUpdates") && Number(body.timeout) > 0) {
      subscribed = body.allowed_updates ?? [];
      // End the loop at its next lease check after observing the real poll request.
      await lease.close();
    }
    return Response.json({ ok: true, result: [] });
  });
  await assert.rejects(
    main({ acquireProcessLockImpl: () => Promise.resolve(lease) }),
    /active process lease/u,
  );
  assert.ok(
    subscribed.includes("my_chat_member"),
    `subscribed: ${subscribed.join(", ")}`,
  );
});
