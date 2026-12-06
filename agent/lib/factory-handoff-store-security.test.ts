import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stageHandoff, transitionHandoff } from "./factory-handoff.ts";

const draft = {
  target_topic: "CTO 研发 🚀",
  kind: "idea",
  title: "Title",
  summary: "Summary",
  body: "Body",
};
const token = `hf_${"ab".repeat(16)}`;
const payloadSha256 = createHash("sha256")
  .update(
    JSON.stringify({
      target_topic: draft.target_topic,
      kind: draft.kind,
      title: draft.title,
      summary: draft.summary,
      body: draft.body,
      owner_confirmed: true,
      idempotency_key: token,
    }),
    "utf8",
  )
  .digest("hex");
const preview = { chatId: "42", messageId: 1 };
const unavailable = { message: "Handoff store unavailable" };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "handoff-security-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "pending-handoffs.json");
  const row = {
    draft,
    token,
    preview,
    state: "pending",
    expiresAt: Date.now() + 60_000,
    payloadSha256,
  };
  const snapshot = JSON.stringify([row]);
  const confirm = () => transitionHandoff(dir, token, "confirmed", preview);
  return { dir, file, snapshot, confirm };
}

void test("only a private snapshot can authorize confirmation", async (t) => {
  const { file, snapshot, confirm } = await fixture(t);
  await writeFile(file, snapshot, { mode: 0o600 });
  await chmod(file, 0o644);
  await assert.rejects(confirm, unavailable);
  assert.equal(await readFile(file, "utf8"), snapshot);
  await chmod(file, 0o600);
  assert.equal((await confirm()).state, "confirmed");
});

for (const dangling of [false, true]) {
  void test(`store symlink (dangling=${dangling}) fails closed`, async (t) => {
    const { dir, file, snapshot, confirm } = await fixture(t);
    const target = join(dir, "elsewhere");
    if (!dangling) await writeFile(target, snapshot, { mode: 0o600 });
    await symlink(target, file);
    await assert.rejects(confirm, unavailable);
    await assert.rejects(() => stageHandoff(dir, draft), unavailable);
    assert.ok((await lstat(file)).isSymbolicLink());
  });
}

void test("a directory is not a snapshot", async (t) => {
  const { file, confirm } = await fixture(t);
  await mkdir(file);
  await assert.rejects(confirm, unavailable);
});

void test("even parseable oversized JSON is not confirmation authority", async (t) => {
  const { file, snapshot, confirm } = await fixture(t);
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(snapshot);
    const padding = Buffer.alloc(1024 * 1024, " ");
    for (let i = 0; i < 64; i++) await handle.writeFile(padding);
  } finally {
    await handle.close();
  }
  await assert.rejects(confirm, unavailable);
});

void test("corrupt private snapshots cannot authorize confirmation", async (t) => {
  const { file, snapshot, confirm } = await fixture(t);
  const invalidUtf8 = Buffer.from(snapshot);
  invalidUtf8[invalidUtf8.indexOf("Body")] = 0xff;
  for (const bad of [
    snapshot.slice(0, -1),
    snapshot.replace('"idea"', '"bogus"'),
    invalidUtf8,
  ]) {
    await writeFile(file, bad, { mode: 0o600 });
    await assert.rejects(confirm, unavailable);
  }
});

void test("target topics allow international labels but not display controls", async (t) => {
  const { dir } = await fixture(t);
  assert.deepEqual((await stageHandoff(dir, draft)).draft, draft);
  for (const control of [
    "\r",
    "\n",
    "\t",
    "\x00",
    "\x7f",
    "\u0085",
    "\u2028",
    "\u2029",
    "\u202e",
    "\u2067",
    "\u200b",
  ]) {
    await assert.rejects(
      () => stageHandoff(dir, { ...draft, target_topic: `CTO${control}other` }),
      { message: "Invalid handoff draft" },
    );
  }
});
