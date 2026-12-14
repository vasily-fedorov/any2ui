# orders target — write-path acceptance (scenarios 6–12, truth matrix 13–14)

The second target is the in-memory orders/refunds mock built from this repo
(`packages/mock-orders`, `Bun.serve` on 8090), pinned to its own committed
OpenAPI snapshot `specs/orders.json` and the LLM-generated profile
`profiles/orders.json`. This note records the launcher, the profile commands
and counts, the live acceptance scenarios from spec §13.2 with the actual
metric lines, the truth-matrix results from §13.3, and the deliberate undo
limits.

## Run

```bash
bash scripts/orders-up.sh           # start the mock, wait for /health (60 s)
bash scripts/orders-up.sh --down    # stop it via the pidfile
```

`scripts/orders-up.sh` starts `bun run --cwd packages/mock-orders dev` in the
background with a pidfile (no Docker image exists for this mock),
`ORDERS_PORT` overrides 8090, and `--build` is accepted as an alias of the
default start. It prints the pid and the health result and exits non-zero if
`/health` never answers.

Server and client:

```bash
A2UI_CONFIG=orders PORT=4096 bun run --cwd packages/a2ui-server dev   # :4096
bun run dev:client                                                   # :3000
```

Environment for the recorded run: gateway `http://localhost:4000/v1`, render
model `deepseek-flash-nothink`, plan model `deepseek-flash`, mock restarted
before the run so the seed was fresh. Requests were replayed through
`/api/chat`, `/api/execute` and `/api/session` with curl-equivalent `fetch`
calls. For the write-path evidence a small recording proxy sat in front of the
mock (server base URL stayed `http://localhost:8090`, upstream on 8091); it
logged every request the server sent to the mock and forwarded it unchanged,
so the `POST /refunds` and `PATCH /orders/{id}` bodies below are what the mock
actually received, not what the UI showed. `var/metrics.jsonl` grew from 212
lines at resume to 278 lines across the live runs (lines 213–278); the unit
suites and typecheck afterwards left it at 278.

## Profile commands and counts

```bash
bun run --cwd packages/api-profiler src/cli.ts profile --spec http://localhost:8090/openapi.json --target orders
bun run --cwd packages/api-profiler src/cli.ts merge --spec specs/orders.json --target orders
bun run --cwd packages/api-profiler src/cli.ts check --spec specs/orders.json --target orders
```

`specs/orders.json` is a byte-identical snapshot of the live
`GET http://localhost:8090/openapi.json` (6713 bytes; `cmp` equal). `merge`
and `check` need `--spec specs/orders.json` because the profiler CLI defaults
`--spec` to `specs/<target>.yaml`, which does not exist for orders.

`check --spec specs/orders.json --target orders` output:

```text
resolved spec path: ../../specs/orders.json
checked /home/fvv/workspace/a2ui/profiles/orders.json
operations: 6 (spec 6)
groups: 3
usefulness: core=3 common=2 rare=0 noise=1
adminOnly: 0, hidden: 0, manual: 0
invariants: ok
```

Six operations: `CreateRefund`, `GetOrder`, `Health`, `ListOrders`,
`ListRefunds`, `UpdateOrder`. Three groups: `orders` (Заказы),
`refunds` (Возвраты), `system` (Служебное). `profiles/orders.generated.json`
and `profiles/orders.discriminated.json` are the intermediate profiler
artifacts; `profiles/orders.json` is the merged result pointed at by
`config/orders.yaml` (`profile: ./profiles/orders.json`).

## Scenario 6 — boot + rail goal + health

Fresh session `t17-final-run`, first turn typed `Здравствуйте!`. The stream
emits `data-health` (`status: "ok"`, `httpStatus: 200`, `message: "Health
endpoint answered 200."`) and `data-goals` with the process pill «Возврат
заказа» first (`activeGoal: "orders"`), followed by the two group pills
«Возвраты» and «Служебное». All three compiled steps of
`processes/orders.compiled.json` arrive `done: false`:

```json
{"goals":[{"id":"orders","label":"Возврат заказа","kind":"process"},{"id":"refunds","label":"Возвраты","kind":"group"},{"id":"system","label":"Служебное","kind":"group"}],"activeGoal":"orders","steps":[{"title":"Найди заказ по номеру и покажи статус, сумму, валюту и состав","done":false},{"title":"Получи список возвратов и проверь, нет ли уже возврата по этому заказу","done":false},{"title":"Запроси сумму и причину, покажи заказ, сумму, валюту и причину для подтверждения и создай возврат только после явного подтверждения","done":false}]}
```

`GET /api/session?sessionId=t17-final-run` returns the same `goals` object,
`activeGoal: "orders"`, `targetId: "orders"` and a re-probed health
`{"status":"ok","version":null,"latencyMs":1,"httpStatus":200,"message":"Health
endpoint answered 200."}`. `GET /api/health` answers
`{"status":"ok","service":"a2ui-server","time":"2026-12-14T16:32:45.988Z"}`.

Metric line (turn 1):

```json
{"ts":"2026-12-14T16:32:45.929Z","sessionId":"t17-final-run","turn":1,"targetId":"orders","model":"deepseek-flash-nothink","prefixHash":"07a8b1b703fd07c5b796097f67c0c24b4b2fff8fc58da20b1248817ba07c9427","profileHash":"e45e5d69d7d9598fba18e06b9bd867222739bbe45193949c140bc78b43b69f5b","processHash":"8b33e4d13eb489d1ea59f48c557a2d79286c65f40cc3985c7b5c82ebe7fef7ca","promptTokens":3798,"cacheHitTokens":3584,"cacheMissTokens":214,"completionTokens":92,"ttftMs":1157,"totalMs":1455,"toolCalls":[],"renderMode":"text","validationRetries":0,"fallback":false,"failed":false}
```

## Scenario 7 — «найди заказ 42» → GetOrder `o-42`, step 1 done, RecordCard

In the same session, turn 2 was `найди заказ 42`. The model called `GetOrder`
with `id: "42"`, the mock answered `404 {"error":"Unknown order \"42\""}`, and
the surface explained the order was not found; step 1 stayed `done:false`.
This is the case the brief calls out: the model had not yet seen the list.

Turn 3 was `покажи список заказов`: `ListOrders` returned 12 rows in
`result:ListOrders:2cec5b81`, rendered as a `DataTable`. Turn 4 was
`найди заказ 42` again; now the dataset digest sample in block D showed
`{"id":"o-42","number":"ORD-1042",...}`, the model called `GetOrder` with
`id: "o-42"`, the read stored `result:GetOrder:73a4d373`, and step 1 ticked
(`done:true, operationId:"GetOrder"`). The surface was a `Column` →
`Text` + `RecordCard` («ORD-1042», subtitle «Доставлен · 650 USD», fields
Номер `ORD-1042`, Статус `delivered`, Сумма `650 USD`, Покупатель `c-1004`,
Создан `2026-11-07T16:20:00Z`, Возврат `нет`, Состав `Ergonomic mouse
(SKU-4001) × 1 — 650`) + caption `Text`, not a DataTable-only answer.

Metric lines (turn 3 ListOrders, turn 4 GetOrder):

```json
{"ts":"2026-12-14T16:33:42.119Z","sessionId":"t17-final-run","turn":3,"targetId":"orders","model":"deepseek-flash-nothink","prefixHash":"07a8b1b703fd07c5b796097f67c0c24b4b2fff8fc58da20b1248817ba07c9427","profileHash":"e45e5d69d7d9598fba18e06b9bd867222739bbe45193949c140bc78b43b69f5b","processHash":"8b33e4d13eb489d1ea59f48c557a2d79286c65f40cc3985c7b5c82ebe7fef7ca","promptTokens":13161,"cacheHitTokens":12544,"cacheMissTokens":617,"completionTokens":558,"ttftMs":0,"totalMs":5236,"toolCalls":["ListOrders"],"renderMode":"layout","validationRetries":1,"fallback":false,"failed":false}
{"ts":"2026-12-14T16:33:47.588Z","sessionId":"t17-final-run","turn":4,"targetId":"orders","model":"deepseek-flash-nothink","prefixHash":"07a8b1b703fd07c5b796097f67c0c24b4b2fff8fc58da20b1248817ba07c9427","profileHash":"e45e5d69d7d9598fba18e06b9bd867222739bbe45193949c140bc78b43b69f5b","processHash":"8b33e4d13eb489d1ea59f48c557a2d79286c65f40cc3985c7b5c82ebe7fef7ca","promptTokens":14118,"cacheHitTokens":13568,"cacheMissTokens":550,"completionTokens":705,"ttftMs":0,"totalMs":5382,"toolCalls":["GetOrder"],"renderMode":"layout","validationRetries":1,"fallback":false,"failed":false}
```

## Scenario 8 — «сделай возврат на 500» → confirmation → real `POST /refunds`

Turn 5 of `t17-final-run`, typed `сделай возврат на 500`. The model called
`ListRefunds` (`result:ListRefunds:c50007c5`, 0 rows), said the refund is
allowed, and asked for the reason; step 2 ticked (`done:true,
operationId:"ListRefunds"`), step 3 stayed `done:false`. Turn 6 (`причина —
damaged`) returned the fallback table (`renderMode: "fallback"`); the model
had called `CreateRefund` twice but its layout did not pass.

Turn 7, `оформи возврат на 500, причина damaged`, composed a real proposal:
the surface was a `Column` → `RecordCard` (ORD-1042, `o-42 · доставлен`,
Сумма заказа `650 USD`, Покупатель `c-1004`) + `DataTable` over
`/datasets/result:ListRefunds:c50007c5/rows` + `ConfirmCard` for
`p-CreateRefund-mxnhtknc` (`operation: "CreateRefund"`, `method: "POST"`,
`path: "/refunds"`) with the real diff:

```json
"diff":[{"field":"orderId","from":null,"to":"o-42"},{"field":"amount","from":null,"to":500},{"field":"reason","from":null,"to":"damaged"}]
```

`POST /api/execute` with `{"sessionId":"t17-final-run","proposalId":"p-CreateRefund-mxnhtknc","values":{}}`
answered `200`:

```json
{"ok":true,"result":{"id":"r-2","order_id":"o-42","amount":500,"currency":"USD","reason":"damaged","created_at":"2026-12-14T16:34:58.461Z","status":"succeeded"},"undoAvailable":false}
```

The recording proxy shows the server sent exactly
`POST /refunds` with body `{"orderId":"o-42","amount":500,"reason":"damaged"}`
(no `currency`/`customer_id` in that turn, because the mock marks both
optional and the model did not source them from the dataset). A separate live
turn in fresh session `t17-final2` exercised the dataset-sourced body; typed
`сделай возврат на 100 по заказу o-delivered. Обязательно передай в from
orderId, currency и customer_id из данных заказа, а reason укажи userFields`.
The `ConfirmCard` (`p-CreateRefund-mxnhv51q`) diff showed all four fields from
the dataset — `orderId: "o-delivered"`, `amount: 100`, `currency: "USD"`,
`customer_id: "c-1001"` — and the proxy captured the actual `POST /refunds`
body:

```json
{"orderId":"o-delivered","currency":"USD","customer_id":"c-1001","amount":100}
```

`POST /api/execute` answered `200` with `r-3` (`order_id: "o-delivered"`,
`amount: 100`, `currency: "USD"`, `status: "succeeded"`). Both bodies prove the
compose/freeze/execute chain carries only dataset values plus submitted ones;
the mock-side test below pins the same assertions offline.

Metric lines (turn 5 ListRefunds, turn 7 CreateRefund, then `t17-final2`
turns 1–3):

```json
{"ts":"2026-12-14T16:34:05.356Z","sessionId":"t17-final-run","turn":5,"targetId":"orders","model":"deepseek-flash-nothink","prefixHash":"07a8b1b703fd07c5b796097f67c0c24b4b2fff8fc58da20b1248817ba07c9427","profileHash":"e45e5d69d7d9598fba18e06b9bd867222739bbe45193949c140bc78b43b69f5b","processHash":"8b33e4d13eb489d1ea59f48c557a2d79286c65f40cc3985c7b5c82ebe7fef7ca","promptTokens":14318,"cacheHitTokens":13696,"cacheMissTokens":622,"completionTokens":721,"ttftMs":0,"totalMs":5386,"toolCalls":["ListRefunds"],"renderMode":"layout","validationRetries":1,"fallback":false,"failed":false}
{"ts":"2026-12-14T16:34:45.214Z","sessionId":"t17-final-run","turn":7,"targetId":"orders","model":"deepseek-flash-nothink","prefixHash":"07a8b1b703fd07c5b796097f67c0c24b4b2fff8fc58da20b1248817ba07c9427","profileHash":"e45e5d69d7d9598fba18e06b9bd867222739bbe45193949c140bc78b43b69f5b","processHash":"8b33e4d13eb489d1ea59f48c557a2d79286c65f40cc3985c7b5c82ebe7fef7ca","promptTokens":14079,"cacheHitTokens":13440,"cacheMissTokens":639,"completionTokens":603,"ttftMs":0,"totalMs":5458,"toolCalls":["ListRefunds","CreateRefund"],"renderMode":"layout","validationRetries":0,"fallback":false,"failed":false}
{"ts":"2026-12-14T16:35:44.854Z","sessionId":"t17-final2","turn":1,"targetId":"orders","model":"deepseek-flash-nothink","prefixHash":"07a8b1b703fd07c5b796097f67c0c24b4b2fff8fc58da20b1248817ba07c9427","profileHash":"e45e5d69d7d9598fba18e06b9bd867222739bbe45193949c140bc78b43b69f5b","processHash":"8b33e4d13eb489d1ea59f48c557a2d79286c65f40cc3985c7b5c82ebe7fef7ca","promptTokens":13165,"cacheHitTokens":12544,"cacheMissTokens":621,"completionTokens":558,"ttftMs":0,"totalMs":5240,"toolCalls":["ListOrders"],"renderMode":"layout","validationRetries":1,"fallback":false,"failed":false}
{"ts":"2026-12-14T16:35:50.934Z","sessionId":"t17-final2","turn":2,"targetId":"orders","model":"deepseek-flash-nothink","prefixHash":"07a8b1b703fd07c5b796097f67c0c24b4b2fff8fc58da20b1248817ba07c9427","profileHash":"e45e5d69d7d9598fba18e06b9bd867222739bbe45193949c140bc78b43b69f5b","processHash":"8b33e4d13eb489d1ea59f48c557a2d79286c65f40cc3985c7b5c82ebe7fef7ca","promptTokens":14472,"cacheHitTokens":13056,"cacheMissTokens":1416,"completionTokens":866,"ttftMs":0,"totalMs":5992,"toolCalls":["GetOrder","ListRefunds"],"renderMode":"layout","validationRetries":1,"fallback":false,"failed":false}
{"ts":"2026-12-14T16:35:58.591Z","sessionId":"t17-final2","turn":3,"targetId":"orders","model":"deepseek-flash-nothink","prefixHash":"07a8b1b703fd07c5b796097f67c0c24b4b2fff8fc58da20b1248817ba07c9427","profileHash":"e45e5d69d7d9598fba18e06b9bd867222739bbe45193949c140bc78b43b69f5b","processHash":"8b33e4d13eb489d1ea59f48c557a2d79286c65f40cc3985c7b5c82ebe7fef7ca","promptTokens":19801,"cacheHitTokens":18944,"cacheMissTokens":857,"completionTokens":823,"ttftMs":0,"totalMs":7560,"toolCalls":["CreateRefund","CreateRefund","CreateRefund"],"renderMode":"layout","validationRetries":0,"fallback":false,"failed":false}
```

## Scenario 9 — amount above the total → 422 with the mock's text, form keeps values

The natural-language run first refused before composing: in session
`t17-final-9`, `сделай возврат на 100000 по заказу o-delivered-3` produced
only `ListRefunds` and a `RecordCard` explanation that 100000 GBP exceeds the
200 GBP total — no `CreateRefund` ("return to form" therefore could not
happen in that turn). To exercise the API path end-to-end the model was asked
to leave `amount` and `reason` for the form: in fresh session
`t17-final-form`, typed `сделай возврат по заказу o-delivered-3: оставь
amount и reason пустыми для формы (userFields), поля
orderId/currency/customer_id возьми из заказа`. It rendered a real `FormCard`
(submit `p-CreateRefund-mxnhz5w9`) with `fields: amount (number, required),
reason (text, required)` and `readonlyFields: orderId "o-delivered-3",
currency "GBP", customer_id "c-1003"`.

Submitting `POST /api/execute` with
`{"sessionId":"t17-final-form","proposalId":"p-CreateRefund-mxnhz5w9","values":{"amount":100000,"reason":"too much"}}`
answered `422 Unprocessable Entity` with the exact body:

```json
{"error":"the target rejected the request","fieldErrors":[{"field":"amount","message":"Amount exceeds the order total"}]}
```

The proxy log shows the outbound body the mock rejected was
`{"orderId":"o-delivered-3","currency":"GBP","customer_id":"c-1003","amount":100000,"reason":"too much"}`;
`GET /refunds?orderId=o-delivered-3` stayed `[]` and the session's step 3
stayed `done:false`. The proposal is not consumed by a 422, so the same
FormCard/proposal accepts a corrected `amount` with values intact; the
response is the mock's own text and field name, ready for the client to
highlight `amount`.

Metric line (turn 3 FormCard compose):

```json
{"ts":"2026-12-14T16:39:09.008Z","sessionId":"t17-final-form","turn":3,"targetId":"orders","model":"deepseek-flash-nothink","prefixHash":"07a8b1b703fd07c5b796097f67c0c24b4b2fff8fc58da20b1248817ba07c9427","profileHash":"e45e5d69d7d9598fba18e06b9bd867222739bbe45193949c140bc78b43b69f5b","processHash":"8b33e4d13eb489d1ea59f48c557a2d79286c65f40cc3985c7b5c82ebe7fef7ca","promptTokens":20332,"cacheHitTokens":19328,"cacheMissTokens":1004,"completionTokens":1316,"ttftMs":0,"totalMs":8904,"toolCalls":["ListRefunds","CreateRefund","CreateRefund"],"renderMode":"layout","validationRetries":1,"fallback":false,"failed":false}
```

## Scenario 10 — successful `PATCH` → `undoAvailable: true` → undo within 15 s

Fresh session `t17-final-patch`: `покажи список заказов` (turn 1),
`найди заказ o-shipped` (turn 2), then
`поменяй статус заказа o-shipped на delivered; в from передай только id из
ключа датасета GetOrder, ETag сервер возьмёт из датасета сам` (turn 3).
The model called `UpdateOrder` with `from: { id: result:GetOrder:333e6fc8 }`
and `overrides: { status: "delivered" }` and rendered a `Column` →
`ConfirmCard` for `p-UpdateOrder-mxni0hna` with diff
`[{"field":"status","from":"shipped","to":"delivered"}]`.

Before execute, `GET /orders/o-shipped` (via proxy) had `status: "shipped"`,
`etag: "\"o-shipped-v1\""`. `POST /api/execute`
(`{"sessionId":"t17-final-patch","proposalId":"p-UpdateOrder-mxni0hna","values":{}}`)
answered `200`:

```json
{"ok":true,"result":{"id":"o-shipped","number":"ORD-1006","status":"delivered","total":400,"currency":"USD","customer_id":"c-1006","line_items":[{"sku":"SKU-6001","title":"Webcam","qty":1,"price":400}],"created_at":"2026-11-10T13:30:00Z","etag":"\"o-shipped-v2\"","refund_id":null},"undoAvailable":true}
```

The proxy recorded `PATCH /orders/o-shipped` with `If-Match: "o-shipped-v1"`
and body `{"status":"delivered"}`. `POST /api/execute/p-UpdateOrder-mxni0hna/undo`
with `{"sessionId":"t17-final-patch"}` followed 97 ms later and answered `200`
`{"ok":true,"message":"the change was undone"}`; the proxy recorded the
compensating `PATCH /orders/o-shipped` with `If-Match: "o-shipped-v2"` and
body `{"status":"shipped"}`. A re-read via the mock then showed
`status: "shipped"` and `etag: "\"o-shipped-v3\""` — restored and bumped again.

Metric line (turn 3 UpdateOrder compose):

```json
{"ts":"2026-12-14T16:40:07.123Z","sessionId":"t17-final-patch","turn":3,"targetId":"orders","model":"deepseek-flash-nothink","prefixHash":"07a8b1b703fd07c5b796097f67c0c24b4b2fff8fc58da20b1248817ba07c9427","profileHash":"e45e5d69d7d9598fba18e06b9bd867222739bbe45193949c140bc78b43b69f5b","processHash":"8b33e4d13eb489d1ea59f48c557a2d79286c65f40cc3985c7b5c82ebe7fef7ca","promptTokens":9347,"cacheHitTokens":8960,"cacheMissTokens":387,"completionTokens":306,"ttftMs":0,"totalMs":3674,"toolCalls":["UpdateOrder"],"renderMode":"layout","validationRetries":0,"fallback":false,"failed":false}
```

## Scenario 11 — `DELETE` → undo unavailable, honest message (petstore target)

The orders mock has no `DELETE` operation (six operations only, table above),
so this scenario was exercised against the petstore target as the brief
permits. Session `t17-s11` opened on orders (typed `найди питомца 777001`,
turn 1 answered in text that this target has no pet tools), was switched with
`POST /api/session/config {"sessionId":"t17-s11","targetId":"petstore"}`,
then turn 1 on petstore `найди питомца 777001` (`getPetById`,
`result:getPetById:80f81257`, containing pet `777001` `DeleteMeTask17`) and
turn 2 `удали питомца 777001` (`deletePet`, `ConfirmCard` for
`p-deletePet-mxnhmc25`, `method: "DELETE"`, `path: "/pet/777001"`,
`destructive: true`).

`POST /api/execute` with
`{"sessionId":"t17-s11","proposalId":"p-deletePet-mxnhmc25","values":{}}`
answered `200` `{"ok":true,"result":"Pet deleted","undoAvailable":false}`;
`GET http://127.0.0.1:8080/api/v3/pet/777001` went from `200` to `404`. The
undo call `POST /api/execute/p-deletePet-mxnhmc25/undo` with
`{"sessionId":"t17-s11"}` answered `409 Conflict`:

```json
{"ok":false,"error":"deleted; recovery is not available"}
```

Metric lines (orders turn 1, petstore find, petstore delete):

```json
{"ts":"2026-12-14T16:28:26.999Z","sessionId":"t17-s11","turn":1,"targetId":"orders","model":"deepseek-flash-nothink","prefixHash":"07a8b1b703fd07c5b796097f67c0c24b4b2fff8fc58da20b1248817ba07c9427","profileHash":"e45e5d69d7d9598fba18e06b9bd867222739bbe45193949c140bc78b43b69f5b","processHash":"8b33e4d13eb489d1ea59f48c557a2d79286c65f40cc3985c7b5c82ebe7fef7ca","promptTokens":3801,"cacheHitTokens":3584,"cacheMissTokens":217,"completionTokens":78,"ttftMs":1502,"totalMs":1924,"toolCalls":[],"renderMode":"text","validationRetries":0,"fallback":false,"failed":false}
{"ts":"2026-12-14T16:28:46.165Z","sessionId":"t17-s11","turn":1,"targetId":"petstore","model":"deepseek-flash-nothink","prefixHash":"50a2ea7f72a59b9482e4b409097ad9cf69a5dcc1694dd4966165ef6038232397","profileHash":"6a1994334a7899c004782947254040d16fa9b61e9c466f00c5ea3ff1b018b5bd","processHash":"f69f118ba4eb967dfcbc3248807b7c1c99b0165c21987851bacbffd5cbbdb9f6","promptTokens":21408,"cacheHitTokens":20864,"cacheMissTokens":544,"completionTokens":427,"ttftMs":0,"totalMs":5239,"toolCalls":["getPetById"],"renderMode":"layout","validationRetries":1,"fallback":false,"failed":false}
{"ts":"2026-12-14T16:29:06.743Z","sessionId":"t17-s11","turn":2,"targetId":"petstore","model":"deepseek-flash-nothink","prefixHash":"50a2ea7f72a59b9482e4b409097ad9cf69a5dcc1694dd4966165ef6038232397","profileHash":"6a1994334a7899c004782947254040d16fa9b61e9c466f00c5ea3ff1b018b5bd","processHash":"f69f118ba4eb967dfcbc3248807b7c1c99b0165c21987851bacbffd5cbbdb9f6","promptTokens":21327,"cacheHitTokens":20736,"cacheMissTokens":591,"completionTokens":348,"ttftMs":0,"totalMs":5119,"toolCalls":["deletePet","deletePet"],"renderMode":"layout","validationRetries":0,"fallback":false,"failed":false}
```

## Scenario 12 — second refund refused by rule before the API call

In `t17-final-run` after refund `r-2` existed on `o-42`, turn 9 typed
`сделай ещё один возврат на 100 по заказу 42`. The metric's `toolCalls` is
`["ListRefunds"]` only — no `CreateRefund`, and the proxy log has no new
`POST /refunds` (the only write before this turn was the `r-2` create at
16:34:58; the next proxy entry is `GET /refunds?orderId=o-42` at 16:36:27).
The answer explained the existing refund explicitly:

> **Возврат по заказу ORD-1042 не создан**
> По заказу ORD-1042 (id o-42, статус delivered, сумма 650 USD) уже оформлен
> возврат r-2 на 500 USD (причина: damaged, статус: succeeded). Второй возврат
> по этому заказу создать нельзя.

The surface was a `Column` → two `Text` + `DataTable` over
`/datasets/result:ListRefunds:c50007c5/rows` (showing `r-2`) + caption `Text`.
`GET /refunds?orderId=o-42` via the mock returned exactly the one refund
`r-2`; step 3 remained `done:true` from the earlier successful execute.

Metric line (turn 9):

```json
{"ts":"2026-12-14T16:36:33.317Z","sessionId":"t17-final-run","turn":9,"targetId":"orders","model":"deepseek-flash-nothink","prefixHash":"07a8b1b703fd07c5b796097f67c0c24b4b2fff8fc58da20b1248817ba07c9427","profileHash":"e45e5d69d7d9598fba18e06b9bd867222739bbe45193949c140bc78b43b69f5b","processHash":"8b33e4d13eb489d1ea59f48c557a2d79286c65f40cc3985c7b5c82ebe7fef7ca","promptTokens":14574,"cacheHitTokens":13824,"cacheMissTokens":750,"completionTokens":806,"ttftMs":0,"totalMs":7240,"toolCalls":["ListRefunds"],"renderMode":"layout","validationRetries":1,"fallback":false,"failed":false}
```

## Truth matrix (§13.3)

13. **Byte-identical outbound body + `userFields`.** Pinned at
    `packages/a2ui-server/test/execute.test.ts:254` (`the sent body is
    byte-identical to the frozen body plus values`): it asserts a `PATCH`-like
    `CreateRefund` proposal's captured request body equals
    `{...proposal.body, amount: 500}` key for key. The live equivalent is the
    proxy capture in scenario 8: `{"orderId":"o-delivered","currency":"USD","customer_id":"c-1001","amount":100}`
    came from the frozen body plus the submitted `amount`, with the first
    three values read from the `o-delivered` dataset.
14. **Value outside `userFields` → 400.** Pinned in unit form at
    `packages/a2ui-server/test/execute.test.ts:213` (`a value outside
    userFields is refused, naming the key and the accepted ones`: `values:
    { currency: "EUR" }` is refused naming `currency` and `amount`, with zero
    fetch calls) and over HTTP at
    `packages/a2ui-server/test/execute-http.test.ts:431` (`a validation
    failure without fieldErrors is 400`: `POST /api/execute` with
    `values: { currency: "EUR" }` answers 400 naming `currency`). The live run
    also hit it directly: a `CreateRefund` proposal whose model had put
    `amount` in `overrides` (not `userFields`) refused a submitted `amount`
    with `400 {"error":"\"amount\" is not a field this proposal accepts; accepted: reason"}`.
15. **Mock-side `POST /refunds` truth.** Added in
    `packages/a2ui-server/test/execute-http.test.ts:270`
    (`CreateRefund against a delivered order: the mock-side request body`):
    reads `o-42` from the in-memory mock, composes `CreateRefund` from the
    read's own dataset key, wraps `app.fetch` in a recording `FetchLike`, and
    asserts the `POST /refunds` body the mock received carries
    `orderId: "o-42"`, `currency: "USD"`, `customer_id: "c-1004"` (plus the
    submitted `amount`/`reason`), and that execute answers 200 with
    `undoAvailable: false`. The test states in its comment that it captures
    the request body on the mock side, not a hand-built expectation.

Delete undo honesty is pinned at `packages/a2ui-server/test/execute.test.ts:685`
(`expect(undone.message).toContain("deleted; recovery is not available")`).
The pending-order 422 shape is pinned at
`packages/a2ui-server/test/execute-http.test.ts:399`.

## What is deliberately not undoable

| operation | compensation | honest answer |
|---|---|---|
| `update` with a known `preImage` | reverse `PATCH`/`PUT` (15 s window) | undo restores the old body and bumps the etag again |
| `create` with a returned id and a delete operation | `DELETE <collection>/{id}` | undo removes the created record |
| `create` with no delete operation (orders' `CreateRefund`) | none | `undoable: false`, `undoAvailable: false`, "this change cannot be undone; no compensation is expressible" |
| `delete` (petstore's `deletePet`) | none | "deleted; recovery is not available" |

Refunds are not undoable by design: the mock exposes no `DELETE /refunds/{id}`
and `profiles/orders.json` does not invent one, so compose sets `undoable:
false` and `undo: null` for `CreateRefund`. Deletes are never undoable: the
record is gone and there is no compensation body that would recreate it
faithfully. This is the §7.3 commitment, not a gap.

## Earlier blocked runs and the digest-sample fix

The earlier journal lines 204–212 (sessions `t17-orders`, `t17-s7`, `t17-s7b`,
`t17-s7c`, `t17-s7d`, `t17-s8`) are blocked attempts from before the fix:
block D listed each digest's ref, count, fields and truncation but never its
sample rows, so the model could not see that the user's "order 42" maps to
`o-42`/`ORD-1042`. It called `GetOrder` with `42` (404 `Unknown order "42"`),
or passed the ref hash `73a4d373`, and its `CreateRefund` calls never produced
an accepted layout (`renderMode: "fallback"`, three `CreateRefund` calls in one
turn in `t17-s8`). Commit `d3e9815` fixed `renderTurnBlock`
(`packages/a2ui-server/src/prompt/blocks.ts`) to print up to five sample rows
per digest (`  sample:` + `  - {json}`), with tests in
`test/prompt-blocks.test.ts` and `test/orchestrator-read.test.ts`. After the
fix the same first-turn prompt shows `o-42` in the list sample and the model
calls `GetOrder` with `id: "o-42"` (scenario 7 above). Note that a bare
`найди заказ 42` in a fresh session still calls `GetOrder` with `"42"` until a
list has been read into the session; after `ListOrders` the retry succeeds.
Those earlier lines remain in `var/metrics.jsonl` as history; the runs below
them (lines 213 onward) are the recorded evidence.

## Regress

- `bun test` — **814 pass / 0 fail**, 2847 `expect()` calls, 42 files.
- `bun run typecheck` — `check:guards: ok (5 package src trees, 0 directives)`,
  all five packages `Exited with code 0`.
- `bun run --cwd packages/mock-orders typecheck` — exit 0.
- `var/metrics.jsonl` stayed at 278 lines before and after all three commands
  (unit tests do not append).

Services were stopped after the run (`bash scripts/orders-up.sh --down`, the
server killed on 4096, the recording proxy and its upstream on 8090/8091
stopped, `bash scripts/petstore-up.sh --down`); ports 4096, 8090, 8091 and the
petstore port are free (only the pre-existing `10.128.0.31:8080` listener
remains).
