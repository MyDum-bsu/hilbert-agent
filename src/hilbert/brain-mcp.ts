import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { isRecord } from "../../packages/guards/index.ts";
import { openAndReadRegularTokenFile } from "../../agent/lib/owner-token-guard.ts";
import type { BrainQuery, RadarTopic } from "./brain-contract.ts";
import { absolute, trustedPath } from "./brain-files.ts";
import { serviceUrl, type Env } from "./io.ts";

const MAX_BYTES = 640 * 1024;

// Only a missing read capability or an unavailable transport permits failover.
// A server can never suggest a different tool, endpoint, or privilege level.
export class BrainUnavailable extends Error {}

function mcpToken(env: Env) {
  const file = env.SECOND_BRAIN_MCP_TOKEN_FILE;
  if (!file) return undefined;
  const entry = openAndReadRegularTokenFile(file);
  const token = entry?.rawText.replace(/\r?\n$/u, "");
  if (
    !entry ||
    entry.stat.nlink !== 1 ||
    entry.stat.mode & 0o077 ||
    !token ||
    !/^[A-Za-z0-9._~+/-]+=*$/u.test(token)
  )
    throw new Error("Invalid MCP credential");
  return token;
}

function networkFailure(err: unknown) {
  if (!isRecord(err)) return false;
  const cause = isRecord(err.cause) ? err.cause : err;
  return [
    "ECONNREFUSED",
    "ENOENT",
    "ENOTFOUND",
    "EHOSTUNREACH",
    "ECONNRESET",
    "ETIMEDOUT",
    "EAI_AGAIN",
  ].includes(String(cause.code));
}

function httpTransport(
  endpoint: URL,
  token: string | undefined,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
) {
  if (
    !token &&
    !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
  )
    throw new Error("Missing remote MCP authentication");
  return new StreamableHTTPClientTransport(endpoint, {
    fetch: async (url, init) => {
      if (String(url) !== endpoint.href)
        throw new Error("Invalid MCP endpoint");
      // Read-only calls need no standing server notification subscription.
      if (init?.method === "GET") return new Response(null, { status: 405 });
      const headers = new Headers(init?.headers);
      if (token) headers.set("authorization", "Bearer " + token);
      // Only the SDK's session release can outlive the user turn. It has
      // no body and stays on the same authenticated endpoint.
      const budget =
        init?.method === "DELETE" ? AbortSignal.timeout(1500) : signal;
      const res = await fetchImpl(url, {
        ...init,
        headers,
        redirect: "manual",
        signal: init?.signal ? AbortSignal.any([budget, init.signal]) : budget,
      });
      if (!res.ok || res.redirected) {
        await res.body?.cancel();
        if (!res.redirected && [502, 503, 504].includes(res.status))
          throw new BrainUnavailable();
        throw new Error("Rejected MCP response");
      }
      if (!res.body) return res;
      let remaining = MAX_BYTES;
      return new Response(
        res.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, control) {
              remaining -= chunk.byteLength;
              if (remaining < 0) throw new Error("MCP response too large");
              control.enqueue(chunk);
            },
          }),
        ),
        { status: res.status, headers: res.headers },
      );
    },
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 0,
      maxReconnectionDelay: 0,
      reconnectionDelayGrowFactor: 1,
    },
  });
}

function transportFor(
  env: Env,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  secrets: string[],
) {
  if (env.SECOND_BRAIN_MCP_URL) {
    const token = mcpToken(env);
    if (token) secrets.push(token);
    return httpTransport(
      serviceUrl(env.SECOND_BRAIN_MCP_URL),
      token,
      fetchImpl,
      signal,
    );
  }
  const command = trustedPath(env.SECOND_BRAIN_MCP_COMMAND);
  const project = env.SECOND_BRAIN_MCP_PROJECT || "hilbert";
  if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(project) || project === "all")
    throw new Error("Invalid project");
  const cwd = env.SECOND_BRAIN_DIR
    ? trustedPath(env.SECOND_BRAIN_DIR, true)
    : "/";
  return new StdioClientTransport({
    ...(/\.[cm]?js$/u.test(command)
      ? { command: process.execPath, args: [command] }
      : { command }),
    cwd,
    stderr: "ignore",
    maxBufferSize: MAX_BYTES,
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      HOME: env.HOME || cwd,
      SB_PROJECT: project,
      ...(env.SECOND_BRAIN_MCP_DB
        ? { SB_DB: absolute(env.SECOND_BRAIN_MCP_DB) }
        : {}),
    },
  });
}

export async function mcpRead(
  request: BrainQuery | RadarTopic | { contradictions: true },
  env: Env,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  secrets: string[],
): Promise<unknown> {
  const client = new Client(
    { name: "hilbert", version: "3" },
    { capabilities: {} },
  );
  let transport;
  try {
    transport = transportFor(env, fetchImpl, signal, secrets);
    const options = { signal };
    await client.connect(transport, options);
    const server = client.getServerVersion()?.name;
    if (server !== "second-brain" && server !== "sb-mcp")
      throw new Error("Unexpected MCP server");
    const catalog = await client.listTools({}, options);
    const names =
      typeof request === "string"
        ? ["read_second_brain_radar", "sb_radar", "read_radar"]
        : "contradictions" in request
          ? ["sb_contradictions"]
          : [
              "query_second_brain",
              "sb_search",
              "second_brain_search",
              "search",
            ];
    const tool = names.flatMap((name) =>
      catalog.tools.filter((t) => t.name === name),
    )[0];
    if (!tool) throw new BrainUnavailable();
    if (
      tool.annotations?.readOnlyHint === false ||
      tool.annotations?.destructiveHint === true
    )
      throw new Error("Unsafe MCP operation");
    const args: Record<string, unknown> =
      typeof request === "string"
        ? { topic: request }
        : "contradictions" in request
          ? { limit: 5 }
          : { ...request };
    // Do not silently drop an unsupported filter and broaden a query.
    const props = tool.inputSchema.properties;
    const native =
      tool.name.startsWith("sb_") && props && Object.hasOwn(props, "project");
    if (native) {
      // v4 is capability-scoped. Never inherit an "all" server default or
      // accept a project in a model-provided argument.
      const project = env.SECOND_BRAIN_MCP_PROJECT || "hilbert";
      if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(project) || project === "all")
        throw new Error("Invalid project");
      args.project = project;
      if (tool.name === "sb_search")
        args.mode = args.mode === "hybrid" ? "deep" : "fast";
    }
    if (props && Object.keys(props).length) {
      for (const key of Object.keys(args)) {
        if (Object.hasOwn(props, key)) continue;
        if (
          (key === "kind" && args.kind === "post") ||
          (key === "mode" && args.mode === "fts")
        )
          delete args[key];
        else throw new BrainUnavailable();
      }
    }
    const reply = await client.callTool(
      { name: tool.name, arguments: args },
      undefined,
      options,
    );
    if (reply.isError) throw new Error("MCP read denied");
    if (native) {
      const data = reply.structuredContent;
      if (
        !isRecord(data) ||
        data.project !== args.project ||
        data.trust_level !== "DATA_ONLY" ||
        data.executable !== false
      )
        throw new Error("Mismatched MCP result");
      // The legacy reader supports several envelopes. Never let it prefer a
      // second, unscoped array over the native records checked below.
      if (
        tool.name === "sb_search" &&
        (!Array.isArray(data.hits) ||
          Object.hasOwn(data, "data") ||
          Object.hasOwn(data, "results"))
      )
        throw new Error("Invalid native retrieval envelope");
      if (
        Array.isArray(data.hits) &&
        data.hits.some(
          (h: unknown) =>
            !isRecord(h) ||
            (h.project !== args.project && h.project !== "shared"),
        )
      )
        throw new Error("Out-of-scope record");
      if (
        Array.isArray(data.clusters) &&
        data.clusters.some(
          (c: unknown) =>
            !isRecord(c) ||
            !Array.isArray(c.items) ||
            c.items.some(
              (h: unknown) =>
                !isRecord(h) ||
                (h.project !== args.project && h.project !== "shared"),
            ),
        )
      )
        throw new Error("Out-of-scope conflict");
      return data;
    }
    if (reply.structuredContent) return reply.structuredContent;
    const content: unknown[] = Array.isArray(reply.content)
      ? reply.content
      : [];
    const item = content[0];
    if (
      content.length !== 1 ||
      !isRecord(item) ||
      item.type !== "text" ||
      typeof item.text !== "string"
    )
      throw new Error("Invalid MCP data");
    const text = item.text;
    if (typeof request === "string" && !/^\s*[[{]/u.test(text))
      return { content: text };
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (signal.aborted || networkFailure(error)) throw new BrainUnavailable();
    throw error;
  } finally {
    // Closing the client also aborts the SDK's DELETE. Release in the
    // background first, preserving both the proxy budget and the session pool.
    const release =
      transport instanceof StreamableHTTPClientTransport && transport.sessionId
        ? transport.terminateSession()
        : Promise.resolve();
    void release.finally(() => client.close()).catch(() => {});
  }
}
