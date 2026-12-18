import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  addBehaviorRule,
  forgetCoreFact,
  listBehaviorRules,
  rememberCoreFact,
  removeBehaviorRule,
  replaceBehaviorRules,
} from "../lib/hilbert-behavior.ts";
import { resolveScopeFromAuth } from "../lib/hilbert-scope.ts";

// Osinara-style dynamic memory & behavior control:
// - Standing style/behavior rules go into an always-on rules file re-read every turn
//   (never competing with factual cards in semantic search).
// - Standing facts go into the active scope's CORE.md.
// - Owner edits global owner rules/CORE; each guest DM and group chat edits ONLY its own isolated scope.
export default defineTool({
  description:
    "Remember facts or change Hilbert's style/behavior rules for this chat immediately (takes effect on the next turn without restart). " +
    "Use add_rule/remove_rule/list/replace_rules for standing style & behavior instructions ('write shorter', 'no em-dashes', 'answer with dry humor'). " +
    "Use remember_fact/forget_fact for durable user or chat facts.",
  inputSchema: z.object({
    action: z.enum([
      "list",
      "add_rule",
      "remove_rule",
      "replace_rules",
      "remember_fact",
      "forget_fact",
    ]),
    text: z
      .string()
      .optional()
      .describe("Rule text to add/remove, or fact text to remember/forget."),
    rules: z
      .array(z.string())
      .optional()
      .describe("Full list of replacement rules (only for replace_rules)."),
  }),
  execute: ({ action, text, rules }, ctx) => {
    const scope = resolveScopeFromAuth(ctx.session.auth);

    switch (action) {
      case "list": {
        return {
          ok: true,
          scopeId: scope.scopeId,
          role: scope.role,
          rules: listBehaviorRules(scope),
        };
      }
      case "add_rule": {
        const res = addBehaviorRule(scope, text ?? "");
        return res.ok
          ? {
              ok: true,
              scopeId: scope.scopeId,
              added: res.added,
              duplicate: Boolean(res.duplicate),
              rules: res.rules,
            }
          : { ok: false, error: res.reason };
      }
      case "remove_rule": {
        const res = removeBehaviorRule(scope, text ?? "");
        return {
          ok: true,
          scopeId: scope.scopeId,
          removed: res.removed,
          rules: res.rules,
        };
      }
      case "replace_rules": {
        const res = replaceBehaviorRules(scope, rules ?? []);
        return res.ok
          ? { ok: true, scopeId: scope.scopeId, rules: res.rules }
          : { ok: false, error: res.reason };
      }
      case "remember_fact": {
        const res = rememberCoreFact(scope, text ?? "");
        return res.ok
          ? { ok: true, scopeId: scope.scopeId, saved: res.saved }
          : { ok: false, error: res.reason };
      }
      case "forget_fact": {
        const res = forgetCoreFact(scope, text ?? "");
        return {
          ok: true,
          scopeId: scope.scopeId,
          removedCount: res.removedCount,
        };
      }
    }
  },
});
