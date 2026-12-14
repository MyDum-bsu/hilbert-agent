/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import {
  isVoiceTranscriptionConfigured,
  resolveLocalAsrUrl,
  transcribe,
} from "./transcribe.ts";
import {
  processMediaPart,
  type TelegramMediaEffects,
} from "./lib/telegram-media.ts";
import { noticeSender } from "./lib/outbox.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));

function withEnv(
  t: TestContext,
  overrides: Readonly<Record<string, string | undefined>>,
): void {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, prev] of saved) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });
}

test("resolveLocalAsrUrl normalizes bare host URLs and preserves explicit paths", () => {
  assert.equal(resolveLocalAsrUrl(undefined), null);
  assert.equal(resolveLocalAsrUrl("   "), null);
  assert.equal(
    resolveLocalAsrUrl("http://127.0.0.1:44130"),
    "http://127.0.0.1:44130/v1/audio/transcriptions",
  );
  assert.equal(
    resolveLocalAsrUrl("http://127.0.0.1:44130/"),
    "http://127.0.0.1:44130/v1/audio/transcriptions",
  );
  assert.equal(
    resolveLocalAsrUrl("http://127.0.0.1:44130/v1/audio/transcriptions"),
    "http://127.0.0.1:44130/v1/audio/transcriptions",
  );
  assert.equal(
    resolveLocalAsrUrl("http://127.0.0.1:44130/transcribe"),
    "http://127.0.0.1:44130/transcribe",
  );
});

test("isVoiceTranscriptionConfigured returns true for LOCAL_ASR_URL without Deepgram key", () => {
  assert.equal(isVoiceTranscriptionConfigured({}), false);
  assert.equal(
    isVoiceTranscriptionConfigured({
      LOCAL_ASR_URL: "http://127.0.0.1:44130/v1/audio/transcriptions",
    }),
    true,
  );
  assert.equal(
    isVoiceTranscriptionConfigured({ DEEPGRAM_API_KEY: "dg-secret" }),
    true,
  );
});

test("transcribe uses LOCAL_ASR_URL with OpenAI-compatible GigaAM multipart API when set", async (t) => {
  withEnv(t, {
    LOCAL_ASR_URL: "http://127.0.0.1:44130/v1/audio/transcriptions",
    LOCAL_ASR_MODEL: "gigaam",
    LOCAL_ASR_LANGUAGE: "ru",
    LOCAL_ASR_BEARER_TOKEN: "local-token",
    DEEPGRAM_API_KEY: undefined,
  });

  let capturedUrl = "";
  let capturedMethod = "";
  let capturedAuth = "";
  let capturedModel = "";
  let capturedLang = "";
  let capturedFormat = "";
  let capturedFileBytes = 0;

  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    capturedUrl = String(url);
    capturedMethod = init.method ?? "";
    const headers = init.headers as Record<string, string>;
    capturedAuth = headers.Authorization ?? "";
    assert.ok(init.body instanceof FormData, "body must be FormData");
    const formString = (value: FormDataEntryValue | null): string =>
      typeof value === "string" ? value : "";
    capturedModel = formString(init.body.get("model"));
    capturedLang = formString(init.body.get("language"));
    capturedFormat = formString(init.body.get("response_format"));
    const file = init.body.get("file");
    assert.ok(file instanceof Blob, "file field must be a Blob");
    capturedFileBytes = (await file.arrayBuffer()).byteLength;
    return new Response(JSON.stringify({ text: "Привет, пацаны!" }), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  });

  const audio = new Uint8Array([1, 2, 3, 4, 5]).buffer;
  const text = await transcribe(audio);
  assert.equal(text, "Привет, пацаны!");
  assert.equal(capturedUrl, "http://127.0.0.1:44130/v1/audio/transcriptions");
  assert.equal(capturedMethod, "POST");
  assert.equal(capturedAuth, "Bearer local-token");
  assert.equal(capturedModel, "gigaam");
  assert.equal(capturedLang, "ru");
  assert.equal(capturedFormat, "json");
  assert.equal(capturedFileBytes, 5);
});

test("transcribe falls back cleanly to Deepgram when LOCAL_ASR_URL is unset", async (t) => {
  withEnv(t, {
    LOCAL_ASR_URL: undefined,
    DEEPGRAM_API_KEY: "dg-key",
    DEEPGRAM_LANGUAGE: "ru",
  });

  let capturedUrl = "";
  t.mock.method(globalThis, "fetch", (url: string) => {
    capturedUrl = String(url);
    return Promise.resolve(
      new Response(
        JSON.stringify({
          results: {
            channels: [{ alternatives: [{ transcript: "from deepgram" }] }],
          },
        }),
      ),
    );
  });

  const text = await transcribe(new ArrayBuffer(8));
  assert.equal(text, "from deepgram");
  assert.match(capturedUrl, /^https:\/\/api\.deepgram\.com\/v1\/listen/u);
});

test("telegram-media invokes transcribe when LOCAL_ASR_URL is set even without DEEPGRAM_API_KEY", async (t) => {
  const scratchBase =
    process.env.IVA_TEST_SCRATCH_DIR ??
    (process.env.HOME === "/tmp"
      ? "/tmp/iva-test-scratch"
      : join(REPO_ROOT, ".scratch"));
  mkdirSync(scratchBase, { recursive: true });
  const root = mkdtempSync(join(scratchBase, "local-asr-media-"));
  const vault = join(root, "vault");
  const data = join(root, "data");
  mkdirSync(vault, { recursive: true });
  mkdirSync(data, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  withEnv(t, {
    ASSISTANT_VAULT_DIR: vault,
    ASSISTANT_DATA_DIR: data,
    TELEGRAM_BOT_TOKEN: "12345:test-token",
    LOCAL_ASR_URL: "http://127.0.0.1:44130/v1/audio/transcriptions",
    DEEPGRAM_API_KEY: undefined,
  });

  t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53]))),
  );

  let transcribeCalls = 0;
  const effects: TelegramMediaEffects = {
    request: () =>
      Promise.resolve({
        body: { ok: true, result: { file_path: "voice/1.oga" } },
      }),
    sendMessage: noticeSender(() => Promise.resolve()),
    describeImage: () => Promise.resolve(""),
    chatModelSeesImages: () => Promise.resolve(true),
    transcribe: () => {
      transcribeCalls += 1;
      return Promise.resolve("Локальный ГигаАМ расшифровал голос");
    },
  };

  const result = await processMediaPart(
    effects,
    { message_id: 1 },
    {
      tag: "voice",
      fileId: "voice-file-1",
      fileUniqueId: "voice-uniq-1",
      mimeType: "audio/ogg",
      transcribe: true,
    },
  );

  assert.equal(transcribeCalls, 1);
  assert.equal(result.kind, "context");
  assert.ok(
    result.context.some((line) =>
      line.includes("Локальный ГигаАМ расшифровал голос"),
    ),
    `expected local transcript in context: ${JSON.stringify(result.context)}`,
  );
});

test("transcribe rejects empty audio payload and unconfigured voice immediately", async (t) => {
  withEnv(t, {
    LOCAL_ASR_URL: undefined,
    DEEPGRAM_API_KEY: undefined,
  });
  await assert.rejects(
    () => transcribe(new ArrayBuffer(0)),
    /Empty audio payload/u,
  );
  await assert.rejects(
    () => transcribe(new Uint8Array([1, 2, 3]).buffer),
    /Voice transcription is not configured/u,
  );
});

test("transcribe fails clearly on hanging LOCAL_ASR_URL instead of hanging silently", async (t) => {
  const hanging = createServer(() => {
    /* intentionally never responds */
  });
  await new Promise<void>((done) => hanging.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>((done) => hanging.close(() => done())));
  const address = hanging.address();
  assert.ok(address && typeof address === "object");

  withEnv(t, {
    LOCAL_ASR_URL: `http://127.0.0.1:${address.port}`,
    LOCAL_ASR_TIMEOUT_MS: "120",
    DEEPGRAM_API_KEY: undefined,
  });

  await assert.rejects(
    () => transcribe(new Uint8Array([1, 2, 3, 4]).buffer),
    (error: unknown) =>
      error instanceof Error &&
      /Local ASR не ответил за/u.test(error.message) &&
      error.cause instanceof DOMException,
  );
});

test("processMediaPart fails clearly when voice transcription or getFile hangs", async (t) => {
  const scratchBase =
    process.env.IVA_TEST_SCRATCH_DIR ??
    (process.env.HOME === "/tmp"
      ? "/tmp/iva-test-scratch"
      : join(REPO_ROOT, ".scratch"));
  mkdirSync(scratchBase, { recursive: true });
  const root = mkdtempSync(join(scratchBase, "voice-hang-media-"));
  const vault = join(root, "vault");
  const data = join(root, "data");
  mkdirSync(vault, { recursive: true });
  mkdirSync(data, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  withEnv(t, {
    ASSISTANT_VAULT_DIR: vault,
    ASSISTANT_DATA_DIR: data,
    TELEGRAM_BOT_TOKEN: "12345:test-token",
    LOCAL_ASR_URL: "http://127.0.0.1:44130/v1/audio/transcriptions",
    DEEPGRAM_API_KEY: undefined,
  });

  t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53]))),
  );

  // 1. Hanging transcribe never hangs the turn — produces explicit failure context.
  const hangingTranscribeEffects: TelegramMediaEffects = {
    request: () =>
      Promise.resolve({
        body: { ok: true, result: { file_path: "voice/hang.oga" } },
      }),
    sendMessage: noticeSender(() => Promise.resolve()),
    describeImage: () => Promise.resolve(""),
    chatModelSeesImages: () => Promise.resolve(true),
    transcribe: () => new Promise<string>(() => undefined),
  };
  const timedOutTranscript = await processMediaPart(
    hangingTranscribeEffects,
    { message_id: 2 },
    {
      tag: "voice",
      fileId: "voice-hang-1",
      fileUniqueId: "voice-hang-uniq-1",
      mimeType: "audio/ogg",
      transcribe: true,
    },
    { transcribeTimeoutMs: 80 },
  );
  assert.equal(timedOutTranscript.kind, "context");
  const joined = timedOutTranscript.context.join("\n");
  assert.match(joined, /No transcript|Расшифровки нет/u);
  assert.match(joined, /timed out|не завершилась/u);

  // 2. Hanging getFile fails clearly and notifies the user instead of stalling silently.
  const notices: string[] = [];
  const hangingGetFileEffects: TelegramMediaEffects = {
    request: () => new Promise(() => undefined),
    sendMessage: noticeSender((text) => {
      notices.push(text);
      return Promise.resolve();
    }),
    describeImage: () => Promise.resolve(""),
    chatModelSeesImages: () => Promise.resolve(true),
    transcribe: () => Promise.resolve("unused"),
  };
  const timedOutGetFile = await processMediaPart(
    hangingGetFileEffects,
    { message_id: 3 },
    {
      tag: "voice",
      fileId: "voice-getfile-hang-1",
      fileUniqueId: "voice-getfile-hang-uniq-1",
      mimeType: "audio/ogg",
      transcribe: true,
    },
    { getFileTimeoutMs: 80 },
  );
  assert.equal(timedOutGetFile.kind, "error");
  assert.equal(notices.length, 1);
  assert.match(notices[0], /getFile/u);
});
