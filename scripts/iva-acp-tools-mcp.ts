// Local stdio MCP server exposing Iva's tools to official `agy acp` via `mcpServers`,
// plus a helper to assemble ACP `mcpServers` entries for `iva-tools` and trusted plugins.
import "./lib/ts-esm-hooks.ts";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  IVA_TOOLS_SERVER_NAME,
  createBrokerToolsDispatcher,
  pumpStdio,
  type IvaToolsDispatcher,
  type McpToolDefinition,
  type McpToolResult,
} from "./iva-broker-stdio.ts";
export * from "./iva-broker-stdio.ts";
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
import { isRecord } from "../packages/guards/index.ts";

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
};

export type IvaToolsDispatcherOptions = {
  readonly chatId?: string;
  readonly threadId?: string;
  readonly botId?: string;
};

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
      readonly current: {
        readonly authenticator: string;
        readonly attributes: Readonly<Record<string, unknown>>;
      } | null;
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

// agy acp 1.5.x packs MCP tools across all servers smallest-first into a ~62KB eager
// schema budget. Keep every Iva tool compact (with exact parameter names/types/enums
// intact) so core tools never get evicted alongside large plugin catalogs.
const COMPACT_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  memory_search:
    "Search Iva Vault cards and summaries (put spelling variants in one query; set history=true for past facts).",
  write_card: "Update Vault Card (fact, truth, merge).",
  remind:
    "Manage reminders: add (content text|task, text, at or cron), list, remove (id).",
  schedule:
    "Manage scheduled jobs: add, move, remove, list, run_now (text|task or command, at or cron).",
  send_file:
    "Send a file or image from Vault or tmp to the current Telegram chat (optional caption, as='document').",
  web_search: "Search the web (query, optional count 1..10).",
};

const COMPACT_STRIP_SCHEMA_KEYS = new Set([
  "$schema",
  "description",
  "pattern",
  "format",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "additionalProperties",
]);

function compactSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(compactSchemaNode);
  if (!isRecord(node)) return node;
  if (Array.isArray(node.anyOf) && node.anyOf.length === 2) {
    const a = compactSchemaNode(node.anyOf[0]);
    const b = compactSchemaNode(node.anyOf[1]);
    const isPureNull = (v: unknown): boolean =>
      isRecord(v) && v.type === "null" && Object.keys(v).length === 1;
    const nonNull = isPureNull(a) ? b : isPureNull(b) ? a : null;
    if (isRecord(nonNull) && typeof nonNull.type === "string") {
      return { ...nonNull, type: [nonNull.type, "null"] };
    }
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (COMPACT_STRIP_SCHEMA_KEYS.has(key)) continue;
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

function buildTurnContext(
  options: IvaToolsDispatcherOptions,
  signal?: AbortSignal,
): ToolTurnContext {
  const chatId = (options.chatId ?? process.env.IVA_CHAT_ID ?? "").trim();
  const threadId = (options.threadId ?? process.env.IVA_THREAD_ID ?? "").trim();
  const botId = (options.botId ?? process.env.IVA_BOT_ID ?? "").trim();
  const abortSignal = signal ?? new AbortController().signal;

  if (!chatId) {
    return {
      abortSignal,
      session: { auth: { initiator: null, current: null } },
    };
  }

  const attributes: Record<string, unknown> = { chat_id: chatId };
  if (threadId) attributes.message_thread_id = threadId;
  if (botId) attributes.bot_id = botId;
  return {
    abortSignal,
    session: {
      auth: {
        initiator: null,
        current: { authenticator: "telegram-webhook", attributes },
      },
    },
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

function serializeToolOutput(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value ?? null);
}

/**
 * Create a dispatcher that exposes Iva's real tool implementations over MCP.
 * Tools are loaded lazily on first use so `server/discover` and `initialize`
 * respond immediately with zero startup lag.
 */
export function createIvaToolsDispatcher(
  options: IvaToolsDispatcherOptions = {},
): IvaToolsDispatcher {
  return {
    async listTools(): Promise<readonly McpToolDefinition[]> {
      const tools = await getRealIvaTools();
      return [...tools.values()].map((tool) => ({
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
      if (!tool) {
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

      try {
        const ctx = buildTurnContext(options, signal);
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
 */
export function loadIvaDotEnv(
  rootDir: string,
  targetEnv: NodeJS.ProcessEnv = process.env,
): number {
  const envFile = join(rootDir, ".env");
  let raw: string;
  try {
    raw = readFileSync(envFile, "utf8");
  } catch {
    return 0;
  }
  const parsed = parseEnv(raw);
  let loaded = 0;
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") continue;
    if (targetEnv[key] !== undefined) continue;
    targetEnv[key] = value;
    loaded += 1;
  }
  return loaded;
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

  const specs: AcpMcpServerSpec[] = [];
  const usedNames = new Set<string>();

  if (existsSync(scriptPath)) {
    const ivaEnv: AcpMcpEnvVar[] = [
      { name: "IVA_ROOT", value: ivaRoot },
      { name: "ASSISTANT_DATA_DIR", value: dataDir },
      { name: "ASSISTANT_VAULT_DIR", value: vaultDir },
    ];
    const chatId = options.chatId?.trim();
    if (chatId) ivaEnv.push({ name: "IVA_CHAT_ID", value: chatId });
    const threadId = options.threadId?.trim();
    if (threadId) ivaEnv.push({ name: "IVA_THREAD_ID", value: threadId });
    const botId = options.botId?.trim();
    if (botId) ivaEnv.push({ name: "IVA_BOT_ID", value: botId });

    specs.push({
      name: IVA_TOOLS_SERVER_NAME,
      command: nodePath,
      args: [scriptPath],
      env: ivaEnv,
    });
    usedNames.add(IVA_TOOLS_SERVER_NAME);
  }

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
  loadIvaDotEnv(ivaRoot, process.env);
  // agy acp launches MCP servers with cwd set to the session workspace (usually the Vault),
  // so relative ASSISTANT_VAULT_DIR / ASSISTANT_DATA_DIR values from .env must resolve
  // against IVA_ROOT rather than process.cwd() (otherwise "vault" becomes "vault/vault").
  for (const key of ["ASSISTANT_VAULT_DIR", "ASSISTANT_DATA_DIR"] as const) {
    const val = process.env[key]?.trim();
    if (val && !isAbsolute(val)) {
      process.env[key] = resolve(ivaRoot, val);
    }
  }

  const brokerUrl = process.env.IVA_BROKER_URL?.trim();
  const brokerToken = process.env.IVA_BROKER_TOKEN?.trim();
  const excludeConnections = (process.env.IVA_BROKER_EXCLUDE_CONNECTIONS ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (
    (process.env.IVA_LANDLOCK_SANDBOX === "1" ||
      process.env.HILBERT_ENABLED === "1") &&
    (!brokerUrl || !brokerToken)
  )
    throw new Error("Missing turn grant");
  const dispatcher =
    brokerUrl && brokerToken
      ? createBrokerToolsDispatcher(brokerUrl, brokerToken, fetch, {
          excludeConnections,
        })
      : createIvaToolsDispatcher();
  await pumpStdio(dispatcher);
}

if (isExecutedAsMain(import.meta.url)) {
  await runStdioServer();
}
