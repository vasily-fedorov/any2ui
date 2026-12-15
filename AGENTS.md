# AGENTS.md

Правила работы в репозитории `any2ui`. Проект содержит только серверную часть:
Any2UI — A2UI v1.0 сервер (`packages/a2ui-server`) и вспомогательные пакеты.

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
