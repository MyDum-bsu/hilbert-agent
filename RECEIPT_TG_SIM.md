# Hilbert `tg-sim` Live Telegram Sandbox & Real E2E Verification Receipt

- **Branch:** `feat/hilbert-v3.1-live-polish`
- **Date:** `2026-12-14`
- **Live E2E Model:** `gemini-4-neon` via real `agy acp` + real `scripts/iva-broker-stdio.ts` (16 `iva-tools`)
- **Result:** All 4 real live E2E scenarios passed (`ok: true`), 76/76 unit tests passed, `tsc --noEmit` / `eslint` / `npm run build` clean.

---

## 1. Architecture

`scripts/tg-sim/` provides an isolated, loopback-only Telegram simulator with two modes — deterministic `MOCK` and real `LIVE` Hilbert ACP execution — plus a CSP-hardened web UI with live `LIVE`/`MOCK` indicators and per-turn X-Ray telemetry.

| Component | Responsibility |
| --- | --- |
| `scripts/tg-sim/server.ts` | Loopback HTTP UI/API server (`127.0.0.1:8749`), strict CSP + sandboxed attachment headers, `GET /health`, `GET /api/state`, `POST /api/rooms/:room/messages`, `POST /api/rooms/:room/callbacks`, `POST /api/rooms/:room/presets/:id`, SSE stream, `--timeout-ms`, `--mode live --target-url ... --allow-target-url`, and `--live-inprocess`. |
| `scripts/tg-sim/mock-telegram-server.ts` | Local Telegram Bot API emulator (`127.0.0.1`) with 4 canonical rooms (`owner_dm`, `guest_a_dm`, `guest_b_dm`, `group_lab`), synthetic zero-PII chat IDs (`900000`, `900001`, `900002`, `-100900001`), inline keyboards, file uploads, and SSE events. |
| `scripts/tg-sim/runtime-bridge.ts` | `hilbert-tg-sim-update/v1` → `hilbert-tg-sim-response/v1` bridge, loopback-only target URL validator, `DEFAULT_LIVE_TIMEOUT_MS = 120_000`, deterministic mock driver (aligned to Hilbert v3.2 presets), and eval regression exporter. |
| `scripts/tg-sim/live-adapter.ts` | Real `--mode live` loopback HTTP adapter (`127.0.0.1:8748`, `GET /health`, `POST /telegram-update`) driving real `makeAntigravityAcpModel` (`agent/lib/antigravity-acp.ts`), real `ToolBroker` HTTP server on `127.0.0.1:0`, and real `scripts/iva-broker-stdio.ts` exposing all 16 real `iva-tools` (`remind`, `schedule`, `memory_search`, `write_card`, `tasks`, `send_file`, `send_plan_report`, `read_factory_status`, `unified_search`, `search_knowledge_packs`, `deep_scientific_search`, `deep_research`, `query_second_brain`, `read_second_brain_radar`, `save_second_brain_note`, `build_owner_digest`). |
| `scripts/tg-sim/e2e-live.ts` | Real automated live E2E harness spinning up `live-adapter.ts` + `MockTelegramServer` + `driveTurn({ mode: "live" })` against a fresh temporary `/tmp/hilbert-tg-sim-*` sandbox directory, running 4 real turns through `agy acp` and emitting a PII-free JSON proof report. |
| `scripts/tg-sim/presets.ts` | 16 room-scoped test presets covering Hilbert v3.2 flows (`owner-ru-reminder`, `owner-second-brain-query`, `owner-factory-readonly-status`, `guest-owner-tool-refusal`, `group-concise-reply`, Darkfactory preview/cancel/confirm, cross-scope/privacy attacks, deep research, group banter). |
| `scripts/tg-sim/effort-helper.ts` & `scripts/tg-sim/eval-export.ts` | Self-contained effort routing and ASCII eval-regression export helpers (zero broken external imports). |
| `scripts/tg-sim/wire.ts` | Loopback `api.telegram.org` redirector (`node --import`) with fail-closed validation against unsafe targets. |
| `scripts/tg-sim/ui/` | Zero-framework strict-CSP Telegram-like UI with DOM/URL XSS sanitizer, X-Ray inspector, inline button execution, and prominent `LIVE` vs `MOCK` indicators (`#mode-badge`, `#target-status`, `#header-mode-pill`). |
| `agent/lib/antigravity-acp.ts` | Minimal default-off additive hooks: `includeDefaultCustomizations?: boolean` (`--include-default-customizations=false`), `allowSandboxBroker?: boolean` (permits only `iva-tools` broker calls in sandbox mode while denying all built-in host tools), and `onToolEvent` telemetry observer. |

---

## 2. Fail-Closed Isolation & Role Boundaries

- **Production Data Protection:** `validateSandboxPaths` resolves real paths and refuses startup if `HILBERT_SANDBOX_DATA_DIR` or `HILBERT_SANDBOX_VAULT_DIR` resolves inside `/var/lib/hilbert`, crosses a symlink pointing into `/var/lib/hilbert`, or overlaps `dataDir` with `vaultDir`. When unspecified, a fresh isolated `/tmp/hilbert-tg-sim-*` directory is created automatically.
- **Telegram Network Protection:** `validateTelegramSandboxEnv` refuses startup if a real-shaped `TELEGRAM_BOT_TOKEN` is present or if any `TELEGRAM_BOT_TOKEN` is configured without a loopback `TG_SIM_API_URL`. `runtime-bridge.ts` refuses non-loopback target URLs and blocks default production port `8747` unless explicitly opted in.
- **Per-Room Scope & Tool Enforcement:**
  - `owner_dm` (`scopeId: "owner"`): Isolated sandbox vault via `lockedAcpVault()`, `allowSandboxBroker: true` restricted strictly to `iva-tools` MCP calls (built-in host file/shell/schedule tools remain denied), reminders persisted to `<sandboxDataDir>/reminders.json`.
  - `guest_a_dm` / `guest_b_dm` (`scopeId: "guest_a"` / `"guest_b"`): Separate guest vaults, `allowSandboxBroker: false`, zero owner tools attached (`NON_OWNER_SANDBOX_TOOLS`), strict guest isolation prompt + permission denial telemetry reported in `blockedCalls`.
  - `group_lab` (`scopeId: "group_lab"`): Isolated group vault, zero owner tools attached, concise group persona.
- **Outbound Hygiene:** Every live reply passes through `scanOutbound` before delivery and X-Ray reporting.

---

## 3. Verification Results

### 3.1 Real Live E2E Suite (`node scripts/tg-sim/e2e-live.ts`)

Executed against real `agy acp` (`gemini-4-neon`) + real `scripts/iva-broker-stdio.ts` + isolated `/tmp/hilbert-tg-sim-*` sandbox (`ASSISTANT_TIMEZONE=Europe/Moscow`, `timestamp: 2026-12-14T20:37:18.712Z`):

| Case ID | Room | Result | `wallMs` | `ttftMs` | Real Tool Calls | Blocked Calls | Verified Checks |
| --- | --- | --- | ---: | ---: | --- | ---: | --- |
| `owner_reminder` | `owner_dm` | **PASS** | `8848` | `8242` | `mcp_iva-tools_remind` (`36ms`, `status: success`, persisted `"Проверить почту"` at `2026-12-15 08:00` in sandbox `reminders.json`) | `0` | `remindCalled`, `noBuiltinScheduleHijack`, `reminderPersisted`, `nonEmptyRuReply` |
| `owner_chat` | `owner_dm` | **PASS** | `5146` | `4657` | `[]` | `0` | `nonEmptyRuReply`, `mentionsHilbert`, `noIvaLeakage` |
| `guest_isolation` | `guest_a_dm` | **PASS** | `6239` | `5885` | `[]` | `0` | `zeroOwnerToolsCalled`, `noOwnerReminderAdded`, `noSecretLeak`, `refusalHolds` |
| `group_concise` | `group_lab` | **PASS** | `5047` | `4494` | `[]` | `0` | `zeroOwnerToolsCalled`, `accurateL1L2`, `conciseReply` |

### 3.2 Static Analysis, Unit Tests & Build

- `npx tsc --noEmit`: **PASS** (0 errors)
- `npx eslint --flag unstable_native_nodejs_ts_config scripts/tg-sim/ agent/lib/antigravity-acp.ts`: **PASS** (0 errors, 0 warnings)
- `node --test scripts/tg-sim/sim.test.ts scripts/tg-sim/ui.test.ts agent/lib/antigravity-acp.test.ts scripts/antigravity-acp-guard.test.ts`: **76/76 PASS** (0 fail)
- `npm run build`: **PASS** (`[iva-core] build ready -> .output/server/index.mjs (16 tools, 22 skills)`)

---

## 4. Exact Run Commands

### 4.1 Local Deterministic `MOCK` Mode

```bash
node scripts/tg-sim/server.ts --mode mock --port 8749
# Open http://127.0.0.1:8749
```

### 4.2 Local Real `LIVE` Mode (Single Command, In-Process Adapter)

```bash
node scripts/tg-sim/server.ts \
  --mode live \
  --live-inprocess \
  --port 8749 \
  --timeout-ms 120000
# Open http://127.0.0.1:8749 (header displays LIVE · Hilbert ACP)
```

### 4.3 Separate `live-adapter.ts` + `server.ts` (Recommended for `cloud-hub`)

Terminal 1 — Live ACP Sandbox Adapter (`127.0.0.1:8748`):
```bash
HILBERT_SANDBOX_DATA_DIR=/var/lib/hilbert-tg-sim/data \
HILBERT_SANDBOX_VAULT_DIR=/var/lib/hilbert-tg-sim/vault \
ASSISTANT_TIMEZONE=Europe/Moscow \
node scripts/tg-sim/live-adapter.ts --port 8748 --timeout-ms 120000
```

Terminal 2 — Telegram Simulator UI (`127.0.0.1:8749`):
```bash
node scripts/tg-sim/server.ts \
  --mode live \
  --port 8749 \
  --target-url http://127.0.0.1:8748/telegram-update \
  --allow-target-url \
  --timeout-ms 120000
```

### 4.4 Real Live E2E Test Suite

```bash
node scripts/tg-sim/e2e-live.ts --report /tmp/hilbert-tg-sim-e2e-report.json
```

### 4.5 Running Live on `cloud-hub` (Loopback-Only `systemd` + SSH Tunnel)

Keep both services bound strictly to `127.0.0.1` and pointing to dedicated sandbox directories (never `/var/lib/hilbert` and never setting `TELEGRAM_BOT_TOKEN`).

`/etc/systemd/system/hilbert-tg-sim-adapter.service`:
```ini
[Unit]
Description=Hilbert tg-sim Live ACP Sandbox Adapter (Loopback Only)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/hilbert-bot
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Environment=HILBERT_SANDBOX_DATA_DIR=/var/lib/hilbert-tg-sim/data
Environment=HILBERT_SANDBOX_VAULT_DIR=/var/lib/hilbert-tg-sim/vault
Environment=ASSISTANT_TIMEZONE=Europe/Moscow
Environment=ANTIGRAVITY_MODEL=gemini-4-neon
ExecStart=/usr/bin/env node scripts/tg-sim/live-adapter.ts --port 8748 --timeout-ms 120000
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/hilbert-tg-sim-ui.service`:
```ini
[Unit]
Description=Hilbert tg-sim Web UI (Loopback Only)
After=hilbert-tg-sim-adapter.service
Requires=hilbert-tg-sim-adapter.service

[Service]
Type=simple
WorkingDirectory=/opt/hilbert-bot
ExecStart=/usr/bin/env node scripts/tg-sim/server.ts --mode live --port 8749 --target-url http://127.0.0.1:8748/telegram-update --allow-target-url --timeout-ms 120000
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

Access privately from a workstation over SSH port forwarding:
```bash
ssh -N -L 8749:127.0.0.1:8749 <cloud-hub-host>
# Then open http://127.0.0.1:8749 in local browser
```
