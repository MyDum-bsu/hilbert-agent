// This file is the complete code grant inside a confined ACP turn. Keep it
// dependency-free. It must never load .env, local tools, plugins or user data.
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export const IVA_TOOLS_SERVER_NAME = "iva-tools";
export const IVA_TOOLS_SERVER_VERSION = "1.0.0";
export const ACP_MAX_TOOL_NAME_LENGTH = 64;
export const IVA_TOOLS_MCP_PREFIX = `mcp_${IVA_TOOLS_SERVER_NAME}_`;
export const ACP_MAX_IVA_TOOL_NAME_LENGTH =
  ACP_MAX_TOOL_NAME_LENGTH - IVA_TOOLS_MCP_PREFIX.length;
const ACP_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/u;
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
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

/** Forward only the current turn capability to the parent. */
export type BrokerToolsDispatcherOptions = {
  readonly excludeConnections?: readonly string[];
  readonly maxToolNameLength?: number;
};

export function createBrokerToolsDispatcher(
  brokerUrl: string,
  brokerToken: string,
  fetchImpl: typeof fetch = fetch,
  options: BrokerToolsDispatcherOptions = {},
): IvaToolsDispatcher {
  const base = brokerUrl.replace(/\/$/u, "");
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${brokerToken}`,
  };
  const excludeConnections = (options.excludeConnections ?? [])
    .map((name) => name.trim())
    .filter(Boolean);
  const maxToolNameLength =
    options.maxToolNameLength ?? ACP_MAX_IVA_TOOL_NAME_LENGTH;
  return {
    async listTools(): Promise<readonly McpToolDefinition[]> {
      const payload: Record<string, unknown> = {
        compact: true,
        excludeNativeHostTools: true,
        maxToolNameLength,
      };
      if (excludeConnections.length > 0) {
        payload.excludeConnections = excludeConnections;
      }
      const res = await fetchImpl(`${base}/iva/v1/broker/tools/list`, {
        method: "POST",
        redirect: "error",
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        throw new Error(`Tool broker listTools failed HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        tools?: readonly McpToolDefinition[];
      };
      return (data.tools ?? []).filter((tool) =>
        ACP_TOOL_NAME_PATTERN.test(`${IVA_TOOLS_MCP_PREFIX}${tool.name}`),
      );
    },
    async callTool(
      name: string,
      args: unknown,
      signal?: AbortSignal,
    ): Promise<McpToolResult> {
      const res = await fetchImpl(`${base}/iva/v1/broker/tools/call`, {
        method: "POST",
        redirect: "error",
        headers,
        body: JSON.stringify({ name, arguments: args ?? {} }),
        signal,
      });
      if (!res.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `Tool broker callTool failed HTTP ${res.status}`,
              }),
            },
          ],
        };
      }
      const data = (await res.json()) as {
        readonly output?: unknown;
        readonly isError?: boolean;
      };
      const text =
        typeof data.output === "string"
          ? data.output
          : JSON.stringify(data.output ?? null);
      return {
        ...(data.isError ? { isError: true } : {}),
        content: [{ type: "text", text }],
      };
    },
  };
}

export async function handleMcpLine(
  line: string,
  dispatcher: IvaToolsDispatcher,
  signal?: AbortSignal,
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
      const result = await dispatcher.callTool(
        params.name,
        params.arguments,
        signal,
      );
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

export async function pumpStdio(dispatcher: IvaToolsDispatcher) {
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const inFlight = new Map<string, AbortController>();
  const pending = new Set<Promise<void>>();

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      continue;
    }
    if (
      isRecord(parsed) &&
      parsed.method === "notifications/cancelled" &&
      isRecord(parsed.params) &&
      parsed.params.requestId !== undefined
    ) {
      const rid = parsed.params.requestId;
      const targetKey =
        typeof rid === "string" || typeof rid === "number"
          ? String(rid)
          : JSON.stringify(rid);
      inFlight.get(targetKey)?.abort(new Error("Cancelled by ACP client"));
      inFlight.delete(targetKey);
      continue;
    }
    const rawId = isRecord(parsed) ? parsed.id : undefined;
    const idKey =
      rawId === undefined
        ? null
        : typeof rawId === "string" || typeof rawId === "number"
          ? String(rawId)
          : JSON.stringify(rawId);
    const ac = new AbortController();
    if (idKey !== null) inFlight.set(idKey, ac);
    const task = handleMcpLine(trimmed, dispatcher, ac.signal)
      .then((response) => {
        if (response !== null) {
          process.stdout.write(`${JSON.stringify(response)}\n`);
        }
      })
      .catch(() => {
        if (idKey !== null)
          process.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rawId,
              error: { code: -32603, message: "Broker unavailable" },
            }) + "\n",
          );
      })
      .finally(() => {
        pending.delete(task);
        if (idKey !== null) inFlight.delete(idKey);
      });
    pending.add(task);
  }
  await Promise.allSettled(pending);
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const url = process.env.IVA_BROKER_URL ?? "";
  const token = process.env.IVA_BROKER_TOKEN ?? "";
  if (
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(url) ||
    !/^[\w-]{32}$/u.test(token)
  ) {
    throw new Error("No local tool grant");
  }
  await pumpStdio(createBrokerToolsDispatcher(url, token));
}
