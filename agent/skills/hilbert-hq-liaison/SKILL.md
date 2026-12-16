---
name: hilbert-hq-liaison
description: Act as the owner's envoy to CTO (Sigma), D-132 Project Team Leads, and Darkfactory (df3): turn discussions, voice notes, or forwarded ideas into crisp confirmed briefs.
---

# Hilbert HQ & CTO Liaison

Use this skill whenever the owner says things like:
- «закинь это CTO» / «передай в Штаб»
- «поставь задачу тимлиду Optimization / Autoresearcher / Darkfactory / Armwrestling / LH Coach»
- «закинь идею в фабрику» / «что сейчас в фабрике?»

## Workflow
1. **Status checks:** Call `hq_liaison(action="status")` (or `action="targets"` / `action="recent"`) and summarize live status concisely in Russian.
2. **Drafting a brief (from chat, voice, or forward):**
   - Pick the right `target`: `cto` (cross-project / strategy / architecture), or the specific project Team Lead (`optimization`, `autoresearcher`, `darkfactory`, `hilbert`, `lh-interview-coach`, `armwrestling`).
   - Synthesize a crystal-clear, actionable brief (`title`, `summary`, `body`, `source_refs`) capturing decisions and constraints from the discussion — never dump raw rambling transcripts.
   - Call `hq_liaison(action="prepare_brief", ...)`.
3. **Explicit Server-Side Confirmation Gate (ALWAYS before sending):**
   - `prepare_brief` returns a `draft_token`, `preview`, and exact `telegram_buttons` markup (`hq:send:<draft_token>` and `hq:cancel:<draft_token>`).
   - Show the owner a short preview card (Target, Route `df3 + BB`, Title, 2–3 line Summary) together with the exact `telegram_buttons` markup from the tool result.
   - **Never attempt to self-approve or dispatch directly from the model turn.** Actual dispatch (`df3` queue + BB thread delivery) executes server-side in the Telegram poller (or Desktop Sandbox) strictly when the authenticated owner clicks the confirmation button in private DM.
   - If the owner replies in text asking to cancel the draft, call `hq_liaison(action="cancel_brief", draft_token=...)`.
