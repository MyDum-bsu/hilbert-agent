import { defineTool } from "eve/tools";
import { z } from "zod";
import { resolveScopeFromAuth } from "../lib/hilbert-scope.ts";

const CURATED_REACTIONS: Record<string, string> = {
  celebrate: "🎉",
  laugh: "😂",
  thinking: "🤔",
  fire: "🔥",
  thumbsup: "👍",
  mindblown: "🤯",
  facepalm: "🤦",
  clap: "👏",
  cool: "😎",
  ok: "👌",
};

const lastGifSentByChat = new Map<string, number>();
const DEFAULT_GIF_COOLDOWN_MS = 45_000;

export function resetGifCooldownForTests(): void {
  lastGifSentByChat.clear();
}

function resolveTelegramApiBase(env: NodeJS.ProcessEnv): string {
  const custom = (env.TG_SIM_API_URL ?? env.TELEGRAM_API_BASE_URL ?? "").trim();
  return (custom || "https://api.telegram.org").replace(/\/+$/u, "");
}

async function lookupGifUrl(
  query: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<{ readonly provider: string; readonly url: string } | null> {
  const klipyKey = (env.KLIPY_API_KEY ?? "").trim();
  if (klipyKey) {
    const res = await fetchImpl(
      `https://api.klipy.com/api/v1/${encodeURIComponent(klipyKey)}/gifs/search?q=${encodeURIComponent(query)}&per_page=5&content_filter=medium`,
      { signal },
    );
    if (res.ok) {
      const json = (await res.json()) as {
        data?: { data?: Array<{ file?: { hd?: { gif?: { url?: string } }; md?: { gif?: { url?: string } } } }> };
      };
      const item = json.data?.data?.[0];
      const url = item?.file?.md?.gif?.url ?? item?.file?.hd?.gif?.url;
      if (url?.startsWith("https://")) return { provider: "klipy", url };
    }
  }

  const tenorKey = (env.TENOR_API_KEY ?? "").trim();
  if (tenorKey) {
    const res = await fetchImpl(
      `https://tenor.googleapis.com/v2/search?q=${encodeURIComponent(query)}&key=${encodeURIComponent(tenorKey)}&limit=5&contentfilter=medium&media_filter=gif`,
      { signal },
    );
    if (res.ok) {
      const json = (await res.json()) as {
        results?: Array<{ media_formats?: { gif?: { url?: string } } }>;
      };
      const url = json.results?.[0]?.media_formats?.gif?.url;
      if (url?.startsWith("https://")) return { provider: "tenor", url };
    }
  }

  const giphyKey = (env.GIPHY_API_KEY ?? "").trim();
  if (giphyKey) {
    const res = await fetchImpl(
      `https://api.giphy.com/v1/gifs/search?api_key=${encodeURIComponent(giphyKey)}&q=${encodeURIComponent(query)}&limit=5&rating=pg`,
      { signal },
    );
    if (res.ok) {
      const json = (await res.json()) as {
        data?: Array<{ images?: { downsized?: { url?: string }; original?: { url?: string } } }>;
      };
      const url =
        json.data?.[0]?.images?.downsized?.url ?? json.data?.[0]?.images?.original?.url;
      if (url?.startsWith("https://")) return { provider: "giphy", url };
    }
  }

  return null;
}

export async function runSendGif(
  input: { readonly query: string; readonly mood?: string; readonly explicit?: boolean },
  options: {
    readonly chatId: string;
    readonly signal?: AbortSignal;
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
    readonly nowMs?: number;
  },
): Promise<Record<string, unknown>> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowMs = options.nowMs ?? Date.now();
  const prev = lastGifSentByChat.get(options.chatId);

  if (!input.explicit && prev !== undefined && nowMs - prev < DEFAULT_GIF_COOLDOWN_MS) {
    return {
      ok: false,
      error: "GIF cooldown active for this chat; skip reaction or wait a moment.",
    };
  }

  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000);

  const gif = await lookupGifUrl(input.query, env, fetchImpl, signal).catch(() => null);
  const botToken = (env.TELEGRAM_BOT_TOKEN ?? "").trim();

  if (gif) {
    let delivered = false;
    if (botToken && options.chatId && options.chatId !== "0") {
      const res = await fetchImpl(
        `${resolveTelegramApiBase(env)}/bot${botToken}/sendAnimation`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: options.chatId, animation: gif.url }),
          signal,
        },
      ).catch(() => null);
      delivered = Boolean(res?.ok);
    }
    lastGifSentByChat.set(options.chatId, nowMs);
    return {
      ok: true,
      kind: "gif",
      provider: gif.provider,
      url: gif.url,
      deliveredToTelegram: delivered,
    };
  }

  const moodKey = (input.mood ?? input.query).toLowerCase().trim();
  const emoji =
    CURATED_REACTIONS[moodKey] ??
    Object.entries(CURATED_REACTIONS).find(([k]) => moodKey.includes(k))?.[1] ??
    "👍";
  lastGifSentByChat.set(options.chatId, nowMs);
  return {
    ok: true,
    kind: "reaction_fallback",
    emoji,
    note: "No GIF API key configured (KLIPY_API_KEY / TENOR_API_KEY / GIPHY_API_KEY); returned curated reaction emoji.",
  };
}

export default defineTool({
  description:
    "Send a matching GIF (via Klipy/Tenor/Giphy) or curated emoji reaction to the current chat. " +
    "Use when requested or when a quick visual reaction fits the moment.",
  inputSchema: z.object({
    query: z.string().min(1).max(120).describe("Short English search query for the GIF"),
    mood: z
      .string()
      .max(40)
      .optional()
      .describe("Optional reaction mood (celebrate, laugh, thinking, fire, mindblown, facepalm, clap, cool)"),
    explicit: z
      .boolean()
      .optional()
      .describe("True if the user directly asked for a GIF"),
  }),
  async execute(input, ctx) {
    const scope = resolveScopeFromAuth(ctx.session.auth);
    return runSendGif(input, {
      chatId: scope.chatId,
      signal: ctx.abortSignal,
    });
  },
});
