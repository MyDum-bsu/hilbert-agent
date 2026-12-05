// Deterministic, zero-latency 2-tier effort router for per-turn thinking level
// selection (e.g. `thought_level` on `gemini-4-neon` without breaking ACP session cache).
//
// Invariants:
//   1. If the user manually pinned `/think` in `settings.json`, ALWAYS respect
//      the explicit pin (`override: false`).
//   2. Tier 1 (deep math / formal verification / architecture / security / complex debugging)
//      is evaluated BEFORE Tier 2 fast rules so complex queries are NEVER downgraded to `low`.
//   3. Pure and synchronous: <1 ms per call, zero network I/O.
import { join } from "node:path";
import { dataDir } from "./data-dir.ts";
import { readSettings } from "./settings.ts";

export type EffortLevel = "low" | "medium" | "high" | "xhigh";
export type EffortTier = "fast" | "balanced" | "deep";

export type RouteEffortOptions = {
  readonly hasMedia?: boolean;
  readonly hasExplicitPin?: boolean;
  readonly explicitPinEffort?: EffortLevel;
  readonly fallbackEffort?: EffortLevel;
};

export type EffortRouteDecision = {
  readonly effort: EffortLevel;
  readonly tier: EffortTier;
  readonly reason: string;
  readonly override: boolean;
};

export type QueryBudgetAssessment = {
  readonly effort: EffortLevel;
  readonly tier: EffortTier;
  readonly reason: string;
  readonly maxToolCalls: number;
  readonly maxWallMs: number;
  readonly allowDeepResearch: boolean;
};

export type ExplicitThinkPin =
  | { readonly hasExplicitPin: false }
  | { readonly hasExplicitPin: true; readonly effort: EffortLevel };

export function normalizeEffortLevel(
  raw: unknown,
): EffortLevel | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "low" || normalized === "minimal") return "low";
  if (normalized === "medium") return "medium";
  if (normalized === "high") return "high";
  if (normalized === "xhigh" || normalized === "max") return "xhigh";
  return undefined;
}

export function tierForEffort(effort: EffortLevel): EffortTier {
  if (effort === "low") return "fast";
  if (effort === "medium") return "balanced";
  return "deep";
}

export function isAutoEffortRouterEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = (env.IVA_AUTO_EFFORT_ROUTER ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/**
 * Checks `settings.json` for a manual `/think` pin.
 * Values `"auto"`, `""`, `null`, or absent mean auto-routing is allowed.
 */
export function readExplicitThinkPin(
  settingsFile: string = join(dataDir(), "settings.json"),
): ExplicitThinkPin {
  const settings = readSettings(settingsFile);
  const candidate =
    settings.thinkingEffort ?? settings.thinkPin ?? settings.effortPin;
  if (
    typeof candidate === "string" &&
    candidate.trim().toLowerCase() === "auto"
  ) {
    return { hasExplicitPin: false };
  }
  const effort = normalizeEffortLevel(candidate);
  if (effort !== undefined) {
    return { hasExplicitPin: true, effort };
  }
  return { hasExplicitPin: false };
}

const SHORT_DEFINITION_QUERY_RE =
  /^(?:(?:in\s+one\s+sentence\s+)?define|what\s+is|what's|what\s+does|meaning\s+of|explain\s+the\s+term|что\s+такое|коротко\s*[,:]?\s*что\s+такое|дай\s+определение|объясни\s+термин)\s+[\s\S]{0,100}\??$/iu;

const DEEP_INTENT_RE =
  /(?<![\p{L}\p{N}_])(?:prove|proof\s+(?:of|for)(?!\s+concept\b)|formally\s+verify|verify\s+(?:the\s+)?(?:invariant|proof|theorem|lemma)|compare|synthesize|analy[sz]e|debug|derive|root\s+cause|(?:security|code)\s+audit\s+(?:of|for|status|result|findings?)|trade-?offs?\s+between|(?:convergence\s+rate|tight\s+bound|upper\s+bound|lower\s+bound|duality\s+gap|kkt\s+conditions?|lp\s+relaxation)\s+(?:of|for)|numerical\s+(?:stability|instability|bug|precision|error)\s+(?:of|for|in)|architecture\s+(?:of|for)\s+(?:this|the|our)|race\s+condition|deadlock|distributed\s+(?:consensus|lock|queue|transaction)|multi-?paper|cross-?paper|temporal\s+specification|prompt\s+injection\s+(?:defense|model|bypass|audit)|fail-?closed\s+(?:design|invariant|audit)|докаж\p{L}*|проверь\s+формально|сравни\p{L}*|разбери\p{L}*|спроектир\p{L}*|отлад\p{L}*|вывед\p{L}*|гонк\p{L}*|дедлок\p{L}*|взаимн\p{L}*\s+блокиров|распределенн\p{L}*\s+(?:консенсус|блокиров|очеред|транзакц))(?![\p{L}\p{N}_])/iu;

// ── Tier 1: High-priority deep reasoning signals (math, proofs, formal, architecture, audits) ──

const DEEP_RULES: ReadonlyArray<readonly [reason: string, pattern: RegExp]> = [
  [
    "math-proof",
    /(?<![\p{L}\p{N}_])(?:докаж\p{L}*|доказательств\p{L}*|лемм\p{L}*|теорем\p{L}*|контрпример\p{L}*|инвариант\p{L}*|асимптотик\p{L}*|вывед\p{L}*\s+формул\p{L}*|оценк\p{L}*\s+(?:сложност|сходимост|погрешност)|верхн\p{L}*\s+оценк\p{L}*|нижн\p{L}*\s+оценк\p{L}*|prove|proof|theorem|lemma|corollary|counterexample|invariant|tight\s+bound|upper\s+bound|lower\s+bound|convergence\s+rate|derive\s+(?:the\s+)?(?:formula|bound|gradient|loss|objective)|first\s+principles|step-by-step\s+proof)(?![\p{L}\p{N}_])/iu,
  ],
  [
    "formal-verification-opt",
    /(?<![\p{L}\p{N}_])(?:lean\s*4|lean4|bv_decide|z3|tla\+|tlaplus|smt\s*solver|sat\s*solver|milp|ilp|convex\s+opt\p{L}*|lagrang\p{L}*|kkt|duality\s+gap|sdp\b|lp\s+relax\p{L}*|formal\s+verif\p{L}*|формальн\p{L}*\s+верификац\p{L}*)(?![\p{L}\p{N}_])/iu,
  ],
  [
    "aro-rlvr-theory",
    /(?<![\p{L}\p{N}_])(?:aro\b|1-closure|closure\s+(?:envelope|schedule|subclass)|cayley(?:py)?|pass@k|pass@\d+|rlvr|grpo|ppo\b|dpo\b|reward\s+hacking|policy\s+gradient|kl[\s-]*divergence|importance\s+sampling|bellman|advantage\s+estimat\p{L}*)(?![\p{L}\p{N}_])/iu,
  ],
  [
    "numerical-stability",
    /(?<![\p{L}\p{N}_])(?:softmax|logsumexp|log-sum-exp|underflow|overflow|gradient\s+(?:vanish\p{L}*|explod\p{L}*)|numerical\s+(?:stability|instability|bug|precision|error)|численн\p{L}*\s+(?:устойчив\p{L}*|неустойчив\p{L}*|стабильност\p{L}*|баг\p{L}*|ошибк\p{L}*|погрешност\p{L}*)|flash\s*attention|kv[\s-]*cache\s+(?:quant|evict|compress|layout))(?![\p{L}\p{N}_])/iu,
  ],
  [
    "system-design-architecture",
    /(?<![\p{L}\p{N}_])(?:system\s+design|architect(?:ure|ural)\s+(?:review|design|plan|comparison|trade-?offs?)|системн\p{L}*\s+дизайн\p{L}*|спроектир\p{L}*\s+(?:архитектур|систем|изоляц|пайплайн|хранилищ|очеред|роутер)|архитектур\p{L}*\s+(?:систем|мульти-?юзер|изоляц|агент|решен|компромисс|разбор|аудит)|distributed\s+(?:consensus|lock|queue|transaction)|trade-?offs?\s+between|isolation\s+invariant)(?![\p{L}\p{N}_])/iu,
  ],
  [
    "security-code-audit",
    /(?<![\p{L}\p{N}_])(?:security\s+audit|code\s+audit|threat\s+model|аудит\s+(?:безопасност|кода|архитектур)|ревью\s+(?:безопасност|кода|архитектур)|найди\s+(?:уязвимост|дыр\p{L}*|гонк\p{L}*|race\s+condition|deadlock)|race\s+condition|deadlock|prompt\s+injection\s+(?:defense|model|bypass|audit)|fail-?closed\s+(?:design|invariant|audit))(?![\p{L}\p{N}_])/iu,
  ],
  [
    "multi-paper-synthesis",
    /(?<![\p{L}\p{N}_])(?:multi-?paper|cross-?paper|synthesize\s+(?:(?:these|the)\s+)?(?:(?:\d+|two|three|four|five|six|seven|eight|nine|ten|several|multiple|some|various|numerous|few|a\s+few|a\s+couple\s+of|couple\s+of)\s+)?(?:research\s+)?papers|compare\s+(?:(?:these|the)\s+)?(?:(?:\d+|two|three|four|five|six|seven|eight|nine|ten|several|multiple|some|various|numerous|few|a\s+few|a\s+couple\s+of|couple\s+of)\s+)?(?:research\s+)?papers|синтез\p{L}*\s+(?:\p{L}+\s+){0,2}?стат\p{L}*|сравни\s+(?:метод\p{L}*|стать\p{L}*|подход\p{L}*|архитектур\p{L}*)\s+(?:\S+\s+){0,4}?(?:и|vs|против)|разбери\s+(?:глубоко|детально|по\s+формулам)|подумай\s+(?:глубоко|тщательно)|deep\s+dive\s+into)(?![\p{L}\p{N}_])/iu,
  ],
  [
    "complex-debugging",
    /(?<![\p{L}\p{N}_])(?:root\s+cause|почему\s+(?:ломается|падает|течёт|расходится|не\s+сходится)\s+(?:\S+\s+){0,4}?(?:кэш|сесси|инвариант|градиент|лок|очеред|обучен|тренировк)|отлад\p{L}*\s+(?:\S+\s+){0,3}?(?:инвариант|гонк|баг|утечк|кэш|сесси|реплей)|debug\p{L}*\s+(?:\S+\s+){0,3}?(?:invariant|race|deadlock|memory\s+leak|cache\s+invalidation|numerical))(?![\p{L}\p{N}_])/iu,
  ],
];

// ── Tier 2: Balanced (medium) guard signals vs Fast (low) signals ──

const BALANCED_SIGNALS_RE =
  /(?<![\p{L}\p{N}_])(?:second\s+brain|секонд\s*брейн|радар\p{L}*|конкурс\p{L}*|хакатон\p{L}*|ваканси\p{L}*|дайджест\p{L}*|digest|north[\s_]*star|обзор\s+дня|сводк\p{L}*|саммари|резюме|перескаж\p{L}*|суммариз\p{L}*|summar(?:y|ize)|найди\s+в\s+(?:базе|памяти|каналах|телеграм)|что\s+(?:писали|обсуждали|нового|вышло)|посты\s+про|коммит\p{L}*|релиз\p{L}*|changelog|прайс|сравни|объясни|explain|как\s+(?:работает|настроить|починить|сделать|устроен)|напиши\s+(?:скрипт|функц|код|тест|план|письмо|пост)|write\s+a\s+(?:script|function|test|summary|plan)|рефактор|refactor|review\s+(?:this|my|the)|проверь\s+(?:код|файл|конфиг|скрипт|pr|дифф|статус)|какие\s+(?:изменения|задачи|планы|новости)|инженер\p{L}*|pipeline|docker|systemd|nginx|postgres|sqlite|typescript|python|rust)(?![\p{L}\p{N}_])/iu;

const FAST_GREETING_OR_ACK_RE =
  /^(?:привет(?:ик|ствую)?|хай|здаров\p{L}*|здорово|ку|йоу|хеллоу|добр(?:ое|ый|ого|ой)\s+(?:утро|день|вечер|ночи|дня|утра)|hello|hi|hey|yo|gm|gn|good\s+(?:morning|afternoon|evening|night)|ок(?:ей)?|оке|ага|угу|ясно|понял\p{L}*|понятно|супер|отлично|круто|класс(?:но)?|спасибо(?:\s+большое)?|спс|благодарю|принято|готово|да|нет|лан|ладно|пока|до\s+связи|спокойной\s+ночи|ok|okay|thanks?(?:\s+a\s+lot)?|thx|ty|got\s+it|cool|nice|great|awesome|sure|yep|yup|nope|yes|no|done|bye|cheers|как\s+дела|ты\s+тут|на\s+связи|живой)(?:(?:[\s,!?.:;—–-]|\p{Extended_Pictographic}\uFE0F?)+(?:привет|спасибо|спс|ок|окей|бро|гильберт|бот|ты\s+тут|как\s+дела|на\s+связи|thanks|thx|hilbert|bro))*(?:[\s,!?.:;—–-]|\p{Extended_Pictographic}\uFE0F?)*$/iu;

const FAST_REMINDER_OR_TASK_RE =
  /^(?:(?:поставь|создай|добавь|сделай|установи)\s+(?:мне\s+)?напоминан\p{L}*|напомни(?:\s+мне)?|добавь\s+в\s+задачи|\/tasks?(?![\p{L}\p{N}_])|set\s+(?:a\s+)?reminder|remind\s+me)(?![\p{L}\p{N}_])/iu;

const FAST_MEDIA_ACTION_RE =
  /^(?:(?:скинь|пришли|отправь|кинь|найди|покажи)\s+(?:мне\s+)?(?:гифк\p{L}*|гиф|gif|мем\p{L}*|стикер\p{L}*)|(?:send|drop|show)\s+(?:me\s+)?(?:a\s+)?(?:gif|meme|sticker)|озвучь\s+это|поставь\s+реакц\p{L}*)/iu;

const FAST_QUICK_LOOKUP_RE =
  /^(?:(?:quick|fast|brief|short)\s+(?:web\s+)?(?:search|lookup|check)(?=\s|:|-|$)|(?:quickly|briefly)\s+(?:search|look\s+up|check)(?=\s|:|-|$)|(?:check|verify)\s+(?:this\s+)?(?:link|url)(?=\s|:|-|$)|link\s+check(?=\s|:|-|$)|look\s+up(?=\s|:|-|$)|быстрый\s+поиск(?=\s|:|-|$)|быстро\s+(?:найди|проверь|посмотри|глянь)(?=\s|:|-|$)|проверь\s+(?:эту\s+)?ссылк\p{L}*(?=\s|:|-|$)|посмотри\s+(?:эту\s+)?ссылк\p{L}*(?=\s|:|-|$)|глянь\s+(?:эту\s+)?ссылк\p{L}*(?=\s|:|-|$))/iu;

const FAST_SIMPLE_FACT_RE =
  /^(?:сколько\s+(?:сейчас\s+)?(?:времени|время|градусов|стоит|будет\s+\d)|который\s+час|какая\s+(?:сейчас\s+)?(?:погода|дата)|какая\s+сегодня\s+дата|какая\s+(?:последняя\s+)?версия|какое\s+сегодня\s+число|когда\s+(?:вышел|вышла|выпустили)|какой\s+сегодня\s+день|переведи(?:\s+на\s+\p{L}+)?[:\s]|что\s+такое|что\s+(?:значит|означает)(?:\s+слово|\s+аббревиатура)?|дай\s+определение|коротко\s*[,:]?\s*что\s+такое|кто\s+такой|what\s+time\s+is\s+it|what\s+(?:date|day)\s+is\s+it|what(?:'s|\s+is)\s+(?:the\s+)?date|what\s+is\s+|what's\s+|what\s+does\s+[\s\S]{1,80}\s+mean|meaning\s+of|define\s+|in\s+one\s+sentence\s+define|latest\s+version\s+of|latest\s+[^\s?]{1,40}(?:\s+[^\s?]{1,40}){0,3}\s+version|what\s+version|today's\s+date|when\s+(?:was|did)\s+[\s\S]{1,80}\s+(?:released|come\s+out)|release\s+(?:date|version)\s+of|who\s+(?:is|was|invented|created)|how\s+old\s+is|weather\s+in\b|translate\s+to\b)/iu;

const FAST_BANTER_RE =
  /(?:playful\s+banter|\bbanter\b|light(?:ly)?\s+roast|roast\s+me|tell\s+(?:me\s+)?a\s+joke|joke\s+of\s+the\s+day|make\s+me\s+laugh|play\s+with\s+me|let's\s+banter|пошути|шутк\p{L}*|развлеки|болтовн\p{L}*|легк\p{L}*\s+подкол\p{L}*|подколи(?:\s+меня)?|поиграй\s+со\s+мной)/iu;

const FAST_LOOKUP_PREFIX_RE =
  /^(?:(?:quick|fast|brief|short)\s+(?:web\s+)?(?:search|lookup|check)|(?:quickly|briefly)\s+(?:search|look\s+up|check)|look\s+up|быстрый\s+поиск|быстро\s+(?:найди|проверь|посмотри|глянь))[\s,:;-]*/iu;

const FAST_FACT_LOOKUP_QUERY_RE =
  /^(?:what\s+time\s+is\s+it|what\s+(?:date|day)\s+is\s+it|what(?:'s|\s+is)\s+(?:the\s+)?date|today's\s+date|what\s+version|latest\s+version\s+of|latest\s+[^\s?]{1,40}(?:\s+[^\s?]{1,40}){0,3}\s+version|current\s+[^\s?]{1,40}(?:\s+[^\s?]{1,40}){0,3}\s+version|release\s+(?:date|version)\s+of|when\s+(?:was|did)\s+[\s\S]{1,80}\s+(?:released|come\s+out)|who\s+(?:is|was|invented|created)|how\s+old\s+is|weather\s+in\b|translate\s+to\b|сколько\s+(?:сейчас\s+)?(?:времени|время|градусов|стоит|будет\s+\d)|который\s+час|какая\s+(?:сейчас\s+)?(?:погода|дата)|какая\s+сегодня\s+дата|какая\s+(?:последняя\s+)?версия|какое\s+сегодня\s+число|когда\s+(?:вышел|вышла|выпустили)|какой\s+сегодня\s+день|переведи(?:\s+на\s+\p{L}+)?[:\s]|кто\s+такой)/iu;

const DEFINITION_PREFIX_RE =
  /^(?:(?:in\s+one\s+sentence\s+)?define|what\s+is|what's|what\s+does|meaning\s+of|explain\s+the\s+term|что\s+такое|коротко\s*[,:]?\s*что\s+такое|дай\s+определение|объясни\s+термин)\s+/iu;

const DEFINITION_CONTEXT_RE =
  /(?<![\p{L}\p{N}_])(?:this|that|these|those|our|my|your|their|given|for|of|in|between|under|with|without|against|vs|versus|because|when|where|how|этот|эта|это|этой|этого|эти|этих|наш\p{L}*|мой|моя|моё|мои|моего|моей|твой|твоя|твоё|твои|твоего|твоей|их|для|в|между|при|без|почему|когда|где|как)(?![\p{L}\p{N}_])/iu;

function extractDefinedTerm(text: string): string | undefined {
  const match = text.match(DEFINITION_PREFIX_RE);
  if (!match) return undefined;
  let term = text.slice(match[0].length).trim();
  term = term.replace(/[?.!]+$/u, "").trim();
  term = term.replace(/\s+mean$/iu, "").trim();
  term = term.replace(/\s+in\s+one\s+sentence$/iu, "").trim();
  return term || undefined;
}

function isSimpleDefinitionLikeQuery(text: string): boolean {
  const withoutLookupPrefix = text.replace(FAST_LOOKUP_PREFIX_RE, "").trim();
  if (
    withoutLookupPrefix.length > 120 ||
    !SHORT_DEFINITION_QUERY_RE.test(withoutLookupPrefix)
  ) {
    return false;
  }
  const term = extractDefinedTerm(withoutLookupPrefix);
  if (!term || term.length > 80) return false;
  const wordCount = term.split(/\s+/u).length;
  return wordCount <= 6 && !DEFINITION_CONTEXT_RE.test(term);
}

function isSimpleFactLookupQuery(text: string): boolean {
  const withoutLookupPrefix = text.replace(FAST_LOOKUP_PREFIX_RE, "").trim();
  return (
    withoutLookupPrefix.length <= 100 &&
    FAST_FACT_LOOKUP_QUERY_RE.test(withoutLookupPrefix)
  );
}

function canUseFastSimplePath(text: string): boolean {
  const simpleShape =
    isSimpleDefinitionLikeQuery(text) ||
    isSimpleFactLookupQuery(text) ||
    (text.length <= 140 && FAST_BANTER_RE.test(text));
  return (
    simpleShape &&
    !DEEP_INTENT_RE.test(text) &&
    !DEEP_MATH_SYNTAX_RE.test(text)
  );
}

const DEEP_MATH_SYNTAX_RE =
  /\$\$|\\(?:frac|sum|prod|int|forall|exists|theorem|lemma|mathbb|argmax|argmin|nabla|partial|lambda|alpha|beta|gamma|delta|epsilon|infty|min|max|log|exp|cdot|times|leq|geq|neq)|[∀∃∑∫≤≥≠≈∈∉⊂⊆→⇒⇔]/u;

/**
 * Deterministic 2-tier effort router:
 * - Respects manual `/think` pins (`hasExplicitPin: true` => `override: false`).
 * - Tier 1: deep math, proofs, Lean4/Z3/MILP/ARO/RLVR, numerical bugs, system design,
 *           security/code audits, multi-paper synthesis => `high` (`deep`).
 * - Tier 2: greetings, acknowledgments, short reminders/media/quick facts => `low` (`fast`);
 *           standard Second Brain lookups, digests, summaries, everyday engineering => `medium` (`balanced`).
 */
export function routeEffort(
  text: string,
  options: RouteEffortOptions = {},
): EffortRouteDecision {
  const fallback = options.fallbackEffort ?? "medium";
  if (options.hasExplicitPin) {
    const pinned = options.explicitPinEffort ?? fallback;
    return {
      effort: pinned,
      tier: tierForEffort(pinned),
      reason: "explicit-pin",
      override: false,
    };
  }

  const cleaned = text
    .replace(/^@[A-Za-z0-9_]+\s*/u, "")
    .replace(/\s+/gu, " ")
    .trim();

  // Tier 1: Operational deep reasoning always takes precedence. Generic term definitions
  // and playful banter may mention deep concepts without becoming deep-reasoning tasks.
  let tier1DeepReason: string | undefined;
  for (const [reason, pattern] of DEEP_RULES) {
    if (pattern.test(cleaned)) {
      tier1DeepReason = reason;
      break;
    }
  }
  const fastSimpleQuery = canUseFastSimplePath(cleaned);
  if (tier1DeepReason && !fastSimpleQuery) {
    return {
      effort: "high",
      tier: "deep",
      reason: tier1DeepReason,
      override: true,
    };
  }

  if (!fastSimpleQuery && DEEP_MATH_SYNTAX_RE.test(cleaned)) {
    return {
      effort: "high",
      tier: "deep",
      reason: "math-notation",
      override: true,
    };
  }

  // Long prompts with code blocks or multi-part technical questions warrant deep reasoning.
  const hasCodeFence = text.includes("```");
  if (cleaned.length >= 360 && (hasCodeFence || (cleaned.match(/\?/gu)?.length ?? 0) >= 2)) {
    return {
      effort: "high",
      tier: "deep",
      reason: "long-complex-prompt",
      override: true,
    };
  }

  // Empty prompt with media attachment (e.g. photo/PDF/voice without text) -> balanced
  if (!cleaned) {
    return options.hasMedia
      ? {
          effort: "medium",
          tier: "balanced",
          reason: "media-default",
          override: true,
        }
      : {
          effort: "low",
          tier: "fast",
          reason: "empty-prompt",
          override: true,
        };
  }

  // Tier 2: Fast greetings / acks / quick reminders / gif requests / simple factoids.
  if (FAST_GREETING_OR_ACK_RE.test(cleaned)) {
    return {
      effort: "low",
      tier: "fast",
      reason: "greeting-or-ack",
      override: true,
    };
  }

  if (cleaned.length <= 120 && FAST_REMINDER_OR_TASK_RE.test(cleaned)) {
    return {
      effort: "low",
      tier: "fast",
      reason: "quick-reminder-or-task",
      override: true,
    };
  }

  if (cleaned.length <= 100 && FAST_MEDIA_ACTION_RE.test(cleaned)) {
    return {
      effort: "low",
      tier: "fast",
      reason: "quick-media-action",
      override: true,
    };
  }

  if (cleaned.length <= 160 && FAST_QUICK_LOOKUP_RE.test(cleaned)) {
    return {
      effort: "low",
      tier: "fast",
      reason: "quick-web-lookup",
      override: true,
    };
  }

  if (cleaned.length <= 100 && FAST_SIMPLE_FACT_RE.test(cleaned)) {
    return {
      effort: "low",
      tier: "fast",
      reason: "quick-factual",
      override: true,
    };
  }

  if (cleaned.length <= 140 && FAST_BANTER_RE.test(cleaned)) {
    return {
      effort: "low",
      tier: "fast",
      reason: "banter-or-play",
      override: true,
    };
  }

  // Balanced signals (Second Brain, digests, summaries, engineering questions, media analysis)
  if (BALANCED_SIGNALS_RE.test(cleaned)) {
    return {
      effort: "medium",
      tier: "balanced",
      reason: "balanced-query",
      override: true,
    };
  }

  if (options.hasMedia) {
    return {
      effort: "medium",
      tier: "balanced",
      reason: "media-with-text",
      override: true,
    };
  }

  // Very short casual non-technical remarks without question marks -> low
  if (cleaned.length <= 24 && !cleaned.includes("?") && !hasCodeFence) {
    return {
      effort: "low",
      tier: "fast",
      reason: "short-casual",
      override: true,
    };
  }

  return {
    effort: "medium",
    tier: "balanced",
    reason: "default-balanced",
    override: true,
  };
}

const EFFORT_ACTION_BUDGETS: Record<
  EffortLevel,
  {
    readonly maxToolCalls: number;
    readonly maxWallMs: number;
    readonly allowDeepResearch: boolean;
  }
> = {
  low: { maxToolCalls: 2, maxWallMs: 5_000, allowDeepResearch: false },
  medium: { maxToolCalls: 5, maxWallMs: 20_000, allowDeepResearch: false },
  high: { maxToolCalls: 12, maxWallMs: 120_000, allowDeepResearch: true },
  xhigh: { maxToolCalls: 20, maxWallMs: 180_000, allowDeepResearch: true },
};

export function assessQueryBudget(
  text: string,
  options: RouteEffortOptions = {},
): QueryBudgetAssessment {
  const decision = routeEffort(text, options);
  const budget = EFFORT_ACTION_BUDGETS[decision.effort];
  return {
    effort: decision.effort,
    tier: decision.tier,
    reason: decision.reason,
    maxToolCalls: budget.maxToolCalls,
    maxWallMs: budget.maxWallMs,
    allowDeepResearch: budget.allowDeepResearch,
  };
}

// ── Prompt Extraction Helper (strips synthetic harness wrappers like now.ts) ──

const SYNTHETIC_HARNESS_LINE_RE =
  /^(?:Current user date and time:|Текущая дата и время пользователя:|\[from [^\]]+\]$|\[The previous turn was interrupted|\[Предыдущий ход был прерван|\[This message arrived while the previous turn|\[Это сообщение пришло, пока шёл прошлый ход|\[telegram_location\]|⚠️)/u;

const MEDIA_TAG_RE =
  /\[(?:photo|document|voice|audio|video|video_note|sticker|animation)\]/iu;

type PromptLikeMessage = {
  readonly role: string;
  readonly content: unknown;
};

/**
 * Extracts the latest user turn's real text and media presence from an AI SDK
 * prompt array while ignoring injected harness blocks (`now.ts`, `<recent_group_context>`,
 * `[from @user]`, etc.).
 */
export function extractLatestTurnForEffortRouting(
  prompt: readonly PromptLikeMessage[],
): { readonly text: string; readonly hasMedia: boolean } {
  // Walk backwards over the contiguous trailing user messages.
  let trailingStart = prompt.length;
  while (trailingStart > 0 && prompt[trailingStart - 1].role === "user") {
    trailingStart -= 1;
  }
  if (trailingStart === prompt.length) {
    return { text: "", hasMedia: false };
  }

  const realTextParts: string[] = [];
  let hasMedia = false;

  for (let i = trailingStart; i < prompt.length; i += 1) {
    const content = prompt[i].content;
    if (typeof content === "string") {
      const cleaned = stripHarnessBlocks(content);
      if (MEDIA_TAG_RE.test(content)) hasMedia = true;
      if (cleaned) realTextParts.push(cleaned);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part !== "object" || part === null) continue;
      const rec = part as Record<string, unknown>;
      if (rec.type === "file" || rec.type === "image") {
        hasMedia = true;
        continue;
      }
      if (rec.type === "text" && typeof rec.text === "string") {
        if (MEDIA_TAG_RE.test(rec.text)) hasMedia = true;
        const cleaned = stripHarnessBlocks(rec.text);
        if (cleaned) realTextParts.push(cleaned);
      }
    }
  }

  return { text: realTextParts.join("\n").trim(), hasMedia };
}

function stripHarnessBlocks(raw: string): string {
  const withoutGroupCtx = raw.replace(
    /<recent_group_context[^>]*>[\s\S]*?<\/recent_group_context>/gu,
    "",
  );
  const keptLines: string[] = [];
  for (const line of withoutGroupCtx.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (SYNTHETIC_HARNESS_LINE_RE.test(trimmed)) continue;
    keptLines.push(trimmed);
  }
  return keptLines.join("\n").trim();
}
