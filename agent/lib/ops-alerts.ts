import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// Quiet, transition-based ops alerts — replaces noisy 30-min DM spam.
// Alerts fire ONLY on state transition (ok -> crit) or after a generous cooldown (>=6h)
// and respect temporary mute windows.
export const DEFAULT_OPS_ALERT_COOLDOWN_MS = 6 * 60 * 60_000;

export interface OpsAlertSignal {
  readonly key: string;
  readonly severity: "ok" | "warn" | "crit";
  readonly summary: string;
  readonly actionHint?: string;
}

export interface OpsAlertStateEntry {
  readonly severity: "ok" | "warn" | "crit";
  readonly lastSentAt: number;
}

export interface OpsAlertState {
  readonly version: 1;
  readonly mutedUntilMs: number;
  readonly entries: Record<string, OpsAlertStateEntry>;
}

export function loadOpsAlertState(filePath: string): OpsAlertState {
  if (!existsSync(filePath)) return { version: 1, mutedUntilMs: 0, entries: {} };
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<OpsAlertState>;
    return {
      version: 1,
      mutedUntilMs: typeof parsed.mutedUntilMs === "number" ? parsed.mutedUntilMs : 0,
      entries: parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {},
    };
  } catch {
    return { version: 1, mutedUntilMs: 0, entries: {} };
  }
}

export function saveOpsAlertState(filePath: string, state: OpsAlertState): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, filePath);
}

export function evaluateOpsAlerts(input: {
  readonly state: OpsAlertState;
  readonly signals: readonly OpsAlertSignal[];
  readonly nowMs: number;
  readonly cooldownMs?: number;
}): {
  readonly toSend: readonly OpsAlertSignal[];
  readonly nextState: OpsAlertState;
} {
  const cooldownMs = Math.max(60 * 60_000, input.cooldownMs ?? DEFAULT_OPS_ALERT_COOLDOWN_MS);
  const nextEntries: Record<string, OpsAlertStateEntry> = { ...input.state.entries };
  const toSend: OpsAlertSignal[] = [];

  if (input.state.mutedUntilMs > input.nowMs) {
    // Keep tracking recovery transitions even while muted.
    for (const sig of input.signals) {
      if (sig.severity === "ok") delete nextEntries[sig.key];
    }
    return { toSend: [], nextState: { ...input.state, entries: nextEntries } };
  }

  for (const sig of input.signals) {
    if (sig.severity !== "crit") {
      delete nextEntries[sig.key];
      continue;
    }
    const prev = nextEntries[sig.key];
    const shouldFire =
      !prev ||
      prev.severity !== "crit" ||
      input.nowMs - prev.lastSentAt >= cooldownMs;
    if (shouldFire) {
      toSend.push(sig);
      nextEntries[sig.key] = { severity: "crit", lastSentAt: input.nowMs };
    }
  }

  return {
    toSend,
    nextState: { ...input.state, entries: nextEntries },
  };
}

export function opsAlertTargetChat(env: NodeJS.ProcessEnv = process.env): {
  readonly chatId: string | null;
  readonly threadId?: string;
} {
  const dedicated = (env.HILBERT_OPS_CHAT_ID ?? "").trim();
  const threadId = (env.HILBERT_OPS_THREAD_ID ?? "").trim() || undefined;
  if (dedicated) return { chatId: dedicated, threadId };
  const owner = (env.OWNER_USER_ID ?? env.TELEGRAM_ALLOWED_USER_IDS?.split(/[,\s]+/u)[0] ?? "").trim();
  return { chatId: owner || null, threadId };
}

export function muteOpsAlerts(dataRoot: string, durationMs: number, nowMs = Date.now()): number {
  const file = join(dataRoot, "ops-alerts-state.json");
  const state = loadOpsAlertState(file);
  const until = nowMs + durationMs;
  saveOpsAlertState(file, { ...state, mutedUntilMs: until });
  return until;
}
