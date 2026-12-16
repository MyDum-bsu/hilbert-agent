import { defineDynamic, defineInstructions } from "eve/instructions";
import { readBehaviorRulesMarkdown } from "../lib/hilbert-behavior.ts";
import { isNonOwnerAuth, resolveScopeFromAuth } from "../lib/hilbert-scope.ts";
import { ownerRulesDir, ownerRulesMarkdown } from "../lib/owner-rules.ts";

export { ownerRulesMarkdown } from "../lib/owner-rules.ts";

// Dynamic always-on behavior rules re-read every turn without restart:
// - Owner: reads all markdown files in data/custom/agent/instructions/ (including hilbert-rules.md).
// - Guest DM / Group: reads strictly that scope's isolated behavior.md.
export default defineDynamic({
  events: {
    "turn.started": (_event, ctx) => {
      if (isNonOwnerAuth(ctx.session.auth)) {
        const scope = resolveScopeFromAuth(ctx.session.auth);
        return defineInstructions({ markdown: readBehaviorRulesMarkdown(scope) });
      }
      return defineInstructions({ markdown: ownerRulesMarkdown(ownerRulesDir()) });
    },
  },
});
