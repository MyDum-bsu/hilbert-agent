import type { Api, RoomMemoryState } from "./types.ts";
import { describe } from "./liveClient.ts";

export function editMemory(
  memory: RoomMemoryState,
  changes: { coreText?: string; rules?: string[] } = {},
) {
  return {
    coreText: memory.coreText,
    rules: [...memory.rules],
    draftBaseCoreVersion: memory.coreVersion,
    draftBaseRulesVersion: memory.rulesVersion,
    ...changes,
  };
}
export type MemoryDraft = ReturnType<typeof editMemory>;
export function memoryPatch(draft: MemoryDraft) {
  return {
    coreText: draft.coreText,
    rules: draft.rules,
    expectedCoreVersion: draft.draftBaseCoreVersion,
    expectedRulesVersion: draft.draftBaseRulesVersion,
  };
}

interface MemoryEditor {
  memory?: RoomMemoryState;
  draft?: MemoryDraft;
  status: string;
}

export function memoryView({ memory, draft }: MemoryEditor) {
  if (!memory) return;
  return {
    current: draft ?? editMemory(memory),
    dirty: !!draft,
    changed:
      !!draft &&
      (memory.coreVersion !== draft.draftBaseCoreVersion ||
        memory.rulesVersion !== draft.draftBaseRulesVersion),
  };
}

type MemoryAction =
  | { type: "refresh" | "saved"; memory: RoomMemoryState }
  | { type: "edit"; draft: MemoryDraft }
  | { type: "discard" }
  | { type: "error"; error: unknown };

export function reduceMemory(
  state: MemoryEditor,
  action: MemoryAction,
): MemoryEditor {
  switch (action.type) {
    case "refresh":
      return { ...state, memory: action.memory };
    case "edit":
      return { ...state, draft: action.draft, status: "" };
    case "discard":
      return { memory: state.memory, status: "" };
    case "saved":
      return { memory: action.memory, status: "Сохранено" };
    case "error":
      return { ...state, status: describe(action.error) };
  }
}

export async function saveMemory(
  api: Api,
  path: string,
  draft: MemoryDraft,
): Promise<MemoryAction> {
  try {
    const { memory } = await api<{ memory: RoomMemoryState }>(
      path,
      memoryPatch(draft),
      "PUT",
    );
    return { type: "saved", memory };
  } catch (error) {
    return { type: "error", error };
  }
}
