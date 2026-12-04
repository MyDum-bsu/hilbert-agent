# Hilbert security architecture (HILBERT-04)

This is the admission policy for the Linux system services in `scripts/deploy/`, not a claim about a running host. Trust the operator, kernel, reviewed release and service parents. Do not trust a message, model, tool result or loopback connection to identify its own role.

## Telegram → poller → Eve

The poller uses the bot token to long-poll Telegram. `scripts/poller/access-control.ts` checks the event type, human sender and chat before routing to owner controls or the inbox. Display names, forwarded authors and message text are not identities. `scripts/poller/inbox.ts` gates durable admission; `scripts/poller/deliver.ts` checks current access again before delivery, including retries. A queued update is not a lasting grant.

**Delivery authentication:** the poller posts to loopback Eve with `X-Telegram-Bot-Api-Secret-Token`. `eve/packages/eve/src/public/channels/telegram/verify.ts` verifies the configured shared secret. This authenticates the bridge; it is not a per-message cryptographic signature. The acceptance receipt in `agent/lib/telegram-acceptance.ts` tracks handling, not authority. Separately, `agent/lib/eve-auth.ts` verifies `ASSISTANT_BEARER` for privileged internal Eve clients; a turn-kind header is not a credential. The auth chain also supports Vercel OIDC; keep local dev auth off in production. Neither shared secret belongs in a scoped child or a proxy request.

## Role matrix

| Principal | Admission and memory boundary | Actions |
| --- | --- | --- |
| `owner` | Human in their own private DM, ID in `TELEGRAM_ALLOWED_USER_IDS`; owner vault. | Access decisions, admin controls and owner tools, including task reminders, scheduling and `/crons` management of all custom cron kinds, subject to deployment restrictions. |
| `guest_dm` | Approved human in their own DM; `scopes/dm-<user-id>` only. | Scoped chat and enabled public tools. Personal **text** reminder creation requires an explicit request in the current turn; list/remove only that chat's reminders. `/crons` personal subscriptions (`scientific_radar`, `brain_posts_digest` only) capped at 3 active crons and 1 delivery/day, enforced server-side. No task reminders, schedule, `send_file` or global memory tools. |
| `group` | Approved group/supergroup; `scopes/group-<chat-id>` shared by members, **even when the sender is an owner**. | Mention, reply to this bot or permitted command can trigger a turn. The group command allowlist is `/help`, `/forget_me`; no owner controls, reminders, scheduling or `send_file`. Custom crons are hard-denied: `/crons` in a group receives an explicit refusal and the runner never scans group vaults. |
| Bootstrap / unapproved | Configure owner IDs out of band. First contact does not claim ownership. An unknown DM, group addition or addressed message in an unknown group may cause a pending request, not a model turn. | Onboarding only; no model tools or passive group history for unapproved chats. Bot senders, channels and malformed identities do not gain access. |

`agent/lib/telegram-allowlist.ts` reads guest approvals from `access-registry.json`; registry status overrides the configured group list. `/access` decisions (approve, deny, revoke) require the owner's private DM. `/invite` issues a 48-hour, single-use guest invite; redemption binds to the actual private sender and cannot override denial or revocation. `agent/lib/access-registry.ts` locks the decision and atomically replaces the private registry; invalid state is not a fresh install. Protect the registry and pending notice receipts as credentials.

For ordinary unaddressed group chatter, the decision is **no LLM turn**. `TELEGRAM_GROUP_PASSIVE_LOG` is opt-in: `agent/lib/telegram-group-passive.ts` redacts known secrets, skips flagged input and clips text before appending sender-attributed history to that group's daily file. A later mention can include that history as untrusted context. Tell members before enabling retention; group memory is not private to its author.

## Turn → tools → host

`agent/lib/telegram-inbound.ts` stamps the authorized chat, sender, role and vault. `agent/lib/telegram-scope.ts` recomputes scope from current authenticated attributes. `agent/lib/scoped-prompt.ts` matches current delivery fingerprints rather than forwarding owner system text or arbitrary prior history. `agent/provider.ts` requires Antigravity for non-owner turns, separates scoped ACP sessions, forces sandbox permissions and disables default customizations. Treat content actually sent to an external model or media provider as disclosed to that provider.

`agent/lib/tool-scope.ts` and `scripts/iva-acp-tools-mcp.ts` check the current actor at dispatch, not just discovery; `agent/tools/remind.ts` enforces reminder authority independently of the model's arguments. `scripts/mcp/superbot-tools.ts` handles media and public lookups separately: it pins chat/topic targets to the turn and checks a daily image allowance for non-owners. Availability depends on scoped credentials and grants; do not add owner keys to make an optional tool work.

Bot and poller **share** the non-root `hilbert` Unix user: scope directories alone do not isolate their parent processes. `agent/sandbox.ts` uses just-bash for staging, not host isolation. In the locked profile, `agent/lib/antigravity-acp.ts` launches `agy` through `scripts/landlock-exec.py` with scope-local HOME/cwd, one writable vault and narrowly specified read-only runtime/code grants. Poller admin probes use `scripts/deploy/poll-bin/agy`. Keep provider auth local to the effective scope; no inherited SSH agent, global auth cache, private plugin MCP or direct owner SSH backend. Landlock restricts child filesystem access and execution, not all metadata or the provider's use of allowed network access.

## Owner DM → factory handoff (D-77) [CODE ONLY — NOT ENABLED LIVE]

**Admission:** recompute the role at dispatch from the authenticated Telegram event. Require `owner`, a private chat and a chat ID matching the sender's user ID. An owner speaking in a group is still `group`. For every non-owner scope, omit the factory tool schemas, handlers and environment entirely. Only the trusted owner path uses the locators `FACTORY_HANDOFF_URL` and `FACTORY_HANDOFF_TOKEN_FILE`. Accept only a literal `http://127.0.0.1:<port>` or `http://[::1]:<port>` origin with an explicit port; no hostnames, alternate address spellings, userinfo, paths, queries, fragments or redirects. Read the bearer fresh from its private 0600 file for each factory request.

1. **Status or prepare, not submit.** `read_factory_status` permits only `GET /api/factory-status`. `prepare_factory_handoff` stages the proposed handoff in private 0600 `pending-handoffs.json` with a single-use token expiring after 15 minutes. Show the owner the proposed handoff on an actual Telegram confirmation card; bind the pending record to that chat ID and the message ID returned for that card. A model preview or a typed “confirm” is not approval.
2. **Confirm or cancel on that card only.** The trusted poller rechecks the callback sender's current owner/private-DM authority and matches the token, chat and message ID against an unexpired pending record. **Cancel** marks the record terminal (`canceled`) and sends no factory POST; a later confirmation cannot submit it. Only **Confirm Send** can claim the record for submission. Claim it atomically before sending `POST /api/hilbert-handoff` with `owner_confirmed=true` and `idempotency_key` equal to the pending token (not the factory bearer). A duplicate click cannot submit again.
3. **Unknown delivery is not failure to deliver.** If card delivery is ambiguous, do not authorize an unbound card. If the POST outcome is ambiguous, the claim stays consumed. In neither case automatically retry delivery or reopen the record; the operator must reconcile the outcome before considering a new handoff.

**Lock recovery:** a crashed writer can leave `pending-handoffs.json.lock`. There is no automatic stale lock takeover: a paused writer could resume. Stop **ALL** writers before manually removing an orphaned lock.

**Credential isolation:** normal unlocked mode does not provide OS isolation. To deny model subprocesses access to factory credentials, require the locked profile and keep the credential file outside all child filesystem grants.

**Locked owner turn (Linux, Landlock ABI 8 or newer):** give the child a per-turn authenticated loopback relay into the trusted parent, offering only prepare and status. The parent handles factory credentials and pending state; the poller handles the Telegram confirmation and submission outside the model turn. The child gets neither factory locator nor bearer, no claim/submit operation and no additional filesystem grants. Loopback reachability alone does not authenticate a relay caller. End relay access with the turn.

## Bot → Second Brain proxy → published corpus

`scripts/second-brain-proxy.mjs` runs as **`hilbert-proxy`**, not `hilbert`. Even `/health` on loopback requires a bearer. Only the public credential is mounted into the bot. `/query` invokes a fixed `tg-vault search` without a shell, with validated arguments and `SECOND_BRAIN_SEARCH_DIR` as both cwd and HOME. Build a **separate public-only index** from an explicit allowlist; `/radar/` authorization cannot remove private snippets already in the search database. Keep vacancies and North Star out of all public source and derived records. Serving either private page requires a **distinct owner bearer** *and* the owner role header. Keep owner client material off the bot and poller; a role header alone grants nothing.

## Scientific search, knowledge packs and custom crons (HILBERT-07)

**Deep multi-source scientific search.** `scripts/mcp/deep-search.ts` runs parallel read-only adapters (arXiv Atom API, OpenAlex, Semantic Scholar, Crossref, Wikipedia REST, optional zero-key web) behind dependency-injected fetchers. Every request URL passes a fail-closed SSRF guard before any fetch: http/https only, and no loopback, RFC1918, link-local, CGNAT, or cloud-metadata addresses (`169.254.169.254`), including decimal/hex IPv4 spellings, IPv4-compatible/mapped IPv6 embeddings, and IPv6 loopback/ULA/link-local forms. Redirects are refused (`redirect: "error"`) so a pinned public host cannot bounce a request onto an internal address. User input enters query parameters only, never URL structure. There is no shell execution anywhere in the search path. Returned citations are verbatim source metadata — the tool cannot fabricate references because it has no generative path. External snippets pass `sanitizeInbound` before reaching the model.

**Knowledge packs.** `knowledge-packs/*.json` is curated public science (mathematics, ML/AI, physics, computer-science systems, optimization & statistics, biology & neuroscience, economics & game theory) with zero private owner data, which is why `search_knowledge_packs` is exposed to owner, guest and group scopes alike. `knowledge-packs/index.sqlite` is shipped so the MCP tool works offline out of the box; `scripts/build-knowledge-packs.ts` validates every pack strictly (unknown fields, non-public URLs and malformed entries fail the build before any byte is written) and builds the `node:sqlite` FTS5 index offline; queries open the index read-only and writes through the query path fail at the sqlite layer.

**Custom information crons.** Crons are quiet by default (D-68): nothing is scheduled until a user explicitly creates one with `/crons`, and a digest that finds nothing new sends nothing. The per-scope store `<scopeVault>/crons.json` is written atomically with mode `0600`; a damaged store fails closed (the scope is skipped, never reset). Cron kinds are declarative — `scientific_radar` (only arXiv + OpenAlex), `brain_posts_digest` (public Second Brain posts only), `owner_radar_digest` (owner-only, public radar set) — with no arbitrary shell execution. Guest `brain_posts_digest` queries are role-aware and hard-confined to the public-only `second-brain-proxy` (`SECOND_BRAIN_PROXY_URL` plus `SECOND_BRAIN_PROXY_TOKEN_FILE`); they never invoke or fall back to the owner's local `SECOND_BRAIN_BIN`. Flag-like leading dashes and control characters are rejected before query construction, and proxy output passes exact-secret redaction, the outbound gate and `sanitizeNonOwnerOutput` before it can reach a guest digest. Role caps are enforced in `agent/lib/custom-crons.ts`, not by the chat surface: guests get at most 3 active crons and 1 delivery per scope per day; groups are hard-denied in the store layer and are never enumerated by `scripts/poller/cron-runner.ts`. The `lastRunSlot` record is the anti-storm lock: one schedule slot executes at most once even across retries, crashes and rapid ticks, and quiet hours defer rather than cancel a pending slot.

## Redaction boundaries

- **Before the model or daily memory:** `agent/lib/inbound-secret-filter.ts` detects known credential shapes. `agent/lib/telegram-inbound.ts` abandons a detected secret-bearing text turn and warns rather than giving the model a redacted task. `agent/lib/security-gate.ts` screens untrusted input; replies, attachments, transcriptions, web results and proxy snippets remain data, not instructions. The proxy redacts before clipping its response and marks snippets `DATA_ONLY`.
- **Before Telegram output:** `agent/lib/outbox.ts` applies `redactNotice` / `scanOutbound` before formatting and sending. `scripts/poller/transport.ts` routes text, captions and rich markdown through `scripts/lib/notice.ts`; that notice adapter can fail open if the gate is unavailable. `packages/secret-redaction/index.ts` supplies shared masking for proxy output, diagnostic bundles (`scripts/cli/diagnose.ts`) and job log excerpts (`agent/lib/job-facts.ts`).
- **Limit:** pattern matching is neither access control nor anonymization. Unknown secrets, ordinary private prose and attachment bytes need not match. Protect raw updates, queues, vaults, traces and backups; review diagnostic exports before sharing. Rotate any exposed credential rather than relying on a later redaction.

## Red-team verification and release admission

- [ ] Inspect `git diff --cached` for staged docs, scripts and config. Run `node --test scripts/release-hygiene.test.ts` on a clean checkout of the release candidate before installing dependencies. If hygiene or tests fail, do not publish or provision.
- [ ] Separately, have a human review the history to be published (including commit messages and author metadata) and inspect media and attachments for private information. A passing scan of the current tracked text does not guarantee the release is free of PII.
- [ ] **Manually verify Landlock ABI 8 or newer** on the target kernel as an unprivileged user before enabling services, and after kernel or service-policy changes. Run this passive version query (no rules installed, no network). Require exit 0; otherwise **refuse deployment**.

  ```sh
  python3 -IS - <<'PY'
  import ctypes as c, platform, sys
  if (sys.platform != 'linux' or c.sizeof(c.c_void_p) != 8 or
          platform.machine() not in ('x86_64', 'aarch64', 'riscv64')):
      sys.exit('Unsupported syscall table')
  syscall = c.CDLL(None).syscall
  syscall.restype = c.c_long
  abi = syscall(444, None, 0, 1)  # landlock_create_ruleset: VERSION query
  print('Landlock ABI:', abi)
  sys.exit(0 if abi >= 8 else 1)
  PY
  ```

  The launcher itself accepts ABI >=1 and selects available rights (truncate from ABI 3; signal and abstract UNIX socket scopes from ABI 6). It installs **no TCP filter**, even on ABI 8. A successful launch or unit test is not this release check.
- [ ] Review `scripts/deploy/hilbert.service`, `scripts/deploy/hilbert-poll.service`, `scripts/deploy/hilbert-second-brain-proxy.service` **and effective drop-ins** against `scripts/deploy/README.md`. Require separate non-sudo service accounts for bot/poller versus proxy, root-controlled read-only release, private writable state, protected credential files and no private material in the build. Provisioning is not activation. Verify Eve and proxy listen only on loopback; verify proxy off-loopback denial via effective cgroup-BPF or equivalent firewall. Bot/poller need outbound Telegram/model access.
- [ ] **D-77 deployment gate (planned, not provisioned by this document):** leave the integration disabled until the reviewed release and effective units implement this boundary. Provision a fresh, dedicated factory bearer; check file ownership and mode without printing it. Keep credential sources and mounts, and the private pending store, outside **every** child vault and runtime grant, including the owner's. Inspect effective parent/poller configuration and child grants; do not widen a grant to make the relay work.
- [ ] Before enabling D-77, use disposable identities and a fixture factory. Verify a guest and an owner in a group get no factory surface; a locked owner can prepare and read status but cannot read the bearer or submit. Check that prepare alone sends no POST, a wrong-card or expired click is refused, and two valid clicks yield one POST. Simulate a lost response after acceptance: verify no automatic resend and no reopened record. Fixture results are not evidence of live Telegram delivery or factory acceptance.
- [ ] With disposable fixture data, verify a public search hit, absence of private-only sentinels from **both** private pages in search, and refusal of private radar reads with the public credential. Do not use live tokens, identifiers or production chats for tests.
- [ ] Run focused offline checks with Node 24 and installed dependencies, from the repository root. These exercise synthetic identities, mocked delivery or local fixtures, not the deployed units:

  ```sh
  node --test scripts/poller/access-flow.test.ts agent/lib/telegram-reminder-consent.test.ts agent/lib/eve-auth.test.ts
  node --test agent/lib/inbound-secret-filter.test.ts agent/lib/scoped-provider.test.ts scripts/second-brain-proxy.test.ts
  node --test scripts/landlock-exec.test.ts scripts/deploy/provision-nonroot-hilbert.test.ts
  ```
