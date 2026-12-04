<p align="right"><a href="./README.md">English</a> · <b>Русский</b></p>

# hilbert-agent

[![Status: v0.2.0-beta](https://img.shields.io/badge/status-v0.2.0--beta%20(pre--v1.0.0)-blue)](#статус-релиза-и-гейт-приёмки)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Node >= 24](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Isolation: Landlock ABI >= 8](https://img.shields.io/badge/Linux-Landlock%20ABI%20%E2%89%A5%208-1f2937)](#архитектура)

**Hilbert** — self-hosted мультитенантный AI-ассистент и научный исследователь в Telegram с изоляцией файловой системы на уровне ядра (**Linux Landlock ABI ≥ 8**), отдельными Markdown-хранилищами памяти для владельца, каждого гостя в ЛС и каждой одобренной группы, read-only прокси Второго мозга, многоисточниковым научным поиском с SSRF-защитой, офлайн-базами знаний на `node:sqlite` FTS5, тихими по умолчанию декларативными кронами и подтверждаемым владельцем loopback-хэндоффом в [Darkfactory](https://github.com/MyDum-bsu/darkfactory).

Форк [smixs/iva-agent](https://github.com/smixs/iva-agent) (`v0.5.16`, MIT) поверх [vercel/eve](https://github.com/vercel/eve) (Apache-2.0); подробнее — в [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Карта архитектуры за 2 минуты

| Контур | Что обеспечивает | Ключевые файлы |
| --- | --- | --- |
| **Модель угроз и безопасность** | Матрица ролей (`owner`, `guest_dm`, `group`), fail-closed границы доверия, политика допуска на Linux-хосте | [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md) |
| **Ядерная песочница и systemd** | Обёртка Linux Landlock ABI ≥ 8 на каждый vault, отдельные непривилегированные сервисы `User=hilbert` и `User=hilbert-proxy` | [`scripts/landlock-exec.py`](scripts/landlock-exec.py) · [`scripts/deploy/provision-nonroot-hilbert.sh`](scripts/deploy/provision-nonroot-hilbert.sh) |
| **Изолированные vault'ы и приватность** | Одноразовые инвайты `/invite` (48ч), управление доступом `/access`, входной фильтр секретов, выходной privacy-guard для гостей, `/forget_me` | [`scripts/poller/access-control.ts`](scripts/poller/access-control.ts) · [`agent/lib/output-privacy-guard.ts`](agent/lib/output-privacy-guard.ts) · [`agent/lib/inbound-secret-filter.ts`](agent/lib/inbound-secret-filter.ts) |
| **Read-only прокси Второго мозга** | Loopback HTTP-прокси, жёстко отделяющий публичный поиск постов от приватного vault'а, радаров и секретов владельца | [`scripts/second-brain-proxy.mjs`](scripts/second-brain-proxy.mjs) |
| **Научный поиск и базы знаний** | Параллельные адаптеры arXiv / OpenAlex / Semantic Scholar / Crossref / Wikipedia с SSRF-защитой + 7 офлайн FTS5-паков по наукам | [`scripts/mcp/deep-search.ts`](scripts/mcp/deep-search.ts) · [`agent/lib/knowledge-packs.ts`](agent/lib/knowledge-packs.ts) · [`knowledge-packs/`](knowledge-packs/) |
| **Тихие пользовательские кроны** | Декларативные подписки без shell (`scientific_radar`, `brain_posts_digest`, owner radar), серверные лимиты ролей, тихие часы и дедупликация | [`agent/lib/custom-crons.ts`](agent/lib/custom-crons.ts) · [`scripts/poller/cron-runner.ts`](scripts/poller/cron-runner.ts) |
| **Owner-only хэндофф в фабрику** | Двухшаговое превью в ЛС владельца + одноразовая идемпотентная отправка в loopback-мост Darkfactory (полный запрет для гостей и групп) | [`agent/lib/factory-handoff.ts`](agent/lib/factory-handoff.ts) · [`scripts/poller/factory-handoff-ui.ts`](scripts/poller/factory-handoff-ui.ts) |

## Статус релиза и гейт приёмки

- **Текущая версия:** `v0.2.0-beta` (pre-`v1.0.0`, честный SemVer).
- **Реализовано и покрыто офлайн-тестами:** изоляция Landlock ABI ≥ 8, раздельные vault'ы (`owner` / `guest_dm` / `group`), read-only прокси Второго мозга, входная и выходная фильтрация секретов/метаданных, глубокий научный поиск с SSRF-защитой, 7 предметных FTS5-паков знаний, тихие `/crons` и подтверждаемый хэндофф в Darkfactory.
- **В работе до `v1.0.0` и внешнего онбординга:** многошаговый red-team eval harness агент-против-агента (`pass^3` против живого Landlock-деплоя), финализация Telegram-форматирования длинных ответов и слепое кросс-ревью 4 независимых семейств моделей. Не открывайте инстанс внешним гостям до прохождения живого red-team на целевом хосте.

## Архитектура

```text
Telegram  ⇄  poller  ⇄  Eve server                 systemd User=hilbert
                           ├─ Landlock-ход модели → только vault активного чата
                           ├─ MCP-инструменты (deep_scientific_search, search_knowledge_packs, /crons)
                           └─ public bearer по loopback
                                        ↓
                          read-only Second Brain proxy   systemd User=hilbert-proxy
                                        ↓
                          публичный поисковый индекс и allowlist-страницы
```

По умолчанию рутинные проактивные сообщения **выключены**. И поллер, и сервер работают под выделенным непривилегированным системным пользователем `User=hilbert` без прямого доступа к файлам Второго мозга и без owner-секретов прокси. Подробная спецификация границ доверия — в [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md).

## Проверка и сборка

Требуется Linux с `systemd`, **Node ≥ 24** и **Landlock ABI ≥ 8** для боевого допуска участников:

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
