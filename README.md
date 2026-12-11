<p align="right"><b>English</b> · <a href="./README.ru.md">Русский</a></p>

# hilbert-agent

[![Production: v0.5.16](https://img.shields.io/badge/production-v0.5.16-blue)](#release-status--verification-gate)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Node >= 24](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Landlock: ABI >= 8 operator gate](https://img.shields.io/badge/Landlock-ABI%20%E2%89%A5%208%20operator%20gate-1f2937)](#architecture)

**Hilbert** is a self-hosted research assistant for Telegram. The owner, each guest DM and each approved group have separate Markdown vaults. Linux Landlock confines child processes; a read-only proxy controls access to Second Brain v2. Scientific search, offline FTS5 packs and opt-in scheduled digests are available separately.

Derived from [smixs/iva-agent](https://github.com/smixs/iva-agent) (`v0.5.16`, MIT) and [vercel/eve](https://github.com/vercel/eve) (Apache-2.0); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## 2-Minute Engineering Map

| Area | What it enforces / provides | Entry points |
| --- | --- | --- |
| **Security architecture & threat model** | Principal matrix (`owner`, `guest_dm`, `group`), fail-closed trust boundaries, non-root admission policy | [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md) |
| **Kernel sandbox & systemd provisioning** | Per-vault Linux Landlock wrapper (operator admission gate ABI ≥ 8; launcher fails closed below ABI 1; signal/abstract-socket scoping from ABI 6; no TCP filter), dedicated `User=hilbert` and `User=hilbert-proxy` units | [`scripts/landlock-exec.py`](scripts/landlock-exec.py) · [`scripts/deploy/provision-nonroot-hilbert.sh`](scripts/deploy/provision-nonroot-hilbert.sh) |
| **Scoped vaults, access & output privacy** | Dynamic `/invite` (48h single-use) & `/access` approval/revocation, inbound secret filter, outbound guest redaction, `/forget_me` | [`scripts/poller/access-control.ts`](scripts/poller/access-control.ts) · [`agent/lib/output-privacy-guard.ts`](agent/lib/output-privacy-guard.ts) · [`agent/lib/inbound-secret-filter.ts`](agent/lib/inbound-secret-filter.ts) |
| **Read-only Second Brain proxy** | Guest/group searches use a separately built public index. Owner queries support source and corpus filters; the trusted parent can fetch owner radars with a separate credential. | [`scripts/second-brain-proxy.mjs`](scripts/second-brain-proxy.mjs) · [`scripts/mcp/superbot-tools.ts`](scripts/mcp/superbot-tools.ts) |
| **Deep scientific search & knowledge packs** | Parallel arXiv / OpenAlex / Semantic Scholar / Crossref / Wikipedia adapters with fail-closed SSRF guard + 7 offline FTS5 science packs | [`scripts/mcp/deep-search.ts`](scripts/mcp/deep-search.ts) · [`agent/lib/knowledge-packs.ts`](agent/lib/knowledge-packs.ts) · [`knowledge-packs/`](knowledge-packs/) |
| **Quiet-by-default custom crons** | Shell-free declarative subscriptions (`scientific_radar`, `brain_posts_digest`, owner radar) with role caps, quiet hours & deduplication | [`agent/lib/custom-crons.ts`](agent/lib/custom-crons.ts) · [`scripts/poller/cron-runner.ts`](scripts/poller/cron-runner.ts) |
| **Owner-only factory handoff** | Two-step owner Telegram preview + single-use idempotent claim to loopback Darkfactory bridge (hard-denied for guests/groups; code only, not enabled live, D-77) | [`agent/lib/factory-handoff.ts`](agent/lib/factory-handoff.ts) · [`scripts/poller/factory-handoff-ui.ts`](scripts/poller/factory-handoff-ui.ts) |

## Release Status & Verification Gate

**Production snapshot:** `v0.5.16` at `a2c59191`, verified `2026-12-11`. Before admitting untrusted participants, run the live red-team gate on the target host.

- **Filesystem grants:** The Landlock schedule runner canonicalizes paths during symlink and hardlink traversal and checks for uncovered hardlinks to denied credentials. It refuses to launch if it cannot account for every link.
- **Scheduled children:** `spawnWake` inherits confinement. Schedules configured only through dotenv also run under Landlock, without a second dotenv load via `--env-file-if-exists`.
- **File descriptors:** The proxy token guard checks and reads the same open file descriptor. Under Landlock, `fs-atomic` tolerates a permission denial when opening `/` during directory verification; other directory errors still propagate.

## Architecture

![hilbert-agent — trust boundaries (locked systemd profile)](docs/architecture-sketchnote.png)

<details>
<summary>Text / Mermaid architecture diagram</summary>

```mermaid
flowchart TD
    TG["Telegram Bot API (Owner DM / Guest DM / Group)"]
    ModelProvider["Model Provider (EXTERNAL: Antigravity / Gemini ACP)"]
    ScienceAPIs["Public Science APIs (EXTERNAL: arXiv, OpenAlex, S2, Crossref, Wiki)"]
    DF["Darkfactory [CODE ONLY — NOT ENABLED LIVE (D-77)]"]

    subgraph HilbertUnit["systemd User=hilbert (2 units — parents NOT isolated; RW /var/lib/hilbert)"]
        Poller["hilbert-poll.service (getUpdates, access-control, cron-runner, confirm callback)"]
        Eve["hilbert.service / Eve (role recompute, inbound-secret-filter, scoped ACP, output privacy guard)"]
        Child["Landlock child — 1 per call (RW = 1 scope vault; no TCP filter)"]
        Vaults["1 of 3 Scoped Vaults (/var/lib/hilbert/vault | scopes/dm-user-id | scopes/group-chat-id)"]
        Poller <-->|"authenticated loopback"| Eve
        Eve -->|"spawn"| Child
        Child -->|"Landlock file access"| Vaults
    end

    subgraph ProxyUnit["systemd User=hilbert-proxy (IPAddressDeny=any, allow loopback)"]
        Proxy["second-brain-proxy.mjs (loopback, sha256 + timingSafeEqual, DATA_ONLY)"]
        Index["/srv/hilbert-brain/public (separately built public-only index) · tg-vault (external)"]
        Proxy -->|"local execFile"| Index
    end

    TG <-->|"outbound getUpdates / send"| Poller
    Poller -.->|"owner confirm callback (disabled live, D-77)"| DF
    Eve -->|"parent-only owner radar relay"| Proxy
    Child -->|"public.token, guest/group"| Proxy
    Child -.-x|"owner: ENABLE_SECOND_BRAIN=0"| Proxy
    Child -->|"prompt + scoped context leaves host"| ModelProvider
    Child -->|"SSRF guard, redirect:error"| ScienceAPIs
```

</details>

The poller and server are **system services** sharing a dedicated non-root identity (`User=hilbert`), never running as the operator. Landlock confines spawned children and limits vault writes to the active principal's scope; it is **not a network firewall** and does **not isolate** the two trusted parent services from each other (both share RW access to `/var/lib/hilbert`). The bot has no direct access to Second Brain files. The trusted parent handles the owner radar credential; sandboxed children never receive it. Routine proactive messages are **off by default** (replies, explicitly requested reminders/crons, and access notices still go to Telegram, and model calls go to the configured provider).

See [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md) for the complete trust model and [`scripts/deploy/README.md`](scripts/deploy/README.md) for host verification checks.

## Second Brain v2: search and owner radars

Owner search spans five corpora. The `--corpus` filter selects one:

| Corpus | Contents |
| --- | --- |
| `AI` | Curated Telegram channels |
| `shad_video` | SHAD video lectures with timecodes |
| `shad_open_repo` | 27 open SHAD code repositories |
| `yandex_handbook` | 6 Yandex ML/CS handbooks |
| `shad_syllabus` | 64 SHAD course syllabi |

Source slugs can contain `/` (e.g. `shad-open/*`, `handbook/*`). The CLI, SSH and HTTP proxy paths all reject `peer_*` sources. Owner access includes 7 SHAD / Living Truth consensus radars, a structured morning brief at `/radar/morning-brief`, and 14-day ML vacancy signal cards. Guests and groups can search public posts only.

**Live vault:** 178k+ posts; 4,749 insight cards (4,715 active, 25 contested, 9 superseded); 110k+ exact Float32 vectors (`768d`, `gemini-embedding-2`); 67k+ extracted links. The following evaluations use the private vault. They cannot be reproduced from this repository or generalized to the guest index.

### [LIVE] E0 → E3: production retrieval

N = 180 queries: 108 Dev and 72 Frozen Held-Out. The comparison used paired permutation tests (B = 10,000) and a 9-slice non-regression gate.

| Held-Out measure | E0 → E3 |
| --- | --- |
| Pass rate | 81.9% → 97.2% (70/72) |
| `Dup@5` | 12.5% → 0.0% (p = 0.0001) |
| Temporal knowledge updates | 100% at E3 |
| Hard-negative abstention | 0% → 100% |

**E4 FTS stemming: REJECTED in hybrid mode.** It failed the slice gate and remains confined to FTS-only fallback.

### [CODE ONLY / opt-in] Hard Unbiased Eval Suite v3

N = 160 queries: 80 Dev and 80 Frozen Held-Out. On Held-Out, `gemini-4-hydrogen` reranking improved `strict_MRR` by 12.6 percentage points (p = 0.0051), `strict_nDCG@5` by 10.8 (p = 0.0025), and `strict_recall@5` by 8.6 (p = 0.032). `vague_owner_intent` rose fivefold (10% → 50%).

Level 4 Dual-Judge swapped answer positions on 24 stratified Held-Out queries: 87.5% wins (21/24), 0% losses, 100% cross-model judge agreement, 95.3% faithfulness, and 0% false-premise hallucinations.

**V3-1 rollout: [CODE ONLY — NOT ENABLED LIVE].** The Vertex → Hydrogen cascade is an opt-in latency optimization in calibration. Bot enablement requires a Held-Out p95 below 3.5 seconds.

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

1. **Check the target host.** Use a dedicated Linux host with `systemd` and **Node ≥ 24**. Operator admission gate requires **Landlock ABI ≥ 8** (launcher fails closed below ABI 1; signal/abstract-socket scoping from ABI 6; no TCP filter). Run the unprivileged kernel preflight in [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md#red-team-verification-and-release-admission) before admitting users.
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
