// Deepgram: транскрипция голоса/видео (nova-3, language=multi). Пара с vision.ts —
// вторая половина «понять присланный файл», которую канал приносит в inbound-пайплайн.
// Тело запроса — сырые байты, ответ → results.channels[0].alternatives[0].transcript.

// Имена и термины владельца (DEEPGRAM_KEYTERMS, через запятую) уходят в запрос параметром
// keyterm, по одному на слово: так nova-3 пишет их одинаково, а не «OJ» в одном голосовом и
// «О, Джей» в другом (Keyterm Prompting). Лимит у Deepgram — 500 токенов на все keyterm
// запроса вместе, сверх него отказ «Keyterm limit exceeded» получает весь запрос, и голосовое
// остаётся без расшифровки. Как Deepgram считает токены, документация не пишет; при любом
// разбиении, где токен занимает хотя бы байт, 500 байт UTF-8 — не больше 500 токенов, поэтому
// слова идут в запрос, пока их вместе не больше 500 байт. Число слов отдельно: Deepgram
// советует держать 20–50 самых важных.
export const KEYTERMS_LIMIT = 50;
export const KEYTERMS_BYTES = 500;

/**
 * Слова из значения DEEPGRAM_KEYTERMS: разделитель — запятая (и перевод строки, если список
 * вставили столбиком), края обрезаны, повторы выброшены, порядок владельца сохранён. Кусок
 * без единой буквы и цифры («-», «--», «...») — не имя: Deepgram нечего по нему писать, а «-»
 * на экране «Голос» значит «очистить». Этим же разбором экран нормализует ввод перед записью
 * в .env.
 */
export function parseKeyterms(raw: string | undefined): string[] {
  const terms = new Set<string>();
  for (const part of (raw ?? "").split(/[,\n]/u)) {
    const term = part.trim();
    if (/[\p{L}\p{N}]/u.test(term)) terms.add(term);
  }
  return [...terms];
}

/**
 * Слова, которые уходят в запрос: первые по порядку владельца, пока их не больше
 * KEYTERMS_LIMIT и вместе не больше KEYTERMS_BYTES байт UTF-8. Первое не поместившееся слово
 * обрывает список: короткие после него не подбираются, порядок остаётся порядком важности.
 */
export function keytermsForRequest(terms: string[]): string[] {
  const kept: string[] = [];
  let bytes = 0;
  for (const term of terms) {
    bytes += Buffer.byteLength(term, "utf8");
    if (kept.length === KEYTERMS_LIMIT || bytes > KEYTERMS_BYTES) break;
    kept.push(term);
  }
  return kept;
}

// Хвост запроса с keyterm; без настройки — пустая строка, и запрос совпадает с прежним байт в байт.
function keytermQuery(raw: string | undefined): string {
  const terms = parseKeyterms(raw);
  const kept = keytermsForRequest(terms);
  if (kept.length < terms.length)
    // Только счёт: сами слова — имена людей владельца, им в журнале не место.
    console.warn(
      `[transcribe] DEEPGRAM_KEYTERMS: в запрос идут ${kept.length} из ${terms.length} ` +
        `(не больше ${KEYTERMS_LIMIT} слов и ${KEYTERMS_BYTES} байт)`,
    );
  return kept.map((term) => `&keyterm=${encodeURIComponent(term)}`).join("");
}

const TRANSCRIBE_TIMEOUT_MS = 120_000;
const MIN_TRANSCRIBE_TIMEOUT_MS = 100;
const LOCAL_ASR_DEFAULT_PATH = "/v1/audio/transcriptions";

function resolveTranscribeTimeoutMs(
  env: Readonly<Record<string, string | undefined>>,
  primaryKey: "LOCAL_ASR_TIMEOUT_MS" | "VOICE_TRANSCRIBE_TIMEOUT_MS",
): number {
  const raw = (env[primaryKey] ?? env.VOICE_TRANSCRIBE_TIMEOUT_MS ?? "").trim();
  if (!raw) return TRANSCRIBE_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < MIN_TRANSCRIBE_TIMEOUT_MS) {
    return TRANSCRIBE_TIMEOUT_MS;
  }
  return Math.min(Math.trunc(parsed), TRANSCRIBE_TIMEOUT_MS);
}

export function isVoiceTranscriptionConfigured(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return Boolean(
    (env.LOCAL_ASR_URL ?? "").trim() || (env.DEEPGRAM_API_KEY ?? "").trim(),
  );
}

/**
 * Normalizes `LOCAL_ASR_URL`: accepts either a full endpoint
 * (e.g. `http://127.0.0.1:44130/v1/audio/transcriptions`) or a bare base URL
 * (e.g. `http://127.0.0.1:44130`), appending `/v1/audio/transcriptions` for bare bases.
 */
export function resolveLocalAsrUrl(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname === "" || parsed.pathname === "/") {
      parsed.pathname = LOCAL_ASR_DEFAULT_PATH;
      return parsed.toString();
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

export async function transcribeViaLocalAsr(
  audio: ArrayBuffer,
  endpointUrl: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string> {
  if (audio.byteLength === 0) {
    throw new Error("Empty audio payload");
  }
  const form = new FormData();
  form.append("file", new Blob([audio], { type: "audio/ogg" }), "voice.ogg");
  const model = (env.LOCAL_ASR_MODEL ?? "gigaam").trim() || "gigaam";
  form.append("model", model);
  form.append("response_format", "json");
  const lang = (env.LOCAL_ASR_LANGUAGE ?? "").trim();
  if (lang && lang.toLowerCase() !== "multi") {
    form.append("language", lang);
  }

  const headers: Record<string, string> = {};
  const bearer = (
    env.LOCAL_ASR_API_KEY ??
    env.LOCAL_ASR_BEARER_TOKEN ??
    ""
  ).trim();
  if (bearer) {
    headers.Authorization = `Bearer ${bearer}`;
  }

  const timeoutMs = resolveTranscribeTimeoutMs(env, "LOCAL_ASR_TIMEOUT_MS");
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetch(endpointUrl, {
      redirect: "error",
      signal,
      method: "POST",
      headers,
      body: form,
    });
    if (!res.ok) throw new Error(`Local ASR HTTP ${res.status}`);
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("application/json")) {
      const json = (await res.json()) as { text?: unknown };
      return typeof json.text === "string" ? json.text : "";
    }
    const rawBody = await res.text();
    try {
      const parsed = JSON.parse(rawBody) as { text?: unknown };
      if (typeof parsed.text === "string") return parsed.text;
    } catch {
      /* plain text response */
    }
    return rawBody.trim();
  } catch (error) {
    if (signal.aborted)
      throw new Error(
        `Local ASR не ответил за ${Math.max(1, Math.round(timeoutMs / 1000))} с`,
        { cause: error },
      );
    throw error;
  }
}

export async function transcribe(audio: ArrayBuffer): Promise<string> {
  if (audio.byteLength === 0) {
    throw new Error("Empty audio payload");
  }
  const localAsrUrl = resolveLocalAsrUrl(process.env.LOCAL_ASR_URL);
  if (localAsrUrl !== null) {
    return transcribeViaLocalAsr(audio, localAsrUrl, process.env);
  }
  const apiKey = (process.env.DEEPGRAM_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error("Voice transcription is not configured");
  }
  const language = process.env.DEEPGRAM_LANGUAGE || "multi";
  const url =
    `https://api.deepgram.com/v1/listen?model=nova-3&language=${language}` +
    `&punctuate=true&smart_format=true` +
    keytermQuery(process.env.DEEPGRAM_KEYTERMS);
  const timeoutMs = resolveTranscribeTimeoutMs(
    process.env,
    "VOICE_TRANSCRIBE_TIMEOUT_MS",
  );
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetch(url, {
      signal,
      method: "POST",
      headers: {
        Authorization: `Token ${apiKey}`,
        "Content-Type": "application/octet-stream",
      },
      body: audio,
    });
    if (!res.ok) throw new Error(`Deepgram HTTP ${res.status}`);
    const json = (await res.json()) as {
      results?: {
        channels?: Array<{ alternatives?: Array<{ transcript?: string }> }>;
      };
    };
    return json.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "";
  } catch (error) {
    if (signal.aborted)
      throw new Error(
        `Deepgram не ответил за ${Math.max(1, Math.round(timeoutMs / 1000))} с`,
        { cause: error },
      );
    throw error;
  }
}
