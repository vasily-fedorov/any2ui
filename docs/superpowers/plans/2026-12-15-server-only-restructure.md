# Server-Only Restructure and Documentation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Убрать оставшиеся клиентские артефакты и привести документацию репозитория к фактическому server-only состоянию: актуальные `README.md`, `docs/architecture.md` и `AGENTS.md`.

**Architecture:** Код и пакеты не меняются. Удаляются клиентские документы/spike и клиентские упоминания в конфигурационных файлах, затем добавляются три документа: краткий входной `README.md`, подробное описание архитектуры `docs/architecture.md` и практические правила для агентов `AGENTS.md`.

**Tech Stack:** Markdown, существующий Bun/TypeScript монорепозиторий (Bun 1.3.14, Hono 5.0.2, четыре пакета).

**Spec:** `docs/superpowers/specs/2026-12-15-server-only-restructure-design.md`

## Global Constraints

- Проект server-only: клиентские пакеты, UI и клиентские скрипты не добавляются.
- Исходный код, тесты, `config/`, `specs/`, `profiles/`, `processes/`, `evals/`, `scripts/` не изменяются.
- `docs/superpowers/*` и остальные `docs/notes/*` (кроме удаляемой `a2ui-react-spike.md`) не переписываются — это исторические записи.
- `task.md` остаётся неотслеживаемым входным файлом и не коммитится.
- Точные версии зависимостей, `types: []` для `packages/*/src`, runtime-seam, запрет `as any`/`@ts-ignore`/`@ts-expect-error` и инварианты протокола не меняются.
- В активных документах и конфигах не остаётся ссылок на удалённые `web-client`, `NEXT_PUBLIC_API_BASE`, `spikes/a2ui-react`, `a2ui-react-spike`, `tz.md`, `2026-12-12-a2ui-platform-design.md`, `2026-12-12-a2ui-mvp.md`.
- После каждого изменения документации прогоняются `bun test` и `bun run typecheck` (или явно проверяется отсутствие изменений кода, но финальный прогон обязателен).

---

## File Structure

- Delete: `tz.md`
- Delete: `spikes/a2ui-react/**` (каталог `spikes/` исчезает)
- Delete: `docs/notes/a2ui-react-spike.md`
- Delete: `docs/specs/2026-12-12-a2ui-platform-design.md` (каталог `docs/specs/` исчезает)
- Delete: `docs/plans/2026-12-12-a2ui-mvp.md` (каталог `docs/plans/` исчезает)
- Modify: `.env.example` — оставить только серверные переменные.
- Modify: `.gitignore` — убрать `.next/`.
- Modify: `packages/a2ui-server/src/render/data/README.md` — актуальное происхождение вендоренных JSON.
- Rewrite: `README.md` — краткий входной документ.
- Create: `docs/architecture.md` — подробное описание server-only архитектуры.
- Create: `AGENTS.md` — правила и команды для агентов.

---

### Task 1: Remove obsolete client artifacts and clean client references

**Files:**
- Delete: `tz.md`
- Delete: `spikes/a2ui-react/`
- Delete: `docs/notes/a2ui-react-spike.md`
- Delete: `docs/specs/2026-12-12-a2ui-platform-design.md`
- Delete: `docs/plans/2026-12-12-a2ui-mvp.md`
- Modify: `.env.example`
- Modify: `.gitignore`
- Modify: `packages/a2ui-server/src/render/data/README.md`

**Interfaces:**
- Consumes: none.
- Produces: repository without client docs/spike; clean server-only `.env.example`, `.gitignore` and vendored-data provenance.

- [ ] **Step 1: Delete obsolete client artifacts**

Run:
```bash
cd /home/fvv/workspace/a2ui
git rm -r tz.md spikes/a2ui-react docs/notes/a2ui-react-spike.md docs/specs/2026-12-12-a2ui-platform-design.md docs/plans/2026-12-12-a2ui-mvp.md
```

Expected: git reports removed files; empty `spikes/`, `docs/specs/` and `docs/plans/` directories no longer exist in the working tree.

- [ ] **Step 2: Rewrite `.env.example` without client variables**

Replace the entire file with:

```text
# Copy to `.env` and fill in. `.env` is gitignored; this file holds no secrets.
#
# Without OPENAI_API_KEY the server still starts and answers /api/health, but every
# LLM turn fails with a provider error (RUN_ERROR on /awp, data-notice on /api/*).
OPENAI_API_KEY=

# The LLM gateway. Without a reachable gateway the same provider error applies.
# Defaults to http://localhost:4000/v1 when unset.
LLM_BASE_URL=http://localhost:4000/v1

# Which target the server starts on: petstore | orders. Defaults to petstore.
# An unknown id makes the server exit at boot naming the ids it knows.
A2UI_CONFIG=petstore

# The server's port. Defaults to 4096.
PORT=4096

# The petstore container's host port, bound to 127.0.0.1 by scripts/petstore-up.sh.
# Change it when 8080 is taken, and set config/petstore.yaml's baseUrl to match.
PETSTORE_PORT=8080
```

- [ ] **Step 3: Remove `.next/` from `.gitignore`**

Replace the entire `.gitignore` with:

```text
node_modules/
dist/
var/
env/
*.local
.omo/
.superpowers/
```

- [ ] **Step 4: Fix vendored schema provenance in `render/data/README.md`**

Replace lines 7-25 with:

```markdown
## Provenance

Source package: `@a2ui/web_core@0.18.0` (exact test-only devDependency of `packages/a2ui-server`)

| File here | Upstream path inside `@a2ui/web_core@0.18.0` | Bytes | sha256 |
| --- | --- | --- | --- |
| `basic-catalog.json` | `src/v1_0/schemas/catalogs/basic/catalog.json` | 54335 | `6db6dcb0e21403c996db708023960d14c5c114c82763c3a1dcedc16adb79269e` |
| `common-types.json` | `src/v1_0/schemas/common_types.json` | 16439 | `f6af09717926133df99d7c5f42e1bfa309bc648617f6655984eb284640788712` |

The `basic-catalog.json` document declares 18 components and 14 functions.

## Why vendored rather than imported

`@a2ui/web_core` is installed only as a test-only devDependency of
`packages/a2ui-server`. Its package `exports` map exposes catalog *code*
(`./catalogs/basic/v1`), not the schema JSON, so the documents cannot be imported
as data. Re-deriving them from the runtime catalog objects would drift from the
spec without anyone noticing, so the files are copied and their hashes are recorded
above.
```

Keep the rest of the file (`## Re-identifying on load` and `## Upgrading web_core`) unchanged.

- [ ] **Step 5: Verify cleanup and run repository checks**

Run:
```bash
cd /home/fvv/workspace/a2ui
test ! -e tz.md && test ! -e spikes && test ! -e docs/specs && test ! -e docs/plans && test ! -e docs/notes/a2ui-react-spike.md
! grep -RIn --exclude=task.md -E 'spikes/a2ui-react|NEXT_PUBLIC_API_BASE|web-client' .env.example .gitignore packages/a2ui-server/src/render/data/README.md
bun test && bun run typecheck
```

Expected: first `test` exits 0; `grep` finds nothing (so `! grep` exits 0); `bun test` all pass; `bun run typecheck` exits 0.

- [ ] **Step 6: Commit**

```bash
git add .env.example .gitignore packages/a2ui-server/src/render/data/README.md
git commit -m "chore: remove remaining client artifacts and clean server-only references"
```

Expected: commit created; `git status --short` shows only `?? task.md`.

---

### Task 2: Rewrite root README.md as the server-only entry point

**Files:**
- Modify: `README.md`

**Interfaces:**
- Consumes: Task 1 cleanup; commands and routes verified in the existing codebase.
- Produces: concise Russian server-only README linking to `docs/architecture.md` and `AGENTS.md`.

- [ ] **Step 1: Replace `README.md` with the short server-only overview**

Write the entire file:

```markdown
# A2UI Server

A2UI v1.0 сервер (`packages/a2ui-server`) над OpenAPI-целями: LLM-оркестратор
превращает OpenAPI-операции и бизнес-регламенты в декларативные A2UI-поверхности
и исполняет подтверждённые записи. Проект содержит только серверную часть.

## Транспорты

- **Стандартный AG-UI / A2UI v1.0:** `POST /awp` (алиас `POST /ag-ui`). Принимает
  `RunAgentInput`, проверяет его до открытия потока и отдаёт SSE:
  `RUN_STARTED` → текстовые группы и/или
  `ACTIVITY_SNAPSHOT{activityType:"a2ui-surface", content:{a2ui_operations:[...]}}`
  → `RUN_FINISHED`. Ошибки после открытия потока — только `RUN_ERROR`, событие
  `CUSTOM` не отправляется. Возможности клиента приходят в
  `forwardedProps.a2uiRendererCapabilities` (или legacy `a2uiClientCapabilities`);
  без записи `"1.0"` сервер отвечает текстом без A2UI. Действия приходят в
  `forwardedProps.a2uiAction.userAction` (плоская legacy-форма принимается);
  `context.proposalId` исполняет сохранённое предложение записи. Проводной каталог —
  официальный basic catalog v1.0.
- **Внутренний legacy-транспорт:** `POST /api/chat` и `POST /api/action`
  (AI SDK UIMessageStream с `data-surface`), `POST /api/execute`,
  `POST /api/execute/:proposalId/undo`, `GET /api/session`,
  `POST /api/session/config`, `GET /api/health`.

## Пакеты

| Пакет | Назначение |
| --- | --- |
| `packages/a2ui-server` | Оркестратор, HTTP-транспорты, каталог и валидация A2UI, write-flow |
| `packages/shared-protocol` | Общие типы и Zod-схемы сессии, потока и профиля |
| `packages/mock-orders` | Встроенный мок API заказов и возвратов для локальной приёмки |
| `packages/api-profiler` | Профилирование OpenAPI-спецификаций в `profiles/*.json` |

## Быстрый старт

```bash
bun install
cp .env.example .env          # заполнить OPENAI_API_KEY и при необходимости LLM_BASE_URL
bash scripts/orders-up.sh     # мок заказов на 127.0.0.1:8090
A2UI_CONFIG=orders PORT=4096 bun run dev:server
```

Проверка живости: `curl http://127.0.0.1:4096/api/health`. Если порт `8090` занят,
задайте `ORDERS_PORT` и `baseUrl` в `config/orders.yaml` (или `CONFIG_DIR` с временной
конфигурацией). Для цели `petstore` используйте `A2UI_CONFIG=petstore` и
`bash scripts/petstore-up.sh`.

## Проверки

```bash
bun test
bun run typecheck
```

Контракт AG-UI/A2UI дополнительно проверяется эталонными харнессами против
`http://localhost:4096/awp`: `node ~/workspace/a2ui-refcheck/check.mjs ...` и
`hermes-a2ui check --url ...`.

## Документация

- [`docs/architecture.md`](docs/architecture.md) — архитектура, потоки запросов, конфигурация и границы проекта.
- [`AGENTS.md`](AGENTS.md) — правила работы в репозитории и команды.
- [`docs/superpowers/specs/2026-12-14-agui-a2ui-server-design.md`](docs/superpowers/specs/2026-12-14-agui-a2ui-server-design.md) — дизайн перехода на стандартный AG-UI/A2UI v1.0 транспорт.
- `docs/notes/` — исторические заметки прогонов и профилирования.
```

- [ ] **Step 2: Verify README**

Run:
```bash
cd /home/fvv/workspace/a2ui
grep -nE 'web-client|Next\.js|tz\.md|spikes/a2ui-react|NEXT_PUBLIC_API_BASE' README.md && exit 1 || true
test -s README.md
```

Expected: `grep` finds no stale references; README is non-empty.

- [ ] **Step 3: Commit**

```bash
git add README.md
git commit -m "docs: rewrite README for the server-only project"
```

Expected: commit created.

---

### Task 3: Add docs/architecture.md

**Files:**
- Create: `docs/architecture.md`

**Interfaces:**
- Consumes: Task 1 cleanup and verified routes/scripts.
- Produces: detailed architecture reference linked from `README.md` and `AGENTS.md`.

- [ ] **Step 1: Write `docs/architecture.md`**

Create the file with this content:

```markdown
# Архитектура A2UI-сервера

## Назначение и границы

Проект — универсальный A2UI v1.0 сервер. Он подключает целевой REST API по
OpenAPI-спецификации и человекочитаемым регламентам, вызывает LLM, выполняет
чтение и подтверждённые записи в целевом API и отдаёт клиентам декларативные
A2UI-поверхности по стандартной привязке A2UI v1.0 / AG-UI.

В репозитории нет собственного клиента: любой внешний клиент, поддерживающий
AG-UI + A2UI v1.0, подключается к `POST /awp` (алиас `POST /ag-ui`).

## Состав репозитория

```text
/
├── packages/
│   ├── a2ui-server/      # сервер: HTTP, оркестратор, A2UI-рендер, write-flow
│   ├── shared-protocol/  # общие типы и Zod-схемы
│   ├── mock-orders/      # встроенный мок заказов/возвратов
│   └── api-profiler/     # профилировщик OpenAPI
├── config/               # конфигурации целей: orders, petstore, mattermost
├── specs/                # OpenAPI-спецификации целей
├── profiles/             # профили операций для LLM
├── processes/            # Markdown-регламенты и *.compiled.json
├── evals/                # датасеты оценок
├── scripts/              # запуск моков, профилирование, guard-проверки
├── docs/                 # архитектура, заметки и исторические superpowers-документы
└── var/                  # локальные артефакты (gitignored)
```

### Пакеты

- **`packages/a2ui-server`** — единственное приложение. Точка входа процесса —
  `src/main.ts`; сборка приложения — `createServer` в `src/server.ts`.
  Основные области:
  - `src/agui/` — разбор `RunAgentInput`, действий и capabilities;
  - `src/http/` — маршруты `/awp`/`/ag-ui` и внутренние `/api/*`, SSE-эмиттер,
    контекст сессии;
  - `src/orchestrator/` — ход диалога, инструменты чтения/рендера, датасеты,
    жизненный цикл поверхностей;
  - `src/render/` — официальный каталог, валидация layout, справочник для промпта,
    вендоренные схемы в `src/render/data/`;
  - `src/prompt/` — сборка блоков системного промпта;
  - `src/tools/` — построение LLM-инструментов из OpenAPI-операций;
  - `src/write/` — compose proposal и исполнение/откат записей;
  - `src/process/` — компиляция регламентов в `*.compiled.json` и прогресс шагов;
  - `src/target/` — HTTP-клиент и health-check целевого API;
  - `src/session/`, `src/dataset/` — состояние сессии и датасеты;
  - `src/openapi/`, `src/profile/` — парсинг и классификация операций;
  - `src/llm/` — адаптер OpenAI-совместимого gateway;
  - `src/runtime.ts` — единственная точка доступа к host-глобалам.
- **`packages/shared-protocol`** — контракты сессии, потока, процесса и профиля,
  используемые сервером, моком и профилировщиком.
- **`packages/mock-orders`** — in-memory REST API заказов и возвратов с OpenAPI
  и health-эндпоинтами; используется для локальной приёмки.
- **`packages/api-profiler`** — офлайн-профилирование OpenAPI в `profiles/*.json`
  (вне протокола AG-UI/A2UI).

## HTTP-транспорты

### Стандартный AG-UI / A2UI v1.0

`POST /awp` и алиас `POST /ag-ui` (`src/http/agui.ts`):

1. Тело — `RunAgentInput` (`threadId`, `runId`, `messages` обязательны; `state`,
   `tools`, `context`, `forwardedProps` опциональны). Ошибка валидации — HTTP 400
   JSON `{error}` до открытия потока. Неизвестная цель при создании сессии — 404.
2. `threadId` отображается на сессию в памяти; `runId` возвращается в событиях.
3. Capabilities читаются из `forwardedProps.a2uiRendererCapabilities` (канон) или
   `a2uiClientCapabilities` (legacy). Запись `"1.0"` с официальным каталогом в
   `supportedCatalogIds` включает поверхности; иначе run отвечает обычным текстом.
4. Действия читаются из `forwardedProps.a2uiAction.userAction` (плоская форма —
   legacy). `name` и `surfaceId` обязательны; `sourceComponentId`/`timestamp`
   опциональны; отсутствие `context` означает `{}`. Битое действие — HTTP 400 до
   потока. `context.proposalId` исполняет сохранённое предложение через
   `executeProposal` (значения ограничены `proposal.userFields`), результат
   добавляется в синтетический пользовательский ход.
5. Ответ — `text/event-stream`:
   `RUN_STARTED` → (`TEXT_MESSAGE_START/CONTENT*/END` и/или
   `ACTIVITY_SNAPSHOT{messageId:"a2ui-surface-<id>", activityType:"a2ui-surface",
   content:{a2ui_operations:[...]}, replace:true}`) → `RUN_FINISHED`.
   `CUSTOM` не отправляется. Ошибка после открытия потока — только `RUN_ERROR`
   (без `RUN_FINISHED`).
6. CORS для `/awp` и `/ag-ui`: `Origin: chrome-extension://*` и `*` без credentials,
   методы `POST`/`OPTIONS`, заголовки `Content-Type`, `Authorization`.

### Внутренний legacy-транспорт `/api/*`

Те же оркестратор и сессии, но собственный формат AI SDK UIMessageStream:

- `POST /api/chat` — ход диалога; поверхности передаются частями `data-surface`
  (структура + модель данных), плюс `data-goals`, `data-health`, `data-notice`.
- `POST /api/action` — действие пользователя как обычный ход.
- `POST /api/execute` и `POST /api/execute/:proposalId/undo` — исполнение и откат
  подтверждённой записи.
- `GET /api/session?sessionId=...` и `POST /api/session/config` — чтение снимка
  сессии и переключение цели.
- `GET /api/health` — живость сервера.
- CORS для `/api/*` ограничен `http://localhost:3000`.

## Оркестратор и поверхности

`src/orchestrator/chat.ts` формирует внутренние `StreamChunk` (текст, поверхность,
цели, здоровье, уведомление). Поверхность представлена каноническим списком
операций A2UI v1.0:

- первая поверхность сессии: `createSurface{surfaceId, catalogId, components,
  dataModel}` с inline-компонентами и моделью данных;
- последующая поверхность: `deleteSurface{surfaceId}` перед новым `createSurface`;
- `dataModel` объединяет начальные данные формы с
  `{datasets: {<key>: {rows}}}` из сессии.

AG-UI-транспорт упаковывает операции в `ACTIVITY_SNAPSHOT`, legacy-транспорт
разбивает их на `data-surface` части. При отсутствии capabilities (`surfaces:
false`) инструмент `render_layout` не предлагается, fallback-таблица не строится,
операции поверхностей не отправляются, текст продолжает стримиться.

Проводной каталог — только официальный basic catalog v1.0:
`https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`. Кастомные
компоненты не используются; их роли выражены композициями базовых компонентов.
`render/layout.ts` проверяет конверт, наличие корня `root`, ссылки на дочерние
компоненты, отсутствие циклов, соответствие схемам каталога, разрешимость
`@path`-привязок (включая `List.children` template path) и существование
литеральных `proposalId` в `action.event.context`.

## Write-flow

1. LLM вызывает инструмент записи; сервер формирует `proposal` (операция,
   параметры, `userFields`, TTL) и возвращает поверхность подтверждения с
   `action.event.context.proposalId`.
2. Пользовательское действие с `proposalId` (в AG-UI — `userAction.context`,
   во внутреннем транспорте — `/api/execute`) исполняет `executeProposal`.
3. Ошибки валидации целевого API (`422`) возвращаются по полям; конфликты (`409`)
   и прочие ошибки передаются как результат хода. Успешное исполнение отмечает
   прогресс шагов процесса.
4. Для `PATCH`/`PUT` доступен откат в окне `UNDO_WINDOW_MS` через
   `/api/execute/:proposalId/undo`.

## Конфигурация и окружение

- `config/<id>.yaml` — цель: `openapi`, `baseUrl`, `profile`, `processes`,
  `health`, `models`, `allow`, опционально `auth`.
- `specs/`, `profiles/`, `processes/*.md` и `processes/*.compiled.json` — входные
  данные цели; `bun run processes:compile` перекомпилирует регламенты.
- Переменные окружения (`.env.example`): `OPENAI_API_KEY`, `LLM_BASE_URL`,
  `A2UI_CONFIG`, `PORT`, `PETSTORE_PORT`; дополнительно `CONFIG_DIR` позволяет
  переопределить каталог конфигураций.
- `config/*.yaml` по умолчанию: `orders` (мок на `8090`), `petstore`,
  `mattermost`.

## Тестирование и приёмка

- `bun test` — юнит- и контрактные тесты всех пакетов; `bun run typecheck` —
  guard-проверки `src` (`types: []`, runtime-seam, запрещённые директивы) и
  typecheck всех пакетов.
- Контракт AG-UI/A2UI проверяется эталонными клиентами против живого `/awp`
  (`~/workspace/a2ui-refcheck/check.mjs`, `hermes-a2ui check`) и тестами
  `packages/a2ui-server/test/agui.test.ts`.
- Живая приёмка целей выполняется против `mock-orders` (заказы и возвраты);
  Mattermost и Petstore требуют внешних сервисов и не входят в автоматическую
  приёмку.

## Вне границ

- Клиентская часть и UI удалены из проекта.
- A2A и MCP-привязки, переписывание исторических заметок `docs/notes/*`.
- Live-приёмка Mattermost/Petstore и evals/api-profiler вне протокола.
```

- [ ] **Step 2: Verify architecture document**

Run:
```bash
cd /home/fvv/workspace/a2ui
test -s docs/architecture.md
grep -nE 'web-client|Next\.js|tz\.md|spikes/a2ui-react|NEXT_PUBLIC_API_BASE|2026-12-12-a2ui' docs/architecture.md && exit 1 || true
```

Expected: file is non-empty and contains no stale client references.

- [ ] **Step 3: Commit**

```bash
git add docs/architecture.md
git commit -m "docs: describe the server-only architecture"
```

Expected: commit created.

---

### Task 4: Add AGENTS.md and run final repository validation

**Files:**
- Create: `AGENTS.md`

**Interfaces:**
- Consumes: Tasks 1-3; existing scripts and protocol constraints.
- Produces: agent guidance with commands, invariants and document pointers; final validation evidence.

- [ ] **Step 1: Write `AGENTS.md`**

Create the file with this content:

```markdown
# AGENTS.md

Правила работы в репозитории `a2ui`. Проект содержит только серверную часть:
A2UI v1.0 сервер (`packages/a2ui-server`) и вспомогательные пакеты.

## Что можно и нельзя менять

- Не добавлять клиент, UI, Next.js и клиентские скрипты: клиент удалён из проекта.
- Не менять без явной задачи `config/`, `specs/`, `profiles/`, `processes/`, `evals/`,
  `packages/api-profiler` и исторические `docs/notes/*` / `docs/superpowers/*`.
- Версии зависимостей только точные (`bunfig.toml` содержит `exact = true`);
  не использовать `^` и `~` в `package.json`.
- `packages/*/src` компилируется с `types: []`. Host-глобалы доступны только через
  `packages/a2ui-server/src/runtime.ts` (и аналогичные runtime-файлы пакетов).
  Запрещены `/// <reference types=... />`, `as any`, `@ts-ignore`,
  `@ts-expect-error` в `packages/*/src`.
- Не коммитить `task.md`, `.omo/`, `.superpowers/`, `var/`.

## Инварианты протокола

- Проводной каталог — только официальный basic catalog v1.0:
  `https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`. Кастомные
  компоненты (`DataTable`, `RecordCard`, `FormCard`, `ConfirmCard`, `HealthCard`)
  не должны появляться в каталоге, валидаторе, промпте или отправляемых поверхностях.
- `/awp` и `/ag-ui` не отправляют `CUSTOM`; порядок событий:
  `RUN_STARTED` → текстовые группы и/или `ACTIVITY_SNAPSHOT` → `RUN_FINISHED`;
  ошибки после открытия потока — только `RUN_ERROR`.
- Внутренние `/api/chat`, `/api/action`, `/api/execute`,
  `/api/execute/:proposalId/undo`, `/api/session`, `/api/session/config`,
  `/api/health` сохраняют транспорт `data-surface` и текущее поведение.
- Записи исполняются только после подтверждения: `executeProposal` принимает
  значения из `proposal.userFields`, лишние ключи контекста игнорируются.
- Поверхности: первая — `createSurface` с inline `components`/`dataModel`;
  повторная — `deleteSurface` перед `createSurface`.

## Команды

```bash
bun install
bun test
bun run typecheck            # check:guards + tsc scripts + typecheck всех пакетов
bun run dev:server           # packages/a2ui-server/dev
bun run dev:orders           # packages/mock-orders/dev
bun run processes:compile    # перекомпиляция processes/*.md -> *.compiled.json
bash scripts/orders-up.sh    # мок заказов на 127.0.0.1:8090 (--down для остановки)
bash scripts/petstore-up.sh  # petstore на 127.0.0.1:8080 (--down)
```

## Проверка изменений

- Минимум: `bun test` и `bun run typecheck`.
- Для изменений протокола/поверхностей: тесты
  `packages/a2ui-server/test/agui.test.ts` и контрактные проверки против живого
  `POST /awp` эталонными харнессами (`check.mjs`, `hermes-a2ui check`).
- Для изменений конфигураций регламентов: `bun run processes:compile` и
  соответствующие тесты процесса.

## Документация

- [`README.md`](README.md) — вход и быстрый старт.
- [`docs/architecture.md`](docs/architecture.md) — архитектура, потоки, конфигурация.
- [`docs/superpowers/specs/2026-12-14-agui-a2ui-server-design.md`](docs/superpowers/specs/2026-12-14-agui-a2ui-server-design.md) — дизайн стандартного AG-UI/A2UI v1.0 транспорта.
- [`docs/notes/`](docs/notes/) — исторические заметки прогонов.
```

- [ ] **Step 2: Run final validation**

Run:
```bash
cd /home/fvv/workspace/a2ui
test -s AGENTS.md
grep -RIn --exclude=task.md --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=.omo --exclude-dir=.superpowers -E 'spikes/a2ui-react|a2ui-react-spike|2026-12-12-a2ui-platform-design|2026-12-12-a2ui-mvp|NEXT_PUBLIC_API_BASE' README.md AGENTS.md .env.example .gitignore packages config specs profiles processes evals scripts docs/architecture.md || true
bun test && bun run typecheck
git status --short
```

Expected: `grep` prints no stale references; `bun test` all pass; `bun run typecheck` exits 0; `git status --short` shows only `?? task.md`.

- [ ] **Step 3: Commit**

```bash
git add AGENTS.md
git commit -m "docs: add AGENTS.md for server-only repository"
```

Expected: commit created; working tree clean except `task.md`.
