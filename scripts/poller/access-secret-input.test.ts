process.env.IVA_LANDLOCK_SANDBOX = "1";
import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { tempDir } from "../fixtures/temp-dir.ts";

const root = tempDir("iva-access-secret-input-");
const owner = 42;
Object.assign(process.env, {
  HOME: root,
  ASSISTANT_DATA_DIR: root,
  ASSISTANT_VAULT_DIR: join(root, "vault"),
  AGENT_LANGUAGE: "en",
  TELEGRAM_ALLOWED_USER_IDS: String(owner),
  TELEGRAM_ALLOWED_GUEST_IDS: "",
  TELEGRAM_ALLOWED_GROUP_IDS: "",
  TELEGRAM_BOT_TOKEN: "990:fixture",
  TELEGRAM_WEBHOOK_SECRET_TOKEN: "fixture",
});
const { handleControl } = await import("./control.ts");
const { flows } = await import("./wizards.ts");
const dm = {
  chat: { id: owner, type: "private" },
  from: { id: owner },
  date: 1,
};

function fixture(t: TestContext, file = false) {
  const calls: {
    method: string;
    body: { text?: string; message_id?: number; chat_id?: number };
  }[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    calls.push({
      method: url.split("/").at(-1)!,
      body: JSON.parse(typeof init.body === "string" ? init.body : "") as {
        text?: string;
      },
    });
    // No file path or contents: exercise delete-before-getFile, never store a key.
    return Response.json({ ok: true, result: { message_id: 90 } });
  });
  flows.start(owner, String(owner), "menu", {
    msgId: 90,
    awaitText: { kind: file ? "gwsjson" : "apikey", secret: true, file },
  });
  return calls;
}

void test("owner /access text ends the key prompt before listing access", async (t) => {
  const calls = fixture(t);
  assert.equal(
    await handleControl({
      update_id: 1,
      message: { ...dm, message_id: 91, text: "/access" },
    }),
    true,
  );
  assert.ok(
    flows.get(owner, String(owner)) === null,
    "the old key prompt must be disarmed",
  );
  assert.deepEqual(
    calls.map((c) => c.method),
    ["editMessageText", "sendMessage"],
  );
  assert.equal(calls[1].body.text, "No guests or groups yet.");
});

void test("owner document captioned /access goes through secret deletion, not the access list", async (t) => {
  const calls = fixture(t, true);
  assert.equal(
    await handleControl({
      update_id: 2,
      message: {
        ...dm,
        message_id: 92,
        document: { file_id: "fixture" },
        caption: "/access",
      },
    }),
    true,
  );
  assert.deepEqual(
    calls.map((c) => c.method),
    ["deleteMessage", "getFile", "sendMessage"],
  );
  assert.deepEqual(calls[0].body, { chat_id: owner, message_id: 92 });
  assert.match(calls[2].body.text ?? "", /Couldn't read that file/u);
});
