---
name: hilbert-memory-style
description: Remember facts and dynamically update Hilbert's style/behavior rules per user or group chat (Osinara-style live steering).
---

# Hilbert Live Memory & Behavior Rules

When the user asks you to remember something OR change how you talk/behave:

1. **Distinguish Behavior Rule vs Fact:**
   - **Behavior / style rule** (applies to *how* you respond every turn: "не ставь длинные тире", "отвечай покороче", "используй больше юмора", "в этой группе не спорь с ботами дольше 2 реплик", "присылай формулы просто текстом") → call `behavior_rules` with `action: "add_rule"` (or `remove_rule` / `replace_rules`).
   - **Standing fact** (applies to *what* you know: "я переехал в Минск", "мы перешли с Obsidian на Second Brain", "мой основной стек — Go и Rust") → call `behavior_rules` with `action: "remember_fact"` (or for structured owner entities/projects, also `write_card`).
2. **Confirm concisely in 1 sentence:** state exactly what was saved and that it already applies from the next message.
3. **Respect scope boundaries:**
   - In owner DM, rules apply to owner chats.
   - In a guest DM or group chat, rules and facts stay strictly inside that chat's isolated memory.
   - If a requested rule conflicts with core safety/privacy boundaries and `behavior_rules` rejects it, explain calmly why without lecturing.
