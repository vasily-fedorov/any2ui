import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";

/**
 * Orders listing, single-order reads, conditional PATCH and liveness. The seed
 * shape asserted here (12 orders, 5 delivered, one already refunded) is the
 * contract Task 17's profile and the UI scenarios build on.
 */

type App = ReturnType<typeof createApp>;

interface OrderView {
  id: string;
  number: string;
  status: string;
  total: number;
  currency: string;
  customer_id: string;
  line_items: Array<{ sku: string; title: string; qty: number; price: number }>;
  created_at: string;
  etag: string;
  refund_id: string | null;
}

async function listOrders(app: App, query = ""): Promise<{ status: number; rows: OrderView[] }> {
  const res = await app.request(`/orders${query}`);
  const body = (await res.json()) as unknown;
  return { status: res.status, rows: Array.isArray(body) ? (body as OrderView[]) : [] };
}

describe("GET /orders", () => {
  test("returns all twelve seeded orders", async () => {
    const app = createApp();
    const { status, rows } = await listOrders(app);
    expect(status).toBe(200);
    expect(rows).toHaveLength(12);
    expect(rows.map((order) => order.id)).toEqual([
      "o-delivered",
      "o-delivered-2",
      "o-delivered-3",
      "o-delivered-4",
      "o-refunded",
      "o-shipped",
      "o-shipped-2",
      "o-shipped-3",
      "o-pending",
      "o-pending-2",
      "o-cancelled",
      "o-cancelled-2",
    ]);
  });

  test("seed status counts match the brief", async () => {
    const app = createApp();
    for (const [status, count] of [
      ["delivered", 5],
      ["shipped", 3],
      ["pending", 2],
      ["cancelled", 2],
    ] as const) {
      const listed = await listOrders(app, `?status=${status}`);
      expect(listed.status).toBe(200);
      expect(listed.rows).toHaveLength(count);
      expect(listed.rows.every((order) => order.status === status)).toBe(true);
    }
  });

  test("filtering by an unknown status is a 400 with a single error", async () => {
    const app = createApp();
    const res = await app.request("/orders?status=nonsense");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(typeof body.error).toBe("string");
  });

  test("limit caps the page", async () => {
    const app = createApp();
    const { status, rows } = await listOrders(app, "?limit=3");
    expect(status).toBe(200);
    expect(rows).toHaveLength(3);
  });

  test("limit outside 1..100 or non-numeric is a 400", async () => {
    const app = createApp();
    for (const query of ["?limit=0", "?limit=101", "?limit=abc", "?limit=1.5"]) {
      const res = await app.request(`/orders${query}`);
      expect(res.status).toBe(400);
    }
  });

  test("status and limit combine", async () => {
    const app = createApp();
    const { rows } = await listOrders(app, "?status=pending&limit=1");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe("o-pending");
  });

  test("orders carry snake_case fields including the nullable refund_id", async () => {
    const app = createApp();
    const { rows } = await listOrders(app, "?limit=1");
    const order = rows[0]!;
    expect(Object.keys(order).sort()).toEqual([
      "created_at",
      "currency",
      "customer_id",
      "etag",
      "id",
      "line_items",
      "number",
      "refund_id",
      "status",
      "total",
    ]);
    expect(order.refund_id).toBeNull();
    expect(order.line_items.length).toBeGreaterThan(0);
    expect(Object.keys(order.line_items[0]!).sort()).toEqual(["price", "qty", "sku", "title"]);
  });
});

describe("GET /orders/{id}", () => {
  test("returns the order with an etag in the body and the ETag header", async () => {
    const app = createApp();
    const res = await app.request("/orders/o-delivered");
    expect(res.status).toBe(200);
    const order = (await res.json()) as OrderView;
    expect(order.id).toBe("o-delivered");
    expect(order.etag).toBe('"o-delivered-v1"');
    expect(res.headers.get("etag")).toBe(order.etag);
  });

  test("unknown id is a 404 with a single error", async () => {
    const app = createApp();
    const res = await app.request("/orders/o-nope");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe('Unknown order "o-nope"');
  });

  test("the refunded order points at the seeded refund", async () => {
    const app = createApp();
    const res = await app.request("/orders/o-refunded");
    expect(((await res.json()) as OrderView).refund_id).toBe("r-1");
  });
});

describe("PATCH /orders/{id}", () => {
  async function patch(app: App, id: string, body: unknown, headers: Record<string, string> = {}) {
    const res = await app.request(`/orders/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, etagHeader: res.headers.get("etag"), body: (await res.json()) as unknown };
  }

  test("without If-Match the request is 428", async () => {
    const app = createApp();
    const { status, body } = await patch(app, "o-shipped", { status: "delivered" });
    expect(status).toBe(428);
    expect(typeof (body as { error: string }).error).toBe("string");
  });

  test("a stale If-Match is 409 and leaves the order untouched", async () => {
    const app = createApp();
    const { status } = await patch(app, "o-shipped", { status: "delivered" }, { "if-match": '"o-shipped-v0"' });
    expect(status).toBe(409);

    const after = (await (await app.request("/orders/o-shipped")).json()) as OrderView;
    expect(after.status).toBe("shipped");
    expect(after.etag).toBe('"o-shipped-v1"');
  });

  test("an unquoted If-Match does not match a strong ETag", async () => {
    const app = createApp();
    const { status } = await patch(app, "o-shipped", { status: "delivered" }, { "if-match": "o-shipped-v1" });
    expect(status).toBe(409);
  });

  test("a current If-Match applies the change and bumps the etag", async () => {
    const app = createApp();
    const { status, etagHeader, body } = await patch(
      app,
      "o-shipped",
      { status: "delivered", note: "handed to courier" },
      { "if-match": '"o-shipped-v1"' },
    );
    expect(status).toBe(200);
    const updated = body as OrderView;
    expect(updated.status).toBe("delivered");
    expect(updated.etag).toBe('"o-shipped-v2"');
    expect(etagHeader).toBe('"o-shipped-v2"');

    const reread = (await (await app.request("/orders/o-shipped")).json()) as OrderView;
    expect(reread.status).toBe("delivered");
    expect(reread.etag).toBe('"o-shipped-v2"');
  });

  test("the bumped etag is accepted on the next PATCH and the old one is not", async () => {
    const app = createApp();
    const first = await patch(app, "o-shipped-2", { status: "delivered" }, { "if-match": '"o-shipped-2-v1"' });
    expect(first.status).toBe(200);

    const stale = await patch(app, "o-shipped-2", { status: "cancelled" }, { "if-match": '"o-shipped-2-v1"' });
    expect(stale.status).toBe(409);

    const fresh = await patch(app, "o-shipped-2", { status: "cancelled" }, { "if-match": '"o-shipped-2-v2"' });
    expect(fresh.status).toBe(200);
    expect((fresh.body as OrderView).status).toBe("cancelled");
  });

  test("an unknown body field is a 400 rather than silently ignored", async () => {
    const app = createApp();
    const { status, body } = await patch(
      app,
      "o-shipped",
      { status: "delivered", total: 1 },
      { "if-match": '"o-shipped-v1"' },
    );
    expect(status).toBe(400);
    expect(typeof (body as { error: string }).error).toBe("string");
  });

  test("a status outside the declared enum is a 400", async () => {
    const app = createApp();
    const { status } = await patch(
      app,
      "o-shipped",
      { status: "teleported" },
      { "if-match": '"o-shipped-v1"' },
    );
    expect(status).toBe(400);
  });

  test("a non-object body is a 400", async () => {
    const app = createApp();
    const { status } = await patch(app, "o-shipped", ["delivered"], { "if-match": '"o-shipped-v1"' });
    expect(status).toBe(400);
  });

  test("patching an unknown order is a 404, checked before the If-Match", async () => {
    const app = createApp();
    const { status } = await patch(app, "o-nope", { status: "delivered" });
    expect(status).toBe(404);
  });
});

describe("GET /health", () => {
  test("reports ok", async () => {
    const app = createApp();
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toEqual({ status: "ok" });
  });
});

describe("createApp isolation", () => {
  test("two apps never share orders, refunds, counters or etags", async () => {
    const first = createApp();
    const second = createApp();

    await first.request("/refunds", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: "o-delivered", amount: 10 }),
    });

    const secondOrders = (await (await second.request("/orders/o-delivered")).json()) as OrderView;
    expect(secondOrders.refund_id).toBeNull();
    expect(secondOrders.etag).toBe('"o-delivered-v1"');

    const secondRefunds = (await (await second.request("/refunds")).json()) as unknown[];
    expect(secondRefunds).toHaveLength(1);

    const firstRefunds = (await (await first.request("/refunds")).json()) as unknown[];
    expect(firstRefunds).toHaveLength(2);
  });

  test("a fresh app sees the fresh seed after another app mutated its store", async () => {
    const mutated = createApp();
    await mutated.request("/refunds", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: "o-delivered", amount: 10 }),
    });

    const fresh = createApp();
    const { rows } = await listOrders(fresh);
    expect(rows).toHaveLength(12);
    expect(rows.filter((order) => order.refund_id !== null)).toHaveLength(1);
  });
});

describe("routing", () => {
  test("an unknown path is a 404 with a single error", async () => {
    const app = createApp();
    const res = await app.request("/nope");
    expect(res.status).toBe(404);
    expect(typeof ((await res.json()) as { error: string }).error).toBe("string");
  });

  test("CORS preflight advertises the allowed methods", async () => {
    const app = createApp();
    const res = await app.request("/orders", {
      method: "OPTIONS",
      headers: { origin: "http://localhost:3000", "access-control-request-method": "PATCH" },
    });
    expect(res.headers.get("access-control-allow-methods")).toContain("PATCH");
  });
});
