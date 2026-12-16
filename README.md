# Any2UI

Any2UI — A2UI v1.0 сервер (`packages/a2ui-server`) над OpenAPI-целями: LLM-оркестратор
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
  официальный basic catalog v1.0. Диалог живёт по `threadId`: клиент может прислать
  всю переписку в `messages`, но если он шлёт только новую реплику, сервер подставляет
  последние ходы сессии (до 12 сообщений, текст ответа или текст отрисованной
  поверхности).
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
