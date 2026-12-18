# Hilbert `0.3.1` — Guest Skill Allowlist, Per-Guest Daily Rate Limit & Owner Chat Access Control (Rev 3 — Final)

- **Branch:** `feat/hilbert-0.3.1-guest-hardening` (base: `feat/hilbert-0.3-lean-cleanup @ feccdba0`)
- **Methodology:** `D-133` 6-stage SDLC + `ilkruglov/developing-ai-agents-skill`
- **Owner Decisions (`thr_dgt5jb23y6`, `2026-12-18` & `owner-decisions-portfolio.md:372`):**
  1. Harden guest DM safety before opening `@hilbert_ai_bot` to friends/guests: per-guest daily message rate limit (`30` messages/day default, zero-LLM reject), strict guest/group skill & instruction allowlist hiding internal skills, and owner-only guest/group access management from verified Owner Telegram DM with immediate grant AND revoke across both Core and Poller without editing `.env` or restarting services.
  2. Keep guest `second_brain` read-only `action="search"` strictly scoped to `project="shared"` (unchanged from `0.3.0`).

---

## 1. Goals & Non-Goals

### Goals
1. **Guest & Group Skill & Instruction Projection (`allowsSkill`, `includeStaticInstructions`, `transformSkill` — closes `R1-03`):**
   - Non-owner turns (`guest_dm`, `group`) MUST NOT see internal/owner skills (`hilbert-hq-liaison`, `scheduling`, `self-map`, `telegram-userbot`, `make-plugin`, `agent-browser`, `google-workspace`, `report-problem`, `update-recovery`, `brief`, `goal`, `watch`, `helper`, `insight`, `background-check`, `widgets`, `task-management`, etc.) in:
     1. static instructions (`agent/instructions.md`, `10-map.md`, `15-skills.md`),
     2. dynamic instructions (`agent/instructions/06-widgets.ts`),
     3. `## Available skills` catalog,
     4. `load_skill` tool dispatch and its `availableSkills` error field, or
     5. the loaded markdown bodies of the 4 allowed guest skills.
   - Allow strictly 4 guest-safe skills (`GUEST_ALLOWED_SKILLS`): `hilbert-memory-style`, `hilbert-media`, `web-research`, `security-defense`.
   - Owner turns retain 100% of static instructions, dynamic instructions, static/custom skills, and original skill bodies without regressions.
2. **Per-Guest Daily Message Rate Limit & HITL Callback Guard (Zero-LLM, Restart-Safe, Race-Safe — closes `R1-05`, `R1-06`, `R1-07`, `R1-08`, `R1-12`):**
   - Limit `guest_dm` inbound messages to `DEFAULT_GUEST_DAILY_LIMIT = 30` **billable source messages** per owner-timezone calendar day (`YYYY-MM-DD` via `ownerTimeZone(env)`), configurable via `HILBERT_GUEST_DAILY_LIMIT` env (`1..10000`) and overridable globally or per-guest in `data/hilbert-access.json`.
   - Billing unit (`R1-05`): an inbound Telegram batch (`partsRaw`) bills `cost = Math.max(1, readablePartsCount)` (1 plain message = `1`; a 5-photo album = `5`). If `used + cost > limit`, reject the entire batch atomically (no deduction, `0` `getFile`/`describeImage`/`transcribe`/LLM calls).
   - Free exceptions: `zeroLlmBypass` (standalone acks like «спасибо» and `/rules`) and completely unreadable payloads (`nothingReadable`) do NOT burn quota.
   - HITL callback parity (`R1-07`): Telegram `eve:*` callback responses (e.g., `ask_question` buttons) MUST re-verify current ACL via `resolveTelegramAccess()` AND, for `guest_dm`, consume `1` quota unit via `consumeGuestQuota()` before calling `from(token).respond(...)`. Revoked guests/groups or exhausted guests cannot continue parked HITL sessions via buttons OR text.
   - Storage & durability (`R1-06`, `R1-08`, `R1-12`): stored outside guest scope vaults in `join(resolvedDataRoot(env), "hilbert-guest-limits.json")` (`mode: 0o600`, `O_NOFOLLOW` read, atomic locked write under `acquireLock`/`releaseLock`).
     - Compute `day` **inside** the lock (`now()` evaluated after lock acquisition) and store per-day counters `counters[userId][day]` so midnight lock contention can never overwrite a newer day with an older day (`R1-08`).
     - Deduplicate crash/replay redeliveries **per individual billable source message** (`dedupeKeys: readonly string[]`, one `msg:${chatId}:${partMessageId}` per readable part in `partsRaw`, or `cb:${queryId}` for callbacks, bounded cap 128 per day): inside the lock compute `unbilled = dedupeKeys.filter(k => !existingKeys.has(k))`; if `unbilled.length === 0`, return `allowed: true, deduplicated: true`; otherwise require `used + unbilled.length <= limit` atomically before billing `unbilled.length` and recording all `unbilled` keys. Thus reassembling `[A]` into `[A, B]` when exhausted still rejects `B` (`R1-05`, `R1-12`).
     - On corrupt JSON, invalid schema, or symlink (`R1-06`): **never delete or rename the file**; fail closed on every subsequent request and across restarts until manually repaired. Read-only `readGuestUsageToday` never mutates a corrupt file and surfaces `corrupt: true`.
   - Never apply this DM guest quota to `owner` or `group` turns.
3. **Owner-Only Chat Access Management & Immediate Grant/Revoke in Core + Poller (closes `R1-01`, `R1-02`, `R1-04`, `R1-10`, `R1-11`):**
   - Positive Owner DM proof (`R1-01`): `manage_access` is allowed ONLY when `isVerifiedOwnerDmAuth(auth, env)` returns `true` (checked in BOTH `isToolAllowedForHilbertScope` BEFORE any non-channel fast-path AND inside `manage_access.ts:execute()`):
     - `env.HILBERT_SANDBOX_SCOPED_AUTH !== "1"`
     - `ownerId = resolveOwnerUserId(env)` is non-null
     - `principal = auth?.current ?? auth?.initiator` exists with `authenticator === "telegram-webhook"`, `principalType === "user"`, `issuer === "telegram"`, `principalId === "telegram:" + ownerId`
     - attributes: `hilbert_role === "owner"`, `chat_type === "private"`, `user_id === ownerId`, `chat_id === ownerId`, `hilbert_user_id === ownerId`, `hilbert_chat_id === ownerId`, and NONE of `peer_bot_id`, `iva_turn`, `iva_helper` are present (and if `bot_id` is present, it must equal the primary bot ID).
   - Immediate revoke for ALL sources (`R1-02`, `R1-10`): extend `AccessRegistry` (`data/hilbert-access.json`, `version: 1`) with `revokedGuests?: Record<string, { revokedAt: string }>` and `revokedGroups?: Record<string, { revokedAt: string }>`.
     - `allowedGuestUserIds(env)` and `allowedGroupChatIds(env)` ALWAYS subtract `revokedGuests` / `revokedGroups` (deny overrides both registry and env vars `HILBERT_GUEST_USER_IDS`, `TELEGRAM_ALLOWED_USER_IDS`, `TELEGRAM_ALLOWED_GROUP_IDS`, `OWNER_FACTORY_GROUP_ID`).
     - `resolveTelegramAccess()` returns `null` immediately for any `chatId` in `revokedGroups` (overriding the legacy owner-in-unconfigured-group fallback when all groups are revoked, `R1-10`).
     - `grant_guest` / `grant_group` removes the ID from `revokedGuests`/`revokedGroups` and adds it to `guests`/`groups`; `revoke_guest` / `revoke_group` removes it from `guests`/`groups` and records it in `revokedGuests`/`revokedGroups`.
   - Poller busy-routing & peer-bot revoke parity (`R1-02`, `R1-04`):
     - Export `isRevokedGroupChat(chatId: string, env = process.env): boolean` from `agent/lib/hilbert-scope.ts`.
     - Check `isRevokedGroupChat(chatId)` **BEFORE** any `peerBotIds` / colleague bypass in BOTH Poller (`scripts/poller/inbox.ts`, `scripts/poller/routing.ts` → immediate `"terminal-drop"` / `"dropped"`) AND Core (`agent/lib/telegram-inbound.ts` `peerOrigin !== null && isGroupMessage` → return `null`), so revoking a group immediately blocks both humans and configured colleague bots without restart.
     - `scripts/poller/routing.ts:routeMessageUpdate()` MUST expand `allowedUserIds` using the same dynamic `resolveTelegramAccess()` helper as `scripts/poller/inbox.ts` whenever `allowedUserIds === ALLOWED`, so registry-granted guests and allowed group members are queued cleanly during busy turns and immediately dropped after revoke (zero data loss under `ADR-0002`).

### Non-Goals
- Do NOT change guest `second_brain` `project="shared"` policy or `GUEST_DM_ALLOWED_TOOLS` 8-tool set.
- Do NOT add public self-registration, invite links, or payment flows.
- Do NOT modify `hilbert-backup.sh` exclusions (`hilbert-access.json` and `hilbert-guest-limits.json` hold zero secrets).

---

## 2. Detailed Contracts

### 2.1 Skill & Instruction Projection (`T1` — `R1-03`)
- **`packages/iva-core/src/types.ts`:**
  - Add to `AgentConfig`:
    ```ts
    readonly allowsSkill?: (
      skillName: string,
      auth: SessionAuthContext | null,
      channelKind: string,
    ) => boolean;
    readonly includeStaticInstructions?: (
      auth: SessionAuthContext | null,
      channelKind: string,
    ) => boolean;
    readonly transformSkill?: (
      skillName: string,
      skill: { readonly description: string; readonly content: string; readonly files?: Record<string, string> },
      auth: SessionAuthContext | null,
      channelKind: string,
    ) => { readonly description: string; readonly content: string; readonly files?: Record<string, string> };
    ```
- **`agent/lib/hilbert-scope.ts`:**
  - Export `GUEST_ALLOWED_SKILLS: ReadonlySet<string> = new Set(["hilbert-memory-style", "hilbert-media", "web-research", "security-defense"])`.
  - Export `isSkillAllowedForHilbertScope(skillName, auth, channelKind)`:
    - If `isNonOwnerAuth(auth)` → `GUEST_ALLOWED_SKILLS.has(skillName)`.
    - If `!role && process.env.HILBERT_SANDBOX_SCOPED_AUTH === "1"` → `false`.
    - If `!role || role === "owner"` → `true`.
    - Otherwise → `GUEST_ALLOWED_SKILLS.has(skillName)`.
  - Export `includeStaticInstructionsForHilbertScope(auth, channelKind)`:
    - Returns `false` if `isNonOwnerAuth(auth)` or (`!role && process.env.HILBERT_SANDBOX_SCOPED_AUTH === "1"`); otherwise `true`.
  - Export `projectSkillForHilbertScope(skillName, skill, auth, _channelKind)`:
    - When `!isNonOwnerAuth(auth)` → returns `skill` unchanged.
    - When `isNonOwnerAuth(auth)` → returns sanitized guest-safe copy (zero mentions of owner-only tools/skills like `agent-browser`, `generate_image`, `send_voice`, `write_card`, `hilbert-hq-liaison`, `scheduling`, `telegram-userbot`, `self-map`, `widgets`) for `web-research`, `hilbert-media`, `hilbert-memory-style`, and `security-defense`.
- **`agent/instructions/06-widgets.ts`:**
  - Skip injecting widget instructions when `isNonOwnerAuth(ctx.session.auth)` is `true`.
- **`agent/agent.ts`:**
  - Wire `allowsSkill: isSkillAllowedForHilbertScope`, `includeStaticInstructions: includeStaticInstructionsForHilbertScope`, and `transformSkill: projectSkillForHilbertScope` in `defineAgent(...)`.
- **`packages/iva-core/src/server.ts`:**
  - In `resolveTurnInstructions`: seed `systemParts` with `app.staticInstructions` ONLY when `!app.agentConfig.includeStaticInstructions || app.agentConfig.includeStaticInstructions(hookCtx.session.auth, record.channelKind)` (pass `record.channelKind` or resolve from `app.agentConfig`).
  - Immediately after resolving static + dynamic skills (before `filter.leaks`, `## Available skills`, and `broker.issueGrant`):
    - Delete any `name` where `app.agentConfig.allowsSkill && !app.agentConfig.allowsSkill(name, record.auth, record.channelKind)`.
    - For remaining skills, apply `app.agentConfig.transformSkill` if configured.
- **Tests:** `agent/lib/hilbert-scope.test.ts` + `packages/iva-core/src/server-scope-isolation.test.ts`:
  - Load REAL `loadAgentApp(process.cwd())` static instructions & static skills (not empty fixtures!) and assert:
    - Guest DM & Group full `systemPrompt` contains zero mentions of `hilbert-hq-liaison`, `scheduling`, `self-map`, `telegram-userbot`, `make-plugin`, `agent-browser`, `google-workspace`, `update-recovery`, `widgets`.
    - Guest DM & Group `## Available skills` catalog lists strictly the 4 `GUEST_ALLOWED_SKILLS`.
    - Broker `load_skill` for `"hilbert-hq-liaison"` / `"self-map"` / `"widgets"` fails with `availableSkills` equal to sorted `GUEST_ALLOWED_SKILLS`.
    - Broker `load_skill` for all 4 allowed skills returns projected bodies containing zero references to restricted tools/skills (`agent-browser`, `generate_image`, `send_voice`, `write_card`).
    - Owner DM full prompt and `load_skill` retain all owner instructions and original skill bodies unchanged.

### 2.2 Locked Access Registry, Per-Guest Daily Rate Limiter & HITL Callback Guard (`T2` — `R1-02`, `R1-05`, `R1-06`, `R1-07`, `R1-08`, `R1-10`, `R1-11`, `R1-12`)
- **`agent/lib/hilbert-scope.ts` (`R1-02`, `R1-10`, `R1-11`):**
  - Export `resolvedDataRoot(env = process.env): string`, `DEFAULT_GUEST_DAILY_LIMIT = 30`, `MAX_GUEST_DAILY_LIMIT = 10_000`, `parseGuestDailyLimit(raw: unknown): number | null`.
  - Extend `AccessRegistry` (`version: 1`):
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
      readonly revokedGuests?: Record<string, { readonly revokedAt: string }>;
      readonly revokedGroups?: Record<string, { readonly revokedAt: string }>;
    }
    ```
  - Update `readAccessRegistry(env)` to preserve `defaultGuestDailyLimit`, `guests[id].dailyLimit`, `revokedGuests`, and `revokedGroups` while retaining `safeReadFileUtf8` (`O_NOFOLLOW`) symlink protection.
  - Export `resolveGuestDailyLimit(userId: string, env = process.env): number` (precedence: `reg.guests[userId]?.dailyLimit` → `reg.defaultGuestDailyLimit` → `parseGuestDailyLimit(env.HILBERT_GUEST_DAILY_LIMIT)` → `30`).
  - Export `mutateAccessRegistry(mutator: (current: AccessRegistry) => AccessRegistry, env = process.env): Promise<AccessRegistry>`:
    - Acquires `acquireLock(registryPath(env) + ".lock")`, reads via strict `O_NOFOLLOW` parse (distinguishing `ENOENT` vs corrupt JSON/symlink — throws without deleting on corruption!), applies `mutator`, writes atomically via `safeWriteFileAtomic` (`0o600`), releases lock in `finally`.
  - Update `allowedGuestUserIds(env)` and `allowedGroupChatIds(env)` to subtract `reg.revokedGuests` / `reg.revokedGroups`.
  - Update `resolveTelegramAccess()`: for `group`/`supergroup`, if `Object.hasOwn(reg.revokedGroups ?? {}, chatId)` → `return null` (never falls back to allowing the owner in an explicitly revoked group).
  - Update existing sync `grantGuestAccess`/`revokeGuestAccess`/`grantGroupAccess`/`revokeGroupAccess` to preserve `defaultGuestDailyLimit` and keep `revokedGuests`/`revokedGroups` consistent (used by unit tests; production runtime uses locked `mutateAccessRegistry`).
- **New `agent/lib/guest-rate-limit.ts` (`R1-05`, `R1-06`, `R1-08`, `R1-12`):**
  - File path: `join(resolvedDataRoot(env), "hilbert-guest-limits.json")`, lock: `<file>.lock`.
  - On-disk schema:
    ```ts
    interface GuestDayUsage {
      readonly count: number;
      readonly updatedAt: string;
      readonly dedupeKeys?: readonly string[];
    }
    interface GuestRateLimitStore {
      readonly version: 1;
      readonly counters: Record<string, Record<string, GuestDayUsage>>; // userId -> YYYY-MM-DD -> usage
    }
    ```
  - Strict `O_NOFOLLOW` reader (`readStoreStrict`): `ENOENT` → `{ version: 1, counters: {} }`; ANY other I/O error, symlink, invalid JSON, `version !== 1`, or invalid counter field (`!Number.isSafeInteger(count) || count < 0`, invalid `YYYY-MM-DD`) → throws `GuestRateLimitStoreError` **WITHOUT moving, deleting, or overwriting the file** (`R1-06`).
  - Export `readGuestUsageToday(userId, env, now = Date.now)`: never mutates disk; returns `{ day, used, limit, remaining, corrupt: false }` or `{ day, used: 0, limit, remaining: 0, corrupt: true }` on `GuestRateLimitStoreError`.
  - Export `consumeGuestQuota(userId, options?: { dedupeKeys?: readonly string[]; cost?: number; env?: NodeJS.ProcessEnv; now?: () => number })`:
    - When `dedupeKeys` is provided, each entry represents one distinct billable source message (must be non-empty array, length `1..1000`); otherwise falls back to positive integer `cost` (`1..1000`, default `1`).
    - Under `acquireLock` / `releaseLock`:
      1. Computes `nowMs = now()` and `day = formatZoned(nowMs, ownerTimeZone(env)).slice(0, 10)` **after** acquiring the lock (`R1-08`).
      2. Loads store via `readStoreStrict` (throws `GuestRateLimitStoreError` without mutating on corrupt store).
      3. Reads `entry = store.counters[userId]?.[day]` (`used = entry?.count ?? 0`, `existing = new Set(entry?.dedupeKeys ?? [])`).
      4. Computes `unbilledKeys = dedupeKeys ? [...new Set(dedupeKeys)].filter((k) => !existing.has(k)) : []` and `delta = dedupeKeys ? unbilledKeys.length : cost`.
      5. If `dedupeKeys && delta === 0`: returns `{ allowed: true, deduplicated: true, day, used, limit, remaining: Math.max(0, limit - used) }` without incrementing (`R1-12`).
      6. Resolves `limit = resolveGuestDailyLimit(userId, env)`.
      7. If `used + delta > limit`: returns `{ allowed: false, deduplicated: false, day, used, limit, remaining: Math.max(0, limit - used) }` without incrementing (`R1-05`).
      8. Otherwise sets `store.counters[userId][day] = { count: used + delta, updatedAt: new Date(nowMs).toISOString(), dedupeKeys: [...(entry?.dedupeKeys ?? []), ...unbilledKeys].slice(-128) }`, prunes per-user day keys older than 7 calendar days relative to `max(day, ...userDays)`, writes via `safeWriteFileAtomic` (`0o600`), and returns `{ allowed: true, deduplicated: false, day, used: used + delta, limit, remaining: Math.max(0, limit - used - delta) }`.
- **Inbound enforcement (`agent/lib/telegram-inbound.ts`):**
  - Before building `hilbertScope` for `peerOrigin !== null && isGroupMessage`: if `isRevokedGroupChat(message.chat.id)` → return `null` immediately (peer bots never bypass group revocation, `R1-02`).
  - For `hilbertScope?.role === "guest_dm" && peerOrigin === null`:
    - Placed AFTER `zeroLlmBypass` (free acks/rules don't bill) AND AFTER `nothingReadable` guard (unreadable payloads send `unreadableNotes` and return `null` without billing), and strictly BEFORE `effects.onAccepted`, media download (`getFile`), `describeImage`, `transcribe`, and turn dispatch.
    - Build `partDedupeKeys` for every readable part `i` in `partsRaw` (`!nothingReadable([partsRaw[i]], [readings[i]])`): `msg:${message.chat.id}:${partRaw.message_id ?? `${message.messageId}:${i}`}` (non-empty array).
    - Call `consumeGuestQuota(hilbertScope.userId, { dedupeKeys: partDedupeKeys, env })`:
      - If `!quota.allowed` → send localized notice (`Достигнут дневной лимит сообщений (${quota.used}/${quota.limit}). Лимит обновится завтра в 00:00.` / `Daily message limit reached (${quota.used}/${quota.limit}). Your quota resets tomorrow at 00:00.`) via `effects.sendMessage` and `return null`.
      - If throws (`GuestRateLimitStoreError` / lock timeout) → log error, send safe temporary-unavailable notice, and `return null` (fail closed).
- **HITL Callback ACL + Quota Guard (`packages/iva-core/src/telegram.ts`, `agent/channels/telegram.ts` — `R1-07`):**
  - Add optional `beforeHitlRespond?: (query: TelegramCallbackQuery, tg: TelegramHandle) => Promise<boolean>` to `TelegramChannelConfig` in `packages/iva-core/src/telegram.ts`; invoke it right before `from(token).respond(...)` at line ~1004; if it returns `false`, skip `respond(...)`.
  - Implement `beforeHitlRespond` in `agent/channels/telegram.ts`:
    1. Call `resolveTelegramAccess({ chatId, chatType, userId: query.from.id, isBot: query.from.isBot }, env)`: if `null`, answer callback with localized access-denied alert and return `false`.
    2. If `scope.role === "guest_dm"`, call `consumeGuestQuota(scope.userId, { dedupeKeys: ["cb:" + query.id], env })`: on `!allowed` or error, answer callback + send localized limit/unavailable message and return `false`.
    3. Return `true`.
- **Tests:** `agent/lib/guest-rate-limit.test.ts`, `agent/lib/telegram-inbound.test.ts`, `agent/channels/telegram.test.ts` (or dedicated callback test in `packages/iva-core/src/server-scope-isolation.test.ts` / `agent/lib/telegram-inbound.test.ts`):
  - Single & batched `iva_parts` billing (e.g., 5-photo batch with 2 remaining rejected atomically with `0` `getFile`/`describeImage`/`transcribe`/`onAccepted`) AND reassembled batch replay `[A]` (limit=1, billed) → `[A, B]` rejected atomically (`R1-05`).
  - Peer-bot message in a revoked group (`revokedGroups`) rejected immediately in Core (`telegram-inbound.ts`) without restart (`R1-02`).
  - Free `zeroLlmBypass` + unreadable messages do not decrement quota.
  - Owner DM and Group turns never blocked by guest DM quota.
  - Out-of-order midnight lock contention does not lose next-day counts (`R1-08`).
  - Corrupt `hilbert-guest-limits.json` (bad JSON, wrong version, string `"30"`, symlink) stays fail-closed across repeated calls AND simulated restarts (`R1-06`).
  - Duplicate `dedupeKey` does not double-bill (`R1-12`).
  - HITL `eve:*` callback rejected after `revoke_guest` AND after quota exhaustion (`R1-07`).

### 2.3 Owner-Only `manage_access` Tool, Poller Busy-Routing Parity & Ops Guards (`T3` — `R1-01`, `R1-02`, `R1-04`, `R1-10`)
- **Verified Owner DM predicate (`agent/lib/hilbert-scope.ts` — `R1-01`):**
  - Export `isVerifiedOwnerDmAuth(auth: SessionAuthContext | null | undefined, env = process.env): boolean` enforcing ALL positive proofs listed in §1.3 (and rejecting `iva-bearer`, `hilbert-sandbox`, missing/partial attributes, `peer_bot_id`, `iva_turn`, `iva_helper`, non-private chats, or mismatched user/chat IDs).
  - In `isToolAllowedForHilbertScope(toolName, auth, channelKind)`: **at the very top** (before any early `return true`), if `toolName === "manage_access"` → `return isVerifiedOwnerDmAuth(auth)`.
- **New owner-only tool `agent/tools/manage_access.ts`:**
  - Excluded from `GUEST_DM_ALLOWED_TOOLS`, `GROUP_ALLOWED_TOOLS`, and `SANDBOX_OWNER_ALLOWED_TOOLS`.
  - First check inside `execute(input, ctx)`: if `!isVerifiedOwnerDmAuth(ctx.session.auth)` → return `{ ok: false, error: "Access management is strictly restricted to verified owner private DM." }`.
  - Actions:
    - `list`: reads `readAccessRegistry(env)` + env sets + `readGuestUsageToday` for each guest; returns `{ ok: true, ownerUserId, defaultGuestDailyLimit, guests, groups, revokedGuests, revokedGroups, limitsStoreCorrupt }` (zero secrets).
    - `grant_guest`: validates `userId` (`^[1-9]\d{0,23}$`, `!== ownerId`), optional `label` (sanitized, <=80 chars), optional `dailyLimit` (`1..10000`). Uses `mutateAccessRegistry`: deletes `userId` from `revokedGuests`, upserts `guests[userId]` (preserving `addedAt` on update). Returns `{ ok: true, action: "grant_guest", userId, label, dailyLimit, immediate: true }`.
    - `revoke_guest`: validates `userId` (`^[1-9]\d{0,23}$`, `!== ownerId`). Uses `mutateAccessRegistry`: deletes `guests[userId]` AND sets `revokedGuests[userId] = { revokedAt }` so access is revoked immediately even if the ID exists in `hilbert.env` (`R1-02`). Returns `{ ok: true, action: "revoke_guest", userId, revokedImmediately: true, stillInEnv }`.
    - `set_guest_limit`: either `applyDefault: true` (sets or clears `defaultGuestDailyLimit` in registry) OR updates `dailyLimit` (`1..10000` or `null`) on an existing `reg.guests[userId]` entry (refusing env-only IDs not in `reg.guests` so setting a limit never silently creates a persistent grant).
    - `grant_group` / `revoke_group`: validates `chatId` (`^-[1-9]\d{0,23}$`), mutates `groups` / `revokedGroups` symmetrically so revoking any group (env, registry, or last group) immediately blocks it (`R1-02`, `R1-10`).
- **Owner instructions (`agent/instructions/04-hilbert-scope.ts`):**
  - Add 1 concise sentence to the `owner` block noting `manage_access` handles guest/group access and daily limits live without restart.
- **Poller busy-routing & peer-bot revoke parity (`scripts/poller/inbox.ts`, `scripts/poller/routing.ts` — `R1-02`, `R1-04`):**
  - Check `isRevokedGroupChat(String(msgChat.id))` BEFORE `senderPolicy` / `shouldQueueImpl` in BOTH `inbox.ts` (`admissionPolicy`) and `routing.ts` (`routeMessageUpdate`) whenever `allowedUserIds === ALLOWED`, so even configured colleague bots (`peerBotIds`) are immediately dropped in any revoked group without restart.
  - Export shared `expandAllowedUsersForHilbertUpdate(update, allowedUserIds)` (in `scripts/poller/inbox.ts`, imported by `scripts/poller/routing.ts`): when `allowedUserIds === ALLOWED`, calls `resolveTelegramAccess(...)` and includes `String(sender.id)` iff `hilbertScope !== null` (preserving strict explicit-set isolation when unit tests pass custom `allowedUserIds`).
  - Use `expandAllowedUsersForHilbertUpdate` inside `routeMessageUpdate()` before calling `shouldQueueImpl(...)` so registry-granted guests and group members are queued (never dropped!) during busy turns and immediately dropped after `revoke_guest`/`revoke_group`.
- **Ops guards (`ops/hilbert/check-prod-env.sh`, `ops/hilbert/verify-live-prod.sh`):**
  - `check-prod-env.sh`: if `HILBERT_GUEST_DAILY_LIMIT` is set in `hilbert.env`, validate integer `1..10000` (`^([1-9][0-9]{0,3}|10000)$`).
  - `verify-live-prod.sh`: add `HILBERT_GUEST_DAILY_LIMIT` and `HILBERT_STATUS_REACTIONS` to `optionalEnvKeys`, AND assert `core.ASSISTANT_DATA_DIR === poll.ASSISTANT_DATA_DIR === join(home, '.local/state/hilbert-prod/data')` in `envProof` (proving live Core and Poller share the exact same `hilbert-access.json` and `hilbert-guest-limits.json` directory!).
- **Tests:** `agent/tools/manage_access.test.ts`, `scripts/poller/routing.test.ts`, `scripts/poller/inbox.test.ts`, `ops/hilbert/cutover-d134.test.ts`, `ops/hilbert/verify-live-prod.test.ts`.

---

## 3. Atomic Tickets & `AllowedPaths`

| Ticket | Scope | Depends On | AllowedPaths | Verification |
|---|---|---|---|---|
| **T1** | `allowsSkill`, `includeStaticInstructions`, `transformSkill` in `iva-core` + `GUEST_ALLOWED_SKILLS` & skill/instruction projection in `hilbert-scope.ts`, `06-widgets.ts`, `agent.ts`, `server.ts` + real `loadAgentApp` isolation tests | — | `packages/iva-core/src/types.ts`, `packages/iva-core/src/server.ts`, `agent/lib/hilbert-scope.ts`, `agent/instructions/06-widgets.ts`, `agent/agent.ts`, `agent/lib/hilbert-scope.test.ts`, `packages/iva-core/src/server-scope-isolation.test.ts` | `npm run typecheck` + `node --test agent/lib/hilbert-scope.test.ts packages/iva-core/src/server-scope-isolation.test.ts` |
| **T2** | Locked `AccessRegistry` (`revokedGuests`/`revokedGroups`, `dailyLimit`, `mutateAccessRegistry`) + `agent/lib/guest-rate-limit.ts` + `telegram-inbound.ts` enforcement + HITL `beforeHitlRespond` guard in `packages/iva-core/src/telegram.ts` & `agent/channels/telegram.ts` + tests | T1 | `agent/lib/hilbert-scope.ts`, `agent/lib/guest-rate-limit.ts`, `agent/lib/guest-rate-limit.test.ts`, `agent/lib/telegram-inbound.ts`, `agent/lib/telegram-inbound.test.ts`, `packages/iva-core/src/telegram.ts`, `agent/channels/telegram.ts` | `npm run typecheck` + `node --test agent/lib/guest-rate-limit.test.ts agent/lib/telegram-inbound.test.ts agent/lib/hilbert-scope.test.ts` |
| **T3** | `isVerifiedOwnerDmAuth` + `agent/tools/manage_access.ts` + `04-hilbert-scope.ts` + Poller `routing.ts`/`inbox.ts` dynamic ACL parity + `check-prod-env.sh`/`verify-live-prod.sh` guards + tests | T1, T2 | `agent/lib/hilbert-scope.ts`, `agent/tools/manage_access.ts`, `agent/tools/manage_access.test.ts`, `agent/instructions/04-hilbert-scope.ts`, `scripts/poller/inbox.ts`, `scripts/poller/routing.ts`, `scripts/poller/inbox.test.ts`, `scripts/poller/routing.test.ts`, `ops/hilbert/check-prod-env.sh`, `ops/hilbert/cutover-d134.test.ts`, `ops/hilbert/verify-live-prod.sh`, `ops/hilbert/verify-live-prod.test.ts` | `npm run typecheck` + `npm run test:security` + `node --test agent/tools/manage_access.test.ts agent/lib/guest-rate-limit.test.ts agent/lib/telegram-inbound.test.ts scripts/poller/inbox.test.ts scripts/poller/routing.test.ts ops/hilbert/cutover-d134.test.ts ops/hilbert/verify-live-prod.test.ts ops/hilbert/hilbert-backup.test.ts scripts/release-hygiene.test.ts` |

---

## 4. Live Acceptance Criteria (`D-118` — closes `R1-09`)

All checks below MUST pass on the frozen candidate commit on `cloud-worker`:
1. `npm run typecheck`, `npm run test:security`, all `T1`–`T3` + Poller + Ops + `release-hygiene` test suites → `100% PASS`, `0` secrets/PII/hardcoded `/home/<user>` paths.
2. **Stage 5 Dual Blind Cross-Family Code Review** (`pi-neon-ro` + `pi-astra-persist-ro`) → `2/2 APPROVE` (`0 P0 · 0 P1`).
3. Provision to `~/projects/hilbert-runtime`, restart `hilbert-prod`, `hilbert-prod-poll`, `hilbert-sandbox-core`, `hilbert-sandbox`, and run `ops/hilbert/verify-live-prod.sh` → `6/6 PASS` (cold + warm).
4. **Independent observable functional proofs against deployed `~/projects/hilbert-runtime` & running systemd services (zero external `api.telegram.org` messages sent — `R1-09`):**
   - **Running systemd Core & Poller shared-state + `R1-01` proof:**
     1. `ops/hilbert/verify-live-prod.sh` verifies live `/proc/<corePid>/environ` and `/proc/<pollPid>/environ` share identical `ASSISTANT_DATA_DIR === "$HOME/.local/state/hilbert-prod/data"`, confirming both running processes read the exact same `hilbert-access.json` without restart.
     2. Live `POST /eve/v1/session` against running `hilbert-prod` (`:8723`, authenticated with `iva-bearer`, NOT a Telegram Owner DM) asking to invoke `manage_access` confirms `manage_access` is NOT exposed/executable outside a verified `telegram-webhook` Owner DM (`0` `manage_access` tool calls in snapshot/trace).
     3. Live `guest_dm` turn against running `hilbert-sandbox-core` (`:8725`) asking to call `load_skill("hilbert-hq-liaison")` confirms zero leakage of internal skill names/contents and `0` CLI spawns.
   - **End-to-end live Telegram webhook & Poller process proof on the deployed `~/projects/hilbert-runtime` build (`TELEGRAM_API_BASE_URL=http://127.0.0.1:<mockPort>`, isolated `ASSISTANT_DATA_DIR`, zero external network calls):**
     1. Boot the real deployed `~/projects/hilbert-runtime/.output/server/index.mjs` server (`eve.js start`) with a local mock Telegram Bot API listener and run real `POST /eve/v1/telegram` webhooks + real deployed Poller `admissionPolicy` / `routeMessageUpdate`:
        - Synthetic guest (`999999000001`, verified absent before test) initially gets `deny` in both Poller and Core webhook (`noAccessNote` on mock Bot API, `0` model turns in trace).
        - Verified `telegram-webhook` Owner DM invokes `manage_access` (`grant_guest`) → writes `hilbert-access.json` → **without restarting Core or Poller**, guest transitions `deny → allow` in Poller (`admissionPolicy` + busy `routeMessageUpdate`) and Core webhook!
        - Guest sends `limit=2` messages → allowed; `3rd` message, `[A, B]` reassembled batch, and `eve:*` HITL callback tap → localized refusal on mock Bot API and `0` `getFile`/ASR/vision/model trace events!
        - Owner DM invokes `manage_access` (`revoke_guest` and `revoke_group`, including an env-listed ID and a colleague peer-bot update) → **without restart**, transitions `allow → deny` in Poller (idle, busy, and peer-bot) and Core (inbound + HITL callback)!
     2. Real `loadAgentApp("~/projects/hilbert-runtime")` assertion confirming guest/group full `systemPrompt`, `## Available skills`, all 4 projected skill bodies, and broker `load_skill("hilbert-hq-liaison")` refusal with exact 4-item `availableSkills`.
