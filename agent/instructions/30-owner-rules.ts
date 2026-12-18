import { sha256Buffer } from "../lib/safe-fs.ts";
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
      const guest = isNonOwnerAuth(ctx.session.auth);
      const text = guest
        ? readBehaviorRulesMarkdown(resolveScopeFromAuth(ctx.session.auth))
        : ownerRulesMarkdown(ownerRulesDir());
      if (
        !guest &&
        process.env.HILBERT_ENABLED !== "1" &&
        process.env.HILBERT_SANDBOX_SCOPED_AUTH !== "1"
      )
        return defineInstructions({ markdown: text });
      return defineInstructions({
        markdown: `<Rules version="${sha256Buffer(text)}">\n${text || "(none — all previous behavior rules have been removed)"}\n</Rules>`,
      });
    },
  },
});
