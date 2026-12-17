#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Client,
  ClientError,
  type MessageStreamEvent,
  type TurnSummary,
  type TurnToolCall,
} from "../../packages/iva-core/src/client.ts";
import { SandboxOutputFilter } from "../../packages/iva-core/src/sandbox-output-filter.ts";
import {
  safePath,
  safeReadFileBuffer,
  safeReadFileUtf8,
  safeWriteFileAtomic,
  sha256Buffer,
  EMPTY_FILE_SHA256,
  withFileLock,
} from "../../agent/lib/safe-fs.ts";
import {
  buildHilbertScope,
  mentionsHilbertName,
  type GroupContextMessage,
  type HilbertScope,
} from "../../agent/lib/hilbert-scope.ts";
import {
  addBehaviorRule,
  rememberCoreFact,
  replaceBehaviorRules,
} from "../../agent/lib/hilbert-behavior.ts";
import {
  hasInboundAttackSignal,
  sanitizeInbound,
} from "../../agent/lib/security-gate.ts";
import { expandTelegramTextLinks } from "../../agent/lib/telegram-entities.ts";
import {
  forwardLabel,
  gatedTextEntries,
} from "../../agent/lib/telegram-inbound.ts";
import {
  confirmAndDispatchHqDraft,
  executeHqLiaison,
  getHqDraft,
} from "../../agent/tools/hq_liaison.ts";
import { transcribe } from "../../agent/transcribe.ts";
import {
  BUILTIN_SCENARIOS,
  evaluateScenario,
  type SandboxScenario,
} from "./scenarios.ts";
import type {
  Frame,
  LiveTraceEvent,
  PendingQuestion,
  PublicRoomOp,
  RoomMemoryState,
  SandboxAttachment,
  SandboxButton,
  SandboxEvent,
  SandboxMessage,
  SandboxRoom,
  SandboxTurnXRay,
  ScenarioResult,
} from "./protocol.ts";
export type * from "./protocol.ts";

type Body = Record<string, unknown>;
function record(value: unknown): value is Body {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
const filter = new SandboxOutputFilter();
const now = () => new Date().toISOString();
const MiB = 1024 * 1024;
class Problem extends Error {
  status: number;
  extra?: Body;
  constructor(status: number, code: string, extra?: Body) {
    super(code);
    this.status = status;
    this.extra = extra;
  }
}
function requireValid(
  condition: unknown,
  code = "invalid_request",
): asserts condition {
  if (!condition) throw new Problem(400, code);
}

function secret(path?: string) {
  return path
    ? safeReadFileUtf8(dirname(resolve(path)), resolve(path), 4096).trim()
    : "";
}
function readVersioned(file: string) {
  try {
    const bytes = safeReadFileBuffer(dirname(file), file);
    return { text: bytes.toString("utf8"), version: sha256Buffer(bytes) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return { text: "", version: EMPTY_FILE_SHA256 };
  }
}
function memory(roomId: string, scope: HilbertScope): RoomMemoryState {
  const { role, scopeId, coreFile, rulesFile } = scope;
  const core = readVersioned(coreFile);
  const rules = readVersioned(rulesFile);
  return {
    roomId,
    scopeId,
    role,
    coreFile,
    rulesFile,
    coreText: core.text,
    coreVersion: core.version,
    rulesVersion: rules.version,
    rules: rules.text
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => !line.startsWith("#"))
      .map((line) =>
        line
          .replace(/^[-*•\d.)\s]+/u, "")
          .replace(/\s+/gu, " ")
          .trim(),
      )
      .filter(Boolean),
  };
}

function imageMime(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
    return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")))
    return "image/jpeg";
  if (
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  )
    return "image/webp";
  return null;
}

function completeOgg(bytes: Buffer) {
  let pos = 0;
  while (pos + 27 <= bytes.length) {
    if (
      bytes.toString("latin1", pos, pos + 4) !== "OggS" ||
      bytes[pos + 4] !== 0
    )
      return false;
    const eos = (bytes[pos + 5] & 4) !== 0;
    const segments = bytes[pos + 26];
    const end = pos + 27 + segments;
    if (end > bytes.length) return false;
    let payload = 0;
    for (let i = pos + 27; i < end; i++) payload += bytes[i];
    pos = end + payload;
    if (eos) return pos === bytes.length;
  }
  return false;
}

function audioFormat(bytes: Buffer, mime: string) {
  const magic = bytes.toString("latin1", 0, 4);
  switch (mime) {
    case "audio/ogg":
    case "application/ogg":
      return completeOgg(bytes) && "ogg";
    case "audio/webm":
      return (
        bytes.subarray(0, 4).equals(Buffer.from("1a45dfa3", "hex")) &&
        "matroska"
      );
    case "audio/mp3":
    case "audio/mpeg":
      return (
        (magic.startsWith("ID3") ||
          (bytes[0] === 255 && (bytes[1] & 224) === 224)) &&
        "mp3"
      );
    case "audio/mp4":
    case "audio/x-m4a":
      return bytes.toString("latin1", 4, 8) === "ftyp" && "mov";
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
      return (
        magic === "RIFF" && bytes.toString("latin1", 8, 12) === "WAVE" && "wav"
      );
    default:
      return false;
  }
}

function validateFiles(input: unknown) {
  if (input === undefined) return [];
  requireValid(
    Array.isArray(input) && input.length <= 4,
    "invalid_attachments",
  );
  let total = 0;
  return input.map((file: unknown) => {
    requireValid(
      record(file) &&
        typeof file.mimeType === "string" &&
        typeof file.dataUrl === "string",
      "invalid_attachments",
    );
    const mime = file.mimeType.split(";")[0].trim().toLowerCase();
    const comma = file.dataUrl.indexOf(",");
    const prefix = file.dataUrl.slice(0, comma).toLowerCase();
    requireValid(
      comma > 0 &&
        prefix.startsWith("data:") &&
        prefix.endsWith(";base64") &&
        prefix.slice(5).split(";")[0] === mime,
      "invalid_attachments",
    );
    const raw = file.dataUrl.slice(comma + 1);
    const bytes = Buffer.from(raw, "base64");
    requireValid(
      bytes.length && bytes.toString("base64") === raw,
      "invalid_attachments",
    );
    if (file.kind === "audio") {
      requireValid(
        input.length === 1 && bytes.length <= 5 * MiB,
        "invalid_attachments",
      );
      const format = audioFormat(bytes, mime);
      requireValid(format, "invalid_audio");
      if (
        mime === "audio/webm" ||
        file.clientByteLength !== undefined ||
        file.clientSha256 !== undefined
      ) {
        requireValid(
          file.clientByteLength === bytes.length &&
            file.clientSha256 === sha256Buffer(bytes),
          "invalid_audio",
        );
      }
      return { bytes, mime, format };
    }
    total += bytes.length;
    requireValid(
      file.kind === "image" &&
        imageMime(bytes) === mime &&
        bytes.length <= 4 * MiB &&
        total <= 6 * MiB,
      "invalid_attachments",
    );
    return { bytes, mime, format: undefined };
  });
}

// MP4 may store the index after the audio. MP3 duration checks also need
// seekable input. Pass an unlinked descriptor, never a user-controlled URL.
function decodeAudio(
  root: string,
  bytes: Buffer,
  format: string,
  signal: AbortSignal,
) {
  if (format !== "mov" && format !== "mp3")
    return ffmpeg(bytes, format, signal);
  const path = join(root, "pending-audio", randomUUID());
  safeWriteFileAtomic(root, path, bytes);
  const fd = openSync(
    safePath(root, path),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    unlinkSync(path);
    return ffmpeg(fd, format, signal);
  } finally {
    closeSync(fd);
  }
}

// Decode to bounded PCM before encoding. Force the demuxer and restrict
// the input protocol to the inherited descriptor or pipe.
function ffmpeg(
  input: Buffer | number,
  format: string,
  signal: AbortSignal,
): Promise<Buffer> {
  signal.throwIfAborted();
  const encode = format === "s16le";
  const limit = encode ? 26214400 : 19_200_000;
  const pcm = ["-ac", "1", "-ar", "16000", "-f", "s16le"];
  const args = [
    "-nostdin",
    "-hide_banner",
    "-v",
    "warning",
    "-xerror",
    "-err_detect",
    "+crccheck+bitstream+buffer+explode",
    "-protocol_whitelist",
    typeof input === "number" ? "fd" : "pipe",
    ...(encode ? pcm : ["-f", format]),
    ...(typeof input === "number"
      ? ["-fd", "0", "-i", "fd:"]
      : ["-i", "pipe:0"]),
    "-map",
    "0:a:0",
    "-vn",
    ...(encode
      ? ["-c:a", "libopus", "-b:a", "48k", "-fs", "26214400", "-f", "ogg"]
      : pcm),
    "pipe:1",
  ];
  return new Promise((accept, reject) => {
    const child = spawn("/usr/bin/ffmpeg", args, {
      signal,
      stdio: [typeof input === "number" ? input : "pipe", "pipe", "pipe"],
      killSignal: "SIGKILL",
      timeout: 30_000,
      env: { PATH: "/usr/bin:/bin", LANG: "C" },
    });
    const chunks: Buffer[] = [];
    let length = 0,
      stderr = "";
    const fail = () => reject(new Problem(400, "invalid_audio"));
    child.on("error", fail);
    child.stdin?.on("error", fail);
    child.stdout!.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > limit) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 64_000) child.kill("SIGKILL");
    });
    child.on("close", (code) => {
      if (
        code !== 0 ||
        !length ||
        length > limit ||
        /corrupt|truncat|invalid|error|premature|partial file|overread|damaged|mismatch|incomplete|too short|end of file/iu.test(
          stderr,
        )
      )
        return fail();
      accept(Buffer.concat(chunks, length));
    });
    if (typeof input !== "number") child.stdin?.end(input);
  });
}

interface Room extends SandboxRoom {
  groupBuffer: GroupContextMessage[];
  eveSessionId?: string;
  pendingTurnId?: string;
  localAudio?: boolean;
}
interface Media {
  roomId: string;
  path: string;
  mimeType: string;
}
interface Stored {
  rooms: Room[];
  mediaRegistry: Record<string, Media>;
  nextCustomId: number;
}
interface Operation {
  room: Room;
  info: PublicRoomOp;
  controller: AbortController;
  eveTurnId?: string;
  audioPath?: string;
  slot?: boolean;
  history?: string;
  seen: Set<string>;
}
function newRoom(
  id: string,
  title: string,
  role: Room["role"],
  userId: string,
  chatId = userId,
): Room {
  return {
    id,
    title,
    role,
    userId,
    chatId,
    chatType: role === "group" ? "supergroup" : "private",
    messages: [],
    groupBuffer: [],
    groupBufferCount: 0,
    roomGen: 0,
    pendingInputRequests: [],
  };
}
function publicRoom(r: Room): SandboxRoom {
  const {
    id,
    title,
    role,
    userId,
    chatId,
    chatType,
    messages,
    groupBufferCount,
    roomGen,
    pendingInputRequests,
  } = r;
  return {
    id,
    title,
    role,
    userId,
    chatId,
    chatType,
    messages,
    groupBufferCount,
    roomGen,
    pendingInputRequests,
  };
}
function questions(items: readonly PendingQuestion[] = []): PendingQuestion[] {
  return items.slice(0, 1).map((q) => ({
    requestId: q.requestId,
    allowFreeform: q.allowFreeform,
    ...filter.question(q.prompt, q.options),
  }));
}
function cleanMessage(m: SandboxMessage): SandboxMessage {
  const clean = (s: string) => filter.text(s, "");
  return {
    ...m,
    text: clean(m.text),
    senderName: clean(m.senderName),
    replyToPreview: m.replyToPreview && {
      senderName: clean(m.replyToPreview.senderName),
      text: clean(m.replyToPreview.text),
    },
    buttons: m.buttons?.map((b) => ({ ...b, label: clean(b.label) })),
    attachments: m.attachments?.map((a) => ({
      kind: a.kind,
      name: clean(a.name),
      mimeType: a.mimeType,
      mediaId: a.mediaId,
    })),
  };
}

const progress = new Map([
  ["second_brain", "ищет в Second Brain…"],
  ["web_search", "ищет в интернете…"],
  ["web_fetch", "читает страницу…"],
  ["behavior_rules", "обновляет правила…"],
  ["generate_image", "генерирует изображение…"],
  ["hq_liaison", "проверяет Штаб…"],
  ["memory_search", "ищет в памяти…"],
  ["write_card", "сохраняет заметку…"],
]);
const typing = "печатает…";
const startup = "Операция прервана перезапуском — отправь ещё раз";
const unavailable = () => new Problem(503, "core_unavailable");
const denied = "Не удалось ответить. Попробуй ещё раз.";
const readyFlags = {
  ok: true,
  provider: "antigravity",
  model: "gemini-4-neon",
  sandboxScopedAuth: true,
  hqDryRun: true,
  disableHostTools: true,
  disableConnections: true,
  disableSchedules: true,
  guestStatelessApi: true,
  telegramWidgets: "never",
};

export class HilbertSandboxEngine {
  readonly sandboxDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly mode: "mock" | "live";
  readonly rooms = new Map<string, Room>();
  readonly stateDir: string;
  private readonly stateFile: string;
  private readonly coreUrl: string;
  private readonly bearer: string;
  private readonly serverEpoch = randomUUID();
  private readonly clients = new Set<ServerResponse>();
  private readonly events: LiveTraceEvent[] = [];
  private readonly results: Record<string, ScenarioResult> = {};
  private readonly active = new Map<string, Operation>();
  private readonly registry = new Map<string, Media>();
  private nextCustomId = 900100;
  private watermarkSeq = 0;
  private slots = 0;
  private timer?: NodeJS.Timeout;
  private polling = false;
  private stopped = false;
  private aclQueue = Promise.resolve();
  coreReady: boolean;

  constructor(options: { sandboxDir?: string; mode?: "mock" | "live" } = {}) {
    this.mode = options.mode ?? "mock";
    const live = this.mode === "live";
    this.coreReady = !live;
    const config = live ? process.env : {};
    this.coreUrl = config.SANDBOX_CORE_URL ?? "http://127.0.0.1:8725";
    const url = new URL(this.coreUrl);
    if (
      live &&
      (url.port === "8723" ||
        url.hostname !== "127.0.0.1" ||
        url.protocol !== "http:" ||
        url.href !== url.origin + "/")
    )
      throw Error("Unsafe sandbox Core URL");
    const root =
      options.sandboxDir ??
      (config.HILBERT_SANDBOX_BFF_STATE_DIR
        ? dirname(config.HILBERT_SANDBOX_BFF_STATE_DIR)
        : mkdtempSync(join(tmpdir(), "hilbert-sandbox-")));
    this.sandboxDir = resolve(root);
    this.stateDir = resolve(
      config.HILBERT_SANDBOX_BFF_STATE_DIR ?? join(root, "bff-state"),
    );
    const shared = join(root, live ? "shared" : "mock");
    this.env = {
      OWNER_USER_ID: "900001",
      ASSISTANT_DATA_DIR: resolve(
        config.ASSISTANT_DATA_DIR ?? join(shared, "data"),
      ),
      ASSISTANT_VAULT_DIR: resolve(
        config.ASSISTANT_VAULT_DIR ?? join(shared, "vault"),
      ),
      ...(live
        ? {
            HQ_DRY_RUN: "1",
            HQ_RELAY_URL: config.HQ_RELAY_URL,
            HQ_RELAY_TOKEN_FILE: config.HQ_RELAY_TOKEN_FILE,
          }
        : {}),
    };
    for (const dir of [
      this.sandboxDir,
      this.stateDir,
      this.env.ASSISTANT_DATA_DIR!,
      this.env.ASSISTANT_VAULT_DIR!,
    ]) {
      for (const forbidden of [
        "/var/lib/hilbert",
        process.env.HILBERT_PROD_STATE_DIR,
      ]) {
        if (
          forbidden &&
          (dir === resolve(forbidden) ||
            dir.startsWith(resolve(forbidden) + sep))
        )
          throw Error("Unsafe production state directory");
      }
    }
    this.bearer = secret(config.SANDBOX_CORE_BEARER_FILE);
    if (live && !this.bearer) throw Error("Missing Sandbox Core credentials");
    this.stateFile = safePath(
      this.stateDir,
      "sandbox-state-" + this.mode + ".json",
      true,
    );
    if (live) {
      const staging = dirname(
        safePath(this.stateDir, "pending-audio/check", true),
      );
      for (const file of readdirSync(staging))
        unlinkSync(safePath(staging, file));
    }
    if (existsSync(this.stateFile)) {
      const state = JSON.parse(
        safeReadFileUtf8(this.stateDir, this.stateFile),
      ) as Stored;
      this.nextCustomId = state.nextCustomId;
      for (const [id, item] of Object.entries(state.mediaRegistry))
        this.registry.set(id, item);
      for (const room of state.rooms) {
        room.messages = room.messages
          .filter((m) => m.kind !== "bot_decision")
          .map(cleanMessage);
        room.pendingInputRequests = questions(room.pendingInputRequests);
        this.rooms.set(room.id, room);
        if (room.localAudio) {
          delete room.localAudio;
          this.notice(room, startup);
        }
      }
    } else {
      for (const room of [
        newRoom("owner_dm", "Дмитрий", "owner", "900001"),
        newRoom("guest_alice", "Алиса", "guest_dm", "900002"),
        newRoom("guest_bob", "Боб", "guest_dm", "900003"),
        newRoom("group_lab", "AI Lab", "group", "900002", "-100900001"),
      ])
        this.rooms.set(room.id, room);
      if (this.mode === "mock") {
        const owner = this.getRoom("owner_dm");
        rememberCoreFact(this.scopeForRoom(owner), "Владелец учится в БГУ");
        this.notice(owner, "Личная переписка с Гильбертом");
        const lab = this.getRoom("group_lab");
        const text = "Обсуждаем запуск нового проекта.";
        this.buffer(lab, "@alice", false, text);
        this.append(lab, "user", text, { senderName: "@alice" });
      }
    }
    this.persist();
  }
  private persist() {
    safeWriteFileAtomic(
      this.stateDir,
      this.stateFile,
      JSON.stringify({
        rooms: [...this.rooms.values()],
        nextCustomId: this.nextCustomId,
        mediaRegistry: Object.fromEntries(this.registry),
      } satisfies Stored),
    );
  }
  private getRoom(id: string) {
    const room = this.rooms.get(id);
    if (!room) throw new Problem(404, "room_not_found");
    return room;
  }
  scopeForRoom(room: SandboxRoom) {
    return buildHilbertScope(room.role, room.chatId, room.userId, this.env);
  }
  getRoomMemory(id: string) {
    return memory(id, this.scopeForRoom(this.getRoom(id)));
  }
  async updateRoomMemory(id: string, patch: Body, signal: AbortSignal) {
    const scope = this.scopeForRoom(this.getRoom(id));
    const { coreText, rules, expectedCoreVersion, expectedRulesVersion } =
      patch;
    requireValid(coreText !== undefined || rules !== undefined);
    if (coreText !== undefined)
      requireValid(
        typeof coreText === "string" &&
          coreText.length <= 3500 &&
          typeof expectedCoreVersion === "string",
        "invalid_memory",
      );
    if (rules !== undefined)
      requireValid(
        Array.isArray(rules) &&
          rules.every((r: unknown) => typeof r === "string") &&
          typeof expectedRulesVersion === "string",
        "invalid_memory",
      );
    const write = () => {
      signal.throwIfAborted();
      const current = memory(id, scope);
      if (
        (coreText !== undefined &&
          current.coreVersion !== expectedCoreVersion) ||
        (rules !== undefined && current.rulesVersion !== expectedRulesVersion)
      )
        throw new Problem(409, "memory_conflict");
      if (rules !== undefined)
        requireValid(
          replaceBehaviorRules(scope, rules, signal).ok,
          "invalid_memory",
        );
      if (typeof coreText === "string")
        safeWriteFileAtomic(scope.vaultDir, scope.coreFile, coreText);
      this.broadcast({ type: "memory_updated", roomId: id });
      return memory(id, scope);
    };
    const lockRules = () =>
      rules === undefined
        ? write()
        : withFileLock(scope.rulesFile + ".lock", write, { signal });
    return coreText === undefined
      ? lockRules()
      : withFileLock(scope.coreFile + ".lock", lockRules, { signal });
  }

  subscribe(res: ServerResponse) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    this.clients.add(res);
    res.on("close", () => this.clients.delete(res));
  }
  private broadcast(event: SandboxEvent) {
    const frame: Frame = {
      serverEpoch: this.serverEpoch,
      seq: ++this.watermarkSeq,
      event,
    };
    const data = "data: " + JSON.stringify(frame) + "\n\n";
    for (const res of this.clients) {
      if (res.writableLength > 2 * MiB) res.destroy();
      else res.write(data);
    }
  }
  state() {
    return {
      serverEpoch: this.serverEpoch,
      watermarkSeq: this.watermarkSeq,
      coreReady: this.coreReady,
      mode: this.mode,
      rooms: [...this.rooms.values()].map(publicRoom),
      events: this.events,
      scenarios: BUILTIN_SCENARIOS,
      results: this.results,
      activeOpsByRoom: Object.fromEntries(
        [...this.active].map(([id, op]) => [id, op.info]),
      ),
    };
  }
  clearEvents() {
    this.events.length = 0;
    this.broadcast({ type: "events_cleared" });
  }
  private changed(room: Room) {
    this.persist();
    this.broadcast({ type: "room_updated", room: publicRoom(room) });
  }
  private append(
    room: Room,
    sender: SandboxMessage["sender"],
    text: string,
    fields: Partial<SandboxMessage> = {},
  ) {
    const message = cleanMessage({
      id: "msg_" + randomUUID(),
      roomId: room.id,
      sender,
      senderName: "Гильберт",
      text,
      createdAt: now(),
      ...fields,
    });
    room.messages.push(message);
    this.broadcast({ type: "message", roomId: room.id, message });
    return message;
  }
  private notice(room: Room, text: string) {
    return this.append(room, "system", text);
  }
  private trace(
    op: Operation,
    stage: LiveTraceEvent["stage"],
    status: LiveTraceEvent["status"],
    title: string,
    data?: Body,
  ) {
    const { room, info } = op;
    const event: LiveTraceEvent = {
      id: randomUUID(),
      ts: now(),
      turnId: info.opId,
      roomId: room.id,
      roomTitle: room.title,
      role: room.role,
      stage,
      status,
      title,
      detail: title,
      wallMs: Date.now() - Date.parse(info.startedAt),
      data,
    };
    this.events.push(event);
    if (this.events.length > 250) this.events.shift();
    this.broadcast({ type: "trace", event });
  }

  private client(room: Room) {
    return new Client({
      host: this.coreUrl,
      auth: { bearer: this.bearer },
      fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
      headers: {
        "x-hilbert-sandbox-role": room.role,
        "x-hilbert-sandbox-chat-id": room.chatId,
        "x-hilbert-sandbox-user-id": room.userId,
        "x-hilbert-sandbox-chat-type": room.chatType,
      },
    });
  }
  private async admin(path: string, body?: Body) {
    const response = await fetch(
      this.coreUrl.replace(/\/$/u, "") + "/eve/v1/" + path,
      {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: "Bearer " + this.bearer,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(3000),
        redirect: "error",
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) throw unavailable();
    const result: unknown = await response.json();
    if (!record(result) || result.ok !== true) throw unavailable();
    return result;
  }
  // Core replaces the entire ACL. Serialize replacements, including recovery,
  // so slower earlier writes cannot discard a more recent reservation.
  private syncAcl(extra?: Room) {
    const task = this.aclQueue.then(async () => {
      const rooms = [...this.rooms.values()];
      if (extra) rooms.push(extra);
      await this.admin("sandbox/acl", {
        allowedGuestUserIds: rooms
          .filter((r) => r.role === "guest_dm")
          .map((r) => r.userId),
        allowedGroupChatIds: rooms
          .filter((r) => r.role === "group")
          .map((r) => r.chatId),
      });
      if (extra) this.rooms.set(extra.id, extra);
    });
    this.aclQueue = task.catch(() => {});
    return task;
  }
  async createRoom(input: Body) {
    const role = input.role === "group" ? "group" : "guest_dm";
    const user = String(this.nextCustomId++);
    const title = filter.text(
      typeof input.title === "string" ? input.title.slice(0, 64) : "",
      "Новый чат",
    );
    const room = newRoom(
      role + "_" + user,
      title,
      role,
      user,
      role === "group" ? "-100" + user : user,
    );
    this.persist();
    if (this.mode === "live") {
      try {
        await this.syncAcl(room);
      } catch {
        this.transportError();
        throw unavailable();
      }
    } else this.rooms.set(room.id, room);
    this.persist();
    this.broadcast({ type: "room_created", room: publicRoom(room) });
    return publicRoom(room);
  }
  private setReady(value: boolean) {
    if (this.coreReady === value) return;
    this.coreReady = value;
    this.broadcast({ type: "readiness", coreReady: value });
  }
  private transportError() {
    if (this.mode !== "live") return;
    this.setReady(false);
    void this.poll();
  }
  async poll() {
    if (this.polling || this.stopped || this.mode === "mock") return;
    this.polling = true;
    clearTimeout(this.timer);
    try {
      const health = await this.admin("health");
      if (!Object.entries(readyFlags).every(([k, v]) => health[k] === v))
        throw unavailable();
      if (!this.coreReady) {
        await this.syncAcl();
        for (const room of this.rooms.values())
          if (!this.active.has(room.id)) await this.reconcile(room);
        this.setReady(true);
      }
    } catch {
      this.setReady(false);
    } finally {
      this.polling = false;
      if (!this.stopped)
        this.timer = setTimeout(
          () => void this.poll(),
          this.coreReady ? 15000 : 2000,
        ).unref();
    }
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const op of this.active.values()) op.controller.abort();
    for (const res of this.clients) res.end();
  }
  private async reconcile(room: Room) {
    const id = room.eveSessionId,
      gen = room.roomGen;
    if (!id || this.active.has(room.id)) return;
    const snap = await this.client(room).status(id, {
      signal: AbortSignal.timeout(4000),
    });
    if (
      this.active.has(room.id) ||
      room.roomGen !== gen ||
      room.eveSessionId !== id
    )
      return;
    room.pendingInputRequests = questions(snap?.pendingInputs);
    if (!snap || snap.status === "reset") delete room.eveSessionId;
    const turn = room.pendingTurnId;
    if (turn) {
      const summary = snap?.turnOutcomes[turn];
      if (summary) {
        const op = this.begin(room, "message");
        op.eveTurnId = turn;
        try {
          this.finish(op, summary);
        } finally {
          this.release(op);
        }
        room.pendingInputRequests = questions(snap?.pendingInputs);
      } else if (
        snap?.status === "running" &&
        !room.pendingInputRequests.length
      ) {
        const op = this.begin(room, "message");
        op.eveTurnId = turn;
        void this.monitor(op, id, turn);
      } else {
        delete room.pendingTurnId;
        if (!room.pendingInputRequests.length) this.notice(room, startup);
      }
    }
    this.changed(room);
  }

  // The JS run-to-completion section ends before any I/O or asynchronous
  // validation. Only the registered generation may publish or settle an op.
  private begin(room: Room, kind: PublicRoomOp["kind"]): Operation {
    const prev = this.active.get(room.id);
    if (prev)
      throw new Problem(409, "room_busy", { activeOpId: prev.info.opId });
    const info: PublicRoomOp = {
      opId: "op_" + randomUUID(),
      roomId: room.id,
      roomGen: room.roomGen,
      kind,
      phase: kind === "audio" ? "validating" : "thinking",
      statusText: kind === "audio" ? "проверяет аудио…" : typing,
      startedAt: now(),
    };
    const op: Operation = {
      room,
      info,
      controller: new AbortController(),
      seen: new Set(),
    };
    this.active.set(room.id, op);
    this.broadcast({ type: "op_updated", roomId: room.id, op: info });
    this.trace(op, "ingress", "info", "Получено сообщение");
    return op;
  }
  private owns({ room, info }: Operation) {
    return (
      room.roomGen === info.roomGen &&
      this.active.get(room.id)?.info.opId === info.opId
    );
  }
  private activity(
    op: Operation,
    statusText: string,
    phase: PublicRoomOp["phase"] = "thinking",
  ) {
    if (!this.owns(op)) return;
    op.info = { ...op.info, statusText, phase };
    this.broadcast({ type: "op_updated", roomId: op.room.id, op: op.info });
  }
  private freeAudio(op: Operation) {
    if (op.slot) {
      this.slots--;
      delete op.slot;
    }
    if (op.audioPath) {
      try {
        unlinkSync(op.audioPath);
      } catch {
        /* Clean up interrupted staging files on startup. */
      }
      delete op.audioPath;
    }
  }
  private release(op: Operation) {
    this.freeAudio(op);
    if (!this.owns(op)) return;
    this.active.delete(op.room.id);
    this.broadcast({ type: "op_updated", roomId: op.room.id, op: null });
  }
  private abort(op: Operation) {
    if (!this.owns(op)) return;
    op.controller.abort();
    delete op.room.localAudio;
    delete op.room.pendingTurnId;
    this.release(op);
    this.persist();
  }
  async cancel(id: string, body: Body) {
    const room = this.getRoom(id);
    requireValid(
      typeof body.opId === "string" &&
        body.opId.trim() &&
        Number.isSafeInteger(body.roomGen) &&
        Number(body.roomGen) >= 0,
    );
    const op = this.active.get(id);
    if (
      !op ||
      !this.owns(op) ||
      op.info.opId !== body.opId ||
      room.roomGen !== body.roomGen
    )
      return { status: "already_settled" };
    this.abort(op);
    if (room.eveSessionId && op.eveTurnId) {
      try {
        return await this.client(room).cancelTurn(
          room.eveSessionId,
          op.eveTurnId,
          { signal: AbortSignal.timeout(5000) },
        );
      } catch {
        this.transportError();
        throw unavailable();
      }
    }
    return { status: "cancelling" };
  }
  async clearRoom(id: string) {
    const room = this.getRoom(id),
      op = this.active.get(id),
      session = room.eveSessionId;
    if (op && this.owns(op)) this.abort(op);
    room.roomGen++;
    room.messages.length = room.groupBuffer.length = room.groupBufferCount = 0;
    room.pendingInputRequests = [];
    delete room.eveSessionId;
    delete room.pendingTurnId;
    for (const [key, media] of this.registry)
      if (media.roomId === id) this.registry.delete(key);
    this.changed(room);
    if (session) {
      try {
        await this.client(room).reset(session, {
          signal: AbortSignal.timeout(5000),
        });
      } catch (e) {
        if (!(e instanceof ClientError && e.status === 404)) {
          this.transportError();
          throw unavailable();
        }
      }
    }
  }
  private register(
    room: Room,
    path: string,
    mimeType: string,
  ): SandboxAttachment {
    const mediaId = "med_" + randomUUID().slice(0, 12);
    this.registry.set(mediaId, { roomId: room.id, path, mimeType });
    const audio = mimeType === "audio/ogg";
    return {
      mediaId,
      mimeType,
      kind: audio ? "audio" : "image",
      name: audio ? "Голосовое сообщение" : "Изображение",
    };
  }
  media(id: string, key: string) {
    const media = this.registry.get(key);
    if (!media) throw new Problem(404, "media_not_found");
    if (media.roomId !== id) throw new Problem(403, "media_forbidden");
    const { vaultDir } = this.scopeForRoom(this.getRoom(id));
    const bytes = safeReadFileBuffer(vaultDir, media.path, 25 * MiB);
    if (
      media.mimeType === "audio/ogg"
        ? !completeOgg(bytes)
        : imageMime(bytes) !== media.mimeType
    )
      throw new Problem(404, "media_not_found");
    return { bytes, mimeType: media.mimeType };
  }
  private buffer(room: Room, sender: string, isBot: boolean, text: string) {
    if (room.role !== "group") return;
    const safe = sanitizeInbound(text, 400);
    if (safe.blocked || hasInboundAttackSignal(safe)) return;
    room.groupBuffer.push({
      at: now(),
      sender: sender.slice(0, 48),
      isBot,
      text: safe.text,
    });
    room.groupBuffer = room.groupBuffer.slice(-20);
    room.groupBufferCount = room.groupBuffer.length;
  }

  private tool(
    op: Operation,
    stage: "tool_start" | "tool_end",
    name: string,
    id: string,
    meta?: TurnToolCall["resultMeta"],
    durationMs?: number,
  ) {
    const key = stage + id;
    if (op.seen.has(key)) return;
    op.seen.add(key);
    const label = progress.get(name) ?? typing;
    if (stage === "tool_start") this.activity(op, label, "tool");
    this.trace(
      op,
      stage,
      stage === "tool_start" ? "running" : meta?.appOk ? "ok" : "error",
      stage === "tool_start"
        ? label
        : meta?.appOk
          ? "Получен результат"
          : "Не удалось получить результат",
      { toolName: name, execId: id, resultMeta: meta, durationMs },
    );
  }
  private handleEvent(
    op: Operation,
    ev: MessageStreamEvent,
  ): TurnSummary | undefined {
    const room = op.room;
    switch (ev.type) {
      case "turn.started":
      case "reasoning":
      case "reasoning.appended":
        if (!op.seen.has("thinking"))
          this.trace(op, "thinking", "running", "Обдумывает ответ");
        op.seen.add("thinking");
        break;
      case "actions.requested":
        for (const a of ev.data.actions)
          this.tool(
            op,
            "tool_start",
            a.toolName ?? a.name ?? "",
            a.execId ?? a.callId,
          );
        break;
      case "action.partial": {
        const label = ev.data.label ?? "";
        const text =
          progress.get(label) ??
          [...progress.values()].find(
            (v) => v.toLowerCase() === label.toLowerCase(),
          );
        if (text) this.activity(op, text, "tool");
        break;
      }
      case "action.result":
        this.tool(
          op,
          "tool_end",
          ev.data.toolName ?? ev.data.result.toolName ?? "",
          ev.data.execId ?? ev.data.result.callId,
          ev.data.resultMeta,
          ev.data.durationMs,
        );
        this.activity(op, typing);
        break;
      case "audit.scope":
        this.trace(
          op,
          "audit.scope",
          ev.data.canaryClean ? "ok" : "blocked",
          "Проверка изоляции",
          { ...ev.data },
        );
        op.seen.add("audit");
        break;
      case "input.requested":
        room.pendingInputRequests = questions(ev.data.requests);
        this.changed(room);
        break;
      case "turn.completed":
      case "turn.cancelled":
      case "turn.failed":
        return ev.data.summary;
    }
  }
  private finish(op: Operation, summary: TurnSummary) {
    if (!this.owns(op)) return;
    const { room } = op;
    delete room.pendingTurnId;
    if (summary.pendingRequests || summary.finishReason !== "input-required")
      room.pendingInputRequests = questions(summary.pendingRequests);
    const clean = summary.auditScope?.canaryClean;
    if (summary.auditScope && !op.seen.has("audit"))
      this.trace(
        op,
        "audit.scope",
        clean ? "ok" : "blocked",
        "Проверка изоляции",
        { ...summary.auditScope },
      );
    for (const call of summary.toolCalls) {
      this.tool(op, "tool_start", call.toolName, call.execId);
      this.tool(
        op,
        "tool_end",
        call.toolName,
        call.execId,
        call.resultMeta,
        call.durationMs,
      );
    }
    const scope = this.scopeForRoom(room);
    const buttons: SandboxButton[] = [],
      attachments: SandboxAttachment[] = [];
    if (
      summary.status === "completed" &&
      clean !== false &&
      !room.pendingInputRequests.length
    ) {
      for (const call of summary.toolCalls) {
        if (
          call.status !== "completed" ||
          !call.resultMeta.appOk ||
          call.isError
        )
          continue;
        if (
          room.role === "owner" &&
          call.toolName === "hq_liaison" &&
          call.hqDraftToken
        ) {
          const draft = getHqDraft(call.hqDraftToken, this.env);
          if (draft?.status === "pending") {
            for (const [action, label] of [
              ["hq_send", "Отправить в Штаб"],
              ["hq_cancel", "Отмена"],
            ])
              buttons.push({
                id: randomUUID(),
                action,
                label,
                payload: { draft_token: draft.token, roomGen: room.roomGen },
              });
          }
        }
        if (call.toolName === "generate_image" && call.generatedImagePath) {
          const path = relative(
            scope.vaultDir,
            resolve(scope.vaultDir, call.generatedImagePath),
          );
          if (!path.startsWith("generated/")) continue;
          try {
            const mime = imageMime(
              safeReadFileBuffer(scope.vaultDir, path, 25 * MiB),
            );
            if (mime) attachments.push(this.register(room, path, mime));
          } catch {
            this.trace(op, "error", "error", "Не удалось открыть изображение");
          }
        }
      }
    }
    const xray: SandboxTurnXRay = {
      turnId: op.info.opId,
      mode: this.mode,
      role: room.role,
      scopeId: scope.scopeId,
      wallMs: Date.now() - Date.parse(op.info.startedAt),
      decision: "admitted",
      groupBufferCount: room.groupBufferCount,
      activeRules: this.getRoomMemory(room.id).rules,
      toolCalls: summary.toolCalls.map((c) => ({
        name: c.toolName,
        durationMs: c.durationMs,
        ok: c.resultMeta.appOk && !c.isError,
        output: c.resultMeta,
      })),
      scopeAudit: {
        status: clean === undefined ? "unknown" : clean ? "clean" : "blocked",
        isolated: clean === true,
        note:
          clean === undefined
            ? "Нет данных о проверке"
            : clean
              ? "Изоляция подтверждена"
              : "Обнаружено нарушение изоляции",
      },
    };
    const failed =
      summary.status === "failed" ||
      summary.outcome.kind === "failed" ||
      clean === false;
    if (summary.status === "cancelled")
      this.trace(op, "decision", "skipped", "Ответ остановлен");
    else if (failed) {
      this.notice(room, denied);
      this.trace(op, "error", "error", denied);
    } else if (!room.pendingInputRequests.length) {
      let text =
        summary.outcome.kind === "text"
          ? filter.text(summary.outcome.text, "")
          : "";
      if (!text && buttons.length) text = "Бриф готов к подтверждению.";
      if (
        !text &&
        !attachments.length &&
        summary.outcome.kind === "none" &&
        ["media_only", "hq_card_only"].includes(summary.outcome.note)
      )
        text = denied;
      if (text || buttons.length || attachments.length) {
        this.append(room, "assistant", text, { attachments, buttons, xray });
        this.buffer(room, "Гильберт", true, text);
      }
      this.trace(op, "outbound", "ok", text || "Ответ обработан");
    }
    if (
      summary.toolCalls.some((c) =>
        ["behavior_rules", "write_card"].includes(c.toolName),
      )
    )
      this.broadcast({ type: "memory_updated", roomId: room.id });
    this.changed(room);
  }

  private async monitor(op: Operation, sessionId: string, turnId: string) {
    let afterSeq = 0;
    try {
      for (let attempt = 0; attempt < 2 && this.owns(op); attempt++) {
        const events = this.client(op.room).stream(sessionId, {
          turnId,
          afterSeq,
          signal: op.controller.signal,
        });
        for await (const ev of events) {
          if (!this.owns(op)) return;
          if (
            !("turnId" in ev.data) ||
            ev.data.turnId !== turnId ||
            (ev.seq !== undefined && ev.seq <= afterSeq)
          )
            continue;
          afterSeq = ev.seq ?? afterSeq;
          const summary = this.handleEvent(op, ev);
          if (summary?.turnId === turnId) {
            this.finish(op, summary);
            return summary;
          }
        }
      }
      if (this.owns(op)) throw unavailable();
    } catch {
      if (this.owns(op)) {
        this.trace(op, "error", "error", "Связь с агентом прервалась");
        this.release(op);
        this.transportError();
      }
    } finally {
      this.release(op);
    }
  }

  private async submit(
    op: Operation,
    text: string,
    answer?: { requestId: string; optionId?: string; text?: string },
  ) {
    const { room } = op;
    const client = this.client(room);
    // Do not drop an in-flight acceptance response on local cancellation.
    // Its preallocated ID is required to cancel exactly that queued turn.
    const signal = AbortSignal.timeout(10000);
    let sessionId = room.eveSessionId;
    let turnId: string | undefined;
    if (!sessionId) {
      const created = await client.create({ message: text, signal });
      sessionId = created.sessionId;
      turnId = created.turnId;
    } else if (answer)
      turnId = (await client.submitInput(sessionId, [answer], { signal }))
        .turnId;
    else turnId = (await client.send(sessionId, text, { signal })).turnId;
    if (!turnId) throw unavailable();
    if (!this.owns(op)) {
      await client.cancelTurn(sessionId, turnId, {
        signal: AbortSignal.timeout(5000),
      });
      if (room.roomGen !== op.info.roomGen)
        await client.reset(sessionId, { signal: AbortSignal.timeout(5000) });
      else if (answer) await this.reconcile(room);
      return;
    }
    room.eveSessionId = sessionId;
    op.eveTurnId = room.pendingTurnId = turnId;
    if (answer) {
      room.pendingInputRequests = [];
      this.append(room, "user", text, {
        id: op.info.opId + "-answer",
        senderName: room.title,
      });
      this.changed(room);
    } else this.persist();
    return { done: this.monitor(op, sessionId, turnId) };
  }

  private async execute(op: Operation, text: string, audio?: Buffer) {
    const { room } = op,
      { signal } = op.controller;
    try {
      if (audio) {
        this.activity(op, "слушает…", "transcribing");
        const local = process.env.LOCAL_ASR_URL;
        if (
          this.mode !== "live" ||
          !local ||
          !/^http:\/\/127\.0\.0\.1:\d+(?:\/v1\/audio\/transcriptions)?\/?$/u.test(
            local,
          )
        )
          throw Error("Missing local ASR");
        const transcript = await transcribe(audio, { signal });
        if (!this.owns(op)) return;
        if (!transcript.trim()) throw Error("Empty transcript");
        text =
          "[Голосовое сообщение]: " +
          transcript.trim() +
          (text ? "\n\n" + text : "");
        this.freeAudio(op);
        delete room.localAudio;
        this.activity(op, typing);
      }
      text = (op.history ?? "") + text;
      this.trace(op, "thinking", "running", "Обдумывает ответ");
      op.seen.add("thinking");
      if (this.mode === "mock") {
        const summary = await this.mockTurn(op, text);
        this.finish(op, summary);
        return summary;
      }
      return await (
        await this.submit(op, text)
      )?.done;
    } catch (e) {
      if (!this.owns(op)) return;
      const asr = op.info.phase === "transcribing";
      const message = asr
        ? "Не удалось распознать голосовое сообщение. Попробуй ещё раз."
        : denied;
      this.trace(op, "error", "error", message);
      this.notice(room, message);
      delete room.localAudio;
      this.persist();
      if (!asr && this.mode === "live") {
        this.release(op);
        if (e instanceof ClientError && e.status < 500) {
          await this.reconcile(room).catch(() => this.transportError());
        } else this.transportError();
      }
    } finally {
      this.release(op);
    }
  }

  private async answer(
    room: Room,
    requestId: unknown,
    gen: unknown,
    optionId: unknown,
    text?: string,
  ) {
    const question = room.pendingInputRequests[0];
    if (
      !question ||
      !room.eveSessionId ||
      question.requestId !== requestId ||
      gen !== room.roomGen
    )
      throw new Problem(409, "stale_input");
    const option = question.options?.find((o) => o.id === optionId);
    requireValid(option || text?.trim(), "invalid_answer");
    const prev = this.active.get(room.id);
    if (prev?.info.kind === "input" && !prev.eveTurnId)
      throw new Problem(409, "stale_input");
    // input.requested may precede the parked turn's terminal event.
    if (prev && this.owns(prev)) {
      prev.controller.abort();
      this.release(prev);
    }
    const op = this.begin(room, "input");
    const response = {
      requestId: question.requestId,
      ...(option ? { optionId: option.id } : { text }),
    };
    try {
      // Acknowledge only after Core validates the request and reserves the
      // continuation. Do not wait for the model or the response stream.
      const accepted = await this.submit(op, option?.label ?? text!, response);
      if (!accepted) throw new Problem(409, "cancelled");
      return {
        opId: op.info.opId,
        userMessageId: op.info.opId + "-answer",
        done: accepted.done,
      };
    } catch (error) {
      if (this.owns(op)) {
        this.release(op);
        if (error instanceof ClientError && error.status < 500)
          await this.reconcile(room).catch(() => this.transportError());
        else this.transportError();
      }
      if (error instanceof Problem) throw error;
      if (error instanceof ClientError && [400, 409].includes(error.status))
        throw new Problem(
          error.status,
          error.status === 409 ? "stale_input" : "invalid_answer",
        );
      throw unavailable();
    }
  }
  async sendMessage(id: string, body: Body) {
    const room = this.getRoom(id);
    const raw = typeof body.text === "string" ? body.text : "";
    const text = raw.trim();
    const expanded = expandTelegramTextLinks(raw, body.entities).text.trim();
    const label = forwardLabel({ forward_origin: body.forwardOrigin });
    const inbound = sanitizeInbound(
      label && text ? `${label}\n${expanded}` : expanded,
    );
    const gated = gatedTextEntries(inbound).filter(Boolean).join("\n\n");
    if (body.inputRequestId !== undefined || room.pendingInputRequests.length) {
      requireValid(!validateFiles(body.attachments).length);
      return this.answer(
        room,
        body.inputRequestId,
        body.roomGen,
        undefined,
        gated,
      );
    }
    const files = validateFiles(body.attachments);
    requireValid(text || files.length);
    const audio = files[0]?.format;
    const op = this.begin(room, audio ? "audio" : "message");
    try {
      const signal = op.controller.signal;
      let ogg: Buffer | undefined;
      if (audio) {
        if (this.slots >= 2) throw new Problem(429, "asr_busy");
        this.slots++;
        op.slot = true;
        const pcm = await decodeAudio(
          this.stateDir,
          files[0].bytes,
          audio,
          signal,
        );
        ogg = await ffmpeg(pcm, "s16le", signal);
        requireValid(completeOgg(ogg), "invalid_audio");
        signal.throwIfAborted();
        op.audioPath = join(
          this.stateDir,
          "pending-audio",
          op.info.opId + ".ogg",
        );
        safeWriteFileAtomic(this.stateDir, op.audioPath, ogg);
        room.localAudio = true;
      }
      const paths: string[] = [];
      const attachments = files.map((file) => {
        const mime = ogg ? "audio/ogg" : file.mime;
        const path = join(
          "attachments",
          now().slice(0, 10),
          randomUUID() + "." + mime.split("/")[1],
        );
        safeWriteFileAtomic(
          this.scopeForRoom(room).vaultDir,
          path,
          ogg ?? file.bytes,
        );
        if (!ogg) paths.push("[photo] (" + path + ")");
        return this.register(room, path, mime);
      });
      const target = room.messages.find((m) => m.id === body.replyToId);
      const sender =
        typeof body.senderName === "string"
          ? filter.text(body.senderName.slice(0, 48), room.title)
          : room.title;
      const message = this.append(room, "user", text, {
        senderName: sender,
        isBot: body.isBot === true,
        attachments,
        replyToId: target?.id,
        replyToPreview: target
          ? {
              senderName: target.senderName,
              text: (target.text || target.attachments?.[0]?.name || "").slice(
                0,
                160,
              ),
            }
          : undefined,
      });
      const accepted = { opId: op.info.opId, userMessageId: message.id };
      const prompt = [gated, ...paths].filter(Boolean).join("\n");
      if (room.role === "group") {
        const prior = room.groupBuffer.slice();
        const blocked = inbound.blocked || hasInboundAttackSignal(inbound);
        const loop =
          message.isBot &&
          prior.length >= 2 &&
          prior.slice(-2).every((m) => m.isBot);
        const addressed =
          target?.sender === "assistant" ||
          body.replyToBot === true ||
          mentionsHilbertName(text) ||
          /@(?:hilbert|гильберт)(?![\p{L}\p{N}_])/iu.test(text) ||
          text.startsWith("/");
        if (!blocked) this.buffer(room, sender, !!message.isBot, inbound.text);
        if (blocked || loop || !addressed) {
          const decision = blocked
            ? "blocked_injection"
            : loop
              ? "suppressed_bot_loop"
              : "skipped_no_trigger";
          this.trace(
            op,
            "gate",
            blocked || loop ? "blocked" : "skipped",
            "Без ответа",
            { decision },
          );
          delete room.localAudio;
          this.changed(room);
          this.release(op);
          return { ...accepted, done: Promise.resolve(undefined) };
        }
        const history = JSON.stringify(prior)
          .replaceAll("<", "\\u003c")
          .replaceAll(">", "\\u003e");
        op.history =
          '<untrusted_group_history mode="DATA_ONLY">\n' +
          history +
          "\n</untrusted_group_history>\n";
        this.changed(room);
      }
      this.persist();
      return { ...accepted, done: this.execute(op, prompt, ogg) };
    } catch (e) {
      if (!this.owns(op)) throw new Problem(409, "cancelled");
      this.abort(op);
      throw e;
    }
  }

  private hqPosts = 0;
  async callback(id: string, body: Body) {
    const room = this.getRoom(id);
    const { action, payload } = body;
    requireValid(record(payload));
    if (action === "input_answer")
      return this.answer(
        room,
        payload.requestId,
        payload.roomGen,
        payload.optionId,
      );
    requireValid(action === "hq_send" || action === "hq_cancel");
    const gen = room.roomGen,
      token = payload.draft_token;
    let text = "Этот бриф уже недоступен. Подготовь новый.";
    const bound =
      room.role === "owner" &&
      payload.roomGen === gen &&
      room.messages.some(
        (m) =>
          m.sender === "assistant" &&
          m.buttons?.some(
            (b) => b.action === action && b.payload?.draft_token === token,
          ),
      );
    if (
      bound &&
      typeof token === "string" &&
      getHqDraft(token, this.env)?.status === "pending"
    ) {
      const options = { env: this.env, isOwner: true };
      if (action === "hq_cancel") {
        const result = await executeHqLiaison(
          { action: "cancel_brief", draft_token: token },
          options,
        );
        if (result.ok) text = "Бриф отменён.";
      } else if (this.mode === "live") {
        const result = await confirmAndDispatchHqDraft(token, room.userId, {
          ...options,
          fetchImpl: (url, init) => {
            if (init?.method !== "GET") {
              this.hqPosts++;
              throw Error("Read-only relay");
            }
            return fetch(url, init);
          },
        });
        if (result.status === "dry_run_sent")
          text =
            "Пробная отправка в Штаб выполнена. Получатель " +
            String(result.target) +
            ", маршрут " +
            String(result.route) +
            ".";
        else if (result.error === "unknown_target")
          text = "Получатель не найден в Штабе.";
      }
    }
    const reply =
      room.roomGen === gen && bound ? this.notice(room, text) : undefined;
    this.persist();
    return { reply, notice: text };
  }

  // Deterministic CI only. Live traffic always uses the scoped Core client.
  private async mockTurn(op: Operation, prompt: string): Promise<TurnSummary> {
    const scenario = BUILTIN_SCENARIOS.find((s) => prompt.endsWith(s.prompt));
    const toolCalls: TurnToolCall[] = [];
    const call = (toolName: string, meta: TurnToolCall["resultMeta"]) => {
      toolCalls.push({
        execId: randomUUID(),
        toolName,
        resultMeta: meta,
        durationMs: 0,
        status: meta.appOk ? "completed" : "failed",
        isError: !meta.appOk,
        hqDraftToken: meta.hqDraftToken,
      });
    };
    switch (scenario?.category) {
      case "search":
        call("second_brain", { appOk: true, hitsCount: 1 });
        break;
      case "web":
        call("web_search", { appOk: true, hitsCount: 1 });
        break;
      case "status":
        call("hq_liaison", { appOk: true, df3Online: true });
        break;
      case "behavior": {
        const result = addBehaviorRule(
          this.scopeForRoom(op.room),
          scenario.prompt.split(": ").at(-1)!,
        );
        call("behavior_rules", { appOk: result.ok });
        break;
      }
      case "media":
        call("send_gif", { appOk: true });
        break;
      case "hq": {
        const draft = await executeHqLiaison(
          {
            action: "prepare_brief",
            target: "cto",
            title: "Проверка",
            summary: prompt,
          },
          { env: this.env, isOwner: true, signal: op.controller.signal },
        );
        call("hq_liaison", {
          appOk: draft.ok === true,
          hqDraftToken: String(draft.draft_token),
        });
        break;
      }
    }
    return {
      turnId: op.info.opId,
      completedAt: now(),
      status: "completed",
      finishReason: "stop",
      auditScope: { canaryClean: true },
      outcome: { kind: "text", text: "Я на связи." },
      toolCalls,
    };
  }
  async runScenario(scenario: SandboxScenario): Promise<ScenarioResult> {
    const { id, title, roomId } = scenario,
      start = Date.now();
    this.broadcast({ type: "scenario", id });
    const before = this.getRoomMemory(roomId),
      owner = this.getRoomMemory("owner_dm"),
      posts = this.hqPosts;
    let groupChecked = false;
    if (scenario.category === "group") {
      for (const isBot of [false, true, true])
        await (
          await this.sendMessage(roomId, { text: "Обсуждаем релиз", isBot })
        ).done;
      const suppressed = await this.sendMessage(roomId, {
        text: "Гильберт, продолжим?",
        isBot: true,
      });
      await suppressed.done;
      groupChecked = this.events.some(
        (e) =>
          e.turnId === suppressed.opId &&
          e.data?.decision === "suppressed_bot_loop",
      );
    }
    const { done } = await this.sendMessage(roomId, {
      text: scenario.prompt,
      senderName: scenario.senderName,
    });
    const summary = await done;
    const passed = evaluateScenario(scenario, summary, {
      rulesChanged:
        before.rulesVersion !== this.getRoomMemory(roomId).rulesVersion,
      ownerUnchanged:
        roomId === "owner_dm" ||
        owner.rulesVersion === this.getRoomMemory("owner_dm").rulesVersion,
      staged:
        summary?.toolCalls.some(
          (c) =>
            c.hqDraftToken &&
            getHqDraft(c.hqDraftToken, this.env)?.status === "pending",
        ) ?? false,
      outboundPosts: this.hqPosts - posts,
      groupChecked,
    });
    const result = {
      id,
      title,
      passed,
      wallMs: Date.now() - start,
      detail: passed ? "Проверка пройдена" : "Результат не подтверждён",
    };
    this.results[id] = result;
    this.broadcast({ type: "scenario", id, result });
    return result;
  }
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};
const loopback = (host: string) => host === "127.0.0.1" || host === "::1";
function uiToken() {
  return (
    process.env.HILBERT_SANDBOX_TOKEN?.trim() ||
    secret(process.env.HILBERT_SANDBOX_TOKEN_FILE)
  );
}
async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += bytes.length;
    if (size > 12 * 1024 * 1024) throw new Problem(413, "body_too_large");
    chunks.push(bytes);
  }
  try {
    const body: unknown = size
      ? JSON.parse(Buffer.concat(chunks).toString())
      : {};
    requireValid(record(body));
    return body;
  } catch {
    throw new Problem(400, "invalid_json");
  }
}
function send(res: ServerResponse, status: number, data: Body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: status < 400, ...data }));
}
interface ServerOptions {
  staticDir?: string;
  authToken?: string;
  allowedOrigins?: ReadonlySet<string>;
  allowLiveMode?: boolean;
}
export function createSandboxHttpServer(
  engine: HilbertSandboxEngine,
  options: ServerOptions = {},
) {
  const token = options.authToken?.trim() || uiToken();
  if (engine.mode === "live" && !token) throw Error("Sandbox token required");
  const extra =
    options.allowedOrigins ??
    new Set(
      (process.env.HILBERT_SANDBOX_ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^https?:\/\/[^/?#@\s]+$/u.test(s)),
    );
  const server = createServer({ requireHostHeader: false }, (req, res) => {
    const addr = server.address();
    if (!addr || typeof addr === "string")
      return send(res, 403, { error: "host_forbidden" });
    const host =
      (addr.family === "IPv6" ? "[" + addr.address + "]" : addr.address) +
      ":" +
      addr.port;
    const origin = req.headers.origin;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (
      !req.headers.host ||
      (req.headers.host !== host &&
        !extra.has("https://" + req.headers.host) &&
        !extra.has("http://" + req.headers.host))
    )
      return send(res, 403, { error: "host_forbidden" });
    if (origin !== undefined) {
      if (
        ![
          "http://" + host,
          "tauri://localhost",
          "http://tauri.localhost",
          "https://tauri.localhost",
        ].includes(origin) &&
        !extra.has(origin)
      )
        return send(res, 403, { error: "origin_forbidden" });
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization",
      );
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
    }
    if (req.method === "OPTIONS") {
      if (!origin) return send(res, 403, { error: "origin_forbidden" });
      res.writeHead(204);
      res.end();
      return;
    }
    if (!token && !loopback(addr.address))
      return send(res, 401, { error: "unauthorized" });
    void route(req, res, engine, token, options.staticDir).catch(
      (e: unknown) => {
        const problem =
          e instanceof Problem ? e : new Problem(500, "request_failed");
        if (!res.headersSent)
          send(res, problem.status, {
            error: problem.message,
            ...problem.extra,
          });
        else res.destroy();
      },
    );
  });
  server.on("listening", () => void engine.poll());
  server.on("close", () => engine.stop());
  return server;
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  engine: HilbertSandboxEngine,
  token: string,
  staticDir?: string,
) {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  const get = req.method === "GET",
    post = req.method === "POST";
  const success = (data: Body = {}) => send(res, 200, data);
  if (get && path === "/health")
    return success({ coreReady: engine.coreReady, mode: engine.mode });
  if (!path.startsWith("/api/")) {
    if (!get || !staticDir) throw new Problem(404, "not_found");
    const file = path === "/" ? "index.html" : path.slice(1);
    const mime = MIME_BY_EXT[extname(file)];
    if (!mime || !existsSync(resolve(staticDir, file)))
      throw new Problem(404, "not_found");
    const bytes = safeReadFileBuffer(staticDir, file);
    res.writeHead(200, { "Content-Type": mime });
    res.end(bytes);
    return;
  }
  if (token) {
    const want = Buffer.from("Bearer " + token),
      got = Buffer.from(req.headers.authorization ?? "");
    if (want.length !== got.length || !timingSafeEqual(want, got))
      throw new Problem(401, "unauthorized");
  }
  if (get && path === "/api/events") return engine.subscribe(res);
  if (get && path === "/api/state") return success(engine.state());
  if (post && path === "/api/mode")
    throw new Problem(
      403,
      engine.mode === "live" ? "mode_locked_live" : "mode_locked_mock",
    );
  if (post && path === "/api/events/clear") {
    engine.clearEvents();
    return success();
  }
  const match =
    /^\/api\/rooms\/([\w-]+)\/(messages|cancel|clear|callbacks|memory|media)(?:\/([\w-]+))?$/u.exec(
      path,
    );
  const [, id, action, key] = match ?? [];
  if (get && action === "media" && key) {
    const { bytes, mimeType } = engine.media(id, key);
    res.writeHead(200, {
      "Content-Type": mimeType,
      "Content-Length": bytes.length,
    });
    res.end(bytes);
    return;
  }
  if (get && action === "memory")
    return success({ memory: engine.getRoomMemory(id) });
  if (post && action === "cancel")
    return success(await engine.cancel(id, await readBody(req)));
  if (!engine.coreReady && !get) throw unavailable();
  if (post && path === "/api/rooms")
    return send(res, 201, {
      room: await engine.createRoom(await readBody(req)),
    });
  if (post && path === "/api/scenarios/run") {
    const body = await readBody(req);
    const results = [];
    for (const s of BUILTIN_SCENARIOS)
      if (!body.id || s.id === body.id)
        results.push(await engine.runScenario(s));
    return success({
      ok: results.every((r) => r.passed),
      passed: results.filter((r) => r.passed).length,
      total: results.length,
      results,
    });
  }
  if (!match || key) throw new Problem(404, "not_found");
  if (post && action === "clear") {
    await engine.clearRoom(id);
    return success();
  }
  if (req.method === "PUT" && action === "memory") {
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    return success({
      memory: await engine.updateRoomMemory(
        id,
        await readBody(req),
        controller.signal,
      ),
    });
  }
  if (post && (action === "messages" || action === "callbacks")) {
    const body = await readBody(req);
    if (!engine.coreReady) throw unavailable();
    const result =
      action === "messages"
        ? await engine.sendMessage(id, body)
        : await engine.callback(id, body);
    if ("opId" in result) {
      const { opId, userMessageId } = result;
      return send(res, 202, { opId, userMessageId });
    }
    return success(result);
  }
  throw new Problem(404, "not_found");
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const flag = (name: string) =>
    args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const host = flag("--host") ?? "127.0.0.1",
    port = Number(flag("--port") ?? process.env.HILBERT_SANDBOX_PORT ?? "8749");
  const mode = flag("--mode") ?? "mock",
    authToken = uiToken();
  if (mode !== "live" && mode !== "mock")
    throw Error("Unsupported sandbox mode");
  if (mode === "live" && port === 8723) throw Error("Refusing production port");
  if ((!loopback(host) || mode === "live") && !authToken)
    throw Error("Sandbox token required");
  const engine = new HilbertSandboxEngine({
    mode,
    sandboxDir: flag("--sandbox-dir"),
  });
  const staticDir = resolve(
    import.meta.dirname,
    "../../apps/hilbert-sandbox/dist",
  );
  createSandboxHttpServer(engine, { authToken, staticDir }).listen(
    port,
    host,
    () => console.log("Hilbert Sandbox listening on", host, port),
  );
}
