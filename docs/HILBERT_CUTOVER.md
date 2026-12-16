# Hilbert 0.1.0 ("Lean Iva") — Architecture & Operations Runbook

> **Branch:** `feat/hilbert-0.1-lean` (clean rebuild on `smixs/iva-agent 0.5.17 @ 84e3dd3e`)  
> **Footprint:** Modular lean delta over upstream Iva + pure Go `services/hq-relay` + native Rust Tauri v2 `apps/hilbert-sandbox`.

---

## 1. Key Capabilities

1. **Multi-User & Group Isolation (`agent/lib/hilbert-scope.ts`)**
   - `OWNER_USER_ID` (or first ID in `TELEGRAM_ALLOWED_USER_IDS`) gets full Iva + Hilbert capabilities.
   - `HILBERT_GUEST_USER_IDS` / extra `TELEGRAM_ALLOWED_USER_IDS` / dynamic `data/hilbert-access.json` get isolated `scopes/dm-<userId>/` vaults and strictly scoped safe tools (`behavior_rules`, `second_brain` shared-only, `web_search`, `web_fetch`, `send_gif`).
   - `TELEGRAM_ALLOWED_GROUP_IDS` get isolated `scopes/group-<chatId>/` vaults, passive rolling context buffer (last 20 messages), natural Russian/English name triggers (`Гильберт` / `Hilbert`), and an anti-bot-loop cap (max 3 consecutive bot replies).
   - Non-owner turns run `antigravity-acp` with `ANTIGRAVITY_PERMISSIONS=sandbox` and `ASSISTANT_VAULT_DIR=<scopedVault>`, never write to owner `daily/` logs, and never receive owner `CORE.md`, `PERSONA.md`, open failures, or helper outcomes.

2. **Osinara-Style Live Behavior Rules & Memory (`agent/lib/hilbert-behavior.ts`, `agent/tools/behavior_rules.ts`)**
   - Separate always-on behavioral/style rules file (`rules.md` for owner; `behavior.md` per guest/group) re-read on every turn without restart.
   - Conflict & injection guard rejects rules attempting to override core safety/scope boundaries or leak secrets.
   - Standing factual memory (`CORE.md`) editable per scope via `behavior_rules(action="remember_fact" | "forget_fact")`.

3. **Direct Second Brain MCP & Resilient Web Search (`agent/connections/second-brain.ts`, `agent/tools/second_brain.ts`, `agent/tools/web_search.ts`)**
   - Direct Streamable HTTP (`SECOND_BRAIN_MCP_URL` + `SECOND_BRAIN_MCP_TOKEN`/`_FILE`) or local stdio (`SECOND_BRAIN_MCP_COMMAND` → `sb-mcp.mjs`), auto-negotiating allowed `project` enum with 12s timeout and explicit diagnostic errors (zero silent unavailability).
   - `web_search` supports `tavily`, `brave`, `gemini` (`gemini-4-hydrogen` / `gemini-4-neon` Google Search grounding), `exa`, and `parallel` with auto-selection and automatic fallback across configured API keys.
   - Quiet Ops Alerts (`agent/lib/ops-alerts.ts`): transition-based only, ≥6h cooldown, mute window, optional dedicated `HILBERT_OPS_CHAT_ID`.

4. **Rich Media & Skills (`agent/tools/generate_image.ts`, `send_gif.ts`, `send_voice.ts`, `agent/transcribe.ts`)**
   - Inbound vision (`agent/vision.ts`) and audio transcription (`LOCAL_ASR_URL` GigaAM/Whisper → `DEEPGRAM_API_KEY` → `GEMINI_API_KEY` fallback).
   - Outbound `generate_image` (`gemini-nano-banana-3`), `send_gif` (Klipy / Tenor / Giphy + reaction fallback), and `send_voice` (`LOCAL_TTS_URL` / OpenAI TTS).
   - Skills: `hilbert-digest`, `hilbert-memory-style`, `hilbert-media`, `hilbert-hq-liaison` + all 22 upstream Iva skills.

5. **Go HQ Coordination Center (`services/hq-relay/`) & CTO Liaison (`agent/tools/hq_liaison.ts`)**
   - Pure Go single binary (`~/.local/bin/hilbert-hq-relay`, ~11 MB, loopback `127.0.0.1:18742`, Bearer auth).
   - Server-side confirmation gate: LLM calls `prepare_brief` and emits inline buttons (`hq:send:<token>` / `hq:cancel:<token>`); dispatch executes strictly outside the LLM turn when the authenticated owner taps Confirm in private Telegram DM (`scripts/poller/control.ts`) or Desktop Sandbox (`scripts/sandbox/server.ts`).
   - Bridges confirmed briefs to **both** live `df3-hilbert-bridge` (`127.0.0.1:18741`, `/api/hilbert-handoff`) **and** pinned BB threads (`bb thread tell <threadId>`) for CTO (`thr_4dtdqz6ft8`) and all `D-132` Team Leads, with atomic idempotency and partial-failure single-channel retry.

6. **Tauri v2 Desktop Sandbox (`apps/hilbert-sandbox/` + `scripts/sandbox/server.ts`)**
   - Loopback sandbox server (`127.0.0.1:8749`) with Owner DM, Guests, Group chat, custom room creation, media attachments, live X-Ray inspector, live Rules & `CORE.md` editor, and 7 built-in regression scenarios.
   - Native frameless Tauri v2 desktop app (`.deb` / `.AppImage`) built on `cloud-worker`.

---

## 2. Running Locally / On `cloud-worker`

### Start HQ Coordination Center (`hq-relay`)
```bash
(cd services/hq-relay && go build -o ~/.local/bin/hilbert-hq-relay .)
HQ_RELAY_TOKEN="<32-byte-secret>" ~/.local/bin/hilbert-hq-relay \
  --addr 127.0.0.1:18742 \
  --df3-url http://127.0.0.1:18741 \
  --df3-token-file ~/.config/df3/bridge.token
```

### Build Verified Linux `.deb` Desktop Sandbox
```bash
bash apps/hilbert-sandbox/src-tauri/package-linux.sh
```

### Start Desktop Sandbox Backend + UI
```bash
node scripts/sandbox/server.ts --port 8749 --mode mock
# Open http://127.0.0.1:8749 OR launch the Hilbert Sandbox desktop app (.deb / .AppImage)
```

---

## 3. Cutover Checklist for `cloud-hub:/opt/hilbert-bot`

1. Keep `cloud-worker` as build host (never run `npm test`, `cargo`, or `go test` on 4 GiB `cloud-hub`).
2. Ensure `/etc/hilbert/bot.env` includes:
   - `OWNER_USER_ID`, `TELEGRAM_ALLOWED_USER_IDS`, `TELEGRAM_ALLOWED_GROUP_IDS`
   - `SECOND_BRAIN_MCP_URL` + `SECOND_BRAIN_MCP_TOKEN_FILE` (or local `SECOND_BRAIN_MCP_COMMAND`)
   - `GEMINI_API_KEY` (and/or `BRAVE_API_KEY` / `TAVILY_API_KEY`) for `web_search` + `generate_image`
   - `HQ_RELAY_URL=http://127.0.0.1:18742` + `HQ_RELAY_TOKEN_FILE` (forwarded via `df3-bridge-tunnel` to `cloud-worker:18742`)
   - Optional: `LOCAL_ASR_URL`, `KLIPY_API_KEY` / `TENOR_API_KEY`, `HILBERT_OPS_CHAT_ID`
3. Deploy built release artifact to `/opt/hilbert-bot`, restart `hilbert` + `hilbert-poll`, and verify E2E:
   - Owner DM: Second Brain query («Паша Злой») returns real hits.
   - Owner DM: «Запомни правило: ...» updates `hilbert-rules.md` and applies immediately on next turn.
   - Guest DM / Group: strict zero-leak isolation confirmed.
   - Owner DM: «Закинь CTO задачу: ...» displays confirmation card and delivers to `hq-relay` → `df3` + BB.
