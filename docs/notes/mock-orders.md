# mock-orders

In-memory orders and refunds target for the A2UI demo: a Hono app on
`http://localhost:8090`. Nothing is persisted; restarting resets the seed.
Source lives in `packages/mock-orders/src`.

This note is the input for Task 17, so every id, status, total, currency and
message below is copied from the code verbatim.

## Run

```bash
bun install
bun run dev:orders          # from the repo root
bun run --cwd packages/mock-orders dev
```

`PORT` overrides 8090. `GET /openapi.json` serves the document built in
`src/openapi.ts` (OpenAPI 3.1.0, local `$ref` only), which `parseSpec` from
`@a2ui/shared-protocol/openapi` flattens into exactly six operations.

## Endpoints

| method | path | operationId | effect |
|---|---|---|---|
| GET | `/orders` | `ListOrders` | read |
| GET | `/orders/{id}` | `GetOrder` | read |
| PATCH | `/orders/{id}` | `UpdateOrder` | update |
| POST | `/refunds` | `CreateRefund` | create |
| GET | `/refunds` | `ListRefunds` | read |
| GET | `/health` | `Health` | read |

Plus `GET /openapi.json`, which is not an operation in the table above: the
profiler classifies it as machine plumbing, not a callable tool.

### Parameters

- `GET /orders`: `status` (enum `pending`, `shipped`, `delivered`, `cancelled`),
  `limit` (integer 1..100). Both optional. Both validated: an unknown status or
  a non-integer / out-of-range limit is `400 {error}`.
- `GET /refunds`: `orderId` (string), optional.
- `PATCH /orders/{id}`: required header `If-Match`; body `{status?, note?}`,
  `required: []`.
- `POST /refunds`: body `{orderId, amount, currency?, customer_id?, reason?}`,
  `required: ["orderId", "amount"]`.

`currency` and `customer_id` on `CreateRefund` are optional in the spec on
purpose: Task 11's `compose_write` fills them from the order dataset, and the
server checks them against the stored order rather than trusting them.

## Order shape

`id`, `number`, `status`, `total`, `currency`, `customer_id`, `line_items`
(`[{sku, title, qty, price}]`), `created_at` (ISO 8601), `etag`, `refund_id`
(`string | null`), and `note` only after a PATCH sets one.

## Refund shape

`id`, `order_id`, `amount`, `currency`, `reason`, `created_at` (ISO 8601),
`status: "succeeded"`.

## ETag

Format `"<id>-v<n>"`, quoted and strong, for example `"o-delivered-v1"`.
`GET /orders/{id}` and every mutating response return the current value both as
`order.etag` in the body and as the `ETag` response header. `GET /orders` is a
collection: it returns each row's `etag` in the body and no `ETag` header, since
one header cannot describe twelve representations.

`PATCH` bumps `n` by one. A refund also bumps `n`, because it sets `refund_id`
and therefore changes the representation.

## Write rules

`PATCH /orders/{id}`:

| condition | status | body |
|---|---|---|
| unknown id | 404 | `{error}` |
| `If-Match` missing or empty | 428 | `{error}` |
| `If-Match` != current etag (quoted comparison) | 409 | `{error}` |
| body is not a JSON object | 400 | `{error}` |
| body carries a field other than `status` / `note` | 400 | `{error}` |
| `status` not in the enum | 400 | `{error}` |
| otherwise | 200 | the updated order, `ETag` header |

The existence check runs before the conditional-header checks, so a PATCH to an
unknown id is 404 even without `If-Match`.

`POST /refunds` checks the request shape first, then the order:

| condition | status | body |
|---|---|---|
| malformed JSON, missing/wrong-typed `orderId` or `amount`, unknown field | 400 | `{error}` |
| unknown `orderId` | 404 | `{error}` |
| order status is not `delivered` | 422 | `{errors: [{field: "orderId", message: "Refund allowed only for delivered orders"}]}` |
| order already has a refund | 422 | `{errors: [{field: "orderId", message: "Order already has a refund"}]}` |
| `amount <= 0` | 422 | `{errors: [{field: "amount", message: "Amount must be positive"}]}` |
| `amount > total` | 422 | `{errors: [{field: "amount", message: "Amount exceeds the order total"}]}` |
| `currency` != order currency | 422 | `{errors: [{field: "currency", message: "Currency must match the order"}]}` |
| `customer_id` != order customer | 422 | `{errors: [{field: "customer_id", message: "Customer must match the order"}]}` |
| otherwise | 201 | the refund, `ETag` header of the marked order |

The status gate short-circuits and reports only itself. After it, the remaining
field failures accumulate in the order `orderId` (already refunded), `amount`,
`currency`, `customer_id`, each as one entry. `amount === total` is allowed.

The created refund's `currency` is always the order's currency. The request may
echo it back, but it can never change it.

## Error shapes

Two shapes, never mixed:

- `{error: string}` with 400, 404, 409, 428, 500 — one failure, one message.
- `{errors: [{field, message}]}` with 422 — per-field failures, all sharing the
  field name the UI highlights.

## Seed

Exactly 12 orders: 5 `delivered` (one of them already refunded), 3 `shipped`,
2 `pending`, 2 `cancelled`. The order below is the list order of `GET /orders`.

| id | status | total | currency | customer_id | refund_id |
|---|---|---|---|---|---|
| `o-delivered` | delivered | 1200 | USD | `c-1001` | `null` |
| `o-delivered-2` | delivered | 1000 | EUR | `c-1002` | `null` |
| `o-delivered-3` | delivered | 200 | GBP | `c-1003` | `null` |
| `o-42` | delivered | 650 | USD | `c-1004` | `null` |
| `o-refunded` | delivered | 300 | USD | `c-1005` | `r-1` |
| `o-shipped` | shipped | 400 | USD | `c-1006` | `null` |
| `o-shipped-2` | shipped | 250 | EUR | `c-1007` | `null` |
| `o-shipped-3` | shipped | 100 | USD | `c-1008` | `null` |
| `o-pending` | pending | 150 | USD | `c-1009` | `null` |
| `o-pending-2` | pending | 90 | EUR | `c-1010` | `null` |
| `o-cancelled` | cancelled | 60 | USD | `c-1011` | `null` |
| `o-cancelled-2` | cancelled | 45 | EUR | `c-1012` | `null` |

Seeded refunds: one, `r-1` for `o-refunded`, amount 120, currency USD. Refund ids
come from a counter, so the first created refund is `r-2`.

`o-42` is deliberately named that way: design spec §13.2's orders acceptance
flow starts with "find order 42", and its 650 total keeps that flow's 500 refund
inside the limit while a larger amount still trips the total rule.

`o-delivered-2` is the EUR order to use when checking that a refund's currency
comes from the order rather than from the request.

`createApp()` builds a fresh store per call, so two apps never share orders,
refunds, counters or etags.

## curl

```bash
# list, filter, cap
curl -s 'http://localhost:8090/orders?status=delivered&limit=2'
curl -s 'http://localhost:8090/orders/o-delivered'
curl -s 'http://localhost:8090/openapi.json' | head -c 200

# successful refund; the refund comes back in EUR because the order is
curl -s -i -X POST http://localhost:8090/refunds \
  -H 'content-type: application/json' \
  -d '{"orderId":"o-delivered-2","amount":500,"customer_id":"c-1002","reason":"damaged"}'

# 422: not delivered
curl -s -i -X POST http://localhost:8090/refunds \
  -H 'content-type: application/json' -d '{"orderId":"o-pending","amount":100}'

# 428 without If-Match, then 200 with the current etag
curl -s -i -X PATCH http://localhost:8090/orders/o-shipped \
  -H 'content-type: application/json' -d '{"status":"delivered"}'
curl -s -i -X PATCH http://localhost:8090/orders/o-shipped \
  -H 'content-type: application/json' -H 'If-Match: "o-shipped-v1"' \
  -d '{"status":"delivered","note":"handed to courier"}'
```

After the last call the order's etag is `"o-shipped-v2"`; a second PATCH with
`If-Match: "o-shipped-v1"` answers 409.
