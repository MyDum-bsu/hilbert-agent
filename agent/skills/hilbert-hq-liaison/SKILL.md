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
3. **Require the authenticated owner's confirmation in a private chat.**
   - Show the target, selected route, title, and a 2–3 line summary from the draft preview. Never approve a draft yourself or dispatch it directly.
   - In Hilbert Sandbox (`HQ_DRY_RUN=1`), the server renders the confirmation buttons. Omit Telegram markup. Confirmation runs a safe local simulation (`dry_run_sent`) and sends nothing to production df3 or BB. Describe the result as a simulation.
   - In live Telegram, include the exact `telegram_buttons` markup from `prepare_brief`. Only the owner's confirmation click triggers real server-side delivery to the selected df3 queue, BB thread, or both.
   - If the owner replies in text asking to cancel the draft, call `hq_liaison(action="cancel_brief", draft_token=...)`.
