import type { RoomMemoryState } from "../../../scripts/sandbox/protocol.ts";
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
