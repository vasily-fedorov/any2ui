# Итоговое ТЗ: Универсальный A2UI-сервер (OpenAPI + Регламенты) и Эталонный Веб-клиент

## Архитектурная концепция
Система строится как **клиент-серверная платформа генеративного UI**, где движок оркестрации полностью отвязан от конкретного фронтенда:

1. **Универсальный A2UI-сервер (`packages/a2ui-server` на Node.js / TypeScript + Hono):**
   - Подключается к любому внешнему **REST API (OpenAPI / Swagger)** и человекочитаемым бизнес-регламентам (`processes/*.md`).
   - Взаимодействует с LLM, выполняет `GET`-запросы к целевому REST API и отдает наружу стандартизированный **поток декларативных JSON-виджетов (A2UI Spec)**, текстовые комментарии, проактивные цели и статус здоровья бэкенда.
   - К этому серверу может подключиться **любой клиент** (веб, мобильное приложение, виджет), поддерживающий общий контракт протокола.

2. **Эталонный Веб-клиент (`packages/web-client` на Next.js + `assistant-ui` + `shadcn/ui`):**
   - Единственный интерфейс пользователя (3-зонный AI-Native Workspace).
   - Подключается к A2UI-серверу, передает ему контекст экрана (`activeEntity`, `activeGoal`) и рендерит присланные JSON-виджеты в богатые React-компоненты (`TanStack Table`, `Recharts`, формы `shadcn/ui`).

---

## Стек и готовые библиотеки (не писать с нуля)
- **Авто-генерация схем из Swagger:** **`openapi-zod-client`** (или `@hey-api/openapi-ts`) для превращения любого `openapi.json` в типизированные Zod-схемы и инструменты (`tools`).
- **AI-движок сервера:** **Vercel AI SDK** (`ai`, `@ai-sdk/openai`) с поддержкой любого OpenAI-совместимого API (`LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`).
- **UI-инфраструктура клиента:** **`assistant-ui`** (`@assistant-ui/react`, хук `makeAssistantToolUI` для маппинга вызовов инструментов на виджеты) + **Tailwind CSS + shadcn/ui + TanStack Table + Recharts**.

---

## Структура монорепозитория

```text
/
├── processes/                        # Опциональные регламенты по умолчанию (Markdown)
├── packages/
│   ├── shared-protocol/              # Общие TypeScript/Zod контракты A2UI-виджетов и событий
│   │   └── widget-schemas.ts         # Схемы: SetupWidget, DataTable, EntityPassport, Chart, SmartForm, DiffConfirmCard, SystemHealthWidget
│   ├── a2ui-server/                  # Универсальный сервер-оркестратор (Hono / Fastify)
│   │   ├── session-config.ts         # Хранение конфигурации на уровне сессии (OpenAPI URL, токены, .md регламенты)
│   │   ├── openapi-adapter.ts        # Парсер openapi.json: разделение на business_tools и system_tools (/health, /docs)
│   │   ├── process-loader.ts         # Извлечение целей (Goal Pills) и правил из Markdown (или авто-генерация из Swagger)
│   │   ├── orchestrator.ts           # LLM-оркестратор: вызов GET-ручек + генерация декларативных виджетов
│   │   └── server.ts                 # Эндпоинты (/api/stream, /api/execute, /api/proactive, /api/session/configure)
│   └── web-client/                   # Эталонный фронтенд на Next.js + assistant-ui + shadcn/ui
│       └── src/
│           ├── components/
│           │   ├── WorkspaceLayout.tsx   # Верхняя панель статуса + 3 зоны (Лента, Правая панель, Командная строка)
│           │   ├── TopStatusBar.tsx      # Индикатор здоровья бэкенда (/health), кнопка смены API/регламентов
│           │   ├── ProactiveSidebar.tsx  # Чипсы целей (Goal Pills), прогресс активной цели и кнопки следующих шагов
│           │   └── widgets/              # Маппер JSON-схем в React-компоненты
│           └── app/page.tsx
```

---

## Детальные требования к реализации

### 1. Динамическая конфигурация на лету (`session-config.ts` + `SetupWorkspaceWidget`)
Параметры `TARGET_OPENAPI_URL` и папка `processes/*.md` в `.env` являются **опциональными**. Сервер хранит конфигурацию **на уровне сессии (`sessionId`)**:
- **Холодный старт:** Если в сессии и в `.env` не задан активный `openapi.json`, сервер возвращает стартовый виджет **`SetupWorkspaceWidget`** (форма подключения):
  - Поле ввода URL `openapi.json` (или загрузка файла `.json`/`.yaml`), `Base URL` и `Auth Token`.
  - Поле загрузки `.md`-файлов регламентов или текстовое поле для описания бизнес-правил в свободной форме.
  - Кнопка **«Запустить демо-режим»** (подключает встроенный мок Swagger по управлению заказами/возвратами и тестовые регламенты).
- **Обновление через чат:** Если пользователь в любой момент кидает в командную строку ссылку на Swagger или новый текст регламента, LLM вызывает системный инструмент `configure_session` и обновляет `tools` и `Goal Pills` без перезагрузки страницы.
- **Авто-цели без регламентов:** Если подключен только голый `openapi.json` без `.md`-файлов, LLM сама анализирует эндпоинты и генерирует 3–4 стартовых чипса целей (`Goal Pills`) для правой панели.

### 2. Парсер OpenAPI и системные эндпоинты (`openapi-adapter.ts`)
При парсинге `openapi.json` разделять ручки на три категории:
1. **`business_tools`:** Продуктовые `GET`, `POST`, `PATCH`, `DELETE` ручки (превращаются в Zod-схемы и инструменты LLM).
2. **`system_tools`:** Эндпоинты мониторинга и документации (`/health`, `/healthz`, `/status`, `/version`, `/docs`, `/redoc`).
   - Привязываются к индикатору в верхней панели **`TopStatusBar`** (`🟢 API Online` / `🔴 Ошибка соединения` + версия API).
   - По клику на индикатор (или по запросу в чате *«проверь статус сервера»*) в центральной ленте рендерится **`SystemHealthWidget`** (карточка диагностики с ответом `/health` и ссылкой на `/docs`).
3. **Игнорируемые:** Низкоуровневые технические ручки вроде `/auth/refresh` или `/openapi.json`.

### 3. Логика LLM-оркестратора и исполнение форм (`orchestrator.ts` + `server.ts`)
- **Показ данных (`GET`):** LLM вызывает нужный `business_tool` (с пробросом заголовка `Authorization` пользователя), анализирует ответ и возвращает декларативную спецификацию **`DataTable`**, **`EntityPassport`** или **`Chart`** с коротким комментарием (1–2 предложения).
- **Сбор данных (`POST`/`PATCH`/`DELETE`):** LLM берет схему обязательных полей из Swagger, вычитает уже известные из контекста экрана поля и возвращает **`SmartForm`** (только для недостающих полей) или **`DiffConfirmCard`** (сравнение «Было -> Стало» для критичных/удаляющих операций).
- **Исполнение форм (`/api/execute`):** Проксирует отправку форм в целевой REST API, парсит ошибки валидации `422` (возвращая их по полям для подсветки в форме) и поддерживает откат (`Undo` на 15 сек) для `PATCH`/`PUT`.

### 4. Эталонный Веб-клиент (`packages/web-client`)
- Построен на **Next.js (App Router) + `assistant-ui` + `shadcn/ui`**.
- **Компоновка экрана (`WorkspaceLayout.tsx`):**
  - **Верхняя панель (`TopStatusBar`):** Индикатор статуса целевого API (`/health`), название подключенного проекта и кнопка `[Сменить API / Добавить регламент]`.
  - **Центральная лента (`#workspace-stream`, ~68%):** Поток диалога, где ответы сервера рендерятся в интерактивные виджеты через `makeAssistantToolUI`. Клик по строке в `DataTable` обновляет контекст экрана и открывает `EntityPassport`.
  - **Правая панель (`#proactive-sidebar`, ~32%):** Отображает чипсы возможных целей (`Goal Pills`), прогресс активной цели и 2–3 кнопки быстрых действий в 1 клик.
  - **Нижняя командная строка (`#command-bar`):** Поле ввода `assistant-ui` для свободных запросов, уточнения направления или подключения нового API.

---

## Пошаговый план запуска для агента
1. **Этап 1 (Монорепозиторий и контракты):** Создай структуру `packages/shared-protocol`, `packages/a2ui-server` и `packages/web-client`. Опиши общие Zod-схемы всех виджетов в `shared-protocol/widget-schemas.ts`.
2. **Этап 2 (Универсальный A2UI-сервер):** Реализуй `session-config.ts`, `openapi-adapter.ts` (на базе `openapi-zod-client` + мок Swagger с ручками `/orders`, `/refunds` и `/health`), `process-loader.ts` и `orchestrator.ts` на Vercel AI SDK с поддержкой `MOCK_LLM=true` и реального OpenAI-совместимого API.
3. **Этап 3 (Веб-клиент на `assistant-ui`):** Собери интерфейс на Next.js + `assistant-ui` + `shadcn/ui` + `TanStack Table` + `Recharts`, подключи его к серверу и проверь оба сценария: холодный старт через `SetupWorkspaceWidget` (с запуском демо-режима) и полный цикл работы с таблицей, формой возврата, ошибками `422` и проверкой `/health`.

---

## Статус реализации (2026-12-14)

Транспорт и каталог приведены к стандарту A2UI v1.0 / AG-UI: серверный эндпоинт `POST /awp` (алиас
`/ag-ui`), официальный basic catalog v1.0, `ACTIVITY_SNAPSHOT` с `a2ui_operations`, действия в
`a2uiAction.userAction`. Веб-клиент удалён — проект содержит только сервер `packages/a2ui-server`.
Пункты выше про `SetupWorkspaceWidget`, `/api/stream`, `/api/proactive` и `shared-protocol/widget-schemas.ts`
не реализованы; актуальное описание — в `README.md`.
