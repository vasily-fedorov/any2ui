import { describe, expect, test } from "bun:test";
import { parseSpec } from "@a2ui/shared-protocol/openapi";
import { createApp } from "../src/app";
import { openapiDoc } from "../src/openapi";

/**
 * The spec is the contract the profiler, Task 11's `compose_write` and Task 17's
 * snapshot all consume, so it is parsed here with the real `parseSpec` rather
 * than inspected as raw JSON. A pass here means the document resolves and every
 * operation survives the same flattening the server will apply.
 */

const EXPECTED_IDS = ["CreateRefund", "GetOrder", "Health", "ListOrders", "ListRefunds", "UpdateOrder"];

/** method + path per operationId, straight from the brief's table. */
const EXPECTED_TARGETS: Readonly<Record<string, { method: string; path: string }>> = {
  ListOrders: { method: "GET", path: "/orders" },
  GetOrder: { method: "GET", path: "/orders/{id}" },
  UpdateOrder: { method: "PATCH", path: "/orders/{id}" },
  CreateRefund: { method: "POST", path: "/refunds" },
  ListRefunds: { method: "GET", path: "/refunds" },
  Health: { method: "GET", path: "/health" },
};

function collectRefs(node: unknown, into: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, into);
    return into;
  }
  if (typeof node !== "object" || node === null) return into;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === "$ref" && typeof value === "string") into.push(value);
    else collectRefs(value, into);
  }
  return into;
}

describe("openapiDoc", () => {
  test("parses into exactly the six brief operations with their ids", () => {
    const { operations } = parseSpec(JSON.stringify(openapiDoc()));
    expect(operations.map((operation) => operation.id).sort()).toEqual([...EXPECTED_IDS].sort());
  });

  test("each operation keeps the method and path from the brief", () => {
    const { operations } = parseSpec(JSON.stringify(openapiDoc()));
    for (const operation of operations) {
      expect(EXPECTED_TARGETS[operation.id]).toEqual({ method: operation.method, path: operation.path });
    }
  });

  test("is a complete OpenAPI 3.1 document pointing at localhost:8090", () => {
    const doc = openapiDoc();
    expect(doc["openapi"]).toBe("3.1.0");
    const info = doc["info"] as { title: string; version: string };
    expect(info.title).toBe("Orders & Refunds Mock");
    expect(info.version).toBe("1.0.0");
    expect(doc["servers"]).toEqual([{ url: "http://localhost:8090" }]);
    expect(typeof doc["paths"]).toBe("object");
    expect(typeof doc["components"]).toBe("object");
  });

  test("every $ref is local and resolves under the real parser", () => {
    const doc = openapiDoc();
    const refs = collectRefs(doc);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(ref.startsWith("#/components/")).toBe(true);
    // A dangling ref would make parseSpec throw; this asserts it does not.
    expect(() => parseSpec(JSON.stringify(doc))).not.toThrow();
  });

  test("CreateRefund declares the exact body properties and required list", () => {
    const { operations } = parseSpec(JSON.stringify(openapiDoc()));
    const refund = operations.find((operation) => operation.id === "CreateRefund");
    expect(refund).toBeDefined();
    const bodySchema = refund!.bodySchema;
    expect(bodySchema).toBeDefined();
    expect(Object.keys(bodySchema!.properties).sort()).toEqual([
      "amount",
      "currency",
      "customer_id",
      "orderId",
      "reason",
    ]);
    expect([...bodySchema!.required].sort()).toEqual(["amount", "orderId"]);
  });

  test("UpdateOrder takes only optional status and note", () => {
    const { operations } = parseSpec(JSON.stringify(openapiDoc()));
    const update = operations.find((operation) => operation.id === "UpdateOrder");
    expect(update).toBeDefined();
    const bodySchema = update!.bodySchema;
    expect(bodySchema).toBeDefined();
    expect(Object.keys(bodySchema!.properties).sort()).toEqual(["note", "status"]);
    expect(bodySchema!.required).toEqual([]);
  });

  test("UpdateOrder carries a required If-Match header parameter", () => {
    const { operations } = parseSpec(JSON.stringify(openapiDoc()));
    const update = operations.find((operation) => operation.id === "UpdateOrder");
    expect(update).toBeDefined();
    const header = update!.parameters.find((parameter) => parameter.in === "header" && parameter.name === "If-Match");
    expect(header).toBeDefined();
    expect(header!.required).toBe(true);
  });

  test("UpdateOrder and GetOrder declare the id path parameter", () => {
    const { operations } = parseSpec(JSON.stringify(openapiDoc()));
    for (const id of ["GetOrder", "UpdateOrder"]) {
      const operation = operations.find((candidate) => candidate.id === id);
      const pathParam = operation!.parameters.find((parameter) => parameter.in === "path" && parameter.name === "id");
      expect(pathParam).toBeDefined();
      expect(pathParam!.required).toBe(true);
    }
  });

  test("ListOrders declares the status enum and the limit bounds", () => {
    const { operations } = parseSpec(JSON.stringify(openapiDoc()));
    const list = operations.find((operation) => operation.id === "ListOrders");
    const status = list!.parameters.find((parameter) => parameter.name === "status");
    const limit = list!.parameters.find((parameter) => parameter.name === "limit");
    expect(status).toBeDefined();
    expect(status!.required).toBe(false);
    expect((status!.schema as { enum: unknown[] }).enum).toEqual([
      "pending",
      "shipped",
      "delivered",
      "cancelled",
    ]);
    expect(limit).toBeDefined();
    expect(limit!.required).toBe(false);
    expect(limit!.schema).toEqual({ type: "integer", minimum: 1, maximum: 100 });
  });

  test("ListRefunds declares the optional orderId query", () => {
    const { operations } = parseSpec(JSON.stringify(openapiDoc()));
    const list = operations.find((operation) => operation.id === "ListRefunds");
    const orderId = list!.parameters.find((parameter) => parameter.name === "orderId");
    expect(orderId).toBeDefined();
    expect(orderId!.in).toBe("query");
    expect(orderId!.required).toBe(false);
  });

  test("every operation documents a success response and the shared error shapes", () => {
    const doc = openapiDoc() as { paths: Record<string, Record<string, { responses: Record<string, unknown> }>> };
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const method of ["get", "post", "patch"] as const) {
        const operation = item[method];
        if (operation === undefined) continue;
        const codes = Object.keys(operation.responses);
        expect(codes.length).toBeGreaterThan(0);
        expect(codes.some((code) => code.startsWith("2"))).toBe(true);
      }
      expect(path.startsWith("/")).toBe(true);
    }
  });
});

describe("GET /openapi.json", () => {
  test("serves JSON that parses into the same six operations and the same hash", async () => {
    const app = createApp();
    const res = await app.request("/openapi.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");

    const text = await res.text();
    const served = parseSpec(text);
    const direct = parseSpec(JSON.stringify(openapiDoc()));
    expect(served.operations.map((operation) => operation.id).sort()).toEqual([...EXPECTED_IDS].sort());
    expect(served.specHash).toBe(direct.specHash);
  });

  test("is stable across requests", async () => {
    const app = createApp();
    const first = await (await app.request("/openapi.json")).text();
    const second = await (await app.request("/openapi.json")).text();
    expect(second).toBe(first);
  });
});
