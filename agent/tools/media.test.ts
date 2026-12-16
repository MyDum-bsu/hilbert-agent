import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, unlinkSync } from "node:fs";
import {
  resetImageRateLimitForTests,
  runImageGeneration,
} from "./generate_image.ts";
import { resetGifCooldownForTests, runSendGif } from "./send_gif.ts";
import { runSendVoice } from "./send_voice.ts";
import { transcribe } from "../transcribe.ts";

void test("generate_image respects owner scope, validates config, and saves generated image", async () => {
  resetImageRateLimitForTests();

  const denied = await runImageGeneration(
    { prompt: "a clean geometric diagram" },
    { chatId: "2002", isOwner: false, env: { GEMINI_API_KEY: "test-key" } },
  );
  assert.equal(denied.ok, false);

  const mockPng = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
  const okRes = await runImageGeneration(
    { prompt: "minimalist Hilbert curve sketch", aspect_ratio: "3:2" },
    {
      chatId: "1001",
      isOwner: true,
      env: { GEMINI_API_KEY: "test-key" },
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ inlineData: { mimeType: "image/png", data: mockPng } }],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
    },
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.model, "gemini-nano-banana-3");
  const path = String(okRes.filePath);
  assert.equal(existsSync(path), true);
  unlinkSync(path);
});

void test("send_gif uses provider when configured, falls back to reaction without keys, and enforces cooldown", async () => {
  resetGifCooldownForTests();

  const reaction = await runSendGif(
    { query: "nice work", mood: "celebrate" },
    { chatId: "1001", env: {}, nowMs: 1000 },
  );
  assert.equal(reaction.ok, true);
  assert.equal(reaction.kind, "reaction_fallback");
  assert.equal(reaction.emoji, "🎉");

  // Unsolicited within cooldown -> blocked
  const throttled = await runSendGif(
    { query: "again" },
    { chatId: "1001", env: {}, nowMs: 5000 },
  );
  assert.equal(throttled.ok, false);

  // Explicit request overrides cooldown and uses provider
  const gif = await runSendGif(
    { query: "celebrate", explicit: true },
    {
      chatId: "1001",
      env: { TENOR_API_KEY: "tenor-test" },
      nowMs: 6000,
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              results: [{ media_formats: { gif: { url: "https://media.tenor.com/demo.gif" } } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
    },
  );
  assert.equal(gif.ok, true);
  assert.equal(gif.kind, "gif");
  assert.equal(gif.provider, "tenor");
});

void test("send_voice synthesizes audio via LOCAL_TTS_URL and saves OGG artifact", async () => {
  const res = await runSendVoice(
    { text: "Привет, всё готово." },
    {
      chatId: "1001",
      isOwner: true,
      env: { LOCAL_TTS_URL: "http://127.0.0.1:9999" },
      fetchImpl: () =>
        Promise.resolve(new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), { status: 200 })),
    },
  );
  assert.equal(res.ok, true);
  const path = String(res.filePath);
  assert.equal(existsSync(path), true);
  unlinkSync(path);
});

void test("transcribe routes to LOCAL_ASR_URL when configured", async () => {
  const origFetch = globalThis.fetch;
  const origLocal = process.env.LOCAL_ASR_URL;
  process.env.LOCAL_ASR_URL = "http://127.0.0.1:18888";
  globalThis.fetch = () => Promise.resolve(
    new Response(JSON.stringify({ text: "Закинь задачу CTO" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
  try {
    const text = await transcribe(new ArrayBuffer(8));
    assert.equal(text, "Закинь задачу CTO");
  } finally {
    globalThis.fetch = origFetch;
    if (origLocal === undefined) delete process.env.LOCAL_ASR_URL;
    else process.env.LOCAL_ASR_URL = origLocal;
  }
});

void test("generated images stay in the vault and reject unsafe input, invalid bytes and late aborts", async (t) => {
  const { mkdtempSync, symlinkSync, writeFileSync, rmSync, readdirSync } = await import("node:fs");
  const vault = mkdtempSync("/tmp/hilbert-img-");
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  writeFileSync(vault + "/source", png);
  writeFileSync(vault + "/invalid.png", "fake");
  writeFileSync(vault + "/big.png", Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)]));
  symlinkSync(vault + "/source", vault + "/alias");
  resetImageRateLimitForTests();
  const controller = new AbortController();
  let calls = 0;
  const run = (path: string) =>
    runImageGeneration(
      { prompt: "test", source_image_path: path },
      {
        chatId: "1",
        isOwner: true,
        vaultDir: vault,
        signal: controller.signal,
        env: { GEMINI_API_KEY: "test" },
        fetchImpl: () => {
          if (++calls === 3) controller.abort();
          return Promise.resolve(
            Response.json({
              candidates: [
                {
                  content: {
                    parts: [
                      { inlineData: { data: calls === 1 ? "AAAA" : png.toString("base64") } },
                    ],
                  },
                },
              ],
            }),
          );
        },
      },
    );
  for (const path of ["alias", "invalid.png", "big.png", "/etc/hosts"])
    assert.equal((await run(path)).ok, false);
  assert.equal(calls, 0);
  assert.equal((await run("source")).ok, false);
  const good = await run("source");
  assert.equal(good.ok, true);
  assert.ok(String(good.filePath).startsWith(vault + "/generated/"));
  assert.equal((await run("source")).ok, false);
  assert.equal(readdirSync(vault + "/generated").length, 1);
});

void test("ASR clamps timeout, enforces local-only and propagates external cancellation", async (t) => {
  const { transcribeTimeoutMs } = await import("../transcribe.ts");
  const previous = process.env,
    originalFetch = globalThis.fetch;
  process.env = { LOCAL_ASR_ONLY: "1", GEMINI_API_KEY: "polluted" };
  t.after(() => {
    process.env = previous;
    globalThis.fetch = originalFetch;
  });
  assert.equal(transcribeTimeoutMs(), 120000);
  process.env.TRANSCRIBE_TIMEOUT_MS = "1";
  assert.equal(transcribeTimeoutMs(), 5000);
  process.env.TRANSCRIBE_TIMEOUT_MS = "999999";
  assert.equal(transcribeTimeoutMs(), 300000);
  await assert.rejects(transcribe(new ArrayBuffer(0)), /not configured/u);
  process.env.LOCAL_ASR_URL = "http://127.0.0.1:44130";
  globalThis.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")));
    });
  const controller = new AbortController();
  const result = transcribe(Buffer.alloc(8), { signal: controller.signal });
  controller.abort();
  await assert.rejects(result, /cancelled/u);
});
