# hilbert-agent

A self-hosted Telegram assistant with a Markdown memory vault for the owner, a separate vault for each guest DM, and one shared vault per approved group. Routine Proactive messages are **off by default**. Quiet does not mean zero outbound traffic: replies, requested reminders, and access notices still go to Telegram, and model calls go to the configured provider.

## Operator quick start

1. **Check the target host.** Use a dedicated Linux host with systemd and Node 24. The [older deployment runbook](scripts/deploy/README.md) specifies Landlock ABI ≥6; this fork requires **ABI ≥8** for admission. As an unprivileged user, run the kernel preflight in [Red-team verification and release admission](docs/SECURITY_ARCHITECTURE.md#red-team-verification-and-release-admission). The wrapper accepts older ABIs. Do not admit participants unless both the ABI and the required isolation are verified.
2. **Build before staging.** From the root of a reviewed checkout of the [Hilbert fork](https://github.com/MyDum-bsu/hilbert-agent), run as an unprivileged build user with Node 24. Check baseline hygiene before installing dependencies:

   ```sh
   set -e
   node --test scripts/release-hygiene.test.ts
   npm ci
   npm test
   npm run build
   ```

   If baseline hygiene, tests or the build fail, **do not publish or provision**. Stage the reviewed artifacts, including dependencies and `.output/server/index.mjs`, under root-owned `/opt/hilbert-bot`, outside writable Eve state. The Git checkout does **not** mark `scripts/deploy/provision-nonroot-hilbert.sh` or `scripts/deploy/poll-bin/agy` executable: install both with mode `0755` in the staged release. Keep private vaults, `.env`, credentials and `.git` out of that tree.
3. **Bootstrap the owner once.** Run the provisioner from the staged tree. It installs system units; it does not start or enable them. Supply the Telegram bot token, owner ID (`TELEGRAM_ALLOWED_USER_IDS`), and service secrets in the root-only EnvironmentFiles specified in the guide. Prepare scoped provider credentials and publish the proxy's read-only, public-only search index. Never run npm or the agent as root.
4. **Verify before admission.** Reload systemd, inspect the effective units (including drop-ins), then start the proxy, bot, and poller in that order. Verify the loopback listeners, proxy egress restrictions, and that the public credential cannot read or search private material. Then open the bot's owner DM. Use `/invite` or approve requests in chat; no `.env` ID edits are needed after owner bootstrap. `/access` lets the owner review and revoke access.

## Participant quick start

- **With an invite:** the owner sends `/invite` in their private bot chat and shares the single-use link privately. This Osinara-inspired invite expires after **48 hours**. Open it and tap **Start**: the first eligible DM redeems it immediately, with no second approval. If it's expired or already used, ask for a new link.
- **Without an invite:** message the bot. For a group, add the bot or mention it in the group. An ordinary guest or group request waits for one-click owner approval in the owner's DM. Joining a group does not grant a private vault or access to the owner's notes.
- **Once admitted:** ask the bot to remember a decision, then ask what was decided. Use a DM for personal notes; use the group for decisions other members should be able to recall.

## Scientific search, knowledge packs and custom crons

- **`deep_scientific_search`** (MCP tool, all scopes): parallel deep search across arXiv, OpenAlex, Semantic Scholar, Crossref and Wikipedia REST with per-source timeouts, graceful partial degradation, deduplication by DOI / arXiv ID / normalized title, and ranking by query relevance, optional scientific-domain fit, citation impact and recency. Citations are verbatim source metadata — never fabricated. Every fetch passes a fail-closed SSRF guard (http/https only; loopback, RFC1918, link-local and cloud-metadata addresses blocked) and there is no shell execution anywhere in the path.
- **`search_knowledge_packs`** (MCP tool, all scopes): offline BM25 search over curated multi-domain science knowledge packs (mathematics, machine learning & AI, physics, computer-science systems, optimization & statistics, biology & neuroscience, economics & game theory) backed by the shipped read-only `node:sqlite` FTS5 index `knowledge-packs/index.sqlite`. Rebuild the deterministic index after editing `knowledge-packs/*.json`:

  ```sh
  node scripts/build-knowledge-packs.ts
  ```

- **`/crons`** — opt-in custom information crons, quiet by default: nothing is scheduled until you create one, and a digest with nothing new sends nothing. Supported kinds are declarative and shell-free: `scientific_radar` (only arXiv + OpenAlex topic watch), `brain_posts_digest` (public Second Brain posts; guest queries go only through the public-only proxy) and the owner-only `owner_radar_digest`.

  ```text
  /crons add scientific_radar daily 09:30 mechanistic interpretability
  /crons add brain_posts_digest weekly mon 08:00 transformer circuits
  /crons add scientific_radar cron 15 8 * * 1-5 sparse autoencoders
  /crons list | pause <id> | resume <id> | delete <id> | run <id>
  ```

  Schedules fire in their configured timezone with a quiet-hours guard (23:00–08:00 defers, never cancels), `seen_ids` deduplication, and an idempotent per-slot anti-storm lock. Caps are enforced server-side: owners manage all kinds; guests manage at most 3 active personal subscriptions (`scientific_radar` / `brain_posts_digest` only) with at most 1 delivery per day; groups get zero automated crons — `/crons` there is an explicit refusal.

## Architecture

```text
Telegram  ⇄  poller  ⇄  Eve server                 systemd User=hilbert
                           ├─ Landlock model turn → selected chat's vault
                           └─ public bearer over loopback
                                        ↓
                          read-only Second Brain proxy   systemd User=hilbert-proxy
                                        ↓
                          public search index and allowlisted pages
```

The poller and server are **system services** sharing a dedicated non-root identity, not services running as the operator. Landlock scopes the model process; it does not isolate the two trusted parent services from each other or act as a network firewall. The bot has no direct Second Brain filesystem access or owner proxy credential. See the [security architecture](docs/SECURITY_ARCHITECTURE.md) for the boundaries and the [deployment checks](scripts/deploy/README.md) for how to verify them.

## Compatibility

`hilbert` and `iva` invoke the same CLI. The legacy `repair.sh` checks for the old package name `iva`; it is not the Hilbert repair path. Existing `IVA_*`, `ASSISTANT_*`, and Telegram settings keep their names. Inherited install, update, and user-service instructions describe **upstream Iva**, not the staged Hilbert system services; replace a Hilbert build through staging, not the upstream updater.

<details>
<summary>Upstream Iva install skill — compatibility examples, not Hilbert setup</summary>

For an **upstream Iva** install with a terminal coding agent (Claude Code or Codex), review the skill and paste this request:

[![Review the upstream Iva install skill](https://img.shields.io/badge/Iva-terminal_agent-4d7c40?style=for-the-badge)](https://iva-agent.com/install.txt)

```text
Install Iva for me, instructions: https://iva-agent.com/install.txt
```

For **upstream Iva** with Claude Desktop, use the same skill in the desktop conversation:

[![Review the upstream Iva desktop instructions](https://img.shields.io/badge/Iva-desktop_agent-4d7c40?style=for-the-badge)](https://iva-agent.com/install.txt)

```text
Install Iva for me, instructions: https://iva-agent.com/install.txt
```

The `curl -fsSL` installer in the [upstream installation guide](https://github.com/smixs/iva-agent/blob/main/docs/install.md) also targets Iva, not this fork.

</details>

## What's New

<details>
<summary>Inherited Iva release history (not Hilbert releases)</summary>

#### v0.5.16

- ✨ **Antigravity (Gemini ACP) as a primary model provider**
- 🧩 **Plugins section and declarative plugin screens in `/menu`**
- 🧭 **Seven-section `/menu`**
- 📊 **Anonymous daily roll call**: `IVA_STATS=off` or `DO_NOT_TRACK=1` disables it.

#### v0.5.15

- 🖼️ **Pictures arrive as photos, not files**: supported images fall back to documents if Telegram refuses them.
- 🤫 **A scheduled task can stay quiet** when it finds nothing new.

#### v0.5.14

- 🧹 **One progress message, gone with the answer**
- 🩹 **`/new` cuts the previous conversation exactly**: messages accepted before reset stay out of the new session.

#### v0.5.13

- ⏰ **Plain reminders arrive on time without waiting for the model**
- 🔎 **`iva jobs status` names the state of schedules** and their last outcome.

</details>

See [CHANGELOG.md](CHANGELOG.md) for the full notes.

## License and attribution

[MIT](LICENSE). Copyright (c) 2026 smixs (upstream [Iva](https://github.com/smixs/iva-agent)) and 2026 Dmitry Mayorov (MyDum-bsu) (Hilbert changes). Vendored Eve is Apache-2.0; see [third-party notices](THIRD_PARTY_NOTICES.md).
