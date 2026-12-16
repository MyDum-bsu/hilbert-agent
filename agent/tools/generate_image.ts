import { randomBytes } from "node:crypto";
import { safeReadFileBuffer, safeWriteFileAtomic } from "../lib/safe-fs.ts";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { isNonOwnerAuth, resolveScopeFromAuth } from "../lib/hilbert-scope.ts";

// Canonical image generation model per models-canon.md.
export const DEFAULT_IMAGE_MODEL = "gemini-nano-banana-3";
const ALLOWED_IMAGE_MODELS = new Set([
  "gemini-nano-banana-3",
  "gemini-nano-banana-2.1",
]);
const MAX_IMAGES_PER_HOUR_DEFAULT = 12;
const recentImageTimestamps: number[] = [];

export function resetImageRateLimitForTests(): void {
  recentImageTimestamps.length = 0;
}

function checkImageBudget(env: NodeJS.ProcessEnv, nowMs = Date.now()): boolean {
  const limit = Math.max(
    1,
    Number(env.HILBERT_MAX_IMAGES_PER_HOUR) || MAX_IMAGES_PER_HOUR_DEFAULT,
  );
  const cutoff = nowMs - 60 * 60_000;
  while (recentImageTimestamps.length > 0 && recentImageTimestamps[0] < cutoff) {
    recentImageTimestamps.shift();
  }
  if (recentImageTimestamps.length >= limit) return false;
  recentImageTimestamps.push(nowMs);
  return true;
}

function resolveTelegramApiBase(env: NodeJS.ProcessEnv): string {
  const custom = (env.TG_SIM_API_URL ?? env.TELEGRAM_API_BASE_URL ?? "").trim();
  return (custom || "https://api.telegram.org").replace(/\/+$/u, "");
}

async function sendTelegramPhoto(
  chatId: string,
  bytes: Buffer,
  mimeType: string,
  caption: string | undefined,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<boolean> {
  const token = (env.TELEGRAM_BOT_TOKEN ?? "").trim();
  if (!token || !chatId || chatId === "0") return false;
  const ext = mimeType.includes("png") ? "png" : "jpg";
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append("photo", new Blob([new Uint8Array(bytes)], { type: mimeType }), `hilbert.${ext}`);
  if (caption) form.append("caption", caption.slice(0, 1000));
  const res = await fetch(`${resolveTelegramApiBase(env)}/bot${token}/sendPhoto`, {
    method: "POST",
    body: form,
    signal,
  });
  return res.ok;
}

function imageMime(raw: Buffer): string | null {
  if (raw.length > 4 * 1024 * 1024) return null;
  if (raw.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (raw.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (raw.toString("latin1", 0, 4) === "RIFF" && raw.toString("latin1", 8, 12) === "WEBP")
    return "image/webp";
  return null;
}

export async function runImageGeneration(
  input: {
    readonly prompt: string;
    readonly aspect_ratio?: "1:1" | "3:2" | "16:9" | "9:16" | "4:3";
    readonly source_image_path?: string;
    readonly caption?: string;
  },
  options: {
    readonly vaultDir?: string;
    readonly chatId: string;
    readonly isOwner: boolean;
    readonly signal?: AbortSignal;
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<Record<string, unknown>> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  if (!options.isOwner && env.HILBERT_ALLOW_GUEST_IMAGES !== "1") {
    return { ok: false, error: "Image generation is enabled for owner chats only." };
  }
  const apiKey = (env.GEMINI_API_KEY ?? "").trim();
  if (!apiKey) {
    return {
      ok: false,
      error: "Image generation unavailable: GEMINI_API_KEY is not configured.",
    };
  }
  if (!checkImageBudget(env)) {
    return {
      ok: false,
      error: "Hourly image generation budget reached. Try again later.",
    };
  }

  const requestedModel = (env.HILBERT_IMAGE_MODEL ?? "").trim();
  const model = ALLOWED_IMAGE_MODELS.has(requestedModel)
    ? requestedModel
    : DEFAULT_IMAGE_MODEL;

  const parts: Array<Record<string, unknown>> = [{ text: input.prompt }];
  const vault = options.vaultDir ?? env.ASSISTANT_VAULT_DIR;
  if (input.source_image_path) {
    try {
      if (!vault) throw new Error("Missing vault");
      const raw = safeReadFileBuffer(resolve(vault), input.source_image_path, 4 * 1024 * 1024);
      const mime = imageMime(raw);
      if (!mime) throw new Error("Invalid format");
      parts.push({ inline_data: { mime_type: mime, data: raw.toString("base64") } });
    } catch {
      return { ok: false, error: "Invalid source image" };
    }
  }

  const timeoutSignal = AbortSignal.timeout(90_000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  try {
    const res = await fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts }],
          generationConfig: {
            responseModalities: ["IMAGE", "TEXT"],
            ...(input.aspect_ratio
              ? { imageConfig: { aspectRatio: input.aspect_ratio } }
              : {}),
          },
        }),
      },
    );
    if (!res.ok) {
      return { ok: false, error: `Image API HTTP ${res.status} (${model})` };
    }
    const json = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            inlineData?: { mimeType?: string; data?: string };
            inline_data?: { mime_type?: string; data?: string };
          }>;
        };
      }>;
    };
    const allParts = json.candidates?.[0]?.content?.parts ?? [];
    const imgPart = allParts.find((p) => p.inlineData?.data || p.inline_data?.data);
    const b64 = imgPart?.inlineData?.data ?? imgPart?.inline_data?.data;

    if (!b64) {
      return { ok: false, error: "Image API returned no image bytes." };
    }
    const bytes = Buffer.from(b64, "base64");
    const mimeType = imageMime(bytes);
    if (!mimeType) return { ok: false, error: "Invalid generated image" };
    const root = resolve(vault || env.ASSISTANT_TMP || join(tmpdir(), "hilbert-media"));
    const ext = mimeType === "image/jpeg" ? "jpg" : mimeType.slice(6);
    const filePath = join(
      root,
      vault ? "generated" : "images",
      `hilbert-${Date.now()}-${randomBytes(4).toString("hex")}.${ext}`,
    );
    signal.throwIfAborted();
    safeWriteFileAtomic(root, filePath, bytes);

    const delivered = await sendTelegramPhoto(
      options.chatId,
      bytes,
      mimeType,
      input.caption,
      env,
      signal,
    ).catch(() => false);

    return {
      ok: true,
      model,
      mimeType,
      bytes: bytes.length,
      filePath,
      deliveredToTelegram: delivered,
    };
  } catch (error) {
    return {
      ok: false,
      error: `Image generation failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export default defineTool({
  description:
    "Generate a new image or edit an existing image using Gemini Nano Banana 3 and send it to the current chat. " +
    "Pass source_image_path when editing a previously uploaded or generated image.",
  inputSchema: z.object({
    prompt: z.string().min(3).max(2000).describe("Visual description or focused edit instructions"),
    aspect_ratio: z.enum(["1:1", "3:2", "16:9", "9:16", "4:3"]).optional(),
    source_image_path: z
      .string()
      .optional()
      .describe("Optional local path to an image to edit"),
    caption: z.string().max(500).optional().describe("Optional short Telegram photo caption"),
  }),
  async execute(input, ctx) {
    const scope = resolveScopeFromAuth(ctx.session.auth);
    return runImageGeneration(input, {
      vaultDir: scope.vaultDir,
      chatId: scope.chatId,
      isOwner: !isNonOwnerAuth(ctx.session.auth),
      signal: ctx.abortSignal,
    });
  },
});
