import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { isNonOwnerAuth, resolveScopeFromAuth } from "../lib/hilbert-scope.ts";

function resolveTelegramApiBase(env: NodeJS.ProcessEnv): string {
  const custom = (env.TG_SIM_API_URL ?? env.TELEGRAM_API_BASE_URL ?? "").trim();
  return (custom || "https://api.telegram.org").replace(/\/+$/u, "");
}

export async function runSendVoice(
  input: { readonly text: string; readonly voice?: string },
  options: {
    readonly chatId: string;
    readonly isOwner: boolean;
    readonly signal?: AbortSignal;
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<Record<string, unknown>> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  if (!options.isOwner && env.HILBERT_ALLOW_GUEST_VOICE !== "1") {
    return { ok: false, error: "Voice replies are enabled for owner chats only." };
  }

  const localTts = (env.LOCAL_TTS_URL ?? "").trim();
  const openaiKey = (env.OPENAI_API_KEY ?? "").trim();
  if (!localTts && !openaiKey) {
    return {
      ok: false,
      error: "TTS unavailable: configure LOCAL_TTS_URL or OPENAI_API_KEY.",
    };
  }

  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(45_000)])
    : AbortSignal.timeout(45_000);

  const endpoint = localTts
    ? localTts.replace(/\/+$/u, "").endsWith("/audio/speech")
      ? localTts.replace(/\/+$/u, "")
      : `${localTts.replace(/\/+$/u, "")}/v1/audio/speech`
    : "https://api.openai.com/v1/audio/speech";

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const token = localTts
    ? (env.LOCAL_TTS_API_KEY ?? "").trim()
    : openaiKey;
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      signal,
      body: JSON.stringify({
        model: (env.TTS_MODEL || (localTts ? "piper" : "gpt-4o-mini-tts")).trim(),
        voice: input.voice || (env.TTS_VOICE || "onyx").trim(),
        input: input.text,
        response_format: "opus",
      }),
    });
    if (!res.ok) return { ok: false, error: `TTS HTTP ${res.status}` };
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length === 0) return { ok: false, error: "TTS returned empty audio" };

    const outDir = join(env.ASSISTANT_TMP || join(tmpdir(), "hilbert-media"), "voice");
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const filePath = join(outDir, `hilbert-${Date.now()}-${randomBytes(4).toString("hex")}.ogg`);
    writeFileSync(filePath, bytes, { mode: 0o600 });

    let delivered = false;
    const botToken = (env.TELEGRAM_BOT_TOKEN ?? "").trim();
    if (botToken && options.chatId && options.chatId !== "0") {
      const form = new FormData();
      form.append("chat_id", options.chatId);
      form.append(
        "voice",
        new Blob([new Uint8Array(bytes)], { type: "audio/ogg" }),
        "hilbert.ogg",
      );
      const tgRes = await fetchImpl(
        `${resolveTelegramApiBase(env)}/bot${botToken}/sendVoice`,
        { method: "POST", body: form, signal },
      ).catch(() => null);
      delivered = Boolean(tgRes?.ok);
    }

    return {
      ok: true,
      bytes: bytes.length,
      filePath,
      deliveredToTelegram: delivered,
    };
  } catch (error) {
    return {
      ok: false,
      error: `TTS failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export default defineTool({
  description:
    "Synthesize and send a short voice note (OGG/Opus) to the current Telegram chat when the user explicitly asks for an audio/voice reply.",
  inputSchema: z.object({
    text: z.string().min(1).max(1500).describe("Spoken script text (concise, natural speech)"),
    voice: z.string().max(40).optional(),
  }),
  async execute(input, ctx) {
    const scope = resolveScopeFromAuth(ctx.session.auth);
    return runSendVoice(input, {
      chatId: scope.chatId,
      isOwner: !isNonOwnerAuth(ctx.session.auth),
      signal: ctx.abortSignal,
    });
  },
});
