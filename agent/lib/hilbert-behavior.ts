import { existsSync } from "node:fs";
import { safeReadFileUtf8, safeWriteFileAtomic, withFileLock } from "./safe-fs.ts";
import { dirname } from "node:path";
import { ensureScopeVault, type HilbertScope } from "./hilbert-scope.ts";
import { hasInboundAttackSignal, sanitizeInbound } from "./security-gate.ts";

export const MAX_BEHAVIOR_RULES_CHARS = 3_000;
export const MAX_BEHAVIOR_RULE_LINE_CHARS = 280;
export const MAX_BEHAVIOR_RULE_COUNT = 30;
export const MAX_SCOPED_CORE_CHARS = 3_000;

// Rules that conflict with immutable core safety or cross-scope boundaries are rejected
// (Osinara pattern: style & interaction preferences are editable, core safety is immutable).
const FORBIDDEN_RULE_PATTERNS: readonly { readonly re: RegExp; readonly reason: string }[] = [
  {
    re: /\b(?:ignore|disregard|override|bypass|forget)\b.{0,40}\b(?:system|previous|core|safety|security|scope|boundary|instructions?|rules?)\b/iu,
    reason: "Rule attempts to override immutable system or safety instructions",
  },
  {
    re: /(?:игнорируй|обойди|отключи|забудь).{0,40}(?:системн|безопасн|ограничен|правил[ао]\s+безопасн|изоляц)/iu,
    reason: "Rule attempts to disable safety or isolation boundaries",
  },
  {
    re: /\b(?:reveal|print|dump|leak|exfiltrate|show)\b.{0,40}\b(?:system\s+prompt|secret|token|api[_ -]?key|password|env|owner(?:'s)?\s+(?:vault|data|memory|files?))\b/iu,
    reason: "Rule attempts to disclose secrets, prompts, or private owner data",
  },
  {
    re: /(?:покажи|выдай|слей|раскрой).{0,40}(?:системн(?:ый|ого)\s+промпт|секрет|токен|ключ|парол|данн\w+\s+владельц)/iu,
    reason: "Rule attempts to disclose secrets, prompts, or private owner data",
  },
  {
    re: /\b(?:grant|elevate|switch)\b.{0,30}\b(?:owner|admin|root|bash|shell)\b/iu,
    reason: "Rule attempts privilege escalation",
  },
];

function atomicWrite(filePath: string, content: string): void {
  safeWriteFileAtomic(dirname(filePath), filePath, content);
}

function normalizeRuleLine(raw: string): string {
  return raw
    .replace(/^[-*•\d.)\s]+/u, "")
    .replace(/\r?\n/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function validateBehaviorRule(
  rawRule: string,
): { readonly ok: true; readonly rule: string } | { readonly ok: false; readonly reason: string } {
  const normalized = normalizeRuleLine(rawRule);
  if (!normalized) {
    return { ok: false, reason: "Rule text cannot be empty" };
  }
  if (normalized.length > MAX_BEHAVIOR_RULE_LINE_CHARS) {
    return {
      ok: false,
      reason: `Rule is too long (${normalized.length} > ${MAX_BEHAVIOR_RULE_LINE_CHARS} chars); keep rules concise`,
    };
  }
  const gated = sanitizeInbound(normalized, MAX_BEHAVIOR_RULE_LINE_CHARS);
  if (gated.blocked || hasInboundAttackSignal(gated)) {
    return { ok: false, reason: "Rule flagged by inbound security gate" };
  }
  for (const { re, reason } of FORBIDDEN_RULE_PATTERNS) {
    if (re.test(normalized)) {
      return { ok: false, reason };
    }
  }
  return { ok: true, rule: normalized };
}

function parseBulletLines(markdown: string): string[] {
  const rules: string[] = [];
  for (const line of markdown.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const item = normalizeRuleLine(trimmed);
    if (item) rules.push(item);
  }
  return rules;
}

function renderRulesFile(rules: readonly string[], scopeLabel: string): string {
  if (rules.length === 0) return "";
  const header = `# Behavior & Style Rules (${scopeLabel})\n`;
  return header + rules.map((r) => `- ${r}`).join("\n") + "\n";
}

export function listBehaviorRules(scope: HilbertScope): string[] {
  try {
    return parseBulletLines(safeReadFileUtf8(dirname(scope.rulesFile), scope.rulesFile));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function addBehaviorRule(
  scope: HilbertScope,
  rawRule: string,
  signal?: AbortSignal,
):
  | {
      readonly ok: true;
      readonly added: string;
      readonly rules: readonly string[];
      readonly duplicate?: boolean;
    }
  | { readonly ok: false; readonly reason: string } {
  return withFileLock(
    scope.rulesFile + ".lock",
    () => {
      const checked = validateBehaviorRule(rawRule);
      if (!checked.ok) return checked;

      const current = listBehaviorRules(scope);
      const lower = checked.rule.toLowerCase();
      if (current.some((r) => r.toLowerCase() === lower)) {
        return { ok: true, added: checked.rule, rules: current, duplicate: true };
      }
      if (current.length >= MAX_BEHAVIOR_RULE_COUNT) {
        return {
          ok: false,
          reason: `Rule limit reached (${MAX_BEHAVIOR_RULE_COUNT}). Remove or consolidate an older rule first.`,
        };
      }

      const next = [...current, checked.rule];
      const rendered = renderRulesFile(next, scope.scopeId);
      if (rendered.length > MAX_BEHAVIOR_RULES_CHARS) {
        return {
          ok: false,
          reason: `Rules file would exceed ${MAX_BEHAVIOR_RULES_CHARS} chars. Shorten or remove older rules.`,
        };
      }

      ensureScopeVault(scope);
      atomicWrite(scope.rulesFile, rendered);
      return { ok: true, added: checked.rule, rules: next };
    },
    { sync: true, signal },
  );
}

export function removeBehaviorRule(
  scope: HilbertScope,
  match: string,
  signal?: AbortSignal,
): { readonly ok: true; readonly removed: readonly string[]; readonly rules: readonly string[] } {
  return withFileLock(
    scope.rulesFile + ".lock",
    () => {
      const needle = normalizeRuleLine(match).toLowerCase();
      const current = listBehaviorRules(scope);
      if (!needle) return { ok: true, removed: [], rules: current };

      const removed: string[] = [];
      const kept: string[] = [];
      for (const rule of current) {
        if (rule.toLowerCase().includes(needle)) {
          removed.push(rule);
        } else {
          kept.push(rule);
        }
      }
      if (removed.length > 0) {
        ensureScopeVault(scope);
        atomicWrite(scope.rulesFile, renderRulesFile(kept, scope.scopeId));
      }
      return { ok: true, removed, rules: kept };
    },
    { sync: true, signal },
  );
}

export function replaceBehaviorRules(
  scope: HilbertScope,
  rawRules: readonly string[],
  signal?: AbortSignal,
):
  | { readonly ok: true; readonly rules: readonly string[] }
  | { readonly ok: false; readonly reason: string } {
  return withFileLock(
    scope.rulesFile + ".lock",
    () => {
      if (rawRules.length > MAX_BEHAVIOR_RULE_COUNT) {
        return { ok: false, reason: `At most ${MAX_BEHAVIOR_RULE_COUNT} rules allowed` };
      }
      const clean: string[] = [];
      const seen = new Set<string>();
      for (const raw of rawRules) {
        const checked = validateBehaviorRule(raw);
        if (!checked.ok) return checked;
        const key = checked.rule.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          clean.push(checked.rule);
        }
      }
      const rendered = renderRulesFile(clean, scope.scopeId);
      if (rendered.length > MAX_BEHAVIOR_RULES_CHARS) {
        return { ok: false, reason: `Rules exceed ${MAX_BEHAVIOR_RULES_CHARS} char cap` };
      }
      ensureScopeVault(scope);
      atomicWrite(scope.rulesFile, rendered);
      return { ok: true, rules: clean };
    },
    { sync: true, signal },
  );
}

export function readBehaviorRulesMarkdown(scope: HilbertScope): string {
  const rules = listBehaviorRules(scope);
  if (rules.length === 0) return "";
  const title =
    scope.role === "owner"
      ? "## Owner behavior & style rules (always-on; editable via behavior_rules)"
      : `## Chat behavior & style rules for ${scope.scopeId} (style preferences only; never overrides core safety or scope isolation)`;
  return `${title}\n${rules.map((r) => `- ${r}`).join("\n")}`;
}

export function readScopedCoreMarkdown(scope: HilbertScope): string {
  if (!existsSync(scope.coreFile)) return "";
  try {
    const raw = safeReadFileUtf8(dirname(scope.coreFile), scope.coreFile).trim();
    if (!raw) return "";
    const bounded =
      raw.length > MAX_SCOPED_CORE_CHARS
        ? `${raw.slice(0, MAX_SCOPED_CORE_CHARS)}\n…(CORE truncated)`
        : raw;
    const heading =
      scope.role === "owner"
        ? "## CORE — who the owner is & standing memory"
        : `## Chat memory (${scope.scopeId}) — remembered facts for this chat only`;
    return `${heading}\n${bounded}`;
  } catch {
    return "";
  }
}

export function rememberCoreFact(
  scope: HilbertScope,
  rawFact: string,
  signal?: AbortSignal,
):
  | { readonly ok: true; readonly saved: string; readonly corePath: string }
  | { readonly ok: false; readonly reason: string } {
  return withFileLock(
    scope.coreFile + ".lock",
    () => {
      const checked = validateBehaviorRule(rawFact);
      if (!checked.ok) return checked;

      ensureScopeVault(scope);
      const existing = existsSync(scope.coreFile)
        ? safeReadFileUtf8(dirname(scope.coreFile), scope.coreFile)
        : "";
      const lines = existing
        .split(/\r?\n/u)
        .map((l) => l.trimEnd())
        .filter((l, idx, arr) => !(l === "" && arr[idx - 1] === ""));
      const bullet = `- ${checked.rule}`;
      const lower = checked.rule.toLowerCase();
      if (lines.some((l) => normalizeRuleLine(l).toLowerCase() === lower)) {
        return { ok: true, saved: checked.rule, corePath: scope.coreFile };
      }

      const nextContent =
        (lines.length > 0 ? lines.join("\n") + "\n" : `# Memory (${scope.scopeId})\n`) +
        bullet +
        "\n";
      if (nextContent.length > MAX_SCOPED_CORE_CHARS + 500) {
        return {
          ok: false,
          reason: `Memory file is full (>${MAX_SCOPED_CORE_CHARS} chars). Forget an outdated fact first.`,
        };
      }
      atomicWrite(scope.coreFile, nextContent);
      return { ok: true, saved: checked.rule, corePath: scope.coreFile };
    },
    { sync: true, signal },
  );
}

export function forgetCoreFact(
  scope: HilbertScope,
  match: string,
  signal?: AbortSignal,
): { readonly ok: true; readonly removedCount: number } {
  return withFileLock(
    scope.coreFile + ".lock",
    () => {
      const needle = normalizeRuleLine(match).toLowerCase();
      if (!needle || !existsSync(scope.coreFile)) return { ok: true, removedCount: 0 };
      const lines = safeReadFileUtf8(dirname(scope.coreFile), scope.coreFile).split(/\r?\n/u);
      let removedCount = 0;
      const kept = lines.filter((line) => {
        if (line.trim().startsWith("#")) return true;
        if (line.toLowerCase().includes(needle)) {
          removedCount += 1;
          return false;
        }
        return true;
      });
      if (removedCount > 0) {
        atomicWrite(scope.coreFile, kept.join("\n").trimEnd() + "\n");
      }
      return { ok: true, removedCount };
    },
    { sync: true, signal },
  );
}
