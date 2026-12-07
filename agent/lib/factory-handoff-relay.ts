import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export type OwnerFactoryCall = (name: string, args: unknown) => Promise<unknown>;

export const OWNER_FACTORY_TOOL_NAMES = Object.freeze([
  "prepare_factory_handoff",
  "read_factory_status",
  "factory_enqueue_draft",
  "factory_prioritize",
  "factory_pause_slot",
  "factory_unblock_slot",
] as const);
export const OWNER_DM_RELAY_TOOL_NAMES = Object.freeze([
  ...OWNER_FACTORY_TOOL_NAMES,
  "build_owner_digest",
] as const);
const OWNER_FACTORY_TOOL_NAME_SET: ReadonlySet<string> = new Set(OWNER_FACTORY_TOOL_NAMES);
const KNOWN_RELAY_TOOL_NAME_SET: ReadonlySet<string> = new Set(OWNER_DM_RELAY_TOOL_NAMES);

export type FactoryHandoffRelayOptions = {
  readonly allowedTools?: Iterable<string>;
};

export const MAX_HANDOFF_ENVELOPE_BYTES = 64 * 1024;
const DEADLINE_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A turn-local capability, not a proxy: the caller cannot select a destination or actor. */
export async function startFactoryHandoffRelay(
  callTool: OwnerFactoryCall,
  options?: FactoryHandoffRelayOptions,
) {
  const allowedToolSet: ReadonlySet<string> = (() => {
    if (options?.allowedTools === undefined) return OWNER_FACTORY_TOOL_NAME_SET;
    const set = new Set<string>();
    for (const name of options.allowedTools) {
      if (!KNOWN_RELAY_TOOL_NAME_SET.has(name)) {
        throw new Error(`Unsupported relay tool name: ${name}`);
      }
      set.add(name);
    }
    return set;
  })();
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  let closing: Promise<void> | undefined;
  // The stdio dispatcher processes one call at a time. Don't start a second
  // preview while an admitted call is still staging its confirmation card.
  let dispatching = false;
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.shouldKeepAlive = false;
    const reject = (status: number) => { res.writeHead(status).end(); };
    if (req.url !== "/call") return reject(404);
    if (req.method !== "POST") return reject(405);
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return reject(403);
    if (req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") return reject(415);
    if (Number(req.headers["content-length"]) > MAX_HANDOFF_ENVELOPE_BYTES) return reject(413);

    let body: unknown;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_HANDOFF_ENVELOPE_BYTES) return reject(413);
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
    } catch {
      return reject(400);
    }
    if (!isRecord(body) || Object.keys(body).length !== 2 || !isRecord(body.arguments) ||
        typeof body.name !== "string" || !allowedToolSet.has(body.name)) return reject(400);
    if (closing || req.socket.destroyed) return reject(503);
    if (dispatching) return reject(409);

    dispatching = true;
    try {
      const result = JSON.stringify(await callTool(body.name, body.arguments));
      if (Buffer.byteLength(result) > MAX_HANDOFF_ENVELOPE_BYTES) return reject(502);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(result);
    } catch {
      reject(502); // Never serialize a parent exception (it may contain credentials).
    } finally {
      dispatching = false;
    }
  }
  const server = createServer({ maxHeaderSize: 4096 }, (req, res) => {
    void handle(req, res).catch(() => res.destroy());
  });
  // Absolute lifetime, including partial headers, trickled bodies and a stalled dispatcher.
  server.on("connection", socket => {
    const deadline = setTimeout(() => socket.destroy(), DEADLINE_MS).unref();
    socket.once("close", () => clearTimeout(deadline));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected loopback listener");
  return {
    url: `http://127.0.0.1:${address.port}/call`, token,
    close(): Promise<void> {
      return closing ??= new Promise<void>(done => {
        server.close(() => done());
        server.closeAllConnections();
      });
    },
  };
}
