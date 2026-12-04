<p align="right"><a href="./README.md">English</a> · <b>Русский</b></p>

# hilbert-agent

[![Status: v0.2.0-beta](https://img.shields.io/badge/status-v0.2.0--beta%20(pre--v1.0.0)-blue)](#статус-релиза-и-гейт-приёмки)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Node >= 24](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Landlock: ABI >= 8 operator gate](https://img.shields.io/badge/Landlock-ABI%20%E2%89%A5%208%20operator%20gate-1f2937)](#архитектура)

**Hilbert** — self-hosted мультитенантный AI-ассистент и научный исследователь в Telegram с изоляцией файловой системы дочернего процесса на уровне ядра (**Linux Landlock**, operator admission gate ABI ≥ 8; лаунчер отказывает fail-closed ниже ABI 1; скоупинг сигналов/абстрактных сокетов с ABI 6; без TCP-фильтра), отдельными Markdown-хранилищами памяти для владельца, каждого гостя в ЛС и каждой одобренной группы, read-only прокси Второго мозга, многоисточниковым научным поиском с SSRF-защитой, офлайн-базами знаний на `node:sqlite` FTS5, тихими по умолчанию декларативными кронами и подтверждаемым владельцем loopback-хэндоффом в [Darkfactory](https://github.com/MyDum-bsu/darkfactory) (только код, не включён в проде).

Форк [smixs/iva-agent](https://github.com/smixs/iva-agent) (`v0.5.16`, MIT) поверх [vercel/eve](https://github.com/vercel/eve) (Apache-2.0); подробнее — в [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Карта архитектуры за 2 минуты

| Контур | Что обеспечивает | Ключевые файлы |
| --- | --- | --- |
| **Модель угроз и безопасность** | Матрица ролей (`owner`, `guest_dm`, `group`), fail-closed границы доверия, политика допуска на Linux-хосте | [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md) |
| **Ядерная песочница и systemd** | Обёртка Linux Landlock на каждый vault (operator admission gate ABI ≥ 8; лаунчер отказывает fail-closed ниже ABI 1; скоупинг сигналов/абстрактных сокетов с ABI 6; без TCP-фильтра), отдельные непривилегированные сервисы `User=hilbert` и `User=hilbert-proxy` | [`scripts/landlock-exec.py`](scripts/landlock-exec.py) · [`scripts/deploy/provision-nonroot-hilbert.sh`](scripts/deploy/provision-nonroot-hilbert.sh) |
| **Изолированные vault'ы и приватность** | Одноразовые инвайты `/invite` (48ч), управление доступом `/access`, входной фильтр секретов, выходной privacy-guard для гостей, `/forget_me` | [`scripts/poller/access-control.ts`](scripts/poller/access-control.ts) · [`agent/lib/output-privacy-guard.ts`](agent/lib/output-privacy-guard.ts) · [`agent/lib/inbound-secret-filter.ts`](agent/lib/inbound-secret-filter.ts) |
| **Read-only прокси Второго мозга** | Loopback HTTP-прокси для поиска по отдельно собранному публичному индексу постов; owner-эндпоинт `/radar` существует (отдельный bearer), но клиента в `hilbert-agent` нет | [`scripts/second-brain-proxy.mjs`](scripts/second-brain-proxy.mjs) |
| **Научный поиск и базы знаний** | Параллельные адаптеры arXiv / OpenAlex / Semantic Scholar / Crossref / Wikipedia с SSRF-защитой + 7 офлайн FTS5-паков по наукам | [`scripts/mcp/deep-search.ts`](scripts/mcp/deep-search.ts) · [`agent/lib/knowledge-packs.ts`](agent/lib/knowledge-packs.ts) · [`knowledge-packs/`](knowledge-packs/) |
| **Тихие пользовательские кроны** | Декларативные подписки без shell (`scientific_radar`, `brain_posts_digest`, owner radar), серверные лимиты ролей, тихие часы и дедупликация | [`agent/lib/custom-crons.ts`](agent/lib/custom-crons.ts) · [`scripts/poller/cron-runner.ts`](scripts/poller/cron-runner.ts) |
| **Owner-only хэндофф в фабрику** | Двухшаговое превью в ЛС владельца + одноразовая идемпотентная отправка в loopback-мост Darkfactory (полный запрет для гостей и групп; только код, не включён в проде, D-77) | [`agent/lib/factory-handoff.ts`](agent/lib/factory-handoff.ts) · [`scripts/poller/factory-handoff-ui.ts`](scripts/poller/factory-handoff-ui.ts) |

## Статус релиза и гейт приёмки

- **Текущая версия:** `v0.2.0-beta` (pre-`v1.0.0`, честный SemVer).
- **Реализовано и покрыто офлайн-тестами:** лаунчер Landlock (офлайн-тесты проверяют ABI ≥ 1; operator admission gate ABI ≥ 8; скоупинг сигналов/абстрактных сокетов с ABI 6; без TCP-фильтра), раздельные vault'ы (`owner` / `guest_dm` / `group`), read-only прокси Второго мозга, входная и выходная фильтрация секретов/метаданных, глубокий научный поиск с SSRF-защитой, 7 предметных FTS5-паков знаний, тихие `/crons` и код хэндоффа в Darkfactory (не включён в проде, D-77).
- **В работе до `v1.0.0` и внешнего онбординга:** многошаговый red-team eval harness агент-против-агента (`pass^3` против живого Landlock-деплоя), финализация Telegram-форматирования длинных ответов и слепое кросс-ревью 4 независимых семейств моделей. Не открывайте инстанс внешним гостям до прохождения живого red-team на целевом хосте.

## Архитектура

![hilbert-agent v0.2.0-beta — границы доверия (locked systemd-профиль)](docs/architecture-sketchnote.png)

<details>
<summary>Текстовая схема архитектуры (Mermaid)</summary>

```mermaid
flowchart TD
    TG["Telegram Bot API (Owner DM / Guest DM / Group)"]
    ModelProvider["Провайдер модели (EXTERNAL: Antigravity / Gemini ACP)"]
    ScienceAPIs["Публичные научные API (EXTERNAL: arXiv, OpenAlex, S2, Crossref, Wiki)"]
    DF["Darkfactory [CODE ONLY — NOT ENABLED LIVE (D-77)]"]

    subgraph HilbertUnit["systemd User=hilbert (2 юнита — родители НЕ изолированы; RW /var/lib/hilbert)"]
        Poller["hilbert-poll.service (getUpdates, access-control, cron-runner, confirm callback)"]
        Eve["hilbert.service / Eve (role recompute, inbound-secret-filter, scoped ACP, output privacy guard)"]
        Child["Landlock child — 1 на вызов (RW = 1 scope vault; без TCP-фильтра)"]
        Vaults["1 из 3 vault'ов (/var/lib/hilbert/vault | scopes/dm-user-id | scopes/group-chat-id)"]
        Poller <-->|"127.0.0.1:8723 secret token"| Eve
        Eve -->|"spawn"| Child
        Child -->|"файловый доступ Landlock"| Vaults
    end

    subgraph ProxyUnit["systemd User=hilbert-proxy (IPAddressDeny=any, allow 127.0.0.1)"]
        Proxy["second-brain-proxy.mjs (@127.0.0.1:8739, sha256 + timingSafeEqual, DATA_ONLY)"]
        Index["/srv/hilbert-brain/public (отдельно собранный публичный индекс) · tg-vault (external)"]
        Proxy -->|"local execFile"| Index
    end

    TG <-->|"исходящий getUpdates / send"| Poller
    Poller -.->|"owner confirm callback (выключено в проде, D-77)"| DF
    Child -->|"public.token, guest/group"| Proxy
    Child -.-x|"owner: ENABLE_SECOND_BRAIN=0"| Proxy
    Child -->|"промпт + контекст scope покидают хост"| ModelProvider
    Child -->|"SSRF guard, redirect:error"| ScienceAPIs
```

</details>

Поллер и сервер — системные сервисы под общим непривилегированным `User=hilbert`, никогда не от имени оператора. Landlock ограничивает файловый доступ только дочернего процесса модели одним vault'ом активного принципала; он **не является сетевым файрволом** и **не изолирует** два доверенных родительских сервиса друг от друга (у обоих RW ко всему `/var/lib/hilbert`). Процесс бота не имеет прямого доступа к файлам Второго мозга и никогда не держит owner-токен прокси. Рутинные проактивные сообщения **выключены**; ответы, запрошенные напоминания/кроны и уведомления о доступе по-прежнему уходят в Telegram, а вызовы модели — настроенному провайдеру.

Подробная спецификация границ доверия — в [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md), проверки хоста — в [`scripts/deploy/README.md`](scripts/deploy/README.md).

## Метрики поиска памяти (Second Brain Proxy)

> **Граница применимости:** измерено на приватном vault'е владельца на `cloud-worker` (`personal-intel@44420c6`, `2026-12-04`); **не воспроизводится из этого репозитория**. Гости обращаются к отдельно собранному публичному индексу (`/srv/hilbert-brain/public`); cgroup прокси задаёт `IPAddressDeny=any` (без исходящей сети), поэтому гибридный embedding запросов на гостевом пути не верифицирован; у владельца в locked-профиле `ENABLE_SECOND_BRAIN=0`. Сам `hilbert-agent` остаётся в статусе `v0.2.0-beta` (pre-`v1.0.0`) до прохождения живого многошагового red-team гейта.

- **Индексированный корпус (живая SQLite-база, `717 MiB`):** `163,543` Telegram-поста и `10,975` комментариев из `100` источников, `259` атомарных карточек инсайтов (`241` активная, `15` спорных `contested`, `3` устаревших `superseded`) и **`95,197` векторных эмбеддингов `gemini-embedding-2` (`768d`)** (`259` карточек + `94,938` постов; `100%` нешумовых постов `≥80` символов).
- **Стек гибридного поиска:** лексический `SQLite FTS5` + честное слияние **RRF (Reciprocal Rank Fusion)** с векторами `gemini-embedding-2`, точный 8-воркерный перебор в `SharedArrayBuffer`, очистка **RU/EN стоп-слов** и откалиброванный порог воздержания **`0.65` cosine floor** (поднят с `0.35`).
- **Золотой бенчмарк (`28` запросов):** `7` реальных санитизированных запросов владельца из логов Hilbert + `9` семантических перефразирований без пересечения по ключевым словам + `7` запросов на противоречивые тезисы (`contradiction_recall`) + `5` внекорпусных запросов на корректный отказ (`out_of_corpus`).

| Метрика (`personal-intel@44420c6`, Stage 3) | `FTS5-only` | Калиброванный Hybrid (`FTS5 + RRF`) | Подтверждённый результат / примечания |
| --- | ---: | ---: | --- |
| **Реальные запросы владельца `Recall@5` (`n=7`)** | `14.3%` | **`85.7%`** (`6/7`) | `+71.4 п.п.` к FTS5; `MRR`: `3.6% → 75.0%` |
| **Внекорпусный отказ `Abstention-Accuracy` (`n=5`)** | `100.0%` | **`80.0%`** (`4/5`) | `-20.0 п.п.` к FTS5 (`+80.0 п.п.` к некалиброванному порогу `0.35`) |
| **Поиск противоречий `Contradiction-Recall@5` (`n=7`)** | `100.0%` | **`100.0%`** | `MRR`: `64.3% → 92.9%` |
| **Общий Pass Rate (`28` запросов)** | `46.4%` | **`75.0%`** (`21/28`) | `+28.6 п.п.` к FTS5 |
| **Общий `Recall@5` (`n=23` позитивных запроса)** | `34.8%` | **`73.9%`** | `+39.1 п.п.` к FTS5 |
| **Общий `MRR` (`n=23` позитивных запроса)** | `20.7%` | **`66.3%`** | Максимум Stage 3 на `95,197` векторах |
| **Сквозная задержка E2E (`p50` / `p95`)** | `42.9 / 668.0 ms` | **`222.4 / 626.0 ms*`** | `*p95` включает разовую холодную загрузку; ~`180–200 ms` тёплого E2E — HTTP-вызов embedding |
| **Тёплый точный скан `95k` векторов (`p50` / `p95`)** | `n/a` | **`18.42 / 25.55 ms`** | Автономный `searchVectors()` (`95,197 × 768d`, `SharedArrayBuffer`, 8 воркеров, `30` запросов) |

## Проверка и сборка

Требуется Linux с `systemd`, **Node ≥ 24** и operator admission gate **Landlock ABI ≥ 8** (лаунчер отказывает fail-closed ниже ABI 1; скоупинг сигналов/абстрактных сокетов с ABI 6; без TCP-фильтра):

```sh
set -e
npm ci
npm test
npm run typecheck
npm run build
```

Пересборка детерминированного офлайн FTS5-индекса научных паков (`knowledge-packs/index.sqlite`):

```sh
node scripts/build-knowledge-packs.ts
```

Инструкция по развёртыванию непривилегированных системных сервисов — в [`scripts/deploy/README.md`](scripts/deploy/README.md) и английском [`README.md`](README.md).

## Лицензия и атрибуция

[MIT](LICENSE). Copyright (c) 2026 smixs (upstream [Iva](https://github.com/smixs/iva-agent)) и 2026 Dmitry Mayorov (MyDum-bsu) (архитектура и расширения Hilbert). Встроенный рантайм Eve распространяется под Apache-2.0 — см. [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
