import {
  resolveOpenCodeProtocol,
  type OpenCodeProtocol,
} from "@iva/opencode-protocol";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import {
  OWNER_DM_RELAY_TOOL_NAMES,
  OWNER_FACTORY_TOOL_NAMES,
  type OwnerFactoryCall,
} from "./lib/factory-handoff-relay.ts";
import {
  assertSafeScopedProxyTokenFile,
  isValidOwnerProxyTokenFile,
  OWNER_PROXY_TOKEN,
  PUBLIC_PROXY_TOKEN,
} from "./lib/owner-token-guard.ts";
import {
  OWNER_DM_PRIVILEGED_TOOL_NAMES,
  type PrivilegedToolCall,
} from "./lib/privileged-tool-relay.ts";
import { sendFile } from "./tools/send_file.ts";
import { resolveVaultToolRoot } from "./lib/vault-file-search.ts";
import type { TelegramRole } from "./lib/telegram-scope.ts";
import {
  isOwnerUserId,
  ownerFactoryGroupId,
} from "./lib/telegram-allowlist.ts";
import { authorizedDelivery, scopedGuidance } from "./lib/scoped-prompt.ts";
import { outputPrivacyGuardMiddleware } from "./lib/output-privacy-guard.ts";
import {
  APICallError,
  wrapLanguageModel,
  type LanguageModelMiddleware,
} from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  imageMediaType,
  imageRefsIn,
  MAX_ATTACHED_IMAGES,
  MAX_ATTACHED_IMAGE_BYTES,
  MAX_IMAGE_BYTES,
} from "./lib/attachment-ref.ts";
import { withAttachmentFile } from "./lib/telegram-media-cache.ts";
import { makeClaudeCliModel } from "./lib/claude-cli.ts";
import {
  makeAntigravityAcpModel,
  type AcpMcpServer,
  type AcpPermissionProfile,
  type AcpThinkingEffort,
} from "./lib/antigravity-acp.ts";
import { dataDir } from "./lib/data-dir.ts";
import {
  extractLatestTurnForEffortRouting,
  isAutoEffortRouterEnabled,
  normalizeEffortLevel,
  readExplicitThinkPin,
  routeEffort,
  selectRoutedAntigravityModel,
  type EffortLevel,
  type EffortRouteDecision,
  type RoutedAntigravityModel,
} from "./lib/effort-router.ts";
import { readPluginEnv } from "./lib/plugin-config.ts";
import { expandPluginPlaceholders, readPlugin } from "./lib/plugin-reader.ts";
import {
  pluginDataDir,
  pluginMode,
  pluginRoot,
  readPluginsState,
} from "./lib/plugin-store.ts";
import {
  CODEX_BASE_URL,
  codexAuthHeaders,
  forceRefreshAccessToken,
} from "./lib/codex-auth.ts";
import { providerContextWindow } from "../packages/context-window/index.ts";
import {
  MODEL_PROVIDERS,
  resolveModelProvider,
  type ModelProviderName,
} from "./lib/model-provider.ts";
import { CANONICAL_REASONING_EFFORTS as EFFORTS } from "../packages/reasoning-levels/index.ts";
import { toolNameWireMiddleware } from "./lib/tool-wire-name.ts";
import { repeatGuardMiddleware } from "./lib/repeat-guard.ts";
import { generateViaStream } from "./lib/generate-via-stream.ts";
import { compactionUsageMiddleware, type UsageLabel } from "./lib/usage-tap.ts";
import { isRecord } from "../packages/guards/index.ts";
import {
  chatKeyOf,
  getChatStatus,
  setChatStatusIf,
} from "./lib/run-status.ts";
import { recordTelegramRoutedModel } from "./lib/telegram-turn-start.ts";

type WrappableModel = Parameters<typeof wrapLanguageModel>[0]["model"];
type ModelStreamPart =
  Awaited<
    ReturnType<ReturnType<typeof wrapLanguageModel>["doStream"]>
  >["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

// Единый источник конфигурации провайдера модели. Имя, текстовую и vision-модель выбирает
// resolveModelProvider — раз при старте и одинаково для рантайма и учёта расхода; неизвестное
// MODEL_PROVIDER валит загрузку модуля здесь же, до первого запроса к провайдеру.
// ollama/opencode/openrouter — OpenAI-совместимы (chat/completions, статичный ключ из .env).
// codex — личная подписка OpenAI (ChatGPT): Responses API + OAuth-токен (data/codex-auth.json,
// `iva login`). claude — подписка Claude Pro/Max через установленный Claude Code CLI: ни
// адреса, ни ключа, ход уходит процессу `claude` (agent/lib/claude-cli.ts).
// custom — тот же OpenAI-совместимый провод, но адрес задаёт владелец
// (CUSTOM_BASE_URL): чужой прокси, vLLM, LiteLLM, вендорская подписка. Имена моделей и их
// дефолты живут в agent/lib/model-provider.ts (там же и переменные *_VISION_MODEL); здесь
// остаётся то, что из .env не задаётся ни у кого: адрес и ключ. Окно задаёт общий packages/context-window.
const selected = resolveModelProvider();
const PROVIDER = selected.name;

// Читается ровно в одном месте — PROVIDERS[PROVIDER] ниже, поэтому запись выбранного
// провайдера в поле соседа невозможна. satisfies держит таблицу полной.
const PROVIDERS = {
  ollama: {
    // OLLAMA_BASE_URL — не пользовательская настройка, а шов для тестов: replica-смоук
    // подставляет сюда локальный mock-провайдер (scripts/lib/mock-openai-server.ts).
    baseURL: process.env.OLLAMA_BASE_URL ?? "https://ollama.com/v1",
    apiKey: process.env.OLLAMA_API_KEY,
  },
  opencode: {
    // Продукт переименован Zen → Go, но API живёт на легаси-пути /zen/ (у /go/v1 — 404).
    baseURL: "https://opencode.ai/zen/go/v1",
    apiKey: process.env.OPENCODE_API_KEY,
  },
  openrouter: {
    baseURL: "https://openrouter.ai/api/v1",
    apiKey: process.env.OPENROUTER_API_KEY,
  },
  codex: {
    baseURL: CODEX_BASE_URL,
    apiKey: undefined, // авторизация — OAuth-токен подписки, не статичный ключ (см. codexFetch)
  },
  claude: {
    // Адрес никто не открывает: модель — процесс `claude`, и строка называет вендора в
    // журнале и в провайдер-опциях. Ключа нет намеренно: авторизацию держит CLI (подписка
    // владельца), и ключ в .env увёл бы ход мимо подписки — agent/lib/claude-cli.ts такой
    // .env отвергает, а не молча берёт его.
    baseURL: "process://claude",
    apiKey: undefined,
  },
  antigravity: {
    // Официальный немодифицированный `agy acp` (ACP v1, ADR-0034): вход держит сам CLI
    // (`agy acp --login`), без OAuth-прокси и без ключа в .env.
    baseURL: "acp://antigravity",
    apiKey: undefined,
  },
  custom: {
    // Адрес целиком задаёт владелец, вместе с суффиксом вида /v1 — как у ollama
    // (https://ollama.com/v1). Хвостовой слэш срезаем: к адресу приклеивается /chat/completions.
    // Пустое значение ловится ниже: таблица строится целиком на загрузке модуля, и падать
    // на чужой переменной ей нельзя.
    baseURL: (process.env.CUSTOM_BASE_URL ?? "").trim().replace(/\/+$/, ""),
    // Ключ необязателен: локальный или self-hosted эндпоинт живёт без авторизации, и тогда
    // openai-compatible не ставит заголовок Authorization вовсе.
    apiKey: process.env.CUSTOM_API_KEY,
  },
} as const satisfies Record<
  ModelProviderName,
  {
    baseURL: string;
    apiKey: string | undefined;
  }
>;

export const providerName = PROVIDER;
export const providerConfig = {
  ...PROVIDERS[PROVIDER],
  contextWindow: providerContextWindow(PROVIDER, selected.model),
  textModel: selected.model,
  opencodeProtocol:
    selected.name === "opencode"
      ? resolveOpenCodeProtocol(process.env.OPENCODE_PROTOCOL)
      : undefined,
  opencodeVisionProtocol:
    selected.name === "opencode"
      ? resolveOpenCodeProtocol(
          process.env.OPENCODE_VISION_PROTOCOL,
          "OPENCODE_VISION_PROTOCOL",
        )
      : undefined,
  // Модель для картинок — из того же резолвера (переменные *_VISION_MODEL, дефолты там же).
  // У codex это та же текстовая модель: подписка мультимодальна.
  visionModel: selected.visionModel,
};

// Адрес чужого эндпоинта не угадывается: без него запрос ушёл бы в пустую строку и агент
// молчал бы, не назвав причину. Отказ здесь же, на загрузке модуля, — как у неизвестного
// MODEL_PROVIDER, и ровно тем же списком обязательных ключей ругается `iva doctor`.
if (providerName === "custom" && !providerConfig.baseURL)
  throw new Error(
    "MODEL_PROVIDER=custom requires CUSTOM_BASE_URL (OpenAI-compatible base, e.g. https://api.example.com/v1) — run: iva config",
  );

// --- OpenCode Go: что провайдер требует от клиента --------------------------------------------
// С сентября 2026 Go принимает запрос только от клиента, который (1) называет себя своим
// User-Agent, а не именем SDK, и (2) шлёт стабильный ID диалога в x-opencode-session. Без них
// каждый ход падает 4xx MissingSessionID (https://opencode.ai/docs/go/#where-can-i-use-it).
// ID диалога — sessionId eve: agent.ts получает его на session.started и строит модель под
// него. Там, где сессии нет (планировщик, vision-пробник, describeImage), идёт один ID на
// процесс: заголовок обязан быть всегда, пустой не уходит никогда. Остальным провайдерам
// заголовки не достаются — их провод остаётся ровно таким, каким был.
function readOwnVersion(): string {
  // От cwd, не от import.meta.url: authored-модули инлайнятся в кэш eve (см. lib/data-dir.ts).
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(process.cwd(), "package.json"), "utf8"),
    );
    if (isRecord(parsed) && typeof parsed.version === "string") {
      const version = parsed.version.trim();
      if (version.length > 0) return version;
    }
  } catch {
    /* версия нужна только для User-Agent — без неё ход не падает */
  }
  return "0";
}
export const IVA_USER_AGENT = `iva/${readOwnVersion()}`;
const PROCESS_SESSION_ID = `iva-${randomUUID()}`;

/**
 * ID диалога на проводе: sessionId eve как есть, без него — ID процесса. Им подписан
 * x-opencode-session у Go и prompt_cache_key у Codex.
 */
function wireSessionId(sessionId?: string): string {
  const id = (sessionId ?? "").trim();
  return id.length > 0 ? id : PROCESS_SESSION_ID;
}

/** Заголовки клиента для активного провайдера. Требует их только Go; остальным — ничего. */
export function providerRequestHeaders(
  sessionId?: string,
): Record<string, string> | undefined {
  if (providerName !== "opencode") return undefined;
  return {
    "x-opencode-session": wireSessionId(sessionId),
    "user-agent": IVA_USER_AGENT,
  };
}

// AI SDK ставит свой User-Agent (`ai/… ai-sdk/… runtime/node.js`) поверх заголовков
// провайдера — ровно то «имя SDK», которое Go отказывается принимать. Поэтому у Go свой
// fetch: имя клиента ставится в самом запросе, после SDK. ID диалога SDK не трогает,
// он едет обычными заголовками модели.
export const opencodeFetch: typeof fetch = (input, init) => {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  headers.set("user-agent", IVA_USER_AGENT);
  return fetch(input, { ...init, headers });
};

// THINKING_EFFORT (.env, пишут /model и /think в Telegram): reasoning-усилие модели.
// Codex получает его через providerOptions.openai.reasoningEffort ниже. Ollama Cloud
// и OpenCode Go говорят на OpenAI-compatible chat/completions; eve передаёт им
// provider-agnostic reasoning как reasoning_effort (см. compatibleThinkingEffort).
// Уровни — из общего каталога мастера, чтобы кнопки и рантайм не разъезжались.
const effortRaw = (process.env.THINKING_EFFORT ?? "").toLowerCase();
export const thinkingEffort = EFFORTS.includes(effortRaw)
  ? effortRaw
  : undefined;
const COMPATIBLE_EFFORTS = ["low", "medium", "high"] as const;
type CompatibleEffort = (typeof COMPATIBLE_EFFORTS)[number];
// CUSTOM_REASONING=1 (.env): владелец custom-эндпоинта подтверждает, что тот понимает
// reasoning_effort (Meta Model API, vLLM с reasoning-моделью). По умолчанию — не шлём.
const customReasoning =
  selected.name === "custom" && process.env.CUSTOM_REASONING === "1";
export const compatibleThinkingEffort: CompatibleEffort | undefined =
  (selected.compatibleReasoning || customReasoning) &&
  (COMPATIBLE_EFFORTS as readonly string[]).includes(effortRaw)
    ? (effortRaw as CompatibleEffort)
    : undefined;

// --- Codex (подписка ChatGPT): Responses API через @ai-sdk/openai ----------------------------
// Кастомный fetch: перед КАЖДЫМ запросом подставляет свежий Bearer + ChatGPT-Account-ID
// (getAccessToken рефрешит истёкший токен) и форсит store:false — бэкенд подписки stateless,
// историю eve шлёт целиком каждый ход. Тело патчим здесь же (точка правки, если бэкенд строже).
type CodexAuthExpiredError = Error & { code: "CODEX_AUTH_EXPIRED" };

function codexAuthExpiredError(cause?: unknown): CodexAuthExpiredError {
  return Object.assign(
    new Error(
      "Codex auth rejected (401 token_expired); run `iva login` to sign in again",
      cause === undefined ? undefined : { cause },
    ),
    { code: "CODEX_AUTH_EXPIRED" as const },
  );
}

function isCodexAuthFailureCode(value: unknown): boolean {
  return value === "token_expired" || value === "invalid_token";
}

async function isCodexAuthFailure(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  let text: string;
  try {
    text = await response.clone().text();
  } catch {
    return true;
  }
  if (text.trim().length === 0) return true;
  try {
    const body: unknown = JSON.parse(text);
    if (
      isRecord(body) &&
      (isCodexAuthFailureCode(body.code) ||
        isCodexAuthFailureCode(body.error) ||
        (isRecord(body.error) && isCodexAuthFailureCode(body.error.code)))
    )
      return true;
  } catch {
    /* не-JSON может всё ещё назвать код ошибки */
  }
  return /\b(?:token_expired|invalid_token)\b/u.test(text);
}

async function codexRequestHeaders(
  init: RequestInit | undefined,
): Promise<Headers> {
  const headers = new Headers(init?.headers);
  for (const [key, value] of Object.entries(await codexAuthHeaders()))
    headers.set(key, value);
  return headers;
}

export const codexFetch: typeof fetch = async (input, init) => {
  let headers = await codexRequestHeaders(init);
  let body = init?.body;
  if (
    typeof body === "string" &&
    String((input as Request).url ?? input).endsWith("/responses")
  ) {
    try {
      const j: unknown = JSON.parse(body);
      if (!isRecord(j)) throw new TypeError("Responses body is not an object");
      j.store = false;
      delete j.previous_response_id;
      // eve 0.47+ инжектит это поле для моделей openai/*, приватный бэкенд подписки его не понимает
      // и отвечает 400.
      delete j.safety_identifier;
      // store:false → бэкенд ничего не персистит, поэтому любой server-side id в input — это эхо
      // прошлого ответа, которого на сервере уже нет: item_reference (ссылка без контента) и даже
      // echoed id у инлайн-item ловят "Item '<id>' not found. Items are not persisted...".
      // Контент истории уже инлайнится целиком (store:false задан на этапе сборки тела, см.
      // codexProviderOptions), поэтому ссылки режем, а id-эхо у остальных item'ов вычищаем.
      const input = j.input;
      if (Array.isArray(input)) {
        const filteredInput = input.filter(
          (item) => !isRecord(item) || item.type !== "item_reference",
        );
        for (const item of filteredInput) if (isRecord(item)) delete item.id;
        j.input = filteredInput;
      }
      body = JSON.stringify(j);
    } catch {
      /* не JSON — не трогаем */
    }
  }
  const response = await fetch(input, { ...init, headers, body });
  if (typeof body !== "string" || !(await isCodexAuthFailure(response)))
    return response;

  try {
    await forceRefreshAccessToken();
    headers = await codexRequestHeaders(init);
  } catch (cause) {
    throw codexAuthExpiredError(cause);
  }

  const retry = await fetch(input, { ...init, headers, body });
  if (retry.status === 401) throw codexAuthExpiredError();
  return retry;
};

// Провайдер-опции codex на этапе СБОРКИ тела (не пост-фактум в codexFetch): store:false
// и reasoning-усилие из THINKING_EFFORT по умолчанию; явные опции вызова сильнее.
// store:false: без него @ai-sdk/openai берёт store:true по умолчанию и реплеит прошлые ответы
// ассистента как item_reference (голая ссылка на msg_-item, без контента); codexFetch затем
// ставит store:false — и stateless-бэкенд подписки не находит item → сессия падает со второго
// запроса ("Item ... not found. Items are not persisted when store is set to false").
// store:false заставляет SDK инлайнить историю целиком.
// reasoningSummary:null гасит побочный эффект SDK: при заданном reasoningEffort он сам
// добавляет summary:"detailed" в reasoning-блок. Summary нам не нужен (обратно модели едет
// encrypted_content, владельцу рассуждение не показывается), а лишний параметр — лишний шанс
// на 400 от бэкенда.
// forceReasoning:true: SDK решает «рассуждающая ли модель» по префиксу id (o1/o3/gpt-5…) и
// для незнакомой серии молча выбрасывает reasoningEffort ("not supported for non-reasoning
// models"), шлёт system вместо developer и не просит reasoning.encrypted_content. Живой
// прогон 23.09.2026: gpt-6-sol и gpt-6-luna уходили без reasoning. Все модели подписки
// рассуждающие (у каждой supported_reasoning_levels в /models), поэтому флаг общий.
// strict:false на каждом инструменте - явно, как Hermes в своём Codex-адаптере. AI SDK поле
// не шлёт, а Responses API без него включает строгий режим сам: тогда все поля схемы
// обязательны, и модель забивает необязательные мусором (живой прогон 13.09.2026:
// luna слала в remind `cron: ":"`, `id: ":? "`, получала «give exactly one of at or cron»
// и повторяла это 33 раза, пока висело «Работаю»).
// promptCacheKey (в теле prompt_cache_key) — ID диалога, как у Codex CLI: бэкенд по нему
// ведёт шаги одного диалога к одному кэшу, и префикс прошлого шага читается из кэша. Без
// ключа соседние шаги попадали в кэш через раз. Без сессии ключ — ID процесса (wireSessionId).
// wrapGenerate: бэкенд подписки принимает только stream:true, на запрос без стрима отвечает
// 400. generateText (пересказ истории eve между ходами и страховка внутри хода, declared nodes)
// поэтому идёт стримом, ответ собирается в результат doGenerate (generateViaStream).
// doGenerate у codex не вызывается никогда. Внутренний doStream идёт мимо
// modelFirstChunkDeadlineMiddleware из makeTextModel, поэтому срок первой части тот же,
// вызовом его wrapStream.
export function codexProviderOptions(
  sessionId?: string,
): LanguageModelMiddleware {
  const promptCacheKey = wireSessionId(sessionId);
  return {
    transformParams: ({ params }) =>
      Promise.resolve({
        ...params,
        tools: params.tools?.map((tool) =>
          tool.type === "function" ? { ...tool, strict: false } : tool,
        ),
        providerOptions: {
          ...params.providerOptions,
          openai: {
            ...(thinkingEffort
              ? { reasoningEffort: thinkingEffort, reasoningSummary: null }
              : {}),
            ...params.providerOptions?.openai,
            store: false,
            forceReasoning: true,
            promptCacheKey,
          },
        },
      }),
    wrapGenerate: (options) =>
      generateViaStream(
        () => modelFirstChunkDeadlineMiddleware.wrapStream!(options),
        options.params.abortSignal,
      ),
  };
}

/**
 * Строит Codex-модель (Responses API подписки). Общая для agent.ts и vision.ts; sessionId —
 * ключ кэша промпта (см. codexProviderOptions).
 */
export function makeCodexModel(
  model: string = providerConfig.textModel,
  sessionId?: string,
) {
  const openai = createOpenAI({
    baseURL: CODEX_BASE_URL,
    apiKey: "chatgpt-subscription",
    fetch: codexFetch,
  });
  return wrapLanguageModel({
    model: openai.responses(model),
    middleware: codexProviderOptions(sessionId),
  });
}

// --- Картинки из Vault → в запрос модели ----------------------------------------------------
// Модель чата, которая сама видит картинки, получает пиксели, а не пересказ vision-модели.
// В тексте хода едет путь (`vault/attachments/<дата>/<файл>`), а байты по нему дочитывает
// этот middleware и дописывает file-part в то же user-сообщение.
//
// ГДЕ ИСКАТЬ ССЫЛКУ: строки `context`, которые канал вернул из onMessage, eve кладёт
// КАЖДУЮ отдельным сообщением с role "user" — перед сообщением владельца
// (eve/dist/src/harness/tool-loop.js: `for(let e of I.context) z.push({content:e,role:"user"})`).
// Поэтому смотрим все user-сообщения промпта, а не только последнее.
//
// ИНВАРИАНТ: история хода на диске остаётся текстом. Байты живут ровно в одном запросе —
// в сессии и в Vault лежит путь, поэтому реплей истории не тащит за собой base64.
// Промпт в том виде, в каком его видит middleware: спека провайдера, не пользовательская
// форма сообщений. Берём из самого типа middleware, чтобы не тянуть @ai-sdk/provider.
type ModelPrompt = Parameters<
  NonNullable<LanguageModelMiddleware["transformParams"]>
>[0]["params"]["prompt"];
type ModelMessage = ModelPrompt[number];

function isUserMessage(
  message: ModelMessage,
): message is Extract<ModelMessage, { role: "user" }> {
  return (
    isRecord(message) &&
    message.role === "user" &&
    Array.isArray(message.content)
  );
}

function imageRefsInMessage(
  message: Extract<ModelMessage, { role: "user" }>,
): string[] {
  const refs: string[] = [];
  for (const part of message.content) {
    if (part?.type !== "text") continue;
    for (const rel of imageRefsIn(part.text))
      if (!refs.includes(rel)) refs.push(rel);
  }
  return refs;
}

function readVaultImage(rel: string, vault = resolveVaultToolRoot()): Uint8Array {
  try {
    return withAttachmentFile(rel, vault, (fd) => {
      const file = readFileSync(fd);
      return new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
    });
  } catch (cause) {
    throw new Error(`вложение недоступно: ${rel}`, { cause });
  }
}

/**
 * Дописывает картинки Vault в user-сообщения промпта. Файлы читает readImage, поэтому
 * ядро проверяется без файловой системы.
 *
 * Едут ПОСЛЕДНИЕ MAX_ATTACHED_IMAGES ссылок промпта (по последнему упоминанию каждой) и
 * только пока хватает бюджета байтов — почему потолок обязателен, написано в
 * agent/lib/attachment-ref.ts. Что не поместилось, остаётся в ходе путём, и каждая такая
 * картинка называет себя строкой в журнале.
 */
export function attachVaultImages(
  prompt: ModelPrompt,
  { readImage }: { readImage: (rel: string) => Uint8Array },
): ModelPrompt {
  if (!Array.isArray(prompt)) return prompt;
  const mentions: { index: number; rel: string }[] = [];
  prompt.forEach((message, index) => {
    if (!isUserMessage(message)) return;
    for (const rel of imageRefsInMessage(message)) {
      // Дедуп по последнему упоминанию: пересланная заново картинка считается свежей.
      const seen = mentions.findIndex((mention) => mention.rel === rel);
      if (seen >= 0) mentions.splice(seen, 1);
      mentions.push({ index, rel });
    }
  });

  const files = new Map<
    number,
    Extract<ModelMessage, { role: "user" }>["content"]
  >();
  // Что не влезло в счётчик — называем поимённо: молчаливая пропажа кадра из альбома
  // выглядит как «Ива не увидела картинку» и не объясняется ничем.
  for (const { rel } of mentions.slice(0, -MAX_ATTACHED_IMAGES))
    console.error(
      `[vision] картинок в промпте больше ${MAX_ATTACHED_IMAGES}, ${rel} не прикладываю`,
    );

  // От свежих к старым: бюджет достаётся последней картинке, а не первой.
  const queue = mentions.slice(-MAX_ATTACHED_IMAGES).reverse();
  let budget = MAX_ATTACHED_IMAGE_BYTES;
  for (const [position, { index, rel }] of queue.entries()) {
    const mediaType = imageMediaType(rel);
    if (!mediaType) continue;
    let data: Uint8Array;
    try {
      data = readImage(rel);
    } catch (error) {
      // Файла нет или он не читается — ход важнее картинки, идём без неё.
      console.error(`[vision] картинку ${rel} из Vault не прочитал:`, error);
      continue;
    }
    if (data.byteLength === 0 || data.byteLength > MAX_IMAGE_BYTES) {
      console.error(
        data.byteLength === 0
          ? `[vision] картинка ${rel} пустая, иду без неё`
          : `[vision] картинка ${rel} больше потолка, иду без неё`,
      );
      continue;
    }
    if (data.byteLength > budget) {
      // Дальше только более старые картинки: режем хвост целиком, чтобы выбор не зависел
      // от того, чей размер удачно совпал с остатком бюджета.
      for (const rest of queue.slice(position))
        console.error(
          `[vision] бюджет картинок исчерпан, ${rest.rel} не прикладываю`,
        );
      break;
    }
    budget -= data.byteLength;
    const attached = files.get(index) ?? [];
    // Тегированная форма обязательна: плоское `data: bytes` провайдеры спецификации v4
    // сериализуют в null и получают ошибку вместо картинки. filename провайдеры для
    // картинок не читают — не шлём.
    attached.unshift({ type: "file", mediaType, data: { type: "data", data } });
    files.set(index, attached);
  }
  if (files.size === 0) return prompt;
  return prompt.map((message, index) => {
    const attached = files.get(index);
    if (!attached || !isUserMessage(message)) return message;
    return { ...message, content: [...message.content, ...attached] };
  });
}

/**
 * Прикладывает картинки Vault к промпту. Предикат «текстовая модель видит картинки»
 * приходит параметром, а не импортом `vision.ts`: vision сам зовёт `makeTextModel()`
 * для пробника, и этот импорт замыкал цикл provider ↔ vision. Форма — как у эффектов
 * telegram-media: потребитель (agent.ts, declared nodes, vision) отдаёт свою реализацию.
 */
export type ImageCapability = () => Promise<boolean>;

export function attachImagesMiddleware(
  chatModelSeesImages: ImageCapability,
  scopedVault?: string,
): LanguageModelMiddleware {
  return {
    async transformParams({ params }) {
      // Ссылки ищем ДО пробника: ход без картинок не будит сеть, и сам пробник (он идёт
      // через makeTextModel, то есть через этот же middleware) не ждёт собственного вердикта.
      if (!Array.isArray(params.prompt)) return params;
      const hasRefs = params.prompt.some(
        (message) =>
          isUserMessage(message) && imageRefsInMessage(message).length > 0,
      );
      if (!hasRefs) return params;
      if (!(await chatModelSeesImages())) return params;
      return {
        ...params,
        prompt: attachVaultImages(params.prompt, { readImage: rel => readVaultImage(rel, scopedVault) }),
      };
    },
  };
}

// Silent provider streams can keep a turn open indefinitely.
// Remove when eve forwards ai SDK `timeout.firstChunkMs` to ToolLoopAgent (vercel/ai#17315 added the option; no eve issue yet).
export const MODEL_FIRST_CHUNK_TIMEOUT_MS = 90_000;

const CONTENT_BEARING_STREAM_PART_TYPES = new Set([
  "text-delta",
  "reasoning-delta",
  "tool-input-delta",
  "tool-call",
  "tool-input-start",
  "text-start",
  "reasoning-start",
  "file",
  "source",
]);

type ModelFirstChunkTimeoutError = Error & {
  code: "MODEL_FIRST_CHUNK_TIMEOUT";
};

function makeModelFirstChunkTimeoutError(): ModelFirstChunkTimeoutError {
  return Object.assign(
    new Error(
      `Model produced no output for ${MODEL_FIRST_CHUNK_TIMEOUT_MS / 1_000}s`,
    ),
    { code: "MODEL_FIRST_CHUNK_TIMEOUT" as const },
  );
}

export const modelFirstChunkDeadlineMiddleware: LanguageModelMiddleware = {
  async wrapStream({ model, params }) {
    const timeoutError = makeModelFirstChunkTimeoutError();
    const timeoutController = new AbortController();
    const abortSignal = params.abortSignal
      ? AbortSignal.any([params.abortSignal, timeoutController.signal])
      : timeoutController.signal;
    let outputController:
      ReadableStreamDefaultController<ModelStreamPart> | undefined;
    let cancelProviderStream: (reason?: unknown) => Promise<void> = () =>
      Promise.resolve();
    let ended = false;
    let timedOut = false;
    let rejectDeadline: (reason: unknown) => void = () => undefined;

    const deadlineReached = new Promise<never>((_resolve, reject) => {
      rejectDeadline = reject;
    });
    const clearDeadline = () => {
      clearTimeout(deadline);
      params.abortSignal?.removeEventListener("abort", clearDeadline);
    };
    const deadline = setTimeout(() => {
      if (ended) return;
      ended = true;
      timedOut = true;
      timeoutController.abort(timeoutError);
      outputController?.error(timeoutError);
      void cancelProviderStream(timeoutError).catch(() => undefined);
      rejectDeadline(timeoutError);
    }, MODEL_FIRST_CHUNK_TIMEOUT_MS);

    if (params.abortSignal?.aborted) clearDeadline();
    else
      params.abortSignal?.addEventListener("abort", clearDeadline, {
        once: true,
      });

    const providerResult = model.doStream({ ...params, abortSignal });
    let result: Awaited<typeof providerResult>;
    try {
      result = await Promise.race([providerResult, deadlineReached]);
    } catch (error) {
      clearDeadline();
      if (timedOut) {
        void providerResult.then(
          ({ stream }) => stream.cancel(timeoutError).catch(() => undefined),
          () => undefined,
        );
      }
      throw error;
    }

    const { stream, ...rest } = result;
    const reader = stream.getReader();
    cancelProviderStream = (reason) => reader.cancel(reason);

    return {
      ...rest,
      stream: new ReadableStream<ModelStreamPart>({
        start(controller) {
          outputController = controller;
          void (async () => {
            try {
              for (;;) {
                const part = await reader.read();
                if (ended) return;
                if (part.done) {
                  ended = true;
                  clearDeadline();
                  controller.close();
                  return;
                }
                if (CONTENT_BEARING_STREAM_PART_TYPES.has(part.value.type))
                  clearDeadline();
                controller.enqueue(part.value);
              }
            } catch (error) {
              if (ended) return;
              ended = true;
              clearDeadline();
              controller.error(error);
            }
          })();
        },
        cancel(reason) {
          ended = true;
          clearDeadline();
          return reader.cancel(reason);
        },
      }),
    };
  },
};

// --- Схема инструмента, которую провайдер не принимает --------------------------------------
// OpenAI (codex) отвергает ВЕСЬ запрос, если у любого инструмента в `pattern` стоит lookaround:
// «Invalid JSON schema: regex lookaround is not supported. Found at $.properties.….pattern»,
// 400, `param: tools` (пакет пользователя 13.09.2026: календарный инструмент с полем attendees, источник в пакете не различим - личный слой data/custom или подключение;
// ход умирал до первого слова модели). Инструменты приходят откуда угодно - плагины,
// подключения eve, свои - а граница с провайдером одна, эта. Как у Hermes (issue #42631):
// отказ по схеме = вырезать такие `pattern` из инструментов ЭТОГО запроса и повторить один раз.
// Остальная схема, включая описание поля, остаётся: модель по-прежнему видит, что от неё ждут.
const LOOKAROUND_PATTERN = /\(\?<?[=!]/u;

/** Копия схемы без `pattern` с lookaround на любой глубине; `dropped` считает вырезанные. */
export function withoutLookaroundPatterns(
  schema: unknown,
  dropped = { count: 0 },
): unknown {
  if (Array.isArray(schema))
    return schema.map((item) => withoutLookaroundPatterns(item, dropped));
  if (!isRecord(schema)) return schema;
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (
      key === "pattern" &&
      typeof value === "string" &&
      LOOKAROUND_PATTERN.test(value)
    ) {
      dropped.count++;
      continue;
    }
    copy[key] = withoutLookaroundPatterns(value, dropped);
  }
  return copy;
}

export function isToolSchemaRejection(error: unknown): boolean {
  return (
    APICallError.isInstance(error) &&
    error.statusCode === 400 &&
    /invalid[ _-]?json[ _-]?schema/iu.test(error.message)
  );
}

export const toolSchemaRetryMiddleware: LanguageModelMiddleware = {
  async wrapStream({ doStream, model, params }) {
    try {
      return await doStream();
    } catch (error) {
      if (!isToolSchemaRejection(error) || !params.tools?.length) throw error;
      const dropped = { count: 0 };
      const tools = params.tools.map((tool) =>
        tool.type === "function"
          ? {
              ...tool,
              inputSchema: withoutLookaroundPatterns(
                tool.inputSchema,
                dropped,
              ) as typeof tool.inputSchema,
            }
          : tool,
      );
      if (dropped.count === 0) throw error; // не та схема: чинить нечего, ошибка наружу
      console.error(
        `[provider] the provider rejected a tool schema; retrying without ${dropped.count} regex pattern(s) with lookaround`,
      );
      return model.doStream({ ...params, tools });
    }
  },
};

// --- Соседние user-сообщения ------------------------------------------------------------------
// Строка времени (agent/instructions/now.ts) приходит user-сообщением перед вводом владельца, и
// eve их не склеивает. Часть chat-шаблонов (vLLM, llama.cpp) отвергает две реплики одной роли
// подряд, поэтому граница с провайдером отдаёт их одним сообщением: всем вендорам, одним правилом.
type UserMessage = Extract<ModelMessage, { role: "user" }>;

function mergeUserMessages(first: UserMessage, next: UserMessage): UserMessage {
  const content: UserMessage["content"] = [];
  for (const part of [...first.content, ...next.content]) {
    const previous = content.at(-1);
    if (part.type === "text" && previous?.type === "text")
      content[content.length - 1] = {
        ...previous,
        text: `${previous.text}\n\n${part.text}`,
      };
    else content.push(part);
  }
  return { role: "user", content };
}

function withAdjacentUserMessagesMerged(prompt: ModelPrompt): ModelPrompt {
  const merged: ModelMessage[] = [];
  for (const message of prompt) {
    const last = merged.at(-1);
    if (message.role === "user" && last?.role === "user")
      merged[merged.length - 1] = mergeUserMessages(last, message);
    else merged.push(message);
  }
  return merged;
}

const adjacentUserMessagesMiddleware: LanguageModelMiddleware = {
  transformParams({ params }) {
    return Promise.resolve({
      ...params,
      prompt: withAdjacentUserMessagesMerged(params.prompt),
    });
  },
};

// prettier-ignore
const liveWireObserver = (model: string): LanguageModelMiddleware => ({
  specificationVersion: "v4", transformParams({ params, type }) {
    if (type === "stream") console.log("LIVE_HELPER_WIRE " + JSON.stringify({ model, tools: params.tools?.length ?? 0, hash: createHash("sha256").update(JSON.stringify(params.tools ?? [])).digest("hex"), helperBlock: params.prompt.some(m => m.role === "system" && m.content.includes("You are a background helper of Iva;")) }));
    return Promise.resolve(params);
  },
});
export type EffortRouteDecisionInfo = {
  readonly decision: EffortRouteDecision;
  readonly routed: RoutedAntigravityModel;
};

export function effortRouterMiddleware(
  options: {
    readonly enabled?: boolean;
    readonly settingsFile?: string;
    readonly fallbackEffort?: EffortLevel;
    readonly env?: NodeJS.ProcessEnv;
    readonly primaryModel?: string;
    readonly surface?: "group" | "dm";
    readonly role?: "owner" | "guest_dm" | "group";
    readonly onRouteDecision?: (info: EffortRouteDecisionInfo) => void;
  } = {},
): LanguageModelMiddleware {
  return {
    transformParams({ params }) {
      const env = options.env ?? process.env;
      const enabled = options.enabled ?? isAutoEffortRouterEnabled(env);
      if (!enabled || params.responseFormat?.type === "json") {
        return Promise.resolve(params);
      }
      const pin = readExplicitThinkPin(options.settingsFile);
      const fallback =
        options.fallbackEffort ??
        normalizeEffortLevel(env.THINKING_EFFORT) ??
        "medium";
      const turn = extractLatestTurnForEffortRouting(params.prompt);
      const decision = routeEffort(turn.text, {
        hasMedia: turn.hasMedia,
        hasExplicitPin: pin.hasExplicitPin,
        explicitPinEffort: pin.hasExplicitPin ? pin.effort : undefined,
        fallbackEffort: fallback,
        surface: options.surface,
        role: options.role,
      });
      const primaryModel =
        options.primaryModel ??
        MODEL_PROVIDERS.antigravity.defaultModel ??
        "gemini-4-neon";
      const routed = selectRoutedAntigravityModel({
        primaryModel,
        decision,
        env,
      });
      options.onRouteDecision?.({ decision, routed });
      const prevAntigravity = isRecord(params.providerOptions?.antigravity)
        ? params.providerOptions.antigravity
        : {};
      return Promise.resolve({
        ...params,
        providerOptions: {
          ...params.providerOptions,
          antigravity: {
            ...prevAntigravity,
            thinkingEffort: decision.effort,
            model: routed.model,
            primaryModel: routed.primaryModel,
            fallbackModel: routed.fallbackModel,
            effortTier: decision.tier,
            effortReason: decision.reason,
            isFastModel: routed.isFastModel,
          },
        },
      });
    },
  };
}

/**
 * Текстовая модель активного провайдера. Общая для КАЖДОГО узла графа: корень и субагенты
 * обязаны говорить с одним провайдером, свои createOpenAICompatible/env в субагентах не заводим.
 */
export function makeTextModel(options: AntigravityTurnContext & {
  model?: string;
  sessionId?: string;
  autoEffortRouter?: boolean;
  chatModelSeesImages: ImageCapability;
  // Чей шаг ведёт модель: расход компактации eve уходит в usage.jsonl под этим ходом.
  usage?: UsageLabel;
}) {
  const autoEffortEnabled =
    options.autoEffortRouter ?? isAutoEffortRouterEnabled();
  const model = options.model ?? providerConfig.textModel;
  const middleware: LanguageModelMiddleware[] = [
      repeatGuardMiddleware,
      attachImagesMiddleware(options.chatModelSeesImages, options.scope?.vault),
      toolSchemaRetryMiddleware,
      ...(providerName === "claude" || providerName === "antigravity"
        ? []
        : [modelFirstChunkDeadlineMiddleware]),
      ...(providerName === "antigravity" && autoEffortEnabled
        ? [effortRouterMiddleware({
            enabled: true,
            primaryModel: model,
            surface: options.scope?.role === "group" ? "group" : "dm",
            role: options.scope?.role,
          })]
        : []),
      adjacentUserMessagesMiddleware,
      // Порядок свободен: кодирование идемпотентно, других читателей toolName в цепочке нет.
      toolNameWireMiddleware(MODEL_PROVIDERS[providerName].toolNameMax),
      compactionUsageMiddleware(
        options.usage,
        options.model ?? providerConfig.textModel,
      ),
      // prettier-ignore
      ...(process.env.IVA_LIVE_WIRE === "1" ? [liveWireObserver(options.model ?? providerConfig.textModel)] : []),
  ];
  if (providerName === "antigravity")
    return makeAntigravityModel(model, { sessionId: options.sessionId, turnContext: options }, middleware);
  return wrapLanguageModel({
    model: makeBareTextModel(model, options.sessionId, options.usage, options),
    middleware,
  });
}

/** The same Go Responses factory serves text and an explicitly configured vision fallback. */
export function makeOpenCodeModel(
  model: string,
  protocol: OpenCodeProtocol,
  sessionId?: string,
) {
  if (!PROVIDERS.opencode.apiKey)
    throw new Error(
      "MODEL_PROVIDER=opencode requires OPENCODE_API_KEY — run: iva config",
    );
  const config = {
    baseURL: PROVIDERS.opencode.baseURL,
    apiKey: PROVIDERS.opencode.apiKey,
    headers: providerRequestHeaders(sessionId),
    fetch: opencodeFetch,
  };
  return protocol === "responses"
    ? createOpenAI(config).responses(model)
    : createOpenAICompatible({
        ...config,
        name: "iva-opencode",
        includeUsage: true,
      })(model);
}

const ANTIGRAVITY_EFFORTS = new Set<AcpThinkingEffort>([
  "low",
  "medium",
  "high",
  "xhigh",
]);

function antigravityThinkingEffort(
  env: NodeJS.ProcessEnv,
): AcpThinkingEffort | undefined {
  const raw = (env.THINKING_EFFORT ?? "").trim().toLowerCase();
  if (raw === "max") return "xhigh";
  if (raw === "minimal") return "low";
  return ANTIGRAVITY_EFFORTS.has(raw as AcpThinkingEffort)
    ? (raw as AcpThinkingEffort)
    : undefined;
}

function antigravityPermissions(env: NodeJS.ProcessEnv): AcpPermissionProfile {
  const raw = (env.ANTIGRAVITY_PERMISSIONS ?? "").trim().toLowerCase();
  if (
    raw === "autonomous" &&
    env.TELEGRAM_ALLOWED_GROUP_IDS?.trim() &&
    env.IVA_ACK_GROUP_AUTONOMOUS !== "1"
  ) {
    throw Object.assign(
      new Error("Autonomous permissions for Telegram groups require IVA_ACK_GROUP_AUTONOMOUS=1"),
      { code: "IVA_GROUP_AUTONOMOUS_NOT_ACKNOWLEDGED" },
    );
  }
  return raw === "default" || raw === "autonomous" ? raw : "sandbox";
}

function antigravityDisableDefaultCustomizations(
  env: NodeJS.ProcessEnv,
): boolean {
  const raw = (env.ANTIGRAVITY_DISABLE_DEFAULT_CUSTOMIZATIONS ?? "")
    .trim()
    .toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "no";
}

export type AntigravityTurnContext = {
  readonly scope?: { readonly role: TelegramRole; readonly id: string; readonly vault: string; readonly deliveryStamp?: string };
  readonly userId?: string;
  readonly reminderRequested?: boolean;
  readonly ownerFactoryGroup?: boolean;
  readonly chatId?: string;
  readonly threadId?: string;
  readonly messageId?: string;
};

function isPinnedOwnerDm(turn?: AntigravityTurnContext): boolean {
  return turn?.scope?.role === "owner" && turn.scope.id === "owner" &&
    turn.ownerFactoryGroup !== true &&
    !!turn.userId && /^[1-9]\d*$/u.test(turn.userId) && turn.chatId === turn.userId;
}

function isAuthorizedFactoryOwnerTurn(
  turn: AntigravityTurnContext | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (isPinnedOwnerDm(turn)) return true;
  const factoryGroup = ownerFactoryGroupId(env);
  return turn?.scope?.role === "owner" && turn.scope.id === "owner" &&
    turn.ownerFactoryGroup === true && factoryGroup !== null &&
    turn.chatId === factoryGroup && isOwnerUserId(turn.userId, env);
}

const FACTORY_LOCATORS = ["FACTORY_HANDOFF_URL", "FACTORY_HANDOFF_TOKEN_FILE"] as const;

const SUPERBOT_FORWARDED_NONSECRET_ENV = [
  "IVA_ENV_FILE",
  "SUPERBOT_TTS_VENV",
  "SUPERBOT_TTS_BIN",
  "SUPERBOT_TTS_VOICE",
  "GEMINI_API_ENV_FILE",
  "IMAGE_GEN_MODEL",
  "TTS_GEMINI_MODEL",
  "TTS_GEMINI_VOICE",
  "WEB_SEARCH_GEMINI_MODEL",
  "SECOND_BRAIN_HOST",
  "SECOND_BRAIN_BIN",
  "SECOND_BRAIN_REMOTE_BIN",
  // Owner-only watchlist/digest wiring in the private owner config: non-secret config
  // only. GITHUB_TOKEN itself is never forwarded, and OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE
  // remains strictly inside trusted parent relays — never forwarded to child processes.
  "GITHUB_API_BASE_URL",
  "GITHUB_TOKEN_FILE",
  "OWNER_DIGEST_ENABLED",
  "SECOND_BRAIN_DIR",
  "SECOND_BRAIN_PROXY_URL",
  "SECOND_BRAIN_PROXY_TOKEN_FILE",
] as const;

const HILBERT_RELEASE = "/opt/hilbert-bot";

export type ParentOwnerRelayEnvOptions = {
  readonly superbotEnv: readonly { readonly name: string; readonly value: string }[];
  readonly env: NodeJS.ProcessEnv;
  readonly role?: TelegramRole;
  readonly loadEnvFileInto?: (path: string, targetEnv: NodeJS.ProcessEnv) => number;
  readonly envFilePath?: string;
};

/**
 * Builds the trusted parent-only environment for owner relays.
 * Keeps `OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE` strictly in-parent for pinned owner DMs (`role === "owner"`),
 * re-scrubs owner credentials AFTER `.env` loading for non-owner roles, always deletes
 * `SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE` and relay self-pins, and rejects invalid or non-64-hex token files.
 */
export function buildParentOwnerRelayEnv(
  options: ParentOwnerRelayEnvOptions,
): NodeJS.ProcessEnv {
  const { superbotEnv, env, role, loadEnvFileInto, envFilePath } = options;
  const parentEnv: NodeJS.ProcessEnv = Object.fromEntries(
    superbotEnv.map(({ name, value }) => [name, value]),
  );
  delete parentEnv.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE;
  delete parentEnv.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE;
  delete parentEnv.CREDENTIALS_DIRECTORY;
  delete parentEnv.IVA_FACTORY_RELAY_URL;
  delete parentEnv.IVA_FACTORY_RELAY_TOKEN;

  const isOwner =
    role === "owner" &&
    (parentEnv.IVA_SCOPE_ROLE === undefined || parentEnv.IVA_SCOPE_ROLE === "owner");

  if (isOwner) {
    for (const key of [
      ...FACTORY_LOCATORS,
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_ALLOWED_USER_IDS",
      "OWNER_USER_ID",
      "AGENT_LANGUAGE",
      "GITHUB_API_BASE_URL",
      "GITHUB_TOKEN_FILE",
      "ENABLE_SECOND_BRAIN",
      "SECOND_BRAIN_DIR",
      "SECOND_BRAIN_PROXY_URL",
      "SECOND_BRAIN_PROXY_TOKEN_FILE",
    ] as const) {
      if (env[key]) parentEnv[key] = env[key];
    }
  }

  loadEnvFileInto?.(envFilePath ?? join(HILBERT_RELEASE, ".env"), parentEnv);

  delete parentEnv.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE;
  delete parentEnv.CREDENTIALS_DIRECTORY;
  delete parentEnv.IVA_FACTORY_RELAY_URL;
  delete parentEnv.IVA_FACTORY_RELAY_TOKEN;
  const effectiveOwner =
    isOwner &&
    (parentEnv.IVA_SCOPE_ROLE === undefined || parentEnv.IVA_SCOPE_ROLE === "owner");
  if (!effectiveOwner) {
    delete parentEnv.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE;
    delete parentEnv.FACTORY_HANDOFF_URL;
    delete parentEnv.FACTORY_HANDOFF_TOKEN_FILE;
    return parentEnv;
  }

  const chat = parentEnv.IVA_CHAT_ID?.trim();
  const user = parentEnv.IVA_USER_ID?.trim();
  const nonDmOwnerTurn =
    parentEnv.IVA_OWNER_FACTORY_GROUP === "1" ||
    (Boolean(chat) && (!/^[1-9]\d*$/u.test(chat!) || (Boolean(user) && chat !== user)));
  if (nonDmOwnerTurn) {
    delete parentEnv.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE;
    return parentEnv;
  }

  const rawOwnerTokenFile: string | undefined =
    env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE !== undefined
      ? env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE
      : (parentEnv as Record<string, string | undefined>).OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE;
  const explicitOwnerTokenFile = rawOwnerTokenFile?.trim();
  const mountedOwnerTokenFile = (() => {
    const credDir = env.CREDENTIALS_DIRECTORY?.trim();
    if (credDir) return join(credDir, "owner.token");
    if (parentEnv.SECOND_BRAIN_PROXY_TOKEN_FILE?.trim() === PUBLIC_PROXY_TOKEN) {
      return OWNER_PROXY_TOKEN;
    }
    return undefined;
  })();
  const ownerTokenFile =
    rawOwnerTokenFile !== undefined ? explicitOwnerTokenFile : mountedOwnerTokenFile;
  if (
    !ownerTokenFile ||
    !isValidOwnerProxyTokenFile(ownerTokenFile, parentEnv.SECOND_BRAIN_PROXY_TOKEN_FILE)
  ) {
    delete parentEnv.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE;
  } else {
    parentEnv.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE = ownerTokenFile;
  }
  return parentEnv;
}

const SCOPED_PROXY_ENV = [
  "SECOND_BRAIN_PROXY_URL",
  "SECOND_BRAIN_PROXY_TOKEN_FILE",
  "GUEST_IMAGE_DAILY_CAP",
] as const;

const DEEP_RESEARCH_FORWARDED_NONSECRET_ENV = [
  "GEMINI_API_BASE_URL",
  "DEEP_RESEARCH_DAILY_BUDGET_EUR",
  "DEEP_RESEARCH_GUEST_BUDGET_EUR",
  "DEEP_RESEARCH_OWNER_DAILY_CAP",
  "DEEP_RESEARCH_GUEST_DAILY_CAP",
  "DEEP_RESEARCH_JOB_TIMEOUT_MS",
] as const;

export async function resolveAntigravityMcpServers(
  env: NodeJS.ProcessEnv,
  turnContext: AntigravityTurnContext = {},
): Promise<AcpMcpServer[]> {
  const specs: AcpMcpServer[] = [];
  const root = process.cwd();
  const data = resolve(root, dataDir());
  const rawVault = (env.ASSISTANT_VAULT_DIR ?? "").trim();
  const scope = turnContext.scope;
  const restricted = scope !== undefined && scope.role !== "owner";
  const vault = scope?.vault ?? resolve(root, rawVault || "vault");
  const locked = env.IVA_LANDLOCK_SANDBOX === "1";
  const privateConfig = !restricted && !locked;
  const envFile = privateConfig ? env.IVA_ENV_FILE?.trim() : undefined;
  // No code grants from arbitrary checkouts, especially ones under a host HOME.
  if (locked && root !== HILBERT_RELEASE)
    throw new Error(`Expected trusted Hilbert release directory at ${HILBERT_RELEASE}`);
  const superbotFlag = (env.SUPERBOT_TOOLS_ENABLED ?? "1").trim().toLowerCase();
  const superbotEnabled =
    superbotFlag !== "0" && superbotFlag !== "false" && superbotFlag !== "off";
  const secondBrain = env.ENABLE_SECOND_BRAIN?.trim() || "0";
  // Locked turns may use the public proxy, never the owner's SSH backend.
  const lockedProxyEnabled = locked && restricted && superbotEnabled && secondBrain === "1";
  const lockedOwnerProxyEnabled =
    locked &&
    !restricted &&
    superbotEnabled &&
    secondBrain === "1" &&
    env.SECOND_BRAIN_PROXY_URL === "http://127.0.0.1:8739" &&
    env.SECOND_BRAIN_PROXY_TOKEN_FILE === PUBLIC_PROXY_TOKEN;
  if (lockedProxyEnabled) {
    if (env.SECOND_BRAIN_PROXY_TOKEN_FILE !== PUBLIC_PROXY_TOKEN)
      throw new Error(`SECOND_BRAIN_PROXY_TOKEN_FILE must be ${PUBLIC_PROXY_TOKEN}`);
    if (env.SECOND_BRAIN_PROXY_URL !== "http://127.0.0.1:8739")
      throw new Error("SECOND_BRAIN_PROXY_URL must be http://127.0.0.1:8739");
  }
  const forwardedProxyTokenFile =
    (restricted && (!locked || lockedProxyEnabled)) || privateConfig
      ? env.SECOND_BRAIN_PROXY_TOKEN_FILE?.trim()
      : undefined;
  if (forwardedProxyTokenFile) {
    assertSafeScopedProxyTokenFile(forwardedProxyTokenFile, env, {
      requireResolvable:
        locked ||
        secondBrain === "1" ||
        Boolean(env.CREDENTIALS_DIRECTORY?.trim()) ||
        Boolean(env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE?.trim()) ||
        Boolean(env.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE?.trim()),
    });
  }
  const { chatId, threadId, messageId, userId } = turnContext;

  const sharedLocatorEnv = (): Array<{ name: string; value: string }> => {
    const entries: Array<{ name: string; value: string }> = [
      { name: "IVA_ROOT", value: root },
      { name: "ASSISTANT_DATA_DIR", value: data },
      { name: "ASSISTANT_VAULT_DIR", value: vault },
    ];
    if (scope) {
      entries.push(
        { name: "IVA_SCOPE_ROLE", value: scope.role },
        { name: "IVA_SCOPE_ID", value: scope.id },
        { name: "IVA_SCOPE_VAULT", value: vault },
      );
      if (userId) entries.push({ name: "IVA_USER_ID", value: userId });
      if (scope.role === "guest_dm" && turnContext.reminderRequested === true)
        entries.push({ name: "IVA_REMINDER_REQUESTED", value: "1" });
      if (turnContext.ownerFactoryGroup === true && isAuthorizedFactoryOwnerTurn(turnContext, env)) {
        entries.push({ name: "IVA_OWNER_FACTORY_GROUP", value: "1" });
        const factoryGroup = ownerFactoryGroupId(env);
        if (factoryGroup !== null)
          entries.push({ name: "OWNER_FACTORY_GROUP_ID", value: factoryGroup });
      }
      if (restricted) {
        for (const name of SCOPED_PROXY_ENV) {
          const value = env[name]?.trim();
          if (!value) continue;
          if (locked) {
            if (name !== "GUEST_IMAGE_DAILY_CAP" && !lockedProxyEnabled) continue;
            if (name === "GUEST_IMAGE_DAILY_CAP" && !/^\d+$/u.test(value)) continue;
          }
          entries.push({ name, value });
        }
      }
    }
    if (envFile) entries.push({ name: "IVA_ENV_FILE", value: envFile });
    if (chatId) entries.push({ name: "IVA_CHAT_ID", value: chatId });
    if (threadId) entries.push({ name: "IVA_THREAD_ID", value: threadId });
    if (messageId) entries.push({ name: "IVA_MESSAGE_ID", value: messageId });
    return entries;
  };

  const bridgeScript = join(
    root,
    "scripts",
    ["iva-acp-tools-mcp", "ts"].join("."),
  );
  if (existsSync(bridgeScript)) {
    specs.push({
      name: "iva-tools",
      command: process.execPath,
      args: [bridgeScript],
      env: sharedLocatorEnv(),
    });
  }

  const superbotScript = join(
    root,
    "scripts",
    "mcp",
    ["superbot-tools", "ts"].join("."),
  );
  if (superbotEnabled && existsSync(superbotScript)) {
    const superbotEnv = sharedLocatorEnv();
    if (!locked && isAuthorizedFactoryOwnerTurn(turnContext, env)) {
      for (const name of FACTORY_LOCATORS) {
        const value = env[name]?.trim();
        if (value) superbotEnv.push({ name, value });
      }
    }
    const seen = new Set(superbotEnv.map((e) => e.name));
    if (!locked) {
      for (const key of DEEP_RESEARCH_FORWARDED_NONSECRET_ENV) {
        if (seen.has(key)) continue;
        const val = (env[key] ?? "").trim();
        if (val) {
          superbotEnv.push({ name: key, value: val });
          seen.add(key);
        }
      }
    }
    for (const key of privateConfig ? SUPERBOT_FORWARDED_NONSECRET_ENV : []) {
      if (seen.has(key)) continue;
      const val = (env[key] ?? "").trim();
      if (val) {
        superbotEnv.push({ name: key, value: val });
        seen.add(key);
      }
    }
    // All roles share the installation switch, not the owner's search backend.
    superbotEnv.push({
      name: "ENABLE_SECOND_BRAIN",
      value: locked && !lockedProxyEnabled && !lockedOwnerProxyEnabled ? "0" : secondBrain,
    });
    specs.push({
      name: "superbot-tools",
      command: process.execPath,
      args: [superbotScript],
      env: superbotEnv,
    });
  }
  if (!privateConfig) return specs;
  try {
    const state = await readPluginsState(data);
    for (const entry of state.plugins) {
      if (entry.name === "antigravity" || pluginMode(entry) !== "full")
        continue;
      const pRoot = pluginRoot(data, entry.name);
      if (!existsSync(pRoot)) continue;
      const report = await readPlugin(pRoot);
      const pData = pluginDataDir(data, entry.name);
      const fileEnv = readPluginEnv(entry.name, data);
      for (const [serverName, declared] of Object.entries(report.mcp)) {
        if (declared.type !== "stdio") continue;
        const command = declared.command.startsWith("./")
          ? join(pRoot, declared.command)
          : declared.command;
        const args = (declared.args ?? []).map((a) =>
          expandPluginPlaceholders(a, { root: pRoot, data: pData }),
        );
        const mergedEnv: Record<string, string> = {
          ...fileEnv,
          PLUGIN_ROOT: pRoot,
          PLUGIN_DATA: pData,
        };
        for (const [k, v] of Object.entries(declared.env ?? {})) {
          mergedEnv[k] = expandPluginPlaceholders(v, {
            root: pRoot,
            data: pData,
          });
        }
        delete mergedEnv.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE;
        delete mergedEnv.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE;
        delete mergedEnv.CREDENTIALS_DIRECTORY;
        specs.push({
          name: `plugin-${entry.name}-${serverName}`,
          command,
          args,
          env: Object.entries(mergedEnv).map(([name, value]) => ({
            name,
            value,
          })),
        });
      }
    }
  } catch {
    // Ошибка чтения стороннего плагина не мешает основному ходу ACP.
  }
  return specs;
}

const LANDLOCK_MEDIA_PARENT_KEYS = [
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_ALLOWED_USER_IDS",
  "AGENT_LANGUAGE",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_API_ENV_FILE",
  "IMAGE_GEN_MODEL",
  "TTS_GEMINI_MODEL",
  "TTS_GEMINI_VOICE",
  "WEB_SEARCH_GEMINI_MODEL",
  "KLIPY_API_KEY",
  "TENOR_API_KEY",
  "GIPHY_API_KEY",
  "GIF_VISION_MODEL",
  "GIF_CONTENT_FILTER",
  "SUPERBOT_TTS_BIN",
  "SUPERBOT_TTS_VENV",
  "SUPERBOT_TTS_VOICE",
  "FFMPEG_BIN",
  "GUEST_IMAGE_DAILY_CAP",
] as const;

const LANDLOCK_OWNER_DM_PARENT_KEYS = [
  "OWNER_USER_ID",
  ...DEEP_RESEARCH_FORWARDED_NONSECRET_ENV,
  "GITHUB_API_BASE_URL",
  "GITHUB_TOKEN",
  "GITHUB_TOKEN_FILE",
  "OWNER_DIGEST_ENABLED",
  "SECOND_BRAIN_DIR",
  "OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE",
] as const;

const LANDLOCK_OWNER_ONLY_STRIP_KEYS = [
  ...LANDLOCK_OWNER_DM_PARENT_KEYS,
  "SECOND_BRAIN_BIN",
  "SECOND_BRAIN_HOST",
  "SECOND_BRAIN_REMOTE_BIN",
] as const;

export function buildLandlockSuperbotMediaRelay(params: {
  readonly superbot: AcpMcpServer;
  readonly env: NodeJS.ProcessEnv;
  readonly context?: AntigravityTurnContext;
  readonly envFilePath?: string;
  readonly loadEnvFileInto: (path: string, env: NodeJS.ProcessEnv) => number;
  readonly createSuperbotDispatcher: (deps: {
    env: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
  }) => { callTool: PrivilegedToolCall };
  readonly fetchImpl?: typeof fetch;
}): { readonly allowedTools: ReadonlySet<string>; readonly callTool: PrivilegedToolCall } | undefined {
  const { superbot, env, context, envFilePath, loadEnvFileInto, createSuperbotDispatcher, fetchImpl } =
    params;
  const role = context?.scope?.role;
  const chatId = context?.chatId?.trim();
  const isScopedOrOwnerChat =
    !!chatId && (role === "owner" || role === "guest_dm" || role === "group");
  if (!isScopedOrOwnerChat) return undefined;

  const baseParentEnv: NodeJS.ProcessEnv = Object.fromEntries(
    superbot.env.map(({ name, value }) => [name, value]),
  );
  const mediaParentEnv: NodeJS.ProcessEnv = {
    ...baseParentEnv,
    PATH: env.PATH || "/usr/bin:/usr/local/bin",
  };
  for (const key of LANDLOCK_MEDIA_PARENT_KEYS) {
    if (env[key]) mediaParentEnv[key] = env[key];
  }

  const ownerDmCandidate = isPinnedOwnerDm(context) && context?.ownerFactoryGroup !== true;
  if (ownerDmCandidate) {
    for (const key of LANDLOCK_OWNER_DM_PARENT_KEYS) {
      if (env[key]) mediaParentEnv[key] = env[key];
    }
    if (env.ENABLE_SECOND_BRAIN?.trim() === "1") {
      mediaParentEnv.ENABLE_SECOND_BRAIN = "1";
      if (env.SECOND_BRAIN_PROXY_URL) mediaParentEnv.SECOND_BRAIN_PROXY_URL = env.SECOND_BRAIN_PROXY_URL;
      if (env.SECOND_BRAIN_PROXY_TOKEN_FILE) {
        mediaParentEnv.SECOND_BRAIN_PROXY_TOKEN_FILE = env.SECOND_BRAIN_PROXY_TOKEN_FILE;
      }
      if (env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE) {
        mediaParentEnv.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE =
          env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE;
      }
    }
  }

  const ownerProxy =
    role === "owner" &&
    env.ENABLE_SECOND_BRAIN?.trim() === "1" &&
    env.SECOND_BRAIN_PROXY_URL === "http://127.0.0.1:8739" &&
    env.SECOND_BRAIN_PROXY_TOKEN_FILE === PUBLIC_PROXY_TOKEN;
  if (ownerProxy) {
    mediaParentEnv.ENABLE_SECOND_BRAIN = "1";
    mediaParentEnv.SECOND_BRAIN_PROXY_URL = env.SECOND_BRAIN_PROXY_URL;
    mediaParentEnv.SECOND_BRAIN_PROXY_TOKEN_FILE = env.SECOND_BRAIN_PROXY_TOKEN_FILE;
  }

  if (envFilePath) {
    loadEnvFileInto(envFilePath, mediaParentEnv);
  }

  delete mediaParentEnv.SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE;
  delete mediaParentEnv.CREDENTIALS_DIRECTORY;

  // Fail-closed owner DM verification: even with role=owner, userId must be authorized
  // by the installation allowlist/pin after loading env, and chatId must equal userId.
  const isOwnerDm = ownerDmCandidate && isOwnerUserId(context?.userId, mediaParentEnv);
  if (!isOwnerDm) {
    for (const key of LANDLOCK_OWNER_ONLY_STRIP_KEYS) {
      delete mediaParentEnv[key];
    }
  } else {
    const rawOwnerTokenFile: string | undefined =
      env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE !== undefined
        ? env.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE
        : (mediaParentEnv as Record<string, string | undefined>).OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE;
    const explicitOwnerTokenFile = rawOwnerTokenFile?.trim();
    const mountedOwnerTokenFile = (() => {
      const credDir = env.CREDENTIALS_DIRECTORY?.trim();
      if (credDir) return join(credDir, "owner.token");
      if (mediaParentEnv.SECOND_BRAIN_PROXY_TOKEN_FILE?.trim() === PUBLIC_PROXY_TOKEN) {
        return OWNER_PROXY_TOKEN;
      }
      return undefined;
    })();
    const ownerTokenFile =
      rawOwnerTokenFile !== undefined ? explicitOwnerTokenFile : mountedOwnerTokenFile;
    if (
      !ownerTokenFile ||
      !isValidOwnerProxyTokenFile(ownerTokenFile, mediaParentEnv.SECOND_BRAIN_PROXY_TOKEN_FILE)
    ) {
      delete mediaParentEnv.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE;
    } else {
      mediaParentEnv.OWNER_SECOND_BRAIN_PROXY_TOKEN_FILE = ownerTokenFile;
    }
  }
  for (const relayKey of [
    "IVA_MEDIA_RELAY_URL",
    "IVA_MEDIA_RELAY_TOKEN",
    "IVA_FACTORY_RELAY_URL",
    "IVA_FACTORY_RELAY_TOKEN",
    "IVA_TOOL_RELAY_URL",
    "IVA_TOOL_RELAY_TOKEN",
  ]) {
    delete mediaParentEnv[relayKey];
  }

  const mediaDispatcher = createSuperbotDispatcher({
    env: mediaParentEnv,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  const allowedTools = new Set<string>(
    role === "owner"
      ? [
          "generate_image",
          "send_voice_reply",
          "send_gif",
          "react_emoji",
          "web_search",
          ...(ownerProxy ? ["query_second_brain"] : []),
          ...(isOwnerDm ? OWNER_DM_PRIVILEGED_TOOL_NAMES : []),
        ]
      : ["generate_image", "send_voice_reply", "react_emoji", "web_search"],
  );
  return {
    allowedTools,
    callTool: async (name, args) => {
      if (!allowedTools.has(name)) throw new Error("Not an allowed media relay tool");
      return mediaDispatcher.callTool(name, args);
    },
  };
}

async function landlockBuiltinMcp(env: NodeJS.ProcessEnv, context?: AntigravityTurnContext) {
  const servers = await resolveAntigravityMcpServers(env, context);
  if (!servers.length) return { servers, readOnly: [] };
  // systemd mounts this root-owned release read-only. Grant the entrypoints and
  // their import trees, not the release root (.env), all node_modules (.cache), or data.
  const st = statSync(HILBERT_RELEASE);
  if (process.cwd() !== HILBERT_RELEASE || st.uid !== 0 || (st.mode & 0o022) !== 0)
    throw new Error("Expected trusted Hilbert release directory");
  const code = ["package.json", "scripts/lib/ts-esm-hooks.ts", "agent/lib", "packages",
    "agent/skills/security-defense/outbound-sensitive-keys.json"];
  if (servers.some(s => s.name === "iva-tools")) {
    code.push("scripts/iva-acp-tools-mcp.ts", "agent/tools", "node_modules/eve", "node_modules/zod", "node_modules/croner");
  }
  if (servers.some(s => s.name === "superbot-tools")) {
    code.push("scripts/mcp/superbot-tools.ts", "scripts/mcp/image-allowance.ts", "scripts/mcp/deep-search.ts");
    if (existsSync(join(HILBERT_RELEASE, "knowledge-packs", "index.sqlite"))) {
      code.push("knowledge-packs/index.sqlite");
    }
  }
  const readOnly = code.map(path => join(HILBERT_RELEASE, path));
  if (servers.some(s => s.name === "superbot-tools" && s.env.some(e => e.name === "ENABLE_SECOND_BRAIN" && e.value === "1") &&
      s.env.some(e => e.name === "SECOND_BRAIN_PROXY_TOKEN_FILE" && e.value === PUBLIC_PROXY_TOKEN))) {
    readOnly.push(PUBLIC_PROXY_TOKEN);
  }
  const superbot = servers.find(s => s.name === "superbot-tools");
  const ivaTools = servers.find(s => s.name === "iva-tools");
  const role = context?.scope?.role;
  const chatId = context?.chatId?.trim();
  const threadId = context?.threadId?.trim() || null;

  let ownerFactoryCall: OwnerFactoryCall | undefined;
  let ownerRelayTools: readonly string[] | undefined;
  let superbotMediaRelay:
    | { readonly allowedTools: ReadonlySet<string>; readonly callTool: PrivilegedToolCall }
    | undefined;
  let ivaToolRelay:
    | { readonly allowedTools: ReadonlySet<string>; readonly callTool: PrivilegedToolCall }
    | undefined;

  if (superbot) {
    const isFactoryOwner = isAuthorizedFactoryOwnerTurn(context, env);
    const isScopedOrOwnerChat =
      !!chatId && (role === "owner" || role === "guest_dm" || role === "group");
    if (isFactoryOwner || isScopedOrOwnerChat) {
      // Eve compiles this provider into its cache. Load the operational dispatcher
      // from the checked release, in the parent only. Never copy inherited IVA_*.
      const entrypoint = superbot.args[0];
      const { createSuperbotDispatcher, loadEnvFileInto } = createRequire(entrypoint)(entrypoint) as {
        createSuperbotDispatcher: (deps: { env: NodeJS.ProcessEnv }) => { callTool: OwnerFactoryCall };
        loadEnvFileInto: (path: string, env: NodeJS.ProcessEnv) => number;
      };
      if (isFactoryOwner) {
        const parentEnv = buildParentOwnerRelayEnv({
          superbotEnv: superbot.env,
          env,
          role: context?.scope?.role,
          loadEnvFileInto,
          envFilePath: join(HILBERT_RELEASE, ".env"),
        });
        const dispatcher = createSuperbotDispatcher({ env: parentEnv });
        ownerRelayTools = isPinnedOwnerDm(context)
          ? OWNER_DM_RELAY_TOOL_NAMES
          : OWNER_FACTORY_TOOL_NAMES;
        const allowedParentTools: ReadonlySet<string> = new Set(ownerRelayTools);
        ownerFactoryCall = async (name, args) => {
          if (!allowedParentTools.has(name))
            throw new Error("Not an allowed owner relay tool");
          return dispatcher.callTool(name, args);
        };
      }
      if (isScopedOrOwnerChat) {
        superbotMediaRelay = buildLandlockSuperbotMediaRelay({
          superbot,
          env,
          context,
          envFilePath: join(HILBERT_RELEASE, ".env"),
          loadEnvFileInto,
          createSuperbotDispatcher,
        });
      }
    }
  }
  if (ivaTools && role === "owner" && chatId && context?.scope?.vault) {
    const pinnedVault = context.scope.vault;
    const pinnedChat = { id: chatId, threadId };
    const allowedTools = new Set<string>(["send_file"]);
    ivaToolRelay = {
      allowedTools,
      callTool: async (name, rawArgs) => {
        if (name !== "send_file") throw new Error("Not an allowed iva-tools relay tool");
        if (!isRecord(rawArgs) || typeof rawArgs.path !== "string" || !rawArgs.path.trim()) {
          return {
            content: [{ type: "text", text: JSON.stringify({ ok: false, error: "path is required" }) }],
            isError: true,
          };
        }
        const caption =
          typeof rawArgs.caption === "string" ? rawArgs.caption.slice(0, 1024) : undefined;
        const as = rawArgs.as === "document" ? "document" : undefined;
        const answer = await sendFile(
          { path: rawArgs.path, ...(caption !== undefined ? { caption } : {}), ...(as ? { as } : {}) },
          pinnedChat,
          {
            allowedRootsOverride: [pinnedVault],
            vaultRootOverride: pinnedVault,
            tokenOverride: env.TELEGRAM_BOT_TOKEN ?? "",
          },
        );
        return {
          content: [{ type: "text", text: JSON.stringify(answer) }],
          ...(answer.ok ? {} : { isError: true }),
        };
      },
    };
  }

  return { servers, readOnly, ownerFactoryCall, ownerRelayTools, superbotMediaRelay, ivaToolRelay };
}

export function makeAntigravityModel(
  model: string,
  options: {
    sessionId?: string;
    env?: NodeJS.ProcessEnv;
    withTools?: boolean;
    turnContext?: AntigravityTurnContext;
  } = {},
  middleware: LanguageModelMiddleware[] = [],
) {
  const env = options.env ?? process.env;
  const root = process.cwd();
  const rawVault = (env.ASSISTANT_VAULT_DIR ?? "").trim();
  const scope = options.turnContext?.scope;
  const restricted = scope !== undefined && scope.role !== "owner";
  const vault = scope?.vault ?? resolve(root, rawVault || "vault");
  const data = resolve(root, dataDir());
  const telegramChatId = options.turnContext?.chatId;
  const telegramSessionId = options.sessionId;
  const acp = makeAntigravityAcpModel(model, {
    sessionId: options.sessionId,
    // Earlier scoped sessions may already contain private system instructions.
    dataDir: restricted ? join(data, "acp-scopes", scope.id, "prompt-v2") : data,
    cwd: env.IVA_LANDLOCK_SANDBOX === "1" || restricted || existsSync(vault) ? vault : root,
    scope,
    scoped: restricted,
    maxEffort: restricted ? "medium" : undefined,
    thinkingEffort: antigravityThinkingEffort(env),
    permissions: restricted ? "sandbox" : antigravityPermissions(env),
    disableDefaultCustomizations: env.IVA_LANDLOCK_SANDBOX === "1" || restricted || antigravityDisableDefaultCustomizations(env),
    env,
    onTurnModelResolved:
      telegramChatId && telegramSessionId
        ? (info) => {
            try {
              recordTelegramRoutedModel({
                chatKey: chatKeyOf(
                  telegramChatId,
                  options.turnContext?.threadId,
                ),
                sessionId: telegramSessionId,
                routedModel: info.routedModel,
                effort: info.effort,
                fallbackUsed: info.fallbackUsed,
                getStatusImpl: getChatStatus,
                setStatusIfImpl: setChatStatusIf,
              });
            } catch {
              // Routing telemetry is best-effort and must never break delivery.
            }
          }
        : undefined,
    landlockMcp: options.withTools === false ? undefined : () => landlockBuiltinMcp(env, options.turnContext),
    mcpServers:
      options.withTools === false
        ? []
        : () => resolveAntigravityMcpServers(env, options.turnContext),
  });
  if (!restricted) return middleware.length ? wrapLanguageModel({ model: acp, middleware }) : acp;
  return wrapLanguageModel({
    model: acp,
    middleware: [
      { transformParams({ params }) {
        if (params.responseFormat?.type === "json") throw new Error("Unexpected structured scoped ACP call");
        return Promise.resolve({ ...params, prompt: authorizedDelivery(params.prompt, scope.deliveryStamp) });
      } },
      outputPrivacyGuardMiddleware,
      ...middleware,
      // Scoped ACP deliberately discards system/history. Supply our own guidance
      // as part of the current delivery, AFTER scoped image enrichment.
      { transformParams({ params }) {
        return Promise.resolve({ ...params, prompt: [
          { role: "user", content: [{ type: "text", text: scopedGuidance(scope) }] }, ...params.prompt,
        ] });
      } },
    ],
  });
}

function makeBareTextModel(
  model: string,
  sessionId?: string,
  usage?: UsageLabel,
  turnContext?: AntigravityTurnContext,
) {
  // Codex-подписка говорит на Responses API — отдельная модель-фабрика (@ai-sdk/openai).
  // Claude-подписка — тоже своя модель: рукописная LanguageModelV4 поверх Claude Code CLI
  // (stream-json), потому что API-адреса у неё нет вовсе.
  // Antigravity — официальный немодифицированный `agy acp` (ACP v1, ADR-0034).
  // Go выбирает провод явно; остальные API-ключи говорят chat/completions.
  if (turnContext?.scope && turnContext.scope.role !== "owner" && providerName !== "antigravity")
    throw new Error("Scoped Telegram turns require the sandboxed Antigravity ACP provider");
  if (providerName === "codex") return makeCodexModel(model, sessionId);
  if (providerName === "claude")
    return makeClaudeCliModel(model, {
      sessionId,
      turn: usage,
      attemptMiddleware: modelFirstChunkDeadlineMiddleware,
    });
  if (providerName === "opencode")
    return makeOpenCodeModel(
      model,
      providerConfig.opencodeProtocol!,
      sessionId,
    );
  return createOpenAICompatible({
    name: `iva-${providerName}`,
    baseURL: providerConfig.baseURL,
    apiKey: providerConfig.apiKey,
    // Без этого стрим OpenAI-совместимых провайдеров НЕ несёт usage (нет stream_options:
    // {include_usage:true}) → событие step.completed приходит без поля usage, и учёт токенов
    // (agent/hooks/usage.ts) пуст. Включаем, чтобы провайдер отдавал расход в финальном чанке.
    includeUsage: true,
  })(model);
}

// --- Рассуждение в истории хода: возвращаем там, где вендор его принимает ---------------------
// eve хранит вывод модели в истории и реплеит его на каждом следующем шаге и ходе. Правило одно
// на всех вендоров: replaysReasoning в MODEL_PROVIDERS (agent/lib/model-provider.ts) и протокол
// Go выбираются вместе в withReplayableReasoning. 15.10.2026: Go chat/completions (16 моделей),
// Ollama Cloud (оба DeepSeek) приняли второй запрос с reasoning_content и без.
// SDK openai-compatible сам возвращает полученное рассуждение этим полем; DeepSeek в thinking
// mode требует возврат после инструмента (#296). Codex сохраняет encrypted_content, как прежде.
// custom и OpenRouter ждут пробы возврата; Go Responses и Claude тоже чистят вывод
// и промпт, включая историю, записанную до смены вендора в той же сессии.
// Исходный дефект закрыт у всех: deepseek (openai-compatible) отдавал reasoning-часть без поля
// `text`, а ai@7 ModelMessage-схема требует у reasoning string `text` → AI_InvalidPromptError в
// standardizePrompt ещё до модели, и сессия отравлена навсегда (Iva молчит в треде до сброса).
// Промпт до middleware уже провалидирован, поэтому такая часть режется на выходе, а не на входе.
// Подтверждено репродукцией: reasoning с text:"" проходит, без text — FAIL.
const REASONING_PART_TYPES = new Set([
  "reasoning",
  "reasoning-start",
  "reasoning-delta",
  "reasoning-end",
  "reasoning-file",
]);

type StreamPart = { type: string; delta?: unknown };
type ContentPart = { type: string; text?: unknown };

/** Часть вывода, которой нельзя в историю: любое рассуждение у вендора без возврата, и
 *  рассуждение без строки у любого (оно отравило бы реплей). */
function unreplayableOutput(part: StreamPart | ContentPart, replays: boolean) {
  if (!REASONING_PART_TYPES.has(part.type)) return false;
  if (!replays) return true;
  if (part.type === "reasoning")
    return typeof (part as ContentPart).text !== "string";
  if (part.type === "reasoning-delta")
    return typeof (part as StreamPart).delta !== "string";
  return false;
}

// Принято: рассуждение прошлых ходов едет в запросы до свёртки, увеличивая входные токены; свёртка его вырезает.
export function reasoningReplayMiddleware(
  replays: boolean,
): LanguageModelMiddleware {
  return {
    transformParams({ params }) {
      if (replays) return Promise.resolve(params);
      return Promise.resolve({
        ...params,
        prompt: params.prompt.map((message) =>
          message.role === "assistant"
            ? {
                ...message,
                content: message.content.filter(
                  (part) => !REASONING_PART_TYPES.has(part.type),
                ),
              }
            : message,
        ),
      });
    },
    async wrapGenerate({ doGenerate }) {
      const result = await doGenerate();
      return {
        ...result,
        content: result.content.filter(
          (part) => !unreplayableOutput(part, replays),
        ),
      };
    },
    async wrapStream({ doStream }) {
      const { stream, ...rest } = await doStream();
      return {
        ...rest,
        stream: stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              if (!unreplayableOutput(part, replays)) controller.enqueue(part);
            },
          }),
        ),
      };
    },
  };
}

/** Оборачивает текстовую модель правилом возврата рассуждения активного вендора. */
export function withReplayableReasoning(
  model: WrappableModel,
  replays: boolean = MODEL_PROVIDERS[providerName].replaysReasoning &&
    (providerName !== "opencode" ||
      providerConfig.opencodeProtocol === "chat-completions"),
): WrappableModel {
  return wrapLanguageModel({
    model,
    middleware: reasoningReplayMiddleware(replays),
  });
}
