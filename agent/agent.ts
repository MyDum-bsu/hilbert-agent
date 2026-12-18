import {
  claudeContextWindow,
  providerContextWindow,
} from "../packages/context-window/index.ts";
import { colleagueBotIdOfTurn, usesHelperModel } from "./lib/eve-auth.ts";
import { readColleague, type ColleagueEntry } from "./lib/colleagues.ts";
import { MODEL_PROVIDER_NAMES, MODEL_PROVIDERS, type ModelProviderName } from "./lib/model-provider.ts";
import { readAuth } from "./lib/codex-auth.ts";
import { resolveDataDir } from "./lib/data-dir.ts";
import {
  ensureScopeVault,
  includeStaticInstructionsForHilbertScope,
  isNonOwnerAuth,
  isSkillAllowedForHilbertScope,
  isToolAllowedForHilbertScope,
  projectSkillForHilbertScope,
  resolveScopeFromAuth,
} from "./lib/hilbert-scope.ts";
import { defineAgent, defineDynamic } from "eve";
// Провайдер и его модели — единый источник в provider.ts (тот же конфиг у agent/vision.ts
// и the selected helper model).
// codex = подписка ChatGPT (Responses API + OAuth); ollama/opencode = OpenAI-совместимый chat.
import {
  providerName,
  providerEndpoint,
  compatibleThinkingEffort,
  providerConfig as cfg,
  providerReplaysReasoning,
  withReplayableReasoning,
  makeTextModel,
} from "./provider.ts";
import { stepUsageLabel, transportOfProvider } from "./lib/usage-tap.ts";
import { compactionThresholdPercent } from "./lib/compaction.ts";
import { chatModelSeesImages } from "./vision.ts";

export { transportOfProvider };
export const GOOGLE_GEMINI_OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
export const CLI_SUBPROCESS_PROVIDERS = new Set(["antigravity", "claude"]);

export function stepModelChoice(
  ctx: Parameters<typeof usesHelperModel>[0] & { session: { id: string } },
  deps: {
    readonly readColleague?: (botId: string) => ColleagueEntry | null;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
) {
  const colleagueBotId = colleagueBotIdOfTurn(ctx, deps.env);
  if (colleagueBotId !== null) {
    const colleague = (deps.readColleague ?? readColleague)(colleagueBotId);
    if (colleague !== null) {
      const targetProvider = colleague.provider;
      const model = colleague.model;
      const contextWindow =
        targetProvider === "claude"
          ? Math.min(
              providerContextWindow(targetProvider, model),
              claudeContextWindow(model),
            )
          : providerContextWindow(targetProvider, model);
      return Object.freeze({
        provider: targetProvider,
        model,
        contextWindow,
        seesImages:
          targetProvider === providerName
            ? () => chatModelSeesImages(model)
            : () =>
                Promise.resolve(
                  targetProvider === "codex" ||
                    targetProvider === "claude" ||
                    targetProvider === "antigravity",
                ),
        sessionId: ctx.session.id,
      });
    }
  }
  const helperModel = usesHelperModel(ctx);
  const model = helperModel
    ? process.env.HELPER_MODEL === undefined
      ? MODEL_PROVIDERS[providerName].defaultHelperModel || cfg.textModel
      : process.env.HELPER_MODEL.trim() || cfg.textModel
    : cfg.textModel;
  const contextWindow =
    helperModel && providerName === "claude"
      ? Math.min(
          providerContextWindow(providerName, model),
          claudeContextWindow(model),
        )
      : cfg.contextWindow;
  return Object.freeze({
    provider: providerName,
    model,
    contextWindow,
    seesImages: () => chatModelSeesImages(model),
    sessionId: ctx.session.id,
  });
}

export function resolveNonOwnerStepModel(
  auth: Parameters<typeof isNonOwnerAuth>[0],
  baseChoice: ReturnType<typeof stepModelChoice>,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!isNonOwnerAuth(auth))
    return { choice: baseChoice, env: undefined, transport: transportOfProvider(baseChoice.provider) };
  const scope = resolveScopeFromAuth(auth, env);
  if (scope.role === "owner") throw new Error("Invalid non-owner scope");
  ensureScopeVault(scope);

  const rawProvider = (env.HILBERT_GUEST_PROVIDER ?? "custom").trim().toLowerCase();
  if (CLI_SUBPROCESS_PROVIDERS.has(rawProvider)) throw new Error("Non-owner CLI provider forbidden");
  if (!(MODEL_PROVIDER_NAMES as readonly string[]).includes(rawProvider))
    throw new Error("Invalid HILBERT_GUEST_PROVIDER");
  const provider = rawProvider as ModelProviderName;
  const model = (env.HILBERT_GUEST_MODEL ?? (provider === "custom"
    ? "gemini-4-hydrogen" : MODEL_PROVIDERS[provider].defaultModel)).trim();
  if (!model) throw new Error("Missing HILBERT_GUEST_MODEL");
  const scopedEnv = {
    ...env,
    ASSISTANT_VAULT_DIR: scope.vaultDir,
    HILBERT_NON_OWNER_SANDBOX: "1",
  };
  const { baseURL, apiKey } = provider === "custom"
    ? guestCustomEndpoint(env)
    : providerEndpoint(provider, scopedEnv);
  if (!URL.canParse(baseURL) || new URL(baseURL).protocol !== "https:")
    throw new Error("Guest model requires an HTTPS endpoint");
  if (provider === "codex") {
    const authDir = resolveDataDir(process.cwd(), env.ASSISTANT_DATA_DIR);
    if (!readAuth(authDir)?.access_token?.trim()) throw new Error("Missing guest Codex credentials");
  } else if (!apiKey?.trim()) {
    throw new Error("Missing guest API key");
  }
  return {
    choice: {
      provider, model,
      contextWindow: providerContextWindow(provider, model),
      seesImages: () => Promise.resolve(provider === "codex" || /^gemini-/iu.test(model)),
      sessionId: baseChoice.sessionId,
    },
    env: {
      ...scopedEnv,
      ...(provider === "custom" ? { CUSTOM_BASE_URL: baseURL, CUSTOM_API_KEY: apiKey } : {}),
    } as NodeJS.ProcessEnv,
    transport: transportOfProvider(provider),
  };
}

function guestCustomEndpoint(env: NodeJS.ProcessEnv) {
  const baseURL = (env.HILBERT_GUEST_BASE_URL ?? GOOGLE_GEMINI_OPENAI_BASE_URL).trim().replace(/\/+$/u, "");
  const apiKey = env.HILBERT_GUEST_API_KEY?.trim() ||
    (baseURL === GOOGLE_GEMINI_OPENAI_BASE_URL ? env.GEMINI_API_KEY?.trim() : undefined);
  return { baseURL, apiKey };
}

export default defineAgent({
  allowsTool: isToolAllowedForHilbertScope,
  allowsSkill: isSkillAllowedForHilbertScope,
  includeStaticInstructions: includeStaticInstructionsForHilbertScope,
  transformSkill: projectSkillForHilbertScope,
  // Модель строится на каждом шаге хода, а не при сборке: OpenCode Go требует ID диалога в
  // заголовке каждого запроса, а sessionId известен только здесь. Для остальных провайдеров
  // это та же модель, что раньше была статической (см. provider.ts, providerRequestHeaders).
  // step.started, не session.started: на self-host сессия — durable workflow, и выбор на
  // session.started eve сохраняет в журнал, а объект модели не сериализуется
  // (DynamicModelSelectionError). Шаговый резолвер живёт только в памяти. Модель та же на
  // каждом шаге, поэтому кэш промпта у провайдера не сбрасывается.
  model: defineDynamic({
    events: {
      "step.started": (event, ctx) => {
        const { choice, env: scopedEnv, transport } = resolveNonOwnerStepModel(
          ctx.session.auth, stepModelChoice(ctx),
        );
        return {
          invocation: { provider: choice.provider, model: choice.model, transport },
          model: withReplayableReasoning(
            makeTextModel({
              ...choice,
              ...(scopedEnv ? { env: scopedEnv } : {}),
              chatModelSeesImages: choice.seesImages,
              usage: stepUsageLabel(event, choice.sessionId),
            }),
            providerReplaysReasoning(choice.provider, scopedEnv),
          ),
          modelContextWindowTokens: choice.contextWindow,
          modelCompactionThresholdPercent: compactionThresholdPercent(
            choice.contextWindow,
          ),
        };
      },
    },
  }),
  // eve maps this provider-agnostic setting to reasoning_effort for the
  // OpenAI-compatible Ollama Cloud and OpenCode Go endpoints.
  reasoning: compatibleThinkingEffort,
  // Окно контекста едет вместе с выбором модели выше (у динамической модели место ему
  // только там). ВАЖНО: значение ОБЯЗАНО быть ≤ реального окна модели, иначе запрос
  // переполнит окно до компактации.
  // Единственная свёртка: eve готовит пересказ истории в фоне между ходами по
  // порогу из agent/lib/compaction.ts и применяет готовый снимок перед следующим шагом.
  compaction: {
    thresholdPercent: compactionThresholdPercent(cfg.contextWindow),
  },
  // Сессия eve — durable workflow: каждый ход проигрывает весь журнал событий заново, и на
  // сутках активного чата реплей переваливает за потолок 240 с (vercel/workflow), ход
  // не стартует. Сутки от создания — штатный потолок eve: ход завершается, следующее
  // сообщение открывает свежую сессию. Память живёт в vault и это переживает; роллап
  // берёт на каждый день ночи свою сессию и снимает её после хода.
  // Auto-compaction keeps per-step context bounded forever; never halt at a 40M cumulative wall.
  limits: {
    sessionTimeoutMs: 24 * 60 * 60 * 1000,
    maxInputTokensPerSession: false,
  },
});
