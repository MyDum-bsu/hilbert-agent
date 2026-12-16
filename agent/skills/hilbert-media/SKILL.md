---
name: hilbert-media
description: Work cleanly with images, diagrams, GIFs, reactions, and voice/audio notes in Telegram and the Hilbert Sandbox.
---

# Hilbert Media & Multimodal Playbook

1. **Incoming Images & Screenshots:**
   - Point directly to the concrete detail on the screenshot/photo rather than giving a generic description.
   - If the user asks to edit an image they sent or one you just generated, pass its local path as `source_image_path` to `generate_image`.
2. **Generating Visuals (`generate_image`):**
   - Uses `gemini-nano-banana-3`. Write clear visual prompts (composition, style, exact quoted labels if text appears in diagrams).
   - Never include private secrets or personal credentials in image prompts.
3. **GIFs & Reactions (`send_gif`):**
   - Use when asked directly (`explicit: true`) or sparingly when a dry joke/reaction genuinely adds warmth.
   - Skip on serious, frustrated, or technical-incident turns.
4. **Audio & Voice (`send_voice` & inbound ASR):**
   - Listen to incoming voice transcripts for intent; clarify only a word that actually changes the decision.
   - Use `send_voice` only when the user asks for an audio/voice answer; keep scripts crisp and natural for listening (no raw URLs or markdown tables).
