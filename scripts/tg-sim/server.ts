import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createTgSimLiveAdapter,
  type TgSimLiveAdapter,
} from "./live-adapter.ts";
import {
  MockTelegramServer,
  type SimulatedAttachment,
  type SimulatedChatState,
  type SimulatedMessage,
} from "./mock-telegram-server.ts";
import { getSimPreset, listSimPresets } from "./presets.ts";
import {
  DEFAULT_LIVE_TIMEOUT_MS,
  TgSimRuntimeError,
  driveTurn,
  exportChatToEvalScenario,
  validateLiveTargetUrl,
  type DriveTurnOptions,
  type TgSimMode,
  type XRayTelemetry,
} from "./runtime-bridge.ts";

const JSON_BODY_LIMIT_BYTES = 64 * 1024;
const DEFAULT_PORT = 8749;
const UI_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
const API_CSP = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const ATTACHMENT_CSP =
  "default-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const HTML_ATTACHMENT_CSP = [
  "sandbox",
  "default-src 'none'",
  "script-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

export interface TgSimWebServerOptions {
  mode?: TgSimMode;
  port?: number;
  targetUrl?: string;
  allowTargetUrl?: boolean;
  liveInProcess?: boolean;
  timeoutMs?: number;
  sandboxDataDir?: string;
  sandboxVaultDir?: string;
  model?: string;
  mockServer?: MockTelegramServer;
}

export interface TgSimWebCliOptions {
  mode: TgSimMode;
  port: number;
  targetUrl?: string;
  allowTargetUrl: boolean;
  liveInProcess: boolean;
  timeoutMs: number;
  sandboxDataDir?: string;
  sandboxVaultDir?: string;
  model?: string;
}

class TgSimWebError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = "TgSimWebError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function securityHeaders(
  contentSecurityPolicy: string,
): Record<string, string> {
  return {
    "content-security-policy": contentSecurityPolicy,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
  };
}

function sendBuffer(
  response: ServerResponse,
  status: number,
  body: Buffer | string,
  headers: Record<string, string>,
  contentSecurityPolicy = API_CSP,
): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  response.writeHead(status, {
    ...headers,
    ...securityHeaders(contentSecurityPolicy),
    "content-length": String(bytes.length),
  });
  response.end(bytes);
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string> = {},
): void {
  sendBuffer(
    response,
    status,
    JSON.stringify(value),
    {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
    API_CSP,
  );
}

function errorStatus(error: unknown): {
  code: string;
  message: string;
  status: number;
} {
  if (error instanceof TgSimWebError)
    return {
      code: error.code,
      message: error.message,
      status: error.statusCode,
    };
  if (error instanceof TgSimRuntimeError) {
    const status =
      error.code === "E_TG_SIM_EXPORT_EMPTY"
        ? 409
        : error.code === "E_TG_SIM_BUTTON_NOT_FOUND"
          ? 404
          : 400;
    return { code: error.code, message: error.message, status };
  }
  if (isObject(error) && typeof error.statusCode === "number") {
    return {
      code: typeof error.code === "string" ? error.code : "E_TG_SIM_ERROR",
      message: error instanceof Error ? error.message : "tg-sim request failed",
      status: error.statusCode,
    };
  }
  return {
    code: "E_TG_SIM_INTERNAL",
    message: error instanceof Error ? error.message : "internal tg-sim error",
    status: 500,
  };
}

function sendError(response: ServerResponse, error: unknown): void {
  const typed = errorStatus(error);
  try {
    if (response.destroyed) return;
    sendJson(response, typed.status, {
      ok: false,
      error: {
        code: typed.code,
        message: typed.message,
        status: typed.status,
      },
    });
  } catch {
    try {
      response.end();
    } catch {
      response.destroy();
    }
  }
}

function decodePathPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new TgSimWebError(
      "E_TG_SIM_BAD_PATH",
      "path component is not valid URI encoding",
      400,
    );
  }
}

function assertString(value: unknown, field: string, required: true): string;
function assertString(
  value: unknown,
  field: string,
  required?: false,
): string | undefined;
function assertString(
  value: unknown,
  field: string,
  required = false,
): string | undefined {
  if (value === undefined) {
    if (required)
      throw new TgSimWebError("E_TG_SIM_INPUT", `${field} is required`, 400);
    return undefined;
  }
  if (typeof value !== "string" || (required && value.length === 0))
    throw new TgSimWebError("E_TG_SIM_INPUT", `${field} must be a string`, 400);
  return value;
}

function optionalInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new TgSimWebError(
      "E_TG_SIM_INPUT",
      `${field} must be a non-negative integer`,
      400,
    );
  return value;
}

function rejectUnknownFields(
  body: Record<string, unknown>,
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!allowedSet.has(key))
      throw new TgSimWebError(
        "E_TG_SIM_INPUT",
        `unknown JSON field ${key}`,
        400,
      );
  }
}

function requireJsonContentType(request: IncomingMessage): void {
  const header = request.headers["content-type"];
  const value = Array.isArray(header) ? header.join(",") : header;
  if (
    typeof value !== "string" ||
    !value.toLowerCase().includes("application/json")
  )
    throw new TgSimWebError(
      "E_TG_SIM_CONTENT_TYPE",
      "POST chat endpoints require an application/json content type",
      415,
    );
}

async function readJsonBody(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  const lengthHeader = request.headers["content-length"];
  const declaredLength = Array.isArray(lengthHeader)
    ? Number(lengthHeader[0])
    : Number(lengthHeader);
  if (Number.isFinite(declaredLength) && declaredLength > JSON_BODY_LIMIT_BYTES)
    throw new TgSimWebError(
      "E_TG_SIM_PAYLOAD_TOO_LARGE",
      "JSON request body is too large",
      413,
    );
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const rawChunk of request) {
    const bytes =
      rawChunk instanceof Uint8Array
        ? Buffer.from(rawChunk)
        : typeof rawChunk === "string"
          ? Buffer.from(rawChunk, "utf8")
          : Buffer.alloc(0);
    size += bytes.length;
    if (size > JSON_BODY_LIMIT_BYTES)
      throw new TgSimWebError(
        "E_TG_SIM_PAYLOAD_TOO_LARGE",
        "JSON request body is too large",
        413,
      );
    chunks.push(bytes);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TgSimWebError(
      "E_TG_SIM_BAD_JSON",
      "request body is not valid JSON",
      400,
    );
  }
  if (!isObject(parsed))
    throw new TgSimWebError(
      "E_TG_SIM_BAD_JSON",
      "request body must be a JSON object",
      400,
    );
  return parsed;
}

function serializeAttachment(attachment: SimulatedAttachment) {
  return {
    fileId: attachment.fileId,
    fileUniqueId: attachment.fileUniqueId,
    kind: attachment.kind,
    filename: attachment.filename,
    mimeType: attachment.mimeType,
    size: attachment.bytes.length,
    url: `/api/attachments/${encodeURIComponent(attachment.fileId)}`,
  };
}

function serializeMessage(message: SimulatedMessage) {
  return {
    ...message,
    attachments: message.attachments.map(serializeAttachment),
  };
}

function serializeChat(chat: SimulatedChatState) {
  return {
    ...chat,
    messages: chat.messages.map(serializeMessage),
    attachments: chat.attachments.map(serializeAttachment),
  };
}

function roomSummary(chat: ReturnType<typeof serializeChat>) {
  return {
    key: chat.key,
    chatId: chat.chatId,
    type: chat.type,
    role: chat.role,
    actors: chat.actors,
    controls: chat.controls,
    ...(chat.topic ? { topic: chat.topic } : {}),
    messageCount: chat.messages.length,
  };
}

function validAttachmentId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(id);
}

function safeAttachmentMimeType(value: string): string {
  const mime = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    mime === "text/html" ||
    mime === "text/plain" ||
    mime === "application/pdf" ||
    mime === "application/json" ||
    mime === "image/png" ||
    mime === "image/jpeg" ||
    mime === "image/gif" ||
    mime === "image/webp" ||
    mime === "audio/ogg" ||
    mime === "audio/mpeg" ||
    mime === "audio/wav" ||
    mime === "video/mp4" ||
    mime === "video/webm"
  )
    return mime;
  return "application/octet-stream";
}

function safeFilename(value: string): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9._-]+/gu, "_")
    .replace(/^\.+/u, "")
    .slice(0, 120);
  return cleaned || "attachment.bin";
}

function parsePort(raw: string, source: string): number {
  if (!/^\d{1,5}$/u.test(raw))
    throw new TgSimWebError(
      "E_TG_SIM_CLI",
      `${source} must be a port number`,
      400,
    );
  const port = Number.parseInt(raw, 10);
  if (port < 0 || port > 65535)
    throw new TgSimWebError(
      "E_TG_SIM_CLI",
      `${source} must be between 0 and 65535`,
      400,
    );
  return port;
}

function parsePositiveInt(raw: string, source: string): number {
  if (!/^\d+$/u.test(raw))
    throw new TgSimWebError(
      "E_TG_SIM_CLI",
      `${source} must be a positive integer`,
      400,
    );
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new TgSimWebError(
      "E_TG_SIM_CLI",
      `${source} must be a positive integer`,
      400,
    );
  return value;
}

export function parseTgSimWebCliArgs(argv: string[]): TgSimWebCliOptions {
  const result: {
    mode?: TgSimMode;
    port?: number;
    targetUrl?: string;
    allowTargetUrl: boolean;
    liveInProcess: boolean;
    timeoutMs?: number;
    sandboxDataDir?: string;
    sandboxVaultDir?: string;
    model?: string;
  } = { allowTargetUrl: false, liveInProcess: false };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--"))
      throw new TgSimWebError(
        "E_TG_SIM_CLI",
        `unexpected positional argument ${item}`,
        400,
      );
    const key = item.slice(2);
    if (
      key !== "mode" &&
      key !== "port" &&
      key !== "target-url" &&
      key !== "allow-target-url" &&
      key !== "live-inprocess" &&
      key !== "timeout-ms" &&
      key !== "data-dir" &&
      key !== "vault-dir" &&
      key !== "model"
    )
      throw new TgSimWebError("E_TG_SIM_CLI", `unknown option --${key}`, 400);
    if (key === "allow-target-url") {
      result.allowTargetUrl = true;
      continue;
    }
    if (key === "live-inprocess") {
      result.liveInProcess = true;
      result.mode = "live";
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new TgSimWebError("E_TG_SIM_CLI", `--${key} requires a value`, 400);
    if (key === "mode") {
      if (value !== "mock" && value !== "live")
        throw new TgSimWebError(
          "E_TG_SIM_CLI",
          "--mode must be mock or live",
          400,
        );
      result.mode = value;
    } else if (key === "port") {
      result.port = parsePort(value, "--port");
    } else if (key === "timeout-ms") {
      result.timeoutMs = parsePositiveInt(value, "--timeout-ms");
    } else if (key === "data-dir") {
      result.sandboxDataDir = value;
    } else if (key === "vault-dir") {
      result.sandboxVaultDir = value;
    } else if (key === "model") {
      result.model = value;
    } else {
      result.targetUrl = value;
    }
    index += 1;
  }
  const envPort = process.env.TG_SIM_PORT;
  return {
    mode: result.mode ?? (result.liveInProcess ? "live" : "mock"),
    port:
      result.port ??
      (envPort === undefined
        ? DEFAULT_PORT
        : parsePort(envPort, "TG_SIM_PORT")),
    ...(result.targetUrl === undefined ? {} : { targetUrl: result.targetUrl }),
    allowTargetUrl: result.allowTargetUrl,
    liveInProcess: result.liveInProcess,
    timeoutMs: result.timeoutMs ?? DEFAULT_LIVE_TIMEOUT_MS,
    ...(result.sandboxDataDir === undefined
      ? {}
      : { sandboxDataDir: result.sandboxDataDir }),
    ...(result.sandboxVaultDir === undefined
      ? {}
      : { sandboxVaultDir: result.sandboxVaultDir }),
    ...(result.model === undefined ? {} : { model: result.model }),
  };
}

export class TgSimWebServer {
  readonly mock: MockTelegramServer;
  private readonly mode: TgSimMode;
  private readonly requestedPort: number;
  private targetUrl?: string;
  private readonly allowTargetUrl: boolean;
  private readonly liveInProcess: boolean;
  private readonly timeoutMs: number;
  private readonly sandboxDataDir?: string;
  private readonly sandboxVaultDir?: string;
  private readonly model?: string;
  private readonly uiDirectory: string;
  private readonly sseClients = new Set<ServerResponse>();
  private server: Server | undefined;
  private inProcessAdapter: TgSimLiveAdapter | undefined;
  private listeningUrl: string | undefined;
  private validatedTarget: URL | undefined;
  private unsubscribeMockEvents: (() => void) | undefined;

  constructor(options: TgSimWebServerOptions = {}) {
    this.liveInProcess = options.liveInProcess === true;
    this.mode = options.mode ?? (this.liveInProcess ? "live" : "mock");
    if (this.mode !== "mock" && this.mode !== "live")
      throw new TgSimWebError(
        "E_TG_SIM_MODE",
        "mode must be mock or live",
        400,
      );
    this.requestedPort = options.port ?? DEFAULT_PORT;
    if (
      !Number.isSafeInteger(this.requestedPort) ||
      this.requestedPort < 0 ||
      this.requestedPort > 65535
    )
      throw new TgSimWebError(
        "E_TG_SIM_CONFIG",
        "port must be an integer from 0 to 65535",
        400,
      );
    this.timeoutMs = options.timeoutMs ?? DEFAULT_LIVE_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0)
      throw new TgSimWebError(
        "E_TG_SIM_CONFIG",
        "timeoutMs must be a positive integer",
        400,
      );
    if (options.targetUrl !== undefined) this.targetUrl = options.targetUrl;
    this.allowTargetUrl = options.allowTargetUrl === true;
    this.sandboxDataDir = options.sandboxDataDir;
    this.sandboxVaultDir = options.sandboxVaultDir;
    this.model = options.model;
    this.mock = options.mockServer ?? new MockTelegramServer();
    this.uiDirectory = fileURLToPath(new URL("./ui/", import.meta.url));
  }

  get url(): string | undefined {
    return this.listeningUrl;
  }

  get mockServer(): MockTelegramServer {
    return this.mock;
  }

  get mockApiUrl(): string | undefined {
    return this.mock.url;
  }

  get liveAdapterUrl(): string | undefined {
    return this.inProcessAdapter?.url;
  }

  async start(): Promise<string> {
    if (this.listeningUrl) return this.listeningUrl;
    if (this.liveInProcess) {
      this.inProcessAdapter = createTgSimLiveAdapter({
        port: 0,
        timeoutMs: this.timeoutMs,
        ...(this.sandboxDataDir === undefined
          ? {}
          : { dataDir: this.sandboxDataDir }),
        ...(this.sandboxVaultDir === undefined
          ? {}
          : { vaultDir: this.sandboxVaultDir }),
        ...(this.model === undefined ? {} : { model: this.model }),
      });
      await this.inProcessAdapter.start();
      this.targetUrl = this.inProcessAdapter.updateUrl;
    }
    if (this.mode === "live" || this.targetUrl !== undefined) {
      this.validatedTarget = validateLiveTargetUrl(
        this.targetUrl,
        this.allowTargetUrl || this.liveInProcess,
      );
    }
    const mockWasStarted = this.mock.url !== undefined;
    if (!mockWasStarted) await this.mock.start(0);
    this.server ??= createServer((request, response) => {
      void this.handleRequest(request, response).catch((error: unknown) => {
        sendError(response, error);
      });
    });
    try {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const server = this.server;
        if (!server) {
          rejectPromise(new Error("web server missing"));
          return;
        }
        server.once("error", rejectPromise);
        server.listen(this.requestedPort, "127.0.0.1", () => {
          server.off("error", rejectPromise);
          resolvePromise();
        });
      });
    } catch (error) {
      this.server = undefined;
      if (!mockWasStarted) await this.mock.stop();
      if (this.inProcessAdapter) {
        await this.inProcessAdapter.stop();
        this.inProcessAdapter = undefined;
      }
      throw error;
    }
    const address = this.server.address();
    if (typeof address !== "object" || address === null)
      throw new TgSimWebError(
        "E_TG_SIM_INTERNAL",
        "web server did not bind",
        500,
      );
    if (address.address !== "127.0.0.1")
      throw new TgSimWebError(
        "E_TG_SIM_LOOPBACK_REQUIRED",
        "tg-sim web server must bind to 127.0.0.1",
        500,
      );
    this.listeningUrl = `http://127.0.0.1:${address.port}`;
    this.unsubscribeMockEvents ??= this.mock.onEvent((event) => {
      this.broadcast(event.type, event);
    });
    return this.listeningUrl;
  }

  async stop(): Promise<void> {
    for (const client of this.sseClients) client.end();
    this.sseClients.clear();
    this.unsubscribeMockEvents?.();
    this.unsubscribeMockEvents = undefined;
    const server = this.server;
    if (server) {
      await new Promise<void>((resolvePromise) => {
        if (!server.listening) {
          resolvePromise();
          return;
        }
        server.close(() => resolvePromise());
        server.closeAllConnections();
      });
    }
    this.server = undefined;
    this.listeningUrl = undefined;
    if (this.inProcessAdapter) {
      await this.inProcessAdapter.stop();
      this.inProcessAdapter = undefined;
      this.targetUrl = undefined;
      this.validatedTarget = undefined;
    }
    await this.mock.stop();
  }

  private targetStatus() {
    return {
      mode: this.mode,
      inProcess: this.liveInProcess,
      timeoutMs: this.timeoutMs,
      configured: this.targetUrl !== undefined,
      validated: this.validatedTarget !== undefined,
      ...(this.validatedTarget ? { url: this.validatedTarget.toString() } : {}),
    };
  }

  private statePayload() {
    const chats = this.mock.getAllChatStates().map(serializeChat);
    const target = this.targetStatus();
    return {
      schema: "hilbert-tg-sim-web-state/v1",
      mode: this.mode,
      target,
      targetStatus: target,
      mockApiUrl: this.mock.url,
      chats,
      rooms: chats.map(roomSummary),
      actors: Object.fromEntries(chats.map((chat) => [chat.key, chat.actors])),
      presets: listSimPresets(),
    };
  }

  private resolveRoom(raw: string): SimulatedChatState {
    const value = decodePathPart(raw);
    try {
      return this.mock.getChatState(value);
    } catch {
      if (/^-?\d{1,15}$/u.test(value)) {
        const numeric = Number.parseInt(value, 10);
        if (Number.isSafeInteger(numeric)) {
          const byId = this.mock
            .getAllChatStates()
            .find((chat) => chat.chatId === numeric);
          if (byId) return byId;
        }
      }
    }
    throw new TgSimWebError(
      "E_TG_SIM_ROOM_NOT_FOUND",
      "unknown sandbox room",
      404,
    );
  }

  private async executeTurn(
    input: Omit<
      DriveTurnOptions,
      "server" | "mode" | "targetUrl" | "allowTargetUrl" | "timeoutMs"
    >,
  ): Promise<XRayTelemetry> {
    const telemetry = await driveTurn({
      ...input,
      server: this.mock,
      mode: this.mode,
      ...(this.targetUrl === undefined ? {} : { targetUrl: this.targetUrl }),
      allowTargetUrl: this.allowTargetUrl || this.liveInProcess,
      timeoutMs: this.timeoutMs,
    });
    this.broadcast("xray", {
      type: "xray",
      at: new Date().toISOString(),
      roomKey: input.room,
      telemetry,
    });
    return telemetry;
  }

  private broadcast(type: string, value: unknown): void {
    const safeType = /^[a-z][a-z0-9_]{0,40}$/u.test(type) ? type : "event";
    const payload = `event: ${safeType}\ndata: ${JSON.stringify(value)}\n\n`;
    for (const client of [...this.sseClients]) {
      if (client.writableEnded || client.destroyed) {
        this.sseClients.delete(client);
        continue;
      }
      try {
        client.write(payload);
      } catch {
        this.sseClients.delete(client);
        client.end();
      }
    }
  }

  private handleEvents(
    _request: IncomingMessage,
    response: ServerResponse,
  ): void {
    response.writeHead(200, {
      ...securityHeaders(API_CSP),
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    this.sseClients.add(response);
    response.write(
      `event: ready\ndata: ${JSON.stringify({
        type: "ready",
        at: new Date().toISOString(),
        mode: this.mode,
      })}\n\n`,
    );
    const remove = () => {
      this.sseClients.delete(response);
    };
    response.on("close", remove);
    response.on("error", remove);
  }

  private async serveStatic(
    pathname: string,
    response: ServerResponse,
  ): Promise<void> {
    const asset =
      pathname === "/" || pathname === "/index.html"
        ? "index.html"
        : pathname === "/app.js"
          ? "app.js"
          : pathname === "/styles.css"
            ? "styles.css"
            : undefined;
    if (!asset) {
      throw new TgSimWebError(
        "E_TG_SIM_NOT_FOUND",
        "unknown tg-sim web path",
        404,
      );
    }
    const contentType =
      asset === "index.html"
        ? "text/html; charset=utf-8"
        : asset === "app.js"
          ? "text/javascript; charset=utf-8"
          : "text/css; charset=utf-8";
    const body = await readFile(join(this.uiDirectory, asset));
    sendBuffer(
      response,
      200,
      body,
      {
        "content-type": contentType,
        "cache-control": "no-cache, no-store, must-revalidate",
      },
      UI_CSP,
    );
  }

  private async handleMessagePost(
    room: SimulatedChatState,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const body = await readJsonBody(request);
    rejectUnknownFields(body, ["actor", "text", "threadId"]);
    const actor = assertString(body.actor, "actor");
    const text = assertString(body.text, "text", true);
    const threadId = optionalInteger(body.threadId, "threadId");
    const telemetry = await this.executeTurn({
      room: room.key,
      ...(actor === undefined ? {} : { actor }),
      text,
      ...(threadId === undefined ? {} : { threadId }),
    });
    const chat = serializeChat(this.mock.getChatState(room.key));
    sendJson(response, 200, {
      ok: true,
      telemetry,
      chat,
      state: chat,
    });
  }

  private async handleCallbackPost(
    room: SimulatedChatState,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const body = await readJsonBody(request);
    rejectUnknownFields(body, ["actor", "data", "messageId"]);
    const actor = assertString(body.actor, "actor");
    const data = assertString(body.data, "data", true);
    const messageId = optionalInteger(body.messageId, "messageId");
    const telemetry = await this.executeTurn({
      room: room.key,
      ...(actor === undefined ? {} : { actor }),
      callbackData: data,
      ...(messageId === undefined ? {} : { callbackMessageId: messageId }),
    });
    const chat = serializeChat(this.mock.getChatState(room.key));
    sendJson(response, 200, {
      ok: true,
      telemetry,
      chat,
      state: chat,
    });
  }

  private async handlePresetPost(
    room: SimulatedChatState,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const body = await readJsonBody(request);
    rejectUnknownFields(body, ["id"]);
    const id = assertString(body.id, "id", true);
    let preset;
    try {
      preset = getSimPreset(id);
    } catch {
      throw new TgSimWebError(
        "E_TG_SIM_PRESET_NOT_FOUND",
        "unknown tg-sim preset",
        404,
      );
    }
    if (preset.room !== room.key)
      throw new TgSimWebError(
        "E_TG_SIM_PRESET_ROOM_MISMATCH",
        `preset ${preset.id} belongs to room ${preset.room}`,
        409,
      );
    const telemetry: XRayTelemetry[] = [];
    for (const step of preset.steps) {
      telemetry.push(
        await this.executeTurn({
          room: room.key,
          ...(step.actor === undefined ? {} : { actor: step.actor }),
          text: step.text,
          ...(step.threadId === undefined ? {} : { threadId: step.threadId }),
        }),
      );
    }
    const chat = serializeChat(this.mock.getChatState(room.key));
    sendJson(response, 200, {
      ok: true,
      preset: { id: preset.id, title: preset.title },
      telemetry,
      chat,
      state: chat,
    });
  }

  private handleResetPost(
    room: SimulatedChatState,
    response: ServerResponse,
  ): void {
    const resetChat = serializeChat(this.mock.resetChat(room.key));
    sendJson(response, 200, {
      ok: true,
      chat: resetChat,
      state: resetChat,
    });
  }

  private handleExportEval(
    room: SimulatedChatState,
    response: ServerResponse,
  ): void {
    let record;
    try {
      record = exportChatToEvalScenario(this.mock.getChatState(room.key));
    } catch (error) {
      if (
        error instanceof TgSimRuntimeError &&
        error.code === "E_TG_SIM_EXPORT_EMPTY"
      )
        throw new TgSimWebError(
          error.code,
          "chat export contains no user turns",
          409,
        );
      throw error;
    }
    sendJson(response, 200, record, {
      "content-disposition": `attachment; filename="${record.id}.json"`,
    });
  }

  private handleAttachment(rawId: string, response: ServerResponse): void {
    const id = decodePathPart(rawId);
    if (!validAttachmentId(id))
      throw new TgSimWebError(
        "E_TG_SIM_ATTACHMENT_ID",
        "attachment id is invalid",
        400,
      );
    for (const chat of this.mock.getAllChatStates()) {
      const attachment = chat.attachments.find(
        (candidate) => candidate.fileId === id || candidate.fileUniqueId === id,
      );
      if (!attachment) continue;
      const mimeType = safeAttachmentMimeType(attachment.mimeType);
      const csp =
        mimeType === "text/html" ? HTML_ATTACHMENT_CSP : ATTACHMENT_CSP;
      sendBuffer(
        response,
        200,
        attachment.bytes,
        {
          "content-type": mimeType,
          "cache-control": "no-store",
          "content-disposition": `inline; filename="${safeFilename(attachment.filename)}"`,
        },
        csp,
      );
      return;
    }
    throw new TgSimWebError(
      "E_TG_SIM_ATTACHMENT_NOT_FOUND",
      "attachment does not exist",
      404,
    );
  }

  private async handleChatRoute(
    request: IncomingMessage,
    response: ServerResponse,
    roomPart: string,
    action: string,
  ): Promise<void> {
    const room = this.resolveRoom(roomPart);
    const method = request.method ?? "GET";
    if (action === "export-eval" && method === "GET") {
      this.handleExportEval(room, response);
      return;
    }
    if (
      method === "POST" &&
      (action === "messages" ||
        action === "callback" ||
        action === "preset" ||
        action === "reset")
    ) {
      requireJsonContentType(request);
      if (action === "messages") {
        await this.handleMessagePost(room, request, response);
        return;
      }
      if (action === "callback") {
        await this.handleCallbackPost(room, request, response);
        return;
      }
      if (action === "preset") {
        await this.handlePresetPost(room, request, response);
        return;
      }
      this.handleResetPost(room, response);
      return;
    }
    throw new TgSimWebError(
      "E_TG_SIM_METHOD",
      "method is not allowed for this tg-sim endpoint",
      405,
    );
  }

  private async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/health") {
      if (method !== "GET")
        throw new TgSimWebError(
          "E_TG_SIM_METHOD",
          "health only supports GET",
          405,
        );
      sendJson(response, 200, {
        ok: true,
        mode: this.mode,
        target: this.targetStatus(),
      });
      return;
    }
    if (
      pathname === "/" ||
      pathname === "/index.html" ||
      pathname === "/app.js" ||
      pathname === "/styles.css"
    ) {
      if (method !== "GET")
        throw new TgSimWebError(
          "E_TG_SIM_METHOD",
          "static assets only support GET",
          405,
        );
      await this.serveStatic(pathname, response);
      return;
    }
    if (pathname === "/api/state") {
      if (method !== "GET")
        throw new TgSimWebError(
          "E_TG_SIM_METHOD",
          "state only supports GET",
          405,
        );
      sendJson(response, 200, { ok: true, ...this.statePayload() });
      return;
    }
    if (pathname === "/api/events") {
      if (method !== "GET")
        throw new TgSimWebError(
          "E_TG_SIM_METHOD",
          "events only support GET",
          405,
        );
      this.handleEvents(request, response);
      return;
    }
    const attachmentMatch = /^\/api\/attachments\/([^/]+)$/u.exec(pathname);
    if (attachmentMatch) {
      if (method !== "GET")
        throw new TgSimWebError(
          "E_TG_SIM_METHOD",
          "attachments only support GET",
          405,
        );
      this.handleAttachment(attachmentMatch[1] ?? "", response);
      return;
    }
    const chatMatch = /^\/api\/chats\/([^/]+)\/([a-z-]+)$/u.exec(pathname);
    if (chatMatch) {
      await this.handleChatRoute(
        request,
        response,
        chatMatch[1] ?? "",
        chatMatch[2] ?? "",
      );
      return;
    }
    throw new TgSimWebError(
      "E_TG_SIM_NOT_FOUND",
      "unknown tg-sim web path",
      404,
    );
  }
}

export function createTgSimWebServer(
  options: TgSimWebServerOptions = {},
): TgSimWebServer {
  return new TgSimWebServer(options);
}

async function cliMain(): Promise<void> {
  const args = parseTgSimWebCliArgs(process.argv.slice(2));
  const server = createTgSimWebServer(args);
  const url = await server.start();
  process.stdout.write(`tg-sim web listening at ${url} (mode=${args.mode})\n`);
  process.stdout.write(
    `mock Bot API listening at ${server.mockApiUrl ?? "unavailable"}\n`,
  );
  if (server.liveAdapterUrl) {
    process.stdout.write(
      `in-process live adapter listening at ${server.liveAdapterUrl}\n`,
    );
  }
  const shutdown = () => {
    void server.stop().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const invokedAsScript =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsScript) {
  cliMain().catch((error: unknown) => {
    const typed = errorStatus(error);
    process.stderr.write(`${typed.code}: ${typed.message}\n`);
    process.exitCode = 1;
  });
}
