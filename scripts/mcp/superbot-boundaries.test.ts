import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { createSuperbotDispatcher } from "./superbot-tools.ts";

function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), "superbot-boundary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    env: {
      HOME: root,
      IVA_ROOT: root,
      ASSISTANT_DATA_DIR: join(root, "data"),
      ASSISTANT_VAULT_DIR: join(root, "vault"),
      SECOND_BRAIN_DIR: join(root, "brain"),
      NORTH_STAR_FILE: join(root, "north-star.md"),
      TELEGRAM_BOT_TOKEN: "test-token",
      GEMINI_API_KEY: "test-key",
      TENOR_API_KEY: "test-tenor",
      // Pass executable checks without depending on any installed media tools.
      // execFileImpl is always injected; no process actually runs.
      SUPERBOT_TTS_BIN: process.execPath,
      FFMPEG_BIN: process.execPath,
      ...env,
    },
    scratchDir: join(root, "scratch"),
    fetchImpl: t.mock.fn<typeof fetch>(() =>
      Promise.resolve(Response.json({ ok: true })),
    ),
    execFileImpl: t.mock.fn(() => Promise.resolve({ stdout: "", stderr: "" })),
  };
}

const group = "-100123";
const otherGroup = "-100456";
const reaction = { message_id: 7, emoji: "👍" };

for (const [tool, args] of [
  ["react_emoji", reaction],
  ["send_voice_reply", { text: "hello" }],
  ["generate_image", { prompt: "a cat" }],
  ["send_gif", { query: "happy cat" }],
] as const) {
  await test(`${tool} rejects a differing chat_id before synthesis, lookup or delivery`, async (t) => {
    const deps = fixture(t, {
      IVA_CHAT_ID: group,
      TELEGRAM_ALLOWED_GROUP_IDS: `${group},${otherGroup}`,
    });
    const result = await createSuperbotDispatcher(deps).callTool(tool, {
      ...args,
      chat_id: otherGroup,
    });
    assert.equal(deps.fetchImpl.mock.callCount(), 0, "off-target fetch");
    assert.equal(deps.execFileImpl.mock.callCount(), 0, "off-target synthesis");
    assert.equal(result.isError, true, "reject rather than silently retarget");
  });
}

for (const { label, env, args } of [
  {
    label: "a malformed supplied chat_id must not silently fall back to the pin",
    env: { IVA_CHAT_ID: group },
    args: { chat_id: null },
  },
  {
    label: "an owner with no pinned chat cannot choose a group from the group allowlist",
    env: { TELEGRAM_ALLOWED_GROUP_IDS: group, IVA_SCOPE_ROLE: "owner" },
    args: {},
  },
  {
    label: "group allowlist alone is not a default target",
    env: { TELEGRAM_ALLOWED_GROUP_IDS: `${group},${otherGroup}` },
    args: {},
  },
  {
    label: "a non-owner digest target cannot substitute for a missing IVA_CHAT_ID",
    env: { TELEGRAM_ALLOWED_USER_IDS: "42", TELEGRAM_DIGEST_CHAT_ID: group },
    args: {},
  },
  {
    label: "a supplied non-owner chat_id requires IVA_CHAT_ID, even if it is the digest chat",
    env: { TELEGRAM_ALLOWED_USER_IDS: "42", TELEGRAM_DIGEST_CHAT_ID: group },
    args: { chat_id: group },
  },
]) {
  await test(label, async (t) => {
    const deps = fixture(t, { IVA_CHAT_ID: "", ...env });
    const result = await createSuperbotDispatcher(deps).callTool("react_emoji", {
      ...reaction,
      ...args,
    });
    assert.equal(deps.fetchImpl.mock.callCount(), 0, "unauthorized Telegram call");
    assert.equal(result.isError, true);
  });
}

await test("a matching supplied chat_id can send to the pinned group", async (t) => {
  const deps = fixture(t, {
    IVA_CHAT_ID: group,
    TELEGRAM_ALLOWED_GROUP_IDS: group,
  });
  const result = await createSuperbotDispatcher(deps).callTool("react_emoji", {
    ...reaction,
    chat_id: group,
  });
  assert.ok(!result.isError);
  assert.equal(deps.fetchImpl.mock.callCount(), 1);
  const body = deps.fetchImpl.mock.calls[0].arguments[1]?.body;
  assert.ok(typeof body === "string");
  assert.equal((JSON.parse(body) as { chat_id: string }).chat_id, group);
});

await test("voice reply redacts spoken text before both Edge and fallback Gemini TTS", async (t) => {
  const edgeInputs: string[] = [];
  const geminiInputs: string[] = [];
  const dispatcher = createSuperbotDispatcher({
    ...fixture(t, { IVA_CHAT_ID: group }),
    execFileImpl: (_file, argv) => {
      const i = argv.indexOf("--text");
      if (i !== -1) edgeInputs.push(argv[i + 1]);
      return Promise.reject(new Error("simulate unavailable Edge TTS"));
    },
    fetchImpl: (_url, init) => {
      assert.ok(typeof init?.body === "string");
      const body = JSON.parse(init.body) as {
        contents: { parts: { text: string }[] }[];
      };
      geminiInputs.push(body.contents[0].parts[0].text);
      // No audio is needed: the security boundary is the provider request.
      return Promise.resolve(new Response(null, { status: 503 }));
    },
  });
  await dispatcher.callTool("send_voice_reply", {
    text: `status: api_key=${"z".repeat(24)} done`,
  });
  assert.ok(edgeInputs.length > 0);
  assert.deepEqual([...new Set(edgeInputs)], ["status: [REDACTED] done"]);
  assert.deepEqual(geminiInputs, ["status: [REDACTED] done"]);
});

await test("radar treats inherited constructor as an unknown topic, not a path", async (t) => {
  const deps = fixture(t, { ENABLE_SECOND_BRAIN: "1", IVA_SCOPE_ROLE: "owner" });
  const result = await createSuperbotDispatcher(deps).callTool(
    "read_second_brain_radar",
    { topic: "constructor" },
  );
  assert.equal(result.isError, true);
  const body = JSON.parse(result.content[0].text) as { error: string };
  assert.match(body.error, /Unknown topic "constructor"/u);
});
