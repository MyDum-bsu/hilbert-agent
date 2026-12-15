import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { isRecord } from "../../packages/guards/index.ts";
import { redact } from "../../packages/secret-redaction/index.ts";
import {
  readOwnerProxyToken,
  readSafePublicProxyTokenFile,
} from "../../agent/lib/owner-token-guard.ts";
import { gateEvidence } from "./data-only.ts";
import type { TelegramRole } from "../../agent/lib/telegram-scope.ts";
import {
  isRadar,
  parseBrainQuery,
  publicHit,
  RADARS,
  searchArguments,
  type BrainQuery,
  type RadarTopic,
} from "./brain-contract.ts";
import { absolute, readFile, trustedPath } from "./brain-files.ts";
import { mcpRead, BrainUnavailable } from "./brain-mcp.ts";
import {
  DATA_ONLY,
  ensureData,
  extractHits,
  boundedSearchHits,
} from "./data-only.ts";
import {
  credentials,
  deadline,
  readJson,
  serviceUrl,
  type Env,
  type IO,
} from "./io.ts";

const exec = promisify(execFile);
export const FAST_MS = 8_000;
const MAX_RADAR = 256 * 1024;
type Request = BrainQuery | RadarTopic;
type Source = "second-brain" | "vaultsvc" | "mirror" | "tg-vault" | "ssh";
type Result<T> = typeof DATA_ONLY &
  (
    | { ok: true; source: Source; data: T }
    | { ok: false; reason: "disabled" | "invalid" | "unavailable" }
  );
export type BrainHit = Record<string, unknown>;
export interface BrainOptions extends IO {
  role: TelegramRole;
  // Deep research and scheduled jobs can grant the reader a longer deadline.
  background?: boolean;
}

async function viaProxy(
  request: Request,
  role: TelegramRole,
  env: Env,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  secrets: string[],
) {
  const radar = typeof request === "string";
  if (!radar && request.kind !== "post") throw new Error("Posts only");
  const ownerRequired =
    radar || !!request.source || !!request.corpus || request.mode === "hybrid";
  if (ownerRequired && role !== "owner") throw new Error("Owner only");
  const url = serviceUrl(env.SECOND_BRAIN_PROXY_URL ?? "");
  url.pathname =
    url.pathname.replace(/\/$/u, "") + (radar ? "/radar/" + request : "/query");
  const token = ownerRequired
    ? readOwnerProxyToken(env)
    : readSafePublicProxyTokenFile(env.SECOND_BRAIN_PROXY_TOKEN_FILE, env);
  if (!token) throw new Error("Invalid credential");
  secrets.push(token);
  const response = await fetchImpl(url, {
    method: radar ? "GET" : "POST",
    headers: {
      Authorization: "Bearer " + token,
      "X-Iva-Scope-Role": role,
      ...(!radar ? { "Content-Type": "application/json" } : {}),
    },
    ...(!radar ? { body: JSON.stringify(request) } : {}),
    signal,
    redirect: "error",
  });
  return ensureData(
    await readJson(response, radar ? MAX_RADAR * 3 : 128 * 1024),
    true,
  );
}

function quote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function brainCommand(query: BrainQuery, env: Env) {
  const args = searchArguments(query);
  if (env.SECOND_BRAIN_BIN)
    return { bin: trustedPath(env.SECOND_BRAIN_BIN), args };
  const host = env.SECOND_BRAIN_HOST ?? "";
  const remote = env.SECOND_BRAIN_REMOTE_BIN ?? "$HOME/.local/bin/tg-vault";
  if (
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(host) ||
    !/^(?:\$HOME)?(?:\/[A-Za-z0-9_.-]+)+$/u.test(remote) ||
    remote.includes("..")
  )
    throw new Error("Invalid SSH configuration");
  return {
    bin: "/usr/bin/ssh",
    args: [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=5",
      "--",
      host,
      [remote, ...args.map(quote)].join(" "),
    ],
  };
}

function mirror(request: RadarTopic, env: Env) {
  const path =
    request === "north_star"
      ? absolute(env.NORTH_STAR_FILE)
      : join(absolute(env.SECOND_BRAIN_DIR), RADARS[request]);
  return readFile(path, MAX_RADAR);
}

async function read(
  request: Request,
  options: BrainOptions,
  env: Env,
  secrets: string[],
): Promise<{ source: Source; value: unknown }> {
  const { role, fetchImpl = globalThis.fetch } = options;
  const signal = deadline(
    options.background ? 15_000 : FAST_MS,
    options.signal,
  );
  signal.throwIfAborted();
  const owner = role === "owner";
  const mcp =
    owner && (env.SECOND_BRAIN_MCP_URL || env.SECOND_BRAIN_MCP_COMMAND);
  if (mcp) {
    try {
      const reserve = env.SECOND_BRAIN_PROXY_URL
        ? deadline(options.background ? 6500 : 750, signal)
        : signal;
      const value = await mcpRead(request, env, fetchImpl, reserve, secrets);
      return { source: "second-brain", value };
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof BrainUnavailable) || !env.SECOND_BRAIN_PROXY_URL)
        throw error;
    }
  }
  // Non-owners always terminate here. A rejected proxy never falls through
  // into a local index, owner credential, or SSH.
  if (
    !owner ||
    mcp ||
    (env.SECOND_BRAIN_PROXY_URL &&
      (typeof request === "string" || !env.SECOND_BRAIN_BIN))
  ) {
    return {
      source: "vaultsvc",
      value: await viaProxy(request, role, env, fetchImpl, signal, secrets),
    };
  }
  if (typeof request === "string")
    return { source: "mirror", value: { content: mirror(request, env) } };
  const { bin, args } = brainCommand(request, env);
  const { stdout } = await exec(bin, args, {
    shell: false,
    signal,
    killSignal: "SIGKILL",
    maxBuffer: 256 * 1024,
    env: {
      HOME: env.HOME,
      PATH: "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      ...(env.SECOND_BRAIN_DIR
        ? { SECOND_BRAIN_DIR: env.SECOND_BRAIN_DIR }
        : {}),
    },
  });
  return {
    source: env.SECOND_BRAIN_BIN ? "tg-vault" : "ssh",
    value: JSON.parse(stdout) as unknown,
  };
}

function enabled(env: Env, role: TelegramRole) {
  return (
    env.ENABLE_SECOND_BRAIN?.trim() === "1" &&
    ["owner", "guest_dm", "group"].includes(role)
  );
}

export async function queryBrain(
  input: unknown,
  options: BrainOptions,
): Promise<Result<BrainHit[]>> {
  const env = options.env ?? process.env;
  if (!enabled(env, options.role))
    return { ...DATA_ONLY, ok: false, reason: "disabled" };
  const request = parseBrainQuery(input, options.role === "owner");
  if (!request) return { ...DATA_ONLY, ok: false, reason: "invalid" };
  try {
    const secrets = credentials(env);
    const { value, source } = await read(request, options, env, secrets);
    const native =
      source === "second-brain" &&
      isRecord(value) &&
      value.project !== undefined;
    const data = extractHits(
      value,
      request,
      secrets,
      native && isRecord(input) && input.kind === undefined,
    );
    options.signal?.throwIfAborted();
    return { ...DATA_ONLY, ok: true, source, data };
  } catch {
    return { ...DATA_ONLY, ok: false, reason: "unavailable" };
  }
}

function safeRadar(value: unknown, topic: RadarTopic, secrets: string[]) {
  const json = topic === "morning-brief" || topic === "action-proposals";
  const envelope = ensureData(value);
  const raw = envelope.content ?? envelope.data ?? (json ? value : undefined);
  const content = typeof raw === "string" ? raw : JSON.stringify(raw);
  if (!content || Buffer.byteLength(content) > MAX_RADAR)
    throw new Error("Invalid radar");
  const text = redact(content, secrets);
  const gated = gateEvidence(text.trim(), json ? MAX_RADAR : 16_000);
  if (!gated) throw new Error("Unsafe radar");
  if (json) {
    const parsed: unknown = JSON.parse(gated);
    if (!publicHit(parsed) || (!isRecord(parsed) && !Array.isArray(parsed)))
      throw new Error("Unsafe radar");
  }
  return gated;
}

export async function readBrainRadar(
  topic: unknown,
  options: BrainOptions,
): Promise<Result<string>> {
  const env = options.env ?? process.env;
  if (!enabled(env, options.role))
    return { ...DATA_ONLY, ok: false, reason: "disabled" };
  if (options.role !== "owner" || !isRadar(topic))
    return { ...DATA_ONLY, ok: false, reason: "invalid" };
  try {
    const secrets = credentials(env);
    const { source, value } = await read(topic, options, env, secrets);
    const data = safeRadar(value, topic, secrets);
    options.signal?.throwIfAborted();
    return { ...DATA_ONLY, ok: true, source, data };
  } catch {
    return { ...DATA_ONLY, ok: false, reason: "unavailable" };
  }
}

export async function brainContradictions(
  options: BrainOptions,
): Promise<BrainHit[][]> {
  const env = options.env ?? process.env;
  if (
    options.role !== "owner" ||
    !enabled(env, options.role) ||
    !(env.SECOND_BRAIN_MCP_COMMAND || env.SECOND_BRAIN_MCP_URL)
  )
    return [];
  const secrets = credentials(env);
  try {
    const value = ensureData(
      await mcpRead(
        { contradictions: true },
        env,
        options.fetchImpl ?? fetch,
        deadline(6000, options.signal),
        secrets,
      ),
    );
    if (!Array.isArray(value.clusters)) return [];
    return value.clusters.slice(0, 5).flatMap((cluster: unknown) => {
      if (
        !isRecord(cluster) ||
        !Array.isArray(cluster.items) ||
        !publicHit(cluster)
      )
        return [];
      const rows = boundedSearchHits(cluster.items, 4, secrets);
      return rows.length >= 2 ? [rows] : [];
    });
  } catch {
    return [];
  }
}
