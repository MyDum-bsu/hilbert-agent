import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";
import type { TelegramMediaCacheEntry } from "./telegram-media-cache.ts";

// This test file runs in its own node --test process. Isolate cwd AND the
// configured fallback before importing any modules that might capture paths.
const root = tempDir("iva-media-vault-");
process.chdir(root);
process.env.ASSISTANT_TIMEZONE = "UTC";
process.env.DEEPGRAM_API_KEY = "offline-fixture";
process.env.TELEGRAM_BOT_TOKEN = "offline-fixture";
function sandbox(name: string) {
  const fallback = join(root, name, "configured-vault");
  const data = join(root, name, "data");
  process.env.ASSISTANT_VAULT_DIR = fallback;
  process.env.ASSISTANT_DATA_DIR = data;
  return { fallback, data, vaultDir: join(root, name, "override") };
}
sandbox("initial");

const { appendDaily, saveBlob } = await import("./vault-daily.ts");
const { processMediaPart } = await import("./telegram-media.ts");
const { noticeSender } = await import("./outbox.ts");
const { REDACTED_SECRET_TOKEN } = await import("./inbound-secret-filter.ts");

// Use an already recognized format so these failures are independent of new
// scanner rules. A redaction must preserve the non-secret part of the note.
const key = `ghp_${"x".repeat(36)}`;
const note = `test note: ${key}`;
const safeNote = `test note: ${REDACTED_SECRET_TOKEN}`;
const bytes = new Uint8Array([11, 22, 33]);

await test("appendDaily redacts a direct write without an override", () => {
  const { fallback } = sandbox("daily");
  const path = appendDaily(`[group:${key}#123]`, note);
  assert.equal(dirname(path), join(fallback, "daily"));
  const text = readFileSync(path, "utf8");
  assert.ok(!text.includes(key));
  assert.ok(text.includes(safeNote));
});

await test("appendDaily writes into vaultDirOverride instead of configured vault", () => {
  const { fallback, vaultDir } = sandbox("daily-override");
  const path = appendDaily("[text]", "override entry", vaultDir);
  assert.equal(dirname(path), join(vaultDir, "daily"));
  assert.match(readFileSync(path, "utf8"), /override entry/u);
  assert.ok(!existsSync(fallback));
});

await test("saveBlob stores the original bytes relative to vaultDirOverride", () => {
  const { fallback, vaultDir } = sandbox("blob-override");
  const stamp = { date: "2025-01-02", hhmmss: "120000" };
  const rel = saveBlob(
    bytes.buffer,
    "sample.jpg",
    "photo",
    "image/jpeg",
    stamp,
    vaultDir,
  );
  assert.equal(rel, `attachments/${stamp.date}/sample.jpg`);
  const path = join(vaultDir, rel);
  assert.ok(existsSync(path), "returned attachment must exist under override");
  assert.deepEqual(readFileSync(path), Buffer.from(bytes));
  assert.ok(!existsSync(fallback));
});

function offlineMedia(t: TestContext) {
  t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(new Response(bytes)),
  );
  return {
    request: t.mock.fn(() =>
      Promise.resolve({ body: { result: { file_path: "fixture" } } }),
    ),
    sendMessage: noticeSender(() => Promise.resolve()),
    chatModelSeesImages: () => Promise.resolve(false),
    describeImage: () => Promise.resolve(note),
    transcribe: () => Promise.resolve(note),
  };
}

for (const field of ["vision", "transcript"] as const) {
  await test(`Telegram redacts generated ${field} before persistence`, async (t) => {
    const { fallback, data } = sandbox(field);
    const result = await processMediaPart(
      offlineMedia(t),
      { message_id: 1 },
      {
        tag: field === "vision" ? "photo" : "voice",
        fileId: field,
        fileUniqueId: field,
        transcribe: field === "transcript",
      },
    );
    assert.equal(result.kind, "context");
    await t.test("daily entry", () => {
      const dir = join(fallback, "daily");
      const files = readdirSync(dir);
      assert.equal(files.length, 1);
      const text = readFileSync(join(dir, files[0]), "utf8");
      assert.ok(!text.includes(key));
      assert.ok(text.includes(safeNote));
    });
    await t.test("persisted cache entry", () => {
      const cache = readFileSync(join(data, "media-cache.json"), "utf8");
      assert.ok(!cache.includes(key));
      const entries = JSON.parse(cache) as Record<
        string,
        TelegramMediaCacheEntry
      >;
      assert.equal(entries[field]?.[field], safeNote);
    });
  });
}

await test("processMediaPart uses vaultDir for daily entries, blobs and cached blob reads", async (t) => {
  const { vaultDir, fallback, data } = sandbox("media-override");
  const options = { dropSilent: false, vaultDir };
  const media = {
    tag: "photo",
    fileId: "photo",
    fileUniqueId: "photo",
    transcribe: false,
  } as const;
  const effects = offlineMedia(t);
  // No description on the first pass; the second must read the stored bytes.
  const first = await processMediaPart(
    { ...effects, chatModelSeesImages: () => Promise.resolve(true) },
    {},
    media,
    options,
  );
  assert.equal(first.kind, "context");
  assert.ok(
    !existsSync(fallback),
    "ignored vaultDir and wrote to configured vault",
  );
  assert.equal(readdirSync(join(vaultDir, "daily")).length, 1);
  const { photo } = JSON.parse(
    readFileSync(join(data, "media-cache.json"), "utf8"),
  ) as Record<string, TelegramMediaCacheEntry>;
  assert.deepEqual(
    readFileSync(join(vaultDir, photo.path)),
    Buffer.from(bytes),
  );

  const replay = await processMediaPart(effects, {}, media, options);
  assert.equal(replay.kind, "context");
  assert.ok(replay.context.join("\n").includes("test note:"));
  assert.equal(
    effects.request.mock.callCount(),
    1,
    "cached photo must not be downloaded again",
  );
});
