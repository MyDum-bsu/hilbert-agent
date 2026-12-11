<p align="right"><a href="./README.md">English</a> · <b>Русский</b></p>

# hilbert-agent

[![Production: v0.5.16](https://img.shields.io/badge/production-v0.5.16-blue)](#статус-релиза-и-гейт-приёмки)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Node >= 24](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Landlock: ABI >= 8 operator gate](https://img.shields.io/badge/Landlock-ABI%20%E2%89%A5%208%20operator%20gate-1f2937)](#архитектура)

**Hilbert** — исследовательский ассистент для Telegram, который работает на вашем сервере. У владельца, каждого гостя в личном чате и каждой одобренной группы своё Markdown-хранилище. Linux Landlock ограничивает доступ дочерних процессов к файлам. Поиск в Second Brain v2 идёт через прокси с доступом только на чтение. Отдельно доступны поиск по научным источникам, локальные базы FTS5 и сводки по подписке.

Форк [smixs/iva-agent](https://github.com/smixs/iva-agent) (`v0.5.16`, MIT) поверх [vercel/eve](https://github.com/vercel/eve) (Apache-2.0); подробнее — в [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Карта архитектуры за 2 минуты

| Контур | Что обеспечивает | Ключевые файлы |
| --- | --- | --- |
| **Модель угроз и безопасность** | Матрица ролей (`owner`, `guest_dm`, `group`), fail-closed границы доверия, политика допуска на Linux-хосте | [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md) |
| **Ядерная песочница и systemd** | Обёртка Linux Landlock на каждый vault (operator admission gate ABI ≥ 8; лаунчер отказывает fail-closed ниже ABI 1; скоупинг сигналов/абстрактных сокетов с ABI 6; без TCP-фильтра), отдельные непривилегированные сервисы `User=hilbert` и `User=hilbert-proxy` | [`scripts/landlock-exec.py`](scripts/landlock-exec.py) · [`scripts/deploy/provision-nonroot-hilbert.sh`](scripts/deploy/provision-nonroot-hilbert.sh) |
| **Изолированные vault'ы и приватность** | Одноразовые инвайты `/invite` (48ч), управление доступом `/access`, входной фильтр секретов, выходной privacy-guard для гостей, `/forget_me` | [`scripts/poller/access-control.ts`](scripts/poller/access-control.ts) · [`agent/lib/output-privacy-guard.ts`](agent/lib/output-privacy-guard.ts) · [`agent/lib/inbound-secret-filter.ts`](agent/lib/inbound-secret-filter.ts) |
| **Read-only прокси Второго мозга** | Гости и группы ищут по отдельно собранному публичному индексу. Владелец может фильтровать запросы по источнику и корпусу; доверенный родительский процесс получает радары по отдельному токену. | [`scripts/second-brain-proxy.mjs`](scripts/second-brain-proxy.mjs) · [`scripts/mcp/superbot-tools.ts`](scripts/mcp/superbot-tools.ts) |
| **Научный поиск и базы знаний** | Параллельные адаптеры arXiv / OpenAlex / Semantic Scholar / Crossref / Wikipedia с SSRF-защитой + 7 офлайн FTS5-паков по наукам | [`scripts/mcp/deep-search.ts`](scripts/mcp/deep-search.ts) · [`agent/lib/knowledge-packs.ts`](agent/lib/knowledge-packs.ts) · [`knowledge-packs/`](knowledge-packs/) |
| **Тихие пользовательские кроны** | Декларативные подписки без shell (`scientific_radar`, `brain_posts_digest`, owner radar), серверные лимиты ролей, тихие часы и дедупликация | [`agent/lib/custom-crons.ts`](agent/lib/custom-crons.ts) · [`scripts/poller/cron-runner.ts`](scripts/poller/cron-runner.ts) |
| **Owner-only хэндофф в фабрику** | Двухшаговое превью в ЛС владельца + одноразовая идемпотентная отправка в loopback-мост Darkfactory (полный запрет для гостей и групп; только код, не включён в проде, D-77) | [`agent/lib/factory-handoff.ts`](agent/lib/factory-handoff.ts) · [`scripts/poller/factory-handoff-ui.ts`](scripts/poller/factory-handoff-ui.ts) |

## Статус релиза и гейт приёмки

**В эксплуатации:** `v0.5.16`, коммит `a2c59191`; состояние проверено `2026-12-11`. До допуска внешних участников проведите red-team проверку на целевом хосте.

- **Доступ к файлам:** При подготовке правил Landlock планировщик канонизирует пути при обходе символических и жёстких ссылок. Если хотя бы одна жёсткая ссылка на защищённый файл учётных данных осталась неучтённой, запуск запрещён.
- **Запуск по расписанию:** `spawnWake` наследует ограничения Landlock. Они действуют и для задач, настроенных только через dotenv, без повторной загрузки файла через `--env-file-if-exists`.
- **Файловые дескрипторы:** Проверка и чтение файла токена прокси идут через один открытый дескриптор. Если Landlock запрещает открыть `/` при проверке каталогов, `fs-atomic` продолжает работу; остальные ошибки открытия возвращаются вызывающему коду.

## Архитектура

![hilbert-agent — границы доверия (locked systemd-профиль)](docs/architecture-sketchnote.png)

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
        Poller <-->|"loopback с аутентификацией"| Eve
        Eve -->|"spawn"| Child
        Child -->|"файловый доступ Landlock"| Vaults
    end

    subgraph ProxyUnit["systemd User=hilbert-proxy (IPAddressDeny=any, allow loopback)"]
        Proxy["second-brain-proxy.mjs (loopback, sha256 + timingSafeEqual, DATA_ONLY)"]
        Index["/srv/hilbert-brain/public (отдельно собранный публичный индекс) · tg-vault (external)"]
        Proxy -->|"local execFile"| Index
    end

    TG <-->|"исходящий getUpdates / send"| Poller
    Poller -.->|"owner confirm callback (выключено в проде, D-77)"| DF
    Eve -->|"радары владельца через родительский процесс"| Proxy
    Child -->|"public.token, guest/group"| Proxy
    Child -.-x|"owner: ENABLE_SECOND_BRAIN=0"| Proxy
    Child -->|"промпт + контекст scope покидают хост"| ModelProvider
    Child -->|"SSRF guard, redirect:error"| ScienceAPIs
```

</details>

Поллер и сервер — системные сервисы под общим непривилегированным `User=hilbert`, никогда не от имени оператора. Landlock ограничивает дочерние процессы: запись в хранилище разрешена только в пределах текущего пользователя или группы; он **не является сетевым файрволом** и **не изолирует** два доверенных родительских сервиса друг от друга (у обоих RW ко всему `/var/lib/hilbert`). У бота нет прямого доступа к файлам Второго мозга. Токен для получения радаров владельца остаётся в доверенном родительском процессе и не передаётся в песочницу. Рутинные проактивные сообщения **выключены**; ответы, запрошенные напоминания/кроны и уведомления о доступе по-прежнему уходят в Telegram, а вызовы модели — настроенному провайдеру.

Подробная спецификация границ доверия — в [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md), проверки хоста — в [`scripts/deploy/README.md`](scripts/deploy/README.md).

## Second Brain v2: поиск и радары владельца

Поиск владельца охватывает пять корпусов. Фильтр `--corpus` ограничивает поиск одним из них:

| Корпус | Содержимое |
| --- | --- |
| `AI` | Подборка Telegram-каналов |
| `shad_video` | Видеолекции ШАД с таймкодами |
| `shad_open_repo` | 27 открытых репозиториев ШАД с кодом |
| `yandex_handbook` | 6 учебников Яндекса по ML и информатике |
| `shad_syllabus` | 64 программы курсов ШАД |

В идентификаторах источников допустим `/` (например, `shad-open/*`, `handbook/*`). CLI, SSH и HTTP-прокси отклоняют источники `peer_*`. Владельцу доступны 7 радаров ШАД / Living Truth по учебным материалам и научному консенсусу, структурированная утренняя сводка `/radar/morning-brief` и карточки сигналов по ML-вакансиям за 14 дней. Гостям и группам доступен поиск только по публичным постам.

**Рабочее хранилище:** 178k+ постов; 4,749 карточек (4,715 активных, 25 спорных, 9 заменены более свежими); 110k+ точных векторов Float32 (`768d`, `gemini-embedding-2`); 67k+ извлечённых ссылок. Поиск оценивали на закрытом хранилище. В репозитории нет данных для воспроизведения замеров; результаты не относятся к гостевому индексу.

### [LIVE] E0 → E3: поиск в эксплуатации

N = 180 запросов: 108 Dev и 72 Frozen Held-Out. Сравнение парное: перестановочный тест (B = 10,000) и проверка отсутствия регрессий на 9 срезах.

| Метрика на Held-Out | E0 → E3 |
| --- | --- |
| Доля пройденных проверок | 81.9% → 97.2% (70/72) |
| `Dup@5` | 12.5% → 0.0% (p = 0.0001) |
| Учёт обновлений знаний во времени | 100% на E3 |
| Корректный отказ на сложных отрицательных примерах | 0% → 100% |

**E4: стемминг FTS отклонён в гибридном режиме (REJECTED).** Он не прошёл проверку по срезам и используется только при резервном поиске через FTS.

### [CODE ONLY / opt-in] Hard Unbiased Eval Suite v3

N = 160 запросов: 80 Dev и 80 Frozen Held-Out. На Held-Out переранжирование через `gemini-4-hydrogen` повысило `strict_MRR` на 12.6 п.п. (p = 0.0051), `strict_nDCG@5` на 10.8 п.п. (p = 0.0025), `strict_recall@5` на 8.6 п.п. (p = 0.032). На срезе `vague_owner_intent` результат вырос в пять раз (10% → 50%).

На уровне 4 (Dual-Judge) две модели оценивали ответы на 24 стратифицированных запроса Held-Out со сменой порядка ответов. Итог: 87.5% побед (21/24), 0% поражений, 100% совпадений оценок двух моделей, 95.3% верности источникам и 0% галлюцинаций при ложной предпосылке в запросе.

**V3-1: [CODE ONLY — NOT ENABLED LIVE].** Каскад Vertex → Hydrogen для снижения задержки доступен по явному включению и проходит калибровку. Условие включения в боте — p95 строго ниже 3,5 секунды на Held-Out.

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
