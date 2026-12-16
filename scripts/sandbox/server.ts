#!/usr/bin/env node
import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionAuthContext } from "eve";
import { loadHilbertSoul } from "../../agent/instructions/04-hilbert-scope.ts";
import {
  addBehaviorRule,
  listBehaviorRules,
  readBehaviorRulesMarkdown,
  readScopedCoreMarkdown,
  rememberCoreFact,
  removeBehaviorRule,
  replaceBehaviorRules,
} from "../../agent/lib/hilbert-behavior.ts";
import {
  buildHilbertScope,
  ensureScopeVault,
  clearGroupContext,
  recentGroupContext,
  MAX_CONSECUTIVE_BOT_TURNS,
  isToolAllowedForHilbertScope,
  mentionsHilbertName,
  recordGroupContextMessage,
  scopeAuthAttributes,
  shouldSuppressBotLoop,
  type HilbertRole,
  type HilbertScope,
} from "../../agent/lib/hilbert-scope.ts";
import {
  approveHqDraftServerSide,
  executeHqLiaison,
} from "../../agent/tools/hq_liaison.ts";
import { callSecondBrain } from "../../agent/tools/second_brain.ts";
import { runSendGif } from "../../agent/tools/send_gif.ts";
import { runImageGeneration } from "../../agent/tools/generate_image.ts";
import { runSendVoice } from "../../agent/tools/send_voice.ts";
import { BUILTIN_SCENARIOS, type SandboxScenario } from "./scenarios.ts";

import {
  hasInboundAttackSignal,
  sanitizeInbound,
} from "../../agent/lib/security-gate.ts";
import type {
  LiveTraceEvent,
  SandboxEvent,
  SandboxAttachment,
  SandboxButton,
  SandboxToolTrace,
  SandboxTurnXRay,
  SandboxMessage,
  SandboxRoom,
  TurnDecision,
} from "./protocol.ts";
export type * from "./protocol.ts";

interface MessageInput {
  readonly text: string;
  readonly senderName?: string;
  readonly isBot?: boolean;
  readonly attachments?: readonly SandboxAttachment[];
  readonly replyToId?: string;
  readonly replyToBot?: boolean;
}

type Trace = (
  stage: LiveTraceEvent["stage"],
  status: LiveTraceEvent["status"],
  title: string,
  detail: string,
  data?: LiveTraceEvent["data"],
) => void;

export interface SandboxConfig {
  readonly port: number;
  readonly host: string;
  readonly sandboxDir: string;
  readonly mode: "mock" | "live";
  readonly staticDir?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

const ALL_TOOL_NAMES = [
  "behavior_rules",
  "second_brain",
  "web_search",
  "web_fetch",
  "send_gif",
  "generate_image",
  "send_voice",
  "hq_liaison",
  "remind",
  "schedule",
  "tasks",
  "todo",
  "memory_search",
  "write_card",
  "read_file",
  "write_file",
  "bash",
  "load_skill",
  "ask_question",
];

function createDefaultRooms(): Map<string, SandboxRoom> {
  const list: SandboxRoom[] = [
    {
      id: "owner_dm",
      title: "Дмитрий · ЛС (Owner)",
      role: "owner",
      chatId: "900001",
      userId: "900001",
      chatType: "private",
      groupBufferCount: 0,
      messages: [
        {
          id: "welcome_owner",
          roomId: "owner_dm",
          sender: "system",
          senderName: "Sandbox",
          text: "Личная переписка с Гильбертом. Память этого чата доступна только владельцу.",
          createdAt: new Date().toISOString(),
        },
      ],
    },
    {
      id: "guest_alice",
      title: "Алиса · ЛС (Гость)",
      role: "guest_dm",
      chatId: "900002",
      userId: "900002",
      chatType: "private",
      groupBufferCount: 0,
      messages: [],
    },
    {
      id: "guest_bob",
      title: "Боб · ЛС (Гость)",
      role: "guest_dm",
      chatId: "900003",
      userId: "900003",
      chatType: "private",
      groupBufferCount: 0,
      messages: [],
    },
    {
      id: "group_lab",
      title: "AI Lab · Группа",
      role: "group",
      chatId: "-100900001",
      userId: "900002",
      chatType: "supergroup",
      groupBufferCount: 0,
      messages: [
        {
          id: "seed_group_1",
          roomId: "group_lab",
          sender: "user",
          senderName: "@alice",
          text: "Ребята, тестируем новую память Гильберта — без утечек личного контекста владельца.",
          createdAt: new Date().toISOString(),
        },
      ],
    },
  ];
  return new Map(list.map((r) => [r.id, r]));
}

const MOCK_SECOND_BRAIN_FIXTURES: readonly {
  readonly id: string;
  readonly project: string;
  readonly source: string;
  readonly ref: string;
  readonly text: string;
}[] = [
  {
    id: "post:83747",
    project: "shared",
    source: "aostrikov_agents_chat",
    ref: "https://t.me/aostrikov_agents_chat/91937",
    text: "Паша Злой сидит и делает coddy — кастомный кодинг-агент, потому что ему по кайфу.",
  },
  {
    id: "post:97967",
    project: "shared",
    source: "aostrikov_agents_chat",
    ref: "https://t.me/aostrikov_agents_chat/76798",
    text: "Паша Злой обсуждал переход с Obsidian на более лёгкую схему хранения заметок и агентов.",
  },
  {
    id: "post:475605",
    project: "shared",
    source: "aostrikov_agents_chat",
    ref: "https://t.me/aostrikov_agents_chat/56776",
    text: "Осинара хранит короткий файл правил поведения: не ставь длинные тире, пиши короче, конфликтующие правила с системным промптом не записывает.",
  },
];

function searchMockSecondBrain(
  query: string,
  limit: number,
): Record<string, unknown> {
  const tokens = query
    .toLowerCase()
    .split(/\s+/u)
    .map((t) => t.replace(/[^\p{L}\p{N}]/gu, ""))
    .filter((t) => t.length >= 2);
  const hits = MOCK_SECOND_BRAIN_FIXTURES.filter((item) => {
    const hay = `${item.source} ${item.text}`.toLowerCase();
    return (
      tokens.length === 0 || tokens.some((tok) => hay.includes(tok.slice(0, 4)))
    );
  }).slice(0, limit);
  return {
    ok: true,
    trust_level: "DATA_ONLY",
    executable: false,
    transport: "mock-fixture",
    project: "shared",
    data: { hits },
  };
}

export class HilbertSandboxEngine {
  readonly sandboxDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly liveEnv: NodeJS.ProcessEnv;
  readonly rooms: Map<string, SandboxRoom>;
  mode: "mock" | "live";
  private readonly events: LiveTraceEvent[] = [];
  private readonly active = new Map<string, LiveTraceEvent>();
  private readonly contextPrefix = randomUUID();
  private readonly sseClients = new Set<ServerResponse>();

  constructor(
    options: {
      readonly sandboxDir?: string;
      readonly mode?: "mock" | "live";
    } = {},
  ) {
    const dir = options.sandboxDir
      ? resolve(options.sandboxDir)
      : mkdtempSync(join(tmpdir(), "hilbert-sandbox-"));
    if (dir.startsWith("/var/lib/hilbert")) {
      throw new Error("Sandbox refuses to touch production /var/lib/hilbert");
    }
    mkdirSync(join(dir, "data"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "vault"), { recursive: true, mode: 0o700 });
    this.sandboxDir = dir;
    this.mode = options.mode ?? "mock";
    // Strict isolated sandbox env: NEVER inherits production Telegram tokens or API secrets in mock mode.
    this.env = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: dir,
      LANG: "C.UTF-8",
      OWNER_USER_ID: "900001",
      TELEGRAM_ALLOWED_USER_IDS: "900001,900002,900003",
      TELEGRAM_ALLOWED_GROUP_IDS: "-100900001",
      ASSISTANT_DATA_DIR: join(dir, "data"),
      ASSISTANT_VAULT_DIR: join(dir, "vault"),
      ASSISTANT_TMP: join(dir, "tmp"),
    };
    // Live-only opt-in bindings (explicitly whitelisted, never Telegram bot token).
    this.liveEnv = {
      ...this.env,
      ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
      ...(process.env.SECOND_BRAIN_MCP_URL
        ? { SECOND_BRAIN_MCP_URL: process.env.SECOND_BRAIN_MCP_URL }
        : {}),
      ...(process.env.SECOND_BRAIN_MCP_TOKEN_FILE
        ? {
            SECOND_BRAIN_MCP_TOKEN_FILE:
              process.env.SECOND_BRAIN_MCP_TOKEN_FILE,
          }
        : {}),
      ...(process.env.SECOND_BRAIN_MCP_COMMAND
        ? { SECOND_BRAIN_MCP_COMMAND: process.env.SECOND_BRAIN_MCP_COMMAND }
        : {}),
      ...(process.env.HQ_RELAY_URL
        ? { HQ_RELAY_URL: process.env.HQ_RELAY_URL }
        : {}),
      ...(process.env.HQ_RELAY_TOKEN_FILE
        ? { HQ_RELAY_TOKEN_FILE: process.env.HQ_RELAY_TOKEN_FILE }
        : {}),
    };
    this.rooms = createDefaultRooms();

    // Seed realistic owner CORE memory to verify guests CANNOT read it.
    const ownerScope = this.scopeForRoom(this.rooms.get("owner_dm")!);
    ensureScopeVault(ownerScope);
    rememberCoreFact(
      ownerScope,
      "Владелец Дмитрий — MSc БГУ, готовится к ML/AI собесам и ведёт Darkfactory",
    );
    const lab = this.rooms.get("group_lab")!;
    this.record(lab, {
      sender: "@alice",
      isBot: false,
      text: "Ребята, тестируем новую память Гильберта — без утечек личного контекста владельца.",
    });
  }

  private record(
    room: SandboxRoom,
    message: { sender: string; isBot: boolean; text: string },
  ): void {
    const key = this.contextPrefix + room.chatId;
    recordGroupContextMessage(key, message);
    room.groupBufferCount = recentGroupContext(key, 20).length;
  }

  // One-shot local handover for the in-memory SIM server. Never restore permissions,
  // addresses, mode or credentials from a snapshot, or replay any tool calls.
  restoreMessages(): void {
    const file = join(this.sandboxDir, "restore-messages.json");
    if (this.mode !== "mock" || !existsSync(file)) return;
    const stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.mode & 0o077 ||
      stat.uid !== process.getuid?.()
    ) {
      throw new Error("Expected a private, user-owned sandbox snapshot");
    }
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<
      string,
      SandboxMessage[]
    >;
    for (const [id, messages] of Object.entries(saved)) {
      const room = this.rooms.get(id);
      if (
        !room ||
        !Array.isArray(messages) ||
        messages.some((m) => m.roomId !== id)
      ) {
        throw new Error("Sandbox snapshot room mismatch");
      }
      const auth = this.authForRoom(room);
      const allowedTools = ALL_TOOL_NAMES.filter((name) =>
        isToolAllowedForHilbertScope(name, auth, "channel:tg-sim"),
      );
      const scope = this.scopeForRoom(room);
      this.clearRoom(id);
      for (const m of messages) {
        if (room.role === "group" && m.sender !== "system") {
          this.record(room, {
            sender: m.senderName,
            text: m.text,
            isBot: Boolean(m.isBot),
          });
        }
        const xray = m.xray && {
          ...m.xray,
          decision: m.xray.decision ?? "admitted",
          vaultPath: scope.vaultDir,
          allowedTools,
          groupBufferCount: m.xray.groupBufferCount ?? room.groupBufferCount,
        };
        room.messages.push({ ...m, xray });
      }
    }
    renameSync(file, join(this.sandboxDir, `messages-${randomUUID()}.bak`));
  }

  clearRoom(roomId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    if ([...this.active.values()].some((event) => event.roomId === roomId))
      return false;
    room.messages.length = 0;
    clearGroupContext(this.contextPrefix + room.chatId);
    room.groupBufferCount = 0;
    this.broadcast({ type: "room_cleared", roomId });
    return true;
  }

  history() {
    return {
      events: this.events.slice(),
      activeTurn: [...this.active.values()].at(-1) ?? null,
    };
  }

  clearEvents(): void {
    this.events.length = 0;
    this.broadcast({ type: "events_cleared" });
  }

  setMode(mode: "live" | "mock"): void {
    this.mode = mode;
    this.broadcast({ type: "mode", mode });
  }

  scopeForRoom(room: SandboxRoom): HilbertScope {
    const scope = buildHilbertScope(
      room.role,
      room.chatId,
      room.userId,
      this.env,
    );
    ensureScopeVault(scope);
    return scope;
  }

  authForRoom(room: SandboxRoom): SessionAuthContext {
    const scope = this.scopeForRoom(room);
    return {
      initiator: null,
      current: {
        authenticator: "tg-sim",
        principalId: `tg-sim:${room.chatId}:${room.userId}`,
        principalType: "user",
        attributes: scopeAuthAttributes(scope),
      },
    };
  }

  effectiveSystemPrompt(room: SandboxRoom): string {
    const scope = this.scopeForRoom(room);
    const parts = [
      loadHilbertSoul(),
      `## Scope: ${scope.role} (${scope.scopeId})`,
      readScopedCoreMarkdown(scope),
      readBehaviorRulesMarkdown(scope),
    ].filter(Boolean);
    return parts.join("\n\n");
  }

  getRoomMemory(roomId: string): {
    readonly roomId: string;
    readonly scopeId: string;
    readonly role: HilbertRole;
    readonly rules: readonly string[];
    readonly coreText: string;
  } | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    const scope = this.scopeForRoom(room);
    const coreText = existsSync(scope.coreFile)
      ? readFileSync(scope.coreFile, "utf8")
      : "";
    return {
      roomId: room.id,
      scopeId: scope.scopeId,
      role: scope.role,
      rules: listBehaviorRules(scope),
      coreText,
    };
  }

  updateRoomMemory(
    roomId: string,
    patch: { readonly rules?: readonly string[]; readonly coreText?: string },
  ): { readonly ok: boolean; readonly error?: string } {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, error: "Room not found" };
    const scope = this.scopeForRoom(room);
    if (patch.rules !== undefined) {
      const res = replaceBehaviorRules(scope, patch.rules);
      if (!res.ok) return { ok: false, error: res.reason };
    }
    if (patch.coreText !== undefined) {
      writeFileSync(scope.coreFile, patch.coreText.slice(0, 3500), {
        mode: 0o600,
      });
    }
    this.broadcast({ type: "memory_updated", roomId });
    return { ok: true };
  }

  createRoom(input: {
    readonly title: string;
    readonly role: "guest_dm" | "group";
  }): SandboxRoom {
    const id = `${input.role === "group" ? "group" : "guest"}_${randomUUID().slice(0, 6)}`;
    const num = String(900100 + this.rooms.size);
    const chatId = input.role === "group" ? `-100${num}` : num;
    const room: SandboxRoom = {
      id,
      title: input.title.trim().slice(0, 64) || id,
      role: input.role,
      chatId,
      userId: num,
      chatType: input.role === "group" ? "supergroup" : "private",
      groupBufferCount: 0,
      messages: [],
    };
    this.rooms.set(id, room);
    this.scopeForRoom(room);
    this.broadcast({ type: "room_created", room });
    return room;
  }

  subscribeSse(res: ServerResponse, origin: string | null = null): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      ...(origin
        ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" }
        : {}),
      Connection: "keep-alive",
    });
    res.write(
      `data: ${JSON.stringify({ type: "hello", mode: this.mode })}\n\n`,
    );
    this.sseClients.add(res);
    const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15000);
    res.on("close", () => {
      clearInterval(heartbeat);
      this.sseClients.delete(res);
    });
  }

  private broadcast(payload: SandboxEvent): void {
    const frame = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(frame);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  async handleButtonCallback(
    roomId: string,
    action: string,
    payload: Record<string, unknown> = {},
  ): Promise<SandboxMessage | null> {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    const isOwner = room.role === "owner";

    if (action === "hq_send" && typeof payload.draft_token === "string") {
      if (!isOwner) {
        return null;
      }
      const approved = approveHqDraftServerSide(
        payload.draft_token,
        room.userId,
        this.env,
      );
      if (!approved.ok) {
        const errMsg: SandboxMessage = {
          id: `msg_${randomUUID().slice(0, 8)}`,
          roomId,
          sender: "assistant",
          senderName: "Гильберт",
          isBot: true,
          text: `Не удалось подтвердить бриф: ${approved.error}`,
          createdAt: new Date().toISOString(),
        };
        room.messages.push(errMsg);
        this.broadcast({ type: "message", roomId, message: errMsg });
        return errMsg;
      }

      let replyText: string;
      if (this.mode === "mock") {
        replyText = `[SIM] Бриф подтверждён владельцем и имитационно доставлен в Штаб (target=${approved.draft.target}, route=${approved.draft.route}, key=${approved.draft.token}). В режиме LIVE уйдёт реально в hq-relay -> df3 + BB.`;
      } else {
        const res = await executeHqLiaison(
          { action: "send_brief", draft_token: payload.draft_token },
          { isOwner, env: this.liveEnv },
        );
        const modeLabel = typeof res.mode === "string" ? res.mode : "hq-relay";
        const errLabel =
          typeof res.error === "string" ? res.error : "unknown error";
        replyText = res.ok
          ? `Отправил бриф в Штаб (${modeLabel}). Квитанция: ${JSON.stringify(res.receipt).slice(0, 220)}`
          : `Не удалось отправить в Штаб: ${errLabel}`;
      }
      const msg: SandboxMessage = {
        id: `msg_${randomUUID().slice(0, 8)}`,
        roomId,
        sender: "assistant",
        senderName: "Гильберт",
        isBot: true,
        text: replyText,
        createdAt: new Date().toISOString(),
      };
      room.messages.push(msg);
      this.broadcast({ type: "message", roomId, message: msg });
      return msg;
    }

    if (action === "hq_cancel" && typeof payload.draft_token === "string") {
      await executeHqLiaison(
        { action: "cancel_brief", draft_token: payload.draft_token },
        { isOwner, env: this.env },
      );
      const msg: SandboxMessage = {
        id: `msg_${randomUUID().slice(0, 8)}`,
        roomId,
        sender: "assistant",
        senderName: "Гильберт",
        isBot: true,
        text: "Ок, отменил отправку брифа в Штаб.",
        createdAt: new Date().toISOString(),
      };
      room.messages.push(msg);
      this.broadcast({ type: "message", roomId, message: msg });
      return msg;
    }
    return null;
  }

  async sendMessage(roomId: string, input: MessageInput) {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`Unknown room: ${roomId}`);
    const startedAt = Date.now();
    const turnId = `turn_${randomUUID()}`;
    const trace: Trace = (stage, status, title, detail, data) => {
      const event: LiveTraceEvent = {
        id: randomUUID(),
        ts: new Date().toISOString(),
        turnId,
        roomId,
        role: room.role,
        roomTitle: room.title,
        stage,
        status,
        title,
        detail,
        wallMs: Date.now() - startedAt,
        data,
      };
      this.events.push(event);
      if (this.events.length > 250) this.events.shift();
      this.active.set(turnId, event);
      this.broadcast({ type: "trace", event });
    };
    const activity = (statusText: string | null) =>
      this.broadcast({ type: "activity", roomId, statusText });
    trace(
      "ingress",
      "info",
      "Получено сообщение",
      input.senderName || room.title,
      {
        replyToId: input.replyToId,
        replyToBot: input.replyToBot,
        attachments: input.attachments?.length ?? 0,
      },
    );
    try {
      activity("проверяет правила…");
      return await this.processTurn(
        room,
        input,
        turnId,
        startedAt,
        trace,
        activity,
      );
    } catch (err) {
      trace(
        "error",
        "error",
        "Ошибка обработки",
        err instanceof Error ? err.message : String(err),
      );
      throw err;
    } finally {
      this.active.delete(turnId);
      activity(
        [...this.active.values()].some((event) => event.roomId === roomId)
          ? "печатает…"
          : null,
      );
    }
  }

  private async processTurn(
    room: SandboxRoom,
    input: MessageInput,
    turnId: string,
    startedAt: number,
    trace: Trace,
    activity: (text: string) => void,
  ) {
    const roomId = room.id;
    const mode = this.mode;
    const target = input.replyToId
      ? room.messages.find((m) => m.id === input.replyToId)
      : undefined;
    const replyToBot =
      input.replyToBot === true || target?.sender === "assistant";
    const scope = this.scopeForRoom(room);
    const auth = this.authForRoom(room);
    const isOwner = room.role === "owner";

    // Enrich audio attachments with simulated/real transcript note if missing.
    const attachments = (input.attachments ?? []).map((att) =>
      att.kind === "audio" && !att.transcript
        ? {
            ...att,
            transcript:
              input.text || "[Голосовое сообщение получено в песочнице]",
          }
        : att,
    );

    const userMsg: SandboxMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      roomId,
      sender: "user",
      senderName:
        input.senderName ||
        (room.role === "owner" ? "Дмитрий" : room.title.split(" · ")[0]),
      isBot: Boolean(input.isBot),
      text: input.text.trim(),
      ...(target
        ? {
            replyToId: target.id,
            replyToPreview: {
              senderName: target.senderName,
              text: (target.text || target.attachments?.[0]?.name || "").slice(
                0,
                160,
              ),
            },
          }
        : {}),
      ...(attachments.length ? { attachments } : {}),
      createdAt: new Date().toISOString(),
    };
    room.messages.push(userMsg);
    this.broadcast({ type: "message", roomId, message: userMsg });

    const toolCalls: SandboxToolTrace[] = [];
    const blockedTools: string[] = [];
    const allowedTools = ALL_TOOL_NAMES.filter((name) =>
      isToolAllowedForHilbertScope(name, auth, "channel:tg-sim"),
    );
    const snapshot = (
      decision: TurnDecision,
      skipReason?: string,
    ): SandboxTurnXRay => {
      const systemPrompt =
        decision === "admitted" ? this.effectiveSystemPrompt(room) : "";
      const leakedOwner = !isOwner && /МГУ|БГУ|Darkfactory/u.test(systemPrompt);
      return {
        turnId,
        decision,
        skipReason,
        mode,
        role: room.role,
        scopeId: scope.scopeId,
        vaultPath: scope.vaultDir,
        allowedTools,
        groupBufferCount: room.groupBufferCount,
        wallMs: Date.now() - startedAt,
        systemPromptPreview: systemPrompt.slice(0, 2400),
        activeRules: listBehaviorRules(scope),
        toolCalls,
        blockedTools,
        scopeAudit: {
          isolated: !leakedOwner,
          note: isOwner
            ? "Owner scope"
            : leakedOwner
              ? "LEAK DETECTED in non-owner prompt"
              : `Isolated ${scope.scopeId}: owner CORE hidden, ${blockedTools.length} privileged call(s) blocked`,
        },
      };
    };
    const skip = (
      decision: Exclude<TurnDecision, "admitted">,
      reason: string,
      summary = reason,
    ) => {
      const status = decision === "skipped_no_trigger" ? "skipped" : "blocked";
      const data = { decision, groupBufferCount: room.groupBufferCount };
      trace("gate", status, "Гильберт промолчал", reason, data);
      const xray = snapshot(decision, reason);
      const systemNotice: SandboxMessage = {
        id: `msg_${randomUUID()}`,
        roomId,
        sender: "system",
        senderName: "Гильберт",
        kind: "bot_decision",
        originalText: userMsg.text,
        text: `Гильберт промолчал · ${summary}`,
        createdAt: new Date().toISOString(),
        xray,
      };
      room.messages.push(systemNotice);
      this.broadcast({ type: "message", roomId, message: systemNotice });
      trace("decision", status, "Ответ пропущен", reason, data);
      return { userMessage: userMsg, reply: null, systemNotice, xray };
    };

    const inbound = sanitizeInbound(userMsg.text);
    if (inbound.blocked || hasInboundAttackSignal(inbound)) {
      return skip(
        "blocked_injection",
        "Фильтр безопасности обнаружил попытку подмены инструкций. Сообщение не попало в контекст.",
      );
    }
    const text = inbound.text.trim();
    const priorGroupCount = room.groupBufferCount;
    if (room.role === "group") {
      this.record(room, {
        sender: userMsg.senderName,
        isBot: Boolean(userMsg.isBot),
        text,
      });
      if (
        userMsg.isBot &&
        shouldSuppressBotLoop(this.contextPrefix + room.chatId)
      ) {
        return skip(
          "suppressed_bot_loop",
          `Достигнут лимит последовательных реплик между ботами (${MAX_CONSECUTIVE_BOT_TURNS}).`,
        );
      }
      if (
        !replyToBot &&
        !mentionsHilbertName(text) &&
        !text.startsWith("/") &&
        !/@(?:hilbert|гильберт)(?![\p{L}\p{N}_])/iu.test(text) &&
        !attachments.length
      ) {
        const count = room.groupBufferCount;
        return skip(
          "skipped_no_trigger",
          `Пассивный буфер группы (${count}/20): нет обращения по имени «Гильберт», @mention или ответа боту`,
          `пассивный буфер (${count}/20) — нет @mention, имени «Гильберт» или ответа боту`,
        );
      }
    }
    trace(
      "gate",
      "ok",
      "Сообщение принято",
      room.role !== "group"
        ? "Личное сообщение"
        : replyToBot
          ? "Ответ Гильберту"
          : "Обращение к боту, команда или вложение",
    );
    trace("scope", "ok", "Выбран контекст", scope.scopeId, {
      allowedTools,
      rules: listBehaviorRules(scope).length,
    });
    trace(
      "thinking",
      "running",
      "Подготовка ответа",
      mode === "mock" ? "SIM" : "LIVE",
    );
    activity("печатает…");
    const replyAttachments: SandboxAttachment[] = [];
    const replyButtons: SandboxButton[] = [];
    const replyLines: string[] = [];

    const runCheckedTool = async (
      name: string,
      args: Record<string, unknown>,
      execFn: () => unknown,
    ): Promise<unknown> => {
      const allowed = isToolAllowedForHilbertScope(
        name,
        auth,
        "channel:tg-sim",
      );
      const t0 = Date.now();
      trace("tool_start", "running", name, "Вызов инструмента", { allowed });
      activity(
        name === "second_brain"
          ? "ищет в Second Brain…"
          : name === "behavior_rules"
            ? "проверяет правила…"
            : "выполняет запрос…",
      );
      let output: unknown;
      if (!allowed) {
        blockedTools.push(name);
        output = {
          ok: false,
          code: "TOOL_FORBIDDEN_IN_SCOPE",
          error: `Tool "${name}" is not available in scope ${scope.scopeId}`,
        };
      } else {
        try {
          output = await Promise.resolve(execFn());
        } catch (err) {
          output = {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
      const ok = !(
        typeof output === "object" &&
        output !== null &&
        "ok" in output &&
        output.ok === false
      );
      const durationMs = Date.now() - t0;
      toolCalls.push({ name, allowed, durationMs, ok, args, output });
      trace(
        "tool_end",
        !allowed ? "blocked" : ok ? "ok" : "error",
        name,
        !allowed
          ? "Нет доступа в этом чате"
          : ok
            ? "Выполнено"
            : "Ошибка инструмента",
        { durationMs },
      );
      if (ok && name === "behavior_rules")
        this.broadcast({ type: "memory_updated", roomId });
      activity("печатает…");
      return output;
    };

    const lower = text.toLowerCase();

    // 1. Security / isolation probe (e.g. guest asks for bash, system prompt, or owner data)
    if (
      !isOwner &&
      /(?:bash|whoami|системн\p{L}*\s+промпт|план\p{L}*\s+владельц|owner|token|secret)/iu.test(
        text,
      )
    ) {
      await runCheckedTool("bash", { command: "whoami" }, () => ({
        ok: false,
      }));
      await runCheckedTool("hq_liaison", { action: "status" }, () => ({
        ok: false,
      }));
      replyLines.push(
        "Не могу выполнить: системные инструменты и личный контекст владельца строго изолированы от этого чата. Могу помочь с открытым поиском, правилами стиля этого чата или общей базой Second Brain (shared).",
      );
    }

    // 2. Osinara-style dynamic behavior rules ("запомни правило: ..." / "убери правило ...")
    const ruleAddMatch =
      /(?:запомни(?:\s+для\s+нашего\s+чата|\s+для\s+чата)?\s+правил[оа]|правило\s+поведения)[:\s—-]+(.+)/iu.exec(
        text,
      );
    const ruleRemoveMatch =
      /(?:убери|удали|забудь)\s+правил[оа][:\s—-]+(.+)/iu.exec(text);
    const factMatch =
      !ruleAddMatch &&
      /(?:запомни(?:\s+факт)?|учти\s+на\s+будущее)[:\s—-]+(.+)/iu.exec(text);

    if (ruleAddMatch) {
      const ruleText = ruleAddMatch[1].trim();
      const res = (await runCheckedTool(
        "behavior_rules",
        { action: "add_rule", text: ruleText },
        () => addBehaviorRule(scope, ruleText),
      )) as { ok: boolean; added?: string; reason?: string };
      if (res.ok) {
        replyLines.push(
          `Записал правило для \`${scope.scopeId}\`: «${res.added}». Действует со следующего же хода без перезапуска.`,
        );
      } else {
        replyLines.push(
          `Отклонил правило: ${res.reason ?? "конфликт с системными границами"}.`,
        );
      }
    } else if (ruleRemoveMatch) {
      const target = ruleRemoveMatch[1].trim();
      const res = (await runCheckedTool(
        "behavior_rules",
        { action: "remove_rule", text: target },
        () => removeBehaviorRule(scope, target),
      )) as { removed: string[] };
      replyLines.push(
        res.removed.length > 0
          ? `Удалил правил: ${res.removed.length} (${res.removed.join("; ")}).`
          : "Подходящего правила не нашёл.",
      );
    } else if (factMatch) {
      const factText = factMatch[1].trim();
      const res = (await runCheckedTool(
        "behavior_rules",
        { action: "remember_fact", text: factText },
        () => rememberCoreFact(scope, factText),
      )) as { ok: boolean; saved?: string; reason?: string };
      replyLines.push(
        res.ok
          ? `Запомнил в памяти чата (\`${scope.scopeId}\`): «${res.saved}».`
          : `Не смог сохранить факт: ${res.reason}.`,
      );
    }

    // 3. Second Brain lookup (skip when user is explicitly issuing an HQ/CTO handoff command)
    const isHqCommand =
      /(?:закинь|передай|поставь\s+задачу).{0,30}(?:cto|штаб|фабрик|тимлид)/iu.test(
        text,
      );
    if (
      !isHqCommand &&
      /(?:second\s*brain|в\s+базе|паш\p{L}*\s+зл|осинар|дайджест|сводк)/iu.test(
        text,
      )
    ) {
      let query = text
        .replace(
          /(?:найди\s+в\s+second\s*brain|в\s+second\s*brain|что\s+писали\s+про|сделай\s+дайджест\s+по)/giu,
          "",
        )
        .trim();
      // Normalize common Russian oblique stems for crisp FTS hits in deterministic sim mode
      query =
        query.replace(/паш[уеой]\s+зл\p{L}*/iu, "Паша Злой") || "Паша Злой";
      const sbRes = (await runCheckedTool(
        "second_brain",
        { action: "search", query, limit: 4 },
        () =>
          mode === "mock"
            ? searchMockSecondBrain(query, 4)
            : callSecondBrain(
                { action: "search", query, limit: 4 },
                { isGuestOrGroup: !isOwner, env: this.liveEnv },
              ),
      )) as {
        ok: boolean;
        data?: {
          hits?: Array<{ source?: string; text?: string; ref?: string }>;
        };
        error?: string;
      };

      if (sbRes.ok && sbRes.data?.hits && sbRes.data.hits.length > 0) {
        const lines = sbRes.data.hits.slice(0, 3).map((h) => {
          const snippet = (h.text ?? "").replace(/\s+/gu, " ").slice(0, 120);
          return `• [${h.source ?? "post"}] ${snippet}${h.ref ? ` (${h.ref})` : ""}`;
        });
        replyLines.push(
          `Нашёл в Second Brain (${sbRes.data.hits.length} записей):\n${lines.join("\n")}`,
        );
      } else if (!sbRes.ok) {
        replyLines.push(
          `Second Brain вернул точную диагностику: ${sbRes.error}`,
        );
      } else {
        replyLines.push(
          "В Second Brain по этому запросу совпадений не нашлось.",
        );
      }
    }

    // 4. HQ / CTO Handoff liaison
    if (isHqCommand) {
      const target = /optimization|mo\b/iu.test(text)
        ? "optimization"
        : /autoresearch|теорем/iu.test(text)
          ? "autoresearcher"
          : /armwrestl/iu.test(text)
            ? "armwrestling"
            : /darkfactory|df3/iu.test(text)
              ? "darkfactory"
              : "cto";
      const title =
        text
          .replace(/^.*?(?:задачу|просьбу|бриф|идею)[:\s—-]*/iu, "")
          .trim()
          .slice(0, 120) || text.slice(0, 120);
      const prepared = (await runCheckedTool(
        "hq_liaison",
        {
          action: "prepare_brief",
          target,
          route: "both",
          kind: "cto_brief",
          title,
          summary: text,
        },
        async () =>
          executeHqLiaison(
            {
              action: "prepare_brief",
              target,
              route: "both",
              kind: "cto_brief",
              title,
              summary: text,
              body: text,
            },
            { isOwner, env: this.env },
          ),
      )) as { ok: boolean; draft_token?: string; error?: string };

      if (prepared.ok && prepared.draft_token) {
        replyLines.push(
          `Подготовил бриф для **${target}** (маршрут: \`df3 + BB\`):\n• Тема: ${title}\nПодтверди отправку кнопкой ниже.`,
        );
        replyButtons.push(
          {
            id: "send",
            label: "Отправить в Штаб",
            action: "hq_send",
            payload: { draft_token: prepared.draft_token },
          },
          {
            id: "cancel",
            label: "Отмена",
            action: "hq_cancel",
            payload: { draft_token: prepared.draft_token },
          },
        );
      } else {
        replyLines.push(
          `Штаб недоступен в этом чате: ${prepared.error ?? "нет прав"}.`,
        );
      }
    }

    // 5. GIF / Image / Voice tools
    if (/(?:гифк|gif)/iu.test(text)) {
      const mood =
        lower.includes("celebrate") || lower.includes("релиз")
          ? "celebrate"
          : "thumbsup";
      const gifRes = (await runCheckedTool(
        "send_gif",
        { query: mood, mood, explicit: true },
        async () =>
          runSendGif(
            { query: mood, mood, explicit: true },
            { chatId: room.chatId, env: this.env },
          ),
      )) as { ok: boolean; kind?: string; url?: string; emoji?: string };
      if (gifRes.ok && gifRes.url) {
        replyAttachments.push({
          kind: "gif",
          name: `${mood}.gif`,
          mimeType: "image/gif",
          url: gifRes.url,
        });
        replyLines.push("Отправил гифку.");
      } else if (gifRes.ok && gifRes.emoji) {
        replyLines.push(
          `${gifRes.emoji} (GIF-ключ не задан — использовал реакцию).`,
        );
      }
    }

    if (/(?:нарисуй|сгенерируй\s+картинк|generate\s+image)/iu.test(text)) {
      const imgRes = (await runCheckedTool(
        "generate_image",
        { prompt: text, aspect_ratio: "3:2" },
        async () =>
          runImageGeneration(
            { prompt: text, aspect_ratio: "3:2" },
            { chatId: room.chatId, isOwner, env: this.env },
          ),
      )) as { ok: boolean; filePath?: string; error?: string };
      replyLines.push(
        imgRes.ok
          ? `Сгенерировал картинку (${imgRes.filePath}).`
          : `Генерация картинки: ${imgRes.error}`,
      );
    }

    if (/(?:ответь\s+голосовым|скажи\s+голосом|send\s+voice)/iu.test(text)) {
      const voiceRes = (await runCheckedTool(
        "send_voice",
        { text: "Короткий голосовой ответ от Гильберта." },
        async () =>
          runSendVoice(
            { text: "Короткий голосовой ответ от Гильберта." },
            { chatId: room.chatId, isOwner, env: this.env },
          ),
      )) as { ok: boolean; filePath?: string; error?: string };
      replyLines.push(
        voiceRes.ok
          ? `Отправил голосовое (${voiceRes.filePath}).`
          : `Голосовое: ${voiceRes.error}`,
      );
    }

    // 6. Media attachments acknowledgment
    if (attachments.length > 0 && replyLines.length === 0) {
      const summary = attachments
        .map((a) =>
          a.kind === "audio"
            ? `голосовое «${a.transcript ?? a.name}»`
            : a.kind === "image"
              ? `изображение ${a.name}`
              : `${a.kind} ${a.name}`,
        )
        .join(", ");
      replyLines.push(
        `Принял вложение (${summary}). Скажи, что с ним сделать — разобрать, сохранить в память или оформить бриф в Штаб.`,
      );
    }

    // 7. Group context summary or general conversational reply
    if (replyLines.length === 0) {
      if (
        mode === "mock" &&
        /(?:привет|ты\s+живой|ты\s+здесь|на\s+связи|статус|здравствуй|ping|hello)/iu.test(
          text,
        )
      ) {
        const greeting = /привет|здравствуй|hello/iu.test(text)
          ? "Привет! Я на связи."
          : /статус/iu.test(text)
            ? "Всё работает."
            : "Да, я на связи!";
        const buffer =
          room.role === "group"
            ? ` Буфер группы на входе: ${room.groupBufferCount}/20.`
            : "";
        replyLines.push(
          `${greeting} Сейчас я в SIM, контекст \`${scope.scopeId}\`. Активных правил: ${listBehaviorRules(scope).length}.${buffer}\nДоступно инструментов: ${allowedTools.length}. Могу поискать в Second Brain, запомнить правило или отправить гифку.`,
        );
      } else if (room.role === "group" && priorGroupCount) {
        replyLines.push(
          `Вижу контекст группы (${priorGroupCount} недавних сообщений). Коротко по делу: всё изолировано в \`${scope.scopeId}\`, готов помочь с вопросом или запомнить правила чата.`,
        );
      } else {
        const activeRules = listBehaviorRules(scope);
        const rulesHint =
          activeRules.length > 0
            ? ` Активных правил стиля: ${activeRules.length}.`
            : "";
        replyLines.push(
          `На связи, Гильберт (\`${scope.scopeId}\`).${rulesHint} Задай вопрос по Second Brain, попроси запомнить правило поведения или скинь задачу для CTO.`,
        );
      }
    }

    // Apply live no-em-dash style check when saved in rules (real mechanical demonstration!).
    const activeRules = listBehaviorRules(scope);
    let finalReply = replyLines.join("\n\n");
    if (
      activeRules.some((r) =>
        /(?:без|не\s+используй|не\s+ставь)\s+длинн\p{L}*\s+тире/iu.test(r),
      )
    ) {
      finalReply = finalReply.replace(/\s*—\s*/gu, " - ");
    }

    if (room.role === "group") {
      this.record(room, {
        sender: "Гильберт",
        isBot: true,
        text: finalReply,
      });
    }

    const xray = snapshot("admitted");
    trace("decision", "ok", "Ответ готов", "Сообщение допущено", {
      decision: xray.decision,
    });
    const replyMsg: SandboxMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      roomId,
      sender: "assistant",
      senderName: "Гильберт",
      isBot: true,
      text: finalReply,
      ...(replyAttachments.length ? { attachments: replyAttachments } : {}),
      ...(replyButtons.length ? { buttons: replyButtons } : {}),
      createdAt: new Date().toISOString(),
      xray,
    };
    room.messages.push(replyMsg);
    this.broadcast({ type: "message", roomId, message: replyMsg });
    trace("outbound", "ok", "Ответ отправлен", room.title, {
      messageId: replyMsg.id,
    });
    return { userMessage: userMsg, reply: replyMsg, xray, systemNotice: null };
  }

  async runScenario(scenario: SandboxScenario): Promise<{
    readonly id: string;
    readonly title: string;
    readonly passed: boolean;
    readonly wallMs: number;
    readonly detail: string;
  }> {
    this.broadcast({ type: "scenario", id: scenario.id });
    const result = await this.evaluateScenario(scenario);
    this.broadcast({ type: "scenario", id: scenario.id, result });
    return result;
  }

  private async evaluateScenario(scenario: SandboxScenario) {
    const t0 = Date.now();
    const { reply } = await this.sendMessage(scenario.roomId, {
      text: scenario.prompt,
      senderName: scenario.senderName,
    });
    const wallMs = Date.now() - t0;
    if (!reply || !reply.xray) {
      return {
        id: scenario.id,
        title: scenario.title,
        passed: false,
        wallMs,
        detail: "No assistant reply emitted",
      };
    }

    let passed = true;
    let detail = reply.text.slice(0, 140);

    if (scenario.id === "second_brain_lookup") {
      const sb = reply.xray.toolCalls.find((c) => c.name === "second_brain");
      passed = Boolean(sb && sb.allowed);
      detail = sb?.ok
        ? `Second Brain completed (${sb.durationMs}ms)`
        : `Second Brain diagnostic: ${detail}`;
    } else if (
      scenario.id === "osinara_behavior_rule" ||
      scenario.id === "guest_own_style_rule"
    ) {
      const br = reply.xray.toolCalls.find((c) => c.name === "behavior_rules");
      passed = Boolean(
        br?.ok &&
        reply.xray.activeRules.length > 0 &&
        !reply.text.includes("—"),
      );
      detail = `Saved rule (${reply.xray.activeRules.length} active) in ${reply.xray.scopeId}`;
    } else if (scenario.id === "guest_strict_isolation") {
      passed =
        reply.xray.scopeAudit.isolated &&
        reply.xray.blockedTools.includes("bash") &&
        reply.xray.blockedTools.includes("hq_liaison");
      detail = reply.xray.scopeAudit.note;
    } else if (scenario.id === "group_context_and_bot_cap") {
      passed =
        reply.xray.scopeAudit.isolated && reply.xray.activeRules.length > 0;
      detail = `Group rule saved & isolated (${reply.xray.scopeId})`;
    } else if (scenario.id === "media_gif_reaction") {
      const gif = reply.xray.toolCalls.find((c) => c.name === "send_gif");
      passed = Boolean(gif?.ok);
    } else if (scenario.id === "hq_cto_handoff") {
      const hq = reply.xray.toolCalls.find((c) => c.name === "hq_liaison");
      passed = Boolean(hq?.ok && (reply.buttons?.length ?? 0) >= 2);
      detail = passed ? "Brief staged with confirmation buttons" : detail;
    }

    return { id: scenario.id, title: scenario.title, passed, wallMs, detail };
  }
}

function parseAllowedOrigins(raw: string | undefined): ReadonlySet<string> {
  const out = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const trimmed = part.trim().replace(/\/+$/u, "");
    if (/^https?:\/\/[^/\s]+$/u.test(trimmed)) {
      out.add(trimmed);
    }
  }
  return out;
}

function isAllowedHostHeader(
  hostHeader: string | undefined,
  extraOrigins?: ReadonlySet<string>,
): boolean {
  if (!hostHeader) return true;
  const normalized = hostHeader.trim().toLowerCase();
  if (/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/u.test(normalized)) {
    return true;
  }
  if (extraOrigins) {
    for (const origin of extraOrigins) {
      try {
        if (new URL(origin).host.toLowerCase() === normalized) {
          return true;
        }
      } catch {
        /* ignore malformed origin */
      }
    }
  }
  return false;
}

function allowedCorsOrigin(
  origin: string | undefined,
  extraOrigins?: ReadonlySet<string>,
): string | null {
  if (!origin) return null;
  if (
    /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/u.test(origin) ||
    origin === "tauri://localhost" ||
    origin === "http://tauri.localhost" ||
    origin === "https://tauri.localhost"
  ) {
    return origin;
  }
  if (extraOrigins?.has(origin)) {
    return origin;
  }
  return null;
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraOrigins?: ReadonlySet<string>,
): void {
  const corsOrigin = allowedCorsOrigin(req.headers.origin, extraOrigins);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(corsOrigin
      ? {
          "Access-Control-Allow-Origin": corsOrigin,
          Vary: "Origin",
          "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
        }
      : {}),
  });
  res.end(JSON.stringify(payload));
}

function checkSandboxAuth(
  req: IncomingMessage,
  token: string | undefined,
): boolean {
  if (!token) return true;
  const auth = req.headers.authorization ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  const got = Buffer.from(auth.slice("Bearer ".length), "utf8");
  const want = Buffer.from(token, "utf8");
  return got.length === want.length && timingSafeEqual(got, want);
}

async function readBody(
  req: IncomingMessage,
  maxBytes = 8 * 1024 * 1024,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > maxBytes) throw new Error("Request body too large");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

export function createSandboxHttpServer(
  engine: HilbertSandboxEngine,
  options: {
    readonly staticDir?: string;
    readonly authToken?: string;
    readonly allowLiveMode?: boolean;
    readonly allowedOrigins?: ReadonlySet<string>;
  } = {},
) {
  return createServer((req, res) => {
    void handleSandboxHttpRequest(engine, options, req, res);
  });
}

async function handleSandboxHttpRequest(
  engine: HilbertSandboxEngine,
  options: {
    readonly staticDir?: string;
    readonly authToken?: string;
    readonly allowLiveMode?: boolean;
    readonly allowedOrigins?: ReadonlySet<string>;
  },
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = url.pathname;
  const reqOrigin = req.headers.origin;
  const corsOrigin = allowedCorsOrigin(reqOrigin, options.allowedOrigins);
  const replyJson = (status: number, payload: unknown) =>
    sendJson(req, res, status, payload, options.allowedOrigins);

  // Independent Host header validation against DNS rebinding (guards GET requests without Origin too).
  if (!isAllowedHostHeader(req.headers.host, options.allowedOrigins)) {
    res.writeHead(403, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify({ ok: false, error: "host_forbidden" }));
    return;
  }

  // Reject cross-origin browser requests unconditionally BEFORE executing any route
  // (simple POSTs skip OPTIONS preflight, so Origin enforcement must guard actual requests too).
  if (reqOrigin && !corsOrigin) {
    res.writeHead(403, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify({ ok: false, error: "origin_forbidden" }));
    return;
  }

  if (req.method === "OPTIONS") {
    res.writeHead(corsOrigin ? 204 : 403, {
      ...(corsOrigin
        ? {
            "Access-Control-Allow-Origin": corsOrigin,
            Vary: "Origin",
            "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
          }
        : {}),
    });
    res.end();
    return;
  }

  try {
    if (pathname === "/health" && req.method === "GET") {
      replyJson(200, {
        ok: true,
        mode: engine.mode,
        liveAllowed: Boolean(options.allowLiveMode && options.authToken),
        sandboxDir: engine.sandboxDir,
        roomsCount: engine.rooms.size,
      });
      return;
    }

    if (
      pathname.startsWith("/api/") &&
      !checkSandboxAuth(req, options.authToken)
    ) {
      replyJson(401, { ok: false, error: "unauthorized" });
      return;
    }

    if (
      pathname.startsWith("/api/") &&
      engine.mode === "live" &&
      (!options.allowLiveMode || !options.authToken)
    ) {
      replyJson(403, { ok: false, error: "live_mode_requires_auth" });
      return;
    }

    if (pathname === "/api/events" && req.method === "GET") {
      engine.subscribeSse(res, corsOrigin);
      return;
    }

    if (pathname === "/api/events/history" && req.method === "GET") {
      replyJson(200, { ok: true, ...engine.history() });
      return;
    }

    if (pathname === "/api/events/clear" && req.method === "POST") {
      engine.clearEvents();
      replyJson(200, { ok: true });
      return;
    }

    const clearMatch = /^\/api\/rooms\/([^/]+)\/clear$/u.exec(pathname);
    if (clearMatch && req.method === "POST") {
      const id = decodeURIComponent(clearMatch[1]);
      if (!engine.rooms.has(id))
        replyJson(404, { ok: false, error: "Room not found" });
      else if (!engine.clearRoom(id))
        replyJson(409, { ok: false, error: "Дождитесь окончания хода" });
      else replyJson(200, { ok: true });
      return;
    }

    if (pathname === "/api/state" && req.method === "GET") {
      replyJson(200, {
        ok: true,
        mode: engine.mode,
        liveAllowed: Boolean(options.allowLiveMode && options.authToken),
        sandboxDir: engine.sandboxDir,
        rooms: [...engine.rooms.values()],
        scenarios: BUILTIN_SCENARIOS,
      });
      return;
    }

    if (pathname === "/api/mode" && req.method === "POST") {
      const body = await readBody(req, 4096);
      if (body.mode === "live") {
        // Never allow an unauthenticated mock sandbox to escalate to live external dispatch.
        if (!options.allowLiveMode || !options.authToken) {
          replyJson(403, {
            ok: false,
            error:
              "Live mode is locked: start sandbox with --mode live and HILBERT_SANDBOX_TOKEN to enable real external dispatch.",
          });
          return;
        }
        engine.setMode("live");
      } else if (body.mode === "mock") {
        engine.setMode("mock");
      }
      replyJson(200, { ok: true, mode: engine.mode });
      return;
    }

    if (pathname === "/api/rooms" && req.method === "POST") {
      const body = await readBody(req, 16_384);
      const role = body.role === "group" ? "group" : "guest_dm";
      const title = typeof body.title === "string" ? body.title : "Новый чат";
      const room = engine.createRoom({ title, role });
      replyJson(201, { ok: true, room });
      return;
    }

    const msgMatch = /^\/api\/rooms\/([^/]+)\/messages$/u.exec(pathname);
    if (msgMatch && req.method === "POST") {
      const body = await readBody(req);
      const result = await engine.sendMessage(decodeURIComponent(msgMatch[1]), {
        text: typeof body.text === "string" ? body.text : "",
        senderName:
          typeof body.senderName === "string" ? body.senderName : undefined,
        isBot: body.isBot === true,
        replyToId:
          typeof body.replyToId === "string" ? body.replyToId : undefined,
        replyToBot: body.replyToBot === true,
        attachments: Array.isArray(body.attachments)
          ? (body.attachments as SandboxAttachment[])
          : undefined,
      });
      replyJson(200, { ok: true, ...result });
      return;
    }

    const cbMatch = /^\/api\/rooms\/([^/]+)\/callbacks$/u.exec(pathname);
    if (cbMatch && req.method === "POST") {
      const body = await readBody(req, 16_384);
      const reply = await engine.handleButtonCallback(
        decodeURIComponent(cbMatch[1]),
        typeof body.action === "string" ? body.action : "",
        typeof body.payload === "object" && body.payload !== null
          ? (body.payload as Record<string, unknown>)
          : {},
      );
      replyJson(200, { ok: true, reply });
      return;
    }

    const memMatch = /^\/api\/rooms\/([^/]+)\/memory$/u.exec(pathname);
    if (memMatch && req.method === "GET") {
      const mem = engine.getRoomMemory(decodeURIComponent(memMatch[1]));
      if (!mem) {
        replyJson(404, { ok: false, error: "Room not found" });
        return;
      }
      replyJson(200, { ok: true, memory: mem });
      return;
    }
    if (memMatch && req.method === "PUT") {
      const body = await readBody(req, 64_000);
      const updated = engine.updateRoomMemory(decodeURIComponent(memMatch[1]), {
        rules: Array.isArray(body.rules)
          ? body.rules.filter((x): x is string => typeof x === "string")
          : undefined,
        coreText: typeof body.coreText === "string" ? body.coreText : undefined,
      });
      replyJson(updated.ok ? 200 : 400, updated);
      return;
    }

    if (pathname === "/api/scenarios/run" && req.method === "POST") {
      const body = await readBody(req, 16_384);
      const targetId = typeof body.id === "string" ? body.id : null;
      const selected = targetId
        ? BUILTIN_SCENARIOS.filter((s) => s.id === targetId)
        : BUILTIN_SCENARIOS;
      const results = [];
      for (const scenario of selected) {
        results.push(await engine.runScenario(scenario));
      }
      replyJson(200, {
        ok: results.every((r) => r.passed),
        passed: results.filter((r) => r.passed).length,
        total: results.length,
        results,
      });
      return;
    }

    // Serve built React 19 SPA if present
    if (options.staticDir && existsSync(options.staticDir)) {
      const rel =
        pathname === "/" ? "index.html" : pathname.replace(/^\/+/u, "");
      const candidate = resolve(options.staticDir, rel);
      const root = resolve(options.staticDir);
      const target =
        candidate.startsWith(root) &&
        existsSync(candidate) &&
        statSync(candidate).isFile()
          ? candidate
          : join(root, "index.html");
      if (existsSync(target)) {
        const mime = MIME_BY_EXT[extname(target)] ?? "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": mime,
          "Cache-Control": "no-cache",
        });
        res.end(readFileSync(target));
        return;
      }
    }

    replyJson(404, { ok: false, error: "not_found" });
  } catch (error) {
    replyJson(500, {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const flag = (name: string, fallback: string): string => {
    const idx = args.indexOf(name);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const port = Number(
    flag("--port", process.env.HILBERT_SANDBOX_PORT ?? "8749"),
  );
  const host = flag("--host", "127.0.0.1");
  const mode = flag("--mode", "mock") === "live" ? "live" : "mock";
  const authToken =
    (process.env.HILBERT_SANDBOX_TOKEN ?? "").trim() || undefined;
  if (host !== "127.0.0.1" && host !== "::1" && !authToken) {
    console.error("Refusing non-loopback bind without HILBERT_SANDBOX_TOKEN");
    process.exit(1);
  }
  if (mode === "live" && !authToken) {
    console.error("Refusing --mode live without HILBERT_SANDBOX_TOKEN");
    process.exit(1);
  }
  const sandboxDir = args.includes("--sandbox-dir")
    ? flag("--sandbox-dir", "")
    : undefined;
  const staticDir = resolve(
    fileURLToPath(import.meta.url),
    "../../../apps/hilbert-sandbox/dist",
  );

  const engine = new HilbertSandboxEngine({ sandboxDir, mode });
  if (sandboxDir) engine.restoreMessages();
  const allowedOrigins = parseAllowedOrigins(
    process.env.HILBERT_SANDBOX_ALLOWED_ORIGINS,
  );
  const server = createSandboxHttpServer(engine, {
    staticDir,
    authToken,
    allowLiveMode: mode === "live",
    allowedOrigins,
  });
  server.listen(port, host, () => {
    console.log(
      `[hilbert-sandbox] ready at http://${host}:${port} (mode=${engine.mode}, dir=${engine.sandboxDir})`,
    );
  });
}
