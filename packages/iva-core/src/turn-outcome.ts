import type { TurnToolCall } from "./types.ts";

/** Единый итог хода: текст, явное молчание `iva:none` или провал с причиной. */
export type TurnOutcome =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "none"; readonly note: string }
  | { readonly kind: "failed"; readonly reason: string; readonly cancelled?: boolean };

/** Classify an already filtered sandbox reply without storing control markup. */
export function sandboxTurnOutcome(
  text: string, calls: readonly TurnToolCall[], silent: boolean,
): TurnOutcome {
  if (silent) return {kind:"none",note:"silent"};
  if (text) return {kind:"text",text};
  const artifacts = calls.filter(c => c.status === "completed" && c.resultMeta.appOk && !c.isError);
  if (artifacts.some(c=>c.generatedImagePath)) return {kind:"none",note:"media_only"};
  if (artifacts.some(c=>c.hqDraftToken)) return {kind:"none",note:"hq_card_only"};
  return {kind:"text",text:"Не удалось показать ответ. Попробуй ещё раз."};
}

const NONE_MARKER = /^<!-- iva:none -->(?:\r?\n|$)/u;
/** Семантический итог финального текста хода; пустой ответ — провал. */
export function outcomeFromFinalText(text: string): TurnOutcome {
  const trimmed = text.trim();
  const marker = NONE_MARKER.exec(trimmed)?.[0];
  if (marker !== undefined)
    return { kind: "none", note: trimmed.slice(marker.length).trim() };
  if (trimmed === "")
    return { kind: "failed", reason: "the model returned an empty reply" };
  return { kind: "text", text: trimmed };
}

export function failedTurnOutcome(reason: string, options?: { readonly cancelled?: boolean }): TurnOutcome {
  return {
    kind: "failed",
    reason: reason.trim() || "the turn failed for an unknown reason",
    ...(options?.cancelled === true ? { cancelled: true } : {}),
  };
}

/** Проверка итога, пришедшего в событии по JSON; чужие поля ядру не нужны. */
export function readTurnOutcome(value: unknown): TurnOutcome | null {
  if (typeof value !== "object" || value === null) return null;
  const outcome = value as { readonly kind?: unknown; readonly text?: unknown; readonly note?: unknown; readonly reason?: unknown; readonly cancelled?: unknown };
  if (outcome.kind === "text" && typeof outcome.text === "string")
    return { kind: "text", text: outcome.text };
  if (outcome.kind === "none" && typeof outcome.note === "string")
    return { kind: "none", note: outcome.note };
  if (outcome.kind === "failed" && typeof outcome.reason === "string")
    return { kind: "failed", reason: outcome.reason, ...(outcome.cancelled === true ? { cancelled: true } : {}) };
  return null;
}
