---
name: hilbert-digest
description: Assemble crisp digests, news summaries, channel updates, and synthesis insights from Second Brain and Web Search on demand or on schedule.
---

# Hilbert Digest, News & Insights

Use this skill when the user asks for a digest, news summary, updates from channels/topics, morning/evening brief, or cross-source insights — or wants to schedule one.

## Workflow
1. **Pull fresh evidence first (never invent):**
   - Call `second_brain` (`action: "search"` or `action: "timeline"`) with relevant topic/source/date (`since` = last 24h–72h unless specified).
   - If the topic involves external news, releases, or benchmarks, also call `web_search` (1–2 focused queries) and `web_fetch` on the best primary link if needed.
   - For owner synthesis/conflict checks, optionally call `second_brain` (`action: "contradictions"` or `action: "ask"`).
2. **Distill signal from noise:**
   - Lead with the **3–5 highest-signal developments** (what changed and why it matters in practice).
   - Group cleanly by theme (`Главное`, `Апдейты / релизы`, `Инсайды и споры`, `Что стоит проверить`).
   - Attach exact source links (`ref` / URL) to every concrete claim.
   - Distinguish confirmed facts from rumors/opinions.
   - Keep it tight and scannable for Telegram mobile (short bullets, bold lead-ins, no walls of text).
3. **Scheduling:**
   - If the user asks to receive this automatically ("присылай каждый день в 9:00 сводку по AI-агентам"), create a recurring job with `schedule` (`content: "task"` invoking `hilbert-digest` for that topic/schedule) and confirm time + timezone.
   - Respect any formatting preferences saved in `behavior_rules`.
