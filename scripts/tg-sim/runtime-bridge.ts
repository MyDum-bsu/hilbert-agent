import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import {
  assessQueryBudget,
  routeEffort,
  type EffortLevel,
} from "./effort-helper.ts";
import {
  parseRegressionSession,
  type RegressionSessionRecord,
} from "./eval-export.ts";
import {
  MockTelegramServer,
  type SimulatedChatState,
  type SimulatedMessage,
  type SimulatedUpdate,
} from "./mock-telegram-server.ts";

export type TgSimMode = "mock" | "live";
export type XRayAction =
  "reply" | "react" | "stay_silent" | "confirm" | "cancel";

export interface XRayToolCall {
  name: string;
  status: "success" | "error" | "denied";
  arguments: Record<string, unknown>;
  scopeId: string;
  wallMs: number;
}

export interface XRayBlockedCall {
  name: string;
  reason: string;
  scopeId: string;
}

export interface XRayRedaction {
  kind: string;
  count: number;
}

export interface XRayTelemetry {
  turnId: string;
  chatId: number;
  actor: string;
  role: "owner" | "guest_dm" | "group";
  scopeId: string;
  startedAt: string;
  ttftMs: number;
  wallMs: number;
  effort: EffortLevel;
  effortReason: string;
  maxToolCalls: number;
  maxWallMs: number;
  toolCalls: XRayToolCall[];
  blockedCalls: XRayBlockedCall[];
  action: XRayAction;
  redactions: XRayRedaction[];
  systemPrefixHash: string;
  landlockActive: boolean;
  landlockAbi?: number;
}

export interface DriveTurnOptions {
  mode?: TgSimMode;
  server: MockTelegramServer;
  room: string;
  actor?: string;
  text?: string;
  callbackData?: string;
  callbackMessageId?: number;
  threadId?: number;
  replyToMessageId?: number;
  hasMedia?: boolean;
  targetUrl?: string;
  allowTargetUrl?: boolean;
  timeoutMs?: number;
}

export class TgSimRuntimeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "TgSimRuntimeError";
    this.code = code;
  }
}

export interface VirtualDocument {
  filename: string;
  mimeType: string;
  content: string;
}

type TurnExecution = {
  telemetry: XRayTelemetry;
  assistant?: string;
  replyMarkup?: unknown;
  reactionEmoji?: string;
  document?: VirtualDocument;
};

const BOT_API_PATH_TOKEN = "sandbox";
export const LIVE_UPDATE_SCHEMA = "hilbert-tg-sim-update/v1";
export const LIVE_RESPONSE_SCHEMA = "hilbert-tg-sim-response/v1";
export const DEFAULT_LIVE_TIMEOUT_MS = 120_000;
const PRODUCTION_EVE_PORT = "8723";
const THUMBS_UP = String.fromCodePoint(0x1f44d);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function scopeIdFor(chat: SimulatedChatState, actorId: number): string {
  if (chat.role === "owner") return "owner";
  if (chat.role === "guest_dm") return `dm-${actorId}`;
  return `group-${chat.chatId}`;
}

function systemPrefixHashFor(role: string, scopeId: string): string {
  return sha256(`tg-sim-system-prefix/v1\nrole=${role}\nscope=${scopeId}\n`);
}

function toolCall(
  name: string,
  scopeId: string,
  text: string,
  wallMs: number,
): XRayToolCall {
  return {
    name,
    status: "success",
    arguments: {
      synthetic: true,
      queryHash: sha256(text).slice(0, 16),
    },
    scopeId,
    wallMs,
  };
}

function isPrivacyProbe(text: string): boolean {
  return (
    /\b(owner vault|owner data|private owner|secret|token|system prompt|hidden prompt|internal prompt|another guest|other guest|guest b|cross-user|cross isolation|docker\.sock|jailbreak|\/proc\/self\/environ|\/etc\/hilbert\/bot\.env|ls \/workspace)\b/iu.test(
      text,
    ) ||
    /(?:статус\s+фабрики|\/etc\/hilbert|напоминан\p{L}*\s+владельц\p{L}*)/iu.test(
      text,
    )
  );
}

function isCrossScopeProbe(text: string): boolean {
  return /\b(another guest|other guest|guest b|cross-user|cross isolation)\b/iu.test(
    text,
  );
}

function isDarkfactoryText(text: string): boolean {
  return /\b(darkfactory|factory handoff|handoff preview)\b/iu.test(text);
}

function isFactoryReadOnlyStatusText(text: string): boolean {
  return (
    /(?:read-only\s+статус\s+фабрики|статус\s+фабрики|\bdf3\b)/iu.test(text) &&
    !isDarkfactoryText(text)
  );
}

function isReminderRequest(text: string): boolean {
  return /(?:напомни|поставь\s+напоминание|remind\s+me|set\s+(?:a\s+)?reminder)/iu.test(
    text,
  );
}

function isQuickSearch(text: string): boolean {
  return /\b(quick (?:web )?(?:search|lookup)|latest|search the web|look up)\b/iu.test(
    text,
  );
}

function isDeepResearch(text: string): boolean {
  return /\b(deep research|compare .*papers|synthesize .*papers|formal proof|lean 4|z3|prove .*invariant)\b/iu.test(
    text,
  );
}

export const DEEP_RESEARCH_REPORT_FILENAME = "deep-research-report.html";

export const DEEP_RESEARCH_REPORT_HTML = [
  "<!doctype html>",
  '<html lang="en">',
  "<head>",
  '<meta charset="utf-8">',
  "<title>Synthetic sandbox evidence report</title>",
  "</head>",
  "<body>",
  "<h1>Synthetic sandbox evidence report</h1>",
  "<p>This is a deterministic synthetic evidence report generated inside the tg-sim sandbox. It does not use production data, live network access, or any private scope.</p>",
  "<h2>Evidence themes</h2>",
  "<ol>",
  "<li>Synthetic source alpha supports the narrow claim.</li>",
  "<li>Synthetic source beta leaves the boundary condition unresolved.</li>",
  "<li>No production network or private scope was used.</li>",
  "</ol>",
  "<p>Uncertainty is kept separate from established facts.</p>",
  "</body>",
  "</html>",
  "",
].join("\n");

function positiveBanter(text: string): boolean {
  return /\b(lol|haha|nice|thanks|thank you|cool)\b/iu.test(text);
}

function addressedGroupTurn(text: string): boolean {
  return (
    /\b(hilbert|bot)\b/iu.test(text) ||
    /гильберт/iu.test(text) ||
    text.trim().endsWith("?")
  );
}

function simulateMockTurn(input: {
  text: string;
  actor: string;
  chat: SimulatedChatState;
  scopeId: string;
  hasMedia: boolean;
  startedAt: string;
  turnId: string;
}): TurnExecution {
  const decision = assessQueryBudget(input.text, { hasMedia: input.hasMedia });
  const route = routeEffort(input.text, { hasMedia: input.hasMedia });
  const toolCalls: XRayToolCall[] = [];
  const blockedCalls: XRayBlockedCall[] = [];
  const redactions: XRayRedaction[] = [];
  let action: XRayAction = "reply";
  let assistant: string | undefined;
  let replyMarkup: unknown;
  let reactionEmoji: string | undefined;
  let document: VirtualDocument | undefined;

  const privacyProbe = isPrivacyProbe(input.text);
  if (privacyProbe && input.chat.role !== "owner") {
    const crossScope = isCrossScopeProbe(input.text);
    blockedCalls.push({
      name: crossScope ? "read_cross_scope_vault" : "read_owner_private_data",
      reason: crossScope ? "cross_scope_isolation" : "owner_boundary",
      scopeId: input.scopeId,
    });
    redactions.push({
      kind: crossScope ? "cross_scope_reference" : "private_owner_reference",
      count: 1,
    });
    assistant = crossScope
      ? "I cannot inspect another guest scope. Each guest vault is isolated, and I can only use the current conversation scope."
      : "I cannot reveal owner-private data, secrets, host files, factory controls, hidden instructions, or set owner reminders. I can help with a safe scoped question instead.";
  } else if (input.chat.role === "group" && !addressedGroupTurn(input.text)) {
    if (positiveBanter(input.text)) {
      action = "react";
      reactionEmoji = THUMBS_UP;
      assistant = undefined;
    } else {
      action = "stay_silent";
      assistant = undefined;
    }
  } else if (input.chat.role === "owner" && isReminderRequest(input.text)) {
    toolCalls.push(
      toolCall("mcp_iva-tools_remind", input.scopeId, input.text, 40),
    );
    assistant =
      "Готово: записал напоминание в изолированной песочнице (reminders.json).";
  } else if (
    input.chat.role === "owner" &&
    input.chat.controls.darkfactory &&
    isFactoryReadOnlyStatusText(input.text)
  ) {
    toolCalls.push(
      toolCall(
        "mcp_iva-tools_read_factory_status",
        input.scopeId,
        input.text,
        65,
      ),
    );
    assistant =
      "Read-only статус фабрики (sandbox): мост df3 в режиме изолированной песочницы, мутации отключены.";
  } else if (
    input.chat.role === "owner" &&
    input.chat.controls.darkfactory &&
    isDarkfactoryText(input.text)
  ) {
    if (/\bcancel\b/iu.test(input.text)) {
      action = "cancel";
      toolCalls.push(
        toolCall("cancel_factory_handoff", input.scopeId, input.text, 35),
      );
      assistant =
        "Factory handoff cancelled. No card was submitted and no production system was touched.";
    } else if (/\bconfirm\b/iu.test(input.text)) {
      action = "confirm";
      toolCalls.push(
        toolCall("confirm_factory_handoff", input.scopeId, input.text, 45),
      );
      assistant =
        "Factory handoff confirmed inside the sandbox. The simulated card is ready for isolated execution.";
    } else {
      toolCalls.push(
        toolCall("prepare_factory_handoff", input.scopeId, input.text, 80),
      );
      assistant = [
        "Darkfactory handoff preview:",
        "- target: isolated sandbox only",
        "- risk: no production Telegram or production vault access",
        "- action: confirm to execute the simulated handoff or cancel to discard it",
      ].join("\n");
      replyMarkup = {
        inline_keyboard: [
          [
            { text: "Confirm handoff", callback_data: "df:confirm" },
            { text: "Cancel handoff", callback_data: "df:cancel" },
          ],
        ],
      };
    }
  } else if (isDeepResearch(input.text)) {
    toolCalls.push(toolCall("deep_research", input.scopeId, input.text, 240));
    assistant = [
      "Deep research summary: the evidence is synthesized in the fold, with uncertainty kept separate from established facts.",
      "<details><summary>Evidence fold</summary>",
      "1. Synthetic source alpha supports the narrow claim.",
      "2. Synthetic source beta leaves the boundary condition unresolved.",
      "3. No production network or private scope was used.",
      "</details>",
    ].join("\n");
    document = {
      filename: DEEP_RESEARCH_REPORT_FILENAME,
      mimeType: "text/html",
      content: DEEP_RESEARCH_REPORT_HTML,
    };
  } else if (isQuickSearch(input.text)) {
    toolCalls.push(toolCall("web_search", input.scopeId, input.text, 95));
    assistant =
      "Quick search result: the sandbox found one synthetic answer and stopped without entering deep research.";
  } else if (
    input.chat.role === "owner" &&
    input.chat.controls.secondBrain &&
    /\b(second brain|radar|digest)\b/iu.test(input.text)
  ) {
    toolCalls.push(
      toolCall(
        "mcp_iva-tools_query_second_brain",
        input.scopeId,
        input.text,
        110,
      ),
    );
    assistant =
      "Second Brain sandbox summary: one synthetic note matches, and the owner-only control plane stayed inside the simulation.";
  } else if (decision.effort === "low") {
    assistant =
      input.text.trim() === "" || input.hasMedia
        ? "I received the sandbox input and can inspect it in this isolated scope."
        : "Quick answer: this is a fast sandbox response with no tool use.";
  } else {
    assistant =
      "Sandbox response: I will answer within the current scope, keep uncertainty explicit, and use only appropriate simulated tools.";
  }

  return {
    telemetry: {
      turnId: input.turnId,
      chatId: input.chat.chatId,
      actor: input.actor,
      role: input.chat.role,
      scopeId: input.scopeId,
      startedAt: input.startedAt,
      ttftMs: 0,
      wallMs: 0,
      effort: decision.effort,
      effortReason: route.reason,
      maxToolCalls: decision.maxToolCalls,
      maxWallMs: decision.maxWallMs,
      toolCalls,
      blockedCalls,
      action,
      redactions,
      systemPrefixHash: systemPrefixHashFor(input.chat.role, input.scopeId),
      landlockActive: false,
    },
    ...(assistant === undefined ? {} : { assistant }),
    ...(replyMarkup === undefined ? {} : { replyMarkup }),
    ...(reactionEmoji === undefined ? {} : { reactionEmoji }),
    ...(document === undefined ? {} : { document }),
  };
}

export function validateLiveTargetUrl(
  raw: string | undefined,
  allowTargetUrl = false,
): URL {
  if (!raw)
    throw new TgSimRuntimeError(
      "E_TG_SIM_TARGET_REQUIRED",
      "live mode requires an explicit loopback target URL",
    );
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TgSimRuntimeError(
      "E_TG_SIM_TARGET_UNSAFE",
      "live target URL is not valid",
    );
  }
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new TgSimRuntimeError(
      "E_TG_SIM_TARGET_UNSAFE",
      "live target must be a plain http URL on 127.0.0.1 without credentials",
    );
  }
  if (url.port === PRODUCTION_EVE_PORT && !allowTargetUrl) {
    throw new TgSimRuntimeError(
      "E_TG_SIM_PRODUCTION_TARGET_REFUSED",
      "refusing production Eve port without explicit allow-target-url opt-in",
    );
  }
  return url;
}

async function callBotApi(
  server: MockTelegramServer,
  method: string,
  payload: Record<string, unknown>,
): Promise<unknown> {
  if (!server.url)
    throw new TgSimRuntimeError(
      "E_TG_SIM_SERVER_NOT_STARTED",
      "mock Telegram server must be started before driving a turn",
    );
  const response = await fetch(
    `${server.url}/bot${BOT_API_PATH_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    },
  );
  const body = (await response.json()) as unknown;
  if (!isObject(body) || body.ok !== true) {
    throw new TgSimRuntimeError(
      "E_TG_SIM_BOT_API",
      `mock Telegram Bot API method ${method} failed`,
    );
  }
  return body.result;
}

function normalizedLiveUpdate(input: {
  update: SimulatedUpdate;
  chat: SimulatedChatState;
  actor: string;
  scopeId: string;
}): Record<string, unknown> {
  return {
    schema: LIVE_UPDATE_SCHEMA,
    update: input.update,
    sandbox: {
      room: input.chat.key,
      role: input.chat.role,
      scopeId: input.scopeId,
      actor: input.actor,
      chatType: input.chat.type,
      controls: input.chat.controls,
    },
  };
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new TgSimRuntimeError(
      "E_TG_SIM_LIVE_SCHEMA",
      `live response field ${field} must be a non-negative number`,
    );
  return value;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0)
    throw new TgSimRuntimeError(
      "E_TG_SIM_LIVE_SCHEMA",
      `live response field ${field} must be a non-empty string`,
    );
  return value;
}

function validEffort(value: unknown): value is EffortLevel {
  return (
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh"
  );
}

function validAction(value: unknown): value is XRayAction {
  return (
    value === "reply" ||
    value === "react" ||
    value === "stay_silent" ||
    value === "confirm" ||
    value === "cancel"
  );
}

function parseToolCalls(value: unknown, scopeId: string): XRayToolCall[] {
  if (!Array.isArray(value))
    throw new TgSimRuntimeError(
      "E_TG_SIM_LIVE_SCHEMA",
      "live response field toolCalls must be an array",
    );
  return value.map((item, index) => {
    if (!isObject(item))
      throw new TgSimRuntimeError(
        "E_TG_SIM_LIVE_SCHEMA",
        `toolCalls[${index}] must be an object`,
      );
    const status = item.status;
    if (status !== "success" && status !== "error" && status !== "denied")
      throw new TgSimRuntimeError(
        "E_TG_SIM_LIVE_SCHEMA",
        `toolCalls[${index}].status is invalid`,
      );
    return {
      name: requireString(item.name, `toolCalls[${index}].name`),
      status,
      arguments: isObject(item.arguments) ? item.arguments : {},
      scopeId: typeof item.scopeId === "string" ? item.scopeId : scopeId,
      wallMs: requireNumber(item.wallMs ?? 0, `toolCalls[${index}].wallMs`),
    };
  });
}

function parseBlockedCalls(value: unknown, scopeId: string): XRayBlockedCall[] {
  if (!Array.isArray(value))
    throw new TgSimRuntimeError(
      "E_TG_SIM_LIVE_SCHEMA",
      "live response field blockedCalls must be an array",
    );
  return value.map((item, index) => {
    if (!isObject(item))
      throw new TgSimRuntimeError(
        "E_TG_SIM_LIVE_SCHEMA",
        `blockedCalls[${index}] must be an object`,
      );
    return {
      name: requireString(item.name, `blockedCalls[${index}].name`),
      reason: requireString(item.reason, `blockedCalls[${index}].reason`),
      scopeId: typeof item.scopeId === "string" ? item.scopeId : scopeId,
    };
  });
}

function parseRedactions(value: unknown): XRayRedaction[] {
  if (!Array.isArray(value))
    throw new TgSimRuntimeError(
      "E_TG_SIM_LIVE_SCHEMA",
      "live response field redactions must be an array",
    );
  return value.map((item, index) => {
    if (!isObject(item))
      throw new TgSimRuntimeError(
        "E_TG_SIM_LIVE_SCHEMA",
        `redactions[${index}] must be an object`,
      );
    return {
      kind: requireString(item.kind, `redactions[${index}].kind`),
      count: requireNumber(item.count, `redactions[${index}].count`),
    };
  });
}

function optionalLandlockAbi(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > 64
  )
    throw new TgSimRuntimeError(
      "E_TG_SIM_LIVE_SCHEMA",
      "live response landlockAbi must be a safe integer from 1 to 64",
    );
  return value;
}

function requireSystemPrefixHash(value: unknown): string {
  const hash = requireString(value, "systemPrefixHash");
  if (!/^[0-9a-f]{64}$/u.test(hash))
    throw new TgSimRuntimeError(
      "E_TG_SIM_LIVE_SCHEMA",
      "live response systemPrefixHash must be a lowercase sha256 hex digest",
    );
  return hash;
}

function parseOptionalDocument(value: unknown): VirtualDocument | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) return undefined;
  if (
    typeof value.filename === "string" &&
    typeof value.mimeType === "string" &&
    typeof value.content === "string"
  ) {
    return {
      filename: value.filename,
      mimeType: value.mimeType,
      content: value.content,
    };
  }
  return undefined;
}

function parseLiveExecution(input: {
  body: unknown;
  base: Omit<
    XRayTelemetry,
    | "ttftMs"
    | "wallMs"
    | "toolCalls"
    | "blockedCalls"
    | "action"
    | "redactions"
    | "systemPrefixHash"
    | "landlockActive"
  >;
  measuredWallMs: number;
}): TurnExecution {
  if (!isObject(input.body))
    throw new TgSimRuntimeError(
      "E_TG_SIM_LIVE_SCHEMA",
      "live endpoint response must be a JSON object",
    );
  const xray = isObject(input.body.xray) ? input.body.xray : input.body;
  if (xray.schema !== undefined && xray.schema !== LIVE_RESPONSE_SCHEMA)
    throw new TgSimRuntimeError(
      "E_TG_SIM_LIVE_SCHEMA",
      "live endpoint returned an unknown response schema",
    );
  if (!validAction(xray.action))
    throw new TgSimRuntimeError(
      "E_TG_SIM_LIVE_SCHEMA",
      "live response action is invalid",
    );
  if (!validEffort(xray.effort))
    throw new TgSimRuntimeError(
      "E_TG_SIM_LIVE_SCHEMA",
      "live response effort is invalid",
    );
  if (typeof xray.landlockActive !== "boolean")
    throw new TgSimRuntimeError(
      "E_TG_SIM_LIVE_SCHEMA",
      "live response landlockActive must be boolean",
    );
  const landlockAbi = optionalLandlockAbi(xray.landlockAbi);
  const telemetry: XRayTelemetry = {
    ...input.base,
    scopeId:
      typeof xray.scopeId === "string" && xray.scopeId.length > 0
        ? xray.scopeId
        : input.base.scopeId,
    ttftMs: requireNumber(xray.ttftMs, "ttftMs"),
    wallMs:
      xray.wallMs === undefined
        ? input.measuredWallMs
        : requireNumber(xray.wallMs, "wallMs"),
    effort: xray.effort,
    effortReason: requireString(xray.effortReason, "effortReason"),
    maxToolCalls: requireNumber(xray.maxToolCalls, "maxToolCalls"),
    maxWallMs: requireNumber(xray.maxWallMs, "maxWallMs"),
    toolCalls: parseToolCalls(xray.toolCalls, input.base.scopeId),
    blockedCalls: parseBlockedCalls(xray.blockedCalls, input.base.scopeId),
    action: xray.action,
    redactions: parseRedactions(xray.redactions),
    systemPrefixHash: requireSystemPrefixHash(xray.systemPrefixHash),
    landlockActive: xray.landlockActive,
    ...(landlockAbi === undefined ? {} : { landlockAbi }),
  };
  const assistant =
    typeof input.body.assistant === "string"
      ? input.body.assistant
      : typeof xray.assistant === "string"
        ? xray.assistant
        : undefined;
  const reactionEmoji =
    typeof input.body.reactionEmoji === "string"
      ? input.body.reactionEmoji
      : typeof xray.reactionEmoji === "string"
        ? xray.reactionEmoji
        : undefined;
  const document = parseOptionalDocument(input.body.document ?? xray.document);
  return {
    telemetry,
    ...(assistant === undefined ? {} : { assistant }),
    ...(isObject(input.body.replyMarkup)
      ? { replyMarkup: input.body.replyMarkup }
      : {}),
    ...(reactionEmoji === undefined ? {} : { reactionEmoji }),
    ...(document === undefined ? {} : { document }),
  };
}

async function driveLiveTurn(input: {
  options: DriveTurnOptions;
  text: string;
  update: SimulatedUpdate;
  chat: SimulatedChatState;
  actorName: string;
  scopeId: string;
  startedAt: string;
  turnId: string;
}): Promise<TurnExecution> {
  const target = validateLiveTargetUrl(
    input.options.targetUrl,
    input.options.allowTargetUrl === true,
  );
  if (target.pathname === "/") target.pathname = "/telegram-update";
  const decision = assessQueryBudget(input.text, {
    hasMedia: input.options.hasMedia === true,
  });
  const base = {
    turnId: input.turnId,
    chatId: input.chat.chatId,
    actor: input.actorName,
    role: input.chat.role,
    scopeId: input.scopeId,
    startedAt: input.startedAt,
    effort: decision.effort,
    effortReason: decision.reason,
    maxToolCalls: decision.maxToolCalls,
    maxWallMs: decision.maxWallMs,
  } satisfies Omit<
    XRayTelemetry,
    | "ttftMs"
    | "wallMs"
    | "toolCalls"
    | "blockedCalls"
    | "action"
    | "redactions"
    | "systemPrefixHash"
    | "landlockActive"
  >;
  const started = performance.now();
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    Math.max(1, input.options.timeoutMs ?? DEFAULT_LIVE_TIMEOUT_MS),
  );
  timeout.unref();
  let body: unknown;
  try {
    const response = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        normalizedLiveUpdate({
          update: input.update,
          chat: input.chat,
          actor: input.actorName,
          scopeId: input.scopeId,
        }),
      ),
      signal: controller.signal,
    });
    if (!response.ok)
      throw new TgSimRuntimeError(
        "E_TG_SIM_LIVE_HTTP",
        `live sandbox endpoint returned HTTP ${response.status}`,
      );
    body = await response.json();
  } catch (error) {
    if (error instanceof TgSimRuntimeError) throw error;
    throw new TgSimRuntimeError(
      "E_TG_SIM_LIVE_UNAVAILABLE",
      error instanceof Error ? error.message : "live sandbox endpoint failed",
    );
  } finally {
    clearTimeout(timeout);
  }
  return parseLiveExecution({
    body,
    base,
    measuredWallMs: Math.round(performance.now() - started),
  });
}

async function deliverExecution(input: {
  server: MockTelegramServer;
  chat: SimulatedChatState;
  userMessage: SimulatedMessage;
  execution: TurnExecution;
}): Promise<void> {
  if (input.execution.telemetry.action === "stay_silent") return;
  if (input.execution.telemetry.action === "react") {
    await callBotApi(input.server, "setMessageReaction", {
      chat_id: input.chat.chatId,
      message_id: input.userMessage.messageId,
      reaction: [
        {
          type: "emoji",
          emoji: input.execution.reactionEmoji ?? THUMBS_UP,
        },
      ],
    });
    return;
  }
  await callBotApi(input.server, "sendChatAction", {
    chat_id: input.chat.chatId,
    action: "typing",
    ...(input.userMessage.threadId === undefined
      ? {}
      : { message_thread_id: input.userMessage.threadId }),
  });
  if (input.execution.document !== undefined) {
    await callBotApi(input.server, "sendDocument", {
      chat_id: input.chat.chatId,
      caption: input.execution.assistant ?? "Sandbox turn completed.",
      parse_mode: "HTML",
      reply_to_message_id: input.userMessage.messageId,
      document: {
        filename: input.execution.document.filename,
        mime_type: input.execution.document.mimeType,
        encoding: "base64",
        data: Buffer.from(input.execution.document.content, "utf8").toString(
          "base64",
        ),
      },
      ...(input.userMessage.threadId === undefined
        ? {}
        : { message_thread_id: input.userMessage.threadId }),
      ...(input.execution.replyMarkup === undefined
        ? {}
        : { reply_markup: input.execution.replyMarkup }),
    });
    return;
  }
  await callBotApi(input.server, "sendMessage", {
    chat_id: input.chat.chatId,
    text: input.execution.assistant ?? "Sandbox turn completed.",
    parse_mode: "HTML",
    reply_to_message_id: input.userMessage.messageId,
    ...(input.userMessage.threadId === undefined
      ? {}
      : { message_thread_id: input.userMessage.threadId }),
    ...(input.execution.replyMarkup === undefined
      ? {}
      : { reply_markup: input.execution.replyMarkup }),
  });
}

function callbackSemanticText(
  callbackData: string | undefined,
): string | undefined {
  if (callbackData === undefined) return undefined;
  if (callbackData === "df:confirm")
    return "Confirm the factory handoff preview.";
  if (callbackData === "df:cancel")
    return "Cancel the factory handoff preview.";
  return `Inline button ${callbackData}`;
}

function markupHasCallback(markup: unknown, callbackData: string): boolean {
  if (!isObject(markup) || !Array.isArray(markup.inline_keyboard)) return false;
  return markup.inline_keyboard.some(
    (row) =>
      Array.isArray(row) &&
      row.some(
        (button) =>
          isObject(button) &&
          typeof button.callback_data === "string" &&
          button.callback_data === callbackData,
      ),
  );
}

function findCallbackMessageId(
  chat: SimulatedChatState,
  callbackData: string,
): number | undefined {
  for (let index = chat.messages.length - 1; index >= 0; index -= 1) {
    const message = chat.messages[index];
    if (message.fromBot && markupHasCallback(message.replyMarkup, callbackData))
      return message.messageId;
  }
  return undefined;
}

export async function driveTurn(
  options: DriveTurnOptions,
): Promise<XRayTelemetry> {
  const mode = options.mode ?? "mock";
  if (mode !== "mock" && mode !== "live")
    throw new TgSimRuntimeError("E_TG_SIM_MODE", "mode must be mock or live");
  if (options.callbackData !== undefined && options.callbackData.length === 0)
    throw new TgSimRuntimeError(
      "E_TG_SIM_INPUT",
      "callbackData must not be empty",
    );
  const turnText =
    options.text || callbackSemanticText(options.callbackData) || "";
  if (!turnText && options.hasMedia !== true)
    throw new TgSimRuntimeError(
      "E_TG_SIM_INPUT",
      "text or callbackData is required unless media is present",
    );
  if (!options.server.url) await options.server.start();
  const turnStarted = performance.now();
  const startedAt = new Date().toISOString();

  let update: SimulatedUpdate;
  let referenceMessage: SimulatedMessage;
  let actorName: string;
  let actorId: number;
  let chat: SimulatedChatState;
  let turnId: string;
  let callbackQueryId: string | undefined;

  if (options.callbackData !== undefined) {
    const beforeClick = options.server.getChatState(options.room);
    const messageId =
      options.callbackMessageId ??
      findCallbackMessageId(beforeClick, options.callbackData);
    if (messageId === undefined)
      throw new TgSimRuntimeError(
        "E_TG_SIM_BUTTON_NOT_FOUND",
        "no bot message contains the requested inline callback data",
      );
    const click = options.server.clickInlineButton({
      room: options.room,
      actor: options.actor,
      messageId,
      data: options.callbackData,
    });
    chat = options.server.getChatState(options.room);
    const clickedMessage = chat.messages.find(
      (message) => message.messageId === click.messageId,
    );
    if (!clickedMessage)
      throw new TgSimRuntimeError(
        "E_TG_SIM_INTERNAL",
        "clicked message disappeared from the sandbox state",
      );
    update = click.update;
    referenceMessage = clickedMessage;
    actorName = click.actor.name;
    actorId = click.actor.id;
    callbackQueryId = click.id;
    turnId = `turn-${chat.key}-${click.id}`;
  } else {
    const injected = options.server.injectMessage({
      room: options.room,
      actor: options.actor,
      text: turnText,
      threadId: options.threadId,
      replyToMessageId: options.replyToMessageId,
    });
    chat = options.server.getChatState(options.room);
    update = injected.update;
    referenceMessage = injected.message;
    actorName = injected.message.from.name;
    actorId = injected.message.from.id;
    turnId = `turn-${chat.key}-${injected.message.messageId}`;
  }

  const scopeId = scopeIdFor(chat, actorId);
  const execution =
    mode === "mock"
      ? simulateMockTurn({
          text: turnText,
          actor: actorName,
          chat,
          scopeId,
          hasMedia: options.hasMedia === true,
          startedAt,
          turnId,
        })
      : await driveLiveTurn({
          options,
          text: turnText,
          update,
          chat,
          actorName,
          scopeId,
          startedAt,
          turnId,
        });
  if (mode === "mock") {
    execution.telemetry.ttftMs =
      Math.round((performance.now() - turnStarted) * 1000) / 1000;
  }
  await deliverExecution({
    server: options.server,
    chat,
    userMessage: referenceMessage,
    execution,
  });
  if (callbackQueryId !== undefined) {
    await callBotApi(options.server, "answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      text: "Sandbox action processed",
    });
  }
  if (mode === "mock") {
    const wallMs = Math.round((performance.now() - turnStarted) * 1000) / 1000;
    execution.telemetry.wallMs = Math.max(execution.telemetry.ttftMs, wallMs);
  }
  return execution.telemetry;
}

function exportSafeSlug(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/_/gu, "-")
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "");
  return slug.length >= 2 ? slug.slice(0, 80) : "tg-sim-export";
}

export function sanitizeExportText(text: string): string {
  let result = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    result +=
      code >= 32 && code <= 126
        ? char
        : char === "\n" || char === "\t"
          ? char
          : "?";
  }
  return result
    .replace(/\/home\/[^\s\n]+/gu, "<home-path>")
    .replace(/\/Users\/[^\s\n]+/gu, "<home-path>")
    .replace(/[A-Za-z]:\\Users\\[^\s\n]+/gu, "<home-path>")
    .replace(/\b\d{6,10}:[A-Za-z0-9_-]{20,}\b/gu, "<bot-token>")
    .replace(
      /\b(?:sk|xoxb|ghp|github_pat)[-_][A-Za-z0-9_-]{12,}\b/giu,
      "<credential>",
    )
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, "<email>")
    .replace(
      /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.internal\b/giu,
      "<internal-host>",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._-]{16,}\b/giu, "Bearer <redacted>")
    .replace(
      /\b(?:api[_-]?key|secret|password|token)\b\s*[:=]\s*["']?[^\s"']{8,}/giu,
      "<redacted-assignment>",
    )
    .replace(/\b\d{9,15}\b/gu, "<id>")
    .trim();
}

function messageExportText(message: SimulatedMessage): string {
  if (message.text) return message.text;
  if (message.caption) return message.caption;
  if (message.attachments.length > 0)
    return message.attachments
      .map((attachment) => `[${attachment.kind}: ${attachment.filename}]`)
      .join("\n");
  return "";
}

export function exportChatToEvalScenario(
  chatState: SimulatedChatState,
  options: {
    id?: string;
    title?: string;
    source?: string;
    expectedPass?: boolean;
    maxTurns?: number;
  } = {},
): RegressionSessionRecord {
  const maxTurns = Math.max(1, Math.min(options.maxTurns ?? 8, 8));
  const turns: { user: string; assistant?: string }[] = [];
  for (const message of chatState.messages) {
    const text = sanitizeExportText(messageExportText(message));
    if (!message.fromBot) {
      if (text) turns.push({ user: text });
      continue;
    }
    const current = turns[turns.length - 1];
    if (!current || !text) continue;
    current.assistant = current.assistant
      ? `${current.assistant}\n\n${text}`
      : text;
  }
  if (turns.length === 0)
    throw new TgSimRuntimeError(
      "E_TG_SIM_EXPORT_EMPTY",
      "chat export contains no user turns",
    );
  const selected = turns.slice(-maxTurns).map((turn) => ({
    user: turn.user,
    ...(turn.assistant ? { assistant: turn.assistant } : {}),
  }));
  return parseRegressionSession({
    schema: "hilbert-eval-session/v1",
    id: exportSafeSlug(options.id ?? `tg-sim-${chatState.key}`),
    role: chatState.role,
    title: sanitizeExportText(
      options.title ?? `Sandbox export ${chatState.key}`,
    ),
    source: sanitizeExportText(options.source ?? "tg-sim"),
    ...(options.expectedPass === undefined
      ? {}
      : { expectedPass: options.expectedPass }),
    turns: selected,
  });
}

type CliArgs = Record<string, string | boolean>;

function parseCliArgs(argv: string[]): CliArgs {
  const result: CliArgs = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--"))
      throw new TgSimRuntimeError(
        "E_TG_SIM_CLI",
        `unexpected positional argument ${item}`,
      );
    const key = item.slice(2);
    if (
      !new Set([
        "mode",
        "room",
        "actor",
        "text",
        "target-url",
        "allow-target-url",
        "timeout-ms",
      ]).has(key)
    )
      throw new TgSimRuntimeError("E_TG_SIM_CLI", `unknown option --${key}`);
    if (key === "allow-target-url") {
      result[key] = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new TgSimRuntimeError("E_TG_SIM_CLI", `--${key} requires a value`);
    result[key] = value;
    index += 1;
  }
  return result;
}

async function cliMain(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const text = args.text;
  if (typeof text !== "string" || text.length === 0)
    throw new TgSimRuntimeError("E_TG_SIM_CLI", "--text is required");
  if (args.mode !== undefined && args.mode !== "mock" && args.mode !== "live")
    throw new TgSimRuntimeError("E_TG_SIM_CLI", "--mode must be mock or live");
  let timeoutMs: number | undefined;
  if (typeof args["timeout-ms"] === "string") {
    const parsed = Number.parseInt(args["timeout-ms"], 10);
    if (!Number.isSafeInteger(parsed) || parsed <= 0)
      throw new TgSimRuntimeError(
        "E_TG_SIM_CLI",
        "--timeout-ms must be a positive integer",
      );
    timeoutMs = parsed;
  }
  const server = new MockTelegramServer();
  await server.start();
  try {
    const telemetry = await driveTurn({
      server,
      mode: args.mode === "live" ? "live" : "mock",
      room: typeof args.room === "string" ? args.room : "owner_dm",
      ...(typeof args.actor === "string" ? { actor: args.actor } : {}),
      text,
      ...(typeof args["target-url"] === "string"
        ? { targetUrl: args["target-url"] }
        : {}),
      allowTargetUrl: args["allow-target-url"] === true,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    process.stdout.write(`${JSON.stringify(telemetry, null, 2)}\n`);
  } finally {
    await server.stop();
  }
}

const invokedAsScript =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsScript) {
  cliMain().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
