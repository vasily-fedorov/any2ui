# A2UI-платформа: универсальный интерфейс к REST API и пользовательским процессам

**Статус:** принято к реализации
**Дата:** 2026-12-12
**Входной документ:** `tz.md` (исходное ТЗ от Gemini)
**Цель MVP:** доказать, что один сервер, подключённый к чужому OpenAPI + человекочитаемым
регламентам, выдаёт пригодный интерактивный интерфейс на протоколе A2UI, и сделать это
на petstore, локальном моке заказов и Mattermost.

---

## 1. Что решено и почему

Этот раздел фиксирует решения, принятые в обсуждении. Каждое меняет исходное ТЗ.

### 1.1. A2UI — реальный протокол Google, а не свой формат

Исходное ТЗ вводит свой словарь виджетов и называет его «A2UI Spec». Это коллизия имён.
Берём настоящий A2UI: протокол v1.0, каталог компонентов как JSON Schema, рендерер
`@a2ui/react`. Выигрыш: валидация layout по каталогу, отдельный data model, готовые
18 компонентов, возможность позже взять рендерер другой платформы без переделки сервера.

Свои виджеты из ТЗ (`DataTable`, `EntityPassport`, `SmartForm`, `DiffConfirmCard`,
`SystemHealthWidget`) — не отдельный протокол, а **кастомные компоненты нашего каталога**,
расширяющего basic catalog.

### 1.2. OpenAPI задаётся конфигом, не подгружается из чата

`TARGET_OPENAPI_URL` — поле конфига таргета. Загрузка произвольного `openapi.json`
из чата убрана: это инъекционная поверхность и SSRF. Смена таргета — `POST
/api/session/config` по белому списку заранее зарегистрированных конфигов.

### 1.3. Один активный конфиг на сессию

`A2UI_CONFIG` в env задаёт дефолт. Переключение — по имени из `config/`. Загрузка
файла или URL от пользователя отсутствует.

### 1.4. LLM выбирает намерение и авторит интерфейс, код исполняет запись

Разделение обязанностей:

| Что | Кто | Почему |
|---|---|---|
| Выбор операции API | LLM | нужен смысл, а не маппинг имён |
| Layout интерфейса | LLM | это продукт, а не роутинг |
| Сборка тела записи | LLM называет факты + переопределения | часть тела берётся из предыдущих чтений |
| Отправка байтов записи | сервер, по замороженному телу | TOCTOU: подтверждено ровно то, что уйдёт |
| Валидация, 422, откат | сервер | детерминизм и аудит |

### 1.5. Кэш промпта — часть архитектуры, а не оптимизация

Замерено на шлюзе: стабильный префикс 64 246 токенов даёт 64 000 cached при повторном
вызове (100%), изменение первой строки префикса — 0 cached. Цена cache hit на DeepSeek
в 50 раз ниже cache miss.

Следствие: раскладка промпта (раздел 8) — инженерное требование. Ничего волатильного
выше стабильного, детерминированная сериализация, `prompt_cache_hit_tokens` в метриках.

Экономия токенов **не является** критерием качества. Решения принимаются по результату:
латентность, точность выбора операции, число ошибок валидации.

### 1.6. Данные в модель идут дайджестом — по качеству, не по цене

Ответ на 500 строк не отправляется в контекст целиком: это ухудшает выбор (шум в
контексте) и не нужно, потому что A2UI разделяет компоненты и данные. Модель авторит
компоненты с привязкой `{"@path": "/datasets/orders/rows"}`, полные данные пишутся в
data model сервером из рабочего набора.

Модель получает дайджест: количество, имена полей, 5 примеров строк, доступные фильтры.
Этого достаточно, чтобы выбрать колонки и действия.

### 1.7. Предварительный анализ OpenAPI — артефакт репозитория

Спека прогоняется через LLM офлайн, двумя проходами, результат коммитится в
`profiles/`. Это даёт: группы операций, оценку полезности, `effect`, `adminOnly`,
алиасы, интенты и — главное — **дискриминирующие описания** (`when` / `not`), которых
в спеке нет.

Замер на `channels.yaml` Mattermost (60 операций):

| Условие | Точность выбора |
|---|---|
| описания из спеки | 12/15 (80%) |
| только обострённые описания | 12/15 (80%) |
| обострённые описания + карта групп | 14/15 (93%) |

Вывод: работает связка «карта групп + обострённое описание». По отдельности не работает.

---

## 2. Границы MVP

### Входит

- Монорепозиторий: `shared-protocol`, `a2ui-server`, `web-client`, `mock-orders`, `api-profiler`.
- Протокол A2UI v1.0, каталог = basic v1.0 + 5 кастомных компонентов.
- Таргеты: `petstore` (внешняя спека, локальный контейнер), `orders` (наш мок),
  `mattermost` (профиль + eval, без гарантии живого инстанса).
- Чтение: LLM выбирает операцию, авторит layout, сервер отдаёт данные через data model.
- Запись: композиция тела по ссылкам на набор данных, форма недостающих полей,
  подтверждение с diff, исполнение замороженного тела, 422 по полям, компенсация.
- Регламенты: проза → LLM-компилятор → `ProcessSpec`, цели в рейле, прогресс шагов.
- Health-карточка и индикатор статуса.
- Метрики на каждом ходе, eval-набор на таргет.

### Не входит

Мультитенантность, аутентификация пользователей продукта, SSRF-защита (кроме allowlist
путей), хранение сессий в БД, мобильный клиент, стриминг компонентов по мере генерации,
обязательные графики, история диалогов между перезапусками, загрузка OpenAPI из чата.

---

## 3. Архитектура

```
packages/
├── shared-protocol/     типы и Zod-схемы: профиль API, процесс, сессия, события стрима
├── api-profiler/        CLI: профилирование спеки + eval-харнесс
├── a2ui-server/         Hono: конфиг, адаптер, оркестратор, рендер, исполнение
├── web-client/          Next.js App Router: чат + A2UI surface + рейл целей
└── mock-orders/         Hono-мок заказов и возвратов (второй таргет)
config/                  конфиги таргетов (petstore.yaml, orders.yaml, mattermost.yaml)
profiles/                api-profile артефакты (*.generated.json, *.overrides.json, *.json)
processes/               регламенты прозой (*.md)
evals/                   наборы вопросов на таргет (*.jsonl)
docs/                    эта спецификация и планы
```

Поток одного хода:

```
web-client                     a2ui-server                        target API
   │ POST /api/chat                │                                   │
   ├──────────────────────────────►│                                   │
   │                               ├─ собрать A+B (кэш-стабильно)      │
   │                               ├─ streamText (deepseek)            │
   │                               ├─ tool call: getPetsByStatus ─────►│
   │                               │◄──────────────────────────────────┤
   │                               ├─ дайджест → модели                │
   │                               ├─ данные → dataset сессии          │
   │                               ├─ layout (components+dataModel)     │
   │◄──── SSE: text + data-surface ┤                                    │
   ├─ A2uiSurface рендерит        │                                   │
   │                               │                                   │
   │ POST /api/action              │                                   │
   ├──────────────────────────────►│ (select_row → новый ход)           │
   │ POST /api/execute             │                                   │
   ├──────────────────────────────►├─ замороженное тело ──────────────►│
```

---

## 4. Протокол и каталог

### 4.1. Версия и идентификаторы

- Протокол: A2UI **v1.0**.
- Basic catalog: `https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`
  (18 компонентов, 14 функций).
- Наш каталог: `https://a2ui.local/catalogs/a2ui/v1/catalog.json`.

`catalogId` в `createSurface` обязан совпадать с зарегистрированным в рендерере.

### 4.2. Свои компоненты

Пять компонентов. Каждый — JSON Schema в `catalog.json` + React-реализация в клиенте.

**DataTable** — основная таблица.

```json
{
  "type": "object",
  "description": "Табличное представление набора данных с действием по строке.",
  "properties": {
    "component": { "const": "DataTable" },
    "columns": {
      "type": "array",
      "description": "Колонки в порядке отображения.",
      "items": {
        "type": "object",
        "properties": {
          "key": { "type": "string", "description": "Путь в объекте строки." },
          "label": { "type": "string" },
          "type": { "enum": ["text", "number", "date", "status", "currency"] }
        },
        "required": ["key", "label"]
      }
    },
    "rows": {
      "description": "Готовые строки либо привязка к массиву в data model.",
      "oneOf": [
        { "type": "array", "items": { "type": "object" } },
        {
          "type": "object",
          "properties": { "@path": { "type": "string" } },
          "required": ["@path"],
          "additionalProperties": false
        }
      ]
    },
    "rowAction": {
      "type": "object",
      "description": "Событие при клике по строке.",
      "properties": {
        "event": { "type": "string" },
        "idField": { "type": "string", "default": "id" }
      },
      "required": ["event"]
    },
    "emptyText": { "type": "string" }
  },
  "required": ["component", "columns", "rows"]
}
```

**RecordCard** — паспорт сущности.

```json
{
  "properties": {
    "component": { "const": "RecordCard" },
    "title": { "$ref": "common_types.json#/$defs/DynamicString" },
    "subtitle": { "$ref": "common_types.json#/$defs/DynamicString" },
    "fields": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "label": { "type": "string" },
          "value": { "type": ["string", "number", "boolean", "null"] },
          "emphasis": { "enum": ["normal", "warning", "danger"] }
        },
        "required": ["label", "value"]
      }
    },
    "sections": {
      "type": "array",
      "description": "Дополнительные группы полей с заголовком.",
      "items": {
        "type": "object",
        "properties": {
          "title": { "type": "string" },
          "fields": { "type": "array", "items": { "type": "object" } }
        },
        "required": ["title", "fields"]
      }
    },
    "actions": { "$ref": "common_types.json#/$defs/ChildList" }
  },
  "required": ["component", "title", "fields"]
}
```

**FormCard** — сбор недостающих полей.

```json
{
  "properties": {
    "component": { "const": "FormCard" },
    "title": { "type": "string" },
    "description": { "type": "string" },
    "fields": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "name": { "type": "string", "description": "Имя параметра API." },
          "label": { "type": "string" },
          "type": { "enum": ["text", "number", "date", "select", "textarea", "checkbox"] },
          "required": { "type": "boolean" },
          "options": {
            "type": "array",
            "items": { "type": "object", "properties": { "value": {}, "label": { "type": "string" } } }
          },
          "default": {},
          "help": { "type": "string" }
        },
        "required": ["name", "label", "type"]
      }
    },
    "readonlyFields": {
      "type": "array",
      "description": "Поля, известные из контекста; показываются, но не редактируются.",
      "items": { "type": "object" }
    },
    "submitLabel": { "type": "string" },
    "submitAction": {
      "type": "object",
      "properties": {
        "event": { "type": "string" },
        "proposalId": { "type": "string" }
      },
      "required": ["event", "proposalId"]
    }
  },
  "required": ["component", "fields", "submitAction"]
}
```

**ConfirmCard** — подтверждение записи с diff.

```json
{
  "properties": {
    "component": { "const": "ConfirmCard" },
    "proposalId": { "type": "string", "description": "Идентификатор замороженного запроса." },
    "title": { "type": "string" },
    "summary": { "type": "string" },
    "operation": { "type": "string", "description": "operationId целевого API." },
    "method": { "type": "string" },
    "path": { "type": "string" },
    "diff": {
      "type": "array",
      "description": "Изменяемые поля: было → станет.",
      "items": {
        "type": "object",
        "properties": {
          "field": { "type": "string" },
          "from": {},
          "to": {},
          "sensitive": { "type": "boolean" }
        },
        "required": ["field", "to"]
      }
    },
    "destructive": { "type": "boolean" },
    "confirmAction": {
      "type": "object",
      "properties": { "event": { "type": "string" }, "proposalId": { "type": "string" } },
      "required": ["event", "proposalId"]
    },
    "cancelLabel": { "type": "string" }
  },
  "required": ["component", "title", "proposalId", "confirmAction"]
}
```

**HealthCard** — диагностика.

```json
{
  "properties": {
    "component": { "const": "HealthCard" },
    "status": { "enum": ["ok", "degraded", "down", "unknown"] },
    "version": { "type": ["string", "null"] },
    "latencyMs": { "type": ["number", "null"] },
    "httpStatus": { "type": ["number", "null"] },
    "message": { "type": "string" },
    "checkedPath": { "type": "string" },
    "docsUrl": { "type": ["string", "null"] }
  },
  "required": ["component", "status", "message"]
}
```

Если у таргета нет health-эндпоинта: `status: "unknown"`, `message: "Health-эндпоинт
не объявлен в спецификации; проверена доступность базового URL."`

### 4.3. Wire-сообщения, которые генерирует сервер

```jsonc
// создание поверхности
{ "version": "1.0",
  "createSurface": { "surfaceId": "main", "catalogId": "https://a2ui.local/catalogs/a2ui/v1/catalog.json" } }

// компоненты (плоский список, дети по id)
{ "version": "1.0",
  "updateComponents": { "surfaceId": "main", "components": [
    { "id": "root", "component": "Column", "children": ["title", "table"] },
    { "id": "title", "component": "Text", "text": "Доступные питомцы" },
    { "id": "table", "component": "DataTable",
      "columns": [{ "key": "id", "label": "ID" }, { "key": "name", "label": "Имя" }],
      "rows": { "@path": "/datasets/pets/rows" },
      "rowAction": { "event": "select_row", "idField": "id" } }
  ] } }

// данные
{ "version": "1.0",
  "updateDataModel": { "surfaceId": "main", "path": "/",
    "value": { "datasets": { "pets": { "rows": [ { "id": 1, "name": "doggie" } ] } } } } }
```

Действия с клиента приходят как `action`:

```json
{ "version": "1.0",
  "action": { "name": "select_row", "surfaceId": "main",
    "sourceComponentId": "table", "timestamp": "…",
    "context": { "id": 10 } } }
```

### 4.4. Что валидируется

Перед отправкой layout проходит `validateLayout(components)`:

1. Ровно один корень (компонент, на который никто не ссылается).
2. Все `child` / `children` ссылаются на существующие `id`.
3. Нет циклов.
4. Каждый компонент существует в каталоге, свойства соответствуют схеме (Ajv).
5. Обязательные поля на месте.

При ошибке — один цикл починки: текст ошибок валидатора уходит модели, она исправляет,
layout валидируется снова. Второй провал — фолбэк `DataTable` из дайджеста с пометкой
в метриках `validation_retries: 2, fallback: true`.

---

## 5. Артефакт `api-profile`

### 5.1. Назначение

Офлайн-анализ спеки. Ключ — `sha256(нормализованная спека) + promptVersion + model`.

### 5.2. Схема

```ts
type Usefulness = "core" | "common" | "rare" | "noise";
type Effect = "read" | "create" | "update" | "delete";

interface ApiProfile {
  version: 1;
  targetId: string;
  specHash: string;
  promptVersion: string;
  model: string;
  generatedAt: string;
  groups: Array<{
    id: string;
    title: string;
    purpose: string;
    operationIds: string[];
  }>;
  operations: Record<string, {
    id: string;              // operationId из спеки
    method: string;
    path: string;
    usefulness: Usefulness;
    effect: Effect;
    adminOnly: boolean;
    requires: string[];      // права из описания
    when: string;            // ≤110 символов: какой интент обслуживает
    not: string;             // ≤80 символов: на что похоже и почему не оно
    aliases: string[];       // 3–5 ключей, ru + en
    intents: string[];       // 1–3 фразы, как скажет пользователь
    notes?: string;          // ≤120 символов, только неочевидное
    manual?: boolean;        // пришло из overrides
  }>;
}
```

### 5.3. Два прохода

**Проход 1 — картография.** Вход: id, method, path, summary, description (до 300 симв.),
имена параметров, `$ref` тела. Выход: группы, usefulness, effect, adminOnly, requires,
aliases, intents, notes. Промпт требует покрыть каждую операцию ровно один раз.

**Проход 2 — дискриминация.** Вход: id, method, path, описание. Выход: `when` + `not`.
Промпт требует назвать ближайшего двойника и различитель. Это то, что вытаскивает
дефекты вроде `SearchAllChannels`, которое в спеке описано так, что притягивает
удаление, смену приватности и mark-read.

Оба прохода: `temperature: 0`, чанки по ~60 операций, `max_tokens` 24000/32000.

### 5.4. Файлы и мерж

```
profiles/<target>.generated.json   перезаписывается генератором
profiles/<target>.overrides.json   ручные правки, не перезаписывается
profiles/<target>.json             результат мержа, коммитится, читается сервером
```

Мерж: по каждому `id` поля из `overrides` побеждают, `manual: true` проставляется.
Дополнительно `overrides` может содержать `hidden: [id]` и `mergedInto: {from: to}`.

### 5.5. Инварианты сборки

- Каждый `id` в `operations` существует в спеке.
- Каждый `id` в `groups[].operationIds` существует в `operations`.
- Каждая операция ровно в одной группе.
- Нет операций, отсутствующих в `operations`.
- Нарушение — **ошибка сборки** с точным списком сирот, не предупреждение.

Нет профиля — фолбэк на сырые описания спеки, в UI плашка «без анализа API», метрика
`profile: "fallback"`.

### 5.6. Замеренная стоимость

60 операций: проход 1 — 13 с, $0.008; проход 2 — 28 с, $0.014.
Mattermost, 603 операции: ~10 чанков × 2 прохода ≈ 8–10 минут, ~$0.2–0.3, один раз
на версию спеки.

---

## 6. Сервер

### 6.1. Модули

```
src/
├── config.ts             загрузка и валидация config/*.yaml, allowlist таргетов
├── openapi/parser.ts     разбор спеки → OperationDescriptor[]
├── openapi/classify.ts   business / system / ignored по профилю и allowlist
├── profile/load.ts       чтение профиля, инварианты, фолбэк
├── tools/build.ts        OperationDescriptor + профиль → AI SDK tools
├── prompt/blocks.ts      блоки A/B/C/D, детерминированная сериализация, хеш
├── session/store.ts      сессии в памяти: конфиг, датасеты, цель, health
├── dataset/store.ts      рабочий набор данных, ref-ключи, etag, preImage
├── orchestrator/chat.ts  streamText, обработка tool calls, сборка стрима
├── render/view.ts        компактный путь (ViewSpec → components)
├── render/layout.ts      валидация LLM-layout, retry, фолбэк
├── render/catalog.ts     каталог: basic + кастомные схемы
├── write/compose.ts      композиция тела по ссылкам, заморозка, diff
├── write/execute.ts      исполнение, 422 → ошибки по полям, компенсация
├── process/compile.ts    проза → ProcessSpec, кэш по хешу
├── process/progress.ts   отметка шагов по успешным tool calls
├── http/chat.ts          POST /api/chat (SSE)
├── http/action.ts        POST /api/action
├── http/execute.ts       POST /api/execute, /api/execute/:id/undo
├── http/session.ts       GET /api/session, POST /api/session/config
├── http/health.ts        GET /api/health
├── metrics.ts            запись хода в var/metrics.jsonl
└── server.ts             сборка Hono, middleware, CORS
```

### 6.2. Конфиг таргета

```yaml
# config/petstore.yaml
id: petstore
title: Swagger Petstore
openapi: ./specs/petstore.yaml          # локальный файл или URL
baseUrl: http://localhost:8080/api/v3
profile: profiles/petstore.json         # опционально
processes:
  - processes/petstore.md               # опционально
health:
  path: /health                         # опционально; нет — status unknown
models:
  render: deepseek-flash-nothink        # рендер-ход
  plan: deepseek-flash                  # планирование, компиляция регламента
auth:
  type: bearer
  tokenEnv: PETSTORE_TOKEN              # опционально
allow:
  methods: [GET, POST, PUT, DELETE]
  paths: ["*"]                          # для MM сужается
```

`config.ts` валидирует Zod'ом и **не допускает** отсутствия `baseUrl` и `openapi`.

### 6.3. Инструменты для LLM

Имя = `operationId`, санитизированный до `^[a-zA-Z0-9_-]{1,64}$`. Коллизии разрешаются
суффиксом метода.

Описание инструмента — из профиля:

```
{when}
NOT: {not}
{notes}
```

Параметры — JSON Schema из спеки через `jsonSchema()`.

Аргументы:

```ts
interface ToolArgs {
  params?: Record<string, unknown>;        // параметры API
  from?: Record<string, string>;           // имя параметра → ключ датасета
  overrides?: Record<string, unknown>;     // явные значения пользователя
  userFields?: string[];                   // поля, которые заполняет человек
}
```

Поведение зависит от `effect`:

- `read` — сразу HTTP к таргету. Результат: дайджест модели, полные данные в датасет,
  компонент в surface по решению модели.
- `create` / `update` / `delete` — **HTTP не выполняется**. Тело собирается из
  `from` + `overrides`, отсутствующие обязательные поля становятся `userFields`,
  возвращается proposal. Модель рендерит `FormCard` (если есть незаполненные) или
  `ConfirmCard`.

Это единая точка, где LLM не может «просто отправить запрос».

### 6.4. Дайджест результата чтения

```ts
interface ResultDigest {
  ref: string;                 // "result:GetPets:7f3a" — ключ в датасете
  operationId: string;
  count: number;
  fields: string[];            // объединение ключей
  sample: unknown[];           // до 5 строк
  filtersSeen?: Record<string, unknown[]>;
  truncated: boolean;
}
```

Модель видит `ResultDigest`, рендерит layout с `{"@path": "/datasets/<key>/rows"}`.
Сервер пишет в data model реальные строки из датасета.

### 6.5. Сессия

```ts
interface SessionState {
  id: string;
  targetId: string;
  activeGoal: string | null;
  screenContext: { surfaceId: string; selectedRef: string | null };
  datasets: Map<string, DatasetEntry>;
  proposals: Map<string, Proposal>;     // ожидающие подтверждения
  health: { status: string; checkedAt: string; version?: string };
  turns: number;
}

interface DatasetEntry {
  key: string;
  operationId: string;
  fetchedAt: string;
  etag?: string;
  data: unknown;
  rows?: unknown[];
}

interface Proposal {
  id: string;
  operationId: string;
  method: string;
  path: string;
  body: unknown;            // ЗАМОРОЖЕНО
  headers: Record<string, string>;
  diff: Array<{ field: string; from?: unknown; to: unknown }>;
  preImage?: unknown;       // для компенсации
  createdAt: string;
  expiresAt: string;
}
```

Сессии в памяти, TTL 2 часа, без БД.

### 6.6. Эндпоинты

| Метод | Путь | Назначение |
|---|---|---|
| POST | `/api/chat` | SSE: текст + `data-surface`, `data-goals`, `data-health` |
| POST | `/api/action` | A2UI `action` → новый ход оркестратора |
| POST | `/api/execute` | `{sessionId, proposalId, values}` → запись |
| POST | `/api/execute/:proposalId/undo` | компенсация в окне 15 с |
| GET | `/api/session` | цель, пилюли, health, сводка датасетов |
| POST | `/api/session/config` | `{targetId}` из allowlist |
| GET | `/api/health` | здоровье сервера, не таргета |

Тело `/api/chat`: `{ sessionId, messages }` в формате AI SDK UI messages.

### 6.7. Стрим

`createUIMessageStream` + `writer.merge(streamText(...).toUIMessageStream())`.
Дополнительные части:

```ts
writer.write({ type: "data-surface", id: surfaceId, data: { messages: A2UIMessage[] } });
writer.write({ type: "data-goals", id: "goals", data: { goals, activeGoal, steps } });
writer.write({ type: "data-health", id: "health", data: healthSnapshot });
```

`data-surface` идемпотентна: повторная запись с тем же `id` заменяет предыдущую.

---

## 7. Запись и откат

### 7.1. Композиция тела

Модель вызывает write-инструмент:

```json
{
  "from": { "orderId": "entity:order:42", "currency": "entity:order:42" },
  "overrides": { "reason": "damaged" },
  "userFields": ["amount"]
}
```

Сервер:

1. Разрешает каждый ключ датасета; несуществующий ключ — ошибка инструмента, модель
   получает список доступных ключей.
2. Мапит по JSON Schema `requestBody` из спеки. Поле, у которого нет значения и нет
   `from`, и которое обязательно → попадает в `FormCard`.
3. Валидирует собранный объект Ajv.
4. Считает diff: для `update` — против `preImage` из датасета, для `create` — список
   полей, для `delete` — весь объект как удаляемый.
5. Замораживает тело, создаёт `Proposal`, возвращает `proposalId`.
6. Модель рендерит `FormCard` / `ConfirmCard` с `submitAction.proposalId`.

### 7.2. Исполнение

`POST /api/execute` с `{proposalId, values}`:

1. Проверяет TTL proposal (10 минут) и сессию.
2. Дополняет замороженное тело значениями из `values` — **только** для полей из
   `userFields`; попытка передать другое поле отклоняется.
3. Повторно валидирует Ajv.
4. Отправляет HTTP с `Authorization` из конфига.
5. `2xx` → success, инвалидирует затронутые датасеты, отдаёт `undoAvailable` если есть
   `preImage` и операция компенсируема.
6. `422` → маппит `errors[]` таргета в `fieldErrors` и возвращает их в форму.
7. `409` → «данные изменились», предлагает перечитать.

### 7.3. Откат — честный

Компенсация только там, где она выразима:

| Операция | Откат |
|---|---|
| `update` с `preImage` | обратный `PATCH`/`PUT` старым телом |
| `create` | `DELETE` созданного, если id известен из ответа |
| `delete` | **нет** — «Удалено, восстановление недоступно» |

Окно 15 секунд — UI-подсказка, а не магия. Никакого «откатим что угодно».

---

## 8. Раскладка промпта и кэш

### 8.1. Четыре блока

```
A. Неизменяемое  (на деплой)
   роль, правила вывода, каталог A2UI (компактно), few-shot примеры

B. Конфигурация  (меняется только со сменой спеки/регламентов)
   tools (обострённые описания), карта групп, ProcessSpec'и

C. Сессия        (меняется редко)
   активная цель, профиль пользователя, сводка фактов

D. Ход           (меняется всегда)
   дайджесты датасетов, результаты вызовов, подсказка групп, сообщение пользователя
```

### 8.2. Требования

- Ничего волатильного выше стабильного. Время, `sessionId`, `requestId` — только в D.
- Детерминированная сериализация: tools отсортированы по `operationId`, ключи JSON
  отсортированы, `undefined` не сериализуется, пустые строки не появляются.
- A+B — чистая функция от конфига и профиля; хеш содержимого пишется в метрику.
- `prompt_cache_hit_tokens` логируется каждый ход. Падение hit-rate — дефект сборки
  промпта, а не свойство провайдера.
- Смена профиля инвалидирует кэш — это ожидаемо и происходит редко.

### 8.3. Модели по роли

| Роль | Модель | Обоснование |
|---|---|---|
| Рендер-ход (покажи, открой, отфильтруй) | `deepseek-flash-nothink` | TTFT 2.27 с против 5.15 с, 40 строк: 3.99 с против 6.84 с |
| Планирование, компиляция регламента, разбор неоднозначного | `deepseek-flash` | нужен reasoning |
| Профилирование спеки | `deepseek-flash`, `temperature: 0` | качество классификации |

`qwen3.7-flash` в рендер не ставим: 40.16 с, TTFT 36.2 с.
Выбор модели — в конфиге, не в коде.

---

## 9. Регламенты

### 9.1. Вход — проза

Никакой обязательной машиночитаемой обвязки. Пример:

```md
# Возврат заказа

Пользователь хочет вернуть заказ. Сначала найди заказ по номеру и покажи его
кратко. Возврат возможен только для доставленных заказов — если статус другой,
объясни почему нельзя. Затем спроси сумму и причину. Сумма не может превышать
стоимость заказа. Если по заказу уже был возврат, скажи об этом и не создавай
второй. Перед созданием покажи пользователю, что изменится.
```

### 9.2. Компиляция

`compileProcess(md, model)` → `ProcessSpec`:

```ts
interface ProcessSpec {
  id: string;
  title: string;
  steps: Array<{
    title: string;
    doneWhen: { operationId: string; resultPredicate?: string };
  }>;
  rules: string[];              // в system prompt
  toolAffinity: string[];       // подсказка групп, не фильтр
  warnings: string[];           // что LLM не поняла
}
```

Кэш по `sha256(md + promptVersion + model)`. Компиляция не на каждый запрос.

### 9.3. Показ автору

В рейле отображается разобранный вид: шаги, правила, неясности. Автор правит прозу,
если разобрано неверно. Это одновременно отладка и фича.

### 9.4. Прогресс

Шаг считается выполненным, когда прошёл успешный tool call с нужным `operationId`
и, если задан, `resultPredicate` вернул true. Никакой LLM-оценки «выполнено ли».

---

## 10. Клиент

### 10.1. Компоновка

```
┌──────────────────────────────────────────────────────────────┐
│ TopStatusBar: цель таргета · health · [Сменить API]          │
├───────────────────────────────┬──────────────────────────────┤
│ Workspace                     │ ProactiveRail                │
│  ChatPane (узкая, слева)      │  Goal Pills                  │
│  A2uiSurface (центр, 68%)     │  Прогресс шагов              │
│                               │  Быстрые действия            │
├───────────────────────────────┴──────────────────────────────┤
│ CommandBar: ввод свободного запроса                          │
└──────────────────────────────────────────────────────────────┘
```

Рейл показывает `ProcessSpec`: заголовок, шаги с отметками, правила свёрнуто.
Без регламента — пилюли из групп профиля.

### 10.2. Стек

- Next.js App Router, React 19, TypeScript strict.
- Tailwind + shadcn/ui.
- `@a2ui/react` + `@a2ui/web_core` для surface.
- `@ai-sdk/react` `useChat` для чата.
- TanStack Table внутри `DataTable`.
- Recharts — только если в датасете обнаружен числовой ряд; на MVP не обязателен.

### 10.3. Каталог на клиенте

`registerCatalog`-эквивалент: basic catalog из `@a2ui/web_core` + пять реализаций
через `createComponentImplementation`. Каждая реализация получает `useNodeView()` для
значений и `useA2uiSurface()` для отправки действий.

### 10.4. Обработка `data-surface`

`useChat` → на часть `data-surface` применить сообщения к `MessageProcessor` сессии.
Поверхность `main` живёт весь сеанс, компоненты заменяются по `id`, data model
обновляется отдельным сообщением.

---

## 11. Таргеты

### 11.1. Petstore

Публичный `petstore3.swagger.io` с этой машины отдаёт **403** — недоступен.
Поэтому: официальный контейнер `swaggerapi/petstore3:unstable` на `localhost:8080`,
спека — `https://petstore3.swagger.io/api/v3/openapi.json` из репозитория
`swagger-api/swagger-petstore` (OpenAPI 3.0.4, 13 путей), положенная в `specs/`
и закоммиченная.

Образ пиннится по digest после первого pull. Health-эндпоинта в спеке нет — это
проверка ветки `status: unknown`.

### 11.2. Мок заказов

`packages/mock-orders`, Hono, seed в памяти.

Эндпоинты: `GET /openapi.json`, `GET /health`, `GET /orders`, `GET /orders/{id}`,
`PATCH /orders/{id}`, `POST /refunds`, `GET /refunds`.

Правила:
- `PATCH` требует `If-Match` с ETag; несовпадение → `409`.
- `POST /refunds` → `422` с `errors: [{field, message}]` если: статус не `delivered`,
  сумма больше `total`, сумма ≤ 0, по заказу уже есть возврат.
- Валюта берётся из заказа, не из запроса.

Seed: 12 заказов, покрывающих все статусы, один с существующим возвратом.

### 11.3. Mattermost

Профиль на 603 операции, eval-набор 30 вопросов, порог ≥90%. Живой инстанс не
требуется для сдачи этапа: проверяется выбор операции и рендер, а не реальные данные.

---

## 12. Метрики

На каждый ход в `var/metrics.jsonl`:

```jsonc
{
  "ts": "2026-12-12T13:00:00Z",
  "sessionId": "…", "turn": 3, "targetId": "petstore",
  "model": "deepseek-flash-nothink",
  "prefixHash": "sha256:…", "profileHash": "sha256:…", "processHash": "sha256:…",
  "promptTokens": 2278, "cacheHitTokens": 2048, "cacheMissTokens": 230,
  "completionTokens": 1254, "ttftMs": 2270, "totalMs": 3990,
  "toolCalls": ["GetPetsByStatus"],
  "renderMode": "layout", "validationRetries": 0, "fallback": false,
  "goal": "refunds", "stepCompleted": 1
}
```

Eval-харнесс читает эти записи и/или гоняет выбор операции напрямую.

---

## 13. Приёмка

### 13.1. Функциональные сценарии (petstore)

1. Контейнер поднят, `A2UI_CONFIG=petstore` → UI открывается.
   `HealthCard`: `status: "unknown"`, сообщение про отсутствие health-эндпоинта,
   проверен базовый URL.
2. «покажи доступных питомцев» → `DataTable` с данными, `prompt_cache_hit_tokens > 0`
   на втором ходе.
3. Клик по строке → `RecordCard` питомца, выбранный id в `screenContext`.
4. «добавь питомца» → `FormCard` только с недостающими полями → submit от имени
   пользователя → реальный `POST /pet` → success, таблица обновилась.
5. Селектор моделей: рендер-ход идёт на `nothink`, план — на `flash` (видно в метриках).

### 13.2. Функциональные сценарии (orders)

6. `A2UI_CONFIG=orders` → рейл показывает цель «Возврат заказа», шаг 1 не выполнен.
7. «найди заказ 42» → шаг 1 выполнен, `RecordCard`.
8. «сделай возврат на 500» → модель собирает тело из `entity:order:42`
   (`currency` и `customer_id` взяты из датасета, не выдуманы), `FormCard` на
   `amount`/`reason`, `ConfirmCard` с diff.
9. Сумма больше стоимости → `422`, подсветка поля, текст ошибки из API, возврат в форму.
10. Успешный `PATCH` → Undo доступен 15 с → состояние вернулось.
11. `DELETE` → Undo недоступен, честное сообщение.
12. Повторный возврат → отказ по правилу, без обращения к API.

### 13.3. Матрица правды

13. Тело, отправленное в API, **байт-идентично** замороженному `Proposal.body`
    плюс значения `userFields`. Проверяется тестом.
14. Попытка передать в `/api/execute` поле не из `userFields` → `400`.

### 13.4. Mattermost

15. Профиль собран, инварианты проходят, 0 сирот.
16. Eval 30 вопросов: точность выбора операции **≥90%**.
17. Проверка `adminOnly`: операция с `requires: [manage_system]` при обычном токене
    даёт внятное сообщение о правах, не сырой 403.

### 13.5. Регресс

18. `bun test` зелёный в одном прогоне.
19. `bun run build` для всех пакетов без ошибок типов.
20. Профиль без профиля-артефакта: сервер работает, плашка «без анализа API»,
    метрика `profile: "fallback"`.

---

## 14. Риски

| Риск | Влияние | Смягчение |
|---|---|---|
| API `@a2ui/react` не подтверждён на нашем стеке (примеры в доках — Lit/Angular) | блокирует клиент | Task 1 — спайк до всего остального; фолбэк — тонкий адаптер над `web_core` `MessageProcessor` |
| Порядок применения `data-surface` и текстовых дельт | мигание UI | surface применяется целиком, идемпотентно, по `id` |
| Docker-тег `unstable` уплывёт | petstore перестанет стартовать | пиннинг по digest, спека закоммичена |
| Mattermost требует реального инстанса и токена | этап 9 не проверен на данных | eval на выборе операции не требует данных; живой прогон — опция |
| `deepseek-flash` нестабилен в JSON для 603 операций | мусорный профиль | чанки по 60, `temperature: 0`, инварианты сборки, `overrides` руками |
| Кэш промпта best-effort, живёт часы | первый ход после простоя дороже и медленнее | принято, не лечится; метрика показывает |

---

## 15. Открытые вопросы (не блокируют MVP)

1. Нужен ли график как обязательный компонент, или достаточно числовых колонок.
2. Формат хранения истории сессий, когда появится БД.
3. Стратегия allowlist хостов, когда появится мультитенантность.
4. Нужен ли `Chart` в каталоге или достаточно `DataTable` + `RecordCard` для демо.
