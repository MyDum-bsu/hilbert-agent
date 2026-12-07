// Local stdio MCP server exposing Iva's tools to official `agy acp` via `mcpServers`,
// plus a helper to assemble ACP `mcpServers` entries for `iva-tools` and trusted plugins.
import "./lib/ts-esm-hooks.ts";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { resolveDataDir } from "@iva/data-dir";
import { resolveVaultDir } from "@iva/vault-dir";
import { readPluginEnv } from "#lib/plugin-config.ts";
import { expandPluginPlaceholders, readPlugin } from "#lib/plugin-reader.ts";
import {
  pluginDataDir,
  pluginMode,
  pluginRoot,
  readPluginsStateSafe,
  SAFE_PLUGIN_PART,
} from "#lib/plugin-store.ts";
import { resolveScopeVaultDir } from "../agent/lib/access-registry.ts";
import {
  extractOwnerPathsFromRecord,
  FORBIDDEN_CHILD_CREDENTIAL_ENV_KEYS,
  isSafePublicProxyTokenFile,
  scrubChildCredentialEnv,
} from "../agent/lib/owner-token-guard.ts";
import { allowedTelegramUsers } from "../agent/lib/telegram-allowlist.ts";
import { toolRole, type ToolActor, type ToolAttributes } from "../agent/lib/tool-scope.ts";
import { isRecord } from "../packages/guards/index.ts";

export const IVA_TOOLS_SERVER_NAME = "iva-tools";
export const IVA_TOOLS_SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const ALWAYS_SKIPPED_PLUGINS = new Set<string>(["antigravity"]);

const THIS_SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_IVA_ROOT = resolve(dirname(THIS_SCRIPT_PATH), "..");

export type AcpMcpEnvVar = {
  readonly name: string;
  readonly value: string;
};

export type AcpMcpServerSpec = {
  readonly name: string;
  readonly command: string;
  readonly args: string[];
  readonly env: AcpMcpEnvVar[];
};

export type BuildAcpMcpServerSpecsOptions = {
  readonly ivaRoot?: string;
  readonly dataDir?: string;
  readonly vaultDir?: string;
  readonly chatId?: string;
  readonly threadId?: string;
  readonly botId?: string;
  readonly scriptPath?: string;
  readonly nodePath?: string;
  readonly skipPlugins?: readonly string[];
  readonly attributes?: ToolAttributes;
};

export type McpToolDefinition = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
};

export type McpTextContent = {
  readonly type: "text";
  readonly text: string;
};

export type McpToolResult = {
  readonly content: readonly McpTextContent[];
  readonly isError?: boolean;
};

export type JsonRpcId = string | number | null;

export type JsonRpcSuccessResponse = {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result: unknown;
};

export type JsonRpcErrorResponse = {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly error: {
    readonly code: number;
    readonly message: string;
  };
};

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export type IvaToolsDispatcher = {
  listTools(): Promise<readonly McpToolDefinition[]>;
  callTool(
    name: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<McpToolResult>;
};

const turnEnvironment = {
  iva_role: "IVA_SCOPE_ROLE", iva_scope_id: "IVA_SCOPE_ID", iva_scope_vault: "IVA_SCOPE_VAULT",
  user_id: "IVA_USER_ID", chat_id: "IVA_CHAT_ID", message_thread_id: "IVA_THREAD_ID", bot_id: "IVA_BOT_ID",
} as const;

// Older stdio launchers passed only the authenticated destination chat. A
// positive private chat ID is its user's ID; only installation owners qualify.
function legacyOwnerAttributes(
  env: NodeJS.ProcessEnv, root: string, vault: string, chatId?: string,
  threadId?: string, botId?: string,
): ToolAttributes | undefined {
  if (!chatId || !/^[1-9]\d*$/u.test(chatId)) return undefined;
  if (env.IVA_CHAT_ID !== undefined && env.IVA_CHAT_ID !== chatId) return undefined;
  // Never retry a partial modern launch as a legacy owner launch.
  if ([env.IVA_SCOPE_ROLE, env.IVA_SCOPE_ID, env.IVA_SCOPE_VAULT, env.IVA_USER_ID,
    env.IVA_REMINDER_REQUESTED].some(value => value !== undefined)) return undefined;
  const config = { ...env };
  if (config.TELEGRAM_ALLOWED_USER_IDS === undefined) loadIvaDotEnv(root, config);
  if (!allowedTelegramUsers(config).has(chatId)) return undefined;
  return { iva_role: "owner", iva_scope_id: "owner", iva_scope_vault: vault,
    chat_type: "private", user_id: chatId, chat_id: chatId, message_thread_id: threadId, bot_id: botId };
}

function bridgeActor(env: NodeJS.ProcessEnv): ToolActor {
  const attributes: Record<string, unknown> = Object.fromEntries(
    Object.entries(turnEnvironment).map(([attr, key]) => [attr, env[key]]),
  );
  if (attributes.iva_role === undefined && env.IVA_CHAT_ID) {
    const root = resolve(env.IVA_ROOT || DEFAULT_IVA_ROOT);
    Object.assign(attributes, legacyOwnerAttributes(env, root, resolveVaultDir(root, env.ASSISTANT_VAULT_DIR),
      env.IVA_CHAT_ID, env.IVA_THREAD_ID, env.IVA_BOT_ID));
  }
  attributes.chat_type = attributes.iva_role === "group" ? "group" : "private";
  if (env.IVA_REMINDER_REQUESTED === "1") attributes.iva_reminder_requested = "true";
  return { authenticator: "telegram-webhook", attributes };
}

type StandardIssue = {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
};

type StandardValidationResult =
  | { readonly value: unknown; readonly issues?: undefined }
  | { readonly issues: readonly StandardIssue[] };

type StandardToolSchema = {
  readonly "~standard": {
    readonly validate: (
      value: unknown,
    ) => StandardValidationResult | Promise<StandardValidationResult>;
    readonly jsonSchema?: {
      readonly input: (options: {
        readonly target: "draft-2020-12";
      }) => Record<string, unknown>;
    };
  };
};

type ToolTurnContext = {
  readonly abortSignal: AbortSignal;
  readonly session: {
    readonly auth: {
      readonly initiator: null;
      readonly current: ToolActor;
    };
  };
};

type LoadedTool = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly validate: (
    value: unknown,
  ) => StandardValidationResult | Promise<StandardValidationResult>;
  readonly run: (input: unknown, ctx: ToolTurnContext) => Promise<unknown>;
};

// agy acp 1.5.x marks MCP tools whose serialized JSON definition exceeds ~1000 bytes
// as lazy (requiring an extra file read before invocation). Keep every Iva tool compact
// with exact parameter names/types/enums intact so all 6 load eagerly on turn 1.
const COMPACT_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  memory_search:
    "Search Iva Vault cards and summaries (put spelling variants in one query; set history=true for past facts).",
  write_card:
    "Write or update a Vault Card: fact (add fact), truth (replace Compiled Truth with reason), merge (only with confirmed_by_owner=true).",
  remind:
    "Manage reminders: add (content text|task, text, at or cron), list, remove (id).",
  schedule:
    "Manage scheduled jobs: add, move, remove, list, run_now (content text|task or command, at or cron).",
  send_file:
    "Send a file or image from Vault or tmp to the current Telegram chat (optional caption, as='document').",
  web_search: "Search the web (query, optional count 1..10).",
};

function compactSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(compactSchemaNode);
  if (!isRecord(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "$schema" || key === "description") continue;
    out[key] = compactSchemaNode(value);
  }
  return out;
}

function compactMcpSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return compactSchemaNode(schema) as Record<string, unknown>;
}

function compactDescription(name: string, fallback: string): string {
  return COMPACT_TOOL_DESCRIPTIONS[name] ?? fallback.slice(0, 180);
}

function isStandardToolSchema(value: unknown): value is StandardToolSchema {
  if (!isRecord(value)) return false;
  const std = value["~standard"];
  return isRecord(std) && typeof std.validate === "function";
}

function adaptEveTool<TInput, TContext>(
  name: string,
  tool: {
    readonly description?: string;
    readonly inputSchema: unknown;
    readonly execute: (input: TInput, ctx: TContext) => unknown;
  },
): LoadedTool {
  if (isStandardToolSchema(tool.inputSchema)) {
    const std = tool.inputSchema["~standard"];
    const rawSchema = std.jsonSchema
      ? std.jsonSchema.input({ target: "draft-2020-12" })
      : { type: "object", properties: {} };
    return {
      name,
      description: compactDescription(name, tool.description ?? ""),
      inputSchema: compactMcpSchema(rawSchema),
      validate: (value) => std.validate(value),
      run: async (input, ctx) =>
        await tool.execute(input as TInput, ctx as unknown as TContext),
    };
  }
  const fallbackSchema = isRecord(tool.inputSchema)
    ? compactMcpSchema(tool.inputSchema)
    : { type: "object", properties: {} };
  return {
    name,
    description: compactDescription(name, tool.description ?? ""),
    inputSchema: fallbackSchema,
    validate: (value) => ({ value }),
    run: async (input, ctx) =>
      await tool.execute(input as TInput, ctx as unknown as TContext),
  };
}

let cachedToolsPromise: Promise<ReadonlyMap<string, LoadedTool>> | null = null;

async function loadRealIvaTools(): Promise<ReadonlyMap<string, LoadedTool>> {
  const [
    memorySearchMod,
    writeCardMod,
    remindMod,
    scheduleMod,
    sendFileMod,
    webSearchMod,
  ] = await Promise.all([
    import("../agent/tools/memory_search.ts"),
    import("../agent/tools/write_card.ts"),
    import("../agent/tools/remind.ts"),
    import("../agent/tools/schedule.ts"),
    import("../agent/tools/send_file.ts"),
    import("../agent/tools/web_search.ts"),
  ]);

  const loaded: LoadedTool[] = [
    adaptEveTool("memory_search", memorySearchMod.default),
    adaptEveTool("write_card", writeCardMod.default),
    adaptEveTool("remind", remindMod.default),
    adaptEveTool("schedule", scheduleMod.default),
    adaptEveTool("send_file", sendFileMod.default),
    adaptEveTool("web_search", webSearchMod.default),
  ];
  return new Map(loaded.map((tool) => [tool.name, tool]));
}

function getRealIvaTools(): Promise<ReadonlyMap<string, LoadedTool>> {
  if (cachedToolsPromise === null) {
    cachedToolsPromise = loadRealIvaTools().catch((error: unknown) => {
      cachedToolsPromise = null;
      throw error;
    });
  }
  return cachedToolsPromise;
}

function formatIssuePath(path: StandardIssue["path"]): string {
  if (!path || path.length === 0) return "";
  return path
    .map((segment) =>
      typeof segment === "object" && segment !== null && "key" in segment
        ? String(segment.key)
        : String(segment),
    )
    .join(".");
}

function formatValidationIssues(
  toolName: string,
  issues: readonly StandardIssue[],
): string {
  const lines = issues.map((issue) => {
    const path = formatIssuePath(issue.path);
    return path ? `${path}: ${issue.message}` : issue.message;
  });
  return `Invalid arguments for ${toolName}: ${lines.join("; ")}`;
}

function guestReminder(tool: LoadedTool): McpToolDefinition {
  const properties = tool.inputSchema.properties;
  return {
    name: tool.name,
    description: "Manage your personal text reminders: add, list, remove.",
    inputSchema: { ...tool.inputSchema, properties: {
      ...(isRecord(properties) ? properties : {}), content: { type: "string", enum: ["text"] },
    } },
  };
}

function isToolErrorResult(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.ok === false) return true;
  if (
    typeof value.error === "string" &&
    value.error.length > 0 &&
    value.ok !== true
  ) {
    return true;
  }
  return false;
}

function usesToolRelay(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.IVA_TOOL_RELAY_URL !== undefined ||
    env.IVA_TOOL_RELAY_TOKEN !== undefined
  );
}

function isMcpToolResult(value: unknown): value is McpToolResult {
  return (
    isRecord(value) &&
    Object.keys(value).every((k) => k === "content" || k === "isError") &&
    Array.isArray(value.content) &&
    value.content.length > 0 &&
    value.content.every(
      (item) =>
        isRecord(item) &&
        Object.keys(item).length === 2 &&
        item.type === "text" &&
        typeof item.text === "string",
    ) &&
    (value.isError === undefined || typeof value.isError === "boolean")
  );
}

async function relayIvaToolCall(
  name: string,
  args: unknown,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<McpToolResult> {
  const url = env.IVA_TOOL_RELAY_URL ?? "";
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/call$/u.exec(url)?.[1];
  const token = env.IVA_TOOL_RELAY_TOKEN ?? "";
  const unavailable = (): McpToolResult => ({
    content: [{ type: "text", text: JSON.stringify({ ok: false, error: "Tool relay unavailable" }) }],
    isError: true,
  });
  if (!port || Number(port) > 65535 || !/^[0-9a-f]{64}$/u.test(token)) {
    return unavailable();
  }
  try {
    const timeout = AbortSignal.timeout(120_000);
    const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name, arguments: args }),
      redirect: "error",
      signal: combinedSignal,
    });
    if (!response.ok || response.redirected || !response.body) {
      await response.body?.cancel();
      return unavailable();
    }
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > 64 * 1024) return unavailable();
      chunks.push(chunk);
    }
    const result: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return isMcpToolResult(result) ? result : unavailable();
  } catch {
    return unavailable();
  }
}

function serializeToolOutput(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value ?? null);
}

/**
 * Create a dispatcher that exposes Iva's real tool implementations over MCP.
 * Tools are loaded lazily on first use so `server/discover` and `initialize`
 * respond immediately with zero startup lag.
 */
export function createIvaToolsDispatcher(): IvaToolsDispatcher {
  return dispatcherFor(bridgeActor(process.env));
}


function scopedMemoryVault(actor: ToolActor, role: ReturnType<typeof toolRole>): string | null {
  if (role !== "guest_dm" && role !== "group") return null;
  const scopeVault = actor.attributes?.iva_scope_vault;
  if (typeof scopeVault !== "string" || !scopeVault || !isAbsolute(scopeVault)) return null;
  let configuredVault: string;
  try {
    configuredVault = resolveVaultDir(process.cwd());
  } catch {
    return null;
  }
  if (resolve(configuredVault) !== resolve(scopeVault)) return null;
  try {
    if (!statSync(scopeVault).isDirectory()) return null;
  } catch {
    return null;
  }
  return scopeVault;
}

function scopedMemoryAccess(actor: ToolActor, role: ReturnType<typeof toolRole>): string | null {
  const scopeVault = scopedMemoryVault(actor, role);
  // memory_search honors ASSISTANT_GRAPH_PATH as a process-wide override. A
  // scoped turn must never inherit that owner/global locator; once the vault
  // itself is pinned and verified, drop the override so only the default graph
  // inside scopeVault can be read.
  if (scopeVault !== null) delete process.env.ASSISTANT_GRAPH_PATH;
  return scopeVault;
}

function dispatcherFor(actor: ToolActor): IvaToolsDispatcher {
  const role = toolRole(actor);
  const scoped = role === "guest_dm" || role === "group";
  const memoryAllowed = () => scoped && scopedMemoryAccess(actor, role) !== null;
  const allowed = (name: string) =>
    role === "owner" ||
    (memoryAllowed() && name === "memory_search") ||
    (role === "guest_dm" && name === "remind");
  const advertised = (name: string) =>
    allowed(name) &&
    (name !== "remind" || role !== "guest_dm" || process.env.IVA_REMINDER_REQUESTED === "1");
  return {
    async listTools(): Promise<readonly McpToolDefinition[]> {
      const tools = await getRealIvaTools();
      return [...tools.values()].filter((tool) => advertised(tool.name)).map((tool) => role === "guest_dm" && tool.name === "remind" ? guestReminder(tool) : ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }));
    },

    async callTool(
      name: string,
      args: unknown,
      signal?: AbortSignal,
    ): Promise<McpToolResult> {
      const tools = await getRealIvaTools();
      const tool = tools.get(name);
      if (name === "memory_search" && scoped && !memoryAllowed()) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: false, error: "scope_vault_mismatch" }) }],
          isError: true,
        };
      }
      if (!tool || !allowed(name)) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: false,
                error: `Unknown tool: ${name}`,
              }),
            },
          ],
          isError: true,
        };
      }

      const rawInput = args === undefined || args === null ? {} : args;
      const validated = await tool.validate(rawInput);
      if (validated.issues !== undefined) {
        return {
          content: [
            {
              type: "text",
              text: formatValidationIssues(name, validated.issues),
            },
          ],
          isError: true,
        };
      }

      if (name === "send_file" && usesToolRelay(process.env)) {
        return await relayIvaToolCall(name, validated.value, process.env, signal);
      }

      try {
        const ctx: ToolTurnContext = { abortSignal: signal ?? new AbortController().signal, session: { auth: { initiator: null, current: actor } } };
        const result = await tool.run(validated.value, ctx);
        const text = serializeToolOutput(result);
        return isToolErrorResult(result)
          ? { content: [{ type: "text", text }], isError: true }
          : { content: [{ type: "text", text }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: message }),
            },
          ],
          isError: true,
        };
      }
    },
  };
}

/**
 * Load `rootDir/.env` into `targetEnv` using Node's built-in `parseEnv`.
 * Only populates keys not already present in `targetEnv` so explicit overrides
 * passed via ACP `mcpServers.env` always win, while keeping secrets out of ACP JSON-RPC.
 * Owner radar token locators and `CREDENTIALS_DIRECTORY` are strictly parent-only and are
 * never loaded or retained here; any `SECOND_BRAIN_PROXY_TOKEN_FILE` aliasing `owner.token`
 * is rejected fail-closed.
 */
export function loadIvaDotEnv(
  rootDir: string,
  targetEnv: NodeJS.ProcessEnv = process.env,
): number {
  const discovered = scrubChildCredentialEnv(targetEnv);
  const envFile = targetEnv.IVA_ENV_FILE?.trim() || join(rootDir, ".env");
  let raw: string;
  try {
    raw = readFileSync(envFile, "utf8");
  } catch {
    return 0;
  }
  const parsed = parseEnv(raw);
  const ownerPaths = [...discovered, ...extractOwnerPathsFromRecord(parsed)];
  let loaded = 0;
  for (const [key, value] of Object.entries(parsed)) {
    if (FORBIDDEN_CHILD_CREDENTIAL_ENV_KEYS.has(key)) continue;
    if (/^IVA_(?:FACTORY|MEDIA|TOOL)_RELAY_.*$/u.test(key)) continue;
    if (typeof value !== "string") continue;
    if (targetEnv[key] !== undefined) continue;
    if (
      key === "SECOND_BRAIN_PROXY_TOKEN_FILE" &&
      !isSafePublicProxyTokenFile(value, targetEnv, {
        requireResolvable: false,
        extraOwnerPaths: ownerPaths,
      })
    ) {
      continue;
    }
    targetEnv[key] = value;
    loaded += 1;
  }
  scrubChildCredentialEnv(targetEnv, ownerPaths);
  return loaded;
}

function extractId(msg: Record<string, unknown>): {
  readonly hasId: boolean;
  readonly id: JsonRpcId;
} {
  if (
    !Object.prototype.hasOwnProperty.call(msg, "id") ||
    msg.id === undefined
  ) {
    return { hasId: false, id: null };
  }
  const raw = msg.id;
  if (typeof raw === "string" || typeof raw === "number" || raw === null) {
    return { hasId: true, id: raw };
  }
  return { hasId: true, id: null };
}

/**
 * Handle one newline-delimited JSON-RPC 2.0 message from `agy acp` / MCP client.
 * Returns a JSON-RPC response object for requests, or `null` for notifications and blank lines.
 */
export async function handleMcpLine(
  line: string,
  dispatcher: IvaToolsDispatcher,
): Promise<JsonRpcResponse | null> {
  const trimmed = line.trim();
  if (!trimmed) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    };
  }

  if (!isRecord(parsed)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  const { hasId, id } = extractId(parsed);
  if (typeof parsed.method !== "string" || parsed.method.length === 0) {
    if (!hasId) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  // Notifications have no `id`: never reply (including `notifications/initialized`,
  // `notifications/roots/list_changed`, `notifications/cancelled`, etc.).
  if (!hasId) return null;

  const method = parsed.method;
  const params = isRecord(parsed.params) ? parsed.params : {};

  switch (method) {
    case "server/discover":
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };

    case "initialize": {
      const requestedVersion =
        typeof params.protocolVersion === "string" &&
        params.protocolVersion.trim().length > 0
          ? params.protocolVersion.trim()
          : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: IVA_TOOLS_SERVER_NAME,
            version: IVA_TOOLS_SERVER_VERSION,
          },
        },
      };
    }

    case "tools/list": {
      const tools = await dispatcher.listTools();
      return { jsonrpc: "2.0", id, result: { tools } };
    }

    case "tools/call": {
      if (typeof params.name !== "string" || params.name.length === 0) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: "Invalid params: tools/call requires params.name",
          },
        };
      }
      const result = await dispatcher.callTool(params.name, params.arguments);
      return { jsonrpc: "2.0", id, result };
    }

    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
  }
}

function toEnvArray(envMap: Readonly<Record<string, string>>): AcpMcpEnvVar[] {
  return Object.keys(envMap)
    .sort()
    .map((name) => ({ name, value: envMap[name] }));
}

function resolveDefaultScriptPath(ivaRoot: string | undefined): string {
  if (ivaRoot) {
    const candidate = join(ivaRoot, "scripts", "iva-acp-tools-mcp.ts");
    if (existsSync(candidate)) return candidate;
  }
  return THIS_SCRIPT_PATH;
}

/**
 * Build ACP `session/new` `mcpServers` entries for `iva-tools` and all enabled & trusted
 * Iva plugins declaring `stdio` MCP servers.
 *
 * Security: `iva-tools` receives only non-secret locator variables (`IVA_ROOT`,
 * `ASSISTANT_DATA_DIR`, `ASSISTANT_VAULT_DIR`, optional `IVA_CHAT_ID` / `IVA_THREAD_ID` /
 * `IVA_BOT_ID`) and reads `IVA_ROOT/.env` locally from disk so tokens never appear in
 * ACP JSON-RPC traffic. The `"antigravity"` plugin is always skipped to avoid recursion.
 */
export async function buildAcpMcpServerSpecs(
  options: BuildAcpMcpServerSpecsOptions = {},
): Promise<AcpMcpServerSpec[]> {
  const ivaRoot = resolve(options.ivaRoot ?? DEFAULT_IVA_ROOT);
  const dataDir =
    options.dataDir !== undefined
      ? resolve(ivaRoot, options.dataDir)
      : resolveDataDir(ivaRoot);
  const vaultDir =
    options.vaultDir !== undefined
      ? resolve(ivaRoot, options.vaultDir)
      : resolveVaultDir(ivaRoot);
  const nodePath = options.nodePath ?? process.execPath;
  const scriptPath =
    options.scriptPath !== undefined
      ? options.scriptPath
      : resolveDefaultScriptPath(options.ivaRoot);

  const attrs = options.attributes ?? legacyOwnerAttributes(process.env, ivaRoot, vaultDir,
    options.chatId, options.threadId, options.botId);
  if (options.chatId !== undefined && attrs?.chat_id !== options.chatId) return [];
  const role = toolRole({ authenticator: "telegram-webhook", attributes: attrs });
  if (!role || !attrs || typeof attrs.iva_scope_id !== "string") return [];
  const scopedVault = resolveScopeVaultDir(vaultDir, attrs.iva_scope_id);
  if (scopedVault !== attrs.iva_scope_vault) return [];

  const specs: AcpMcpServerSpec[] = [];
  const usedNames = new Set<string>();

  if (existsSync(scriptPath)) {
    const ivaEnv: AcpMcpEnvVar[] = [
      { name: "IVA_ROOT", value: ivaRoot },
      { name: "ASSISTANT_DATA_DIR", value: dataDir },
      { name: "ASSISTANT_VAULT_DIR", value: scopedVault },
    ];
    for (const [attr, name] of Object.entries(turnEnvironment)) {
      const value = attrs[attr];
      if (typeof value === "string" && value) ivaEnv.push({ name, value });
    }
    // Explicitly mask inherited grants, including when this launch lacks consent.
    ivaEnv.push({ name: "IVA_REMINDER_REQUESTED", value: role === "guest_dm" && attrs.iva_reminder_requested === "true" ? "1" : "0" });
    for (const name of ["SECOND_BRAIN_PROXY_URL", "SECOND_BRAIN_PROXY_TOKEN_FILE", "GUEST_IMAGE_DAILY_CAP"]) {
      const value = process.env[name];
      if (!value) continue;
      if (
        name === "SECOND_BRAIN_PROXY_TOKEN_FILE" &&
        !isSafePublicProxyTokenFile(value, process.env, { requireResolvable: false })
      ) {
        continue;
      }
      ivaEnv.push({ name, value });
    }

    specs.push({
      name: IVA_TOOLS_SERVER_NAME,
      command: nodePath,
      args: [scriptPath],
      env: ivaEnv,
    });
    usedNames.add(IVA_TOOLS_SERVER_NAME);
  }

  if (role !== "owner") return specs;
  const { state, damaged } = await readPluginsStateSafe(dataDir);
  if (damaged || state.plugins.length === 0) return specs;

  const skipped = new Set<string>(ALWAYS_SKIPPED_PLUGINS);
  for (const name of options.skipPlugins ?? []) skipped.add(name);

  for (const entry of state.plugins) {
    if (skipped.has(entry.name)) continue;
    if (pluginMode(entry) !== "full") continue;

    const root = pluginRoot(dataDir, entry.name);
    const data = pluginDataDir(dataDir, entry.name);
    const report = await readPlugin(root);
    if (!report.manifest) continue;

    const paths = { root, data };
    const expand = (value: string): string =>
      expandPluginPlaceholders(value, paths);
    const fromEnvFile = readPluginEnv(entry.name, dataDir);

    for (const serverName of Object.keys(report.mcp).sort()) {
      const server = report.mcp[serverName];
      if (!server || server.type !== "stdio") continue;
      if (!SAFE_PLUGIN_PART.test(serverName)) continue;

      const acpName =
        serverName === entry.name ? entry.name : `${entry.name}-${serverName}`;
      if (usedNames.has(acpName)) continue;

      const command = server.command.startsWith("./")
        ? join(root, server.command.slice(2))
        : expand(server.command);
      const args = (server.args ?? []).map(expand);

      // Precedence matches services/mcp-proxy/proxy.ts: plugin `.env`, then declared
      // `mcp.json` env, then client-owned PLUGIN_ROOT / PLUGIN_DATA.
      const mergedEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(fromEnvFile)) {
        mergedEnv[key] = value;
      }
      for (const [key, value] of Object.entries(server.env ?? {})) {
        mergedEnv[key] = expand(value);
      }
      mergedEnv.PLUGIN_ROOT = root;
      mergedEnv.PLUGIN_DATA = data;
      scrubChildCredentialEnv(mergedEnv);

      specs.push({
        name: acpName,
        command,
        args,
        env: toEnvArray(mergedEnv),
      });
      usedNames.add(acpName);
    }
  }

  return specs;
}

function isExecutedAsMain(moduleUrl: string): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  if (moduleUrl === pathToFileURL(invoked).href) return true;
  const real = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  return real(invoked) === real(fileURLToPath(moduleUrl));
}

export async function runStdioServer(): Promise<void> {
  // Keep stdout strictly reserved for newline-delimited JSON-RPC 2.0 frames.
  console.log = (...args: unknown[]) => console.error(...args);
  console.info = (...args: unknown[]) => console.error(...args);
  console.debug = (...args: unknown[]) => console.error(...args);

  const ivaRoot = resolve(process.env.IVA_ROOT?.trim() || DEFAULT_IVA_ROOT);
  scrubChildCredentialEnv(process.env);
  // Snapshot launch authority before reading configuration; .env is not a turn credential.
  const actor = bridgeActor(process.env);
  const dispatcher = dispatcherFor(actor);
  if (toolRole(actor) === "owner") loadIvaDotEnv(ivaRoot, process.env);
  // agy acp launches MCP servers with cwd set to the session workspace (usually the Vault),
  // so relative ASSISTANT_VAULT_DIR / ASSISTANT_DATA_DIR values from .env must resolve
  // against IVA_ROOT rather than process.cwd() (otherwise "vault" becomes "vault/vault").
  for (const key of ["ASSISTANT_VAULT_DIR", "ASSISTANT_DATA_DIR"] as const) {
    const val = process.env[key]?.trim();
    if (val && !isAbsolute(val)) {
      process.env[key] = resolve(ivaRoot, val);
    }
  }

  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const response = await handleMcpLine(line, dispatcher);
    if (response !== null) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  }
}

if (isExecutedAsMain(import.meta.url)) {
  await runStdioServer();
}
