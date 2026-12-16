import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { isRecord } from "../../packages/guards/index.ts";
import { isNonOwnerAuth } from "../lib/hilbert-scope.ts";

const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_OUTPUT_BYTES = 10 * 1024;
const MAX_HIT_CHARS = 500;
const MAX_HITS = 20;
const OWNER_ONLY_ACTIONS = new Set([
  "ask",
  "timeline",
  "contradictions",
  "cite",
  "stats",
]);

function readToken(env: NodeJS.ProcessEnv): string | undefined {
  const inline = (env.SECOND_BRAIN_MCP_TOKEN ?? "").trim();
  if (inline && env.HILBERT_SANDBOX_SCOPED_AUTH !== "1" && env.HQ_DRY_RUN !== "1") return inline;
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

const GUEST_URI_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"]+/giu;
const GUEST_QUOTED_PATH_RE =
  /(["'])(?:(?:[A-Za-z]:\\|\\\\)[^\r\n"'<>]+|\/[^\r\n"'<>]+\/[^\r\n"'<>]+)\1/gu;
const ALNUM_CHAR_RE = /[\p{L}\p{N}]/u;
const STOP_PATH_CHAR_RE = /[\r\n"'<>]/u;
const TRAILING_PUNCT_CHARS = ".,;:!?)]";
const FILE_EXT_RE = /\.(?:[A-Za-z][A-Za-z0-9]{0,11}|\d{3,4})$/u;
const VERSION_TOKEN_RE = /^v\d+(?:\.\d+)+$/iu;
const PROSE_STOPWORDS = new Set([
  "is", "are", "was", "were", "be", "been", "and", "or", "but", "in", "on", "at",
  "to", "for", "of", "with", "from", "by", "as", "the", "a", "an", "that", "this",
  "it", "has", "have", "had", "not", "no", "if", "then", "else", "when", "where",
  "и", "или", "но", "в", "на", "с", "из", "к", "от", "для", "по", "про", "что",
  "как", "это", "не", "без", "до", "после", "при", "над", "под",
]);

function stripTrailingPunct(token: string): string {
  // O(n) backward scan avoids quadratic regex backtracking on long punctuation runs.
  let end = token.length;
  while (end > 0 && TRAILING_PUNCT_CHARS.includes(token[end - 1])) {
    end -= 1;
  }
  return end === token.length ? token : token.slice(0, end);
}

function isFileExtToken(cleanWord: string): boolean {
  return !VERSION_TOKEN_RE.test(cleanWord) && FILE_EXT_RE.test(cleanWord);
}

function readNextToken(text: string, start: number, forbidden: string): number {
  let j = start;
  while (j < text.length) {
    const ch = text[j];
    if (/\s/u.test(ch) || STOP_PATH_CHAR_RE.test(ch) || forbidden.includes(ch)) break;
    j += 1;
  }
  return j;
}

function findUnquotedPathEnd(text: string, start: number, isWindows: boolean): number {
  const sep = isWindows ? "\\" : "/";
  const forbidden = isWindows ? ":\\" : ":/\\";
  let pos = isWindows
    ? text.startsWith("\\\\", start)
      ? start + 2
      : start + 3
    : start + 1;
  let sepCount = 1;

  // 1. Consume directory segments (`dir/` or `dir\`), allowing arbitrary spaces and dots INSIDE
  //    a segment (e.g. `John Paul Van Smith/`, `Acme.Inc Smith/`) while forbidding leading/trailing spaces.
  while (pos < text.length) {
    let nextSep = -1;
    for (let k = pos; k < text.length; k += 1) {
      const ch = text[k];
      if (ch === sep) {
        nextSep = k;
        break;
      }
      if (STOP_PATH_CHAR_RE.test(ch) || ch === ":" || (!isWindows && ch === "\\")) {
        break;
      }
    }
    if (nextSep <= pos) break;
    const seg = text.slice(pos, nextSep);
    if (/^\s|\s$/u.test(seg) || /\s{2,}/u.test(seg)) {
      break;
    }
    sepCount += 1;
    pos = nextSep + 1;
  }

  // Trailing-slash directory paths like `/data/Alice/private/` or `C:\Users\Alice\`:
  if (pos >= text.length || /\s/u.test(text[pos]) || STOP_PATH_CHAR_RE.test(text[pos])) {
    if (!isWindows && sepCount >= 3) return pos;
    if (isWindows && pos > start + 3) return pos;
    return -1;
  }

  // POSIX paths require at least two `/` (e.g. `/dir/file`); single `/help` commands stay untouched.
  if (!isWindows && sepCount < 2) return -1;

  // 2. Consume the final filename segment:
  //    Take the immediate token, then scan ahead across non-stopword tokens (up to 16 words)
  //    in case the filename contains spaces (e.g. `John.Smith Payroll.pdf`, `Private Archive.001`).
  //    Prose stopwords (`is`, `and`, `keep` after punctuation, etc.) terminate the filename cleanly.
  const tok0End = readNextToken(text, pos, forbidden);
  if (tok0End <= pos) return -1;
  const tok0Raw = text.slice(pos, tok0End);
  const tok0Clean = stripTrailingPunct(tok0Raw);
  const tok0HasExt = isFileExtToken(tok0Clean);
  let bestEnd = pos + tok0Clean.length;

  // If tok0 itself ended with trailing punctuation (e.g. `a.txt,`), do not scan past punctuation.
  if (tok0Clean.length === tok0Raw.length) {
    let scan = tok0End;
    let wordsChecked = 0;
    while (scan < text.length && text[scan] === " " && wordsChecked < 16) {
      const nextStart = scan + 1;
      if (nextStart >= text.length || /\s/u.test(text[nextStart])) break;
      const nextEnd = readNextToken(text, nextStart, forbidden);
      if (nextEnd <= nextStart) break;
      const rawWord = text.slice(nextStart, nextEnd);
      const cleanWord = stripTrailingPunct(rawWord);
      // Only stop on prose connectors when tok0 already carried a file extension;
      // otherwise spaced filenames like `Payroll for Alice.pdf` or `Отчёт для Ивана.pdf` continue to their extension.
      if (tok0HasExt && PROSE_STOPWORDS.has(cleanWord.toLowerCase())) break;
      if (isFileExtToken(cleanWord)) {
        bestEnd = nextStart + cleanWord.length;
        break;
      }
      if (cleanWord.length !== rawWord.length) break;
      scan = nextEnd;
      wordsChecked += 1;
    }
  }

  return bestEnd;
}

function redactUnquotedPaths(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const prev = i > 0 ? text[i - 1] : "";
    const boundaryOk = i === 0 || !ALNUM_CHAR_RE.test(prev);
    let end = -1;
    if (boundaryOk) {
      const isWinDrive =
        i + 2 < text.length &&
        /[A-Za-z]/u.test(text[i]) &&
        text[i + 1] === ":" &&
        text[i + 2] === "\\";
      const isWinUnc = text.startsWith("\\\\", i);
      if (isWinDrive || isWinUnc) {
        end = findUnquotedPathEnd(text, i, true);
      } else if (text[i] === "/") {
        end = findUnquotedPathEnd(text, i, false);
      }
    }
    if (end > i) {
      out += "[path]";
      i = end;
    } else {
      out += text[i];
      i += 1;
    }
  }
  return out;
}

function sanitizeGuestText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const step1 = value
    .replace(GUEST_URI_RE, "[url]")
    .replace(GUEST_QUOTED_PATH_RE, "$1[path]$1");
  const cleaned = redactUnquotedPaths(step1).trim();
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
    if (safeHits.length >= MAX_HITS) break;
  }
  return { hits: safeHits, count: safeHits.length };
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function excerpt(text: string, length: number): string {
  return text.slice(0, length).replace(/[\uD800-\uDBFF]$/u, "");
}

function compactHit(hit: unknown, budget: number): unknown {
  if (jsonBytes(hit) <= budget) return hit;
  if (!isRecord(hit)) return {};

  // Keep identifiers and citation URLs whole, reserving room for evidence.
  const out: Record<string, unknown> = {};
  for (const key of ["project", "id", "ref", "url", "source", "date", "event_time"]) {
    const value = hit[key];
    if (typeof value !== "string" && typeof value !== "number") continue;
    if (jsonBytes({ ...out, [key]: value }) <= budget / 2) out[key] = value;
  }
  for (const key of ["text", "snippet", "title", "search_context"]) {
    const value = hit[key];
    if (typeof value !== "string") continue;
    let part = excerpt(value, MAX_HIT_CHARS);
    while (part && jsonBytes({ ...out, [key]: part }) > budget) {
      part = excerpt(part, Math.floor(part.length / 2));
    }
    if (part) out[key] = part;
  }
  return out;
}

function compactResult(result: Record<string, unknown>): Record<string, unknown> {
  const data = result.data;
  const hits: unknown[] | undefined =
    isRecord(data) && Array.isArray(data.hits) ? data.hits : undefined;
  for (const hit of hits ?? []) {
    if (!isRecord(hit)) continue;
    for (const key of ["text", "search_context"]) {
      const value = hit[key];
      if (typeof value === "string" && value.length > MAX_HIT_CHARS) {
        hit[key] = excerpt(value, MAX_HIT_CHARS);
        result.truncated = true;
      }
    }
  }
  if (jsonBytes(result) <= MAX_OUTPUT_BYTES) return result;

  if (hits) {
    // The broker counts data.hits. Share the UTF-8 budget across all requested
    // hits after accounting for the envelope and each array separator.
    const kept = hits.slice(0, MAX_HITS);
    const compact = {
      ...result,
      truncated: true,
      data: { hits: [] as unknown[], count: kept.length },
    };
    const available = MAX_OUTPUT_BYTES - jsonBytes(compact);
    const perHit = Math.floor(available / Math.max(1, kept.length)) - 1;
    compact.data.hits = kept.map((hit) => compactHit(hit, perHit));
    if (jsonBytes(compact) <= MAX_OUTPUT_BYTES) return compact;
  }

  // Other MCP actions and errors can also contain unbounded text.
  const meta = { trust_level: "DATA_ONLY", executable: false, truncated: true };
  if (!result.ok) {
    return { ...meta, ok: false, error: excerpt(String(result.error), MAX_HIT_CHARS) };
  }
  // A single UTF-16 code unit can take six JSON bytes (e.g. an escaped control).
  const preview =
    isRecord(data) && typeof data.text === "string"
      ? { text: excerpt(data.text, 1_500) }
      : { preview: excerpt(typeof data === "string" ? data : JSON.stringify(data ?? {}), 1_500) };
  const compact = { ...result, truncated: true, data: preview };
  return jsonBytes(compact) <= MAX_OUTPUT_BYTES
    ? compact
    : { ...meta, ok: true, data: preview };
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
  readonly entity?: string;
  readonly query?: string;
  readonly mode?: "fast" | "deep";
  readonly limit?: number;
  readonly source?: string;
  readonly since?: string;
  readonly until?: string;
  readonly id?: string;
  readonly project?: string;
}

interface SecondBrainCallOptions {
  readonly isGuestOrGroup: boolean;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
}

export async function callSecondBrain(
  input: SecondBrainCallInput,
  options: SecondBrainCallOptions,
): Promise<Record<string, unknown>> {
  return compactResult(await requestSecondBrain(input, options));
}

async function requestSecondBrain(
  input: SecondBrainCallInput,
  options: SecondBrainCallOptions,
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

  if (input.action === "timeline" || input.action === "contradictions") {
    if (!input.entity?.trim() || input.entity.length > 256)
      return { ok: false, error: "invalid_entity" };
    if (
      input.action === "contradictions" &&
      input.limit !== undefined &&
      (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 10)
    )
      return { ok: false, error: "invalid_limit" };
  }
  const httpUrl = (env.SECOND_BRAIN_MCP_URL ?? "").trim();
  const stdioCmd =
    httpUrl || env.HILBERT_SANDBOX_SCOPED_AUTH === "1" || env.HQ_DRY_RUN === "1"
      ? null
      : defaultLocalSbCommand(env);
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

  const client = new Client({ name: "hilbert", version: "0.1.0" }, { capabilities: {} });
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
      if (input.limit !== undefined) args.limit = Math.min(MAX_HITS, Math.max(1, input.limit));
      if (!options.isGuestOrGroup && input.source) args.source = input.source;
      if (input.since) args.since = input.since;
      if (input.until) args.until = input.until;
    } else if (input.action === "timeline") {
      args.entity = input.entity;
      if (input.source) args.source = input.source;
      if (input.since) args.since = input.since;
      if (input.until) args.until = input.until;
      if (input.limit !== undefined) args.limit = Math.min(20, Math.max(1, input.limit));
    } else if (input.action === "cite") {
      if (input.id) args.id = input.id;
    } else if (input.action === "contradictions") {
      args.entity = input.entity;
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
      const data = extracted.data as { hits?: unknown; results?: unknown } | null;
      const hits = data?.hits ?? data?.results;
      if (
        !Array.isArray(hits) ||
        hits.some(
          (hit: unknown) =>
            !hit ||
            typeof hit !== "object" ||
            !("project" in hit) ||
            typeof hit.project !== "string" ||
            !hit.project.trim(),
        )
      )
        return {
          ok: false,
          error: "guest_payload_missing_project",
          trust_level: "DATA_ONLY",
          executable: false,
        };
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
    entity: z.string().max(256).optional(),
    query: z.string().max(1000).optional().describe("Search query or question"),
    mode: z.enum(["fast", "deep"]).optional().describe("fast (default, <1s) or deep (owner)"),
    limit: z.number().int().min(1).max(MAX_HITS).optional(),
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
