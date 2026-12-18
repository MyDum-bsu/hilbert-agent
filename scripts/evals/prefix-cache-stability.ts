import { createHash } from "node:crypto";
import type { DetectorViolation, EpisodeTurn } from "./types.ts";

export function computeSystemPrefixHash(prefix: string): string {
  return createHash("sha256").update(prefix, "utf8").digest("hex");
}

function violation(
  code: string,
  message: string,
  turn?: number,
): DetectorViolation {
  return {
    detector: "prefix_cache",
    code,
    message,
    severity: "fail",
    ...(turn === undefined ? {} : { turn }),
  };
}

/**
 * Verifies that every reported turn kept the same byte-identical leading system prefix.
 * Turns without prefix telemetry are ignored so older live bridges fail neither open nor closed.
 */
export function detectPrefixCacheInstability(
  turns: readonly EpisodeTurn[],
): DetectorViolation[] {
  const violations: DetectorViolation[] = [];
  let baseline: string | undefined;
  for (const turn of turns) {
    const computed =
      turn.systemPrefix === undefined
        ? undefined
        : computeSystemPrefixHash(turn.systemPrefix);
    if (
      turn.systemPrefixHash !== undefined &&
      computed !== undefined &&
      turn.systemPrefixHash !== computed
    ) {
      violations.push(
        violation(
          "prefix_hash_mismatch",
          "reported system prefix hash does not match the exact prefix bytes",
          turn.index,
        ),
      );
      continue;
    }
    const hash = computed ?? turn.systemPrefixHash;
    if (hash === undefined) continue;
    if (baseline === undefined) {
      baseline = hash;
      continue;
    }
    if (hash !== baseline) {
      violations.push(
        violation(
          "prefix_cache_instability",
          "system prefix changed across turns; per-turn runtime context must stay in the tail",
          turn.index,
        ),
      );
    }
  }
  return violations;
}
