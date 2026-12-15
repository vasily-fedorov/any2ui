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
