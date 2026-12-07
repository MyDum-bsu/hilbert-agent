// Модель вендора antigravity: Iva запускает официальный немодифицированный `agy acp`
// по stdio JSON-RPC 2.0 (ACP v1) и реализует LanguageModelV4 без перехвата HTTP и
// без извлечения OAuth-токенов (Google Antigravity Terms, clause 6).
//
// Инварианты жизненного цикла сессии (specs/AcpSessionLifecycle.tla):
//   1. SingleActiveTurn — вызовы с общим logical sessionId сериализуются через
//      асинхронную очередь замков и никогда не накладываются на одну ACP-сессию.
//   2. Durable session mapping — для интерактивных ходов пара
//      `eveSessionId -> { acpSessionId, model, thoughtLevel, updatedAt }` хранится в
//      `${dataDir}/acp-sessions.json` через writeFileAtomicSync (не более 100 свежих).
//   3. ResumeFallback — отказ `session/resume` (протухшая или удалённая сессия)
//      автоматически откатывается на свежий `session/new` с системными инструкциями и
//      компактной историей из prompt, обновляя запись на диске.
//   4. Ephemeral calls — вызовы без sessionId или с `responseFormat.type === "json"`
//      идут через одноразовый `session/new -> session/prompt -> session/close`.
//   5. Cancellation — на abortSignal уходит официальный `session/cancel`, после
//      короткой паузы (1500 мс) снимается вся detached-группа процесса (`SIGTERM -> SIGKILL`).

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
  JSONObject,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4FinishReason,
  LanguageModelV4Message,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
  LanguageModelV4Usage,
  SharedV4FileData,
  SharedV4Warning,
} from "@ai-sdk/provider";
import { dataDir as defaultDataDir, resolveDataDir } from "./data-dir.ts";
import { resolveScopeVaultDir } from "./access-registry.ts";
import { resolveVaultToolRoot } from "./vault-file-search.ts";
import type { TelegramRole } from "./telegram-scope.ts";
import { ownerFactoryGroupId } from "./telegram-allowlist.ts";
import { writeFileAtomicSync } from "./fs-atomic.ts";
import { generateViaStream } from "./generate-via-stream.ts";
import {
  OWNER_DM_RELAY_TOOL_NAMES,
  OWNER_FACTORY_TOOL_NAMES,
  startFactoryHandoffRelay,
  type OwnerFactoryCall,
} from "./factory-handoff-relay.ts";
import {
  OWNER_DM_PRIVILEGED_TOOL_NAMES,
  startPrivilegedToolRelay,
  type PrivilegedToolCall,
} from "./privileged-tool-relay.ts";

const OWNER_DM_PRIVILEGED_TOOL_SET: ReadonlySet<string> = new Set(OWNER_DM_PRIVILEGED_TOOL_NAMES);

export const ACP_PROTOCOL_VERSION = 1;
export const ANTIGRAVITY_PROVIDER_ID = "iva-antigravity";
export const ACP_SESSIONS_FILENAME = "acp-sessions.json";
export const MAX_PERSISTED_ACP_SESSIONS = 100;

const DEFAULT_PROMPT_TIMEOUT_MS = 300_000;
const DEFAULT_CONTROL_TIMEOUT_MS = 20_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 3_000;
const DEFAULT_CANCEL_GRACE_MS = 1_500;
const DEFAULT_EXIT_GRACE_MS = 1_000;
const MAX_STDERR_CHARS = 8_000;
const MAX_HISTORY_MESSAGES = 24;
const MAX_HISTORY_CHARS = 24_000;

type JsonRecord = Record<string, unknown>;

export type AcpPermissionProfile = "autonomous" | "sandbox" | "default";
export type AcpThinkingEffort = "low" | "medium" | "high" | "xhigh";

export type AcpMcpEnvEntry = {
  readonly name: string;
  readonly value: string;
};

export type AcpMcpServer = {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly AcpMcpEnvEntry[];
};

export type AcpMcpServersOption =
  | readonly AcpMcpServer[]
  | (() => readonly AcpMcpServer[] | Promise<readonly AcpMcpServer[]>);

export type AcpImageBlock = {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
};

export type AcpTextBlock = {
  readonly type: "text";
  readonly text: string;
};

export type AcpPromptBlock = AcpTextBlock | AcpImageBlock;

export type CompactHistoryEntry = {
  readonly role: "user" | "assistant" | "tool";
  readonly text: string;
};

export type ExtractedPromptParts = {
  readonly systemPrompt: string;
  readonly latestUserText: string;
  readonly latestUserImages: readonly AcpImageBlock[];
  readonly history: readonly CompactHistoryEntry[];
  readonly compactHistoryText: string;
};

export type AcpSessionRecord = {
  readonly acpSessionId: string;
  readonly model: string;
  readonly thoughtLevel?: string;
  readonly updatedAt: string;
};

export type AcpUsage = {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly thoughtTokens?: number;
  readonly totalTokens?: number;
};

export type AntigravityAcpModelOptions = {
  /** Logical eve session ID; enables durable ACP session reuse and per-session serialization. */
  readonly sessionId?: string;
  /** Optional thinking effort (`low` | `medium` | `high` | `xhigh`). */
  readonly thinkingEffort?: AcpThinkingEffort;
  /** Best-effort per-turn routing telemetry emitted before the stream closes. */
  readonly onTurnModelResolved?: (info: {
    readonly routedModel: string;
    readonly requestedModel: string;
    readonly primaryModel: string;
    readonly effort?: AcpThinkingEffort;
    readonly fallbackUsed: boolean;
  }) => void;
  /** Hard bound after routing, explicit pins, and provider capability negotiation. */
  readonly maxEffort?: AcpThinkingEffort;
  /** Use a canonical scoped cwd and a credential-free child environment. */
  readonly scoped?: boolean;
  readonly scope?: { readonly role: TelegramRole; readonly id: string; readonly vault: string };
  /** Installation-owned builtins only; never resolve ordinary/plugin MCP specs under Landlock. */
  readonly landlockMcp?: () => Promise<{
    readonly servers: readonly AcpMcpServer[];
    readonly readOnly: readonly string[];
    readonly ownerFactoryCall?: OwnerFactoryCall;
    readonly ownerRelayTools?: readonly string[];
    readonly superbotMediaRelay?: {
      readonly allowedTools: ReadonlySet<string>;
      readonly callTool: PrivilegedToolCall;
    };
    readonly ivaToolRelay?: {
      readonly allowedTools: ReadonlySet<string>;
      readonly callTool: PrivilegedToolCall;
    };
  }>;
  /** Optional MCP servers (or lazy factory) forwarded via official `mcpServers` on `session/new` and `session/resume`. */
  readonly mcpServers?: AcpMcpServersOption;
  /** Working directory for `agy acp` sessions (defaults to `process.cwd()`). */
  readonly cwd?: string;
  /** Directory storing `acp-sessions.json` (defaults to `dataDir()`). */
  readonly dataDir?: string;
  /** Optional pre-built session store instance (overrides `dataDir`). */
  readonly sessionStore?: AcpSessionStore;
  /** Permission profile (`autonomous` | `sandbox` | `default`), defaults to `ANTIGRAVITY_PERMISSIONS` env or `"autonomous"`. */
  readonly permissions?: AcpPermissionProfile;
  /** Override `agy` binary path/command (otherwise resolved via `ANTIGRAVITY_COMMAND` / `AGY_COMMAND` / PATH / common bin dirs). */
  readonly command?: string;
  /** Extra arguments placed before `acp` (useful for tests or wrapper commands). */
  readonly baseArgs?: readonly string[];
  /** Override inherited env passed to `buildAcpChildEnv` (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Pass `--disable-telemetry` to `agy acp`. */
  readonly disableTelemetry?: boolean;
  /** Pass `--include-default-customizations=false` to isolate `agy acp` from host skills/rules. */
  readonly disableDefaultCustomizations?: boolean;
  /** Extra `--add-dir` paths passed to `agy acp`. */
  readonly addDirs?: readonly string[];
  /** Timeout for `session/prompt` in milliseconds (default 300_000). */
  readonly promptTimeoutMs?: number;
  /** Timeout for control RPCs (`initialize`, `session/new`, `session/resume`, `session/set_config_option`) in ms (default 20_000). */
  readonly controlTimeoutMs?: number;
  /** Grace period after `session/cancel` before SIGTERM/SIGKILL (default 1_500ms). */
  readonly cancelGraceMs?: number;
  /** Grace period between SIGTERM and SIGKILL on process shutdown (default 1_000ms). */
  readonly exitGraceMs?: number;
};

const VALID_PERMISSIONS: ReadonlySet<string> = new Set([
  "autonomous",
  "sandbox",
  "default",
]);

const VALID_THINKING_EFFORTS: ReadonlySet<string> = new Set([
  "low",
  "medium",
  "high",
  "xhigh",
]);

const SAMPLING_FIELDS = [
  "temperature",
  "topP",
  "topK",
  "presencePenalty",
  "frequencyPenalty",
  "seed",
  "stopSequences",
] as const;

const EXACT_CHILD_ENV_KEYS: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "TERM",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);

export class AntigravityAcpError extends Error {
  override readonly name = "AntigravityAcpError";
  readonly code?: number;
  readonly authRequired: boolean;
  readonly isRetryable: boolean;

  constructor(
    message: string,
    options?: {
      readonly code?: number;
      readonly authRequired?: boolean;
      readonly retryable?: boolean;
      readonly cause?: unknown;
    },
  ) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.code = options?.code;
    this.authRequired = options?.authRequired ?? false;
    this.isRetryable = options?.retryable ?? false;
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function isAllowlistedEnvKey(key: string): boolean {
  return (
    EXACT_CHILD_ENV_KEYS.has(key) ||
    key.startsWith("LC_") ||
    key.startsWith("XDG_")
  );
}

/**
 * Strict allowlist environment for the `agy acp` child process.
 * Never leaks Telegram tokens, Anthropic/OpenAI/OpenRouter keys, or other host secrets.
 */
export function buildAcpChildEnv(
  inherited: Readonly<Record<string, string | undefined>> = process.env,
  extraPathEntries: readonly string[] = [],
  scopedVault?: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(inherited)) {
    if (
      key !== "PATH" &&
      (scopedVault === undefined ? isAllowlistedEnvKey(key) :
        ["HOME", "USER", "LOGNAME", "LANG", "TERM"].includes(key) || key.startsWith("LC_")) &&
      typeof value === "string" &&
      value.length > 0
    ) {
      out[key] = value;
    }
  }

  if (scopedVault !== undefined) out.ASSISTANT_VAULT_DIR = scopedVault;
  const pathEntries: string[] = [];
  const pushPath = (entry: string | undefined): void => {
    const trimmed = (entry ?? "").trim();
    if (trimmed.length > 0 && !pathEntries.includes(trimmed)) {
      pathEntries.push(trimmed);
    }
  };

  for (const entry of (inherited.PATH ?? "").split(delimiter)) {
    pushPath(entry);
  }
  const home = (inherited.HOME ?? "").trim();
  if (home.length > 0) {
    pushPath(join(home, ".local", "bin"));
  }
  pushPath(dirname(process.execPath));
  for (const entry of extraPathEntries) {
    pushPath(entry);
  }
  if (pathEntries.length > 0) {
    out.PATH = pathEntries.join(delimiter);
  }
  return out;
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the official `agy` CLI binary without invoking a shell.
 */
export function resolveAntigravityBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
  commandOverride?: string,
): { readonly command: string; readonly extraPathEntries: readonly string[] } {
  const explicit = (
    commandOverride ??
    env.ANTIGRAVITY_COMMAND ??
    env.AGY_COMMAND ??
    ""
  ).trim();
  if (explicit.length > 0) {
    return { command: explicit, extraPathEntries: [] };
  }

  const pathDirs = (env.PATH ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  for (const dir of pathDirs) {
    const candidate = join(dir, "agy");
    if (isExecutableFile(candidate)) {
      return { command: candidate, extraPathEntries: [] };
    }
  }

  const home = (env.HOME ?? "").trim();
  const fallbackDirs = [
    ...(home
      ? [join(home, ".local", "bin"), join(home, ".antigravity", "bin")]
      : []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ];

  for (const dir of fallbackDirs) {
    const candidate = join(dir, "agy");
    if (isExecutableFile(candidate)) {
      return { command: candidate, extraPathEntries: [dir] };
    }
  }

  return { command: "agy", extraPathEntries: [] };
}

function parsePermissionProfile(
  explicit: AcpPermissionProfile | undefined,
  env: Readonly<Record<string, string | undefined>>,
): AcpPermissionProfile {
  if (explicit !== undefined) return explicit;
  const raw = (env.ANTIGRAVITY_PERMISSIONS ?? "").trim().toLowerCase();
  if (raw.length === 0) return "autonomous";
  if (VALID_PERMISSIONS.has(raw)) return raw as AcpPermissionProfile;
  throw new AntigravityAcpError(
    `Invalid ANTIGRAVITY_PERMISSIONS ${JSON.stringify(env.ANTIGRAVITY_PERMISSIONS)}; expected one of: autonomous, sandbox, default`,
  );
}

function resolveThinkingEffort(
  explicit: AcpThinkingEffort | undefined,
  callReasoning: LanguageModelV4CallOptions["reasoning"],
  providerOptions?: LanguageModelV4CallOptions["providerOptions"],
): AcpThinkingEffort | undefined {
  const agOptions = isRecord(providerOptions?.antigravity)
    ? providerOptions.antigravity
    : undefined;
  const routed =
    typeof agOptions?.thinkingEffort === "string"
      ? agOptions.thinkingEffort.trim().toLowerCase()
      : undefined;
  if (routed && VALID_THINKING_EFFORTS.has(routed)) {
    return routed as AcpThinkingEffort;
  }
  if (explicit !== undefined) return explicit;
  if (
    typeof callReasoning === "string" &&
    VALID_THINKING_EFFORTS.has(callReasoning)
  ) {
    return callReasoning as AcpThinkingEffort;
  }
  return undefined;
}

type AcpModelRouting = {
  readonly requestedModel: string;
  readonly primaryModel: string;
  readonly fallbackModel: string;
};

function trimmedModelId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function resolveAcpModelRouting(
  model: string,
  providerOptions?: LanguageModelV4CallOptions["providerOptions"],
): AcpModelRouting {
  const agOptions = isRecord(providerOptions?.antigravity)
    ? providerOptions.antigravity
    : undefined;
  const baseModel = model.trim();
  return {
    requestedModel: trimmedModelId(agOptions?.model) ?? baseModel,
    primaryModel: trimmedModelId(agOptions?.primaryModel) ?? baseModel,
    fallbackModel: trimmedModelId(agOptions?.fallbackModel) ?? baseModel,
  };
}

function buildAcpArgs(
  baseArgs: readonly string[],
  permissions: AcpPermissionProfile,
  disableTelemetry: boolean,
  addDirs: readonly string[],
  disableDefaultCustomizations = false,
): string[] {
  const args = [...baseArgs, "acp"];
  if (permissions === "autonomous") {
    args.push("--dangerously-skip-permissions");
  } else if (permissions === "sandbox") {
    args.push("--sandbox");
  }
  if (disableTelemetry) {
    args.push("--disable-telemetry");
  }
  if (disableDefaultCustomizations) {
    args.push("--include-default-customizations=false");
  }
  for (const dir of addDirs) {
    args.push("--add-dir", dir);
  }
  return args;
}

function ensureDirectory(candidate: string): string {
  const resolved = isAbsolute(candidate) ? candidate : resolve(candidate);
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(resolved);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new AntigravityAcpError(
      `Antigravity ACP cwd does not exist or is unreadable (${resolved}): ${detail}`,
      { cause: error },
    );
  }
  if (!stats.isDirectory()) {
    throw new AntigravityAcpError(
      `Antigravity ACP cwd is not a directory: ${resolved}`,
    );
  }
  return resolved;
}

function unlockedLaunch(options: AntigravityAcpModelOptions, env: NodeJS.ProcessEnv, args: string[]) {
  const binary = resolveAntigravityBinary(env, options.command);
  if (options.scoped && !options.cwd)
    throw new AntigravityAcpError("Scoped ACP requires a working directory");
  const cwd = ensureDirectory(options.cwd ?? process.cwd());
  if (options.scoped && realpathSync(cwd) !== cwd)
    throw new AntigravityAcpError("Scoped ACP working directory has been redirected");
  return { command: binary.command, args, cwd,
    env: buildAcpChildEnv(env, binary.extraPathEntries, options.scoped ? cwd : undefined) };
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

function overlaps(a: string, b: string): boolean {
  return within(a, b) || within(b, a);
}

function lockedLaunch(
  options: AntigravityAcpModelOptions, env: NodeJS.ProcessEnv, args: string[], readOnly: readonly string[],
) {
  const root = process.cwd();
  // This resolver checks every existing component (including dangling links).
  const configuredVault = env.ASSISTANT_VAULT_DIR ?? resolveVaultToolRoot();
  if (configuredVault.trim() !== configuredVault) throw new AntigravityAcpError("Invalid configured vault");
  const owner = ensureDirectory(resolveScopeVaultDir(configuredVault, "owner"));
  const scope = options.scope;
  const id = scope?.id ?? "owner";
  const validRole = !scope ? !options.scoped :
    (scope.role === "owner" && id === "owner") ||
    (scope.role === "guest_dm" && id.startsWith("dm-")) ||
    (scope.role === "group" && id.startsWith("group--"));
  if (!validRole) throw new AntigravityAcpError("Invalid ACP vault scope");
  const cwd = ensureDirectory(resolveScopeVaultDir(owner, id));
  if ((options.cwd !== undefined && options.cwd !== cwd) || (scope && scope.vault !== cwd) || basename(owner) === "scopes")
    throw new AntigravityAcpError("ACP cwd does not match the configured vault scope");

  const protectedPaths = [defaultDataDir(), resolveDataDir(root, env.ASSISTANT_DATA_DIR)];
  for (const home of [homedir(), env.HOME]) {
    // An unmapped container uid may get HOME=/. It has no home subtree;
    // / itself and the system home directories are always forbidden below.
    if (home && isAbsolute(home) && resolve(home) !== sep) protectedPaths.push(resolve(home));
  }
  for (const path of [...protectedPaths]) {
    if (statSync(path, { throwIfNoEntry: false })) protectedPaths.push(realpathSync(path));
  }
  for (const vault of [owner, cwd]) {
    if (dirname(vault) === sep || within(root, vault) ||
        (within(vault, root) && vault !== join(root, "vault") && vault !== join(root, "scopes", id)) ||
        /^\/(?:home|root|usr|etc|run|boot|proc|sys|dev|bin|sbin|lib|lib64)(?:\/|$)/u.test(vault) ||
        /^\/var\/(?:lib|tmp|log|cache|spool)$/u.test(vault) ||
        protectedPaths.some(path => overlaps(path, vault)))
      throw new AntigravityAcpError("Unsafe ACP vault directory");
  }

  // Never discover a program (or infer a grant for its target) via host PATH/HOME.
  const configured = options.command ?? env.ANTIGRAVITY_COMMAND ?? env.AGY_COMMAND ?? "agy";
  const system = ["/usr/local/bin/agy", "/usr/bin/agy"];
  const cli = configured === "agy" ? system.find(isExecutableFile) : configured;
  if (!cli || !(within(cli, cwd) || system.includes(cli)) || !isExecutableFile(cli) || realpathSync(cli) !== cli)
    throw new AntigravityAcpError("Expected a canonical executable agy in a trusted bin directory or the turn vault");
  const grants = within(cli, cwd) ? readOnly : [...readOnly, cli];
  for (const path of grants) {
    if (realpathSync(path) !== path || protectedPaths.some(p => overlaps(path, p)) || overlaps(path, owner) || overlaps(path, cwd))
      throw new AntigravityAcpError("Unsafe ACP read-only grant");
  }
  const wrapper = join(root, "scripts", "landlock-exec.py");
  if (realpathSync(wrapper) !== wrapper || !statSync(wrapper).isFile())
    throw new AntigravityAcpError("Expected the installed Landlock wrapper");
  const python = ["/usr/bin/python3", "/usr/local/bin/python3"].find(path => {
    if (!isExecutableFile(path)) return false;
    const target = realpathSync(path);
    return dirname(target) === dirname(path) && /^python3(?:\.\d+)?$/u.test(basename(target));
  });
  if (!python) throw new AntigravityAcpError("Trusted python3 not found for Landlock launch");
  return {
    command: python,
    args: ["-I", "-S", wrapper, "--rw", cwd, ...grants.flatMap(p => ["--ro", p]), "--", cli, ...args],
    cwd,
    // HOME supplies vault-local XDG/agy defaults. Never mkdir through vault links as the parent.
    env: { PATH: "/usr/bin:/usr/local/bin", HOME: cwd, TMPDIR: cwd, ASSISTANT_VAULT_DIR: cwd },
  };
}

// ─── Prompt Extraction ───────────────────────────────────────────────────────

function base64FromFileData(mediaType: string, data: SharedV4FileData): string {
  if (data.type !== "data") {
    throw new AntigravityAcpError(
      `Antigravity ACP accepts inline image data only (got ${data.type} for ${mediaType})`,
    );
  }
  const raw = data.data;
  if (typeof raw === "string") {
    return raw.replace(/^data:[^,]*;base64,/u, "");
  }
  if (raw instanceof Uint8Array) {
    return Buffer.from(raw).toString("base64");
  }
  throw new AntigravityAcpError(
    `Antigravity ACP image payload must be bytes or base64 text`,
  );
}

function extractUserMessageContent(
  content: Extract<LanguageModelV4Message, { role: "user" }>["content"],
  collectImages: boolean,
): { readonly text: string; readonly images: readonly AcpImageBlock[] } {
  const textParts: string[] = [];
  const images: AcpImageBlock[] = [];
  for (const part of content) {
    if (part.type === "text") {
      if (part.text.length > 0) textParts.push(part.text);
    } else if (part.type === "file") {
      const mimeType = part.mediaType.trim();
      if (mimeType.toLowerCase().startsWith("image/")) {
        if (collectImages) {
          images.push({
            type: "image",
            data: base64FromFileData(mimeType, part.data),
            mimeType,
          });
        } else {
          textParts.push(`[image: ${mimeType}]`);
        }
      } else if (part.data.type === "text" && part.data.text.length > 0) {
        const label = part.filename ? `[file: ${part.filename}]\n` : "";
        textParts.push(`${label}${part.data.text}`);
      }
    }
  }
  return { text: textParts.join("\n"), images };
}

function extractAssistantMessageText(
  content: Extract<LanguageModelV4Message, { role: "assistant" }>["content"],
): string {
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === "text" && part.text.length > 0) {
      parts.push(part.text);
    } else if (part.type === "tool-call") {
      const serialized =
        typeof part.input === "string"
          ? part.input
          : JSON.stringify(part.input ?? {});
      parts.push(`[tool-call ${part.toolName}: ${serialized}]`);
    }
  }
  return parts.join("\n");
}

function extractToolMessageText(
  content: Extract<LanguageModelV4Message, { role: "tool" }>["content"],
): string {
  const parts: string[] = [];
  for (const part of content) {
    if (part.type !== "tool-result") continue;
    const output = part.output;
    let body: string;
    if (output.type === "text" || output.type === "error-text") {
      body = output.value;
    } else if (output.type === "json" || output.type === "error-json") {
      body = JSON.stringify(output.value);
    } else if (output.type === "execution-denied") {
      body = output.reason ?? "Denied";
    } else {
      body = output.value
        .map((item) =>
          item.type === "text" ? (item.text ?? "") : `[${item.type}]`,
        )
        .filter((s) => s.length > 0)
        .join("\n");
    }
    if (body.length > 0) {
      parts.push(`[tool-result ${part.toolName}: ${body}]`);
    }
  }
  return parts.join("\n");
}

function formatCompactHistory(entries: readonly CompactHistoryEntry[]): string {
  if (entries.length === 0) return "";
  const recent = entries.slice(-MAX_HISTORY_MESSAGES);
  const formatted: string[] = [];
  let totalChars = 0;
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const entry = recent[index];
    const speaker =
      entry.role === "user"
        ? "User"
        : entry.role === "assistant"
          ? "Assistant"
          : "Tool";
    const line = `${speaker}: ${entry.text}`;
    if (
      formatted.length > 0 &&
      totalChars + line.length + 1 > MAX_HISTORY_CHARS
    ) {
      break;
    }
    formatted.push(line);
    totalChars += line.length + 1;
  }
  formatted.reverse();
  if (formatted.length === 0) return "";
  return `<conversation_history>\n${formatted.join("\n\n")}\n</conversation_history>`;
}

/**
 * Splits a `LanguageModelV4Prompt` into:
 * - `systemPrompt` (for official `_meta.antigravity.systemPrompt.append` on `session/new`)
 * - `latestUserText` & `latestUserImages` (trailing user turn for `session/prompt`)
 * - `history` & `compactHistoryText` (prior messages for fresh `session/new` / ResumeFallback)
 */
export function extractPromptParts(
  prompt: LanguageModelV4Prompt,
): ExtractedPromptParts {
  const systemSections: string[] = [];
  const nonSystem: Exclude<LanguageModelV4Message, { role: "system" }>[] = [];

  for (const message of prompt) {
    if (message.role === "system") {
      if (message.content.length > 0) {
        systemSections.push(message.content);
      }
    } else {
      nonSystem.push(message);
    }
  }

  // Group contiguous trailing user messages as the latest user turn (covers
  // fresh time/daily context prepended as a separate user message before the user's text).
  let trailingStart = nonSystem.length;
  if (nonSystem.length > 0) {
    const lastRole = nonSystem[nonSystem.length - 1].role;
    if (lastRole === "user" || lastRole === "tool") {
      trailingStart = nonSystem.length - 1;
      while (
        trailingStart > 0 &&
        nonSystem[trailingStart - 1].role === lastRole
      ) {
        trailingStart -= 1;
      }
    }
  }

  const history: CompactHistoryEntry[] = [];
  for (let index = 0; index < trailingStart; index += 1) {
    const message = nonSystem[index];
    if (message.role === "user") {
      const { text } = extractUserMessageContent(message.content, false);
      if (text.length > 0) history.push({ role: "user", text });
    } else if (message.role === "assistant") {
      const text = extractAssistantMessageText(message.content);
      if (text.length > 0) history.push({ role: "assistant", text });
    } else {
      const text = extractToolMessageText(message.content);
      if (text.length > 0) history.push({ role: "tool", text });
    }
  }

  const latestTexts: string[] = [];
  const latestImages: AcpImageBlock[] = [];
  for (let index = trailingStart; index < nonSystem.length; index += 1) {
    const message = nonSystem[index];
    if (message.role === "user") {
      const { text, images } = extractUserMessageContent(message.content, true);
      if (text.length > 0) latestTexts.push(text);
      latestImages.push(...images);
    } else if (message.role === "tool") {
      const text = extractToolMessageText(message.content);
      if (text.length > 0) latestTexts.push(text);
    }
  }

  return {
    systemPrompt: systemSections.join("\n\n"),
    latestUserText: latestTexts.join("\n\n"),
    latestUserImages: latestImages,
    history,
    compactHistoryText: formatCompactHistory(history),
  };
}

// Eve can fold historical system entries into one instruction prefix. It has
// no per-entry scope provenance on this wire. Only the trailing user delivery
// (including its context and files) is portable into a scoped ACP session;
// ACP owns its tool loop and its own scope-local session history.
function scopedDelivery(prompt: LanguageModelV4Prompt): LanguageModelV4Prompt {
  let start = prompt.length;
  while (start > 0 && prompt[start - 1].role === "user") start--;
  if (start === prompt.length)
    throw new AntigravityAcpError("Scoped ACP requires a current user delivery");
  return prompt.slice(start);
}

function buildJsonFormatInstructions(
  responseFormat: Extract<
    NonNullable<LanguageModelV4CallOptions["responseFormat"]>,
    { type: "json" }
  >,
): string {
  const lines = [
    "Respond with a single valid JSON value only.",
    "Do not wrap the response in markdown code fences, prose, or extra commentary.",
  ];
  if (responseFormat.name) {
    lines.push(`Output name: ${responseFormat.name}`);
  }
  if (responseFormat.description) {
    lines.push(`Output description: ${responseFormat.description}`);
  }
  if (responseFormat.schema !== undefined) {
    lines.push(
      `The JSON output MUST strictly conform to this JSON Schema:\n${JSON.stringify(responseFormat.schema, null, 2)}`,
    );
  }
  return lines.join("\n");
}

function buildPromptBlocks(
  extracted: ExtractedPromptParts,
  options: {
    readonly includeHistory: boolean;
    readonly responseFormat?: LanguageModelV4CallOptions["responseFormat"];
  },
): AcpPromptBlock[] {
  const sections: string[] = [];
  if (options.includeHistory && extracted.compactHistoryText.length > 0) {
    sections.push(extracted.compactHistoryText);
  }
  if (extracted.latestUserText.length > 0) {
    sections.push(extracted.latestUserText);
  }
  if (options.responseFormat?.type === "json") {
    sections.push(buildJsonFormatInstructions(options.responseFormat));
  }

  const blocks: AcpPromptBlock[] = [];
  const combinedText = sections.join("\n\n");
  if (combinedText.length > 0) {
    blocks.push({ type: "text", text: combinedText });
  }
  blocks.push(...extracted.latestUserImages);

  if (blocks.length === 0) {
    throw new AntigravityAcpError(
      "Antigravity ACP prompt requires at least one non-empty text or image block",
    );
  }
  return blocks;
}

// ─── Durable Session Store ───────────────────────────────────────────────────

type PersistedSessionsFile = {
  readonly version: 1;
  readonly sessions: Record<string, AcpSessionRecord>;
};

function parsePersistedSessions(
  rawText: string,
): Record<string, AcpSessionRecord> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {};
  }
  if (!isRecord(parsed) || !isRecord(parsed.sessions)) return {};
  const result: Record<string, AcpSessionRecord> = {};
  for (const [eveSessionId, entry] of Object.entries(parsed.sessions)) {
    if (!isRecord(entry)) continue;
    const acpSessionId = asString(entry.acpSessionId);
    const model = asString(entry.model);
    const updatedAt = asString(entry.updatedAt);
    if (!acpSessionId || !model || !updatedAt) continue;
    const thoughtLevel = asString(entry.thoughtLevel);
    result[eveSessionId] = {
      acpSessionId,
      model,
      ...(thoughtLevel !== undefined ? { thoughtLevel } : {}),
      updatedAt,
    };
  }
  return result;
}

function pruneSessions(
  sessions: Record<string, AcpSessionRecord>,
  maxEntries: number,
): Record<string, AcpSessionRecord> {
  const entries = Object.entries(sessions);
  if (entries.length <= maxEntries) return sessions;
  entries.sort((left, right) => {
    const leftTime = Date.parse(left[1].updatedAt);
    const rightTime = Date.parse(right[1].updatedAt);
    const leftSafe = Number.isNaN(leftTime) ? 0 : leftTime;
    const rightSafe = Number.isNaN(rightTime) ? 0 : rightTime;
    return rightSafe - leftSafe;
  });
  const pruned: Record<string, AcpSessionRecord> = {};
  for (const [key, record] of entries.slice(0, maxEntries)) {
    pruned[key] = record;
  }
  return pruned;
}

/**
 * Durable `eveSessionId -> AcpSessionRecord` mapping persisted atomically
 * in `${dataDir}/acp-sessions.json` via `writeFileAtomicSync`.
 */
export class AcpSessionStore {
  readonly filePath: string;
  private readonly maxEntries: number;

  constructor(filePath: string, options?: { readonly maxEntries?: number }) {
    this.filePath = filePath;
    this.maxEntries = Math.max(
      1,
      options?.maxEntries ?? MAX_PERSISTED_ACP_SESSIONS,
    );
  }

  private readAll(): Record<string, AcpSessionRecord> {
    try {
      const content = readFileSync(this.filePath, "utf8");
      return parsePersistedSessions(content);
    } catch {
      return {};
    }
  }

  private writeAll(sessions: Record<string, AcpSessionRecord>): void {
    const payload: PersistedSessionsFile = {
      version: 1,
      sessions: pruneSessions(sessions, this.maxEntries),
    };
    writeFileAtomicSync(
      this.filePath,
      `${JSON.stringify(payload, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  get(eveSessionId: string): AcpSessionRecord | undefined {
    const sessions = this.readAll();
    return sessions[eveSessionId];
  }

  set(
    eveSessionId: string,
    record: Omit<AcpSessionRecord, "updatedAt"> & {
      readonly updatedAt?: string;
    },
  ): AcpSessionRecord {
    const sessions = this.readAll();
    const saved: AcpSessionRecord = {
      acpSessionId: record.acpSessionId,
      model: record.model,
      ...(record.thoughtLevel !== undefined && record.thoughtLevel.length > 0
        ? { thoughtLevel: record.thoughtLevel }
        : {}),
      updatedAt: record.updatedAt ?? new Date().toISOString(),
    };
    sessions[eveSessionId] = saved;
    this.writeAll(sessions);
    return saved;
  }

  delete(eveSessionId: string): boolean {
    const sessions = this.readAll();
    if (!(eveSessionId in sessions)) return false;
    delete sessions[eveSessionId];
    this.writeAll(sessions);
    return true;
  }

  list(): Readonly<Record<string, AcpSessionRecord>> {
    return this.readAll();
  }
}

const storeCache = new Map<string, AcpSessionStore>();

function resolveSessionStore(
  options: AntigravityAcpModelOptions,
): AcpSessionStore {
  if (options.sessionStore !== undefined) return options.sessionStore;
  const dir = options.dataDir ?? defaultDataDir();
  const filePath = join(dir, ACP_SESSIONS_FILENAME);
  let store = storeCache.get(filePath);
  if (store === undefined) {
    store = new AcpSessionStore(filePath);
    storeCache.set(filePath, store);
  }
  return store;
}

// ─── Per-Session Serialization (SingleActiveTurn) ────────────────────────────

const sessionQueues = new Map<string, Promise<void>>();

function abortReasonOf(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) return reason;
  return new AntigravityAcpError("Antigravity ACP turn was aborted");
}

async function acquireSessionTurnLock(
  sessionId: string,
  signal?: AbortSignal,
): Promise<() => void> {
  if (signal?.aborted === true) {
    throw abortReasonOf(signal);
  }

  let releaseGate!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    releaseGate = resolveGate;
  });

  const previous = sessionQueues.get(sessionId) ?? Promise.resolve();
  // `tail` always waits for `previous` before `gate`, so aborting while waiting
  // never lets a later queued turn bypass the still-active turn.
  const tail = previous.then(() => gate);
  sessionQueues.set(sessionId, tail);

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    releaseGate();
    if (sessionQueues.get(sessionId) === tail) {
      sessionQueues.delete(sessionId);
    }
  };

  if (signal === undefined) {
    await previous;
    return release;
  }

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortReasonOf(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    await Promise.race([previous, aborted]);
  } catch (error) {
    release();
    throw error;
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }

  if (signal.aborted) {
    release();
    throw abortReasonOf(signal);
  }

  return release;
}

// ─── ACP JSON-RPC 2.0 Subprocess ─────────────────────────────────────────────

type PendingRpc = {
  readonly id: number;
  readonly method: string;
  readonly timeoutMs: number;
  readonly resetOnActivity: boolean;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function isAuthRequiredError(code: unknown, message: string): boolean {
  return (
    code === -32000 &&
    /auth(?:entication)?\s+required|sign\s*in|not\s+logged\s+in/iu.test(message)
  );
}

function authHelpMessage(rawMessage: string): string {
  return (
    `Antigravity ACP requires authentication (${rawMessage}). ` +
    `Run: agy acp --login (or set GEMINI_API_KEY).`
  );
}

const TRUSTED_SANDBOX_MCP_SERVERS: ReadonlySet<string> = new Set([
  "iva-tools",
  "superbot-tools",
]);
const ACP_MCP_TOOL_NAME_RE = /^mcp_([a-z0-9-]+)_([a-zA-Z0-9_-]+)$/u;

function isAllowedSandboxMcpPermissionRequest(
  params: unknown,
  allowedMcpServers: ReadonlySet<string>,
): boolean {
  if (allowedMcpServers.size === 0 || !isRecord(params)) return false;
  const toolCall = params.toolCall;
  if (!isRecord(toolCall)) return false;
  // Built-in shell/file/fetch tools use kinds such as "execute", "edit", "read",
  // or "fetch". Official ACP MCP calls carry kind === "other" and structured name
  // `mcp_<server>_<tool>`. Never infer trust from free-form `title` or `args`.
  if (asString(toolCall.kind) !== "other") return false;
  const name = asString(toolCall.name);
  if (name === undefined) return false;
  const match = ACP_MCP_TOOL_NAME_RE.exec(name);
  if (match === null) return false;
  return allowedMcpServers.has(match[1]);
}

const activeProcesses = new Set<AcpProcess>();

class AcpProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly permissions: AcpPermissionProfile;
  private readonly allowedSandboxMcpServers: ReadonlySet<string>;
  private readonly exitGraceMs: number;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  private nextId = 1;
  private stdoutBuffer = "";
  private stderrTail = "";
  private closed = false;
  private exited = false;
  private exitError: Error | null = null;
  private onNotification: ((method: string, params: unknown) => void) | null =
    null;
  permissionDenials = 0;

  constructor(params: {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly permissions: AcpPermissionProfile;
    readonly allowedSandboxMcpServers?: ReadonlySet<string>;
    readonly exitGraceMs: number;
  }) {
    this.permissions = params.permissions;
    this.allowedSandboxMcpServers = params.allowedSandboxMcpServers ?? new Set();
    this.exitGraceMs = params.exitGraceMs;
    const detached = process.platform !== "win32";
    this.child = spawn(params.command, [...params.args], {
      cwd: params.cwd,
      env: { ...params.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached,
    });
    activeProcesses.add(this);

    this.child.stdin.on("error", () => undefined);
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.handleStdout(this.stdoutDecoder.write(chunk));
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      const text = this.stderrDecoder.write(chunk);
      this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_CHARS);
    });
    this.child.on("error", (error: NodeJS.ErrnoException) => {
      const message =
        error.code === "ENOENT"
          ? `Antigravity CLI (${params.command}) was not found on PATH. Install it from https://antigravity.google/download or set ANTIGRAVITY_COMMAND.`
          : `Failed to start ${params.command} acp: ${error.message}`;
      this.failAll(
        new AntigravityAcpError(message, {
          retryable: false,
          cause: error,
        }),
      );
    });
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      activeProcesses.delete(this);
      const trailing = this.stdoutDecoder.end();
      if (trailing.length > 0) this.handleStdout(trailing);
      if (!this.closed) {
        const tail = this.stderrTail.trim();
        const suffix = tail.length > 0 ? ` (stderr: ${tail.slice(-500)})` : "";
        this.failAll(
          new AntigravityAcpError(
            `Antigravity ACP server exited unexpectedly (code=${String(code)}, signal=${String(signal)})${suffix}`,
            { code: code ?? undefined, retryable: code !== 126 },
          ),
        );
      }
    });
  }

  get isExited(): boolean {
    return this.exited;
  }

  get isWritable(): boolean {
    return !this.exited && !this.closed && this.child.stdin.writable;
  }

  setNotificationHandler(
    handler: ((method: string, params: unknown) => void) | null,
  ): void {
    this.onNotification = handler;
  }

  private failAll(error: Error): void {
    this.exitError = error;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }

  private writeMessage(payload: JsonRecord): void {
    if (this.exited || this.closed || !this.child.stdin.writable) {
      throw (
        this.exitError ??
        new AntigravityAcpError("Antigravity ACP process is not running", {
          retryable: true,
        })
      );
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;

      const hasId =
        typeof parsed.id === "number" || typeof parsed.id === "string";
      const hasMethod = typeof parsed.method === "string";

      if (hasId && !hasMethod) {
        this.handleResponse(parsed);
      } else if (hasId && hasMethod) {
        this.touchActivity();
        this.handleServerRequest(
          parsed.id as number | string,
          parsed.method as string,
          parsed.params,
        );
      } else if (!hasId && hasMethod) {
        this.touchActivity();
        this.onNotification?.(parsed.method as string, parsed.params);
      }
    }
  }

  private handleResponse(message: JsonRecord): void {
    const id = typeof message.id === "number" ? message.id : Number(message.id);
    const entry = this.pending.get(id);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);

    if (isRecord(message.error)) {
      const code =
        typeof message.error.code === "number" ? message.error.code : undefined;
      const rawMessage = asString(message.error.message) ?? "ACP RPC error";
      if (isAuthRequiredError(code, rawMessage)) {
        entry.reject(
          new AntigravityAcpError(authHelpMessage(rawMessage), {
            code,
            authRequired: true,
            retryable: false,
          }),
        );
      } else {
        entry.reject(
          new AntigravityAcpError(
            `ACP error (${code === undefined ? "unknown" : String(code)}): ${rawMessage}`,
            { code, retryable: false },
          ),
        );
      }
      return;
    }

    entry.resolve(message.result);
  }

  private handleServerRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): void {
    if (method === "session/request_permission") {
      const outcome = this.decidePermission(params);
      try {
        this.writeMessage({ jsonrpc: "2.0", id, result: { outcome } });
      } catch {
        /* process exiting */
      }
      return;
    }

    try {
      this.writeMessage({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Client does not implement ${method}`,
        },
      });
    } catch {
      /* process exiting */
    }
  }

  private decidePermission(params: unknown): JsonRecord {
    const options =
      isRecord(params) && Array.isArray(params.options)
        ? params.options.filter(isRecord)
        : [];

    if (this.permissions === "autonomous") {
      const allow = options.find((opt) => {
        const kind = asString(opt.kind) ?? "";
        return kind === "allow_always" || kind === "allow_once";
      });
      const optionId = asString(allow?.optionId);
      if (optionId !== undefined) {
        return { outcome: "selected", optionId };
      }
    }

    if (
      this.permissions === "sandbox" &&
      isAllowedSandboxMcpPermissionRequest(params, this.allowedSandboxMcpServers)
    ) {
      // Strictly least-privilege: approve per-call via allow_once only, never
      // allow_always, and only for trusted builtin MCP servers attached to this turn.
      const allowOnce = options.find(
        (opt) => (asString(opt.kind) ?? "") === "allow_once",
      );
      const optionId = asString(allowOnce?.optionId);
      if (optionId !== undefined) {
        return { outcome: "selected", optionId };
      }
    }

    this.permissionDenials += 1;
    const reject = options.find((opt) => {
      const kind = asString(opt.kind) ?? "";
      return kind === "reject_once" || kind === "reject_always";
    });
    const rejectId = asString(reject?.optionId);
    if (rejectId !== undefined) {
      return { outcome: "selected", optionId: rejectId };
    }
    return { outcome: "cancelled" };
  }

  private armTimer(
    id: number,
    method: string,
    timeoutMs: number,
    rejectPromise: (error: Error) => void,
  ): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.pending.delete(id);
      rejectPromise(
        new AntigravityAcpError(
          `Antigravity ACP ${method} timed out after ${String(Math.round(timeoutMs / 1000))}s`,
          { retryable: true },
        ),
      );
    }, timeoutMs);
    timer.unref();
    return timer;
  }

  private touchActivity(): void {
    for (const entry of this.pending.values()) {
      if (!entry.resetOnActivity) continue;
      clearTimeout(entry.timer);
      entry.timer = this.armTimer(
        entry.id,
        entry.method,
        entry.timeoutMs,
        entry.reject,
      );
    }
  }

  request(
    method: string,
    params: JsonRecord,
    timeoutMs: number,
    options?: { readonly resetOnActivity?: boolean },
  ): Promise<unknown> {
    if (this.exitError !== null) return Promise.reject(this.exitError);
    const id = this.nextId++;
    const resetOnActivity = options?.resetOnActivity === true;
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = this.armTimer(id, method, timeoutMs, rejectPromise);
      this.pending.set(id, {
        id,
        method,
        timeoutMs,
        resetOnActivity,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      });
      try {
        this.writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        const entry = this.pending.get(id);
        if (entry !== undefined) clearTimeout(entry.timer);
        this.pending.delete(id);
        rejectPromise(
          error instanceof Error
            ? error
            : new AntigravityAcpError(String(error)),
        );
      }
    });
  }

  notify(method: string, params: JsonRecord): void {
    try {
      this.writeMessage({ jsonrpc: "2.0", method, params });
    } catch {
      /* best-effort notification when closing */
    }
  }

  private signalGroup(signal: NodeJS.Signals): void {
    if (this.exited) return;
    try {
      if (process.platform !== "win32" && typeof this.child.pid === "number") {
        process.kill(-this.child.pid, signal);
      } else {
        this.child.kill(signal);
      }
    } catch {
      try {
        this.child.kill(signal);
      } catch {
        /* already exited */
      }
    }
  }

  /** Immediate synchronous teardown for test cleanup. */
  forceKill(): void {
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(
        new AntigravityAcpError("Antigravity ACP connection closed"),
      );
    }
    try {
      this.child.stdin.end();
    } catch {
      /* ignore */
    }
    this.signalGroup("SIGKILL");
    activeProcesses.delete(this);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(
        new AntigravityAcpError("Antigravity ACP connection closed"),
      );
    }
    try {
      this.child.stdin.end();
    } catch {
      /* ignore */
    }
    // A failed spawn (e.g. ENOENT) has no pid and will never emit `exit`.
    if (this.exited || this.child.pid === undefined) {
      activeProcesses.delete(this);
      return;
    }

    this.signalGroup("SIGTERM");
    await new Promise<void>((done) => {
      if (this.exited) {
        done();
        return;
      }
      const killTimer = setTimeout(() => {
        this.signalGroup("SIGKILL");
        const finalTimer = setTimeout(done, 250);
        finalTimer.unref();
        this.child.once("exit", () => {
          clearTimeout(finalTimer);
          done();
        });
      }, this.exitGraceMs);
      killTimer.unref();
      this.child.once("exit", () => {
        clearTimeout(killTimer);
        done();
      });
    });
    activeProcesses.delete(this);
  }
}

// ─── Usage, Finish Reason & Stream Mapping ───────────────────────────────────

function parseAcpUsage(raw: unknown): AcpUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const usage: AcpUsage = {
    inputTokens: asNonNegativeInt(raw.inputTokens),
    outputTokens: asNonNegativeInt(raw.outputTokens),
    cachedReadTokens: asNonNegativeInt(raw.cachedReadTokens),
    cachedWriteTokens: asNonNegativeInt(raw.cachedWriteTokens),
    thoughtTokens: asNonNegativeInt(raw.thoughtTokens),
    totalTokens: asNonNegativeInt(raw.totalTokens),
  };
  const hasAny = Object.values(usage).some((entry) => entry !== undefined);
  return hasAny ? usage : undefined;
}

function toLanguageModelUsage(
  usage: AcpUsage | undefined,
): LanguageModelV4Usage {
  const rawInput = usage?.inputTokens ?? 0;
  const cacheRead = usage?.cachedReadTokens ?? 0;
  const cacheWrite = usage?.cachedWriteTokens ?? 0;
  const inputIncludesCache = rawInput >= cacheRead + cacheWrite;
  const totalInput = inputIncludesCache
    ? rawInput
    : rawInput + cacheRead + cacheWrite;
  const noCacheInput = inputIncludesCache
    ? Math.max(0, rawInput - cacheRead - cacheWrite)
    : rawInput;

  const rawOutput = usage?.outputTokens ?? 0;
  const reasoning = usage?.thoughtTokens ?? 0;
  const outputIncludesReasoning = rawOutput >= reasoning;
  const totalOutput = outputIncludesReasoning
    ? rawOutput
    : rawOutput + reasoning;
  const textOutput = outputIncludesReasoning
    ? Math.max(0, rawOutput - reasoning)
    : rawOutput;

  const raw: JSONObject = {};
  if (usage?.inputTokens !== undefined) raw.inputTokens = usage.inputTokens;
  if (usage?.outputTokens !== undefined) raw.outputTokens = usage.outputTokens;
  if (usage?.cachedReadTokens !== undefined)
    raw.cachedReadTokens = usage.cachedReadTokens;
  if (usage?.cachedWriteTokens !== undefined)
    raw.cachedWriteTokens = usage.cachedWriteTokens;
  if (usage?.thoughtTokens !== undefined)
    raw.thoughtTokens = usage.thoughtTokens;
  if (usage?.totalTokens !== undefined) raw.totalTokens = usage.totalTokens;

  return {
    inputTokens: {
      total: totalInput,
      noCache: noCacheInput,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: totalOutput,
      text: textOutput,
      reasoning,
    },
    raw,
  };
}

function mapStopReason(raw: string | undefined): LanguageModelV4FinishReason {
  if (raw === "max_tokens" || raw === "max_turn_requests") {
    return { unified: "length", raw };
  }
  if (raw === "refusal" || raw === "content_filter") {
    return { unified: "content-filter", raw };
  }
  if (raw === "cancelled") {
    return { unified: "other", raw };
  }
  return { unified: "stop", raw: raw ?? "end_turn" };
}

function extractChunkText(update: JsonRecord): string {
  if (isRecord(update.content) && typeof update.content.text === "string") {
    return update.content.text;
  }
  if (typeof update.text === "string") {
    return update.text;
  }
  return "";
}

function formatAcpActivityProgress(
  kind: "tool_call" | "tool_call_update" | "plan",
  update: JsonRecord,
): string {
  if (kind === "plan") {
    const entries = Array.isArray(update.entries) ? update.entries : [];
    const active = entries.find(
      (item): item is JsonRecord =>
        isRecord(item) && asString(item.status) === "in_progress",
    );
    const label =
      asString(active?.content) ??
      asString(update.title) ??
      `${String(entries.length || 1)} step(s)`;
    return `[plan] ${label.slice(0, 120)}\n`;
  }
  const title =
    asString(update.title) ??
    asString(update.toolName) ??
    asString(update.kind) ??
    asString(update.toolCallId) ??
    "tool";
  const status = asString(update.status);
  return status
    ? `[tool] ${title.slice(0, 120)} (${status})\n`
    : `[tool] ${title.slice(0, 120)}\n`;
}

const THOUGHT_LEVEL_ORDER: readonly AcpThinkingEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
];

function extractOfferedThoughtLevels(
  modelConfigResult: unknown,
): string[] | undefined {
  if (!isRecord(modelConfigResult)) return undefined;
  if (!Array.isArray(modelConfigResult.configOptions)) return undefined;
  const thoughtOption = modelConfigResult.configOptions.find(
    (entry): entry is JsonRecord =>
      isRecord(entry) &&
      (entry.id === "thought_level" || entry.category === "thought_level"),
  );
  if (thoughtOption) {
    if (!Array.isArray(thoughtOption.options)) return undefined;
    const offered: string[] = [];
    for (const opt of thoughtOption.options) {
      if (!isRecord(opt)) continue;
      const value = asString(opt.value) ?? asString(opt.id);
      if (value && !offered.includes(value)) offered.push(value);
    }
    return offered;
  }
  const hasFullSchemas = modelConfigResult.configOptions.some(
    (entry) => isRecord(entry) && Array.isArray(entry.options),
  );
  return hasFullSchemas ? [] : undefined;
}

/**
 * Reconciles the requested thinking effort against the `configOptions` returned by
 * `session/set_config_option("model", ...)`.
 * - If the model omits `thought_level` (e.g. Antigravity Orchestrator models), returns
 *   `undefined` so we never send an unsupported `thought_level` RPC.
 * - If the model offers a narrower set (e.g. `gemini-4-carbon` caps at `high`), clamps
 *   down to the closest lower offered level.
 * - If the response omitted `configOptions`, passes the requested level through.
 */
export function resolveAcpThoughtLevel(
  desired: AcpThinkingEffort | undefined,
  modelConfigResult: unknown,
  maxEffort?: AcpThinkingEffort,
): string | undefined {
  let offered = extractOfferedThoughtLevels(modelConfigResult);
  if (maxEffort !== undefined) {
    const allowed = THOUGHT_LEVEL_ORDER.slice(0, THOUGHT_LEVEL_ORDER.indexOf(maxEffort) + 1);
    if (!desired || !allowed.includes(desired)) desired = maxEffort;
    if (offered !== undefined) {
      offered = offered.filter(level => allowed.some(candidate => candidate === level));
      if (offered.length === 0) throw new AntigravityAcpError("Model offers no permitted thought level");
    }
  }
  if (desired === undefined) return undefined;
  if (offered === undefined) return desired;
  if (offered.length === 0) return undefined;
  if (offered.includes(desired)) return desired;
  const desiredIndex = THOUGHT_LEVEL_ORDER.indexOf(desired);
  if (desiredIndex >= 0) {
    for (let i = desiredIndex - 1; i >= 0; i -= 1) {
      const candidate = THOUGHT_LEVEL_ORDER[i];
      if (offered.includes(candidate)) return candidate;
    }
    for (let i = desiredIndex + 1; i < THOUGHT_LEVEL_ORDER.length; i += 1) {
      const candidate = THOUGHT_LEVEL_ORDER[i];
      if (offered.includes(candidate)) return candidate;
    }
  }
  return offered[0];
}

function isUnsupportedThoughtLevelError(error: unknown): boolean {
  if (!(error instanceof AntigravityAcpError)) return false;
  return (
    error.code === -32602 &&
    /thinking level|thought_level|not offered/iu.test(error.message)
  );
}

class AcpStreamEmitter {
  private readonly controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>;
  private activeKind: "text" | "reasoning" | null = null;
  private activeId: string | null = null;
  private emittedText = false;

  constructor(
    controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>,
  ) {
    this.controller = controller;
  }

  pushText(delta: string): void {
    if (delta.length === 0) return;
    this.emittedText = true;
    if (this.activeKind === "reasoning") this.closeActive();
    if (this.activeKind !== "text") {
      const id = `txt-${randomUUID()}`;
      this.activeKind = "text";
      this.activeId = id;
      this.controller.enqueue({ type: "text-start", id });
    }
    this.controller.enqueue({
      type: "text-delta",
      id: this.activeId!,
      delta,
    });
  }

  pushReasoning(delta: string): void {
    if (delta.length === 0) return;
    if (this.activeKind === "text") this.closeActive();
    if (this.activeKind !== "reasoning") {
      const id = `rsn-${randomUUID()}`;
      this.activeKind = "reasoning";
      this.activeId = id;
      this.controller.enqueue({ type: "reasoning-start", id });
    }
    this.controller.enqueue({
      type: "reasoning-delta",
      id: this.activeId!,
      delta,
    });
  }

  get hasEmittedText(): boolean {
    return this.activeKind === "text" || this.emittedText;
  }

  closeActive(): void {
    if (this.activeKind === null || this.activeId === null) return;
    const kind = this.activeKind;
    const id = this.activeId;
    this.activeKind = null;
    this.activeId = null;
    this.controller.enqueue({
      type: kind === "text" ? "text-end" : "reasoning-end",
      id,
    });
  }
}

function buildCallWarnings(
  callOptions: LanguageModelV4CallOptions,
): SharedV4Warning[] {
  const warnings: SharedV4Warning[] = [];
  for (const field of SAMPLING_FIELDS) {
    if (callOptions[field] !== undefined) {
      warnings.push({
        type: "unsupported",
        feature: field,
        details: "Antigravity ACP does not expose per-call sampling controls",
      });
    }
  }
  return warnings;
}

async function resolveMcpServers(
  option: AcpMcpServersOption | undefined,
) {
  if (option === undefined) return [];
  const list = typeof option === "function" ? await option() : option;
  return list.map((server) => ({
    name: server.name,
    command: server.command,
    args: [...server.args],
    env: server.env.map((entry) => ({
      name: entry.name,
      value: entry.value,
    })),
  }));
}

function hasAnyRelayEnv(server: AcpMcpServer): boolean {
  return server.env.some(({ name }) => /^IVA_(?:FACTORY|MEDIA|TOOL)_RELAY_/u.test(name));
}

type OwnerRelayKind = "owner_dm" | "owner_factory_group";

// Only consult the installation-built MCP spec, never inherited env or prompt data.
function classifyOwnerRelayPins(
  server: AcpMcpServer,
  vault: string,
): OwnerRelayKind | null {
  const pins = new Map(server.env.map(({ name, value }) => [name, value]));
  const user = pins.get("IVA_USER_ID") ?? "";
  const chat = pins.get("IVA_CHAT_ID") ?? "";
  if (
    pins.size !== server.env.length || pins.get("IVA_SCOPE_ROLE") !== "owner" ||
    pins.get("IVA_SCOPE_ID") !== "owner" || pins.get("IVA_SCOPE_VAULT") !== vault ||
    !/^[1-9]\d*$/u.test(user) || hasAnyRelayEnv(server)
  ) return null;
  if (chat === user && pins.get("IVA_OWNER_FACTORY_GROUP") !== "1") return "owner_dm";
  const factoryGroup = ownerFactoryGroupId({
    OWNER_FACTORY_GROUP_ID: pins.get("OWNER_FACTORY_GROUP_ID"),
  });
  return pins.get("IVA_OWNER_FACTORY_GROUP") === "1" &&
    factoryGroup !== null && chat === factoryGroup
    ? "owner_factory_group"
    : null;
}

/**
 * Resolves the explicit per-turn tool allowlist for the Landlock parent HTTP relay.
 * Separates pinned owner DMs (factory tools + `build_owner_digest`) from owner factory groups
 * (factory tools only), and returns `null` for non-owner or improperly pinned turns.
 */
export function resolveLandlockOwnerRelayTools(
  server: AcpMcpServer,
  vault: string,
  requestedTools?: readonly string[],
): readonly string[] | null {
  const kind = classifyOwnerRelayPins(server, vault);
  if (kind === null) return null;
  const ceiling: readonly string[] =
    kind === "owner_dm" ? OWNER_DM_RELAY_TOOL_NAMES : OWNER_FACTORY_TOOL_NAMES;
  if (requestedTools === undefined) return [...ceiling];
  const ceilingSet = new Set(ceiling);
  const filtered: string[] = [];
  for (const name of requestedTools) {
    if (ceilingSet.has(name) && !filtered.includes(name)) filtered.push(name);
  }
  return filtered;
}

function hasScopedRelayPins(server: AcpMcpServer, role: TelegramRole, vault: string): boolean {
  const pins = new Map(server.env.map(({ name, value }) => [name, value]));
  const chat = pins.get("IVA_CHAT_ID") ?? "";
  return (
    pins.size === server.env.length &&
    pins.get("IVA_SCOPE_ROLE") === role &&
    pins.get("IVA_SCOPE_VAULT") === vault &&
    chat.length > 0 &&
    !hasAnyRelayEnv(server)
  );
}

export function hasOwnerDmRelayPins(server: AcpMcpServer, vault: string): boolean {
  const pins = new Map(server.env.map(({ name, value }) => [name, value]));
  const user = pins.get("IVA_USER_ID") ?? "";
  const chat = pins.get("IVA_CHAT_ID") ?? "";
  return (
    pins.size === server.env.length &&
    pins.get("IVA_SCOPE_ROLE") === "owner" &&
    pins.get("IVA_SCOPE_ID") === "owner" &&
    pins.get("IVA_SCOPE_VAULT") === vault &&
    pins.get("IVA_OWNER_FACTORY_GROUP") !== "1" &&
    /^[1-9]\d*$/u.test(user) &&
    chat === user &&
    !hasAnyRelayEnv(server)
  );
}

function parseSessionId(raw: unknown, method: string): string {
  if (!isRecord(raw)) {
    throw new AntigravityAcpError(
      `Antigravity ACP ${method} returned a malformed response`,
    );
  }
  const sessionId = asString(raw.sessionId);
  if (sessionId === undefined) {
    throw new AntigravityAcpError(
      `Antigravity ACP ${method} returned no sessionId`,
    );
  }
  return sessionId;
}

function isRecoverableResumeError(error: unknown, proc: AcpProcess): boolean {
  if (proc.isExited) return false;
  if (error instanceof AntigravityAcpError && error.authRequired) return false;
  return error instanceof AntigravityAcpError;
}

// ─── Core Turn Execution ─────────────────────────────────────────────────────

async function runAcpTurn(params: {
  readonly model: string;
  readonly callOptions: LanguageModelV4CallOptions;
  readonly modelOptions: AntigravityAcpModelOptions;
  readonly signal: AbortSignal;
  readonly controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>;
}): Promise<void> {
  const { model, callOptions, modelOptions, signal, controller } = params;
  const normalizedSessionId = (modelOptions.sessionId ?? "").trim();
  const isDurable =
    normalizedSessionId.length > 0 &&
    callOptions.responseFormat?.type !== "json";

  const releaseLock = isDurable
    ? await acquireSessionTurnLock(normalizedSessionId, signal)
    : undefined;

  let proc: AcpProcess | undefined;
  let relay: Awaited<ReturnType<typeof startFactoryHandoffRelay>> | undefined;
  let mediaRelay: Awaited<ReturnType<typeof startPrivilegedToolRelay>> | undefined;
  let ivaRelay: Awaited<ReturnType<typeof startPrivilegedToolRelay>> | undefined;
  const closeRelays = async () => {
    await Promise.allSettled([relay?.close(), mediaRelay?.close(), ivaRelay?.close()]);
  };
  let acpSessionId: string | undefined;
  let cancelGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  try {
    if (signal.aborted) throw abortReasonOf(signal);

    const inheritedEnv = modelOptions.env ?? process.env;
    const permissions = parsePermissionProfile(
      modelOptions.permissions,
      inheritedEnv,
    );
    const locked = inheritedEnv.IVA_LANDLOCK_SANDBOX === "1";
    const extracted = extractPromptParts(
      modelOptions.scoped ? scopedDelivery(callOptions.prompt) : callOptions.prompt,
    );
    const builtins = locked ? await modelOptions.landlockMcp?.() : undefined;
    const mcpServers = await resolveMcpServers(locked ? builtins?.servers : modelOptions.mcpServers);

    if (signal.aborted) throw abortReasonOf(signal);

    const controlTimeoutMs =
      modelOptions.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    const promptTimeoutMs =
      modelOptions.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
    const cancelGraceMs = modelOptions.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    const exitGraceMs = modelOptions.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS;
    const thinkingEffort = resolveThinkingEffort(
      modelOptions.thinkingEffort,
      callOptions.reasoning,
      callOptions.providerOptions,
    );
    const modelRouting = resolveAcpModelRouting(
      model,
      callOptions.providerOptions,
    );
    const requestedModel = modelRouting.requestedModel;
    const primaryModel = modelRouting.primaryModel;
    const fallbackModel = modelRouting.fallbackModel;
    let activeModel = requestedModel;
    let actualModelUsed = requestedModel;
    let fallbackUsed = false;

    const args = buildAcpArgs(
      modelOptions.baseArgs ?? [],
      permissions,
      modelOptions.disableTelemetry ?? false,
      modelOptions.addDirs ?? [],
      modelOptions.disableDefaultCustomizations ?? false,
    );

    const allowedSandboxMcpServers = new Set(
      mcpServers
        .map((server) => server.name)
        .filter((name) => TRUSTED_SANDBOX_MCP_SERVERS.has(name)),
    );

    const launch = locked
      ? lockedLaunch(modelOptions, inheritedEnv, args, builtins?.readOnly ?? [])
      : unlockedLaunch(modelOptions, inheritedEnv, args);
    const { cwd } = launch;

    const emitter = new AcpStreamEmitter(controller);
    let streamingActive = false;
    let streamedUsage: AcpUsage | undefined;

    const notificationHandler = (method: string, notificationParams: unknown): void => {
      if (!streamingActive) return;
      if (
        method !== "session/update" ||
        !isRecord(notificationParams) ||
        !isRecord(notificationParams.update)
      ) {
        return;
      }
      const update = notificationParams.update;
      const kind = asString(update.sessionUpdate);
      if (kind === "agent_message_chunk") {
        emitter.pushText(extractChunkText(update));
      } else if (kind === "agent_thought_chunk") {
        emitter.pushReasoning(extractChunkText(update));
      } else if (
        kind === "tool_call" ||
        kind === "tool_call_update" ||
        kind === "plan"
      ) {
        const progress = formatAcpActivityProgress(kind, update);
        if (progress.length > 0) emitter.pushReasoning(progress);
      } else if (kind === "usage_update") {
        const parsed = parseAcpUsage(update.usage ?? update);
        if (parsed !== undefined) streamedUsage = parsed;
      }
    };

    const startProcess = (): AcpProcess => {
      const started = new AcpProcess({
        ...launch,
        permissions,
        allowedSandboxMcpServers,
        exitGraceMs,
      });
      started.setNotificationHandler(notificationHandler);
      return started;
    };
    proc = startProcess();

    const triggerAbort = (): void => {
      void closeRelays();
      const current = proc;
      if (current === undefined) return;
      if (acpSessionId !== undefined) {
        current.notify("session/cancel", { sessionId: acpSessionId });
        if (cancelGraceTimer === undefined) {
          cancelGraceTimer = setTimeout(() => {
            void proc?.close();
          }, cancelGraceMs);
          cancelGraceTimer.unref();
        }
      } else {
        void current.close();
      }
    };

    onAbort = triggerAbort;
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      triggerAbort();
      throw abortReasonOf(signal);
    }

    const initializeProcess = async (target: AcpProcess): Promise<void> => {
      await target.request(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: "iva", version: "1.0.0" },
        },
        controlTimeoutMs,
      );
      if (signal.aborted) throw abortReasonOf(signal);
    };
    await initializeProcess(proc);

    const store = isDurable ? resolveSessionStore(modelOptions) : undefined;
    const savedSession =
      isDurable && store !== undefined
        ? store.get(normalizedSessionId)
        : undefined;

    if (locked && modelOptions.scope) {
      const superbotTargets = mcpServers.filter(s => s.name === "superbot-tools");
      if (superbotTargets.length === 1) {
        const superbotTarget = superbotTargets[0];
        const allowedOwnerTools =
          modelOptions.scope.role === "owner" && builtins?.ownerFactoryCall !== undefined
            ? resolveLandlockOwnerRelayTools(superbotTarget, cwd, builtins?.ownerRelayTools)
            : null;
        const canMedia =
          builtins?.superbotMediaRelay !== undefined &&
          hasScopedRelayPins(superbotTarget, modelOptions.scope.role, cwd);
        if (allowedOwnerTools !== null && allowedOwnerTools.length > 0 && builtins?.ownerFactoryCall) {
          relay = await startFactoryHandoffRelay(builtins.ownerFactoryCall, {
            allowedTools: allowedOwnerTools,
          });
          if (signal.aborted) throw abortReasonOf(signal);
        }
        if (canMedia) {
          const canOwnerDmTools =
            modelOptions.scope.role === "owner" &&
            modelOptions.scope.id === "owner" &&
            hasOwnerDmRelayPins(superbotTarget, cwd);
          const effectiveAllowedTools = canOwnerDmTools
            ? builtins.superbotMediaRelay!.allowedTools
            : new Set(
                [...builtins.superbotMediaRelay!.allowedTools].filter(
                  (tool) => !OWNER_DM_PRIVILEGED_TOOL_SET.has(tool),
                ),
              );
          mediaRelay = await startPrivilegedToolRelay(
            effectiveAllowedTools,
            builtins.superbotMediaRelay!.callTool,
          );
          if (signal.aborted) throw abortReasonOf(signal);
        }
        if (relay) {
          superbotTarget.env.push(
            { name: "IVA_FACTORY_RELAY_URL", value: relay.url },
            { name: "IVA_FACTORY_RELAY_TOKEN", value: relay.token },
          );
        }
        if (mediaRelay) {
          superbotTarget.env.push(
            { name: "IVA_MEDIA_RELAY_URL", value: mediaRelay.url },
            { name: "IVA_MEDIA_RELAY_TOKEN", value: mediaRelay.token },
          );
        }
      }
      if (modelOptions.scope.role === "owner" && builtins?.ivaToolRelay) {
        const ivaTargets = mcpServers.filter(s => s.name === "iva-tools");
        if (ivaTargets.length === 1 && hasScopedRelayPins(ivaTargets[0], "owner", cwd)) {
          ivaRelay = await startPrivilegedToolRelay(
            builtins.ivaToolRelay.allowedTools,
            builtins.ivaToolRelay.callTool,
          );
          if (signal.aborted) throw abortReasonOf(signal);
          ivaTargets[0].env.push(
            { name: "IVA_TOOL_RELAY_URL", value: ivaRelay.url },
            { name: "IVA_TOOL_RELAY_TOKEN", value: ivaRelay.token },
          );
        }
      }
    }

    const createNewSession = async (target: AcpProcess): Promise<string> => {
      const newParams: JsonRecord = { cwd, mcpServers };
      if (extracted.systemPrompt.length > 0) {
        newParams._meta = {
          antigravity: {
            systemPrompt: {
              append: extracted.systemPrompt,
            },
          },
        };
      }
      const rawNew = await target.request(
        "session/new",
        newParams,
        controlTimeoutMs,
      );
      return parseSessionId(rawNew, "session/new");
    };

    const openSession = async (
      target: AcpProcess,
      resumeSessionId?: string,
    ): Promise<{ readonly sessionId: string; readonly didResume: boolean }> => {
      if (resumeSessionId !== undefined) {
        try {
          const rawResumed = await target.request(
            "session/resume",
            {
              sessionId: resumeSessionId,
              cwd,
              mcpServers,
            },
            controlTimeoutMs,
          );
          return {
            sessionId: parseSessionId(rawResumed, "session/resume"),
            didResume: true,
          };
        } catch (resumeError) {
          if (signal.aborted) throw abortReasonOf(signal);
          if (!isRecoverableResumeError(resumeError, target)) {
            throw resumeError;
          }
          // ResumeFallback: stale or deleted ACP session falls back cleanly to a fresh session/new.
        }
      }
      return { sessionId: await createNewSession(target), didResume: false };
    };

    const opened = await openSession(proc, savedSession?.acpSessionId);
    acpSessionId = opened.sessionId;
    let didResume = opened.didResume;
    const originallyResumed = opened.didResume;

    if (signal.aborted) throw abortReasonOf(signal);

    let resolvedThoughtLevel: AcpThinkingEffort | undefined;
    const applyModelConfig = async (modelId: string): Promise<unknown> => {
      if (modelId.length === 0) return undefined;
      return proc!.request(
        "session/set_config_option",
        {
          sessionId: acpSessionId!,
          configId: "model",
          value: modelId,
        },
        controlTimeoutMs,
      );
    };
    const applyThoughtLevel = async (modelConfigResult: unknown): Promise<void> => {
      resolvedThoughtLevel = resolveAcpThoughtLevel(
        thinkingEffort,
        modelConfigResult,
        modelOptions.maxEffort,
      ) as AcpThinkingEffort | undefined;
      if (resolvedThoughtLevel !== undefined) {
        try {
          await proc!.request(
            "session/set_config_option",
            {
              sessionId: acpSessionId!,
              configId: "thought_level",
              value: resolvedThoughtLevel,
            },
            controlTimeoutMs,
          );
        } catch (error) {
          if (modelOptions.maxEffort !== undefined || !isUnsupportedThoughtLevelError(error)) throw error;
        }
      }
    };

    const persistSession = (): void => {
      if (!isDurable || store === undefined) return;
      if (acpSessionId === undefined) {
        throw new AntigravityAcpError("Antigravity ACP session was not opened");
      }
      store.set(normalizedSessionId, {
        acpSessionId,
        model: actualModelUsed || "default",
        ...(resolvedThoughtLevel !== undefined
          ? { thoughtLevel: resolvedThoughtLevel }
          : {}),
      });
    };

    const restartExitedProcess = async (): Promise<void> => {
      if (proc === undefined || proc.isWritable) return;
      const previousSessionId = acpSessionId;
      const previousProcess = proc;
      await previousProcess.close();
      proc = startProcess();
      await initializeProcess(proc);
      const reopened = await openSession(proc, previousSessionId);
      acpSessionId = reopened.sessionId;
      didResume = reopened.didResume;
    };

    const switchToPrimaryModel = async (): Promise<void> => {
      fallbackUsed = true;
      const targetModel = fallbackModel.length > 0 ? fallbackModel : primaryModel;
      activeModel = targetModel;
      actualModelUsed = targetModel;
      streamedUsage = undefined;
      if (signal.aborted) throw abortReasonOf(signal);
      await restartExitedProcess();
      if (signal.aborted) throw abortReasonOf(signal);
      const modelConfigResult = await applyModelConfig(activeModel);
      await applyThoughtLevel(modelConfigResult);
      persistSession();
    };

    const canFallbackToPrimary = (error: unknown): error is AntigravityAcpError =>
      requestedModel !== primaryModel &&
      !fallbackUsed &&
      error instanceof AntigravityAcpError &&
      !signal.aborted &&
      !error.authRequired &&
      !emitter.hasEmittedText;

    let initialModelConfigResult: unknown;
    try {
      initialModelConfigResult = await applyModelConfig(activeModel);
    } catch (error) {
      if (!canFallbackToPrimary(error)) throw error;
      await switchToPrimaryModel();
    }
    if (!fallbackUsed) await applyThoughtLevel(initialModelConfigResult);

    if (signal.aborted) throw abortReasonOf(signal);
    persistSession();

    const buildCurrentPromptBlocks = () =>
      buildPromptBlocks(extracted, {
        includeHistory:
          !modelOptions.scoped && (!originallyResumed || !didResume),
        responseFormat: callOptions.responseFormat,
      });
    let promptBlocks = buildCurrentPromptBlocks();

    const executePrompt = async (blocks: typeof promptBlocks): Promise<unknown> => {
      streamingActive = true;
      try {
        return await proc!.request(
          "session/prompt",
          {
            sessionId: acpSessionId!,
            prompt: blocks,
          },
          promptTimeoutMs,
          { resetOnActivity: true },
        );
      } finally {
        streamingActive = false;
        if (cancelGraceTimer !== undefined) {
          clearTimeout(cancelGraceTimer);
          cancelGraceTimer = undefined;
        }
      }
    };

    let rawPromptResult: unknown;
    try {
      rawPromptResult = await executePrompt(promptBlocks);
    } catch (error) {
      if (signal.aborted) throw abortReasonOf(signal);
      proc.notify("session/cancel", { sessionId: acpSessionId });
      if (!canFallbackToPrimary(error)) throw error;
      await switchToPrimaryModel();
      if (signal.aborted) throw abortReasonOf(signal);
      promptBlocks = buildCurrentPromptBlocks();
      rawPromptResult = await executePrompt(promptBlocks);
    }

    if (signal.aborted) throw abortReasonOf(signal);

    const rawStopReason =
      isRecord(rawPromptResult) &&
      typeof rawPromptResult.stopReason === "string"
        ? rawPromptResult.stopReason
        : "end_turn";
    const resultUsage = isRecord(rawPromptResult)
      ? parseAcpUsage(rawPromptResult.usage)
      : undefined;
    const usage = toLanguageModelUsage(resultUsage ?? streamedUsage);

    await closeRelays();
    if (!isDurable && !proc.isExited) {
      await proc
        .request(
          "session/close",
          { sessionId: acpSessionId },
          Math.min(controlTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS),
        )
        .catch(() => undefined);
    }

    // Close the subprocess before emitting `finish` so consumers never observe
    // lingering child processes once the stream completes.
    const permissionDenials = proc.permissionDenials;
    await proc.close();

    if (signal.aborted) throw abortReasonOf(signal);

    emitter.closeActive();
    controller.enqueue({
      type: "response-metadata",
      id: acpSessionId,
      timestamp: new Date(),
      modelId: actualModelUsed || "default",
    });
    controller.enqueue({
      type: "finish",
      finishReason: mapStopReason(rawStopReason),
      usage,
      providerMetadata: {
        [ANTIGRAVITY_PROVIDER_ID]: {
          acpSessionId,
          stopReason: rawStopReason,
          resumed: didResume,
          permissionDenials,
          routedModel: actualModelUsed || "default",
          requestedModel: requestedModel || "default",
          primaryModel: primaryModel || "default",
          effort: resolvedThoughtLevel ?? thinkingEffort,
          fallbackUsed,
        },
      },
    });
    try {
      modelOptions.onTurnModelResolved?.({
        routedModel: actualModelUsed || "default",
        requestedModel: requestedModel || "default",
        primaryModel: primaryModel || "default",
        effort: resolvedThoughtLevel ?? thinkingEffort,
        fallbackUsed,
      });
    } catch {
      // Routing telemetry is best-effort and must never break delivery.
    }
    controller.close();
  } catch (error) {
    // RPC errors and stderr from the child can quote the entire MCP spec.
    if ((relay || mediaRelay || ivaRelay) && error instanceof AntigravityAcpError) {
      throw new AntigravityAcpError(
        relay ? "Antigravity ACP owner turn failed" : "Antigravity ACP relayed turn failed",
        { code: error.code, authRequired: error.authRequired, retryable: error.isRetryable },
      );
    }
    throw error;
  } finally {
    if (cancelGraceTimer !== undefined) {
      clearTimeout(cancelGraceTimer);
    }
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
    try {
      await closeRelays();
      await proc?.close();
    } finally {
      releaseLock?.();
    }
  }
}

function asAcpError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new AntigravityAcpError(String(error));
}

function createAcpStream(
  model: string,
  callOptions: LanguageModelV4CallOptions,
  modelOptions: AntigravityAcpModelOptions,
): LanguageModelV4StreamResult {
  const warnings = buildCallWarnings(callOptions);
  if (callOptions.abortSignal?.aborted === true) {
    return {
      stream: new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings });
          controller.error(abortReasonOf(callOptions.abortSignal));
        },
      }),
    };
  }

  const cancelled = new AbortController();
  const signal = callOptions.abortSignal
    ? AbortSignal.any([callOptions.abortSignal, cancelled.signal])
    : cancelled.signal;

  let completed = Promise.resolve();
  const stream = new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings });
      completed = runAcpTurn({
        model,
        callOptions,
        modelOptions,
        signal,
        controller,
      }).catch((error: unknown) => {
        if (!cancelled.signal.aborted) {
          controller.error(asAcpError(error));
        }
      });
    },
    async cancel(reason) {
      cancelled.abort(reason);
      await completed;
    },
  });

  return { stream };
}

/**
 * Creates a `LanguageModelV4` runtime adapter backed by the official unmodified
 * `agy acp` binary over stdio JSON-RPC 2.0 (ACP v1).
 */
export function makeAntigravityAcpModel(
  model: string,
  options: AntigravityAcpModelOptions = {},
): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: ANTIGRAVITY_PROVIDER_ID,
    modelId: model,
    supportedUrls: {},
    doStream: (callOptions: LanguageModelV4CallOptions) =>
      Promise.resolve(createAcpStream(model, callOptions, options)),
    doGenerate: (callOptions: LanguageModelV4CallOptions) =>
      generateViaStream(
        () => Promise.resolve(createAcpStream(model, callOptions, options)),
        callOptions.abortSignal,
      ),
  };
}

/** Gracefully closes all running `agy acp` subprocesses. */
export async function shutdownAllAcpProcesses(): Promise<void> {
  await Promise.allSettled([...activeProcesses].map((proc) => proc.close()));
}

/** Resets in-memory session queues, caches, and kills any active child processes (tests only). */
export function resetAcpRuntimeForTests(): void {
  for (const proc of [...activeProcesses]) {
    proc.forceKill();
  }
  activeProcesses.clear();
  sessionQueues.clear();
  storeCache.clear();
}
