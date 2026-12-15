# Design: server-only restructure and project documentation

Date: 2026-12-15. Status: approved design, awaiting spec review.
Inputs: текущее дерево репозитория, `README.md`, `AGENTS.md` (отсутствует), история пакетов.

## Goal

Привести репозиторий к фактическому состоянию server-only проекта: в нём больше нет
веб-клиента, поэтому убрать оставшиеся клиентские артефакты и добавить актуальное
описание архитектуры, входной `README.md` и практический `AGENTS.md`.

## Scope

### Удалить

- `tz.md` — исходное ТЗ про клиент-серверную платформу; актуальные требования уже
  зафиксированы в серверном дизайне и будут описаны в новой документации.
- `spikes/a2ui-react/` — клиентский spike; после удаления каталог `spikes/` исчезает.
- `docs/notes/a2ui-react-spike.md` — заметка об удалённом клиентском spike.
- `docs/specs/2026-12-12-a2ui-platform-design.md` — client-centric спецификация;
  после удаления каталог `docs/specs/` исчезает.
- `docs/plans/2026-12-12-a2ui-mvp.md` — client-centric план; после удаления каталог
  `docs/plans/` исчезает.

`task.md` остаётся неотслеживаемым входным файлом и не коммитится.

### Обновить

- `.env.example`: убрать `NEXT_PUBLIC_API_BASE` и комментарии про web-client и CORS
  `localhost:3000`; оставить только серверные переменные (`OPENAI_API_KEY`,
  `LLM_BASE_URL`, `A2UI_CONFIG`, `PORT`, `PETSTORE_PORT`).
- `.gitignore`: убрать `.next/` (клиентского Next.js больше нет).
- `packages/a2ui-server/src/render/data/README.md`: исправить происхождение
  вендоренных JSON — источник `@a2ui/web_core@0.18.0`, а не удалённый
  `spikes/a2ui-react/node_modules`; переписать раздел «Why vendored» под текущую
  реальность (`@a2ui/web_core` — devDependency только для тестов, а экспортирует код
  каталога, не JSON-схемы).
- `README.md`: короткий вход в проект на русском языке.
- Создать `docs/architecture.md` и `AGENTS.md`.

### Не трогать

- Исходный код и тесты пакетов, конфиги `config/`, `specs/`, `profiles/`, `processes/`,
  `evals/`, скрипты.
- `docs/superpowers/*` — исторический дизайн и план перехода на AG-UI/A2UI v1.0
  остаются как записи; `docs/notes/*` (кроме удаляемой spike-заметки) остаются
  историческими заметками прогонов.

## Documentation

### `README.md`

Короткий документ:
- что это A2UI v1.0 сервер (`packages/a2ui-server`) без веб-клиента;
- два транспорта: стандартный AG-UI (`POST /awp`, алиас `/ag-ui`, события,
  capabilities, actions, basic catalog) и внутренний legacy `/api/*`;
- карта четырёх пакетов: `a2ui-server`, `shared-protocol`, `mock-orders`,
  `api-profiler`;
- быстрый старт: установка зависимостей, `bun run dev:orders`,
  `bun run dev:server` с `A2UI_CONFIG`/`PORT`, LLM-переменные;
- команды проверки: `bun test`, `bun run typecheck`;
- ссылки на `docs/architecture.md`, `AGENTS.md`, `docs/notes/*`.

### `docs/architecture.md`

Подробное описание серверной архитектуры:
- назначение и границы проекта (OpenAPI-цели, регламенты, LLM-оркестратор, стандартный
  A2UI v1.0 / AG-UI транспорт);
- структура каталогов и роли пакетов, включая `packages/a2ui-server/src/*`
  (`agui`, `http`, `orchestrator`, `render`, `prompt`, `tools`, `write`, `process`,
  `target`, `session`, `dataset`, `openapi`, `profile`, `llm`, `runtime`);
- потоки запросов: `POST /awp` (валидация `RunAgentInput`, capabilities, SSE-события,
  `RUN_ERROR`, actions/proposalId), внутренний `/api/chat` / `/api/action` /
  `/api/execute` / `/api/session*` / `/api/health`;
- оркестратор: инструменты чтения/рендера, датасеты, валидация layout, жизненный
  цикл поверхностей (`createSurface`/`deleteSurface`), официальный basic catalog v1.0;
- write-flow: compose proposal → подтверждение → `executeProposal`, TTL, undo,
  отметки прогресса процесса;
- конфигурация: `config/*.yaml`, `specs/`, `profiles/`, `processes/*.md` и
  `*.compiled.json`, переменные окружения;
- тестирование и приёмка: `bun test`, `bun run typecheck`, контрактные проверки
  AG-UI/A2UI;
- что вне границ проекта (клиент удалён, A2A/MCP, api-profiler/evals вне протокола,
  live Mattermost/Petstore не входят в автоматическую приёмку).

### `AGENTS.md`

Практические правила для агентов:
- проект server-only: не добавлять клиент, UI, Next.js и клиентские скрипты;
- точные версии зависимостей (`exact = true`), не использовать `^`/`~`;
- `packages/*/src` компилируется с `types: []`; host-глобалы только через
  `src/runtime.ts`; запрещены `/// <reference types=... />`, `as any`,
  `@ts-ignore`, `@ts-expect-error`;
- инварианты протокола: `CATALOG_ID` — официальный basic catalog v1.0, никаких
  кастомных компонентов на проводе; `/awp` и `/ag-ui` не отправляют `CUSTOM`,
  порядок `RUN_STARTED` → text/`ACTIVITY_SNAPSHOT` → `RUN_FINISHED`, ошибки после
  открытия потока — только `RUN_ERROR`; внутренние `/api/*` сохраняют `data-surface`;
- команды: `bun test`, `bun run typecheck`, `bun run dev:server`,
  `bun run dev:orders`, `bun run processes:compile`;
- где искать актуальную документацию: `README.md`, `docs/architecture.md`,
  `docs/superpowers/specs/2026-12-14-agui-a2ui-server-design.md`;
- как проверять изменения: тесты + typecheck, для протокола — эталонные харнессы
  `check.mjs` и `hermes-a2ui check`;
- не коммитить `task.md`, `.omo/`, `.superpowers/`, `var/`.

## Validation

- `bun test` и `bun run typecheck` остаются зелёными.
- Поиск по активным файлам (`README.md`, `docs/architecture.md`, `AGENTS.md`,
  `.env.example`, `.gitignore`, `package.json`, исходники и тесты пакетов) не находит
  ссылок на удалённые `web-client`, `NEXT_PUBLIC_API_BASE`, `spikes/a2ui-react`,
  `tz.md` (кроме допустимых исторических `docs/notes` и `docs/superpowers`).
- `git diff` содержит только документацию и перечисленные чистки; рабочее дерево
  чистое, кроме `task.md`.

## Out of scope

- Перенос пакетов или изменение их состава; изменение поведения сервера.
- Переписывание исходного кода, тестов, конфигов и исторических `docs/notes` /
  `docs/superpowers` записей.
