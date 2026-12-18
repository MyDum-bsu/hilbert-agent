# Hilbert `0.3.1` — Guest Skill Allowlist, Per-Guest Daily Rate Limit & Owner Chat Access Control (Rev 1)

- **Branch:** `feat/hilbert-0.3.1-guest-hardening` (base: `feat/hilbert-0.3-lean-cleanup @ feccdba0`)
- **Methodology:** `D-133` 6-stage SDLC + `ilkruglov/developing-ai-agents-skill`
- **Owner Decisions (`thr_dgt5jb23y6`, `2026-12-18`):**
  1. Harden guest DM safety before opening `@hilbert_ai_bot` to friends/guests: per-guest daily message rate limit (`30`/day default), strict guest `load_skill` allowlist, and owner-only access management directly from owner DM without editing `.env` or restarting services.
  2. Keep guest `second_brain` read-only `action="search"` strictly scoped to `project="shared"` (unchanged from `0.3.0`).

---

## 1. Goals & Non-Goals

### Goals
1. **Guest & Group Skill Allowlist (`allowsSkill`):**
   - Non-owner turns (`guest_dm`, `group`) MUST NOT see internal/owner skills (`hilbert-hq-liaison`, `scheduling`, `self-map`, `telegram-userbot`, `make-plugin`, `agent-browser`, `google-workspace`, `report-problem`, `update-recovery`, `brief`, `goal`, `watch`, `helper`, `insight`, `background-check`, etc.) either in the `## Available skills` system-prompt catalog OR via `load_skill`.
   - Allow strictly 4 guest-safe skills (`GUEST_ALLOWED_SKILLS`): `hilbert-memory-style`, `hilbert-media`, `web-research`, `security-defense`.
   - Owner turns retain full access to all static and custom skills without regressions.
2. **Per-Guest Daily Rate Limit (Zero-LLM Rejection, Restart-Safe):**
   - Limit `guest_dm` inbound turns to `DEFAULT_GUEST_DAILY_LIMIT = 30` messages per owner-timezone calendar day (`YYYY-MM-DD` via `ownerTimeZone()`), configurable via `HILBERT_GUEST_DAILY_LIMIT` env (`1..10000`) and overridable per-guest or globally inside `data/hilbert-access.json`.
   - Enforce in `agent/lib/telegram-inbound.ts` strictly for `hilbertScope.role === "guest_dm"` (`peerOrigin === null`), AFTER `zeroLlmBypass` (so free acks like «спасибо» and `/rules` do not burn quota) and AFTER empty/unreadable check (`nothingReadable`), and strictly BEFORE media download/ASR/vision and BEFORE starting an LLM turn.
   - On limit exceeded: send a polite localized notice (`Достигнут дневной лимит сообщений (30/30). Лимит обновится завтра в 00:00.` / `Daily message limit reached (30/30). Your quota resets tomorrow at 00:00.`) and drop the turn (`return null`, `0` LLM/vision/ASR calls).
   - Store counters outside guest scope vaults in `join(resolvedDataRoot(env), "hilbert-guest-limits.json")` (`mode: 0o600`, atomic locked read-modify-write via `acquireLock` / `saveJsonAtomic` / `releaseLock`). Never rate-limit `owner` or `group` turns with this DM quota.
3. **Owner-Only Chat Access Management (`manage_access` Tool, Zero-Restart Live Effect):**
   - Add owner-only tool `agent/tools/manage_access.ts` (`list`, `grant_guest`, `revoke_guest`, `set_guest_limit`, `grant_group`, `revoke_group`) backed by locked atomic writes to `data/hilbert-access.json` (`mode: 0o600`).
   - Because `scripts/poller/inbox.ts` (`resolveTelegramAccess`) and `agent/lib/telegram-inbound.ts` already read `data/hilbert-access.json` dynamically on every message, granting/revoking guests or groups takes effect immediately in both `hilbert-prod` and `hilbert-prod-poll` without editing `hilbert.env` or restarting services.
   - Fail closed on every non-owner, group, or Sandbox caller (excluded from `GUEST_DM_ALLOWED_TOOLS`, `GROUP_ALLOWED_TOOLS`, `SANDBOX_OWNER_ALLOWED_TOOLS`, AND explicitly checked inside `execute()`). Forbid granting/revoking `OWNER_USER_ID`, validate strict ID regexes, and explicitly report `stillAllowedByEnv: true` if a revoked guest/group is still present in env vars.

### Non-Goals
- Do NOT change guest `second_brain` `project="shared"` policy or `GUEST_DM_ALLOWED_TOOLS` 8-tool list.
- Do NOT add public self-registration, invite links, or payment/billing flows.
- Do NOT modify `hilbert-backup.sh` exclusions (`hilbert-access.json` and `hilbert-guest-limits.json` contain zero secrets and are safely covered by daily `data/` backups).

---

## 2. Detailed Contracts

### 2.1 Skill Allowlist (`T1`)
- **`packages/iva-core/src/types.ts`:**
  - Add optional predicate to `AgentConfig`:
    ```ts
    readonly allowsSkill?: (
      skillName: string,
      auth: SessionAuthContext | null,
      channelKind: string,
    ) => boolean;
    ```
- **`agent/lib/hilbert-scope.ts`:**
  - Export `GUEST_ALLOWED_SKILLS: ReadonlySet<string> = new Set(["hilbert-memory-style", "hilbert-media", "web-research", "security-defense"])`.
  - Export `isSkillAllowedForHilbertScope(skillName: string, auth: SessionAuthContext | null, channelKind: string): boolean`:
    - Mirror `isToolAllowedForHilbertScope` auth/scope semantics:
      - If `isNonOwnerAuth(auth)` → return `GUEST_ALLOWED_SKILLS.has(skillName)`.
      - Read `role = readAttr(principal, "hilbert_role")`; if `!role && process.env.HILBERT_SANDBOX_SCOPED_AUTH === "1"` → return `false` (fail-closed unscoped sandbox).
      - If `!role || role === "owner"` → return `true`.
      - Otherwise → return `GUEST_ALLOWED_SKILLS.has(skillName)`.
- **`agent/agent.ts`:**
  - Pass `allowsSkill: isSkillAllowedForHilbertScope` into `defineAgent(...)`.
- **`packages/iva-core/src/server.ts`:**
  - Immediately after resolving `app.staticSkills` and `app.dynamicSkills` (lines ~1136–1148), BEFORE `filter.leaks(...)`, BEFORE building `## Available skills`, and BEFORE `broker.issueGrant({ ..., skills })`:
    ```ts
    if (app.agentConfig.allowsSkill) {
      for (const name of [...skills.keys()]) {
        if (!app.agentConfig.allowsSkill(name, record.auth, record.channelKind)) {
          skills.delete(name);
        }
      }
    }
    ```
  - Because `broker.issueGrant` receives the already-filtered `skills` map, `load_skill` rejects any non-allowed skill with `Skill "<name>" not found` and `availableSkills` lists strictly the 4 guest-allowed skills.
- **Tests:** `agent/lib/hilbert-scope.test.ts` and `packages/iva-core/src/server-scope-isolation.test.ts` verifying:
  - Guest DM & Group system prompts contain only the 4 allowed skills (and zero occurrences of `hilbert-hq-liaison`, `scheduling`, `self-map`, `telegram-userbot`, `make-plugin`).
  - Guest/Group `load_skill({ name: "hilbert-hq-liaison" })` fails with `availableSkills` equal to the sorted 4 allowed skills.
  - Owner DM can still load `hilbert-hq-liaison` and all static/custom skills.
  - Unscoped request under `HILBERT_SANDBOX_SCOPED_AUTH=1` fails closed (`false`).

### 2.2 Per-Guest Daily Rate Limit & Locked Registry (`T2`)
- **Registry schema extension (`agent/lib/hilbert-scope.ts`):**
  - Extend `AccessRegistry` (backward-compatible with existing `version: 1` files):
    ```ts
    export interface GuestAccessEntry {
      readonly label?: string;
      readonly addedAt: string;
      readonly dailyLimit?: number;
    }
    export interface AccessRegistry {
      readonly version: 1;
      readonly defaultGuestDailyLimit?: number;
      readonly guests: Record<string, GuestAccessEntry>;
      readonly groups: Record<string, { readonly title?: string; readonly addedAt: string }>;
    }
    ```
  - Export `DEFAULT_GUEST_DAILY_LIMIT = 30`, `MAX_GUEST_DAILY_LIMIT = 10_000`, `parseGuestDailyLimit(raw: unknown): number | null` (accepts integer `1..10000`).
  - Export `resolveGuestDailyLimit(userId: string, env = process.env): number` with precedence:
    1. Valid `reg.guests[userId]?.dailyLimit`
    2. Valid `reg.defaultGuestDailyLimit`
    3. Valid `parseGuestDailyLimit(env.HILBERT_GUEST_DAILY_LIMIT)`
    4. `DEFAULT_GUEST_DAILY_LIMIT` (`30`)
  - Export `mutateAccessRegistry(mutator: (current: AccessRegistry) => AccessRegistry, env = process.env): Promise<AccessRegistry>` using `acquireLock(registryPath(env) + ".lock")` + `loadJsonStrict` (or safe read/parse handling corrupt files safely) + `saveJsonAtomic(file, next, { mode: 0o600 })` + `finally { releaseLock(...) }`.
  - Keep existing sync helpers (`grantGuestAccess`, `revokeGuestAccess`, `grantGroupAccess`, `revokeGroupAccess`, `replaceSandboxAcl`) working for existing unit tests & Sandbox ACL; ensure `writeAccessRegistry` enforces `0o600` (existing `safeWriteFileAtomic` already writes `0o600` under `safe-fs.ts`).
- **Rate limiter module (`agent/lib/guest-rate-limit.ts` — new):**
  - File path: `join(resolvedDataRoot(env), "hilbert-guest-limits.json")`, lock path: `<file>.lock`.
  - Schema: `{ version: 1, counters: Record<string, { day: string; count: number; updatedAt: string }> }`.
  - Day computation: `localDayKey(nowMs: number, env = process.env): string` using `formatZoned(nowMs, ownerTimeZone(env)).slice(0, 10)` (`YYYY-MM-DD`).
  - Export `readGuestUsageToday(userId: string, env = process.env, nowMs = Date.now()): Promise<{ day: string; used: number; limit: number; remaining: number }>`.
  - Export `consumeGuestQuota(userId: string, env = process.env, nowMs = Date.now()): Promise<{ allowed: boolean; day: string; used: number; limit: number; remaining: number }>`:
    - Runs under `acquireLock` / `releaseLock`.
    - Loads `hilbert-guest-limits.json` via `loadJsonStrict`.
    - Computes `day = localDayKey(nowMs, env)` and `limit = resolveGuestDailyLimit(userId, env)`.
    - Reads `used = entry?.day === day && Number.isSafeInteger(entry.count) && entry.count >= 0 ? entry.count : 0`.
    - If `used >= limit` → does NOT increment; returns `{ allowed: false, day, used, limit, remaining: 0 }`.
    - Otherwise increments `used + 1`, prunes stale entries whose `day` is older than 7 days, writes atomically (`mode: 0o600`), returns `{ allowed: true, day, used: used + 1, limit, remaining: Math.max(0, limit - used - 1) }`.
    - If `hilbert-guest-limits.json` is corrupt JSON (`loadJsonStrict` moves to `.corrupt-*` and throws): fail closed (`allowed: false`) or log error cleanly without silently bypassing quota! Specifically: catch lock/corrupt error in caller and fail closed with a safe localized error notice so corrupt state cannot grant unlimited LLM access.
- **Enforcement point (`agent/lib/telegram-inbound.ts`):**
  - Strictly for `hilbertScope?.role === "guest_dm" && peerOrigin === null`:
    - Checked AFTER `zeroLlmBypass` (free acks/rules don't burn quota) AND AFTER `nothingReadable` (empty/unreadable service payloads don't burn quota), and strictly BEFORE `effects.onAccepted` / media download / vision / ASR / turn dispatch!
    - Note: if `runTelegramInbound` already checks `nothingReadable` later in the function, move or guard `nothingReadable` before `consumeGuestQuota` for `guest_dm` so unreadable messages return `unreadableNotes` without burning quota.
    - When `!quota.allowed`: send localized limit notice via `effects.sendMessage(...)` (`Достигнут дневной лимит сообщений (${quota.used}/${quota.limit}). Лимит обновится завтра в 00:00.` / `Daily message limit reached (${quota.used}/${quota.limit}). Your quota resets tomorrow at 00:00.`) and `return null` (never calling `onAccepted`, `describeImage`, `transcribe`, or `dispatch`).
    - When `consumeGuestQuota` throws (e.g., lock timeout or corrupt file): log error, send safe temporary-unavailable notice, and `return null` (fail closed).
- **Tests (`agent/lib/guest-rate-limit.test.ts` + `agent/lib/telegram-inbound.test.ts`):**
  - Counts increment up to limit, `N+1`-th message is blocked with localized notice and `0` calls to `onAccepted`/`describeImage`/`transcribe`/model.
  - Day rollover resets counter at `00:00` owner timezone; stale entries (>7d) pruned.
  - Per-guest override > registry default > `HILBERT_GUEST_DAILY_LIMIT` env > `30`.
  - Free `zeroLlmBypass` («спасибо», `/rules`) and unreadable messages do NOT burn guest quota.
  - Owner DM and Group turns are NEVER blocked by `guest_dm` quota.
  - Concurrent `consumeGuestQuota` calls serialize cleanly under `acquireLock` without losing counts or exceeding limit.
  - Corrupt `hilbert-guest-limits.json` fails closed (does not allow unlimited calls).

### 2.3 Owner-Only Access Management Tool (`T3`)
- **New tool `agent/tools/manage_access.ts`:**
  - NOT included in `GUEST_DM_ALLOWED_TOOLS`, `GROUP_ALLOWED_TOOLS`, or `SANDBOX_OWNER_ALLOWED_TOOLS`.
  - Defense-in-depth inside `execute(input, ctx)`:
    - Verify `process.env.HILBERT_SANDBOX_SCOPED_AUTH !== "1"`, `!isNonOwnerAuth(ctx.session.auth)`, `resolveScopeFromAuth(ctx.session.auth).role === "owner"`, and if `chat_type` attribute is present it MUST equal `"private"`. Otherwise return `{ ok: false, error: "Access management is strictly owner-only in private DM." }`.
  - Input schema (`zod`):
    - `action: z.enum(["list", "grant_guest", "revoke_guest", "set_guest_limit", "grant_group", "revoke_group"])`
    - `userId?: string` (`^[1-9]\d{0,23}$`)
    - `chatId?: string` (`^-[1-9]\d{0,23}$`)
    - `label?: string` (trimmed, strip control chars, max 80)
    - `title?: string` (trimmed, strip control chars, max 100)
    - `dailyLimit?: number | null` (`int 1..10000`, or `null` to clear override on `set_guest_limit`)
    - `applyDefault?: boolean` (for `set_guest_limit` to set global registry `defaultGuestDailyLimit`)
  - Behavior:
    - `list`: reads `readAccessRegistry(env)`, env lists (`HILBERT_GUEST_USER_IDS`, non-owner IDs in `TELEGRAM_ALLOWED_USER_IDS`, `TELEGRAM_ALLOWED_GROUP_IDS`, `OWNER_FACTORY_GROUP_ID`), effective `defaultGuestDailyLimit`, and `readGuestUsageToday` for every listed guest. Returns structured `{ ok: true, ownerUserId, defaultGuestDailyLimit, guests: [...], groups: [...] }` (never returning tokens/secrets).
    - `grant_guest`: rejects `userId === ownerId` or invalid format. Calls `mutateAccessRegistry` to add/update `guests[userId]` (preserving existing `addedAt` if updating, setting `label`/`dailyLimit` if given). Returns `{ ok: true, action: "grant_guest", userId, label, dailyLimit, immediate: true }`.
    - `revoke_guest`: rejects `userId === ownerId` or invalid format. Calls `mutateAccessRegistry` to delete `guests[userId]`. Checks whether `userId` is still present in `HILBERT_GUEST_USER_IDS` or `TELEGRAM_ALLOWED_USER_IDS` and returns `{ ok: true, action: "revoke_guest", userId, removedFromRegistry, stillAllowedByEnv, ...(stillAllowedByEnv ? { note: "User ID is also present in hilbert.env (HILBERT_GUEST_USER_IDS / TELEGRAM_ALLOWED_USER_IDS); remove it there to fully revoke." } : {}) }`.
    - `set_guest_limit`: either `applyDefault === true` (sets or clears `defaultGuestDailyLimit` in registry; requires `dailyLimit` `1..10000` or `null`) OR requires valid `userId !== ownerId` that is an allowed guest (if guest is env-only and not yet in registry, creates registry entry or updates existing entry with `dailyLimit` — wait: if guest is env-only and later removed from env, creating a registry entry would silently keep granting access! **Important security invariant:** `set_guest_limit` for a specific `userId` MUST only update an existing registry entry in `reg.guests` — if the guest is env-only, return `{ ok: false, error: "Guest is configured via env, not registry; use grant_guest with dailyLimit or set defaultGuestDailyLimit." }`!).
    - `grant_group` / `revoke_group`: validates `^-[1-9]\d{0,23}$`, mutates `reg.groups`, reports `stillAllowedByEnv` on `revoke_group`.
- **Owner instructions (`agent/instructions/04-hilbert-scope.ts`):**
  - Append 1 concise sentence to the `owner` scope block noting `manage_access` is available for listing/granting/revoking guest DMs, groups, and per-guest daily limits immediately without restart.
- **Ops guard alignment (`ops/hilbert/check-prod-env.sh`, `ops/hilbert/verify-live-prod.sh`, `ops/hilbert/cutover-d134.test.ts`, `ops/hilbert/verify-live-prod.test.ts`):**
  - In `ops/hilbert/check-prod-env.sh`: if `HILBERT_GUEST_DAILY_LIMIT` is present in `hilbert.env`, validate integer `1..10000` (`^[1-9][0-9]{0,3}$` or `10000`).
  - In `ops/hilbert/verify-live-prod.sh`: add `HILBERT_GUEST_DAILY_LIMIT` and `HILBERT_STATUS_REACTIONS` to `optionalEnvKeys` so deleted keys cannot linger silently in live processes.
- **Tests (`agent/tools/manage_access.test.ts`, `ops/hilbert/cutover-d134.test.ts`, `ops/hilbert/verify-live-prod.test.ts`):**
  - `manage_access.test.ts`: full CRUD (`list`, `grant_guest`, `revoke_guest`, `set_guest_limit` default & per-guest, `grant_group`, `revoke_group`), immediate visibility in `resolveTelegramAccess()`, refusal for `guest_dm`, `group`, `HILBERT_SANDBOX_SCOPED_AUTH=1`, refusal for `OWNER_USER_ID`, `stillAllowedByEnv` flag, and refusal of `set_guest_limit` on env-only guest (preventing silent persistence after env removal).

---

## 3. Atomic Tickets & `AllowedPaths`

| Ticket | Scope | Depends On | AllowedPaths | Verification |
|---|---|---|---|---|
| **T1** | `allowsSkill` predicate in `iva-core` + `GUEST_ALLOWED_SKILLS` (4 skills) in `hilbert-scope.ts` + `agent.ts` + `server.ts` filtering + tests | — | `packages/iva-core/src/types.ts`, `packages/iva-core/src/server.ts`, `agent/lib/hilbert-scope.ts`, `agent/agent.ts`, `agent/lib/hilbert-scope.test.ts`, `packages/iva-core/src/server-scope-isolation.test.ts` | `npm run typecheck` + `node --test agent/lib/hilbert-scope.test.ts packages/iva-core/src/server-scope-isolation.test.ts` |
| **T2** | Locked `AccessRegistry` extensions (`dailyLimit`, `defaultGuestDailyLimit`, `mutateAccessRegistry`) + new `agent/lib/guest-rate-limit.ts` + enforcement in `telegram-inbound.ts` + tests | T1 | `agent/lib/hilbert-scope.ts`, `agent/lib/guest-rate-limit.ts`, `agent/lib/guest-rate-limit.test.ts`, `agent/lib/telegram-inbound.ts`, `agent/lib/telegram-inbound.test.ts` | `npm run typecheck` + `node --test agent/lib/guest-rate-limit.test.ts agent/lib/telegram-inbound.test.ts agent/lib/hilbert-scope.test.ts` |
| **T3** | New owner-only `agent/tools/manage_access.ts` + `agent/tools/manage_access.test.ts` + 1-line owner prompt in `agent/instructions/04-hilbert-scope.ts` + `HILBERT_GUEST_DAILY_LIMIT` / `HILBERT_STATUS_REACTIONS` validation in `check-prod-env.sh` & `verify-live-prod.sh` + tests | T1, T2 | `agent/tools/manage_access.ts`, `agent/tools/manage_access.test.ts`, `agent/instructions/04-hilbert-scope.ts`, `ops/hilbert/check-prod-env.sh`, `ops/hilbert/cutover-d134.test.ts`, `ops/hilbert/verify-live-prod.sh`, `ops/hilbert/verify-live-prod.test.ts` | `npm run typecheck` + `npm run test:security` + `node --test agent/tools/manage_access.test.ts agent/lib/guest-rate-limit.test.ts agent/lib/telegram-inbound.test.ts ops/hilbert/cutover-d134.test.ts ops/hilbert/verify-live-prod.test.ts ops/hilbert/hilbert-backup.test.ts scripts/release-hygiene.test.ts` |

---

## 4. Failure Modes & Mitigations

| Failure Mode | Mitigation |
|---|---|
| Guest enumerates internal/owner skills via prompt or `load_skill` | `server.ts` filters `skills` via `allowsSkill` before building `## Available skills` and before `broker.issueGrant`; `load_skill` returns only the 4 `GUEST_ALLOWED_SKILLS`. |
| Guest spams messages to burn `GEMINI_API_KEY` quota | `consumeGuestQuota` runs in `telegram-inbound.ts` BEFORE media/vision/ASR/LLM; counters persist in locked `data/hilbert-guest-limits.json` (`0o600`, outside guest scope vault) and reset at `00:00` owner timezone; corrupt file fails closed. |
| Guest or group attempts to grant themselves access via prompt injection | `manage_access` is excluded from `GUEST_DM_ALLOWED_TOOLS`, `GROUP_ALLOWED_TOOLS`, and `SANDBOX_OWNER_ALLOWED_TOOLS`, AND checks `role === "owner"` + private chat + non-sandbox inside `execute()`. |
| `set_guest_limit` accidentally persists an env-only guest into `hilbert-access.json` | `set_guest_limit` refuses env-only IDs not present in `reg.guests`, preventing ghost access if removed from `hilbert.env` later. |
| Revoked guest still has access because ID remained in `hilbert.env` | `revoke_guest` / `revoke_group` explicitly return `stillAllowedByEnv: true` with actionable note. |
| Concurrent access/quota writes corrupt JSON | Both `hilbert-access.json` mutations and `hilbert-guest-limits.json` serialize via `acquireLock` + `loadJsonStrict` + `saveJsonAtomic(..., { mode: 0o600 })`. |

---

## 5. Live Acceptance Criteria (`D-118`)

1. `npm run typecheck`, `npm run test:security`, and all `T1`–`T3` + ops + `release-hygiene` tests → `100% PASS`, `0` secrets/PII/hardcoded `/home/<user>` paths.
2. Stage 5 Dual Blind Cross-Family Review (`pi-neon-ro` + `pi-astra-persist-ro`) → `2/2 APPROVE` (`0 P0 · 0 P1`).
3. Provision to `~/projects/hilbert-runtime`, restart `hilbert-prod`, `hilbert-prod-poll`, `hilbert-sandbox-core`, `hilbert-sandbox`, and run `ops/hilbert/verify-live-prod.sh` → `6/6 PASS`.
4. Live functional proofs against running services:
   - Production `:8723` owner turn calling `manage_access` (`list` + synthetic guest grant → verify active → revoke → verify removed, leaving prod registry clean!).
   - Sandbox `:8725` guest turn attempting `load_skill("hilbert-hq-liaison")` → refused cleanly, zero internal skill names leaked.
   - Live rate-limit verification on isolated test data dir / unit integration proving `N+1`-th guest DM returns localized limit notice with `0` LLM calls.
