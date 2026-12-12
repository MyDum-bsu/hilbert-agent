process.env.IVA_LANDLOCK_SANDBOX = "1";
import assert from "node:assert/strict";
import fs, { mkdtemp, rm, stat } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { TelegramQueueUpdate } from "../lib/telegram-queue.ts";

const root = await mkdtemp(join(tmpdir(), "hilbert-invite-"));
after(() => rm(root, { recursive: true, force: true }));
Object.assign(process.env, {
  ASSISTANT_DATA_DIR: root,
  ASSISTANT_VAULT_DIR: join(root, "vault"),
  TELEGRAM_ALLOWED_USER_IDS: "42",
  TELEGRAM_ALLOWED_GROUP_IDS: "",
  TELEGRAM_DIGEST_CHAT_ID: "42",
  TELEGRAM_BOT_TOKEN: "990:fixture",
});
delete process.env.TELEGRAM_BOT_USERNAME;
const { accessIngress } = await import("./access-control.ts");
const { admitTelegramUpdate } = await import("./inbox.ts");
const { createInviteToken, readAccessRegistry, setGroupStatus } =
  await import("#lib/access-registry.ts");
let seq = 0;
function message(text: string, id = 71): TelegramQueueUpdate {
  return {
    update_id: ++seq,
    message: {
      message_id: seq,
      date: 1,
      text,
      chat: { id, type: id < 0 ? "group" : "private" },
      from: { id: id < 0 ? 71 : id, is_bot: false },
    },
  };
}

void test("mkdir failure leaves the guest unapproved and the same invite redeemable", async (t) => {
  t.mock.method(globalThis, "fetch", () => Response.json({ ok: true }));
  const token = await createInviteToken(root, "Friend");
  const update = message(`/start ${token}`);
  const vault = join(root, "scopes", "dm-71");
  const mkdir = fs.mkdir;
  const fault = t.mock.method(
    fs,
    "mkdir",
    (...args: Parameters<typeof mkdir>) => {
      if (args[0] === vault) throw new Error("vault mkdir failed");
      return mkdir(...args);
    },
  );
  syncBuiltinESMExports();
  try {
    await accessIngress(message(`/start inv_${"0".repeat(32)}`)); // invalid invite must not provision
    await assert.rejects(accessIngress(update), /vault mkdir failed/u);
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readAccessRegistry(root).guests[71], undefined);
  assert.ok(readAccessRegistry(root).invites[token]);
  await accessIngress(update);
  assert.equal(readAccessRegistry(root).guests[71]?.status, "approved");
  assert.equal(readAccessRegistry(root).invites[token], undefined);
  assert.ok((await stat(vault)).isDirectory());
});

void test("unconfigured group mentions and invites share the authenticated getMe username", async (t) => {
  const calls: string[] = [];
  const notices: string[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    if (url === "https://api.telegram.org/bot990:fixture/getMe") {
      calls.push("getMe");
      if (calls.length === 1) return Response.json({ ok: false });
      if (calls.length === 2)
        return Response.json({
          ok: true,
          result: { id: 991, is_bot: true, username: "other_bot" },
        });
      return Response.json({
        ok: true,
        result: { id: 990, is_bot: true, username: "actual_bot" },
      });
    }
    assert.ok(url.endsWith("/sendMessage"));
    notices.push(typeof init.body === "string" ? init.body : "");
    return Response.json({ ok: true });
  });
  await accessIngress(message("quiet chatter", -99));
  assert.deepEqual(calls, []);
  const mention = message("@actual_bot hello", -99);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(
      accessIngress(mention),
      /Cannot resolve Telegram bot username/u,
    );
    assert.equal(readAccessRegistry(root).groups[-99], undefined);
  }
  await accessIngress(mention);
  assert.equal(readAccessRegistry(root).groups[-99]?.status, "pending");
  await accessIngress(message("@my_bot hello", -98));
  assert.equal(readAccessRegistry(root).groups[-98], undefined);
  await setGroupStatus(root, "-99", "approved");
  for (const [name, expected] of [
    ["actual_bot", "owned"],
    ["my_bot", "terminal-drop"],
  ] as const) {
    const update = message(`@${name} hello`, -99);
    assert.equal(await accessIngress(update), "inbox");
    assert.equal(
      await admitTelegramUpdate(update, { enqueueImpl: async () => {} }),
      expected,
    );
  }
  const { handleControl } = await import("./control.ts");
  await handleControl(message("/invite", 42));
  assert.match(notices.at(-1)!, /t\.me\/actual_bot\?start=/u);
  assert.equal(
    calls.length,
    3,
    "two failed lookups retried, one success cached",
  );
});
