import { verifiedScopeBinding } from "../../../agent/lib/hilbert-scope.ts";
import type { TurnSummary } from "./types.ts";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelMessage } from "ai";
import type { SessionCompactionState } from "./tool-loop.ts";
import type {
  AuthPrincipal,
  CancelTurnResult,
  CompactSessionResult,
  InputOption,
  InputResponse,
  MessageStreamEvent,
  ResetSessionResult,
  SessionAuthContext,
} from "./types.ts";

export interface PendingTurn {
  readonly id: string;
  readonly message: string | ModelMessage;
  readonly context?: readonly string[];
  readonly auth?: SessionAuthContext | AuthPrincipal | null;
  readonly state?: Record<string, unknown>;
  readonly turnId?: string;
  readonly enqueuedAt: string;
}

/**
 * Durable HITL request parked at its tool call. `response` appears first: the answer
 * is data, so it is persisted before the continuation turn is allowed to start.
 */
export interface PendingInputRequest {
  readonly requestId: string;
  readonly batchId: string;
  readonly turnId: string;
  readonly stepIndex: number;
  readonly callId: string;
  readonly toolName: "ask_question";
  readonly prompt: string;
  readonly options?: readonly InputOption[];
  readonly input: Record<string, unknown>;
  readonly createdAt: string;
  continuationTurnId?: string;
  response?: InputResponse;
  resolvedAt?: string;
}

export interface StoredSessionRecord {
  readonly id: string;
  readonly channelKind: string;
  readonly createdAt: string;
  updatedAt: string;
  status: "idle" | "running" | "waiting" | "reset";
  turnSeq: number;
  readonly scopeBinding?: string;
  activeTurnId?: string;
  eventSeq: number;
  turnOutcomes: Record<string, TurnSummary>;
  auth: SessionAuthContext | null;
  channelState: Record<string, unknown>;
  messages: ModelMessage[];
  events: MessageStreamEvent[];
  compaction: SessionCompactionState;
  pendingTurns?: PendingTurn[];
  pendingInputs?: PendingInputRequest[];
}

interface ActiveTurnRuntime {
  readonly turnId: string;
  readonly abortController: AbortController;
  readonly revokeBrokerToken?: () => void;
}

const MAX_STORED_EVENTS = 400;

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmp = `${filePath}.tmp.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx" });
  renameSync(tmp, filePath);
}

export function summaryEvent(summary: TurnSummary, sessionId: string): MessageStreamEvent {
  const data = { ...summary, sessionId, summary };
  const base = { seq: summary.seq, timestamp: summary.completedAt };
  if (summary.status === "failed")
    return {
      ...base,
      type: "turn.failed",
      data: {
        ...data,
        message:
          summary.outcome.kind === "failed" ? summary.outcome.reason : "Не удалось ответить.",
      },
    };
  if (summary.status === "cancelled") return { ...base, type: "turn.cancelled", data };
  return {
    ...base,
    type: "turn.completed",
    data: { ...data, output: summary.outcome.kind === "text" ? summary.outcome.text : "" },
  };
}

function interrupted(turnId: string, cancelled = false): TurnSummary {
  return {
    turnId,
    status: cancelled ? "cancelled" : "failed",
    finishReason: cancelled ? "cancelled" : "error",
    outcome: {
      kind: "failed",
      reason: cancelled ? "Ход отменён." : "Ход прерван перезапуском.",
      ...(cancelled ? { cancelled: true } : {}),
    },
    completedAt: new Date().toISOString(),
    toolCalls: [],
  };
}

export class SessionManager {
  readonly activeTurnGuards = new Map<string, "queued" | "running" | "cancelled">();
  private readonly dir: string;
  private readonly continuationsFile: string;
  private readonly cache = new Map<string, StoredSessionRecord>();
  private readonly activeTurns = new Map<string, ActiveTurnRuntime>();
  private readonly subscribers = new Map<string, Set<(ev: MessageStreamEvent) => void>>();
  private continuations: Record<string, string> = {};

  constructor(sessionsDir: string) {
    this.dir = sessionsDir;
    this.continuationsFile = join(sessionsDir, "continuations.json");
    mkdirSync(this.dir, { recursive: true });
    this.loadContinuations();
  }

  private loadContinuations(): void {
    try {
      if (existsSync(this.continuationsFile)) {
        this.continuations = JSON.parse(readFileSync(this.continuationsFile, "utf8")) as Record<string, string>;
      }
    } catch {
      this.continuations = {};
    }
  }

  private saveContinuations(): void {
    writeJsonAtomic(this.continuationsFile, this.continuations);
  }

  private sessionFile(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/gu, "_");
    return join(this.dir, `${safe}.json`);
  }

  get(sessionId: string): StoredSessionRecord | null {
    if (!/^[a-zA-Z0-9_-]+$/u.test(sessionId)) return null;
    const cached = this.cache.get(sessionId);
    if (cached) return cached;
    const file = this.sessionFile(sessionId);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as StoredSessionRecord;
      if (parsed.id !== sessionId || parsed.status === "reset") return null;
      if (process.env.HILBERT_SANDBOX_SCOPED_AUTH === "1") {
        if (
          !parsed.scopeBinding ||
          parsed.scopeBinding !== verifiedScopeBinding(parsed.auth) ||
          parsed.pendingTurns?.some(
            (t) =>
              !t.auth ||
              !("initiator" in t.auth) ||
              verifiedScopeBinding(t.auth) !== parsed.scopeBinding,
          )
        )
          return null;
      }
      parsed.eventSeq ??= 0;
      parsed.turnOutcomes ??= {};
      const recovering = parsed.status === "running";
      const activeId = parsed.activeTurnId;
      if (recovering) {
        delete parsed.activeTurnId;
        const batch = parsed.pendingInputs?.filter((p) => p.turnId === activeId) ?? [];
        const continuing = parsed.pendingInputs?.some(
          (p) => p.response && p.continuationTurnId === activeId,
        );
        if (activeId && !parsed.turnOutcomes[activeId] && !continuing) {
          const summary: TurnSummary = batch.length
            ? {
                turnId: activeId,
                status: "completed",
                finishReason: "input-required",
                outcome: { kind: "none", note: "input-required" },
                completedAt: new Date().toISOString(),
                toolCalls: [],
                pendingRequests: batch
                  .filter((p) => !p.response)
                  .map(({ requestId, prompt, options }) => ({ requestId, prompt, options })),
              }
            : interrupted(activeId);
          parsed.turnOutcomes[activeId] = { ...summary, seq: ++parsed.eventSeq };
          parsed.events.push(summaryEvent(parsed.turnOutcomes[activeId], sessionId));
        }
        parsed.status = parsed.pendingInputs?.some((p) => !p.response) ? "waiting" : "idle";
      }
      if (!parsed.compaction || typeof parsed.compaction !== "object") {
        parsed.compaction = { compactionEpoch: 0 };
      } else {
        parsed.compaction.backgroundInFlight = false;
      }
      if (!Array.isArray(parsed.pendingTurns) || parsed.pendingTurns.length === 0) {
        delete parsed.pendingTurns;
      }
      if (!Array.isArray(parsed.pendingInputs) || parsed.pendingInputs.length === 0) {
        delete parsed.pendingInputs;
      }
      if (parsed.pendingInputs) {
        parsed.pendingInputs = parsed.pendingInputs.filter(
          (p) => !p.continuationTurnId || !parsed.turnOutcomes[p.continuationTurnId],
        );
        if (!parsed.pendingInputs.length) delete parsed.pendingInputs;
      }
      if (recovering) this.save(parsed);
      this.cache.set(sessionId, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  create(input: {
    readonly channelKind: string;
    readonly auth?: SessionAuthContext | null;
    readonly channelState?: Record<string, unknown>;
    readonly continuationToken?: string;
  }): StoredSessionRecord {
    const id = `iva_${randomUUID().replace(/-/gu, "")}`;
    const now = new Date().toISOString();
    const scopeBinding = verifiedScopeBinding(input.auth);
    if (process.env.HILBERT_SANDBOX_SCOPED_AUTH === "1" && !scopeBinding)
      throw new Error("Session scope required");
    const record: StoredSessionRecord = {
      scopeBinding,
      eventSeq: 0,
      turnOutcomes: {},
      id,
      channelKind: input.channelKind,
      createdAt: now,
      updatedAt: now,
      status: "idle",
      turnSeq: 0,
      auth: input.auth ?? null,
      channelState: { ...(input.channelState ?? {}) },
      messages: [],
      events: [],
      compaction: { compactionEpoch: 0 },
    };
    this.cache.set(id, record);
    this.save(record);
    if (input.continuationToken) {
      this.continuations[input.continuationToken] = id;
      this.saveContinuations();
    }
    return record;
  }

  resolveByToken(token: string): StoredSessionRecord | null {
    const id = this.continuations[token];
    if (!id) return null;
    const record = this.get(id);
    if (!record) {
      delete this.continuations[token];
      this.saveContinuations();
      return null;
    }
    return record;
  }

  rekeyContinuation(sessionId: string, newToken: string): void {
    this.continuations[newToken] = sessionId;
    this.saveContinuations();
  }

  save(record: StoredSessionRecord): void {
    // После reset сессии нет (обещание eve): поздняя запись хода файл не воскрешает (I-78).
    if (record.status === "reset") return;
    record.updatedAt = new Date().toISOString();
    if (record.events.length > MAX_STORED_EVENTS) {
      record.events = record.events.slice(-MAX_STORED_EVENTS);
    }
    const ids = Object.keys(record.turnOutcomes);
    for (const id of ids.slice(0, -100)) delete record.turnOutcomes[id];
    const durableCompaction: SessionCompactionState = { ...record.compaction };
    delete durableCompaction.backgroundInFlight;
    writeJsonAtomic(this.sessionFile(record.id), {
      ...record,
      compaction: durableCompaction,
    });
  }

  allocateTurn(rec: StoredSessionRecord, reservedId?: string): string {
    const id = reservedId ?? "turn_" + rec.turnSeq++;
    this.activeTurnGuards.set(rec.id + ":" + id, "queued");
    return id;
  }

  finishTurn(rec: StoredSessionRecord, summary: TurnSummary): TurnSummary {
    const { turnId } = summary;
    const stored = { ...summary, seq: rec.eventSeq + 1 };
    rec.turnOutcomes[turnId] = stored;
    if (rec.activeTurnId === turnId) {
      delete rec.activeTurnId;
      rec.status = rec.pendingInputs?.some((p) => !p.response) ? "waiting" : "idle";
      this.activeTurns.delete(rec.id);
    }
    if (rec.pendingInputs) {
      rec.pendingInputs = rec.pendingInputs.filter((p) => p.continuationTurnId !== turnId);
      if (!rec.pendingInputs.length) delete rec.pendingInputs;
    }
    return stored;
  }

  emitEvent(sessionId: string, event: MessageStreamEvent): MessageStreamEvent {
    const rec = this.get(sessionId);
    if (rec) {
      event = { ...event, seq: ++rec.eventSeq };
      if (event.type !== "message.appended" && event.type !== "reasoning.appended") {
        rec.events.push(event);
        if (rec.events.length > MAX_STORED_EVENTS) rec.events.shift();
        if (
          event.type === "turn.completed" ||
          event.type === "turn.failed" ||
          event.type === "turn.cancelled"
        )
          this.save(rec);
      }
    }
    const listeners = this.subscribers.get(sessionId);
    if (listeners) {
      for (const fn of listeners) {
        try {
          fn(event);
        } catch {
          // isolate subscriber failures
        }
      }
    }
    return event;
  }

  subscribe(sessionId: string, fn: (ev: MessageStreamEvent) => void): () => void {
    let set = this.subscribers.get(sessionId);
    if (!set) {
      set = new Set();
      this.subscribers.set(sessionId, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.subscribers.delete(sessionId);
    };
  }

  beginTurn(
    sessionId: string,
    abortController: AbortController,
    revokeBrokerToken?: () => void,
    reservedId?: string,
  ): string {
    const rec = this.get(sessionId);
    if (!rec) throw new Error(`Session ${sessionId} not found`);
    const turnId = reservedId ?? this.allocateTurn(rec);
    this.activeTurnGuards.set(sessionId + ":" + turnId, "running");
    rec.activeTurnId = turnId;
    rec.status = "running";
    this.activeTurns.set(sessionId, { turnId, abortController, revokeBrokerToken });
    this.save(rec);
    return turnId;
  }

  endTurn(sessionId: string, turnId: string): void {
    const active = this.activeTurns.get(sessionId);
    if (active?.turnId === turnId) {
      this.activeTurns.delete(sessionId);
    }
    const rec = this.get(sessionId);
    this.activeTurnGuards.delete(sessionId + ":" + turnId);
    if (rec && rec.status === "running" && rec.activeTurnId === turnId) {
      delete rec.activeTurnId;
      rec.status = "idle";
      this.save(rec);
    }
  }

  cancelTurn(sessionId: string, expectedTurnId?: string): CancelTurnResult {
    const rec = this.get(sessionId);
    if (!rec) return { status: "no_active_session" };
    const active = this.activeTurns.get(sessionId);
    if (
      expectedTurnId &&
      this.activeTurnGuards.get(sessionId + ":" + expectedTurnId) === "queued"
    ) {
      this.activeTurnGuards.set(sessionId + ":" + expectedTurnId, "cancelled");
      const pending = rec.pendingTurns?.find((t) => t.turnId === expectedTurnId);
      if (pending) this.removePendingTurn(rec, pending.id);
      const summary = this.finishTurn(rec, interrupted(expectedTurnId, true));
      if (!rec.activeTurnId && !rec.pendingInputs?.some((p) => !p.response)) rec.status = "idle";
      this.emitEvent(sessionId, summaryEvent(summary, sessionId));
      return { status: "cancelling", turnId: expectedTurnId };
    }
    if (!active)
      return expectedTurnId
        ? { status: "already_settled", turnId: expectedTurnId }
        : { status: "no_active_turn" };
    if (expectedTurnId && active.turnId !== expectedTurnId) {
      return { status: "already_settled", turnId: active.turnId };
    }
    active.revokeBrokerToken?.();
    active.abortController.abort(new Error("Turn cancelled by user"));
    return { status: "cancelling", turnId: active.turnId };
  }

  requestCompaction(sessionId: string): CompactSessionResult {
    const rec = this.get(sessionId);
    if (!rec) return { status: "no_active_session" };
    rec.compaction.manualRequested = true;
    this.save(rec);
    return { status: "accepted" };
  }

  enqueuePendingTurn(
    record: StoredSessionRecord,
    input: Omit<PendingTurn, "id" | "enqueuedAt">,
  ): PendingTurn | null {
    if (record.status === "reset") return null;
    const entry: PendingTurn = {
      id: `pt_${randomUUID().replace(/-/gu, "")}`,
      turnId: input.turnId,
      message: input.message,
      ...(input.context !== undefined ? { context: [...input.context] } : {}),
      ...(input.auth !== undefined ? { auth: input.auth } : {}),
      ...(input.state !== undefined ? { state: { ...input.state } } : {}),
      enqueuedAt: new Date().toISOString(),
    };
    record.pendingTurns = [...(record.pendingTurns ?? []), entry];
    this.save(record);
    return entry;
  }

  removePendingTurn(record: StoredSessionRecord, pendingId: string): boolean {
    if (!record.pendingTurns?.length) return false;
    const next = record.pendingTurns.filter((item) => item.id !== pendingId);
    if (next.length === record.pendingTurns.length) return false;
    if (next.length === 0) delete record.pendingTurns;
    else record.pendingTurns = next;
    return true;
  }

  private listSessionsWith(key: "pendingTurns" | "pendingInputs"): StoredSessionRecord[] {
    const out: StoredSessionRecord[] = [];
    for (const file of readdirSync(this.dir).sort()) {
      if (!file.endsWith(".json") || file === "continuations.json") continue;
      let raw: string;
      try {
        raw = readFileSync(join(this.dir, file), "utf8");
      } catch {
        continue;
      }
      if (!raw.includes(`"${key}"`)) continue;
      try {
        const parsed = JSON.parse(raw) as {
          id?: unknown;
          status?: unknown;
          pendingTurns?: unknown;
          pendingInputs?: unknown;
        };
        const list = key === "pendingTurns" ? parsed.pendingTurns : parsed.pendingInputs;
        if (
          typeof parsed.id !== "string" ||
          parsed.status === "reset" ||
          !Array.isArray(list) ||
          list.length === 0
        ) {
          continue;
        }
        const rec = this.get(parsed.id);
        if (rec && ((rec[key] as unknown[] | undefined)?.length ?? 0) > 0) out.push(rec);
      } catch {
        // skip unreadable session files
      }
    }
    return out;
  }

  listPendingSessions(): StoredSessionRecord[] {
    return this.listSessionsWith("pendingTurns");
  }

  listPendingInputSessions(): StoredSessionRecord[] {
    return this.listSessionsWith("pendingInputs");
  }

  reset(sessionId: string): ResetSessionResult {
    const rec = this.get(sessionId);
    if (!rec) return { status: "no_active_session" };
    this.cancelTurn(sessionId);
    rec.status = "reset";
    for (const key of this.activeTurnGuards.keys())
      if (key.startsWith(sessionId + ":")) this.activeTurnGuards.delete(key);
    delete rec.pendingTurns;
    this.cache.delete(sessionId);
    try {
      unlinkSync(this.sessionFile(sessionId));
    } catch {
      // already gone
    }
    for (const [token, mappedId] of Object.entries(this.continuations)) {
      if (mappedId === sessionId) delete this.continuations[token];
    }
    this.saveContinuations();
    return { status: "reset" };
  }
}
