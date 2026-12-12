process.env.IVA_LANDLOCK_SANDBOX = "1";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach, type TestContext } from "node:test";
import {
  readAccessRegistry,
  recordPendingGuest,
} from "#lib/access-registry.ts";
import type { TelegramQueueUpdate } from "../lib/telegram-queue.ts";

const root = await mkdtemp(join(tmpdir(), "access-notice-replay-"));
const dir = join(root, "data");
const receipt = join(dir, "access-notice-990.json");
Object.assign(process.env, {
  HOME: root,
  AGENT_LANGUAGE: "en",
  ASSISTANT_DATA_DIR: dir,
  ASSISTANT_VAULT_DIR: join(root, "vault"),
  TELEGRAM_BOT_TOKEN: "990:fixture",
  TELEGRAM_BOT_USERNAME: "fixture_bot",
  TELEGRAM_ALLOWED_USER_IDS: "42",
  TELEGRAM_DIGEST_CHAT_ID: "42",
});
beforeEach(() => rm(dir, { force: true, recursive: true }));
after(() => rm(root, { force: true, recursive: true }));

let generation = 0;
async function restart() {
  const mod = (await import(
    `./access-control.ts?restart=${++generation}`
  )) as typeof import("./access-control.ts");
  return {
    ingress: mod.accessIngress,
    invite: () => mod.handleOwnerAccessCommand(10, "42", "/invite"),
  };
}
function dm(update_id: number, uid: number, text: string): TelegramQueueUpdate {
  return {
    update_id,
    message: { chat: { id: uid, type: "private" }, from: { id: uid }, text },
  };
}
function telegram(t: TestContext, rejectAttempt: number) {
  const sends: { chat_id: string; text: string }[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    if (url.endsWith("/answerCallbackQuery"))
      return Response.json({ ok: true });
    assert.ok(url.endsWith("/sendMessage"));
    sends.push(
      JSON.parse(
        typeof init.body === "string" ? init.body : "",
      ) as (typeof sends)[number],
    );
    return Response.json({ ok: sends.length !== rejectAttempt });
  });
  return sends;
}

void test("restart resends the same invite and a completed replay is silent", async (t) => {
  const sends = telegram(t, 1);
  await assert.rejects((await restart()).invite(), /not delivered/u);
  await (await restart()).invite();
  assert.deepEqual(sends[1], sends[0]);
  assert.equal(Object.keys(readAccessRegistry(dir).invites).length, 1);
  await (await restart()).invite();
  assert.equal(sends.length, 2);
  assert.equal((await stat(receipt)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(receipt, "utf8"), /inv_/u);
});

void test("restart after approval retries only the rejected welcome", async (t) => {
  await recordPendingGuest(dir, "71", "Guest");
  const update: TelegramQueueUpdate = {
    update_id: 11,
    callback_query: {
      id: "tap",
      from: { id: 42 },
      data: "acc:approve_guest:71",
      message: dm(1, 42, "card").message,
    },
  };
  const sends = telegram(t, 2);
  await assert.rejects((await restart()).ingress(update), /not delivered/u);
  assert.equal(readAccessRegistry(dir).guests["71"].status, "approved");
  const registry = join(dir, "access-registry.json");
  const before = await stat(registry, { bigint: true });
  await (await restart()).ingress(update);
  assert.deepEqual(
    sends.map((m) => m.chat_id),
    ["42", "71", "71"],
  );
  assert.deepEqual(sends[2], sends[1]);
  assert.equal(
    (await stat(registry, { bigint: true })).ino,
    before.ino,
    "approval did not rewrite the registry",
  );
});

void test("restart after redemption retries the owner card, not the spent token", async (t) => {
  const sends = telegram(t, 3);
  const first = await restart();
  await first.invite();
  const [token] = Object.keys(readAccessRegistry(dir).invites);
  const start = dm(11, 71, `/start ${token}`);
  await assert.rejects(first.ingress(start), /not delivered/u);
  assert.deepEqual(readAccessRegistry(dir).invites, {});
  await (await restart()).ingress(start);
  assert.deepEqual(
    sends.map((m) => m.chat_id),
    ["42", "71", "42", "42"],
  );
  assert.deepEqual(sends[3], sends[2]);
});

void test("a different update never flushes the previous invite", async (t) => {
  const sends = telegram(t, 1);
  await assert.rejects((await restart()).invite(), /not delivered/u);
  await (await restart()).ingress(dm(11, 71, "/start invalid"));
  assert.deepEqual(sends.slice(1), [
    { chat_id: "71", text: "This invite is not available." },
  ]);
});

void test("another bot's receipt is ignored even for the same update id", async (t) => {
  const sends = telegram(t, 0);
  await mkdir(dir);
  const other = {
    id: 10,
    remaining: [{ chat_id: "99", text: "another bot's invite" }],
  };
  await writeFile(join(dir, "access-notice-991.json"), JSON.stringify(other), {
    mode: 0o600,
  });
  await (await restart()).ingress(dm(10, 71, "/start invalid"));
  assert.deepEqual(sends, [
    { chat_id: "71", text: "This invite is not available." },
  ]);
});

void test("invalid receipt repeatedly blocks prepare and send", async (t) => {
  const sends = telegram(t, 1);
  await assert.rejects((await restart()).invite(), /not delivered/u);
  for (const corrupt of [
    "{",
    JSON.stringify({ id: 10, remaining: [{ text: "no destination" }] }),
  ]) {
    await writeFile(receipt, corrupt);
    for (let i = 0; i < 2; ++i)
      await assert.rejects((await restart()).invite());
  }
  assert.equal(sends.length, 1);
  assert.equal(Object.keys(readAccessRegistry(dir).invites).length, 1);
});
