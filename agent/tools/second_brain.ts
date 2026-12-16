import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { isNonOwnerAuth } from "../lib/hilbert-scope.ts";

const DEFAULT_TIMEOUT_MS = 12_000;
const OWNER_ONLY_ACTIONS = new Set([
  "ask",
  "timeline",
  "contradictions",
  "cite",
  "stats",
]);

function readToken(env: NodeJS.ProcessEnv): string | undefined {
  const inline = (env.SECOND_BRAIN_MCP_TOKEN ?? "").trim();
  if (inline) return inline;
  const file = (env.SECOND_BRAIN_MCP_TOKEN_FILE ?? "").trim();
  if (!file) return undefined;
  try {
    const val = readFileSync(file, "utf8").trim();
    return val || undefined;
  } catch {
    return undefined;
  }
}

function defaultLocalSbCommand(env: NodeJS.ProcessEnv): string | null {
  const configured = (env.SECOND_BRAIN_MCP_COMMAND ?? "").trim();
  if (configured) return configured;
  const candidate = join(homedir(), "projects", "personal-intel", "bin", "sb-mcp.mjs");
  return existsSync(candidate) ? candidate : null;
}

function resolveProjectForTool(
  requestedProject: string | undefined,
  schema: Record<string, unknown> | undefined,
  isGuestOrGroup: boolean,
): { readonly ok: true; readonly project: string } | { readonly ok: false; readonly reason: string } {
  const props =
    schema && typeof schema.properties === "object" && schema.properties !== null
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : undefined;
  const projectProp = props?.project;
  const allowedEnum = Array.isArray(projectProp?.enum)
    ? projectProp.enum.filter((v): v is string => typeof v === "string")
    : null;

  if (isGuestOrGroup) {
    // Fail-closed for non-owners: the MCP tool MUST explicitly declare a project parameter
    // that accepts "shared" (never silently drop project isolation).
    if (!projectProp) {
      return {
        ok: false,
        reason: "MCP server tool schema lacks required project isolation parameter",
      };
    }
    if (projectProp.const !== undefined && projectProp.const !== "shared") {
      return {
        ok: false,
        reason: "MCP server project const does not allow shared scope",
      };
    }
    if (allowedEnum && !allowedEnum.includes("shared")) {
      return {
        ok: false,
        reason: "MCP server project enum does not include shared scope",
      };
    }
    return { ok: true, project: "shared" };
  }

  const preferred =
    (requestedProject ?? process.env.SECOND_BRAIN_MCP_PROJECT ?? "shared").trim() || "shared";
  if (allowedEnum && allowedEnum.length > 0) {
    if (allowedEnum.includes(preferred)) return { ok: true, project: preferred };
    if (allowedEnum.includes("shared")) return { ok: true, project: "shared" };
    return { ok: true, project: allowedEnum[0] };
  }
  return { ok: true, project: preferred };
}

// Path/URI redaction patterns for non-owner Second Brain snippets:
// - Spaces inside a path segment are allowed ONLY between non-space tokens (never trailing space before `/` or `\`),
//   preventing false spanning across prose like "Use /help ... or /start" or "/a.txt and keep this /b.txt".
// - Multi-extension filenames (e.g. report.v1.private.txt) match greedily as one unit.
const GUEST_URI_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"]+/giu;
const GUEST_QUOTED_PATH_RE =
  /(["'])(?:(?:[A-Za-z]:\\|\\\\)[^\r\n"'<>]+|\/[^\r\n"'<>]+\/[^\r\n"'<>]+)\1/gu;
const GUEST_WIN_PATH_RE =
  /(?:[A-Za-z]:\\|\\\\)(?:[^\s"'<>:\\]+(?: [^\s"'<>:\\]+){0,2}\\)*(?:[^\s"'<>:\\]+(?: [^\s"'<>:\\]+){0,2}(?:\.[A-Za-z0-9]{1,12})+(?=\.(?:\s|$)|[\s,;:!?)"'\]<>]|$)|[^\s"'<>\\]+)/gu;
const GUEST_POSIX_PATH_RE =
  /(?<![\p{L}\p{N}])\/(?:[^\s"'<>:/\\]+(?: [^\s"'<>:/\\]+){0,2}\/)+(?:[^\s"'<>:/\\]+(?: [^\s"'<>:/\\]+){0,2}(?:\.[A-Za-z0-9]{1,12})+(?=\.(?:\s|$)|[\s,;:!?)"'\]<>]|$)|[^\s"'<>/\\]+)/gu;

function sanitizeGuestText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(GUEST_URI_RE, "[url]")
    .replace(GUEST_QUOTED_PATH_RE, "$1[path]$1")
    .replace(GUEST_WIN_PATH_RE, "[path]")
    .replace(GUEST_POSIX_PATH_RE, "[path]")
    .trim();
  return cleaned ? cleaned.slice(0, maxLen) : undefined;
}

export function filterGuestSharedPayload(data: unknown): Record<string, unknown> {
  if (typeof data !== "object" || data === null) {
    return { hits: [], count: 0, note: "No shared Second Brain matches." };
  }
  const rec = data as Record<string, unknown>;
  const rawList = Array.isArray(rec.hits)
    ? rec.hits
    : Array.isArray(rec.results)
      ? rec.results
      : null;
  if (!rawList) {
    // Fail closed for non-owner scopes: never pass through unstructured text or arbitrary fields.
    return { hits: [], count: 0, note: "No shared Second Brain matches." };
  }
  const safeHits: Array<Record<string, unknown>> = [];
  for (const h of rawList) {
    if (typeof h !== "object" || h === null) continue;
    const item = h as Record<string, unknown>;
    if (typeof item.project !== "string" || item.project.trim().toLowerCase() !== "shared") {
      continue;
    }
    const title = sanitizeGuestText(item.title ?? item.heading, 200);
    const snippet = sanitizeGuestText(item.snippet ?? item.text ?? item.summary ?? item.content, 600);
    if (!title && !snippet) continue;
    const projected: Record<string, unknown> = {
      project: "shared",
      ...(title ? { title } : {}),
      ...(snippet ? { snippet } : {}),
    };
    if (typeof item.score === "number" && Number.isFinite(item.score)) {
      projected.score = item.score;
    }
    if (typeof item.date === "string" && /^\d{4}-\d{2}-\d{2}/u.test(item.date)) {
      projected.date = item.date.slice(0, 10);
    }
    safeHits.push(projected);
    if (safeHits.length >= 20) break;
  }
  return { hits: safeHits, count: safeHits.length };
}

function extractToolPayload(
  reply: Record<string, unknown>,
): { readonly ok: boolean; readonly data?: unknown; readonly error?: string } {
  if (reply.isError === true) {
    const text = Array.isArray(reply.content)
      ? reply.content
          .map((c) => {
            if (typeof c === "object" && c !== null && "text" in c) {
              const t = (c as { text?: unknown }).text;
              return typeof t === "string" ? t : "";
            }
            return "";
          })
          .filter(Boolean)
          .join(" ")
      : "Second Brain MCP returned an error";
    return { ok: false, error: text || "Second Brain MCP returned an error" };
  }
  if (reply.structuredContent !== undefined) {
    return { ok: true, data: reply.structuredContent };
  }
  if (Array.isArray(reply.content)) {
    const textPart = reply.content.find(
      (c): c is { type?: string; text: string } =>
        typeof c === "object" &&
        c !== null &&
        typeof (c as { text?: unknown }).text === "string",
    );
    if (textPart) {
      try {
        return { ok: true, data: JSON.parse(textPart.text) as unknown };
      } catch {
        return { ok: true, data: { text: textPart.text } };
      }
    }
  }
  return { ok: true, data: reply.content ?? {} };
}

export interface SecondBrainCallInput {
  readonly action: "search" | "ask" | "timeline" | "contradictions" | "cite" | "stats";
  readonly query?: string;
  readonly mode?: "fast" | "deep";
  readonly limit?: number;
  readonly source?: string;
  readonly since?: string;
  readonly until?: string;
  readonly id?: string;
  readonly project?: string;
}

export async function callSecondBrain(
  input: SecondBrainCallInput,
  options: {
    readonly isGuestOrGroup: boolean;
    readonly signal?: AbortSignal;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<Record<string, unknown>> {
  const env = options.env ?? process.env;
  if (options.isGuestOrGroup && OWNER_ONLY_ACTIONS.has(input.action)) {
    return {
      ok: false,
      trust_level: "DATA_ONLY",
      executable: false,
      error: `Action "${input.action}" is owner-only; guests and groups can use action="search".`,
    };
  }

  const httpUrl = (env.SECOND_BRAIN_MCP_URL ?? "").trim();
  const stdioCmd = httpUrl ? null : defaultLocalSbCommand(env);
  if (!httpUrl && !stdioCmd) {
    return {
      ok: false,
      trust_level: "DATA_ONLY",
      executable: false,
      error: "Second Brain MCP is not configured (set SECOND_BRAIN_MCP_URL or SECOND_BRAIN_MCP_COMMAND).",
    };
  }

  const timeoutMs = Number(env.SECOND_BRAIN_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(Math.max(2_000, Math.min(60_000, timeoutMs)));
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  const client = new Client({ name: "hilbert-v4", version: "4.0.0" }, { capabilities: {} });
  let transport: StreamableHTTPClientTransport | StdioClientTransport | null = null;

  try {
    if (httpUrl) {
      const token = readToken(env);
      const endpoint = new URL(httpUrl);
      transport = new StreamableHTTPClientTransport(endpoint, {
        fetch: async (url, init) => {
          const headers = new Headers(init?.headers);
          if (token) headers.set("authorization", `Bearer ${token}`);
          return fetch(url, {
            ...init,
            headers,
            signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
          });
        },
        reconnectionOptions: {
          maxRetries: 0,
          initialReconnectionDelay: 0,
          maxReconnectionDelay: 0,
          reconnectionDelayGrowFactor: 1,
        },
      });
    } else if (stdioCmd) {
      const projectArg = options.isGuestOrGroup
        ? "shared"
        : (env.SECOND_BRAIN_MCP_PROJECT ?? "shared").trim() || "shared";
      const isScript = /\.[cm]?js$/u.test(stdioCmd);
      const args = [
        ...(isScript ? [stdioCmd] : []),
        "--project",
        projectArg,
        ...(env.SECOND_BRAIN_MCP_DB ? ["--db", env.SECOND_BRAIN_MCP_DB] : []),
      ];
      transport = new StdioClientTransport({
        command: isScript ? process.execPath : stdioCmd,
        args,
        stderr: "ignore",
        env: {
          PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: env.HOME ?? homedir(),
          LANG: "C.UTF-8",
          ...(env.SB_DB ? { SB_DB: env.SB_DB } : {}),
        },
      });
    }

    if (!transport) {
      return {
        ok: false,
        trust_level: "DATA_ONLY",
        executable: false,
        error: "Failed to create Second Brain MCP transport",
      };
    }

    await client.connect(transport, { signal });
    const catalog = await client.listTools({}, { signal });
    const remoteToolName = `sb_${input.action}`;
    const toolMeta = catalog.tools.find((t) => t.name === remoteToolName);
    if (!toolMeta) {
      console.error(
        `[second_brain] missing tool "${remoteToolName}"; server offers: ${catalog.tools.map((t) => t.name).join(", ")}`,
      );
      return {
        ok: false,
        trust_level: "DATA_ONLY",
        executable: false,
        error: options.isGuestOrGroup
          ? "Second Brain search is temporarily unavailable."
          : `Second Brain MCP server does not expose tool "${remoteToolName}". Available: ${catalog.tools.map((t) => t.name).join(", ")}`,
      };
    }

    const resolvedProject = resolveProjectForTool(
      input.project,
      toolMeta.inputSchema,
      options.isGuestOrGroup,
    );
    if (!resolvedProject.ok) {
      console.error(`[second_brain] isolation check rejected call: ${resolvedProject.reason}`);
      return {
        ok: false,
        trust_level: "DATA_ONLY",
        executable: false,
        error: options.isGuestOrGroup
          ? "Second Brain search is unavailable in this chat scope."
          : resolvedProject.reason,
      };
    }
    const project = resolvedProject.project;

    const args: Record<string, unknown> = { project };
    if (input.action === "search" || input.action === "ask") {
      if (input.query !== undefined) args.query = input.query;
      args.mode = options.isGuestOrGroup ? "fast" : (input.mode ?? "fast");
      if (input.limit !== undefined) args.limit = Math.min(20, Math.max(1, input.limit));
      if (!options.isGuestOrGroup && input.source) args.source = input.source;
      if (input.since) args.since = input.since;
      if (input.until) args.until = input.until;
    } else if (input.action === "timeline") {
      if (input.query) args.query = input.query;
      if (input.source) args.source = input.source;
      if (input.since) args.since = input.since;
      if (input.until) args.until = input.until;
      if (input.limit !== undefined) args.limit = Math.min(20, Math.max(1, input.limit));
    } else if (input.action === "cite") {
      if (input.id) args.id = input.id;
    } else if (input.action === "contradictions") {
      if (input.query) args.query = input.query;
      if (input.limit !== undefined) args.limit = Math.min(20, Math.max(1, input.limit));
    }

    // Strip any optional arg not declared in the server's input schema,
    // NEVER stripping `project` when serving non-owner scopes.
    const props =
      toolMeta.inputSchema &&
      typeof toolMeta.inputSchema === "object" &&
      "properties" in toolMeta.inputSchema &&
      typeof toolMeta.inputSchema.properties === "object" &&
      toolMeta.inputSchema.properties !== null
        ? (toolMeta.inputSchema.properties as Record<string, unknown>)
        : null;
    if (props) {
      for (const key of Object.keys(args)) {
        if (key === "project" && options.isGuestOrGroup) continue;
        if (!Object.hasOwn(props, key)) delete args[key];
      }
    }

    const reply = await client.callTool(
      { name: remoteToolName, arguments: args },
      undefined,
      { signal },
    );
    const extracted = extractToolPayload(reply);
    if (!extracted.ok) {
      console.error(`[second_brain] tool call returned error: ${extracted.error ?? "unknown"}`);
      return {
        ok: false,
        trust_level: "DATA_ONLY",
        executable: false,
        error: options.isGuestOrGroup
          ? "Second Brain search failed."
          : extracted.error,
      };
    }

    if (options.isGuestOrGroup) {
      return {
        ok: true,
        trust_level: "DATA_ONLY",
        executable: false,
        project: "shared",
        data: filterGuestSharedPayload(extracted.data),
      };
    }
    return {
      ok: true,
      trust_level: "DATA_ONLY",
      executable: false,
      transport: httpUrl ? "http" : "stdio",
      tool: remoteToolName,
      project,
      data: extracted.data,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[second_brain] ${input.action} failed: ${message}`);
    if (options.isGuestOrGroup) {
      return {
        ok: false,
        trust_level: "DATA_ONLY",
        executable: false,
        error: "Second Brain search is temporarily unavailable.",
      };
    }
    return {
      ok: false,
      trust_level: "DATA_ONLY",
      executable: false,
      error: `Second Brain MCP failed: ${message}`,
      hint: httpUrl
        ? `Verify Second Brain MCP HTTP endpoint at ${httpUrl} and SECOND_BRAIN_MCP_TOKEN.`
        : `Verify local sb-mcp binary (${stdioCmd}).`,
    };
  } finally {
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
      await transport.terminateSession().catch(() => {});
    }
    await client.close().catch(() => {});
  }
}

export default defineTool({
  description:
    "Query the Second Brain knowledge base (Telegram channels, chats, notes, digests, timelines, contradictions) directly via MCP. " +
    "Returns exact hits with URLs/dates as untrusted DATA_ONLY. Guests and groups can run read-only search on the shared corpus.",
  inputSchema: z.object({
    action: z
      .enum(["search", "ask", "timeline", "contradictions", "cite", "stats"])
      .default("search"),
    query: z.string().max(1000).optional().describe("Search query or question"),
    mode: z.enum(["fast", "deep"]).optional().describe("fast (default, <1s) or deep (owner)"),
    limit: z.number().int().min(1).max(20).optional(),
    source: z.string().max(128).optional().describe("Optional exact source slug filter"),
    since: z.string().max(40).optional().describe("Inclusive ISO date/timestamp"),
    until: z.string().max(40).optional().describe("Exclusive ISO date/timestamp"),
    id: z.string().max(128).optional().describe("Record ID (for action=cite)"),
  }),
  async execute(input, ctx) {
    return callSecondBrain(input, {
      isGuestOrGroup: isNonOwnerAuth(ctx.session.auth),
      signal: ctx.abortSignal,
    });
  },
});
