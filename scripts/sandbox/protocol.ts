export type HilbertRole = "owner" | "guest_dm" | "group";

export type TurnDecision =
  | "admitted"
  | "skipped_no_trigger"
  | "suppressed_bot_loop"
  | "blocked_injection";

export interface LiveTraceEvent {
  readonly id: string;
  readonly ts: string;
  readonly turnId: string;
  readonly roomId: string;
  readonly roomTitle: string;
  readonly role: HilbertRole;
  readonly stage:
    | "ingress"
    | "gate"
    | "scope"
    | "audit.scope"
    | "thinking"
    | "tool_start"
    | "tool_end"
    | "decision"
    | "outbound"
    | "error";
  readonly status: "info" | "ok" | "skipped" | "blocked" | "running" | "error";
  readonly title: string;
  readonly detail: string;
  readonly wallMs?: number;
  readonly data?: Record<string, unknown>;
}

export interface SandboxAttachment {
  readonly kind: "image" | "audio" | "gif" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly dataUrl?: string;
  readonly url?: string;
  readonly transcript?: string;
  readonly clientByteLength?: number;
  readonly clientSha256?: string;
  readonly mediaId?: string;
}

export interface SandboxButton {
  readonly id: string;
  readonly label: string;
  readonly action: string;
  readonly payload?: Record<string, unknown>;
}

export interface SandboxToolTrace {
  readonly name: string;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly output: unknown;
}

export interface SandboxTurnXRay {
  readonly turnId: string;
  readonly mode: "mock" | "live";
  readonly role: HilbertRole;
  readonly scopeId: string;
  readonly wallMs: number;
  readonly decision: TurnDecision;
  readonly skipReason?: string;
  readonly groupBufferCount: number;
  readonly activeRules: readonly string[];
  readonly toolCalls: readonly SandboxToolTrace[];
  readonly scopeAudit: {
    readonly isolated: boolean;
    readonly status: "clean" | "blocked" | "unknown";
    readonly note: string;
  };
}

export interface SandboxMessage {
  readonly id: string;
  readonly roomId: string;
  readonly sender: "user" | "assistant" | "system";
  readonly kind?: "bot_decision";
  readonly originalText?: string;
  /** Bot API offsets refer to the original, untrimmed UTF-16 text. */
  readonly entities?: readonly {
    readonly type: string;
    readonly offset: number;
    readonly length: number;
    readonly url?: string;
  }[];
  readonly forwardOrigin?: Readonly<Record<string, unknown>>;
  readonly replyToId?: string;
  readonly replyToPreview?: {
    readonly senderName: string;
    readonly text: string;
  };
  readonly senderName: string;
  readonly isBot?: boolean;
  readonly text: string;
  readonly attachments?: readonly SandboxAttachment[];
  readonly buttons?: readonly SandboxButton[];
  readonly createdAt: string;
  readonly xray?: SandboxTurnXRay;
}

export interface SandboxRoom {
  readonly id: string;
  readonly title: string;
  readonly role: HilbertRole;
  readonly chatId: string;
  readonly userId: string;
  readonly chatType: "private" | "supergroup";
  groupBufferCount: number;
  roomGen: number;
  pendingInputRequests: PendingQuestion[];
  messages: SandboxMessage[];
}

export interface ScenarioResult {
  readonly id: string;
  readonly title: string;
  readonly passed: boolean;
  readonly wallMs: number;
  readonly detail: string;
}

export interface RoomMemoryState {
  readonly roomId: string;
  readonly scopeId: string;
  readonly role: HilbertRole;
  readonly rules: readonly string[];
  readonly coreText: string;
  readonly rulesFile: string;
  readonly rulesVersion: string;
  readonly coreFile: string;
  readonly coreVersion: string;
}

export interface PendingQuestion {
  requestId: string;
  prompt: string;
  allowFreeform?: boolean;
  options?: readonly { id: string; label: string; description?: string }[];
}

export interface PublicRoomOp {
  opId: string;
  roomId: string;
  roomGen: number;
  kind: "message" | "audio" | "input";
  phase: "validating" | "transcribing" | "thinking" | "tool";
  statusText: string;
  startedAt: string;
}

export type SandboxEvent =
  | { type: "events_cleared" }
  | { type: "readiness"; coreReady: boolean }
  | { type: "trace"; event: LiveTraceEvent }
  | { type: "op_updated"; roomId: string; op: PublicRoomOp | null }
  | { type: "message"; roomId: string; message: SandboxMessage }
  | { type: "memory_updated"; roomId: string }
  | { type: "room_updated" | "room_created"; room: SandboxRoom }
  | { type: "scenario"; id: string; result?: ScenarioResult };

export interface Frame {
  serverEpoch: string;
  seq: number;
  event: SandboxEvent;
}

export function frameDisposition(
  epoch: string,
  watermark: number,
  frame: Frame,
) {
  if (epoch !== frame.serverEpoch || !Number.isSafeInteger(frame.seq))
    return "resync";
  if (frame.seq <= watermark) return "drop";
  return frame.seq === watermark + 1 ? "apply" : "resync";
}
