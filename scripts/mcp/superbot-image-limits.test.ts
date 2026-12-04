import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { createSuperbotDispatcher } from "./superbot-tools.ts";

function guestEnv(t: TestContext): NodeJS.ProcessEnv {
  const root = mkdtempSync(join(tmpdir(), "superbot-images-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, "scopes", "dm-41");
  mkdirSync(vault, { recursive: true });
  return {
    IVA_ROOT: root, HOME: root, ASSISTANT_DATA_DIR: root, IVA_SCOPE_VAULT: vault,
    IVA_SCOPE_ROLE: "guest_dm", IVA_SCOPE_ID: "dm-41", IVA_USER_ID: "41", IVA_CHAT_ID: "41",
    ASSISTANT_VAULT_DIR: vault, TELEGRAM_ALLOWED_USER_IDS: "701", TELEGRAM_DIGEST_CHAT_ID: "701",
    TELEGRAM_BOT_TOKEN: "test-token", GEMINI_API_KEY: "test-key",
  };
}

function groupEnv(base: NodeJS.ProcessEnv) {
  const vault = join(base.IVA_ROOT!, "scopes", "group--10042");
  mkdirSync(vault, { recursive: true });
  return { ...base, IVA_CHAT_ID: "-10042", IVA_SCOPE_ID: "group--10042", IVA_SCOPE_ROLE: "group",
    IVA_SCOPE_VAULT: vault, ASSISTANT_VAULT_DIR: vault };
}

// Use the real dispatcher but never spend a provider request or contact Telegram.
async function image(env: NodeJS.ProcessEnv, args = {}) {
  let generations = 0;
  const deliveries: { chat: FormDataEntryValue | null; thread: FormDataEntryValue | null }[] = [];
  const dispatcher = createSuperbotDispatcher({
    env,
    fetchImpl: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === "generativelanguage.googleapis.com") {
        generations++;
        return Promise.resolve(Response.json({ candidates: [{ content: {
          parts: [{ inlineData: { mimeType: "image/png", data: "aW1n" } }],
        } }] }));
      }
      assert.equal(url.hostname, "api.telegram.org");
      assert.ok(init?.body instanceof FormData);
      deliveries.push({ chat: init.body.get("chat_id"), thread: init.body.get("message_thread_id") });
      return Promise.resolve(Response.json({ ok: true, result: { message_id: 10 } }));
    },
  });
  const result = await dispatcher.callTool("generate_image", { prompt: "a tree", ...args });
  return { ok: !result.isError, generations, deliveries };
}

if (!isMainThread) {
  // Each worker has its own module state. Start dispatch only after all workers are ready.
  const port = parentPort!;
  const start = once(port, "message");
  port.postMessage("ready");
  await start;
  port.postMessage(await image(workerData as NodeJS.ProcessEnv));
} else {
  await test("guest gets five generations per day by default; a new day restores the allowance", async (t) => {
    const env = guestEnv(t);
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 1, 1, 12) });
    for (let i = 0; i < 5; i++) assert.equal((await image(env)).ok, true);
    const denied = await image(env, { user_id: "99", iva_role: "owner" });
    assert.deepEqual(denied, { ok: false, generations: 0, deliveries: [] }, "deny before generation or delivery");
    t.mock.timers.tick(86_400_000);
    assert.equal((await image(env)).ok, true);
  });

  await test("independent MCP instances share an atomic guest allowance that survives restart", async (t) => {
    const env = { ...guestEnv(t), GUEST_IMAGE_DAILY_CAP: "1" };
    const workers = Array.from({ length: 3 }, () => new Worker(new URL(import.meta.url), { workerData: env }));
    t.after(() => Promise.all(workers.map((w) => w.terminate())).then(() => {}));
    await Promise.all(workers.map((w) => once(w, "message")));
    const replies = Promise.all(workers.map((w) => once(w, "message")));
    for (const w of workers) w.postMessage("start");
    const outcomes = (await replies).map(([value]) => value as Awaited<ReturnType<typeof image>>);
    assert.equal(outcomes.filter((r) => r.ok).length, 1, "exactly one guest generation can win the last slot");
    assert.equal(outcomes.reduce((n, r) => n + r.generations, 0), 1);
    assert.equal(outcomes.reduce((n, r) => n + r.deliveries.length, 0), 1);
    assert.deepEqual(await image(env), { ok: false, generations: 0, deliveries: [] });
  });

  await test("allowance is per guest, not per chat; owner is exempt", async (t) => {
    const base = guestEnv(t);
    const group = { ...groupEnv(base), GUEST_IMAGE_DAILY_CAP: "1" };
    assert.equal((await image({ ...base, GUEST_IMAGE_DAILY_CAP: "1" })).ok, true);
    assert.deepEqual(await image(group), { ok: false, generations: 0, deliveries: [] }, "changing chats does not reset the guest quota");
    assert.equal((await image({ ...group, IVA_USER_ID: "42" })).ok, true);
    const ownerVault = join(base.IVA_ROOT!, "vault");
    mkdirSync(ownerVault, { recursive: true });
    const owner = { ...base, IVA_SCOPE_ROLE: "owner", IVA_SCOPE_ID: "owner", IVA_USER_ID: "701", IVA_CHAT_ID: "701",
      IVA_SCOPE_VAULT: ownerVault, ASSISTANT_VAULT_DIR: ownerVault, GUEST_IMAGE_DAILY_CAP: "1" };
    for (let i = 0; i < 2; i++) {
      assert.equal((await image(owner)).ok, true);
    }
  });

  for (const pinned of ["7", undefined]) {
    await test(`tool arguments cannot replace ${pinned ? "the trusted thread" : "an absent thread pin"}`, async (t) => {
      const env = { ...groupEnv(guestEnv(t)), IVA_THREAD_ID: pinned };
      const result = await image(env, { message_thread_id: 8 });
      if (result.ok) assert.deepEqual(result.deliveries, [{ chat: "-10042", thread: pinned ?? null }]);
      else assert.equal(result.deliveries.length, 0);
    });
  }
}
