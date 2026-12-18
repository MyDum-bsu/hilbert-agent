import { createEveAuth, MixedSandboxHeaders } from "../../../agent/lib/eve-auth.ts";
import {
  replaceSandboxAcl,
  isNonOwnerAuth,
  verifiedScopeBinding,
  resolveScopeFromAuth,
} from "../../../agent/lib/hilbert-scope.ts";
import { compactionUsageMiddleware, getCliSpawnTelemetry } from "../../../agent/lib/usage-tap.ts";
import { loadSandboxCanary, SandboxOutputFilter } from "./sandbox-output-filter.ts";
import { summaryEvent } from "./sessions.ts";
import type { TurnSummary } from "./types.ts";
import type { TurnBrokerGrant } from "./tool-broker.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Allow Node 24 native TS execution to resolve TS-convention `.js` relative specifiers to `.ts`.
let tsResolveHookInstalled = false;
function ensureTsResolveHook(): void {
  if (tsResolveHookInstalled) return;
  tsResolveHookInstalled = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
          const tsSpecifier = `${specifier.slice(0, -3)}.ts`;
          try {
            const parentDir = resolve(fileURLToPath(context.parentURL), "..");
            if (existsSync(resolve(parentDir, tsSpecifier))) {
              return nextResolve(tsSpecifier, context);
            }
          } catch {
            // fall through to original error
          }
        }
        // A plugin mount imports its package folder (`../../plugins/<name>/sh.iva/.`): its `main`.
        if ((err as { code?: string }).code === "ERR_UNSUPPORTED_DIR_IMPORT" && context.parentURL?.startsWith("file:")) {
          try {
            const dir = resolve(fileURLToPath(context.parentURL), "..", specifier);
            const { main } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
              main?: unknown;
            };
            if (typeof main === "string")
              return nextResolve(pathToFileURL(join(dir, main)).href, context);
          } catch {
            // fall through to original error
          }
        }
        throw err;
      }
    },
  });
}
import { Cron } from "croner";
import { wrapLanguageModel, type LanguageModel, type ModelMessage } from "ai";
import { extractBearerToken, routeAuth } from "./auth.ts";
import {
  COMPACTION_CHECKPOINT_MARKER,
  compactMessages,
  estimateTokens,
  isLegacyBackgroundCheckpoint,
  measureContextTokensAfterCompaction,
  measureContextTokensBeforeCompaction,
} from "./compaction.ts";
import { createMcpConnectionClient } from "./mcp-client.ts";
import { SessionManager, type PendingInputRequest, type StoredSessionRecord } from "./sessions.ts";
import { ToolBroker } from "./tool-broker.ts";
import { resolveTelegramInputResponses } from "./telegram.ts";
import {
  buildModelFailurePayload,
  classifyModelCallError,
  runToolLoop,
  type PendingToolInputCall,
  type ToolLoopStepModel,
} from "./tool-loop.ts";
import { failedTurnOutcome, outcomeFromFinalText } from "./turn-outcome.ts";
import type {
  AgentConfig,
  AuthFn,
  Channel,
  CompactSessionResult,
  DynamicResolver,
  HookContext,
  HttpRouteDefinition,
  InputResponse,
  McpConnectionDefinition,
  MessageStreamEvent,
  RouteHandlerArgs,
  ScheduleDefinition,
  Session,
  SessionAuthContext,
  SessionSendOptions,
  SkillDefinition,
  SkillProjection,
  ToolDefinition,
} from "./types.ts";

interface LoadedHook {
  readonly events: Readonly<Record<string, (event: unknown, ctx: HookContext) => void | Promise<void>>>;
}

export interface LoadedAgentApp {
  readonly agentConfig: AgentConfig;
  readonly staticInstructions: string[];
  readonly dynamicInstructions: DynamicResolver<unknown>[];
  readonly tools: Map<string, ToolDefinition>;
  readonly hooks: LoadedHook[];
  readonly channels: Map<string, Channel>;
  readonly eveChannelAuth: AuthFn<Request>[];
  readonly schedules: ScheduleDefinition[];
  readonly staticSkills: Map<string, SkillDefinition>;
  readonly dynamicSkills: DynamicResolver<unknown>[];
  readonly mcpConnections: Map<string, McpConnectionDefinition>;
  readonly instrumentationSetup?: () => void | Promise<void>;
}

function parseFrontmatterSkill(raw: string, fallbackName: string): SkillDefinition {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(raw);
  if (!match) return { name: fallbackName, description: fallbackName, content: raw.trim() };
  const header = match[1];
  const body = match[2].trim();
  const descMatch = /^description:\s*(.+)$/mu.exec(header);
  const nameMatch = /^name:\s*(.+)$/mu.exec(header);
  const unquote = (s: string) => s.trim().replace(/^["']|["']$/gu, "");
  return {
    name: nameMatch ? unquote(nameMatch[1]) : fallbackName,
    description: descMatch ? unquote(descMatch[1]) : fallbackName,
    content: body,
  };
}

function listCodeFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.(?:ts|mts|mjs|js)$/u.test(f) && !f.endsWith(".test.ts") && !f.endsWith(".d.ts"))
    .sort()
    .map((f) => join(dir, f));
}

async function importDefault(filePath: string): Promise<unknown> {
  const mod = (await import(pathToFileURL(filePath).href)) as { default?: unknown };
  return mod.default;
}

export interface NormalizedInstruction {
  readonly role: "system" | "user";
  readonly content: string;
}

export function normalizeInstructionPiece(piece: unknown): NormalizedInstruction | null {
  if (typeof piece === "string") {
    const trimmed = piece.trim();
    return trimmed ? { role: "system", content: trimmed } : null;
  }
  if (!piece || typeof piece !== "object") return null;
  const obj = piece as {
    readonly content?: unknown;
    readonly markdown?: unknown;
    readonly role?: unknown;
  };
  const raw =
    typeof obj.content === "string"
      ? obj.content
      : typeof obj.markdown === "string"
        ? obj.markdown
        : null;
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const role: "system" | "user" = obj.role === "user" ? "user" : "system";
  return { role, content: trimmed };
}

/**
 * Одна форма скилла для хода: текст инструкции всегда в `content`.
 *
 * Статический скилл с диска уже несёт `content` (parseFrontmatterSkill). Динамический —
 * живые скиллы владельца и плагинов из agent/skills/custom.ts — несёт `markdown`: сырой
 * SKILL.md с frontmatter, в той форме, какую принимал eve. eve отдавал модели тело без
 * frontmatter (load-skill.ts:38 → sandbox-access.ts:53), здесь то же. Без строки текста
 * скилл не годен — null, как у normalizeInstructionPiece.
 */
export function normalizeSkillDefinition(name: string, skill: unknown): SkillDefinition | null {
  if (!skill || typeof skill !== "object") return null;
  const obj = skill as SkillDefinition & { readonly markdown?: unknown };
  if (typeof obj.content === "string") return obj;
  if (typeof obj.markdown !== "string") return null;
  const parsed = parseFrontmatterSkill(obj.markdown, name);
  const description =
    typeof obj.description === "string" && obj.description.trim()
      ? obj.description
      : parsed.description;
  return { ...obj, description, content: parsed.content };
}

export async function resolveTurnInstructions(
  app: Pick<LoadedAgentApp, "agentConfig" | "staticInstructions" | "dynamicInstructions">,
  startEvent: MessageStreamEvent,
  hookCtx: HookContext,
): Promise<{
  readonly systemParts: string[];
  readonly userMessages: ModelMessage[];
}> {
  const include = app.agentConfig.includeStaticInstructions;
  const systemParts = !include || include(hookCtx.session.auth ?? null, hookCtx.channel.kind ?? "")
    ? [...app.staticInstructions]
    : [];
  const userMessages: ModelMessage[] = [];
  for (const dyn of app.dynamicInstructions) {
    const fn = dyn.events["turn.started"] ?? dyn.events["step.started"];
    if (!fn) continue;
    const piece = await Promise.resolve(fn(startEvent, hookCtx)).catch(() => null);
    const normalized = normalizeInstructionPiece(piece);
    if (!normalized) continue;
    if (normalized.role === "user") {
      userMessages.push({ role: "user", content: normalized.content });
    } else {
      systemParts.push(normalized.content);
    }
  }
  return { systemParts, userMessages };
}

export async function loadAgentApp(rootDir: string): Promise<LoadedAgentApp> {
  ensureTsResolveHook();
  const agentDir = join(rootDir, "agent");
  const agentConfig = (await importDefault(join(agentDir, "agent.ts"))) as AgentConfig;

  const staticInstructions: string[] = [];
  const dynamicInstructions: DynamicResolver<unknown>[] = [];
  const rootMd = join(agentDir, "instructions.md");
  if (existsSync(rootMd)) staticInstructions.push(readFileSync(rootMd, "utf8").trim());
  const instrDir = join(agentDir, "instructions");
  if (existsSync(instrDir)) {
    for (const file of readdirSync(instrDir).sort()) {
      const full = join(instrDir, file);
      if (file.endsWith(".md")) {
        staticInstructions.push(readFileSync(full, "utf8").trim());
      } else if (/\.(?:ts|js)$/u.test(file) && !file.endsWith(".test.ts")) {
        const val = await importDefault(full);
        if (val && typeof val === "object" && (val as { __eveKind?: string }).__eveKind === "dynamic") {
          dynamicInstructions.push(val as DynamicResolver<unknown>);
        } else {
          const normalized = normalizeInstructionPiece(val);
          if (normalized) staticInstructions.push(normalized.content);
        }
      }
    }
  }

  const tools = new Map<string, ToolDefinition>();
  for (const file of listCodeFiles(join(agentDir, "tools"))) {
    const val = await importDefault(file);
    if (val && typeof val === "object" && (val as { __eveKind?: string }).__eveKind === "tool") {
      tools.set(basename(file, extname(file)), val as ToolDefinition);
    }
  }

  // Plugin mounts (scripts/lib/plugin-build.ts): each tool an extension carries is `<ns>__<tool>`.
  // A mount that does not load costs its plugin, not the agent.
  for (const file of listCodeFiles(join(agentDir, "extensions"))) {
    const ns = basename(file, extname(file));
    const val = await importDefault(file).catch((err: unknown) => {
      console.error(`[iva-core] extension ${ns} not loaded:`, err);
      return null;
    });
    if (!val || typeof val !== "object" || (val as { __eveKind?: string }).__eveKind !== "extension") continue;
    for (const [name, tool] of Object.entries((val as { tools?: Record<string, unknown> }).tools ?? {})) {
      if (tool && typeof tool === "object" && (tool as { __eveKind?: string }).__eveKind === "tool") {
        tools.set(`${ns}__${name}`, tool as ToolDefinition);
      }
    }
  }

  const hooks: LoadedHook[] = [];
  for (const file of listCodeFiles(join(agentDir, "hooks"))) {
    const val = await importDefault(file);
    if (val && typeof val === "object" && (val as { __eveKind?: string }).__eveKind === "hook") {
      hooks.push(val as LoadedHook);
    }
  }

  const channels = new Map<string, Channel>();
  let eveChannelAuth: AuthFn<Request>[] = [];
  for (const file of listCodeFiles(join(agentDir, "channels"))) {
    const val = await importDefault(file);
    if (!val || typeof val !== "object") continue;
    const kind = (val as { __eveKind?: string }).__eveKind;
    if (kind === "eve-channel") {
      eveChannelAuth = [...((val as { auth?: AuthFn<Request>[] }).auth ?? [])];
    } else if (kind === "channel") {
      channels.set(basename(file, extname(file)), val as Channel);
    }
  }

  const schedules: ScheduleDefinition[] = [];
  if (process.env.IVA_DISABLE_SCHEDULES !== "1")
    for (const file of listCodeFiles(join(agentDir, "schedules"))) {
      const val = await importDefault(file);
      if (
        val &&
        typeof val === "object" &&
        (val as { __eveKind?: string }).__eveKind === "schedule"
      ) {
        schedules.push(val as ScheduleDefinition);
      }
    }

  const staticSkills = new Map<string, SkillDefinition>();
  const dynamicSkills: DynamicResolver<unknown>[] = [];
  const skillsDir = join(agentDir, "skills");
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(skillsDir, entry.name);
      if (entry.isDirectory()) {
        const skillMd = join(full, "SKILL.md");
        if (existsSync(skillMd)) {
          const parsed = parseFrontmatterSkill(readFileSync(skillMd, "utf8"), entry.name);
          staticSkills.set(entry.name, parsed);
        }
      } else if (entry.name.endsWith(".md")) {
        const name = basename(entry.name, ".md");
        staticSkills.set(name, parseFrontmatterSkill(readFileSync(full, "utf8"), name));
      } else if (/\.(?:ts|js)$/u.test(entry.name) && !entry.name.endsWith(".test.ts")) {
        const val = await importDefault(full);
        if (val && typeof val === "object" && (val as { __eveKind?: string }).__eveKind === "dynamic") {
          dynamicSkills.push(val as DynamicResolver<unknown>);
        }
      }
    }
  }

  const mcpConnections = new Map<string, McpConnectionDefinition>();
  if (process.env.IVA_DISABLE_CONNECTIONS !== "1")
    for (const file of listCodeFiles(join(agentDir, "connections"))) {
      const val = await importDefault(file);
      if (
        val &&
        typeof val === "object" &&
        (val as { __eveKind?: string }).__eveKind === "mcp-connection"
      ) {
        mcpConnections.set(basename(file, extname(file)), val as McpConnectionDefinition);
      }
    }

  let instrumentationSetup: (() => void | Promise<void>) | undefined;
  const instrFile = join(agentDir, "instrumentation.ts");
  if (existsSync(instrFile)) {
    const inst = (await importDefault(instrFile)) as { setup?: () => void | Promise<void> } | undefined;
    instrumentationSetup = inst?.setup;
  }

  return {
    agentConfig,
    staticInstructions,
    dynamicInstructions,
    tools,
    hooks,
    channels,
    eveChannelAuth,
    schedules,
    staticSkills,
    dynamicSkills,
    mcpConnections,
    instrumentationSetup,
  };
}

async function nodeReqToWebRequest(req: IncomingMessage, baseUrl: string): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(
      Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === "string"
          ? Buffer.from(chunk)
          : Buffer.from(chunk as Uint8Array),
    );
  }
  const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers.set(k, v);
    else if (Array.isArray(v)) for (const item of v) headers.append(k, item);
  }
  const method = req.method ?? "GET";
  return new Request(new URL(req.url ?? "/", baseUrl), {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : body,
  });
}

async function sendWebResponse(res: ServerResponse, webRes: Response): Promise<void> {
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => res.setHeader(key, value));
  if (!webRes.body) {
    res.end();
    return;
  }
  const reader = webRes.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) res.write(value);
    }
  } finally {
    res.end();
  }
}

export interface StartServerOptions {
  readonly rootDir?: string;
  readonly host?: string;
  readonly port?: number;
}

export async function startIvaServer(options: StartServerOptions = {}) {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const host = options.host ?? process.env.HOST ?? "127.0.0.1";
  const port = options.port ?? Number(process.env.IVA_PORT ?? process.env.PORT ?? "8723");
  const dataDir = resolve(rootDir, process.env.ASSISTANT_DATA_DIR || "data");

  const scoped = process.env.HILBERT_SANDBOX_SCOPED_AUTH === "1";
  const scopedAuth = scoped ? createEveAuth()[0] : undefined;
  const filter = scoped
    ? new SandboxOutputFilter(loadSandboxCanary(process.env.HOME ?? "", join(dataDir, "sessions")))
    : undefined;
  const app = await loadAgentApp(rootDir);
  if (app.instrumentationSetup) {
    await Promise.resolve(app.instrumentationSetup()).catch((err) =>
      console.error("[iva-core] instrumentation setup error:", err),
    );
  }

  const sessions = new SessionManager(join(dataDir, "sessions"));
  const broker = new ToolBroker({
    spillDir: join(dataDir, "tool-outputs"),
    filter,
    bindingForSession: (id) => sessions.get(id)?.scopeBinding,
  });
  for (const [name, tool] of app.tools.entries()) broker.registerTool(name, tool);
  if (process.env.IVA_DISABLE_CONNECTIONS !== "1")
    for (const [name, def] of app.mcpConnections.entries()) {
      broker.registerMcpServer(createMcpConnectionClient(name, def));
    }

  let actualPort = port;
  const brokerUrl = () => `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${actualPort}`;

  const dispatchHooks = async (event: MessageStreamEvent, ctx: HookContext): Promise<void> => {
    for (const hook of app.hooks) {
      for (const key of [event.type, "*"]) {
        const fn = hook.events[key];
        if (!fn) continue;
        try {
          await fn(event, ctx);
        } catch (err) {
          console.error(`[iva-core] hook error on ${event.type}:`, err);
        }
      }
    }
  };

  const dispatchChannelEvent = async (
    channelName: string,
    record: StoredSessionRecord,
    event: MessageStreamEvent,
    turnId: string,
  ): Promise<void> => {
    const channel = app.channels.get(channelName);
    const eventsRecord = channel?.events;
    const handler = eventsRecord?.[event.type];
    if (!channel || typeof handler !== "function") return;
    const sessionHandle = {
      id: record.id,
      auth: record.auth ?? undefined,
      continuation: {
        rekey: (token: string) => sessions.rekeyContinuation(record.id, token),
      },
    };
    const channelCtx = channel.adapter.createAdapterContext({
      state: record.channelState,
      session: sessionHandle,
    });
    const ctx = {
      session: {
        id: record.id,
        turn: { id: turnId },
        auth: record.auth ?? { initiator: null, current: null },
      },
      channel: { kind: record.channelKind },
    };
    try {
      await (handler as (data: unknown, ch: unknown, c: unknown) => Promise<void>)(
        event.data,
        { ...(channelCtx as Record<string, unknown>), continuation: sessionHandle.continuation },
        ctx,
      );
      sessions.save(record);
    } catch (err) {
      console.error(`[iva-core] channel event ${event.type} failed:`, err);
    }
  };

  // Events of a session reach its channel handler and then the hooks one by one, as in eve
  // (workflow-steps.ts:395-407): a handler returns before the next event is delivered.
  const deliveries = new Map<string, Promise<void>>();
  const deliverEvent = (
    record: StoredSessionRecord,
    event: MessageStreamEvent,
    hookCtx: HookContext,
    turnId: string,
  ): void => {
    event = sessions.emitEvent(record.id, event);
    const channelName = record.channelKind.startsWith("channel:")
      ? record.channelKind.slice("channel:".length)
      : "";
    const tail = (deliveries.get(record.id) ?? Promise.resolve())
      .then(async () => {
        if (channelName) await dispatchChannelEvent(channelName, record, event, turnId);
        await dispatchHooks(event, hookCtx);
      })
      .catch((err: unknown) => console.error(`[iva-core] delivery of ${event.type} failed:`, err));
    deliveries.set(record.id, tail);
    void tail.finally(() => {
      if (deliveries.get(record.id) === tail) deliveries.delete(record.id);
    });
  };

  const resolveModelForSession = async (
    turnId: string,
    stepIndex: number,
    hookCtx: HookContext,
  ): Promise<ToolLoopStepModel> => {
    const m = app.agentConfig.model;
    const usage = { sessionId: hookCtx.session.id, turnId, step: stepIndex };
    let compactionModel = app.agentConfig.compaction?.model;
    // Manual, pre-step and background checkpoints share this selection. Never
    // inherit a configured owner checkpoint model, including outside Sandbox.
    if (isNonOwnerAuth(hookCtx.session.auth)) {
      const { resolveNonOwnerStepModel, stepModelChoice } = await import("../../../agent/agent.ts");
      const { makeTextModel } = await import("../../../agent/provider.ts");
      const { choice, env } = resolveNonOwnerStepModel(hookCtx.session.auth, stepModelChoice(hookCtx));
      compactionModel = makeTextModel({ ...choice, env, usage, chatModelSeesImages: () => Promise.resolve(false) });
    } else if (scoped && process.env.MODEL_PROVIDER === "antigravity") {
      const { makeAntigravityModel } = await import("../../../agent/provider.ts");
      const scope = resolveScopeFromAuth(hookCtx.session.auth);
      const model = process.env.ANTIGRAVITY_MODEL ?? "gemini-4-neon";
      compactionModel = wrapLanguageModel({
        model: makeAntigravityModel(model, {
          withTools: false, usage,
          env: { ...process.env, ASSISTANT_VAULT_DIR: scope.vaultDir },
        }),
        middleware: compactionUsageMiddleware(usage, model, "antigravity"),
      });
    }
    if (m && typeof m === "object" && (m as DynamicResolver).__eveKind === "dynamic") {
      const fn = (m as DynamicResolver).events["step.started"];
      if (fn) {
        const resolved = (await fn(
          { type: "step.started", data: { turnId, stepIndex } },
          hookCtx,
        )) as {
          model: LanguageModel;
          invocation?: ToolLoopStepModel["invocation"];
          modelContextWindowTokens?: number;
          modelCompactionThresholdPercent?: number;
        };
        const windowTokens = resolved.modelContextWindowTokens ?? 200_000;
        const rawPct = resolved.modelCompactionThresholdPercent ?? 80;
        const ratio = rawPct > 1 ? rawPct / 100 : rawPct;
        return {
          model: resolved.model,
          invocation: resolved.invocation,
          contextWindowTokens: windowTokens,
          compactionThresholdTokens: Math.min(300_000, Math.floor(windowTokens * ratio)),
          providerModelId: typeof resolved.model === "object" && resolved.model !== null && "modelId" in resolved.model
            ? String((resolved.model as { modelId?: string }).modelId ?? "")
            : undefined,
          compactionModel,
        };
      }
    }
    return {
      model: m as LanguageModel,
      contextWindowTokens: 200_000,
      compactionThresholdTokens: 160_000,
      compactionModel,
    };
  };

  const emitInputEvent = (
    record: StoredSessionRecord,
    turnId: string,
    event: MessageStreamEvent,
  ): void => {
    const hookCtx: HookContext = {
      session: {
        id: record.id,
        turn: { id: turnId },
        auth: record.auth ?? undefined,
      },
      channel: { kind: record.channelKind },
      getSandbox: () => Promise.reject(new Error("Sandbox not initialized")),
    };
    deliverEvent(record, event, hookCtx, turnId);
  };

  const inputRequestedEvent = (
    batch: readonly PendingInputRequest[],
    turnId: string,
  ): MessageStreamEvent => {
    const first = batch[0];
    return {
      type: "input.requested",
      timestamp: new Date().toISOString(),
      data: {
        turnId,
        stepIndex: first?.stepIndex ?? 0,
        requests: batch
          .filter((item) => item.response === undefined)
          .map((item) => ({
            requestId: item.requestId,
            kind: "question",
            prompt: item.prompt,
            allowFreeform: true,
            ...(item.options !== undefined ? { options: item.options } : {}),
            action: {
              callId: item.callId,
              kind: "tool-call",
              toolName: item.toolName,
              input: item.input,
            },
          })),
      },
    };
  };

  const completeInputBatch = (
    record: StoredSessionRecord,
    batch: readonly PendingInputRequest[],
  ): void => {
    const first = batch[0];
    if (!first) return;
    const continuationTurnId = sessions.allocateTurn(record, first.continuationTurnId);
    for (const item of batch) item.continuationTurnId = continuationTurnId;
    appendInputContinuationMessages(record, batch);
    // Keep the answered batch durable until the continuation really finishes.
    // If the process dies in between, startup schedules the idempotent continuation again.
    sessions.save(record);
    scheduleSessionTurn(
      record,
      null,
      { auth: record.auth },
      undefined,
      true,
      first.batchId,
      continuationTurnId,
    );
  };

  const finishInputContinuation = (
    record: StoredSessionRecord,
    batchId: string,
  ): void => {
    if (sessions.get(record.id) !== record || record.status === "reset") return;
    const remaining = (record.pendingInputs ?? []).filter(
      (item) => item.batchId !== batchId,
    );
    if (remaining.length === (record.pendingInputs ?? []).length) return;
    if (remaining.length === 0) delete record.pendingInputs;
    else record.pendingInputs = remaining;
    sessions.save(record);
  };

  const registerPendingInputCalls = (
    record: StoredSessionRecord,
    turnId: string,
    calls: readonly PendingToolInputCall[],
  ): readonly PendingInputRequest[] => {
    const existing = new Set(
      (record.pendingInputs ?? []).map((item) => item.requestId),
    );
    const created: PendingInputRequest[] = [];
    for (const call of calls) {
      if (existing.has(call.requestId)) continue;
      const question = filter?.question(call.prompt, call.options) ?? {
        prompt: call.prompt,
        options: call.options,
      };
      created.push({
        requestId: call.requestId,
        batchId: `${turnId}:${String(call.stepIndex)}`,
        turnId,
        stepIndex: call.stepIndex,
        callId: call.callId,
        toolName: "ask_question",
        ...question,
        input: filter ? question : call.input,
        createdAt: new Date().toISOString(),
      });
    }
    if (created.length === 0) return [];
    record.pendingInputs = [...(record.pendingInputs ?? []), ...created];
    sessions.save(record);
    emitInputEvent(record, turnId, inputRequestedEvent(created, turnId));
    sessions.save(record);
    return created;
  };

  const answerOutput = (pending: PendingInputRequest) => {
    const response = pending.response;
    const option = pending.options?.find(
      (item) => item.id === response?.optionId,
    );
    return {
      status: "answered",
      requestId: pending.requestId,
      ...(response?.optionId !== undefined
        ? { optionId: response.optionId }
        : {}),
      ...(option !== undefined ? { optionLabel: option.label } : {}),
      ...(response?.text !== undefined ? { text: response.text } : {}),
    };
  };

  const hasAssistantToolCall = (
    record: StoredSessionRecord,
    pending: PendingInputRequest,
  ): boolean =>
    record.messages.some(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some(
          (part) =>
            typeof part === "object" &&
            part !== null &&
            (part as { type?: unknown; toolCallId?: unknown }).type ===
              "tool-call" &&
            (part as { toolCallId?: unknown }).toolCallId === pending.callId,
        ),
    );

  const hasToolResult = (
    record: StoredSessionRecord,
    pending: PendingInputRequest,
  ): boolean =>
    record.messages.some(
      (message) =>
        message.role === "tool" &&
        Array.isArray(message.content) &&
        message.content.some(
          (part) =>
            typeof part === "object" &&
            part !== null &&
            (part as { type?: unknown; toolCallId?: unknown }).type ===
              "tool-result" &&
            (part as { toolCallId?: unknown }).toolCallId === pending.callId,
        ),
    );

  const appendInputContinuationMessages = (
    record: StoredSessionRecord,
    batch: readonly PendingInputRequest[],
  ): void => {
    for (const pending of batch) {
      if (!hasAssistantToolCall(record, pending)) {
        record.messages.push({
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: pending.callId,
              toolName: pending.toolName,
              input: pending.input,
            },
          ],
        });
      }
      if (!hasToolResult(record, pending)) {
        record.messages.push({
          role: "tool",
          providerOptions: { iva: { turnId: pending.continuationTurnId! } },
          content: [
            {
              type: "tool-result",
              toolCallId: pending.callId,
              toolName: pending.toolName,
              output: { type: "json", value: answerOutput(pending) },
            },
          ],
        });
      }
    }
  };

  const resolveRecordInputResponses = (
    record: StoredSessionRecord,
    responses: readonly InputResponse[],
  ): readonly InputResponse[] => {
    if (record.channelKind === "channel:telegram") {
      return resolveTelegramInputResponses(
        record.channelState,
        responses,
      );
    }
    return responses;
  };

  const acceptInputResponses = (
    record: StoredSessionRecord,
    inputResponses: readonly InputResponse[],
  ): boolean => {
    const responses = resolveRecordInputResponses(record, inputResponses);
    let accepted = false;
    for (const response of responses) {
      const pending = (record.pendingInputs ?? []).find(
        (item) =>
          item.requestId === response.requestId && item.response === undefined,
      );
      if (!pending) continue;
      pending.response = {
        requestId: pending.requestId,
        ...(response.optionId !== undefined
          ? { optionId: response.optionId }
          : {}),
        ...(response.text !== undefined ? { text: response.text } : {}),
      };
      pending.resolvedAt = new Date().toISOString();
      accepted = true;
      const hitlState = record.channelState as {
        hitlCallbacks?: Record<string, InputResponse>;
        pendingFreeformReplies?: Record<string, string>;
      };
      for (const [callback, mapped] of Object.entries(hitlState.hitlCallbacks ?? {})) {
        if (mapped.requestId === pending.requestId) delete hitlState.hitlCallbacks?.[callback];
      }
      for (const [messageId, requestId] of Object.entries(hitlState.pendingFreeformReplies ?? {})) {
        if (requestId === pending.requestId) delete hitlState.pendingFreeformReplies?.[messageId];
      }
      const batch = (record.pendingInputs ?? []).filter((item) => item.batchId === pending.batchId);
      const complete = batch.length > 0 && batch.every((item) => item.response !== undefined);
      if (complete) {
        const continuationTurnId = sessions.allocateTurn(record);
        for (const item of batch) item.continuationTurnId = continuationTurnId;
        appendInputContinuationMessages(record, batch);
      }
      // Commit the answer, allocated ID and tool message together, before any
      // subscriber can observe the resolution or cancel its continuation.
      sessions.save(record);
      emitInputEvent(record, pending.turnId, {
        type: "input.resolved",
        timestamp: new Date().toISOString(),
        data: {
          turnId: pending.turnId,
          stepIndex: pending.stepIndex,
          resolutions: [
            {
              requestId: pending.requestId,
              kind: "question",
              outcome: "answered",
              ...(pending.response.optionId !== undefined
                ? { optionId: pending.response.optionId }
                : {}),
              ...(pending.response.text !== undefined
                ? { text: pending.response.text }
                : {}),
              response: pending.response,
            },
          ],
        },
      });
      sessions.save(record);

      if (complete)
        scheduleSessionTurn(
          record,
          null,
          { auth: record.auth },
          undefined,
          true,
          pending.batchId,
          pending.continuationTurnId,
        );
    }
    if (!accepted) sessions.save(record);
    return accepted;
  };

  const textOfTurnMessage = (message: string | ModelMessage): string => {
    if (typeof message === "string") return message.trim();
    if (typeof message.content === "string") return message.content.trim();
    if (Array.isArray(message.content)) {
      return message.content
        .map((part) =>
          typeof part === "object" &&
          part !== null &&
          typeof (part as { text?: unknown }).text === "string"
            ? ((part as { text: string }).text ?? "")
            : "",
        )
        .join("\n")
        .trim();
    }
    return "";
  };

  const freeformAnswerForMessage = (
    record: StoredSessionRecord,
    message: string | ModelMessage,
  ): InputResponse | null => {
    const pending = (record.pendingInputs ?? []).find(
      (item) => item.response === undefined,
    );
    if (!pending) return null;
    const text = textOfTurnMessage(message);
    return text.length > 0 ? { requestId: pending.requestId, text } : null;
  };

  const runSessionTurn = async (
    record: StoredSessionRecord,
    userMessage: string | ModelMessage | null,
    opts: SessionSendOptions = {},
    pendingTurnId?: string,
    continuation = false,
    inputBatchId?: string,
    reservedId = sessions.allocateTurn(record),
  ): Promise<{ readonly sessionId: string; readonly turnId: string }> => {
    const key = record.id + ":" + reservedId;
    if (sessions.activeTurnGuards.get(key) === "cancelled" || record.turnOutcomes[reservedId]) {
      sessions.activeTurnGuards.delete(key);
      return { sessionId: record.id, turnId: reservedId };
    }
    const auth =
      opts.auth &&
      ("initiator" in opts.auth ? opts.auth : { initiator: opts.auth, current: opts.auth });
    if (
      scoped &&
      (!record.scopeBinding ||
        record.scopeBinding !== verifiedScopeBinding(auth) ||
        record.scopeBinding !== verifiedScopeBinding(record.auth))
    ) {
      sessions.cancelTurn(record.id, reservedId);
      sessions.activeTurnGuards.delete(key);
      throw new Error("Session scope mismatch");
    }
    if (auth && !scoped)
      record.auth = { initiator: record.auth?.initiator ?? auth.initiator, current: auth.current };
    if (opts.state && typeof opts.state === "object") {
      record.channelState = { ...record.channelState, ...(opts.state as Record<string, unknown>) };
    }
    const abortController = new AbortController();
    let brokerToken = "";
    const turnId = sessions.beginTurn(
      record.id,
      abortController,
      () => {
        if (brokerToken) broker.revokeGrant(brokerToken);
      },
      reservedId,
    );
    try {
      return await executeSessionTurn(
        record,
        userMessage,
        opts,
        pendingTurnId,
        abortController,
        turnId,
        (tok) => {
          brokerToken = tok;
        },
        continuation,
      );
    } catch (error) {
      if (sessions.get(record.id) === record && !record.turnOutcomes[turnId]) {
        const summary = sessions.finishTurn(record, {
          turnId,
          status: "failed",
          finishReason: "error",
          outcome: failedTurnOutcome("Не удалось ответить."),
          completedAt: new Date().toISOString(),
          toolCalls: [],
        });
        sessions.emitEvent(record.id, summaryEvent(summary, record.id));
      }
      throw error;
    } finally {
      if (brokerToken) broker.revokeGrant(brokerToken);
      sessions.endTurn(record.id, turnId);
      if (inputBatchId !== undefined) finishInputContinuation(record, inputBatchId);
    }
  };

  const executeSessionTurn = async (
    record: StoredSessionRecord,
    userMessage: string | ModelMessage | null,
    opts: SessionSendOptions,
    pendingTurnId: string | undefined,
    abortController: AbortController,
    turnId: string,
    setBrokerToken: (token: string) => void,
    continuation = false,
  ): Promise<{ readonly sessionId: string; readonly turnId: string }> => {
    const turnSequence = Number(turnId.slice(5)) + 1;
    const tag = (message: ModelMessage): ModelMessage => ({
      ...message,
      providerOptions: {
        ...message.providerOptions,
        iva: { ...message.providerOptions?.iva, turnId },
      },
    });
    if (pendingTurnId) sessions.removePendingTurn(record, pendingTurnId);
    if (filter?.leaks([record.messages, userMessage, opts.context])) {
      sessions.emitEvent(record.id, {
        type: "audit.scope",
        data: { turnId, canaryClean: false, blockedAt: "model_input" },
      });
      const summary = sessions.finishTurn(record, {
        turnId,
        status: "failed",
        finishReason: "error",
        outcome: failedTurnOutcome("Не удалось обработать запрос."),
        completedAt: new Date().toISOString(),
        toolCalls: [],
        auditScope: { canaryClean: false, blockedAt: "model_input" },
      });
      sessions.emitEvent(record.id, summaryEvent(summary, record.id));
      return { sessionId: record.id, turnId };
    }

    const msgInsertIndex = record.messages.length;
    if (userMessage !== null) {
      const msgObj: ModelMessage =
        typeof userMessage === "string"
          ? {
              role: "user",
              content: [
                ...(opts.context ?? []),
                userMessage,
              ]
                .filter(Boolean)
                .join("\n\n"),
            }
          : userMessage;
      record.messages.push(tag(msgObj));
    }
    sessions.save(record);

    const hookCtx: HookContext = {
      session: { id: record.id, turn: { id: turnId }, auth: record.auth ?? undefined },
      channel: { kind: record.channelKind },
      getSandbox: () => Promise.reject(new Error("Sandbox not initialized")),
    };

    const runtime: { grant?: TurnBrokerGrant; auditScope?: TurnSummary["auditScope"] } = {};
    const emit = (event: MessageStreamEvent): void => {
      if (record.status === "reset") return;
      if (
        event.type === "turn.completed" ||
        event.type === "turn.failed" ||
        event.type === "turn.cancelled"
      ) {
        const status =
          event.type === "turn.completed"
            ? "completed"
            : event.type === "turn.failed"
              ? "failed"
              : "cancelled";
        const finishReason =
          event.type === "turn.completed" ? (event.data.finishReason ?? "stop") : status;
        const toolCalls = [...(runtime.grant?.toolCalls.values() ?? [])];
        const auditScope = runtime.grant?.auditScope ?? runtime.auditScope;
        if (auditScope?.canaryClean)
          deliverEvent(
            record,
            {
              type: "audit.scope",
              timestamp: new Date().toISOString(),
              data: { turnId, ...auditScope },
            },
            hookCtx,
            turnId,
          );
        const pendingRequests = record.pendingInputs
          ?.filter((p) => p.turnId === turnId && !p.response)
          .map(({ requestId, prompt, options }) => ({ requestId, prompt, options }));
        const outcome = !filter
          ? (event.data.outcome ?? failedTurnOutcome("Missing outcome"))
          : event.type !== "turn.completed"
            ? failedTurnOutcome(
                status === "cancelled" ? "Ход отменён." : "Не удалось ответить. Попробуй ещё раз.",
                { cancelled: status === "cancelled" },
              )
            : finishReason === "input-required"
              ? { kind: "none" as const, note: "input-required" }
              : (event.data.outcome ?? filter.outcome(event.data.output ?? "", toolCalls));
        const summary: TurnSummary = sessions.finishTurn(record, {
          turnId,
          status,
          finishReason,
          outcome,
          completedAt: event.timestamp ?? new Date().toISOString(),
          toolCalls,
          ...(event.type === "turn.completed"
            ? { steps: event.data.steps, reason: event.data.reason }
            : {}),
          ...(auditScope ? { auditScope } : {}),
          ...(pendingRequests?.length ? { pendingRequests } : {}),
        });
        event = filter
          ? summaryEvent(summary, record.id)
          : ({ ...event, data: { ...event.data, summary } } as MessageStreamEvent);
      } else if (filter && event.type === "session.failed") {
        event = {
          ...event,
          data: { sessionId: record.id, turnId, message: "Не удалось ответить." },
        };
      }
      deliverEvent(record, event, hookCtx, turnId);
    };

    const startEvent: MessageStreamEvent = {
      type: "turn.started",
      timestamp: new Date().toISOString(),
      data: { turnId, sequence: turnSequence, sessionId: record.id },
    };
    emit(startEvent);
    // The turn goes on once the previous turn's events and its own turn.started were handled.
    await deliveries.get(record.id);

    // Resolve dynamic skills on turn.started
    const skills = new Map(app.staticSkills);
    for (const dyn of app.dynamicSkills) {
      const fn = dyn.events["turn.started"];
      if (!fn) continue;
      const added = await Promise.resolve(fn(startEvent, hookCtx)).catch(() => null);
      if (added && typeof added === "object") {
        for (const [k, v] of Object.entries(added as Record<string, unknown>)) {
          const skill = normalizeSkillDefinition(k, v);
          if (skill) skills.set(k, skill);
        }
      }
    }

    // The prompt, leak check and broker must all see the same per-turn skill map.
    const { allowsSkill, transformSkill } = app.agentConfig;
    for (const [name, skill] of skills) {
      if (allowsSkill && !allowsSkill(name, record.auth, record.channelKind)) {
        skills.delete(name);
      } else if (transformSkill) {
        // An identity projection retains the full package, including binary plugin files.
        const view: SkillProjection = {
          description: skill.description ?? name,
          content: skill.content ?? "",
          ...(skill.files ? { files: Object.fromEntries(Object.entries(skill.files)
            .filter((entry): entry is [string, string] => typeof entry[1] === "string")) } : {}),
        };
        const projected = transformSkill(name, view, record.auth, record.channelKind);
        if (projected !== view) skills.set(name, projected);
      }
    }

    // Resolve dynamic instructions on turn.started
    const { systemParts: instructionParts, userMessages: instructionUserMessages } =
      await resolveTurnInstructions(app, startEvent, hookCtx);
    if (filter?.leaks([instructionParts, instructionUserMessages, Array.from(skills)])) {
      runtime.auditScope = { canaryClean: false, blockedAt: "model_input" };
      emit({ type: "audit.scope", data: { turnId, ...runtime.auditScope } });
      emit({ type: "turn.failed", data: { turnId, message: "Не удалось ответить." } });
      return { sessionId: record.id, turnId };
    }
    if (!continuation && instructionUserMessages.length > 0) {
      record.messages.splice(msgInsertIndex, 0, ...instructionUserMessages.map(tag));
      sessions.save(record);
    }
    if (skills.size > 0) {
      const catalog = [...skills.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, s]) => `- ${name}: ${s.description}`)
        .join("\n");
      instructionParts.push(`## Available skills (call load_skill before applying)\n${catalog}`);
    }
    const systemPrompt = instructionParts.join("\n\n");

    let parked = false;
    const grant = broker.issueGrant({
      scopeBinding: record.scopeBinding,
      sessionId: record.id,
      turnId,
      auth: record.auth,
      channelKind: record.channelKind,
      abortController,
      skills,
      emit,
      ...(app.agentConfig.allowsTool
        ? {
            allowsTool: (toolName: string) =>
              app.agentConfig.allowsTool!(toolName, record.auth, record.channelKind),
          }
        : {}),
      onAskQuestion: async ({ prompt, options, input, callId }) => {
        parked = true;
        registerPendingInputCalls(record, turnId, [
          {
            requestId: `q_${callId}`,
            callId,
            toolName: "ask_question",
            prompt,
            ...(options !== undefined ? { options } : {}),
            input,
            stepIndex: 0,
          },
        ]);
        // ACP runs its own inner agent loop around MCP tools. The only safe way to
        // stop that loop at the question is to end this model call; the parked
        // record above carries the question and the continuation reconstructs the
        // tool call when the owner answers. User cancellation uses the same signal,
        // so the parked record — not the abort reason — is the discriminator below.
        abortController.abort(new Error("the turn is parked for owner input"));
        const abortReason = (): Error => {
          const reason: unknown = abortController.signal.reason;
          return reason instanceof Error
            ? reason
            : new Error(typeof reason === "string" ? reason : "the turn was aborted");
        };
        await new Promise<never>((_, reject) => {
          if (abortController.signal.aborted) {
            reject(abortReason());
            return;
          }
          abortController.signal.addEventListener(
            "abort",
            () => reject(abortReason()),
            { once: true },
          );
        });
      },
    });
    runtime.grant = grant;
    setBrokerToken(grant.token);

    const maxStepsAttr = Number(record.auth?.current?.attributes?.iva_max_steps ?? record.auth?.initiator?.attributes?.iva_max_steps ?? 0);
    const maxSteps =
      Number.isFinite(maxStepsAttr) && maxStepsAttr > 0
        ? maxStepsAttr
        : (app.agentConfig.limits?.maxStepsPerTurn ?? 60);

    const resolveStepModel = (stepIndex: number): Promise<ToolLoopStepModel> =>
      resolveModelForSession(turnId, stepIndex, hookCtx);

    const hasParkedInput = (): boolean =>
      parked ||
      (record.pendingInputs ?? []).some(
        (item) => item.turnId === turnId && item.response === undefined,
      );
    const emitInputParkedEpilogue = (steps: number): void => {
      emit({
        type: "turn.completed",
        timestamp: new Date().toISOString(),
        data: {
          turnId,
          sequence: turnSequence,
          sessionId: record.id,
          finishReason: "input-required",
          steps,
          output: "",
          outcome: { kind: "none", note: "waiting for the owner's answer" },
        },
      });
      emit({
        type: "session.waiting",
        timestamp: new Date().toISOString(),
        data: { sessionId: record.id, turnId },
      });
    };

    try {
      const result = await runToolLoop({
        sessionId: record.id,
        turnId,
        messages: record.messages,
        systemPrompt,
        broker,
        grant,
        brokerUrl: brokerUrl(),
        compaction: record.compaction,
        resolveStepModel,
        maxSteps,
        emit,
        onSaveState: () => sessions.save(record),
        isSessionActive: () => {
          const current = sessions.get(record.id);
          return current === record && current.status !== "reset";
        },
        onProgress: (label, phase) => {
          emit({
            type: "action.partial",
            timestamp: new Date().toISOString(),
            data: { turnId, sessionId: record.id, label, phase },
          });
        },
      });
      if (!parked || !record.pendingInputs?.some((p) => p.turnId === turnId && p.response))
        record.messages = result.messages;
      sessions.save(record);
      if ((result.inputCalls?.length ?? 0) > 0) {
        registerPendingInputCalls(record, turnId, result.inputCalls ?? []);
      }
      if (hasParkedInput()) {
        emitInputParkedEpilogue(result.steps);
      } else if (result.cancelled) {
        emit({
          type: "turn.cancelled",
          timestamp: new Date().toISOString(),
          data: {
            turnId,
            sequence: turnSequence,
            sessionId: record.id,
            outcome: failedTurnOutcome("the turn was cancelled", { cancelled: true }),
          },
        });
        emit({
          type: "session.waiting",
          timestamp: new Date().toISOString(),
          data: { sessionId: record.id, turnId },
        });
      } else {
        emit({
          type: "turn.completed",
          timestamp: new Date().toISOString(),
          data: {
            turnId,
            sequence: turnSequence,
            sessionId: record.id,
            finishReason: result.finishReason,
            steps: result.steps,
            output: result.finalText,
            outcome: result.outcome ?? outcomeFromFinalText(result.finalText),
            ...(result.stepLimit ? { reason: "step-limit" } : {}),
          },
        });
        emit({
          type: "session.waiting",
          timestamp: new Date().toISOString(),
          data: { sessionId: record.id, turnId },
        });
      }
    } catch (error) {
      const cancelled = abortController.signal.aborted;
      const errMsg = error instanceof Error ? error.message : String(error);
      if (cancelled && hasParkedInput()) {
        emitInputParkedEpilogue(0);
      } else if (cancelled) {
        emit({
          type: "turn.cancelled",
          timestamp: new Date().toISOString(),
          data: {
            turnId,
            sequence: turnSequence,
            sessionId: record.id,
            reason: errMsg,
            outcome: failedTurnOutcome(errMsg, { cancelled: true }),
          },
        });
        emit({
          type: "session.waiting",
          timestamp: new Date().toISOString(),
          data: { sessionId: record.id, turnId },
        });
      } else {
        const failure = buildModelFailurePayload(error);
        const verdict = classifyModelCallError(error);
        const errorId = typeof failure.details.errorId === "string" ? failure.details.errorId : "";
        console.error(
          `[iva-core] turn failed sessionId=${record.id} turnId=${turnId} code=${failure.code} errorId=${errorId} verdict=${verdict}: ${failure.message}`,
        );
        emit({
          type: "turn.failed",
          timestamp: new Date().toISOString(),
          data: {
            turnId,
            sequence: turnSequence,
            sessionId: record.id,
            code: failure.code,
            message: failure.message,
            error: failure.error,
            details: failure.details,
            recoverable: verdict !== "terminal",
            outcome: failedTurnOutcome(failure.message),
          },
        });
        // Обещание eve (harness/emission.ts:162-198): сессию хоронит только терминальный
        // провал; временный сбой модели (429, перегрузка после повторов) паркует её.
        if (verdict === "terminal") {
          emit({
            type: "session.failed",
            timestamp: new Date().toISOString(),
            data: {
              sessionId: record.id,
              turnId,
              code: failure.code,
              message: failure.message,
              error: failure.error,
              details: failure.details,
            },
          });
        } else {
          emit({
            type: "session.waiting",
            timestamp: new Date().toISOString(),
            data: { sessionId: record.id, turnId },
          });
        }
      }
    }

    return { sessionId: record.id, turnId };
  };

  const sessionQueues = new Map<string, Promise<unknown>>();
  const streamClosers = new Map<string, Set<() => void>>();
  const closeSessionStreams = (sessionId: string): void => {
    const closers = streamClosers.get(sessionId);
    if (!closers) return;
    for (const finish of [...closers]) finish();
  };
  const enqueueSessionOp = <T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const prev = sessionQueues.get(sessionId);
    const next = prev ? prev.catch(() => undefined).then(fn) : fn();
    const tail = next.catch(() => undefined);
    sessionQueues.set(sessionId, tail);
    void tail.finally(() => {
      if (sessionQueues.get(sessionId) === tail) {
        sessionQueues.delete(sessionId);
      }
    });
    return next;
  };

  const scheduleSessionTurn = (
    record: StoredSessionRecord,
    userMessage: string | ModelMessage | null,
    opts: SessionSendOptions = {},
    pendingTurnId?: string,
    continuation = false,
    inputBatchId?: string,
    turnId = sessions.allocateTurn(record),
  ): void => {
    void enqueueSessionOp(record.id, () => {
      // eve пропускал /new по порядку с ходами (execution/parked-delivery-wait.ts:113-115):
      // ход, ждавший за сброшенной сессией, не идёт, а кончается session.completed (I-78).
      if (sessions.get(record.id) !== record) {
        console.warn(`[iva-core] queued turn dropped: session ${record.id} was reset`);
        const hookCtx: HookContext = {
          session: { id: record.id, turn: { id: "" }, auth: record.auth ?? undefined },
          channel: { kind: record.channelKind },
          getSandbox: () => Promise.reject(new Error("Sandbox not initialized")),
        };
        const data = { sessionId: record.id };
        deliverEvent(record, { type: "session.completed", timestamp: new Date().toISOString(), data }, hookCtx, "");
        return Promise.resolve();
      }
      return runSessionTurn(
        record,
        userMessage,
        opts,
        pendingTurnId,
        continuation,
        inputBatchId,
        turnId,
      ).catch((err) => {
        console.error(`[iva-core] background turn failed for ${record.id}:`, err);
      });
    });
  };

  const enqueueSessionTurn = (
    record: StoredSessionRecord,
    userMessage: string | ModelMessage,
    opts: SessionSendOptions = {},
  ): string | undefined => {
    const freeformAnswer = scoped ? null : freeformAnswerForMessage(record, userMessage);
    if (freeformAnswer !== null && acceptInputResponses(record, [freeformAnswer])) {
      return;
    }
    if (opts.turnPolicy === "cancel" || opts.turnPolicy === "steer") {
      sessions.cancelTurn(record.id);
    }
    const turnId = sessions.allocateTurn(record);
    let pendingTurnId: string | undefined;
    // I-11: сообщение, принятое за идущим ходом или /compact, пишется в запись сессии до accepted.
    if (sessionQueues.has(record.id) && !filter?.leaks([userMessage, opts.context])) {
      const pending = sessions.enqueuePendingTurn(record, {
        turnId,
        message: userMessage,
        ...(opts.context !== undefined ? { context: opts.context } : {}),
        ...(opts.auth !== undefined ? { auth: opts.auth } : {}),
        ...(opts.state && typeof opts.state === "object"
          ? { state: opts.state as Record<string, unknown> }
          : {}),
      });
      pendingTurnId = pending?.id;
    }
    scheduleSessionTurn(record, userMessage, opts, pendingTurnId, false, undefined, turnId);
    return turnId;
  };

  const resumePendingTurns = (): void => {
    for (const record of sessions.listPendingSessions()) {
      const pending = [...(record.pendingTurns ?? [])];
      if (pending.length === 0) continue;
      console.log(
        `[iva-core] resumed ${String(pending.length)} pending turn(s) for session ${record.id} after restart`,
      );
      for (const item of pending) {
        scheduleSessionTurn(
          record,
          item.message,
          {
            ...(item.context !== undefined ? { context: item.context } : {}),
            ...(item.auth !== undefined ? { auth: item.auth } : {}),
            ...(item.state !== undefined ? { state: item.state } : {}),
          },
          item.id,
          false,
          undefined,
          sessions.allocateTurn(record, item.turnId),
        );
      }
    }
  };

  const resumePendingInputs = (): void => {
    for (const record of sessions.listPendingInputSessions()) {
      const batches = new Map<string, PendingInputRequest[]>();
      for (const item of record.pendingInputs ?? []) {
        batches.set(item.batchId, [...(batches.get(item.batchId) ?? []), item]);
      }
      for (const batch of batches.values()) {
        const first = batch[0];
        if (!first) continue;
        if (batch.every((item) => item.response !== undefined)) {
          completeInputBatch(record, batch);
          continue;
        }
        // The question is durable owner input: after a restart it is published again
        // from the session record, while the original turn is already closed.
        emitInputEvent(record, first.turnId, inputRequestedEvent(batch, first.turnId));
        sessions.save(record);
      }
    }
  };

  const isSingleCheckpointHistory = (messages: readonly ModelMessage[]): boolean =>
    (messages.length === 2 &&
      messages[0]?.role === "user" &&
      typeof messages[0].content === "string" &&
      messages[0].content.trim() === COMPACTION_CHECKPOINT_MARKER &&
      messages[1]?.role === "assistant") ||
    (messages.length === 1 && isLegacyBackgroundCheckpoint(messages[0]));

  const compactSessionNow = (sessionId: string): Promise<CompactSessionResult> => {
    const existing = sessions.get(sessionId);
    if (!existing) return Promise.resolve({ status: "no_active_session" });

    return enqueueSessionOp(sessionId, async (): Promise<CompactSessionResult> => {
      const record = sessions.get(sessionId);
      if (!record || record.status === "reset") {
        return { status: "no_active_session" };
      }

      const beforeTokens = measureContextTokensBeforeCompaction(
        record.messages,
        record.compaction,
      );
      const estBefore = estimateTokens(record.messages);
      if (
        record.messages.length === 0 ||
        (record.messages.length === 1 && estBefore < 1_000) ||
        (record.messages.length === 2 && estBefore < 500) ||
        isSingleCheckpointHistory(record.messages)
      ) {
        record.compaction.manualRequested = false;
        sessions.save(record);
        return {
          status: "nothing_to_compact",
          sessionId: record.id,
          beforeTokens,
          afterTokens: beforeTokens,
        };
      }

      const hookCtx: HookContext = {
        session: { id: record.id, turn: { id: "" }, auth: record.auth ?? undefined },
        channel: { kind: record.channelKind },
        getSandbox: () => Promise.reject(new Error("Sandbox not initialized")),
      };
      const emit = (event: MessageStreamEvent) => deliverEvent(record, event, hookCtx, "");

      let stepModel: ToolLoopStepModel;
      try {
        stepModel = await resolveModelForSession("", 0, hookCtx);
      } catch (err) {
        return {
          status: "failed",
          sessionId: record.id,
          beforeTokens,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      emit({
        type: "compaction.requested",
        timestamp: new Date().toISOString(),
        data: { sessionId: record.id, mode: "manual" },
      });

      const systemTokens =
        record.compaction.lastKnownSystemTokens ??
        Math.ceil(app.staticInstructions.join("\n\n").length / 4);
      const effectiveThreshold = Math.max(
        8_000,
        stepModel.compactionThresholdTokens - systemTokens,
      );
      const maxTail = Math.max(
        500,
        Math.min(20_000, Math.floor(effectiveThreshold * 0.25)),
      );
      const tailBudgetTokens = Math.min(
        maxTail,
        Math.max(500, Math.floor(estBefore * 0.35)),
      );

      let compacted;
      try {
        if (filter?.leaks(record.messages)) throw new Error("Blocked model input");
        compacted = await compactMessages({
          messages: record.messages,
          model: stepModel.compactionModel ?? stepModel.model,
          tailBudgetTokens,
          allowFallback: false,
          appendResumptionGuard: record.messages.at(-1)?.role !== "assistant",
          alignTailToUser: true,
        });
        if (filter?.leaks(compacted.messages)) throw new Error("Blocked model output");
      } catch (err) {
        return {
          status: "failed",
          sessionId: record.id,
          beforeTokens,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      // Guard against /new reset that arrived while the summary call was in flight.
      const current = sessions.get(sessionId);
      if (current !== record || current.status === "reset") {
        return { status: "no_active_session" };
      }

      const afterTokens = measureContextTokensAfterCompaction(
        record.messages,
        compacted.messages,
        beforeTokens,
        record.compaction.lastKnownSystemTokens ?? 0,
      );
      if (
        compacted.compactedMessageCount === 0 ||
        estimateTokens(compacted.messages) >= estBefore ||
        afterTokens >= beforeTokens
      ) {
        record.compaction.manualRequested = false;
        sessions.save(record);
        return {
          status: "nothing_to_compact",
          sessionId: record.id,
          beforeTokens,
          afterTokens: beforeTokens,
        };
      }

      record.messages = compacted.messages;
      record.compaction.compactionEpoch += 1;
      record.compaction.manualRequested = false;
      record.compaction.pendingSummary = undefined;
      record.compaction.pendingCompactedCount = undefined;
      record.compaction.pendingAtMessageCount = undefined;
      record.compaction.failedAttemptInputTokens = undefined;
      record.compaction.lastKnownInputTokens = afterTokens;
      record.compaction.lastKnownPromptMessageCount = record.messages.length;
      sessions.save(record);

      emit({
        type: "compaction.completed",
        timestamp: new Date().toISOString(),
        data: {
          sessionId: record.id,
          mode: "manual",
          compactedMessageCount: compacted.compactedMessageCount,
          retainedMessageCount: compacted.retainedMessageCount,
          usedFallback: compacted.usedFallback,
          compactionEpoch: record.compaction.compactionEpoch,
          summary: compacted.summary,
        },
      });

      return {
        status: "compacted",
        sessionId: record.id,
        beforeTokens,
        afterTokens,
        compactedMessageCount: compacted.compactedMessageCount,
        retainedMessageCount: compacted.retainedMessageCount,
      };
    });
  };

  const makeSessionApi = (sessionId: string): Session => ({
    id: sessionId,
    send: (msg, opts) => {
      const rec = sessions.get(sessionId);
      if (!rec) return Promise.resolve({ status: "no_active_session" });
      enqueueSessionTurn(rec, msg as string | ModelMessage, opts);
      return Promise.resolve({ status: "accepted", sessionId: rec.id });
    },
    respond: (responses) => {
      const rec = sessions.get(sessionId);
      if (!rec) return Promise.resolve({ status: "no_active_session" });
      return Promise.resolve(
        acceptInputResponses(rec, responses)
          ? { status: "accepted" as const, sessionId: rec.id }
          : { status: "ignored" as const, sessionId: rec.id },
      );
    },
    cancel: (opts) => Promise.resolve(sessions.cancelTurn(sessionId, opts?.turnId)),
    clear: () => Promise.resolve({ status: "cleared" }),
    reset: () => Promise.resolve(sessions.reset(sessionId)),
    compact: () => compactSessionNow(sessionId),
    snapshot: () => {
      const rec = sessions.get(sessionId);
      return Promise.resolve({ events: rec?.events ?? [], status: rec?.status ?? "idle" });
    },
  });

  const makeRouteArgs = (channelName: string): RouteHandlerArgs => ({
    from: (token) => ({
      send: (msg, opts) => {
        const normalizedAuth: SessionAuthContext | null =
          opts?.auth == null
            ? null
            : "initiator" in opts.auth
              ? opts.auth
              : { initiator: opts.auth, current: opts.auth };
        const rec =
          sessions.resolveByToken(token) ??
          sessions.create({
            channelKind: `channel:${channelName}`,
            auth: normalizedAuth,
            channelState: (opts?.state as Record<string, unknown>) ?? {},
            continuationToken: token,
          });
        enqueueSessionTurn(rec, msg as string | ModelMessage, opts);
        return Promise.resolve(makeSessionApi(rec.id));
      },
      respond: (responses) => {
        const existing = sessions.resolveByToken(token);
        if (!existing) {
          return Promise.resolve({
            ...makeSessionApi(""),
            status: "no_active_session",
          });
        }
        const accepted = acceptInputResponses(existing, responses);
        return Promise.resolve({
          ...makeSessionApi(existing.id),
          status: accepted ? "accepted" : "ignored",
          sessionId: existing.id,
        });
      },
      clear: () => Promise.resolve({ status: "cleared" }),
      compact: () => {
        const rec = sessions.resolveByToken(token);
        return rec ? compactSessionNow(rec.id) : Promise.resolve({ status: "no_active_session" });
      },
      reset: () => {
        const rec = sessions.resolveByToken(token);
        return Promise.resolve(rec ? sessions.reset(rec.id) : { status: "no_active_session" });
      },
      cancel: (opts) => {
        const rec = sessions.resolveByToken(token);
        return Promise.resolve(rec ? sessions.cancelTurn(rec.id, opts?.turnId) : { status: "no_active_session" });
      },
    }),
    resolveSession: (token) => {
      const rec = sessions.resolveByToken(token);
      return Promise.resolve(rec ? makeSessionApi(rec.id) : undefined);
    },
    attachSession: (sessionId) => makeSessionApi(sessionId),
    waitUntil: (p) => {
      void p.catch((err) => console.error("[iva-core] waitUntil error:", err));
    },
  });

  // Collect all channel HTTP routes
  const channelRoutes: Array<{ channelName: string; route: HttpRouteDefinition }> = [];
  for (const [channelName, channel] of app.channels.entries()) {
    for (const r of channel.routes) {
      if (r.transport !== "websocket") channelRoutes.push({ channelName, route: r });
    }
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const base = brokerUrl();
    const url = new URL(req.url ?? "/", base);
    const pathname = url.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    if (scoped && (pathname === "/" || pathname.startsWith("/eve/v1/telegram"))) {
      return sendWebResponse(res, new Response("not found", { status: 404 }));
    }
    if (!scoped && method === "GET" && (pathname === "/" || pathname === "/eve/v1/health")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, runtime: "iva-core", cliSpawnTelemetry: getCliSpawnTelemetry() }));
      return;
    }

    const webReq = await nodeReqToWebRequest(req, base);

    if (scopedAuth && (pathname === "/eve/v1/health" || pathname === "/eve/v1/sandbox/acl")) {
      try {
        const principal = await scopedAuth(webReq);
        if (principal?.authenticator !== "hilbert-sandbox-admin")
          return sendWebResponse(res, new Response("unauthorized", { status: 401 }));
      } catch (error) {
        return sendWebResponse(
          res,
          new Response("invalid credentials", {
            status: error instanceof MixedSandboxHeaders ? 400 : 401,
          }),
        );
      }
      if (pathname === "/eve/v1/sandbox/acl") {
        const ok = replaceSandboxAcl(await webReq.json().catch(() => null));
        return sendWebResponse(res, Response.json({ ok }, { status: ok ? 200 : 400 }));
      }
      const env = process.env;
      return sendWebResponse(
        res,
        Response.json({
          ok: true,
          provider: env.MODEL_PROVIDER ?? "",
          model: env.ANTIGRAVITY_MODEL ?? "",
          sandboxScopedAuth: true,
          hqDryRun: env.HQ_DRY_RUN === "1",
          disableHostTools: env.HILBERT_SANDBOX_DISABLE_HOST_TOOLS === "1",
          disableConnections: env.IVA_DISABLE_CONNECTIONS === "1",
          disableSchedules: env.IVA_DISABLE_SCHEDULES === "1",
          guestStatelessApi: true,
          cliSpawnTelemetry: getCliSpawnTelemetry(),
          telegramWidgets: env.TELEGRAM_WIDGETS ?? "",
        }),
      );
    }

    // 1. In-server Tool Broker endpoints (for ACP/MCP bridge)
    if (pathname.startsWith("/iva/v1/broker/")) {
      const token = extractBearerToken(webReq.headers.get("authorization"));
      const grant = broker.verifyGrant(token);
      if (!grant) {
        await sendWebResponse(res, new Response("unauthorized", { status: 401 }));
        return;
      }
      if (method === "POST" && pathname === "/iva/v1/broker/tools/list") {
        const body = (await webReq.json().catch(() => ({}))) as {
          compact?: boolean;
          excludeNativeHostTools?: boolean;
          excludeConnections?: unknown;
          maxToolNameLength?: unknown;
        };
        const excludeConnections = Array.isArray(body.excludeConnections)
          ? body.excludeConnections.filter((v): v is string => typeof v === "string")
          : undefined;
        const maxToolNameLength =
          typeof body.maxToolNameLength === "number" ? body.maxToolNameLength : undefined;
        const tools = await broker.listTools({
          compact: body.compact ?? true,
          excludeNativeHostTools: body.excludeNativeHostTools ?? true,
          excludeConnections,
          maxToolNameLength,
          grant,
        });
        await sendWebResponse(res, Response.json({ tools }));
        return;
      }
      if (method === "POST" && pathname === "/iva/v1/broker/tools/call") {
        const body = (await webReq.json().catch(() => ({}))) as {
          name?: string;
          arguments?: unknown;
          callId?: string;
        };
        if (!body.name) {
          await sendWebResponse(res, Response.json({ error: "name required" }, { status: 400 }));
          return;
        }
        const result = await broker.executeTool(grant, body.name, body.arguments ?? {}, body.callId);
        await sendWebResponse(res, Response.json(result));
        return;
      }
      await sendWebResponse(res, new Response("not found", { status: 404 }));
      return;
    }

    // 2. Authored channel routes (Telegram webhook, acceptance, cancel, compact, reset)
    if (!scoped)
      for (const { channelName, route } of channelRoutes) {
        if (route.method.toUpperCase() === method && route.path === pathname) {
          const webRes = await route.handler(webReq, makeRouteArgs(channelName));
          await sendWebResponse(res, webRes);
          return;
        }
      }

    // 3. Eve HTTP API routes (/eve/v1/session*)
    if (pathname === "/eve/v1/session" || pathname.startsWith("/eve/v1/session/")) {
      const authResult = await routeAuth(webReq, scopedAuth ?? app.eveChannelAuth);
      if (authResult instanceof Response) {
        await sendWebResponse(res, authResult);
        return;
      }
      const sessionAuth: SessionAuthContext = { initiator: authResult, current: authResult };
      // Explicit input and freeform sends both resume HITL under the parked auth.
      // Leave Telegram questions for the webhook rather than lending its principal to HTTP.
      const rejectsTelegramAnswer = (rec: StoredSessionRecord) => {
        const principal = rec.auth?.current ?? rec.auth?.initiator;
        return principal?.authenticator === "telegram-webhook" &&
          authResult.authenticator !== principal.authenticator &&
          rec.pendingInputs?.some((p) => !p.response);
      };

      const pathId = pathname.split("/")[4];
      if (pathId && scoped) {
        const rec = sessions.get(decodeURIComponent(pathId));
        if (!rec) return sendWebResponse(res, new Response("not found", { status: 404 }));
        if (rec.scopeBinding !== verifiedScopeBinding(sessionAuth))
          return sendWebResponse(res, new Response("forbidden", { status: 403 }));
        if (
          method === "POST" &&
          (pathname.endsWith("/send") || pathname.split("/").length === 5) &&
          rec.pendingInputs?.some((p) => !p.response)
        )
          return sendWebResponse(
            res,
            Response.json({ ok: false, error: "awaiting_input" }, { status: 409 }),
          );
      }

      if (method === "POST" && pathname === "/eve/v1/session") {
        const body = (await webReq.json().catch(() => ({}))) as { message?: string };
        const rec = sessions.create({ channelKind: "http", auth: sessionAuth });
        const turnId = enqueueSessionTurn(rec, body.message ?? "", { auth: sessionAuth });
        await sendWebResponse(
          res,
          Response.json({ sessionId: rec.id, turnId }, { headers: { "x-eve-session-id": rec.id } }),
        );
        return;
      }

      const directSession = /^\/eve\/v1\/session\/([^/]+)$/u.exec(pathname);
      if (directSession && method === "POST") {
        const sessionId = decodeURIComponent(directSession[1]);
        const rec = sessions.get(sessionId);
        if (!rec) {
          await sendWebResponse(res, new Response("not found", { status: 404 }));
          return;
        }
        const body = (await webReq.json().catch(() => ({}))) as {
          message?: string;
          turnPolicy?: "cancel" | "queue" | "steer" | "reject";
        };
        if (rejectsTelegramAnswer(rec))
          return sendWebResponse(res, new Response("forbidden", { status: 403 }));
        const turnId = enqueueSessionTurn(rec, body.message ?? "", {
          auth: sessionAuth,
          turnPolicy: body.turnPolicy,
        });
        await sendWebResponse(
          res,
          Response.json(
            { status: "accepted", sessionId: rec.id, turnId },
            { status: 202, headers: { "x-eve-session-id": rec.id } },
          ),
        );
        return;
      }

      const m =
        /^\/eve\/v1\/session\/([^/]+)\/(send|input|cancel|reset|compact|snapshot|stream)$/u.exec(
          pathname,
        );
      if (m) {
        const sessionId = decodeURIComponent(m[1]);
        const action = m[2];
        if (action === "input" && method === "POST") {
          const rec = sessions.get(sessionId);
          if (!rec) return sendWebResponse(res, new Response("not found", { status: 404 }));
          const body = (await webReq.json().catch(() => null)) as {
            responses?: InputResponse[];
          } | null;
          if (rejectsTelegramAnswer(rec))
            return sendWebResponse(res, new Response("forbidden", { status: 403 }));
          const responses = body?.responses;
          const invalid = () =>
            sendWebResponse(
              res,
              Response.json({ ok: false, error: "invalid_answer" }, { status: 400 }),
            );
          if (!Array.isArray(responses) || !responses.length || filter?.leaks(responses))
            return invalid();
          const seen = new Set<string>();
          let first: PendingInputRequest | undefined;
          for (const answer of responses) {
            if (!answer || typeof answer.requestId !== "string" || seen.has(answer.requestId))
              return invalid();
            seen.add(answer.requestId);
            const pending = rec.pendingInputs?.find(
              (p) => p.requestId === answer.requestId && !p.response,
            );
            if (!pending)
              return sendWebResponse(
                res,
                Response.json({ ok: false, error: "stale_input" }, { status: 409 }),
              );
            if (
              (answer.optionId !== undefined &&
                !pending.options?.some((o) => o.id === answer.optionId)) ||
              (answer.text !== undefined &&
                (typeof answer.text !== "string" || !answer.text.trim())) ||
              (!answer.optionId && !answer.text?.trim()) ||
              (first && pending.batchId !== first.batchId)
            )
              return invalid();
            first ??= pending;
          }
          if (
            rec.pendingInputs?.some(
              (p) => p.batchId === first?.batchId && !p.response && !seen.has(p.requestId),
            )
          )
            return invalid();
          acceptInputResponses(rec, responses);
          return sendWebResponse(
            res,
            Response.json({
              status: "continued",
              sessionId: rec.id,
              turnId: first?.continuationTurnId,
            }),
          );
        }
        if (action === "stream" && method === "GET") {
          const rec = sessions.get(sessionId);
          if (!rec) {
            await sendWebResponse(res, new Response("not found", { status: 404 }));
            return;
          }
          const requested = url.searchParams.get("turnId");
          const afterSeq = Number(url.searchParams.get("afterSeq") ?? 0);
          const matches = (ev: MessageStreamEvent) =>
            requested === null ||
            ("turnId" in ev.data && ev.data.turnId === requested && (ev.seq ?? 0) > afterSeq);
          if (requested !== null) {
            if (!Number.isSafeInteger(afterSeq) || afterSeq < 0)
              return sendWebResponse(res, new Response("invalid afterSeq", { status: 400 }));
            const summary = Object.hasOwn(rec.turnOutcomes, requested)
              ? rec.turnOutcomes[requested]
              : undefined;
            if (summary) {
              res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
              res.end(JSON.stringify(summaryEvent(summary, rec.id)) + "\n");
              return;
            }
            if (!sessions.activeTurnGuards.has(rec.id + ":" + requested))
              return sendWebResponse(res, new Response("unknown turn", { status: 404 }));
          }
          if (requested === null && url.searchParams.get("includeTailIndex") === "1") {
            const payload =
              rec.events.map((e) => JSON.stringify(e)).join("\n") + (rec.events.length ? "\n" : "");
            res.writeHead(200, {
              "content-type": "application/x-ndjson; charset=utf-8",
              "x-eve-stream-version": "25",
              "x-eve-stream-tail-index": String(Math.max(0, rec.events.length - 1)),
            });
            res.end(payload);
            return;
          }
          res.writeHead(200, {
            "content-type": "application/x-ndjson; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          const firstSeq = rec.events[0]?.seq ?? 1;
          if (requested !== null && afterSeq < firstSeq - 1)
            res.write(
              JSON.stringify({
                type: "stream.gap",
                seq: firstSeq - 1,
                data: { turnId: requested, afterSeq, firstSeq },
              }) + "\n",
            );
          for (const ev of rec.events) {
            if (!matches(ev)) continue;
            res.write(`${JSON.stringify(ev)}\n`);
          }
          const isSessionBoundary = (t: string) =>
            t === "session.waiting" || t === "session.completed" || t === "session.failed";
          if (rec.status !== "running" && !sessionQueues.has(rec.id)) {
            res.end();
            return;
          }
          res.flushHeaders();
          await new Promise<void>((resolveStream) => {
            let closed = false;
            const finish = () => {
              if (closed) return;
              closed = true;
              unsub();
              const closers = streamClosers.get(rec.id);
              closers?.delete(finish);
              if (closers?.size === 0) streamClosers.delete(rec.id);
              if (!res.writableEnded) res.end();
              resolveStream();
            };
            let closers = streamClosers.get(rec.id);
            if (!closers) {
              closers = new Set();
              streamClosers.set(rec.id, closers);
            }
            closers.add(finish);
            const unsub = sessions.subscribe(rec.id, (ev) => {
              if (closed || !matches(ev)) return;
              res.write(`${JSON.stringify(ev)}\n`);
              if (
                requested === null
                  ? isSessionBoundary(ev.type)
                  : ["turn.completed", "turn.cancelled", "turn.failed"].includes(ev.type)
              ) {
                finish();
              }
            });
            const pending = sessionQueues.get(rec.id);
            if (pending) {
              void pending.finally(() => {
                if (!closed && rec.status !== "running" && !sessionQueues.has(rec.id)) {
                  finish();
                }
              });
            }
            res.on("close", () => {
              finish();
            });
          });
          return;
        }
        if (action === "snapshot" && method === "GET") {
          const rec = sessions.get(sessionId);
          await sendWebResponse(
            res,
            rec
              ? Response.json({
                  id: rec.id,
                  status: sessionQueues.has(rec.id) ? "running" : rec.status,
                  events: rec.events,
                  eventSeq: rec.eventSeq,
                  activeTurnId: rec.activeTurnId,
                  turnOutcomes: rec.turnOutcomes,
                  pendingInputs: (rec.pendingInputs ?? [])
                    .filter((p) => !p.response)
                    .map(({ requestId, prompt, options }) => ({ requestId, prompt, options })),
                })
              : new Response("not found", { status: 404 }),
          );
          return;
        }
        if (action === "cancel" && method === "POST") {
          const body = (await webReq.json().catch(() => ({}))) as { turnId?: string };
          await sendWebResponse(res, Response.json(sessions.cancelTurn(sessionId, body.turnId)));
          return;
        }
        if (action === "reset" && method === "POST") {
          const resetResult = sessions.reset(sessionId);
          closeSessionStreams(sessionId);
          await sendWebResponse(res, Response.json(resetResult));
          return;
        }
        if (action === "compact" && method === "POST") {
          const result = await compactSessionNow(sessionId);
          await sendWebResponse(
            res,
            Response.json(result, { status: 200 }),
          );
          return;
        }
        if (action === "send" && method === "POST") {
          const rec = sessions.get(sessionId);
          if (!rec) {
            await sendWebResponse(res, new Response("not found", { status: 404 }));
            return;
          }
          const body = (await webReq.json().catch(() => ({}))) as { message?: string };
          if (rejectsTelegramAnswer(rec))
            return sendWebResponse(res, new Response("forbidden", { status: 403 }));
          const turnId = enqueueSessionTurn(rec, body.message ?? "", { auth: sessionAuth });
          await sendWebResponse(
            res,
            Response.json({ sessionId: rec.id, status: "accepted", turnId }),
          );
          return;
        }
      }
    }

    await sendWebResponse(res, new Response("not found", { status: 404 }));
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      console.error("[iva-core] request error:", err);
      if (!res.headersSent) res.writeHead(500);
      res.end("internal error");
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => {
      const addr = server.address();
      if (addr && typeof addr === "object") actualPort = addr.port;
      resumePendingTurns();
      resumePendingInputs();
      resolveListen();
    });
  });

  // Start schedules via croner (skip during update health probes)
  const jobs: Cron[] = [];
  if (!process.env.IVA_HEALTH_PROBE && process.env.IVA_DISABLE_SCHEDULES !== "1") {
    for (const sched of app.schedules) {
      const job = new Cron(sched.cron, () => {
        try {
          void sched.run({
            waitUntil: (p) => {
              void p.catch((e) => console.error("[iva-core] schedule waitUntil error:", e));
            },
          });
        } catch (err) {
          console.error("[iva-core] schedule run error:", err);
        }
      });
      jobs.push(job);
    }
  }

  const close = async () => {
    for (const job of jobs) job.stop();
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
  };

  return { server, port: actualPort, host, broker, sessions, app, close };
}
