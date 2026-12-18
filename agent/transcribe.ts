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

export function transcribeTimeoutMs(): number {
  const n = Number(process.env.TRANSCRIBE_TIMEOUT_MS?.trim() || 120_000);
  return Number.isFinite(n) ? Math.min(300_000, Math.max(5_000, Math.trunc(n))) : 120_000;
}

async function transcribeViaLocalAsr(
  audio: ArrayBuffer,
  baseUrl: string,
  signal: AbortSignal,
): Promise<string> {
  const endpoint = baseUrl.replace(/\/+$/u, "").endsWith("/audio/transcriptions")
    ? baseUrl.replace(/\/+$/u, "")
    : `${baseUrl.replace(/\/+$/u, "")}/v1/audio/transcriptions`;
  const form = new FormData();
  form.append(
    "file",
    new Blob([audio], { type: "audio/ogg" }),
    "voice.ogg",
  );
  form.append("model", (process.env.LOCAL_ASR_MODEL || "gigaam").trim());
  if (process.env.LOCAL_ASR_LANGUAGE?.trim()) {
    form.append("language", process.env.LOCAL_ASR_LANGUAGE.trim());
  }
  const headers: Record<string, string> = {};
  const bearer = (
    process.env.LOCAL_ASR_BEARER_TOKEN ||
    process.env.LOCAL_ASR_API_KEY ||
    ""
  ).trim();
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  const res = await fetch(endpoint, { method: "POST", headers, body: form, signal });
  if (!res.ok) throw new Error(`Local ASR HTTP ${res.status}`);
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const json = (await res.json()) as { text?: unknown; transcript?: unknown };
    return typeof json.text === "string"
      ? json.text.trim()
      : typeof json.transcript === "string"
        ? json.transcript.trim()
        : "";
  }
  return (await res.text()).trim();
}

async function transcribeViaGemini(
  audio: ArrayBuffer,
  apiKey: string,
  signal: AbortSignal,
): Promise<string> {
  const model = (process.env.GEMINI_ASR_MODEL || "gemini-4-hydrogen").trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            {
              text: "Transcribe this audio accurately in its original language(s). Output ONLY the plain transcript text with proper punctuation, no commentary.",
            },
            {
              inline_data: {
                mime_type: "audio/ogg",
                data: Buffer.from(audio).toString("base64"),
              },
            },
          ],
        },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Gemini ASR HTTP ${res.status}`);
  const json = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  return (
    json.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? "")
      .join("")
      .trim() ?? ""
  );
}

export async function transcribe(
  audio: ArrayBuffer | Uint8Array,
  options?: { signal?: AbortSignal },
): Promise<string> {
  if (ArrayBuffer.isView(audio)) audio = new Uint8Array(audio).buffer;
  const timeoutMs = transcribeTimeoutMs();
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  signal.throwIfAborted();
  const localUrl = (process.env.LOCAL_ASR_URL ?? "").trim();
  if (localUrl) {
    return transcribeViaLocalAsr(audio, localUrl, signal);
  }
  if (process.env.LOCAL_ASR_ONLY === "1") throw new Error("Local ASR is not configured");
  const deepgramKey = (process.env.DEEPGRAM_API_KEY ?? "").trim();
  const geminiKey = (process.env.GEMINI_API_KEY ?? "").trim();
  if (!deepgramKey && geminiKey) {
    return transcribeViaGemini(audio, geminiKey, signal);
  }

  const language = process.env.DEEPGRAM_LANGUAGE || "multi";
  const url =
    `https://api.deepgram.com/v1/listen?model=nova-3&language=${language}` +
    `&punctuate=true&smart_format=true` +
    keytermQuery(process.env.DEEPGRAM_KEYTERMS);
  try {
    const res = await fetch(url, {
      signal,
      method: "POST",
      headers: {
        Authorization: `Token ${process.env.DEEPGRAM_API_KEY ?? ""}`,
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
    options?.signal?.throwIfAborted();
    if (signal.aborted)
      throw new Error(`Deepgram не ответил за ${timeoutMs / 1000} с`, { cause: error });
    throw error;
  }
}
