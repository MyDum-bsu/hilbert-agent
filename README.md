<p align="right"><b>English</b> · <a href="./README.ru.md">Русский</a></p>

# hilbert-agent

[![Status: v0.2.0-beta](https://img.shields.io/badge/status-v0.2.0--beta%20(pre--v1.0.0)-blue)](#release-status--verification-gate)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Node >= 24](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Isolation: Landlock ABI >= 8](https://img.shields.io/badge/Linux-Landlock%20ABI%20%E2%89%A5%208-1f2937)](#architecture)

**Hilbert** is a self-hosted, multi-tenant AI research assistant for Telegram with kernel-enforced filesystem isolation (**Linux Landlock ABI ≥ 8**), separate Markdown memory vaults per principal (owner, each guest DM, and each approved group), a fail-closed read-only Second Brain proxy, multi-source scientific search with SSRF guards, offline `node:sqlite` FTS5 knowledge packs, quiet-by-default declarative crons, and an owner-confirmed loopback handoff bridge to [Darkfactory](https://github.com/MyDum-bsu/darkfactory).

Derived from [smixs/iva-agent](https://github.com/smixs/iva-agent) (`v0.5.16`, MIT) and [vercel/eve](https://github.com/vercel/eve) (Apache-2.0); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## 2-Minute Engineering Map

| Area | What it enforces / provides | Entry points |
| --- | --- | --- |
| **Security architecture & threat model** | Principal matrix (`owner`, `guest_dm`, `group`), fail-closed trust boundaries, non-root admission policy | [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md) |
| **Kernel sandbox & systemd provisioning** | Per-vault Linux Landlock ABI ≥ 8 wrapper, dedicated `User=hilbert` and `User=hilbert-proxy` units | [`scripts/landlock-exec.py`](scripts/landlock-exec.py) · [`scripts/deploy/provision-nonroot-hilbert.sh`](scripts/deploy/provision-nonroot-hilbert.sh) |
| **Scoped vaults, access & output privacy** | Dynamic `/invite` (48h single-use) & `/access` approval/revocation, inbound secret filter, outbound guest redaction, `/forget_me` | [`scripts/poller/access-control.ts`](scripts/poller/access-control.ts) · [`agent/lib/output-privacy-guard.ts`](agent/lib/output-privacy-guard.ts) · [`agent/lib/inbound-secret-filter.ts`](agent/lib/inbound-secret-filter.ts) |
| **Read-only Second Brain proxy** | Loopback HTTP proxy isolating public post search from private owner vaults, radar files, and credentials | [`scripts/second-brain-proxy.mjs`](scripts/second-brain-proxy.mjs) |
| **Deep scientific search & knowledge packs** | Parallel arXiv / OpenAlex / Semantic Scholar / Crossref / Wikipedia adapters with fail-closed SSRF guard + 7 offline FTS5 science packs | [`scripts/mcp/deep-search.ts`](scripts/mcp/deep-search.ts) · [`agent/lib/knowledge-packs.ts`](agent/lib/knowledge-packs.ts) · [`knowledge-packs/`](knowledge-packs/) |
| **Quiet-by-default custom crons** | Shell-free declarative subscriptions (`scientific_radar`, `brain_posts_digest`, owner radar) with role caps, quiet hours & deduplication | [`agent/lib/custom-crons.ts`](agent/lib/custom-crons.ts) · [`scripts/poller/cron-runner.ts`](scripts/poller/cron-runner.ts) |
| **Owner-only factory handoff** | Two-step owner Telegram preview + single-use idempotent claim to loopback Darkfactory bridge (hard-denied for guests/groups) | [`agent/lib/factory-handoff.ts`](agent/lib/factory-handoff.ts) · [`scripts/poller/factory-handoff-ui.ts`](scripts/poller/factory-handoff-ui.ts) |

## Release Status & Verification Gate

- **Current tag:** `v0.2.0-beta` (pre-`v1.0.0`, honest SemVer).
- **Verified in this snapshot:** core multi-tenant Landlock ABI ≥ 8 isolation, role-scoped Markdown vaults, read-only Second Brain proxy, inbound/outbound privacy guards, deep scientific search + SSRF protection, 7 curated FTS5 science knowledge packs, quiet-by-default `/crons`, and owner-confirmed factory handoff (with offline unit/property tests via `node --test`).
- **In progress before `v1.0.0` public onboarding:** multi-turn adversarial agent-vs-agent red-team evaluation harness (`pass^3` matrix against live Landlock deployment), Telegram long-form formatting polish, and independent 4-family blind security cross-review. Do not onboard untrusted external participants until the live red-team gate passes on your host.

## Architecture

![hilbert-agent — Multi-Tenant Trust Boundaries & Sandboxed Architecture](docs/architecture-sketchnote.jpg)

<details>
<summary>Text / Mermaid architecture diagram</summary>

```mermaid
flowchart TD
    TG["Telegram (Owner / Guest DM / Group)"]
    DF["Owner-Only Darkfactory Bridge (Loopback 2-Step Claim)"]

    subgraph HilbertUnit["systemd User=hilbert (Non-Root)"]
        Poller["Poller + Access Gate (/invite, /access, Secret Filter)"]
        Eve["Eve Server + MCP Tools (Scientific Search, FTS5 Packs, /crons)"]
        Landlock["Linux Landlock ABI ≥ 8 Sandbox"]
        Vaults["Scoped Vaults (Owner / Guest DM / Group)"]
        Poller <--> Eve
        Eve --> Landlock
        Landlock --> Vaults
    end

    subgraph ProxyUnit["systemd User=hilbert-proxy (Read-Only)"]
        Proxy["Read-Only Second Brain Proxy"]
        Index["SQLite FTS5 + RRF Index (Allowlisted Public Corpus)"]
        Proxy --> Index
    end

    TG <--> Poller
    Eve -->|"Public Bearer (Loopback)"| Proxy
    Eve -->|"Owner-Only (Hard-Denied for Guests/Groups)"| DF
```

</details>

The poller and server are **system services** sharing a dedicated non-root identity (`User=hilbert`), never running as the operator. Landlock scopes the model child process to the active principal's vault; it does not act as a network firewall or isolate the two trusted parent services from each other. The bot process has no direct Second Brain filesystem access and never holds owner proxy credentials. Routine proactive messages are **off by default** (replies, explicitly requested reminders/crons, and access notices still go to Telegram, and model calls go to the configured provider).

See [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md) for the complete trust model and [`scripts/deploy/README.md`](scripts/deploy/README.md) for host verification checks.

## Second Brain Memory Retrieval Metrics

> **Scope note:** The metrics below come from the live retrieval benchmark of the **connected companion Second Brain retrieval layer (`personal-intel` / `tg-vault`)** queried by Hilbert through the read-only loopback proxy (`scripts/second-brain-proxy.mjs`). `hilbert-agent` itself remains at `v0.2.0-beta` (pre-`v1.0.0`) pending its live multi-turn red-team gate.

- **Indexed corpus (live SQLite vault, `424 MB`):** `163,543` Telegram posts + `10,975` comments across `100` sources, `259` atomic insight cards (`241` active, `15` contested, `3` superseded), and `15,443` `gemini-embedding-2` (`768d`) vectors (`259` cards + `15,184` posts).
- **Hybrid retrieval stack:** `SQLite FTS5` lexical search fused via fair **Reciprocal Rank Fusion (RRF)** with `gemini-embedding-2` semantic vectors, **RU/EN stopword hygiene**, and a calibrated **`0.65` cosine abstention floor** (upgraded from `0.35`).
- **Golden eval suite (`28` queries):** `7` real sanitized owner queries from Hilbert logs + `9` zero-keyword-overlap semantic paraphrases + `7` contested contradiction-recall queries + `5` out-of-corpus abstention queries.

| Metric (`personal-intel` live benchmark) | Baseline (FTS5-only) | Calibrated Hybrid (`FTS5 + RRF`) | Verified Result / Delta |
| --- | ---: | ---: | --- |
| **Real owner recall (`Recall@5`, 7 Hilbert log queries)** | `0.0%` | **`85.7%` (`6/7`)** | `+85.7pp` vs FTS5 (`28.6% → 57.1% → 85.7%` across Hybrid stages; `MRR 67.1%`) |
| **Out-of-corpus `Abstention-Accuracy` (5 queries)** | `100.0%` | **`80.0%` (`4/5`)** | `+80.0pp` vs uncalibrated Hybrid `0.35` floor (`0.0% → 80.0%`) |
| **`Contradiction-Recall@5` (7 contested queries)** | `100.0%` | **`100.0%`** | `MRR 92.9%` Hybrid |
| **Overall Pass Rate (`28` golden queries)** | `42.9%` | **`75.0%` (`21/28`)** | `+32.1pp` vs FTS5 (`53.6% → 60.7% → 75.0%` Hybrid; overall `Recall@5 30.4% → 73.9%`) |
| **Query latency (`p95` / `p50`)** | `534.4ms` → `99.3ms` (`33.0ms` p50) | **`456.4ms`** (`340.2ms` p50) | `-116.1ms` Hybrid `p95` via RU/EN stopword stripping at `15,443` vectors |
| **Incremental supergroup sync (`17` groups, `2,985` msgs)** | `11.40h` (hung / lock contention) | **`51.37s`** (exit `0`) | **`~799×` faster** via `--chat-days` windowing + `content_sha256` skip (zero lock starvation) |

## Scientific Search, Knowledge Packs & Custom Crons

- **`deep_scientific_search`** (MCP tool, all scopes): parallel primary-source search across arXiv, OpenAlex, Semantic Scholar, Crossref, and Wikipedia REST with per-source timeouts, graceful partial degradation, deduplication by DOI / arXiv ID / normalized title, and ranking by relevance, domain fit, citation impact, and recency. Citations come verbatim from source metadata — never fabricated. Every URL passes a fail-closed SSRF guard (http/https only; loopback, RFC1918, link-local, IPv4-mapped IPv6, and cloud-metadata addresses blocked), with zero shell execution.
- **`search_knowledge_packs`** (MCP tool, all scopes): offline BM25 search over 7 curated science knowledge packs (`mathematics`, `machine_learning_ai`, `physics`, `computer_science_systems`, `optimization_statistics`, `biology_neuroscience`, `economics_game_theory`) backed by the read-only `node:sqlite` FTS5 index `knowledge-packs/index.sqlite`. Rebuild deterministically after editing `knowledge-packs/*.json`:

  ```sh
  node scripts/build-knowledge-packs.ts
  ```

- **`/crons`** — opt-in custom information crons, quiet by default: nothing is scheduled until explicitly created, and digests with no unseen items send nothing. Supported kinds are declarative and shell-free: `scientific_radar` (arXiv + OpenAlex), `brain_posts_digest` (public Second Brain posts through the public-only proxy for guests), and owner-only `owner_radar_digest`.

  ```text
  /crons add scientific_radar daily 09:30 mechanistic interpretability
  /crons add brain_posts_digest weekly mon 08:00 transformer circuits
  /crons add scientific_radar cron 15 8 * * 1-5 sparse autoencoders
  /crons list | pause <id> | resume <id> | delete <id> | run <id>
  ```

  Schedules enforce configured timezones, quiet hours (`23:00–08:00` defers, never cancels), `seen_ids` deduplication, and idempotent per-slot anti-storm locks. Server-side caps: owners manage all kinds; guests get at most 3 active personal subscriptions (`scientific_radar` / `brain_posts_digest`) and at most 1 delivery/day; groups get zero automated crons (hard server-side refusal).

## Operator Quick Start

1. **Check the target host.** Use a dedicated Linux host with `systemd` and **Node ≥ 24**. This fork requires **Landlock ABI ≥ 8** for participant admission. Run the unprivileged kernel preflight in [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md#red-team-verification-and-release-admission) before admitting users.
2. **Verify & build before staging.** From the repository root as an unprivileged build user with Node 24:

   ```sh
   set -e
   npm ci
   npm test
   npm run typecheck
   npm run build
   ```

   If tests, typecheck, or build fail, **do not provision**. Stage the reviewed artifacts (including dependencies and `.output/server/index.mjs`) under root-owned `/opt/hilbert-bot`, outside writable Eve state. Install `scripts/deploy/provision-nonroot-hilbert.sh` and `scripts/deploy/poll-bin/agy` with mode `0755` in the staged release. Keep private vaults, `.env`, credentials, and `.git` out of the staged tree.
3. **Bootstrap the owner once.** Run the provisioner from the staged tree (it installs units without starting or enabling them). Supply `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_IDS`, and service secrets in root-only `EnvironmentFile`s per [`scripts/deploy/README.md`](scripts/deploy/README.md). Never run `npm` or the agent as `root`.
4. **Verify before admission.** Reload `systemd`, inspect effective units, start proxy → bot → poller in order, and verify loopback listeners and proxy isolation. Then open the owner DM and use `/invite` (48h single-use link) or `/access` for one-click approval and revocation.

## Participant Quick Start

- **With an invite:** the owner runs `/invite` in their private DM and shares a single-use 48-hour link. Opening it and tapping **Start** provisions a dedicated guest vault immediately.
- **Without an invite:** message the bot (or mention it in a group). Requests wait for one-click owner approval in the owner's DM. Joining a group never grants access to the owner's vault or other guests' private DMs.
- **Memory & erasure:** ask Hilbert to remember decisions or research notes in your DM or group vault; use `/forget_me` to erase your own guest scope.

## Compatibility

`hilbert` and `iva` invoke the same CLI. Existing `IVA_*`, `ASSISTANT_*`, and Telegram settings remain compatible. Inherited install, update, and user-service guides under `docs/` describe **upstream Iva**, not the staged Hilbert system services — update Hilbert deployments through staged builds rather than the upstream updater.

<details>
<summary>Inherited upstream Iva release history (pre-fork)</summary>

- **v0.5.16:** Antigravity (Gemini ACP) primary provider, declarative `/menu` plugin screens, anonymous daily roll call (`IVA_STATS=off` or `DO_NOT_TRACK=1` disables it).
- **v0.5.15:** Photo fallback and quiet scheduled tasks.
- **v0.5.14:** Single-message progress cleanup and clean `/new` session boundaries.
- **v0.5.13:** Deterministic plain reminders and `iva jobs status`.

See [`CHANGELOG.md`](CHANGELOG.md) for the full upstream changelog.

</details>

## License & Attribution

[MIT](LICENSE). Copyright (c) 2026 smixs (upstream [Iva](https://github.com/smixs/iva-agent)) and 2026 Dmitry Mayorov (MyDum-bsu) (Hilbert architecture & extensions). Vendored Eve runtime is Apache-2.0; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
