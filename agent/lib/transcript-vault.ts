import { defineState } from "eve/context";
import { resolveScopeVaultDir } from "./access-registry.ts";
import { resolveVaultToolRoot } from "./vault-file-search.ts";

type Grant = { id: string; vault: string };
const grant = defineState<Grant | null>("iva.transcript-vault", () => null);
const outsideEve = Symbol("outside Eve");

// defineState throws outside a managed invocation. Recognize only the pinned
// Eve no-context error; a failed state read is never permission to use owner.
function inInvocation<T>(run: () => T): T | typeof outsideEve {
  try {
    return run();
  } catch (error) {
    if (error instanceof Error && error.message ===
      "No active eve context. Call this function only from authored runtime code such as tools, steps, and model callbacks.")
      return outsideEve;
    throw error;
  }
}

export function setTranscriptScope(scope: Grant | null): void {
  inInvocation(() => grant.update(() => scope && { id: scope.id, vault: scope.vault }));
}

export class TranscriptScopeError extends Error {}

export function transcriptVault(): string | undefined {
  const scope = inInvocation(() => grant.get());
  if (scope === outsideEve) return undefined; // trusted standalone daily writer
  if (!scope || typeof scope.id !== "string" ||
      scope.vault !== resolveScopeVaultDir(resolveVaultToolRoot(), scope.id))
    throw new TranscriptScopeError("No verified transcript vault for this Eve turn");
  return scope.vault;
}
