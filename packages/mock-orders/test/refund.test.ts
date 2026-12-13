import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";

/**
 * The refund rule table from the brief. Each assertion pins the exact
 * `field`/`message` pair, because Task 17 shows these strings in the UI.
 */

type App = ReturnType<typeof createApp>;

interface Resolved {
  status: number;
  body: unknown;
}

async function send(app: App, path: string, init?: RequestInit): Promise<Resolved> {
  const res = await app.request(path, init);
  return { status: res.status, body: (await res.json()) as unknown };
}

async function postRefund(app: App, body: Record<string, unknown>): Promise<Resolved> {
  return send(app, "/refunds", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function errorsOf(body: unknown): Array<{ field: string; message: string }> {
  return (body as { errors: Array<{ field: string; message: string }> }).errors;
}

function errorOf(body: unknown): string {
  return (body as { error: string }).error;
}

interface OrderView {
  id: string;
  status: string;
  total: number;
  currency: string;
  customer_id: string;
  etag: string;
  refund_id: string | null;
}

interface RefundView {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  reason: string;
  created_at: string;
  status: string;
}

async function getOrder(app: App, id: string): Promise<OrderView> {
  const res = await app.request(`/orders/${id}`);
  return (await res.json()) as OrderView;
}

describe("POST /refunds", () => {
  test("non-delivered order is 422 on the orderId field", async () => {
    const app = createApp();
    // `o-pending` totals 150, so the asked-for 100 does not trip the amount
    // rule; exactly one error is expected.
    const { status, body } = await postRefund(app, { orderId: "o-pending", amount: 100, reason: "x" });
    expect(status).toBe(422);
    expect(errorsOf(body)).toEqual([
      { field: "orderId", message: "Refund allowed only for delivered orders" },
    ]);
  });

  test("amount above the order total is 422 on amount", async () => {
    const app = createApp();
    const { status, body } = await postRefund(app, { orderId: "o-delivered", amount: 1200.01 });
    expect(status).toBe(422);
    expect(errorsOf(body)).toEqual([{ field: "amount", message: "Amount exceeds the order total" }]);
  });

  test("an amount equal to the total is allowed", async () => {
    const app = createApp();
    const { status } = await postRefund(app, { orderId: "o-delivered", amount: 1200 });
    expect(status).toBe(201);
  });

  test("amount of zero is 422 on amount", async () => {
    const app = createApp();
    const { status, body } = await postRefund(app, { orderId: "o-delivered", amount: 0 });
    expect(status).toBe(422);
    expect(errorsOf(body)).toEqual([{ field: "amount", message: "Amount must be positive" }]);
  });

  test("negative amount is 422 on amount", async () => {
    const app = createApp();
    const { status, body } = await postRefund(app, { orderId: "o-delivered", amount: -5 });
    expect(status).toBe(422);
    expect(errorsOf(body)).toEqual([{ field: "amount", message: "Amount must be positive" }]);
  });

  test("an order that already has a refund is 422 on orderId", async () => {
    const app = createApp();
    const { status, body } = await postRefund(app, { orderId: "o-refunded", amount: 10 });
    expect(status).toBe(422);
    expect(errorsOf(body)).toEqual([{ field: "orderId", message: "Order already has a refund" }]);
  });

  test("unknown order is 404 with a single error message", async () => {
    const app = createApp();
    const { status, body } = await postRefund(app, { orderId: "o-nope", amount: 10 });
    expect(status).toBe(404);
    expect(errorOf(body)).toBe('Unknown order "o-nope"');
  });

  test("currency that does not match the order is 422 on currency", async () => {
    const app = createApp();
    const { status, body } = await postRefund(app, {
      orderId: "o-delivered-2",
      amount: 10,
      currency: "USD",
    });
    expect(status).toBe(422);
    expect(errorsOf(body)).toEqual([{ field: "currency", message: "Currency must match the order" }]);
  });

  test("customer_id that does not match the order is 422 on customer_id", async () => {
    const app = createApp();
    const { status, body } = await postRefund(app, {
      orderId: "o-delivered",
      amount: 10,
      customer_id: "c-9999",
    });
    expect(status).toBe(422);
    expect(errorsOf(body)).toEqual([{ field: "customer_id", message: "Customer must match the order" }]);
  });

  test("independent field failures accumulate in a stable order", async () => {
    const app = createApp();
    const { status, body } = await postRefund(app, {
      orderId: "o-delivered-2",
      amount: -1,
      currency: "USD",
      customer_id: "c-9999",
    });
    expect(status).toBe(422);
    expect(errorsOf(body)).toEqual([
      { field: "amount", message: "Amount must be positive" },
      { field: "currency", message: "Currency must match the order" },
      { field: "customer_id", message: "Customer must match the order" },
    ]);
  });

  test("successful refund takes its currency from the order and marks the order", async () => {
    const app = createApp();
    const before = await getOrder(app, "o-delivered-2");

    // No `currency` in the request: the stored refund must still be in EUR,
    // because the currency is a property of the order, not of the request.
    const { status, body } = await postRefund(app, {
      orderId: "o-delivered-2",
      amount: 500,
      customer_id: "c-1002",
      reason: "damaged",
    });
    expect(status).toBe(201);
    const refund = body as RefundView;
    expect(refund.id.length).toBeGreaterThan(0);
    expect(refund.order_id).toBe("o-delivered-2");
    expect(refund.amount).toBe(500);
    expect(refund.currency).toBe("EUR");
    expect(refund.reason).toBe("damaged");
    expect(refund.status).toBe("succeeded");
    expect(Number.isNaN(Date.parse(refund.created_at))).toBe(false);

    const after = await getOrder(app, "o-delivered-2");
    expect(after.refund_id).toBe(refund.id);
    expect(after.etag).not.toBe(before.etag);
  });

  test("a request currency that matches the order is accepted and echoed from the order", async () => {
    const app = createApp();
    const { status, body } = await postRefund(app, {
      orderId: "o-delivered-3",
      amount: 10,
      currency: "GBP",
    });
    expect(status).toBe(201);
    expect((body as RefundView).currency).toBe("GBP");
  });

  test("a second refund for the same order is rejected after the first succeeds", async () => {
    const app = createApp();
    const first = await postRefund(app, { orderId: "o-delivered", amount: 10 });
    expect(first.status).toBe(201);
    const second = await postRefund(app, { orderId: "o-delivered", amount: 10 });
    expect(second.status).toBe(422);
    expect(errorsOf(second.body)).toEqual([
      { field: "orderId", message: "Order already has a refund" },
    ]);
  });

  test("refund ids come from a counter that starts after the seeded refund", async () => {
    const app = createApp();
    const first = await postRefund(app, { orderId: "o-delivered", amount: 10 });
    const second = await postRefund(app, { orderId: "o-delivered-3", amount: 10 });
    expect((first.body as RefundView).id).toBe("r-2");
    expect((second.body as RefundView).id).toBe("r-3");
  });

  test("missing required fields are a 400 single-message error", async () => {
    const app = createApp();
    const noOrder = await postRefund(app, { amount: 10 });
    expect(noOrder.status).toBe(400);
    expect(typeof errorOf(noOrder.body)).toBe("string");

    const noAmount = await postRefund(app, { orderId: "o-delivered" });
    expect(noAmount.status).toBe(400);
    expect(typeof errorOf(noAmount.body)).toBe("string");

    const badAmount = await postRefund(app, { orderId: "o-delivered", amount: "10" });
    expect(badAmount.status).toBe(400);
    expect(typeof errorOf(badAmount.body)).toBe("string");
  });

  test("a malformed JSON body is a 400, not a crash", async () => {
    const app = createApp();
    const res = await app.request("/refunds", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect(typeof errorOf((await res.json()) as unknown)).toBe("string");
  });
});

describe("GET /refunds", () => {
  test("lists the seeded refund and filters by orderId", async () => {
    const app = createApp();
    const all = await app.request("/refunds");
    expect(all.status).toBe(200);
    const rows = (await all.json()) as RefundView[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe("r-1");
    expect(rows[0]!.order_id).toBe("o-refunded");
    expect(rows[0]!.status).toBe("succeeded");

    const filtered = await app.request("/refunds?orderId=o-delivered");
    expect(filtered.status).toBe(200);
    expect((await filtered.json()) as RefundView[]).toEqual([]);

    const matching = await app.request("/refunds?orderId=o-refunded");
    expect(((await matching.json()) as RefundView[]).length).toBe(1);
  });

  test("a created refund shows up in the list under its order", async () => {
    const app = createApp();
    await postRefund(app, { orderId: "o-delivered", amount: 25.5 });
    const res = await app.request("/refunds?orderId=o-delivered");
    const rows = (await res.json()) as RefundView[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.amount).toBe(25.5);
    expect(rows[0]!.currency).toBe("USD");
  });
});
