import { Hono } from "hono";
import { cors } from "hono/cors";
import { openapiDoc } from "./openapi";
import { ORDER_STATUSES, orderEtag, seedOrders, seedRefunds } from "./seed";
import type { Order, OrderStatus, Refund } from "./seed";

/**
 * The mock's app factory.
 *
 * Every call builds its own store and its own refund counter, so two apps in one
 * test run cannot share orders, refunds or etags. There is deliberately no
 * module-level mutable state: the only module-level values below are pure
 * functions and data built fresh by `seedOrders`/`seedRefunds`.
 */

interface FieldError {
  field: string;
  message: string;
}

interface Store {
  /** Insertion order is the list order, so the seed table reads top to bottom. */
  orders: Map<string, Order>;
  refunds: Refund[];
  /** Monotonic across refunds; seeded past `r-1` so the next id is `r-2`. */
  nextRefundId: number;
}

/** `unknown` narrowed to a plain object; arrays and null are not bodies. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The `v<n>` suffix of a seeded order's ETag, which is the version the app must
 * continue from. Reading it back instead of duplicating a version column keeps
 * one authority for the current version: the ETag itself.
 */
function versionOf(etag: string): number {
  const match = /-v(\d+)"$/.exec(etag);
  const digits = match?.[1];
  return digits === undefined ? 1 : Number.parseInt(digits, 10);
}

function storeFor(orders: Order[], refunds: Refund[]): Store {
  return {
    orders: new Map(orders.map((order) => [order.id, order])),
    refunds,
    nextRefundId: refunds.length + 1,
  };
}

/** Replaces one order in place, preserving the map's list position. */
function replaceOrder(store: Store, order: Order): void {
  store.orders.set(order.id, order);
}

function bumpEtag(order: Order, version: number): Order {
  return { ...order, etag: orderEtag(order.id, version) };
}

/** `{error}` for everything that is not a per-field validation failure. */
function singleError(message: string): { error: string } {
  return { error: message };
}

function fieldErrors(errors: FieldError[]): { errors: FieldError[] } {
  return { errors };
}

/**
 * Reads a JSON body without letting a parse failure escape as a 500.
 *
 * `c.req.json()` throws on malformed input, and Hono's default handler would
 * turn that into a bare 500 the client cannot read. The mock's contract
 * everywhere is JSON, so a parse failure is a 400 with `{error}`.
 */
async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<
  { ok: true; value: unknown } | { ok: false }
> {
  try {
    return { ok: true, value: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

function statusOf(value: unknown): OrderStatus | undefined {
  if (typeof value !== "string") return undefined;
  return ORDER_STATUSES.find((status) => status === value);
}

/**
 * Parses `?limit`. Only a plain positive decimal integer is accepted: `"3.5"`,
 * `"abc"` and an empty value are all refused rather than coerced, because
 * `Number.parseInt("3abc")` would silently widen the page a caller asked for.
 */
function parseLimit(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return parsed >= 1 && parsed <= 100 ? parsed : undefined;
}

interface RefundRequest {
  orderId: string;
  amount: number;
  currency?: string;
  customer_id?: string;
  reason?: string;
}

/**
 * Validates a refund body's shape and required fields. Shape failures are a 400
 * `{error}`; the business rules that need the stored order are evaluated later,
 * where they can name the field that failed.
 */
function parseRefundRequest(
  value: unknown,
): { ok: true; value: RefundRequest } | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: "Request body must be a JSON object" };

  const known = new Set(["orderId", "amount", "currency", "customer_id", "reason"]);
  for (const key of Object.keys(value)) {
    if (!known.has(key)) return { ok: false, error: `Unknown field "${key}" in request body` };
  }

  if (typeof value["orderId"] !== "string" || value["orderId"].length === 0) {
    return { ok: false, error: "orderId is required and must be a non-empty string" };
  }
  if (typeof value["amount"] !== "number" || !Number.isFinite(value["amount"])) {
    return { ok: false, error: "amount is required and must be a number" };
  }
  for (const key of ["currency", "customer_id", "reason"] as const) {
    const raw = value[key];
    if (raw !== undefined && typeof raw !== "string") {
      return { ok: false, error: `${key} must be a string` };
    }
  }

  // `exactOptionalPropertyTypes` forbids assigning `undefined` to an optional
  // property, so each optional field is added only when it was actually sent.
  return {
    ok: true,
    value: {
      orderId: value["orderId"],
      amount: value["amount"],
      ...(value["currency"] === undefined ? {} : { currency: value["currency"] as string }),
      ...(value["customer_id"] === undefined
        ? {}
        : { customer_id: value["customer_id"] as string }),
      ...(value["reason"] === undefined ? {} : { reason: value["reason"] as string }),
    },
  };
}

interface UpdateRequest {
  status?: OrderStatus;
  note?: string;
}

function parseUpdateRequest(
  value: unknown,
): { ok: true; value: UpdateRequest } | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: "Request body must be a JSON object" };

  const known = new Set(["status", "note"]);
  for (const key of Object.keys(value)) {
    // A field that is accepted and then dropped would make the response look
    // like the change applied, so an undeclared field is refused by name.
    if (!known.has(key)) return { ok: false, error: `Unknown field "${key}" in request body` };
  }

  const request: UpdateRequest = {};
  if (value["status"] !== undefined) {
    const status = statusOf(value["status"]);
    if (status === undefined) {
      return {
        ok: false,
        error: `status must be one of ${ORDER_STATUSES.join(", ")}`,
      };
    }
    request.status = status;
  }
  if (value["note"] !== undefined) {
    if (typeof value["note"] !== "string") return { ok: false, error: "note must be a string" };
    request.note = value["note"];
  }
  return { ok: true, value: request };
}

/**
 * The refund rules, in the order they are reported.
 *
 * The status gate returns on its own: refunding an undelivered order is a
 * category error, and listing "amount exceeds total" beside it would describe a
 * request that was never going to be applied. Everything after it accumulates,
 * so a caller fixing an amount does not then discover a currency mismatch.
 */
function refundRuleErrors(order: Order, request: RefundRequest): FieldError[] {
  const errors: FieldError[] = [];
  if (order.refund_id !== null) {
    errors.push({ field: "orderId", message: "Order already has a refund" });
  }
  if (request.amount <= 0) {
    errors.push({ field: "amount", message: "Amount must be positive" });
  } else if (request.amount > order.total) {
    errors.push({ field: "amount", message: "Amount exceeds the order total" });
  }
  if (request.currency !== undefined && request.currency !== order.currency) {
    errors.push({ field: "currency", message: "Currency must match the order" });
  }
  if (request.customer_id !== undefined && request.customer_id !== order.customer_id) {
    errors.push({ field: "customer_id", message: "Customer must match the order" });
  }
  return errors;
}

/** Serializes an order, omitting `note` until a PATCH sets one. */
function orderJson(order: Order): Record<string, unknown> {
  return { ...order };
}

export function createApp(): Hono {
  const store = storeFor(seedOrders(), seedRefunds());
  const app = new Hono();

  // `ETag` is exposed because a browser client must read it to build the next
  // `If-Match`; without this the header is invisible cross-origin.
  app.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "PATCH", "OPTIONS"],
      allowHeaders: ["Content-Type", "If-Match"],
      exposeHeaders: ["ETag"],
    }),
  );

  app.get("/openapi.json", (c) => c.json(openapiDoc()));

  app.get("/health", (c) => c.json({ status: "ok" }));

  app.get("/orders", (c) => {
    const rawStatus = c.req.query("status");
    const rawLimit = c.req.query("limit");

    let status: OrderStatus | undefined;
    if (rawStatus !== undefined) {
      status = statusOf(rawStatus);
      if (status === undefined) {
        return c.json(singleError(`status must be one of ${ORDER_STATUSES.join(", ")}`), 400);
      }
    }

    let limit: number | undefined;
    if (rawLimit !== undefined) {
      limit = parseLimit(rawLimit);
      if (limit === undefined) {
        return c.json(singleError("limit must be an integer between 1 and 100"), 400);
      }
    }

    let orders = [...store.orders.values()];
    if (status !== undefined) orders = orders.filter((order) => order.status === status);
    if (limit !== undefined) orders = orders.slice(0, limit);
    return c.json(orders.map(orderJson));
  });

  app.get("/orders/:id", (c) => {
    const order = store.orders.get(c.req.param("id"));
    if (order === undefined) {
      return c.json(singleError(`Unknown order "${c.req.param("id")}"`), 404);
    }
    c.header("ETag", order.etag);
    return c.json(orderJson(order));
  });

  app.patch("/orders/:id", async (c) => {
    const id = c.req.param("id");
    const order = store.orders.get(id);
    // The existence check precedes the conditional-header checks: a 428 for a
    // missing If-Match on an order that does not exist would be misleading.
    if (order === undefined) return c.json(singleError(`Unknown order "${id}"`), 404);

    const ifMatch = c.req.header("If-Match");
    if (ifMatch === undefined || ifMatch.length === 0) {
      return c.json(singleError("If-Match header is required for PATCH"), 428);
    }
    if (ifMatch !== order.etag) {
      return c.json(singleError("If-Match does not match the current ETag"), 409);
    }

    const parsed = await readJsonBody(c);
    if (!parsed.ok) return c.json(singleError("Request body must be valid JSON"), 400);
    const request = parseUpdateRequest(parsed.value);
    if (!request.ok) return c.json(singleError(request.error), 400);

    const next: Order = {
      ...order,
      ...(request.value.status === undefined ? {} : { status: request.value.status }),
      ...(request.value.note === undefined ? {} : { note: request.value.note }),
    };
    const bumped = bumpEtag(next, versionOf(order.etag) + 1);
    replaceOrder(store, bumped);
    c.header("ETag", bumped.etag);
    return c.json(orderJson(bumped));
  });

  app.post("/refunds", async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return c.json(singleError("Request body must be valid JSON"), 400);
    const request = parseRefundRequest(parsed.value);
    if (!request.ok) return c.json(singleError(request.error), 400);

    const order = store.orders.get(request.value.orderId);
    if (order === undefined) {
      return c.json(singleError(`Unknown order "${request.value.orderId}"`), 404);
    }

    if (order.status !== "delivered") {
      return c.json(
        fieldErrors([
          { field: "orderId", message: "Refund allowed only for delivered orders" },
        ]),
        422,
      );
    }

    const errors = refundRuleErrors(order, request.value);
    if (errors.length > 0) return c.json(fieldErrors(errors), 422);

    const refund: Refund = {
      id: `r-${store.nextRefundId}`,
      order_id: order.id,
      amount: request.value.amount,
      // The order owns the currency: a request cannot redirect a refund into a
      // different currency even by matching the field exactly.
      currency: order.currency,
      reason: request.value.reason ?? "",
      created_at: new Date().toISOString(),
      status: "succeeded",
    };
    store.nextRefundId += 1;
    store.refunds.push(refund);

    const marked = bumpEtag({ ...order, refund_id: refund.id }, versionOf(order.etag) + 1);
    replaceOrder(store, marked);
    c.header("ETag", marked.etag);
    return c.json(refund, 201);
  });

  app.get("/refunds", (c) => {
    const orderId = c.req.query("orderId");
    const refunds =
      orderId === undefined ? store.refunds : store.refunds.filter((refund) => refund.order_id === orderId);
    return c.json(refunds);
  });

  app.notFound((c) => c.json(singleError(`no route for ${c.req.method} ${c.req.path}`), 404));

  // Anything thrown past a handler (a bug, not a request fault) still answers
  // JSON, because every client of this mock parses the body.
  app.onError((error, c) => c.json(singleError(error.message), 500));

  return app;
}
