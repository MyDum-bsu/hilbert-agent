import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export type PrivilegedToolCall = (name: string, args: unknown) => Promise<unknown>;

export const DEEP_RESEARCH_TOOL_NAMES = Object.freeze([
  "start_deep_research",
  "check_deep_research",
] as const);

export const OWNER_WATCH_DIGEST_TOOL_NAMES = Object.freeze([
  "watchlist_add",
  "watchlist_remove",
  "watchlist_list",
  "watchlist_check_now",
  "build_owner_digest",
] as const);

export const OWNER_DM_PRIVILEGED_TOOL_NAMES = Object.freeze([
  ...DEEP_RESEARCH_TOOL_NAMES,
  ...OWNER_WATCH_DIGEST_TOOL_NAMES,
] as const);

export const MAX_PRIVILEGED_REQUEST_BYTES = 64 * 1024;
export const MAX_PRIVILEGED_RESPONSE_BYTES = 128 * 1024;
const DEFAULT_DEADLINE_MS = 120_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export type PrivilegedToolRelayOptions = {
  readonly deadlineMs?: number;
  readonly maxRequestBytes?: number;
  readonly maxResponseBytes?: number;
};

/**
 * Turn-local authenticated loopback capability broker for Landlocked builtin MCP tools.
 * Mirrors `startFactoryHandoffRelay`: caller cannot select a destination chat, actor,
 * vault root, or unapproved tool, and parent exceptions never leak across the boundary.
 */
export async function startPrivilegedToolRelay(
  allowedTools: ReadonlySet<string>,
  callTool: PrivilegedToolCall,
  options: PrivilegedToolRelayOptions = {},
) {
  const allowed = new Set(allowedTools);
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const maxRequestBytes = options.maxRequestBytes ?? MAX_PRIVILEGED_REQUEST_BYTES;
  const maxResponseBytes = options.maxResponseBytes ?? MAX_PRIVILEGED_RESPONSE_BYTES;
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  let closing: Promise<void> | undefined;
  let dispatching = false;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.shouldKeepAlive = false;
    const reject = (status: number) => {
      res.writeHead(status).end();
    };
    if (req.url !== "/call") return reject(404);
    if (req.method !== "POST") return reject(405);
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return reject(403);
    if (req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json")
      return reject(415);
    if (Number(req.headers["content-length"]) > maxRequestBytes) return reject(413);

    let body: unknown;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > maxRequestBytes) return reject(413);
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
    } catch {
      return reject(400);
    }
    if (
      !isRecord(body) ||
      Object.keys(body).length !== 2 ||
      typeof body.name !== "string" ||
      !allowed.has(body.name) ||
      !isRecord(body.arguments)
    ) {
      return reject(400);
    }
    if (closing || req.socket.destroyed) return reject(503);
    if (dispatching) return reject(409);

    dispatching = true;
    try {
      const result = JSON.stringify(await callTool(body.name, body.arguments));
      if (Buffer.byteLength(result) > maxResponseBytes) return reject(502);
      res
        .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
        .end(result);
    } catch {
      reject(502); // Never serialize a parent exception (it may contain credentials).
    } finally {
      dispatching = false;
    }
  }

  const server = createServer({ maxHeaderSize: 4096 }, (req, res) => {
    void handle(req, res).catch(() => res.destroy());
  });
  server.on("connection", (socket) => {
    const deadline = setTimeout(() => socket.destroy(), deadlineMs).unref();
    socket.once("close", () => clearTimeout(deadline));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected loopback listener");
  return {
    url: `http://127.0.0.1:${address.port}/call`,
    token,
    close(): Promise<void> {
      return (closing ??= new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }));
    },
  };
}
