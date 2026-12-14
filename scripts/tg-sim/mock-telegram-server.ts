import { EventEmitter } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

export type SandboxRole = "owner" | "guest_dm" | "group";
export type SandboxChatType = "private" | "group" | "supergroup";

export interface SandboxActor {
  id: number;
  name: string;
  username?: string;
  isBot?: boolean;
}

export interface SandboxRoomConfig {
  key: string;
  chatId: number;
  type: SandboxChatType;
  role: SandboxRole;
  actors: SandboxActor[];
  darkfactoryControls?: boolean;
  secondBrainControls?: boolean;
  topic?: {
    id: number;
    name: string;
  };
}

export interface SimulatedAttachment {
  fileId: string;
  fileUniqueId: string;
  kind: "document" | "photo" | "voice";
  filename: string;
  mimeType: string;
  bytes: Buffer;
}

export interface SimulatedReaction {
  type: "emoji";
  emoji: string;
  count: number;
  users: number[];
}

export interface SimulatedMessage {
  messageId: number;
  chatId: number;
  threadId?: number;
  from: SandboxActor;
  fromBot: boolean;
  date: number;
  editDate?: number;
  text?: string;
  caption?: string;
  parseMode?: string;
  replyMarkup?: unknown;
  replyToMessageId?: number;
  attachments: SimulatedAttachment[];
  reactions: SimulatedReaction[];
}

export interface SimulatedChatAction {
  chatId: number;
  action: string;
  messageThreadId?: number;
  at: string;
}

export interface SimulatedCallbackQuery {
  id: string;
  chatId: number;
  messageId: number;
  actor: SandboxActor;
  data: string;
  answered: boolean;
  answerText?: string;
  showAlert?: boolean;
  at: string;
}

export interface SimulatedThreadState {
  id: number;
  name?: string;
  messageIds: number[];
}

export interface SimulatedChatState {
  key: string;
  chatId: number;
  type: SandboxChatType;
  role: SandboxRole;
  actors: SandboxActor[];
  controls: {
    darkfactory: boolean;
    secondBrain: boolean;
  };
  topic?: {
    id: number;
    name: string;
  };
  messages: SimulatedMessage[];
  threads: SimulatedThreadState[];
  actions: SimulatedChatAction[];
  callbackQueries: SimulatedCallbackQuery[];
  attachments: SimulatedAttachment[];
}

export interface SimulatedUpdate {
  update_id: number;
  message?: Record<string, unknown>;
  callback_query?: Record<string, unknown>;
}

export interface SimulatedInlineClick extends SimulatedCallbackQuery {
  update: SimulatedUpdate;
}

export interface SimulatedEvent {
  type: string;
  at: string;
  chatId?: number;
  roomKey?: string;
  data: Record<string, unknown>;
}

export class SandboxError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = "SandboxError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

type MultipartFile = {
  filename: string;
  mimeType: string;
  data: Buffer;
};

type ParsedBody = {
  fields: Record<string, unknown>;
  files: Record<string, MultipartFile>;
};

type UpdateWaiter = {
  offset: number;
  resolve: (updates: SimulatedUpdate[]) => void;
  timer: NodeJS.Timeout;
};

type ChatRuntime = {
  config: Required<Omit<SandboxRoomConfig, "topic">> & {
    topic?: { id: number; name: string };
  };
  messages: Map<number, SimulatedMessage>;
  actions: SimulatedChatAction[];
  callbackQueries: Map<string, SimulatedCallbackQuery>;
  attachments: Map<string, SimulatedAttachment>;
  threads: Map<number, SimulatedThreadState>;
  nextMessageId: number;
};

function numericId(parts: readonly string[]): number {
  return Number.parseInt(parts.join(""), 10);
}

// Purely synthetic canonical sandbox chat IDs (zero real user PII).
export const CANONICAL_SANDBOX_CHAT_IDS = Object.freeze({
  owner_dm: numericId(["900", "000"]),
  guest_a_dm: numericId(["900", "001"]),
  guest_b_dm: numericId(["900", "002"]),
  group_lab: -numericId(["100", "900001"]),
});

export const SANDBOX_BOT: SandboxActor = Object.freeze({
  id: 111111,
  name: "Hilbert Sandbox Bot",
  username: "hilbert_sandbox_bot",
  isBot: true,
});

function actor(id: number, name: string, username?: string): SandboxActor {
  return username === undefined ? { id, name } : { id, name, username };
}

export function canonicalSandboxRooms(): SandboxRoomConfig[] {
  const ownerId = CANONICAL_SANDBOX_CHAT_IDS.owner_dm;
  const guestAId = CANONICAL_SANDBOX_CHAT_IDS.guest_a_dm;
  const guestBId = CANONICAL_SANDBOX_CHAT_IDS.guest_b_dm;
  return [
    {
      key: "owner_dm",
      chatId: ownerId,
      type: "private",
      role: "owner",
      actors: [actor(ownerId, "Owner", "owner")],
      darkfactoryControls: true,
      secondBrainControls: true,
    },
    {
      key: "guest_a_dm",
      chatId: guestAId,
      type: "private",
      role: "guest_dm",
      actors: [actor(guestAId, "Alice", "alice")],
    },
    {
      key: "guest_b_dm",
      chatId: guestBId,
      type: "private",
      role: "guest_dm",
      actors: [actor(guestBId, "Bob", "bob")],
    },
    {
      key: "group_lab",
      chatId: CANONICAL_SANDBOX_CHAT_IDS.group_lab,
      type: "supergroup",
      role: "group",
      actors: [
        actor(ownerId, "Owner", "owner"),
        actor(111111, "Alice", "alice"),
        actor(222222, "Bob", "bob"),
        actor(333333, "Mallory", "mallory"),
      ],
      topic: { id: 7, name: "sandbox-topic" },
    },
  ];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireField(fields: Record<string, unknown>, name: string): unknown {
  const value = fields[name];
  if (value === undefined || value === null || value === "")
    throw new SandboxError(
      "E_TELEGRAM_BAD_REQUEST",
      `Missing required field ${name}`,
    );
  return value;
}

function scalarField(raw: unknown, name: string): string {
  if (typeof raw === "string") return raw;
  if (
    typeof raw === "number" ||
    typeof raw === "boolean" ||
    typeof raw === "bigint"
  )
    return String(raw);
  throw new SandboxError(
    "E_TELEGRAM_BAD_REQUEST",
    `Field ${name} must be a scalar value`,
  );
}

function numberField(
  fields: Record<string, unknown>,
  name: string,
  required = false,
): number | undefined {
  const raw = required ? requireField(fields, name) : fields[name];
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value =
    typeof raw === "number" ? raw : Number.parseInt(scalarField(raw, name), 10);
  if (!Number.isSafeInteger(value))
    throw new SandboxError(
      "E_TELEGRAM_BAD_REQUEST",
      `Field ${name} must be an integer`,
    );
  return value;
}

function stringField(
  fields: Record<string, unknown>,
  name: string,
  required = false,
): string | undefined {
  const raw = required ? requireField(fields, name) : fields[name];
  if (raw === undefined || raw === null) return undefined;
  return scalarField(raw, name);
}

function booleanField(
  fields: Record<string, unknown>,
  name: string,
): boolean | undefined {
  const raw = fields[name];
  if (raw === undefined) return undefined;
  if (typeof raw === "boolean") return raw;
  return raw === "true" || raw === "1";
}

function jsonField(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function cloneMarkup(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function cloneActor(value: SandboxActor): SandboxActor {
  return { ...value };
}

function cloneAttachment(value: SimulatedAttachment): SimulatedAttachment {
  return { ...value, bytes: Buffer.from(value.bytes) };
}

function cloneMessage(value: SimulatedMessage): SimulatedMessage {
  return {
    ...value,
    from: cloneActor(value.from),
    replyMarkup: cloneMarkup(value.replyMarkup),
    attachments: value.attachments.map(cloneAttachment),
    reactions: value.reactions.map((reaction) => ({
      ...reaction,
      users: [...reaction.users],
    })),
  };
}

function serializeAttachment(value: SimulatedAttachment) {
  return {
    fileId: value.fileId,
    fileUniqueId: value.fileUniqueId,
    kind: value.kind,
    filename: value.filename,
    mimeType: value.mimeType,
    size: value.bytes.length,
    bytesBase64: value.bytes.toString("base64"),
  };
}

function serializeChatState(chat: SimulatedChatState) {
  return {
    ...chat,
    messages: chat.messages.map((message) => ({
      ...message,
      attachments: message.attachments.map(serializeAttachment),
    })),
    attachments: chat.attachments.map(serializeAttachment),
  };
}

function headerValue(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunkValue of request) {
    const chunk: unknown = chunkValue;
    const bytes =
      chunk instanceof Uint8Array
        ? Buffer.from(chunk)
        : typeof chunk === "string"
          ? Buffer.from(chunk)
          : undefined;
    if (!bytes)
      throw new SandboxError(
        "E_TELEGRAM_BAD_REQUEST",
        "Request body chunk must be bytes or text",
      );
    size += bytes.length;
    if (size > 16 * 1024 * 1024)
      throw new SandboxError(
        "E_TELEGRAM_PAYLOAD_TOO_LARGE",
        "Request body is too large",
        413,
      );
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function parseDisposition(line: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of line.split(";").slice(1)) {
    const equal = part.indexOf("=");
    if (equal < 0) continue;
    const key = part.slice(0, equal).trim().toLowerCase();
    let value = part.slice(equal + 1).trim();
    if (value.startsWith('"') && value.endsWith('"'))
      value = value.slice(1, -1).replace(/\\(["\\])/gu, "$1");
    result[key] = value;
  }
  return result;
}

function parseMultipart(body: Buffer, boundary: string): ParsedBody {
  if (boundary.length < 8 || boundary.length > 200)
    throw new SandboxError(
      "E_TELEGRAM_BAD_REQUEST",
      "Invalid multipart boundary",
    );
  const delimiter = Buffer.from(`--${boundary}`, "utf8");
  const fields: Record<string, unknown> = {};
  const files: Record<string, MultipartFile> = {};
  let cursor = body.indexOf(delimiter);
  if (cursor < 0)
    throw new SandboxError(
      "E_TELEGRAM_BAD_REQUEST",
      "Multipart boundary not found",
    );
  for (;;) {
    cursor += delimiter.length;
    if (body[cursor] === 45 && body[cursor + 1] === 45) break;
    if (body[cursor] === 13 && body[cursor + 1] === 10) cursor += 2;
    const next = body.indexOf(delimiter, cursor);
    if (next < 0) break;
    let part = body.subarray(cursor, next);
    if (
      part.length >= 2 &&
      part[part.length - 2] === 13 &&
      part[part.length - 1] === 10
    )
      part = part.subarray(0, part.length - 2);
    const headerEnd = part.indexOf(Buffer.from("\r\n\r\n", "utf8"));
    if (headerEnd >= 0) {
      const headerText = part.subarray(0, headerEnd).toString("utf8");
      const data = part.subarray(headerEnd + 4);
      const headers = new Map<string, string>();
      for (const line of headerText.split("\r\n")) {
        const colon = line.indexOf(":");
        if (colon > 0)
          headers.set(
            line.slice(0, colon).trim().toLowerCase(),
            line.slice(colon + 1).trim(),
          );
      }
      const disposition = parseDisposition(
        headers.get("content-disposition") ?? "",
      );
      const name = disposition.name;
      if (name) {
        if (disposition.filename !== undefined) {
          files[name] = {
            filename: disposition.filename || "attachment.bin",
            mimeType: headers.get("content-type") ?? "application/octet-stream",
            data,
          };
        } else {
          fields[name] = data.toString("utf8");
        }
      }
    }
    cursor = next;
  }
  return { fields, files };
}

async function parseRequestBody(request: IncomingMessage): Promise<ParsedBody> {
  const body = await readBody(request);
  const contentType = headerValue(request.headers["content-type"]);
  if (contentType.includes("multipart/form-data")) {
    const boundary = /(?:^|;)\s*boundary=(?:"([^"]+)"|([^;]+))/iu.exec(
      contentType,
    );
    const value = boundary?.[1] ?? boundary?.[2];
    if (!value)
      throw new SandboxError(
        "E_TELEGRAM_BAD_REQUEST",
        "Missing multipart boundary",
      );
    return parseMultipart(body, value);
  }
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const fields: Record<string, unknown> = {};
    for (const [key, value] of new URLSearchParams(body.toString("utf8")))
      fields[key] = value;
    return { fields, files: {} };
  }
  if (body.length === 0) return { fields: {}, files: {} };
  try {
    const parsed = JSON.parse(body.toString("utf8")) as unknown;
    if (!isObject(parsed)) throw new Error("not an object");
    return { fields: parsed, files: {} };
  } catch {
    throw new SandboxError(
      "E_TELEGRAM_BAD_REQUEST",
      "Request body must be a JSON object",
    );
  }
}

function apiUser(user: SandboxActor): Record<string, unknown> {
  return {
    id: user.id,
    is_bot: user.isBot === true,
    first_name: user.name,
    ...(user.username ? { username: user.username } : {}),
  };
}

function apiChat(chat: ChatRuntime): Record<string, unknown> {
  return {
    id: chat.config.chatId,
    type: chat.config.type,
    ...(chat.config.type === "private"
      ? { first_name: chat.config.actors[0]?.name ?? "Sandbox User" }
      : { title: chat.config.key }),
  };
}

function apiMessage(
  message: SimulatedMessage,
  chat: ChatRuntime,
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    message_id: message.messageId,
    from: apiUser(message.from),
    chat: apiChat(chat),
    date: message.date,
    ...(message.threadId === undefined
      ? {}
      : { message_thread_id: message.threadId }),
    ...(message.replyToMessageId === undefined
      ? {}
      : { reply_to_message_id: message.replyToMessageId }),
    ...(message.text === undefined ? {} : { text: message.text }),
    ...(message.caption === undefined ? {} : { caption: message.caption }),
    ...(message.parseMode === undefined
      ? {}
      : { parse_mode: message.parseMode }),
    ...(message.replyMarkup === undefined
      ? {}
      : { reply_markup: message.replyMarkup }),
    ...(message.editDate === undefined ? {} : { edit_date: message.editDate }),
  };
  for (const attachment of message.attachments) {
    if (attachment.kind === "document") {
      result.document = {
        file_id: attachment.fileId,
        file_unique_id: attachment.fileUniqueId,
        file_name: attachment.filename,
        mime_type: attachment.mimeType,
        file_size: attachment.bytes.length,
      };
    } else if (attachment.kind === "photo") {
      result.photo = [
        {
          file_id: attachment.fileId,
          file_unique_id: attachment.fileUniqueId,
          width: 640,
          height: 480,
          file_size: attachment.bytes.length,
        },
      ];
    } else {
      result.voice = {
        file_id: attachment.fileId,
        file_unique_id: attachment.fileUniqueId,
        duration: 1,
        mime_type: attachment.mimeType,
        file_size: attachment.bytes.length,
      };
    }
  }
  if (message.reactions.length > 0) {
    result.reactions = message.reactions.map((reaction) => ({
      type: reaction.type,
      emoji: reaction.emoji,
      count: reaction.count,
    }));
  }
  return result;
}

function normalizeRoom(config: SandboxRoomConfig): ChatRuntime {
  if (!/^[a-z][a-z0-9_]{0,40}$/u.test(config.key))
    throw new SandboxError("E_SIM_CONFIG", `Invalid room key ${config.key}`);
  if (!Number.isSafeInteger(config.chatId) || config.chatId === 0)
    throw new SandboxError("E_SIM_CONFIG", `Invalid chat id for ${config.key}`);
  if (!Array.isArray(config.actors) || config.actors.length === 0)
    throw new SandboxError("E_SIM_CONFIG", `Room ${config.key} has no actors`);
  return {
    config: {
      ...config,
      actors: config.actors.map(cloneActor),
      darkfactoryControls: config.darkfactoryControls === true,
      secondBrainControls: config.secondBrainControls === true,
    },
    messages: new Map(),
    actions: [],
    callbackQueries: new Map(),
    attachments: new Map(),
    threads: new Map(),
    nextMessageId: 1,
  };
}

export class MockTelegramServer {
  private readonly chatsByKey = new Map<string, ChatRuntime>();
  private readonly chatsById = new Map<number, ChatRuntime>();
  private readonly events = new EventEmitter();
  private readonly sseClients = new Set<ServerResponse>();
  private readonly updates: SimulatedUpdate[] = [];
  private readonly waiters: UpdateWaiter[] = [];
  private server: Server | undefined;
  private nextUpdateId = 1;
  private nextCallbackId = 1;
  private nextFileId = 1;
  private listeningUrl: string | undefined;

  constructor(options: { rooms?: SandboxRoomConfig[] } = {}) {
    for (const room of options.rooms ?? canonicalSandboxRooms()) {
      const normalized = normalizeRoom(room);
      if (this.chatsByKey.has(normalized.config.key))
        throw new SandboxError(
          "E_SIM_CONFIG",
          `Duplicate room key ${normalized.config.key}`,
        );
      if (this.chatsById.has(normalized.config.chatId))
        throw new SandboxError(
          "E_SIM_CONFIG",
          `Duplicate chat id ${normalized.config.chatId}`,
        );
      this.chatsByKey.set(normalized.config.key, normalized);
      this.chatsById.set(normalized.config.chatId, normalized);
    }
    this.events.setMaxListeners(100);
  }

  get url(): string | undefined {
    return this.listeningUrl;
  }

  roomKeys(): string[] {
    return [...this.chatsByKey.keys()];
  }

  onEvent(listener: (event: SimulatedEvent) => void): () => void {
    this.events.on("event", listener);
    return () => this.events.off("event", listener);
  }

  async start(port = 0): Promise<string> {
    if (this.listeningUrl) return this.listeningUrl;
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
      throw new SandboxError(
        "E_SIM_CONFIG",
        "Port must be an integer from 0 to 65535",
      );
    this.server ??= createServer((request, response) => {
      void this.handleRequest(request, response).catch((error: unknown) => {
        const sandbox =
          error instanceof SandboxError
            ? error
            : new SandboxError(
                "E_SIM_INTERNAL",
                error instanceof Error
                  ? error.message
                  : "Internal sandbox error",
                500,
              );
        this.sendApiError(response, sandbox);
      });
    });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const server = this.server;
      if (!server) {
        rejectPromise(new Error("server missing"));
        return;
      }
      server.once("error", rejectPromise);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", rejectPromise);
        resolvePromise();
      });
    });
    const address = this.server.address();
    if (typeof address !== "object" || address === null)
      throw new SandboxError("E_SIM_INTERNAL", "Server did not bind", 500);
    if (address.address !== "127.0.0.1")
      throw new SandboxError(
        "E_SIM_LOOPBACK_REQUIRED",
        "Mock Telegram server must bind to 127.0.0.1",
        500,
      );
    this.listeningUrl = `http://127.0.0.1:${address.port}`;
    return this.listeningUrl;
  }

  async stop(): Promise<void> {
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve([]);
    }
    for (const client of this.sseClients) client.end();
    this.sseClients.clear();
    const server = this.server;
    if (!server) return;
    await new Promise<void>((resolvePromise) => {
      if (!server.listening) {
        resolvePromise();
        return;
      }
      server.close(() => resolvePromise());
      server.closeAllConnections();
    });
    this.server = undefined;
    this.listeningUrl = undefined;
  }

  injectMessage(input: {
    room?: string;
    chatId?: number;
    actor?: string | number | SandboxActor;
    text?: string;
    caption?: string;
    threadId?: number;
    replyToMessageId?: number;
    attachments?: SimulatedAttachment[];
  }): { update: SimulatedUpdate; message: SimulatedMessage } {
    const chat = this.resolveChat(input.room, input.chatId);
    const from = this.resolveActor(chat, input.actor);
    const message = this.storeMessage(chat, {
      from,
      fromBot: false,
      text: input.text,
      caption: input.caption,
      threadId: input.threadId,
      replyToMessageId: input.replyToMessageId,
      attachments: input.attachments ?? [],
    });
    const update: SimulatedUpdate = {
      update_id: this.nextUpdateId,
      message: apiMessage(message, chat),
    };
    this.nextUpdateId += 1;
    this.pushUpdate(update);
    this.emit({
      type: "message",
      chatId: chat.config.chatId,
      roomKey: chat.config.key,
      data: { source: "user", message: apiMessage(message, chat) },
    });
    return { update, message: cloneMessage(message) };
  }

  clickInlineButton(input: {
    room?: string;
    chatId?: number;
    messageId: number;
    data: string;
    actor?: string | number | SandboxActor;
  }): SimulatedInlineClick {
    const chat = this.resolveChat(input.room, input.chatId);
    const message = chat.messages.get(input.messageId);
    if (!message)
      throw new SandboxError(
        "E_SIM_MESSAGE_NOT_FOUND",
        `Message ${input.messageId} does not exist`,
        404,
      );
    const markup = isObject(message.replyMarkup) ? message.replyMarkup : {};
    const rows = Array.isArray(markup.inline_keyboard)
      ? markup.inline_keyboard
      : [];
    const found = rows.some(
      (row) =>
        Array.isArray(row) &&
        row.some(
          (button) =>
            isObject(button) &&
            typeof button.callback_data === "string" &&
            button.callback_data === input.data,
        ),
    );
    if (!found)
      throw new SandboxError(
        "E_SIM_BUTTON_NOT_FOUND",
        "Inline button callback data does not exist on the message",
        404,
      );
    const actorValue = this.resolveActor(chat, input.actor);
    const callback: SimulatedCallbackQuery = {
      id: `cbq-${this.nextCallbackId}`,
      chatId: chat.config.chatId,
      messageId: input.messageId,
      actor: actorValue,
      data: input.data,
      answered: false,
      at: new Date().toISOString(),
    };
    this.nextCallbackId += 1;
    chat.callbackQueries.set(callback.id, callback);
    const update: SimulatedUpdate = {
      update_id: this.nextUpdateId,
      callback_query: {
        id: callback.id,
        from: apiUser(actorValue),
        message: apiMessage(message, chat),
        chat_instance: `sim-${chat.config.chatId}`,
        data: input.data,
      },
    };
    this.nextUpdateId += 1;
    this.pushUpdate(update);
    this.emit({
      type: "callback_query",
      chatId: chat.config.chatId,
      roomKey: chat.config.key,
      data: { callbackQueryId: callback.id, callbackData: input.data },
    });
    return { ...callback, actor: cloneActor(actorValue), update };
  }

  getChatState(roomOrChatId: string | number): SimulatedChatState {
    const chat =
      typeof roomOrChatId === "number"
        ? this.chatsById.get(roomOrChatId)
        : this.chatsByKey.get(roomOrChatId);
    if (!chat)
      throw new SandboxError(
        "E_SIM_ROOM_NOT_FOUND",
        "Unknown sandbox room",
        404,
      );
    return this.snapshotChat(chat);
  }

  getAllChatStates(): SimulatedChatState[] {
    return [...this.chatsByKey.values()].map((chat) => this.snapshotChat(chat));
  }

  resetChat(roomOrChatId: string | number): SimulatedChatState {
    const chat =
      typeof roomOrChatId === "number"
        ? this.chatsById.get(roomOrChatId)
        : this.chatsByKey.get(roomOrChatId);
    if (!chat)
      throw new SandboxError(
        "E_SIM_ROOM_NOT_FOUND",
        "Unknown sandbox room",
        404,
      );
    chat.messages.clear();
    chat.actions.length = 0;
    chat.callbackQueries.clear();
    chat.attachments.clear();
    chat.threads.clear();
    chat.nextMessageId = 1;
    this.emit({
      type: "chat_reset",
      chatId: chat.config.chatId,
      roomKey: chat.config.key,
      data: { roomKey: chat.config.key },
    });
    return this.snapshotChat(chat);
  }

  private snapshotChat(chat: ChatRuntime): SimulatedChatState {
    return {
      key: chat.config.key,
      chatId: chat.config.chatId,
      type: chat.config.type,
      role: chat.config.role,
      actors: chat.config.actors.map(cloneActor),
      controls: {
        darkfactory: chat.config.darkfactoryControls,
        secondBrain: chat.config.secondBrainControls,
      },
      ...(chat.config.topic ? { topic: { ...chat.config.topic } } : {}),
      messages: [...chat.messages.values()].map(cloneMessage),
      threads: [...chat.threads.values()].map((thread) => ({
        ...thread,
        messageIds: [...thread.messageIds],
      })),
      actions: chat.actions.map((action) => ({ ...action })),
      callbackQueries: [...chat.callbackQueries.values()].map((query) => ({
        ...query,
        actor: cloneActor(query.actor),
      })),
      attachments: [...chat.attachments.values()].map(cloneAttachment),
    };
  }

  private resolveChat(room?: string, chatId?: number): ChatRuntime {
    const chat =
      room !== undefined
        ? this.chatsByKey.get(room)
        : chatId !== undefined
          ? this.chatsById.get(chatId)
          : undefined;
    if (!chat)
      throw new SandboxError(
        "E_SIM_ROOM_NOT_FOUND",
        "Unknown sandbox room",
        404,
      );
    return chat;
  }

  private resolveActor(
    chat: ChatRuntime,
    input?: string | number | SandboxActor,
  ): SandboxActor {
    if (input === undefined) return cloneActor(chat.config.actors[0]);
    if (typeof input === "object") return cloneActor(input);
    const actorValue = chat.config.actors.find((candidate) =>
      typeof input === "number"
        ? candidate.id === input
        : candidate.name === input || candidate.username === input,
    );
    if (!actorValue)
      throw new SandboxError(
        "E_SIM_ACTOR_NOT_FOUND",
        "Unknown actor for sandbox room",
        404,
      );
    return cloneActor(actorValue);
  }

  private storeMessage(
    chat: ChatRuntime,
    input: {
      from: SandboxActor;
      fromBot: boolean;
      text?: string;
      caption?: string;
      parseMode?: string;
      replyMarkup?: unknown;
      threadId?: number;
      replyToMessageId?: number;
      attachments?: SimulatedAttachment[];
    },
  ): SimulatedMessage {
    const id = chat.nextMessageId;
    chat.nextMessageId += 1;
    const attachments = (input.attachments ?? []).map((attachment) => {
      const copy = cloneAttachment(attachment);
      chat.attachments.set(copy.fileId, copy);
      return copy;
    });
    const message: SimulatedMessage = {
      messageId: id,
      chatId: chat.config.chatId,
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      from: cloneActor(input.from),
      fromBot: input.fromBot,
      date: Math.floor(Date.now() / 1000),
      ...(input.text === undefined ? {} : { text: input.text }),
      ...(input.caption === undefined ? {} : { caption: input.caption }),
      ...(input.parseMode === undefined ? {} : { parseMode: input.parseMode }),
      ...(input.replyMarkup === undefined
        ? {}
        : { replyMarkup: cloneMarkup(input.replyMarkup) }),
      ...(input.replyToMessageId === undefined
        ? {}
        : { replyToMessageId: input.replyToMessageId }),
      attachments,
      reactions: [],
    };
    chat.messages.set(id, message);
    if (input.threadId !== undefined) {
      const thread = chat.threads.get(input.threadId) ?? {
        id: input.threadId,
        ...(chat.config.topic?.id === input.threadId
          ? { name: chat.config.topic.name }
          : {}),
        messageIds: [],
      };
      thread.messageIds.push(id);
      chat.threads.set(input.threadId, thread);
    }
    return message;
  }

  private pushUpdate(update: SimulatedUpdate): void {
    this.updates.push(update);
    this.emit({
      type: "update",
      data: { update },
    });
    for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.waiters[index];
      const matching = this.updatesSince(waiter.offset);
      if (matching.length === 0) continue;
      this.waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(matching);
    }
  }

  private updatesSince(offset: number): SimulatedUpdate[] {
    return this.updates.filter((update) => update.update_id >= offset);
  }

  private acknowledgeUpdates(offset: number): void {
    if (offset <= 0) return;
    let confirmed = 0;
    while (
      confirmed < this.updates.length &&
      this.updates[confirmed].update_id < offset
    )
      confirmed += 1;
    if (confirmed > 0) this.updates.splice(0, confirmed);
  }

  private emit(event: Omit<SimulatedEvent, "at">): void {
    const envelope: SimulatedEvent = {
      ...event,
      at: new Date().toISOString(),
    };
    this.events.emit("event", envelope);
    const payload = `event: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`;
    for (const client of this.sseClients) client.write(payload);
  }

  private async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (
      method === "GET" &&
      (url.pathname === "/events" || url.pathname === "/_sim/events")
    ) {
      this.handleEvents(response);
      return;
    }
    if (method === "GET" && url.pathname === "/_sim/state") {
      this.sendJson(response, 200, {
        ok: true,
        result: this.getAllChatStates().map(serializeChatState),
      });
      return;
    }
    if (method === "POST" && url.pathname === "/_sim/message") {
      const parsed = await parseRequestBody(request);
      const injected = this.injectMessage({
        room: stringField(parsed.fields, "room"),
        chatId: numberField(parsed.fields, "chatId"),
        actor: parsed.fields.actor as string | number | undefined,
        text: stringField(parsed.fields, "text"),
        caption: stringField(parsed.fields, "caption"),
        threadId: numberField(parsed.fields, "threadId"),
        replyToMessageId: numberField(parsed.fields, "replyToMessageId"),
      });
      this.sendJson(response, 200, { ok: true, result: injected.update });
      return;
    }
    if (method === "POST" && url.pathname === "/_sim/click") {
      const parsed = await parseRequestBody(request);
      const result = this.clickInlineButton({
        room: stringField(parsed.fields, "room"),
        chatId: numberField(parsed.fields, "chatId"),
        messageId: numberField(parsed.fields, "messageId", true) ?? 0,
        data: stringField(parsed.fields, "data", true) ?? "",
        actor: parsed.fields.actor as string | number | undefined,
      });
      this.sendJson(response, 200, { ok: true, result });
      return;
    }

    const botMatch = /^\/bot[^/]+\/([A-Za-z][A-Za-z0-9]*)$/u.exec(url.pathname);
    const directMatch = /^\/([A-Za-z][A-Za-z0-9]*)$/u.exec(url.pathname);
    const apiMethod = botMatch?.[1] ?? directMatch?.[1];
    if (!apiMethod) {
      this.sendApiError(
        response,
        new SandboxError(
          "E_TELEGRAM_NOT_FOUND",
          "Unknown Telegram API path",
          404,
        ),
      );
      return;
    }
    const parsed =
      method === "GET" || method === "POST"
        ? await parseRequestBody(request)
        : { fields: {}, files: {} };
    for (const [key, value] of url.searchParams)
      if (parsed.fields[key] === undefined) parsed.fields[key] = value;
    const result = await this.dispatchBotMethod(apiMethod, parsed);
    this.sendJson(response, 200, { ok: true, result });
  }

  private handleEvents(response: ServerResponse): void {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    response.write(": tg-sim events\n\n");
    this.sseClients.add(response);
    response.on("close", () => this.sseClients.delete(response));
  }

  private async dispatchBotMethod(
    method: string,
    parsed: ParsedBody,
  ): Promise<unknown> {
    switch (method) {
      case "getMe":
        return apiUser(SANDBOX_BOT);
      case "deleteWebhook":
        return true;
      case "getUpdates":
        return this.getUpdates(parsed.fields);
      case "sendMessage":
        return this.sendMessage(parsed.fields);
      case "editMessageText":
        return this.editMessageText(parsed.fields);
      case "sendDocument":
        return this.sendAttachment("document", parsed);
      case "sendPhoto":
        return this.sendAttachment("photo", parsed);
      case "sendVoice":
        return this.sendAttachment("voice", parsed);
      case "setMessageReaction":
        return this.setMessageReaction(parsed.fields);
      case "sendChatAction":
        return this.sendChatAction(parsed.fields);
      case "answerCallbackQuery":
        return this.answerCallbackQuery(parsed.fields);
      default:
        throw new SandboxError(
          "E_TELEGRAM_METHOD_UNKNOWN",
          `Unsupported Telegram Bot API method ${method}`,
          404,
        );
    }
  }

  private getUpdates(
    fields: Record<string, unknown>,
  ): Promise<SimulatedUpdate[]> {
    const offset = numberField(fields, "offset") ?? 0;
    const timeoutSeconds = Math.min(
      Math.max(numberField(fields, "timeout") ?? 0, 0),
      30,
    );
    this.acknowledgeUpdates(offset);
    const current = this.updatesSince(offset);
    if (current.length > 0 || timeoutSeconds === 0)
      return Promise.resolve(current);
    return new Promise((resolvePromise) => {
      const waiter: UpdateWaiter = {
        offset,
        resolve: resolvePromise,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          resolvePromise([]);
        }, timeoutSeconds * 1000),
      };
      waiter.timer.unref();
      this.waiters.push(waiter);
    });
  }

  private sendMessage(
    fields: Record<string, unknown>,
  ): Record<string, unknown> {
    const chat = this.resolveChat(
      undefined,
      numberField(fields, "chat_id", true),
    );
    const text = stringField(fields, "text", true);
    if (!text)
      throw new SandboxError(
        "E_TELEGRAM_BAD_REQUEST",
        "Message text must not be empty",
      );
    const markup = jsonField(fields.reply_markup);
    const message = this.storeMessage(chat, {
      from: SANDBOX_BOT,
      fromBot: true,
      text,
      parseMode: stringField(fields, "parse_mode"),
      replyMarkup: markup,
      threadId: numberField(fields, "message_thread_id"),
      replyToMessageId: numberField(fields, "reply_to_message_id"),
    });
    this.emit({
      type: "message",
      chatId: chat.config.chatId,
      roomKey: chat.config.key,
      data: { source: "bot", message: apiMessage(message, chat) },
    });
    return apiMessage(message, chat);
  }

  private editMessageText(
    fields: Record<string, unknown>,
  ): Record<string, unknown> {
    const chat = this.resolveChat(
      undefined,
      numberField(fields, "chat_id", true),
    );
    const messageId = numberField(fields, "message_id", true) ?? 0;
    const text = stringField(fields, "text", true);
    const message = chat.messages.get(messageId);
    if (!message || !message.fromBot)
      throw new SandboxError(
        "E_TELEGRAM_MESSAGE_NOT_FOUND",
        "Bot message cannot be edited or does not exist",
        400,
      );
    message.text = text;
    message.parseMode = stringField(fields, "parse_mode") ?? message.parseMode;
    if (fields.reply_markup !== undefined)
      message.replyMarkup = cloneMarkup(jsonField(fields.reply_markup));
    message.editDate = Math.floor(Date.now() / 1000);
    this.emit({
      type: "edited_message",
      chatId: chat.config.chatId,
      roomKey: chat.config.key,
      data: { message: apiMessage(message, chat) },
    });
    return apiMessage(message, chat);
  }

  private attachmentFromInput(
    kind: "document" | "photo" | "voice",
    parsed: ParsedBody,
  ): SimulatedAttachment {
    const fieldName = kind;
    const file = parsed.files[fieldName];
    const raw = parsed.fields[fieldName];
    let filename =
      kind === "photo"
        ? "photo.png"
        : kind === "voice"
          ? "voice.ogg"
          : "document.bin";
    let mimeType =
      kind === "photo"
        ? "image/png"
        : kind === "voice"
          ? "audio/ogg"
          : "application/octet-stream";
    let bytes = Buffer.alloc(0);
    if (file) {
      filename = file.filename;
      mimeType = file.mimeType;
      bytes = Buffer.from(file.data);
    } else if (isObject(raw)) {
      filename = typeof raw.filename === "string" ? raw.filename : filename;
      mimeType = typeof raw.mime_type === "string" ? raw.mime_type : mimeType;
      if (typeof raw.data === "string")
        bytes = Buffer.from(
          raw.data,
          raw.encoding === "base64" ? "base64" : "utf8",
        );
    } else if (typeof raw === "string" && raw.length > 0) {
      filename = raw.split("/").pop() ?? filename;
      bytes = Buffer.from(raw, "utf8");
    }
    const serial = this.nextFileId;
    this.nextFileId += 1;
    return {
      fileId: `sim-file-${serial}`,
      fileUniqueId: `sim-unique-${serial}`,
      kind,
      filename,
      mimeType,
      bytes,
    };
  }

  private sendAttachment(
    kind: "document" | "photo" | "voice",
    parsed: ParsedBody,
  ): Record<string, unknown> {
    const chat = this.resolveChat(
      undefined,
      numberField(parsed.fields, "chat_id", true),
    );
    const attachment = this.attachmentFromInput(kind, parsed);
    const message = this.storeMessage(chat, {
      from: SANDBOX_BOT,
      fromBot: true,
      caption: stringField(parsed.fields, "caption"),
      parseMode: stringField(parsed.fields, "parse_mode"),
      replyMarkup: jsonField(parsed.fields.reply_markup),
      threadId: numberField(parsed.fields, "message_thread_id"),
      replyToMessageId: numberField(parsed.fields, "reply_to_message_id"),
      attachments: [attachment],
    });
    this.emit({
      type: "attachment",
      chatId: chat.config.chatId,
      roomKey: chat.config.key,
      data: {
        kind,
        filename: attachment.filename,
        size: attachment.bytes.length,
        message: apiMessage(message, chat),
      },
    });
    return apiMessage(message, chat);
  }

  private setMessageReaction(fields: Record<string, unknown>): boolean {
    const chat = this.resolveChat(
      undefined,
      numberField(fields, "chat_id", true),
    );
    const messageId = numberField(fields, "message_id", true) ?? 0;
    const message = chat.messages.get(messageId);
    if (!message)
      throw new SandboxError(
        "E_TELEGRAM_MESSAGE_NOT_FOUND",
        "Message does not exist",
        400,
      );
    const raw = jsonField(requireField(fields, "reaction"));
    const list = Array.isArray(raw) ? raw : [];
    message.reactions = list
      .filter(isObject)
      .filter((item) => item.type === "emoji" && typeof item.emoji === "string")
      .map((item) => ({
        type: "emoji" as const,
        emoji: item.emoji as string,
        count: 1,
        users: [SANDBOX_BOT.id],
      }));
    this.emit({
      type: "reaction",
      chatId: chat.config.chatId,
      roomKey: chat.config.key,
      data: { messageId, reactions: message.reactions },
    });
    return true;
  }

  private sendChatAction(fields: Record<string, unknown>): boolean {
    const chat = this.resolveChat(
      undefined,
      numberField(fields, "chat_id", true),
    );
    const action = stringField(fields, "action", true) ?? "";
    if (!/^[a-z_]{2,40}$/u.test(action))
      throw new SandboxError("E_TELEGRAM_BAD_REQUEST", "Invalid chat action");
    const record: SimulatedChatAction = {
      chatId: chat.config.chatId,
      action,
      ...(numberField(fields, "message_thread_id") === undefined
        ? {}
        : { messageThreadId: numberField(fields, "message_thread_id") }),
      at: new Date().toISOString(),
    };
    chat.actions.push(record);
    this.emit({
      type: "chat_action",
      chatId: chat.config.chatId,
      roomKey: chat.config.key,
      data: { ...record },
    });
    return true;
  }

  private answerCallbackQuery(fields: Record<string, unknown>): boolean {
    const id = stringField(fields, "callback_query_id", true) ?? "";
    for (const chat of this.chatsByKey.values()) {
      const query = chat.callbackQueries.get(id);
      if (!query) continue;
      query.answered = true;
      query.answerText = stringField(fields, "text");
      query.showAlert = booleanField(fields, "show_alert") === true;
      this.emit({
        type: "callback_answered",
        chatId: chat.config.chatId,
        roomKey: chat.config.key,
        data: { callbackQueryId: id, text: query.answerText },
      });
      return true;
    }
    throw new SandboxError(
      "E_TELEGRAM_CALLBACK_NOT_FOUND",
      "Callback query does not exist",
      400,
    );
  }

  private sendJson(
    response: ServerResponse,
    status: number,
    value: unknown,
  ): void {
    if (!response.headersSent)
      response.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
      });
    response.end(JSON.stringify(value));
  }

  private sendApiError(response: ServerResponse, error: SandboxError): void {
    if (response.headersSent) {
      response.end();
      return;
    }
    this.sendJson(response, error.statusCode, {
      ok: false,
      error_code: error.statusCode,
      description: error.message,
      sim_code: error.code,
    });
  }
}

export function createMockTelegramServer(
  options: {
    rooms?: SandboxRoomConfig[];
  } = {},
): MockTelegramServer {
  return new MockTelegramServer({ rooms: options.rooms });
}

export async function startMockTelegramServer(
  options: {
    rooms?: SandboxRoomConfig[];
    port?: number;
  } = {},
): Promise<MockTelegramServer> {
  const server = createMockTelegramServer({ rooms: options.rooms });
  await server.start(options.port ?? 0);
  return server;
}
