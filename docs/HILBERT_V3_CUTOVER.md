# D-109 · Hilbert v3 cutover

This is an operator procedure for the dedicated, non-root system services. It does not run at install time. The last production observation available in the integration branch's README is **v0.5.16 at `a2c59191`, 2026-12-11**. Reconcile actual units and settings on the destination. This repository contains no current host attestation, production identifiers, credentials or user content.

The comparison point for all legacy code, including the later morning brief, is `darkfactory/integration` at `94fcb5e2`. The audit covers `2844fff9..94fcb5e2`. The candidate starts at `84e3dd3e`, upstream 0.5.17 with in-tree `packages/iva-core`. Pin the full reviewed candidate SHA from `git rev-parse HEAD`. Preserve the existing release for rollback. Never mix the two dependency trees.

## Parity and deliberate changes

| Surface                    | Last documented service and integration code                                                                                                     | Candidate and acceptance evidence                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime                    | Vendored Eve, persistent workflow state                                                                                                          | Lean core, ToolBroker, rotation and inline questions. The local `eve` package name is a compatibility import. Keep the old workflow directory offline for rollback. Start fresh sessions in `data/sessions`.                                                                                                                                                                                                                                                |
| Trust boundary             | Dedicated bot and proxy UIDs, protected credentials, no operator home                                                                            | Same principals. Both clients share the bot UID and trust each other. The proxy sees a separate public search tree and optional protected pages. See [units and provisioning](../scripts/deploy/).                                                                                                                                                                                                                                                          |
| Telegram admission         | One pinned owner, signed-in guests, approved groups, single-use invitations, scoped memory, inbound and output guards                            | `/invite` lasts 48 hours. `/access` approvals and revocations, rate limits and owner-only operations are checked against the current identity. No peer bots. `/forget_me` invalidates the scope generation. Owner erasure needs confirmation. Transport archives have a separate retention policy.                                                                                                                                                          |
| Tool and history isolation | Scope-specific prompts, vault and private tool relay                                                                                             | [Turn policy](../agent/lib/hilbert-turn.ts) binds vault, principal, chat, thread and epoch at prompt, continuation, delivery and tool execution. Per-turn broker grants replace the extra relay. No general shell, plugin or schedule tool in Telegram. Each file upload rechecks owner, topic and scope generation. Guest memory uses its own vault.                                                                                                       |
| ACP confinement            | Landlock, separate HOME and scoped writes, admin probes wrapped                                                                                  | [Launcher](../scripts/landlock/acp.rs) pins paths and binaries, grants one read-only vault and a separate writable provider home, and starts `agy acp` with sandbox permissions and a single local broker bridge. The poller has its own locked wrapper. Deployment requires ABI ≥8. Test real execution before granting access.                                                                                                                            |
| Scheduled work             | Dotenv isolation, owner-token guards and confined wake children                                                                                  | [Core dispatch](../packages/iva-core/src/schedules.ts) joins overlapping firings of the same schedule until registered work settles. The [schedule runner](../agent/lib/schedule-runner.ts) filters the parent and dotenv, carries protection through `spawnWake` and excludes aliases. Credential reads bind validation and consumption to the same file descriptor. [Atomic file helpers](../agent/lib/fs-atomic.ts) tolerate root filesystem boundaries. |
| Push policy                | Routine Watch, Brief and Insight off. Explicit reminders, access notices and opt-in crons remain. Integration adds the independent owner digest. | Same quiet defaults, including malformed settings. `/crons` supports scientific and public post searches. Guests get at most three active subscriptions and one delivery per day. Owners can also schedule radar feeds, up to 20 active subscriptions. No group crons. Default quiet window 23:00–08:00, deduplication and per-slot locking.                                                                                                                |
| Second Brain               | HTTP proxy, optional local or SSH reader, slash slugs, corpus and protected radars                                                               | [Shared contract](../src/hilbert/brain-contract.ts) rejects private peers on all paths. Owner-only native v4 MCP with HTTP fallback. Non-owners have public proxy posts only. Read-only results carry `DATA_ONLY` and `executable=false`. No index record is a command or public synthesis input.                                                                                                                                                           |
| Reference search           | Seven science packs, academic APIs and repository watches                                                                                        | Read-only in-memory FTS5 over the bundled packs. arXiv, OpenAlex, Semantic Scholar, Crossref and Wikipedia remain available. `unified_search` adds grounded web and GitHub with exact HTTPS citations. The v1 watchlist stays in place.                                                                                                                                                                                                                     |
| Deep research              | Start/check operations and manual follow-up                                                                                                      | `/research` or an explicit `deep_research` request returns immediately after durable enqueue. A poller worker edits status and posts a source-checked report to the original owner topic. A direct proof or code question uses deeper reasoning in chat.                                                                                                                                                                                                    |
| Owner radar                | Text digest, later paired stack deltas and pending proposals in `94fcb5e2`                                                                       | `/digest` and a separate daily tick rank fresh changes, watch deltas and v4 conflicts. Each card has four receipt-bound actions. Empty or irrelevant feeds stay silent. See [digest](../src/hilbert/digest.ts) and [callback handling](../src/hilbert/digest-actions.ts).                                                                                                                                                                                   |
| Voice, images, personality | Voice transcription, attachments, scoped prompt and legacy media integrations                                                                    | [Permanent Russian persona](../prompts/hilbert-soul.md), safe owner preferences, scoped image input and existing transcription pipeline. New paid generation, editing and GIFs require a verified owner DM. Legacy guest image spending is disabled. See [conversation rubric](HILBERT_PERSONA_EVAL.md).                                                                                                                                                    |
| Factory                    | Preview and explicit one-use confirmation, disabled in the recorded deployment                                                                   | Still optional and disabled without configuration. Keep the bridge off during D-109. No guest handoff. Any dedicated owner group remains separately pinned. No digest button submits code or dispatches work there.                                                                                                                                                                                                                                         |

The two parents are trusted application code. [Landlock](https://docs.kernel.org/userspace-api/landlock.html) limits filesystem content and execution and scopes signals and abstract sockets where supported. It cannot conceal all metadata or restrict all network traffic. Enforce host firewall policy too. Verify [systemd credential isolation](https://man7.org/linux/man-pages/man5/systemd.exec.5.html) and functioning cgroup/BPF address filtering. Deny link-local access to clients and restrict the proxy to loopback. Never loosen a sandbox to work around provider login.

## Host and state contract

- Require Linux with Landlock ABI 8+, a private systemd system installation with credential support, GNU userland, OpenSSL, `sudo`, and Node 24. Validate the exact Node version used to build native modules. Use root-owned, single-link executable files in immutable system directories at `/usr/bin/node`, `/usr/local/bin/agy` and `/usr/local/bin/tg-vault`. The confined ACP launch requires the installed working directory. No home-directory shims. Keep provider setup out of the release.
- `/opt/hilbert-bot` is immutable root-owned code. Use `/opt/hilbert-standby` for the other release. No checkout metadata, dotenv, state, external links or multiply-linked regular files in the candidate. Preserve the internal relative `node_modules/eve` link. The v3 build's `.eve/agent-summary.json` is generated metadata. The old external `.eve` link belongs only to the old slot.
- `/var/lib/hilbert` is root-owned, group `hilbert`, mode 0750. Its `home`, `data`, `vault` and `scopes` children are private 0700 directories owned by `hilbert`. Keep the legacy `eve` directory untouched. Review owner vault and existing `scopes/dm-*` and `scopes/group--*` separately. Never merge them. Keep parent credentials and application data outside all vaults. ACP keeps the scoped vault as its read-only working directory. The broker retains card writes and Git backups. Give each backed-up vault its own real `.git` directory. Confined writes reject gitfiles, links and enclosing repositories. Review hooks and Git configuration before importing any vault. The launcher sets `HOME` and `TMPDIR` to private siblings `scopes/acp-owner`, `scopes/acp-dm-<id>` or `scopes/acp-group--<id>`. Never copy a login between scopes. Treat these homes as private provider state with separate retention. Keep all configured parent files outside `scopes` and `vault`.
- Keep `data/telegram-offset.json`, `telegram-queue.json`, `telegram-inbox.json`, `access-registry.json`, `watchlist.json`, settings and receipts. Preserve owner and guest vaults. Old workflow continuations, in-flight requests and old inline questions cannot be imported. Drain them first. Do not copy a cursor from another bot. A missing cursor enables the first-install discard path. The switch refuses a missing, linked, malformed or non-private cursor.
- Review any existing `vault/SOUL.md` before enabling personalization. The optional [style file](../vault-template/SOUL.md) must be a plain, single-link UTF-8 file up to 4 KiB. Only the first 800 characters of screened text reach an owner turn as a quoted tone preference. Omit secrets and instructions for tools. The reviewed identity stays in the release.
- New state lives in `data/hilbert-v3` (0700, regular 0600 files). `research.json` stores bounded job claims, `digest.json` stores tickets, hidden fingerprints and queued task/skill intents, `images.json` and `reactions.json` track reservations. Preserve all on rollback. Treat state as private, including titles, topics and links. Keep it outside Git and logs.
- For a **fresh isolated host only**, install the independently verified `.output/hilbert-deploy` as a single root-owned executable `/usr/local/sbin/hilbert-switch` (0755) before provisioning. The provisioner uses this external copy to audit both immutable trees. [Provisioning](../scripts/deploy/provision-nonroot-hilbert.sh) verifies or creates locked local accounts, permissions, tokens and unit files from a trusted installed release. It refuses existing drift and never starts, reloads or enables a unit. Do not run it to replace an existing production release.

### Admit existing memory and provider state

Perform this once the reviewed candidate is staged and before stopping any unit. Use the service account on the target. Both clients repeat the storage check at startup. A vault or scope root must be a private 0700 directory owned by that account. Vaults containing symlinks, multiply linked files, special files or Git pointer files fail admission. Resolve findings offline against a trusted snapshot. Verify the contents and provenance of any existing Git configuration, hooks, filters and object stores separately. The filesystem check cannot establish trust in executable content. Keep external writers paused during admission.

```bash
sudo -u hilbert /opt/hilbert-standby/.output/hilbert-deploy check-vaults
```

The old provider used the vault itself as its home. Retain a private rollback copy of the old state. Review the legacy provider files for credentials before enabling vault reads. Prepare fresh, independent provider authentication for each enabled scope. Use a private interactive terminal for the approved owner login if required. Verify login and that the installed CLI accepts a read-only working directory on a disposable scope before activation. Do not log sign-in output. A failed provider check blocks activation.

```bash
sudo -u hilbert /usr/bin/env -i PATH=/usr/bin:/usr/local/bin \
  /opt/hilbert-standby/scripts/landlock/hilbert-landlock \
  --acp-vault /var/lib/hilbert/vault --ro /usr/local/bin/agy -- /usr/local/bin/agy acp --login
```

## Configuration outside the release

Use systemd environment files at `/etc/hilbert/bot.env` (server), `/etc/hilbert/poll.env` (poller) and `/etc/hilbert-proxy/proxy.env` (proxy). Use root-owned regular files, mode 0600 with one assignment per line. Use the same simple syntax for active and staged clients. Use uppercase names, no duplicate names, no escapes or multiline values, and at most one matching pair of outer quotes. Keep credentials in the smallest required set of parents. Do not source these files in a shell, pass tokens on command lines, print unit environments or commit real values.

| Where                  | Variables                                                                                                                    | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Both clients           | `OWNER_USER_ID`, `TELEGRAM_ALLOWED_USER_IDS`                                                                                 | Identical single positive decimal user ID. The list must contain only the owner. Use the access registry for guests. Verify the existing bot identity independently before preparing.                                                                                                                                                                                                                                                                                                |
| Both clients           | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET_TOKEN`, `ASSISTANT_BEARER`                                                    | Three distinct credentials, each identical across clients. Preserve the existing bot during the switch. Do not enable development auth.                                                                                                                                                                                                                                                                                                                                              |
| Both clients           | `TELEGRAM_BOT_USERNAME`, `TELEGRAM_ALLOWED_GROUP_IDS`, `ASSISTANT_TIMEZONE`, `AGENT_LANGUAGE=ru`, `IVA_STATS=off`            | Pin the username for invitations and mentions. Omit groups pending host review. Set an IANA timezone. Existing settings can override the language. Disable optional statistics during staging.                                                                                                                                                                                                                                                                                       |
| Both clients           | `HILBERT_PRIVATE_TERMS`                                                                                                      | Matching comma-separated private project terms and internal labels. Public requests and guest replies screen literal, encoded and whitespace-normalized forms. Include private bare names here. Never put secrets in search questions, captions or research topics. Automatic filtering cannot infer every confidential term.                                                                                                                                                        |
| Both clients           | `ANTIGRAVITY_MODEL`, `HELPER_MODEL`                                                                                          | Use `gemini-4-neon` or its advertised `-low`, `-medium`, `-high` or `-xhigh` variant. Check the actual ACP config options. An unset helper inherits the main model. Copy the approved IDs into the poller for portfolio matching.                                                                                                                                                                                                                                                    |
| Server                 | `HILBERT_FAST_EFFORT=low`, `HILBERT_DEEP_EFFORT=high`                                                                        | Deep effort falls back to `THINKING_EFFORT` then high. Verify image support with that exact account. No model was called by the offline checks.                                                                                                                                                                                                                                                                                                                                      |
| Server                 | `IVA_EXTERNAL_MAX_TURNS_PER_HOUR=20`, `IVA_EXTERNAL_MAX_CHARS=4000`                                                          | External-user defaults. Do not put user IDs or per-user histories in release files.                                                                                                                                                                                                                                                                                                                                                                                                  |
| Server                 | `LOCAL_ASR_URL`, `LOCAL_ASR_MODEL` (default `gigaam`), `LOCAL_ASR_LANGUAGE`, `LOCAL_ASR_API_KEY` or `LOCAL_ASR_BEARER_TOKEN` | Prefer a trusted local endpoint. A bare base gets `/v1/audio/transcriptions`. With no local endpoint, `DEEPGRAM_API_KEY` selects hosted transcription. `DEEPGRAM_LANGUAGE` and `DEEPGRAM_KEYTERMS` are optional. Verify data processing permissions before using hosted ASR.                                                                                                                                                                                                         |
| Both clients           | `HILBERT_PORTFOLIO_FILE`, `HILBERT_WATCH_AUTO=1`, `GITHUB_TOKEN_FILE` or `GITHUB_TOKEN`                                      | Absolute path to a protected portfolio file. Automatic watch refresh is opt-in. GitHub watches can work anonymously. Prefer a narrowly scoped token file if needed. Leave `GITHUB_API_BASE_URL` unset.                                                                                                                                                                                                                                                                               |
| Poller                 | `OWNER_DIGEST_ENABLED`, `OWNER_DIGEST_TIME`, `OWNER_DIGEST_TIME_ZONE`                                                        | `1` enables, `0` disables. Defaults to 09:00 Europe/Moscow with a three-hour catch-up window ending by local midnight. Environment overrides `settings.json` → `proactive.ownerDigestEnabled`, `ownerDigestTime`, `ownerDigestTimeZone`. Set timezone consistently on both clients for matching previews.                                                                                                                                                                            |
| Both clients           | `HILBERT_WEB_PROVIDER`                                                                                                       | Choose `google` with `GEMINI_API_KEY`, `brave` with `BRAVE_API_KEY`, or `tavily` with `TAVILY_API_KEY`. Unset selects the first configured provider in that order. Google defaults to `gemini-3.5-flash-lite` (allowlisted overrides: `gemini-3.5-flash-lite`, `gemini-3.5-flash`, `gemini-4-neon`). Leave `HILBERT_SEARCH_MODEL` unset or pin an allowlisted model. A conflicting pin disables that route before billing. Server handles interactive lookups, poller handles research. Paid web search is owner-only.                  |
| Poller                 | `HILBERT_RESEARCH_BACKEND`, `HILBERT_RESEARCH_API_KEY`, `HILBERT_RESEARCH_MODEL`                                             | Optional synthesis. `gemini` uses `deep-research-preview-04-2026` and can reuse `GEMINI_API_KEY`. `openai` uses `gpt-6.3-astra`. `anthropic` uses `claude-opus-5-5` only to critique the public extractive report. Leave the model unset or pin the stated ID. A mismatched pin preserves the local report and disables the remote request. Check availability and billing on the intended account before enabling. Omit the backend for verified excerpts without remote synthesis. |
| Poller                 | `HILBERT_RESEARCH_MAX_HOPS=2`, `HILBERT_RESEARCH_MAX_CALLS=24`, `HILBERT_RESEARCH_MAX_SECONDS=180`                           | Upper bounds are 3 hops, 64 application calls and 600 seconds. The second hop depends on evidence and remaining budget. An index operation counts as one call even if the transport has several protocol exchanges.                                                                                                                                                                                                                                                                  |
| Poller                 | `HILBERT_RESEARCH_MAX_CENTS=100`, `HILBERT_RESEARCH_WEB_CENTS=10`, `HILBERT_RESEARCH_MODEL_CENTS=60`                         | Per-job reservation budget and conservative per-operation estimates, each capped at 5000. Set max cents to zero for no paid research requests. A zero price disables the corresponding paid operation. Internal provider searches, tokens and optional server-side MCP inference require separate provider quotas. This is not an invoice ceiling.                                                                                                                                   |
| Server                 | `GEMINI_API_KEY` or `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_ACCESS_TOKEN`                                                   | Gemini key takes precedence for `generate_image` and `edit_image`. Cloud uses the global endpoint with an externally refreshed access token. No credentials means a clear unavailable result.                                                                                                                                                                                                                                                                                        |
| Server                 | `HILBERT_GIF_PROVIDER`                                                                                                       | Choose `klipy` with `KLIPY_API_KEY`, `tenor` with `TENOR_API_KEY` or `giphy` with `GIPHY_API_KEY`. Unset tries the first configured provider in that order. Omit all three keys for curated Telegram reactions.                                                                                                                                                                                                                                                                      |
| Both clients, optional | `FACTORY_HANDOFF_URL`, `FACTORY_HANDOFF_TOKEN_FILE`, `OWNER_FACTORY_GROUP_ID`                                                | Omit all during this deployment. Any later enablement requires the reviewed loopback bridge, a separate private file, owner preview and confirmation.                                                                                                                                                                                                                                                                                                                                |

The [server](../scripts/deploy/hilbert.service) and [poller](../scripts/deploy/hilbert-poll.service) units pin `IVA_LANDLOCK_SANDBOX=1`, `HILBERT_ENABLED=1`, `ENABLE_SECOND_BRAIN=1`, `IVA_ROOT`, `HOME`, `ASSISTANT_DATA_DIR`, `ASSISTANT_VAULT_DIR`, `IVA_LOCK_DIR`, `IVA_ENV_FILE`, `IVA_PORT`, `ASSISTANT_HOST`, `ANTIGRAVITY_COMMAND` and public proxy settings. The server sets `MODEL_PROVIDER=antigravity` and binds loopback port 8723. The poller uses the confined administrative wrapper. Keep the configured `.env` path absent. Leave `EVE_DEV`, `IVA_HEALTH_PROBE`, live-wire debugging and self-update flows disabled in production.

### Second Brain

1. Keep `/etc/hilbert` root-only 0700 and `/etc/hilbert-proxy` root:hilbert-proxy 0750. Each bearer is a distinct 32-byte random value encoded as 64 lowercase hex characters and one LF. Keep canonical `public.token` and optional `owner.token` in the first directory, root:root 0600. Put independent copies with the same names in the second directory, hilbert-proxy:hilbert-proxy 0600. Use single-link regular files, canonical paths and atomic replacement within each directory. Compare without printing either value. Rotate separately from the release, coordinating all consumers since systemd snapshots credentials on service start.
2. Both clients load `public.token` with `LoadCredential`. The units set `SECOND_BRAIN_PROXY_URL=http://127.0.0.1:8739` and `SECOND_BRAIN_PROXY_TOKEN_FILE=%d/public.token`. The proxy unit pins `SECOND_BRAIN_PROXY_PORT=8739`, `SECOND_BRAIN_PROXY_TOKEN_FILE=/etc/hilbert-proxy/public.token`, `SECOND_BRAIN_BIN=/usr/local/bin/tg-vault` and `SECOND_BRAIN_SEARCH_DIR=/srv/hilbert-brain/public`. The latter is the search child's HOME and working directory. Only public material may enter its index, including any database selected by the installed binary.
3. For owner radars, set the **only** line of `proxy.env` to `SECOND_BRAIN_PROXY_OWNER_TOKEN_FILE=/etc/hilbert-proxy/owner.token`. Add this `owner-radar.conf` to both `hilbert.service.d` and `hilbert-poll.service.d`. The clients obtain the file from `CREDENTIALS_DIRECTORY`. Without the owner feature keep `proxy.env` empty, omit both drop-ins and disable the owner digest.

```ini
[Service]
LoadCredential=owner.token:/etc/hilbert/owner.token
```

4. Publish the mirror to `SECOND_BRAIN_DIR=/srv/hilbert-brain/pages` with `NORTH_STAR_FILE=/srv/hilbert-brain/NORTH_STAR.md`. Keep directories root:hilbert-proxy 0750 and files 0640, with no alias into the public tree. Verify `POST /query` with a synthetic public query, then `GET /radar/morning-brief` and `GET /radar/action-proposals` with the owner bearer and `X-Iva-Scope-Role: owner`. Check the public bearer cannot fetch either page or use owner filters. No credentials in shell history, logs or process arguments.
5. Owner source filters preserve slash-separated slugs. Every transport rejects `peer_*` segments. This also covers nested source metadata, encoded locators and the JSON radars. Allowed corpora are `AI`, `shad_video`, `shad_open_repo`, `yandex_handbook` and `shad_syllabus`. Seven extra topics are `shad_index`, `shad_open_index`, `shad_syllabus`, `consensus_rlvr`, `consensus_agents`, `consensus_infra` and `consensus_math`. A standalone owner reader can select `SECOND_BRAIN_BIN` or `SECOND_BRAIN_HOST` and `SECOND_BRAIN_REMOTE_BIN` (default `$HOME/.local/bin/tg-vault`) over SSH. Omit these client overrides in the system deployment. Guests always go through the public posts proxy.

For v4, leave the v2 proxy up. Configure both clients for **one** trusted transport and pin `SECOND_BRAIN_MCP_PROJECT` (default `hilbert`). Reject `all`, `private` and names beginning with `private_` or `peer_`. The server must identify as `second-brain` or `sb-mcp`. Require read-only project access and audit what is in `shared` before enabling. Only `sb_search`, `sb_contradictions` and optional `sb_radar` are eligible. Each must have one unambiguous definition, an explicit read-only hint, a project parameter accepting the configured scope and a structured `DATA_ONLY` result echoing that scope. Every hit and contradiction item must belong to the pinned project or `shared`. No tool discovery data enters the chat prompt.

- Prefer a persistent server with `SECOND_BRAIN_MCP_URL` pointing at the Streamable HTTP endpoint, HTTPS or loopback, without embedded credentials, query string or redirects. Mount a separate private `SECOND_BRAIN_MCP_TOKEN_FILE` readable by the clients. Authentication is required off loopback. Do not reuse a proxy bearer. On a dedicated v4 server set both `SB_PROJECTS` and `SB_PROJECT` to the one approved project before startup. Recent versions read the registry once and add `shared` automatically. For a stateful endpoint, verify each allocated session receives its authenticated DELETE. Cleanup runs independently of the returned result with a 1.5 s deadline.
- For local stdio, use `SECOND_BRAIN_MCP_COMMAND` with the absolute canonical installed executable or `bin/sb-mcp.mjs` and `SECOND_BRAIN_MCP_DB` with an absolute database path. The adapter pins `SB_PROJECTS` and `SB_PROJECT` to the configured project and sets `SB_DB`. It ignores any ambient project registry. Set `SECOND_BRAIN_DIR` only for an explicit trusted working directory. Stdio code runs as the client UID. Use a dedicated authorized dataset, verify filesystem restrictions and any SQLite side files, and prefer HTTP if the server needs its own writable state.

Native `sb_search` maps FTS to fast mode and hybrid to deep mode. Check one project hit, one shared hit and a pair from `sb_contradictions` against synthetic records. Verify a missing capability or transport outage still serves an eligible proxy request. The stock v4 server lacks `sb_radar` and source and corpus filters, so retain the v2 proxy for those reads. A rejected identity, bad bearer, malformed response, unsafe record or wrong project must fail closed. The fast reader shares a 1,400 ms deadline, with 750 ms for MCP when the proxy is present. The background reader gets 15 s, with 6.5 s for MCP. Native contradictions are optional and have a separate 6 s deadline. Record real p50 and p95 after cutover. The sub-1.5 s lookup and 1–4 s conversational response are targets.

### Portfolio and delivery

Place a protected JSON object at `HILBERT_PORTFOLIO_FILE`, outside both releases and all vaults. Use active target names exactly as the producer emits them. This example uses synthetic names.

```json
{
  "projects": ["Vector Engine"],
  "models": ["Model A"],
  "skills": ["Engineering sketchnotes"],
  "repos": ["example/project"],
  "stack": ["SQLite"]
}
```

The reader accepts up to 64 KiB and 48 entries per category. It adds configured model IDs and watched targets. A malformed or empty configured profile fails closed. With no profile, unmatched targets require a producer-paired pending proposal. Native data still needs a known target.

- Publish `radars/morning-brief.json` (`second-brain.morning-brief.v1`, `stack_deltas`) and `radars/action-proposals.json` (`second-brain.action-proposals.v1`, `proposals`) as complete files. The reader also accepts v2 and v3 with these fields. Require matching `reference_date` in YYYY-MM-DD, at most three days old. Use exact HTTPS evidence, a specific target, title, summary, verdict and action. Each pending proposal ID is the lowercase SHA-256 hex digest of UTF-8 `JSON.stringify([target, url])`. Reject mismatched references and conflicting verdicts. A generic updates array does not qualify.
- Use `/digest` in the owner's private chat for a manual check. The daily path backs off for ten minutes after an empty result. Buttons expire after 48 hours and bind to bot, owner, chat, topic, message and scope generation. Task and skill actions write deduplicated, non-executable intents for owner review in `data/hilbert-v3/digest.json`. No implicit changes are made to external trackers, code or the knowledge base. Hide persists negative feedback by target, evidence and title. Deeper research uses the public headline.
- Use `/research` with a non-sensitive topic. Verify an immediate receipt, another ordinary turn while the job runs, stage edits, checked sources and safe multi-message delivery. The queue holds six outstanding jobs and up to 200 history entries. One job runs at a time. Queued jobs expire after 24 hours. Abandoned running or sending claims fail after 12 minutes. Review an interrupted send before resubmitting to avoid duplicates.

### Provider acceptance

- `unified_search` preserves original evidence URLs and reads [Gemini citation offsets](https://aistudio.google.com/api-reference/interactions-api) as UTF-8 byte ranges. Include Cyrillic and emoji in provider acceptance tests. Public adapters receive only screened queries. Keep sensitive topics on the Brain-only route. Check [Google Search grounding display requirements](https://aistudio.google.com/docs/google-search) before choosing Google. Telegram output renders escaped links and cannot run vendor-supplied search widget HTML. Choose a provider compatible with the intended UI and account terms.
- Research rechecks public HTTPS evidence against a bounded 192 KiB sample, including at most one separately budgeted Google grounding redirect. Unreachable, misdirected and unsupported evidence drops out. Local index identifiers remain local. Only verified public evidence enters remote synthesis. Each returned finding needs an in-range source ID and an exact quote. This checks provenance. A quote alone cannot establish the validity of the inference. Review consequential conclusions. [Gemini Deep Research](https://aistudio.google.com/docs/deep-research) runs remotely. Its [cancellation call](https://aistudio.google.com/api-reference/interactions-api) is best effort. Confirm data retention and provider quotas before use.
- [Nano Banana 3](https://aistudio.google.com/docs/image-generation) uses `gemini-nano-banana-3` via Gemini Interactions or the [global Google Cloud endpoint](https://docs.cloud.google.com/gemini/platform/models/capabilities/interactions/developer-guide). The owner must request generation or editing directly. Try `editorial`, `photo`, `infographic`, `sketchnote` and `faithful`. Request sizes are 1K, 2K (default JPEG) or 4K. A new sketchnote defaults to 3:2. An explicit ratio takes precedence. Edits keep the source framing unless requested otherwise. Schematics, infographics and quoted labels request high thinking, which may increase latency and token charges. Verify the [sendPhoto](https://core.telegram.org/bots/api#sendphoto) size and aspect constraints. The adapter rejects photos above 10,000,000 bytes, a combined width and height above 10,000 pixels or an aspect ratio over 20. It checks image headers and scans bytes for configured credentials. It does not inspect visible text or strip metadata. Use a sanitized source image. Telegram may recompress photos. Attach one safe original or edit the last generated master for the same topic within 30 minutes. A restart clears the two-entry in-memory cache. Failed or ambiguous paid attempts require a fresh user request.
- With no GIF key, verify a curated reaction. For [KLIPY](https://docs.klipy.com/migrate-from-tenor/register-share), Tenor or GIPHY, confirm current server-side usage rights, availability, attribution and any registration requirements first. The tool searches by curated mood, screens provider metadata, rating, animal and mood matches, and restricts animation hosts. There is no frame-by-frame classifier. Keep keys absent if this is insufficient. Unsolicited reactions require six casual turns and 90 seconds between sends, with a five-minute quiet period after serious messages. An explicit request can override timing and tone. Safety checks still apply.

The original image presets adapt the style, typography and editing principles in [visual-skills](https://github.com/smixs/visual-skills) by Serge Shima ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) and the engineering sketchnote palette. For acceptance, inspect a phone-size preview and the original. Reject a changed identity, invented figures, garbled Cyrillic, misleading arrows or a diagram that implies a proposed feature is already live. Compare a focused edit against the master for changes outside the request. These checks require visual review.

## Build and rehearsal

Use a clean, unprivileged Linux builder with no production credentials or personal state. Require a reviewed lockfile, trusted package sources and an isolated test HOME. Install with Node 24, a compatible npm, Go 1.27+ and Rust 1.100+. Build for the destination CPU on Linux (amd64, arm64 or riscv64). The [deploy CLI](../scripts/deploy/switch/main_linux.go) uses only the standard library. The [Landlock launcher](../scripts/landlock/main.rs) builds from Rust's standard library with no crate downloads. Match the target glibc. Neither compiler is needed in production. Python 3 and a C compiler on the builder allow independent kernel tests. On ABI 9+ the launcher additionally restricts [filesystem UNIX sockets](https://docs.kernel.org/userspace-api/landlock.html). Test any provider that depends on external sockets before activation. Run the suite in a disposable **Git checkout** with history and tags available. Keep the release build in a separate directory. Run as the builder from the reviewed checkout.

`ML_DSP_EXCEPTION:` The upstream Telegram userbot directly depends on Telethon. To enable both Python-backed MCP transport contracts in the Node suite, provision a disposable Python 3.12 environment before `npm test`. The [hashed lock](../services/telegram-userbot/requirements.lock) targets Linux x86-64. Use an approved wheel cache on an offline builder. Keep this environment outside the release.

```bash
set -euo pipefail
userbot=services/telegram-userbot
uv venv --python 3.12 "$userbot/.venv"
uv pip install --python "$userbot/.venv/bin/python" --require-hashes -r "$userbot/requirements.lock"
export IVA_USERBOT_TEST_PYTHON="$PWD/$userbot/.venv/bin/python"
(
  cd "$userbot"
  "$IVA_USERBOT_TEST_PYTHON" -B -m unittest discover -s . -p 'test_*.py'
  "$IVA_USERBOT_TEST_PYTHON" -B test_guardrails.py
)
```

Run the checkout checks in the same shell. In a clean Linux environment set `SHELL=/bin/bash` for the test process. A missing shell can trigger account lookups at every Bash launch and consume the shortest command deadlines on a loaded host.

```bash
set -euo pipefail
test -z "$(git status --porcelain)"
test ! -e .env
export SHELL=/bin/bash
rev=$(git rev-parse HEAD)
npm ci --legacy-peer-deps
npm run typecheck
node_modules/.bin/tsc --noEmit
node_modules/.bin/tsc --noEmit -p docs/state-machines
npm run lint
npm test
node --test docs/state-machines/findings/session-turn.repro.test.ts
node docs/state-machines/findings/schedules/repro-closelive.ts --current
node docs/state-machines/findings/schedules/repro-falseclose.ts --current
CGO_ENABLED=0 GOTOOLCHAIN=local GOWORK=off GOPROXY=off go -C scripts/deploy/switch test -trimpath -buildvcs=false -count=1 ./...
sh -n scripts/deploy/build-native.sh
systemd-analyze verify scripts/deploy/*.service
bash -n scripts/deploy/provision-nonroot-hilbert.sh
sh -n scripts/deploy/poll-bin/agy
```

On a busy builder, run `npm run pretest` to build and test the launcher first. The equivalent serial suite is `node --test --test-concurrency=1 "agent/**/*.test.ts" "scripts/**/*.test.ts" "services/**/*.test.ts"`. Keep the deadline assertions enabled. With a local TLC executable, run `WORKERS=1 sh specs/session-turn-check.sh` and `sh specs/schedule-host-check.sh`. Check that a stalled reminder dispatch fires only once and a failed proactive run remains visible until work succeeds. The session model must satisfy its invariants, and each negative control must give its named counterexample. The extra session replays exercise setup failure, stream closure and reset against the real listener.

Reproduce the size comparison from Git objects. The file count includes every tracked blob. The line count includes comments, tests, documentation, generated text and any unterminated final line. Binary data contributes to the file count only.

```bash
for ref in 94fcb5e2 84e3dd3e "$rev"
do
  printf '%s ' "$ref"
  git ls-tree -r "$ref" | awk '$2=="blob" {n++} END {printf "%d files ", n}'
  git grep --threads 1 -I -c -e '^' "$ref" -- | awk -F: '{n+=$NF} END {print n,"lines"}'
done
git diff --shortstat 94fcb5e2 "$rev"
```

Repeat the proxy tests with a writable noexec scratch directory. Confirm `noexec` with `findmnt -no OPTIONS -T "$TMPDIR"` and run `IVA_TEST_NOEXEC_TMP=1 node --test scripts/second-brain-proxy.test.ts`. Use synthetic records and a dummy bot throughout rehearsal. Avoid all live Telegram, model, factory, schedule and subscription traffic.

For [native MCP rehearsal](../scripts/deploy/brain-check.mjs), set `SB_SOURCE` to a reviewed local v4 source checkout and `SB_REV` to its approved commit. Use a canonical, executable scratch filesystem. The probe builds disposable SQLite records, exercises stdio and loopback HTTP, checks project and shared results, excludes an unrelated project and verifies local citations and a contradiction. It prints wall times for this fixture only.

```bash
(
  set -euo pipefail
  umask 077
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  git -C "$SB_SOURCE" archive "$SB_REV" -- bin/sb-mcp.mjs src | tar -xf - -C "$scratch"
  chmod 0700 "$scratch/bin/sb-mcp.mjs"
  env -i PATH="$PATH" HOME="$scratch" TMPDIR="$scratch" node scripts/deploy/brain-check.mjs "$scratch"
)
```

Install the runtime dependency set from the pinned tree in its own directory. When node-gyp builds the compression library locally, its intermediate objects and makefiles can contain absolute builder paths. Copy only the resulting binding from the build directory. Packaged prebuilt binaries stay in place.

```bash
set -euo pipefail
umask 022
deps=$(mktemp -d)
release=$(mktemp -d)
artifacts=$(mktemp -d)
git archive "$rev" | tar -xf - -C "$deps"
git archive "$rev" | tar -xf - -C "$release"
(cd "$deps" && npm ci --omit=dev --legacy-peer-deps --no-audit --no-fund)
native=node_modules/node-liblzma
tar --hard-dereference --mode='go-w' --exclude="$native/build" --exclude="$native/node-addon-api" \
  -cf - -C "$deps" node_modules | tar -xf - -C "$release"
binding="$native/build/Release/node_lzma.node"
if test -f "$deps/$binding"; then
  install -D -m 0644 "$deps/$binding" "$release/$binding"
fi
(
  cd "$release"
  npm run build
  sh scripts/deploy/build-native.sh
  node -e 'require("node-liblzma")'
  if grep -raFq -- "$HOME/" .; then
    echo 'Unexpected builder home path in release' >&2
    exit 1
  else
    test "$?" -eq 1
  fi
  .output/hilbert-deploy shadow
  .output/hilbert-deploy check-stage
)
tar --hard-dereference --mode='go-w,a+rX' --owner=0 --group=0 -C "$release" -cf "$artifacts/hilbert-$rev.tar" .
sha256sum "$artifacts/hilbert-$rev.tar"
```

The [shadow check](../scripts/deploy/switch/shadow_linux.go) starts the built listener on a random loopback port with disposable state, synthetic credentials, disabled fetch and no poller. Its [offline preload](../scripts/deploy/shadow-runtime.mjs) checks the reviewed persona, Hilbert tools, a missing Telegram identity, strict JSON Schema validation and the local reference index. The HTTP checks cover health, authentication, broker isolation, webhook admission and clean shutdown. The [switch tests](../scripts/deploy/switch/release_linux_test.go) exercise Linux exchanges and a simulated service manager. Neither test qualifies host-specific permissions, CLI login, connectivity or billing. After verifying the tar digest, extract it into an empty directory on the isolated builder and set `candidate` to its absolute path. Rehearse switching the actual package, booting it and rolling back while keeping the advanced cursor.

```bash
CGO_ENABLED=0 GOTOOLCHAIN=local GOWORK=off GOPROXY=off go -C scripts/deploy/switch test -trimpath -buildvcs=false -count=1 -run '^TestExchange$' -v . -args -candidate="${candidate:?}"
```

## Operator-only activation

**Gate on evidence from the destination.** Stop the procedure on any mismatch. Keep the running service unchanged during preparation. A single bot has one update consumer. [Telegram retains unconsumed updates for up to 24 hours](https://core.telegram.org/bots/api#getting-updates). The handoff uses that buffer for continuity, with a short reply delay while listeners change. This procedure cannot guarantee uninterrupted HTTP availability or exactly-once delivery across a crash.

1. Record the approved SHA, trusted artifact digest, active release, identities, service paths, enabled state, credential sources, ACLs, owner pin, language, provider and timezone. Check the active service names and ports against the table. Verify the old server answers on port 8723 and the old proxy rejects unauthenticated `/health` on 8739 with 401. Take a private, restorable snapshot of settings, units, drop-ins, cursor, queues, state and vaults. Do not print credential contents or user records.
2. Audit the candidate archive and verify its digest against a trusted copy. Extract into an empty root-owned `/opt/hilbert-standby`. Ensure the directory and its parents are traversable by the service accounts. Check real paths and native libraries under the destination kernel. Test scoped ACP, file permissions, no cross-scope reads or writes, wake confinement and proxy denials with throwaway users on an equivalent isolated host. Verify private networking and Landlock ABI before the switch. Complete [memory and provider admission](#admit-existing-memory-and-provider-state).
3. Create `/etc/hilbert-standby` root:root 0700. Put the three candidate environment files there as `bot.env`, `poll.env` and `proxy.env` (0600). Copy the three exact units from the staged `scripts/deploy` as `hilbert.service`, `hilbert-poll.service` and `hilbert-second-brain-proxy.service` (0644). For **every** unit, create a directory named after the full unit plus `.d` (0755), empty unless it holds reviewed 0644 drop-ins. Include the two owner credential mounts when applicable. Check for inherited systemd drop-ins in other locations.
4. The active units and corresponding drop-in directories must exist under `/etc/systemd/system` with the same modes. Prepare any missing empty directories separately. The three active env files must exist at the paths above. All release and config inputs must be root-owned. Each active/standby pair must share a filesystem supporting `renameat2(RENAME_EXCHANGE)`. Tokens and runtime state stay in place. Ensure the cursor is a single 0600 file owned by the bot containing a nonnegative safe integer `offset`. Preparation compares the active and staged bot token and owner across both clients. The two staged clients must agree on private terms and the Second Brain project. Each may select at most one MCP transport. A legacy single-ID allowlist can supply the missing pin. Rotate credentials outside the switch window. Confirm both clients refer to the trusted mirror.
5. Install the reviewed [switch](../scripts/deploy/switch/release_linux.go) outside both release slots. Prepare once, storing a private identity receipt at `/etc/hilbert-standby/switch.json`. The receipt binds slot identities, unit, drop-in and environment contents and a SHA-256 digest of the staged files, modes and link targets. Activation verifies the candidate again before stopping any unit. Freeze release contents, units and configuration until acceptance. Do not re-prepare or overwrite the receipt during recovery.

```bash
sudo install -o root -g root -m 0755 /opt/hilbert-standby/.output/hilbert-deploy /usr/local/sbin/hilbert-switch
sudo /usr/local/sbin/hilbert-switch prepare
```

6. Choose a quiet window outside the digest and scheduled job slots. Drain in-flight turns, old button prompts, queued updates, reminders and research deliveries. Check for a single active long poller, no webhook and no secondary update reader. Never discard pending updates. **Only the authorized live operator** should run the next command.

```bash
sudo /usr/local/sbin/hilbert-switch activate
```

7. The helper stops the three units, exchanges the release, unit files, drop-in directories and environment files, and reloads systemd. It starts the proxy and server first. It requires proxy 401, core `/eve/v1/health` 200, unauthenticated `/eve/v1/session` 401 and an unchanged stopped cursor before starting the sole poller. Verify all units stay active, the cursor advances monotonically with a new test message, no duplicate response appears and pending updates clear. Watch for auth failures, update-consumer conflicts, crash loops and unexpected provider spend.
8. Verify owner-only commands, a guest denial, vault separation, a direct chat, a screenshot and an opted-in reminder. Exercise one public query and one protected radar. Check digest actions on a synthetic proposal, replay protection, durable hide and an offline research report. Confirm no routine push was enabled. Test paid paths only with separate authorization and quotas. Record latency and observed failures without retaining chat contents. Keep the previous slot and receipt through the acceptance window.

## One-command rollback

On failed readiness or an interrupted stop the helper attempts to restore the previous release before allowing candidate polling. Rollback checks slot identities and the current cursor. It does not depend on the candidate passing its content check. For a manual rollback, including recovery from a partially completed exchange, use the external copy from a trusted operator session.

```bash
sudo /usr/local/sbin/hilbert-switch rollback
```

Check old unit health, the single poller, current cursor, queues and one owner reply. This restores code and configuration while preserving new Telegram offsets and user data. Do not replay old workflow state, reset the cursor or copy the snapshot over newer vaults. Review any ambiguous delivery and the previous digest's same-day receipt before its next slot. A changed slot, missing credentials, an invalid cursor or an unhealthy old listener requires manual reconciliation against the protected snapshot. Keep polling exclusive during recovery.
