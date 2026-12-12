import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { notificationChat } from "../../packages/notification-chat/index.ts";

const dir = mkdtempSync(join(tmpdir(), "admission-"));
after(() => rmSync(dir, { recursive: true, force: true }));
Object.assign(process.env, {
  ASSISTANT_DATA_DIR: dir,
  ASSISTANT_VAULT_DIR: join(dir, "vault"),
  IVA_LANDLOCK_SANDBOX: "1",
  OWNER_USER_ID: "12",
  TELEGRAM_ALLOWED_USER_IDS: "11,12",
  TELEGRAM_DIGEST_CHAT_ID: "-101",
  TELEGRAM_BOT_TOKEN: "900:fixture",
  TELEGRAM_WEBHOOK_SECRET_TOKEN: "fixture",
});
const { admitTelegramUpdate } = await import("./inbox.ts");
const { allowedTelegramUsers } = await import("#lib/telegram-allowlist.ts");
const { shouldQueueBusyUpdate } = await import("../lib/telegram-queue.ts");
const dm = {
  chat: { id: 12, type: "private" },
  from: { id: 12, is_bot: false },
  date: 1,
  message_id: 41,
  text: "hello",
};

void test("shared digest configuration never moves Hilbert notifications outside the pinned DM", () => {
  assert.deepEqual([...allowedTelegramUsers()], ["12"]);
  assert.equal(notificationChat(), "12");
  assert.equal(notificationChat({ ...process.env, OWNER_USER_ID: "13" }), "");
  assert.equal(
    notificationChat({
      ...process.env,
      IVA_LANDLOCK_SANDBOX: "0",
      HILBERT_ENABLED: "0",
    }),
    "-101",
  );
});

void test("secrets in captions, forwards and mixed batches cannot reach the durable inbox", async () => {
  const secret = "ghp_" + "x".repeat(34);
  for (const message of [
    { ...dm, text: secret },
    { ...dm, caption: secret },
    { ...dm, reply_to_message: { ...dm, text: secret } },
    { ...dm, iva_parts: [dm, { ...dm, from: { id: 11 } }] },
  ]) {
    const update = { update_id: 7, message };
    assert.equal(
      shouldQueueBusyUpdate(update, { allowedUserIds: allowedTelegramUsers() }),
      false,
    );
    assert.equal(
      await admitTelegramUpdate(update, {
        enqueueImpl: () => {
          throw new Error("wrote invalid input");
        },
      }),
      "terminal-drop",
    );
  }
});
