import { isRecord } from "../../packages/guards/index.ts";
import { deadline, readJson, type Env, type IO } from "./io.ts";
import { claimGif, gifMood, type Mood } from "./gif-taste-gate.ts";
import { mediaTurn, telegramMedia } from "./media.ts";
import type { Invocation } from "./tools.ts";

// Provider queries are fixed. The model, a forwarded message and the
// original user text cannot send a private search term to a GIF index.
const reactions: Record<Mood, { word: string; emoji: string; match: RegExp }> =
  {
    celebrate: {
      word: "happy cat celebration",
      emoji: "🎉",
      match:
        /\b(?:congrats|celebrate|celebration|dancing|dance|yay|victory|hooray|cheer|party)\b/iu,
    },
    laugh: {
      word: "laughing cat",
      emoji: "😁",
      match: /\b(?:lol|haha|laugh|laughing|giggle|funny)\b/iu,
    },
    thanks: {
      word: "grateful cat thank you",
      emoji: "❤",
      match: /\b(?:thank you|thanks|grateful|thankful|appreciate)\b/iu,
    },
    surprise: {
      word: "surprised cat wow",
      emoji: "🤯",
      match: /\b(?:wow|amazed|surprise|surprised|amazing|shocked)\b/iu,
    },
    agree: {
      word: "cat nod yes",
      emoji: "👍",
      match: /\b(?:yes|yep|agree|nod|nodding|okay|ok|thumbs up|approve)\b/iu,
    },
  };
const providers = {
  klipy: {
    key: "KLIPY_API_KEY",
    url: "https://api.klipy.com/v2/search",
    host: /^static[12]?\.klipy\.com$/u,
    label: "Powered by KLIPY",
  },
  tenor: {
    key: "TENOR_API_KEY",
    url: "https://tenor.googleapis.com/v2/search",
    host: /^media\d*\.tenor\.com$/u,
    label: "via Tenor",
  },
  giphy: {
    key: "GIPHY_API_KEY",
    url: "https://api.giphy.com/v1/gifs/search",
    host: /^media\d*\.giphy\.com$/u,
    label: "Powered by GIPHY",
  },
};
type Provider = keyof typeof providers;
const record = (x: unknown): Record<string, unknown> => (isRecord(x) ? x : {});
const names: Provider[] = ["klipy", "tenor", "giphy"];

function providerFor(env: Env) {
  return names.find(
    (p) =>
      (!env.HILBERT_GIF_PROVIDER || env.HILBERT_GIF_PROVIDER === p) &&
      env[providers[p].key],
  );
}

function candidate(row: Record<string, unknown>, p: Provider, mood: Mood) {
  if (
    row.is_ad ||
    row.is_sticker ||
    row.is_nsfw ||
    row.nsfw ||
    row.has_audio ||
    (row.type !== undefined && row.type !== "gif") ||
    (row.flags !== undefined &&
      (!Array.isArray(row.flags) || row.flags.length > 0)) ||
    ((p === "giphy" || row.rating !== undefined) && row.rating !== "g")
  )
    return;
  const describe = [
    row.title,
    row.content_description,
    row.alt_text,
    ...(Array.isArray(row.tags) ? (row.tags as unknown[]) : []),
  ]
    .filter((x): x is string => typeof x === "string")
    .join(" ")
    .normalize("NFKC")
    .replace(/[_-]/gu, " ");
  // Strict provider filter plus independent metadata checks. Unknown, noisy
  // or off-topic results fall back to a curated Telegram emoji.
  if (
    describe.length > 600 ||
    !reactions[mood].match.test(describe) ||
    !/\b(?:cat|cats|kitty|kitten|dog|puppy|panda|penguin|otter|bunny|hamster|corgi|duck)\b/iu.test(
      describe,
    ) ||
    /(?:[\p{Cc}\p{Cf}<>]|https?:|nsfw|explicit|violence|nud[ei]|porn|sexy?|bikini|adult|gore|dr[au]nk|weapon|death|blood|kill|gun|drug|hate|fight|crying|sad|angry|scared|scary|sarcas|middle finger|rude|fuck|shit|bitch|suicid|horror|injur|abuse|hurt)/iu.test(
      describe,
    )
  )
    return;
  const data =
    p === "giphy"
      ? record(record(row.images).downsized)
      : record(record(row.media_formats).gif);
  const raw = data.url;
  if (
    typeof raw !== "string" ||
    raw.length > 1024 ||
    !raw.startsWith("https://") ||
    /[\s\p{Cf}\p{Cc}<>\\#]/u.test(raw) ||
    (data.size !== undefined &&
      !(Number(data.size) > 0 && Number(data.size) <= 5_000_000))
  )
    return;
  try {
    const url = new URL(raw);
    if (
      !providers[p].host.test(url.hostname) ||
      url.port ||
      url.username ||
      url.password ||
      !/^[\w./~-]+\.gif$/iu.test(url.pathname) ||
      Array.from(url.searchParams.keys()).some((k) =>
        /token|key|secret|pass/iu.test(k),
      )
    )
      return;
    return raw;
  } catch {
    return;
  }
}

export async function searchGif(mood: Mood, io: IO = {}) {
  const env = io.env ?? process.env;
  const p = providerFor(env);
  if (!p) return;
  const provider = providers[p];
  const key = env[provider.key]!;
  const url = new URL(provider.url);
  const common = { q: reactions[mood].word, limit: "8" };
  url.search = new URLSearchParams(
    p === "giphy"
      ? { ...common, api_key: key, rating: "g", lang: "en" }
      : {
          ...common,
          key,
          client_key: "hilbert",
          contentfilter: "high",
          media_filter: "gif",
          locale: "en_US",
        },
  ).toString();
  try {
    const body = record(
      await readJson(
        await (io.fetchImpl ?? fetch)(url, {
          redirect: "error",
          signal: deadline(1400, io.signal),
        }),
      ),
    );
    const items = p === "giphy" ? body.data : body.results;
    if (!Array.isArray(items)) return;
    for (const item of items.slice(0, 8)) {
      const animation = candidate(record(item), p, mood);
      if (animation && !animation.includes(key))
        return { animation, caption: provider.label };
    }
  } catch {
    // A provider URL carries its credential. Never echo it to the caller.
  }
}

export async function sendGif(call: Invocation, io: IO = {}) {
  const turn = mediaTurn(call);
  const mood = gifMood(call.actor.attributes?.iva_gif_mood);
  if (!mood) return { sent: false, reason: "taste_gate" };
  const transport = { ...io, signal: call.signal };
  if (!(await claimGif(turn, mood, Date.now(), false)))
    return { sent: false, reason: "taste_gate" };
  const result = await searchGif(mood, transport);
  if (!(await claimGif(turn, mood)))
    return { sent: false, reason: "taste_gate" };
  try {
    if (result) {
      await telegramMedia(turn, "sendAnimation", result, transport);
      return { sent: true, kind: "animation" };
    }
    await telegramMedia(
      turn,
      "setMessageReaction",
      {
        reaction: JSON.stringify([
          { type: "emoji", emoji: reactions[mood].emoji },
        ]),
      },
      transport,
    );
    return { sent: true, kind: "reaction" };
  } catch {
    // A timeout has an unknown delivery outcome. Do not double-post.
    return { sent: false, reason: "delivery_unconfirmed" };
  }
}
