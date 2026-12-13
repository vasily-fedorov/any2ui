import { describe, expect, test } from "bun:test";
import { createSessionStore } from "../src/session/store";
import { putEntity, putResult } from "../src/dataset/store";
import type { OperationDescriptor } from "../src/openapi/parser";
import { composeProposal } from "../src/write/compose";

/**
 * Compose tests. The descriptors are hand-built rather than parsed from a spec:
 * compose reasons about the descriptor contract, and a hand-built one makes the
 * fixture say exactly which schema corners are being exercised.
 */

function op(overrides: Partial<OperationDescriptor> & { id: string }): OperationDescriptor {
  return {
    method: "GET",
    path: `/thing/${overrides.id}`,
    summary: "",
    description: "",
    parameters: [],
    effect: "read",
    adminOnly: false,
    requires: [],
    descriptionForLlm: "",
    ...overrides,
  };
}

const STATUS_ENUM = ["pending", "shipped", "delivered", "cancelled"];

const LIST_ORDERS = op({ id: "ListOrders", method: "GET", path: "/orders", effect: "read" });

const GET_ORDER = op({
  id: "GetOrder",
  method: "GET",
  path: "/orders/{id}",
  effect: "read",
  parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
});

const UPDATE_ORDER = op({
  id: "UpdateOrder",
  method: "PATCH",
  path: "/orders/{id}",
  effect: "update",
  parameters: [
    { name: "id", in: "path", required: true, schema: { type: "string" } },
    { name: "If-Match", in: "header", required: true, schema: { type: "string" } },
  ],
  bodySchema: {
    required: [],
    properties: {
      status: { type: "string", enum: STATUS_ENUM },
      note: { type: "string" },
    },
  },
});

const CREATE_REFUND = op({
  id: "CreateRefund",
  method: "POST",
  path: "/refunds",
  effect: "create",
  bodySchema: {
    required: ["orderId", "amount"],
    properties: {
      orderId: { type: "string" },
      amount: { type: "number" },
      currency: { type: "string" },
      customer_id: { type: "string" },
      reason: { type: "string" },
    },
  },
});

const OPERATIONS = [LIST_ORDERS, GET_ORDER, UPDATE_ORDER, CREATE_REFUND];

const NOW = 1_700_000_000_000;

const ORDER = {
  id: "o-42",
  number: "ORD-1042",
  status: "shipped",
  total: 650,
  currency: "USD",
  customer_id: "c-1004",
  line_items: [{ sku: "SKU-4001", title: "Ergonomic mouse", qty: 1, price: 650 }],
  created_at: "2026-11-07T16:20:00Z",
  etag: '"o-42-v1"',
  refund_id: null,
};

function session() {
  return createSessionStore().getOrCreate("s1", "orders");
}

describe("composeProposal: dataset composition", () => {
  test("currency and customer_id come from the entity, reason from overrides, amount is missing", () => {
    const s = session();
    putEntity(s, { type: "order", id: "o-42", data: ORDER });

    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: {
        from: { orderId: "entity:order:o-42", currency: "entity:order:o-42" },
        overrides: { reason: "damaged" },
        userFields: ["amount"],
      },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.body).toEqual({ orderId: "o-42", currency: "USD", reason: "damaged" });
    expect(result.missingFields.map((field) => field.name)).toEqual(["amount"]);
    expect(result.missingFields[0]?.type).toBe("number");
    expect(result.missingFields[0]?.required).toBe(true);
    expect(result.proposal.method).toBe("POST");
    // The mock has no `DELETE /refunds/{id}`, so an honest compose says so.
    expect(result.proposal.undoable).toBe(false);
    expect(result.proposal.undo).toBeNull();
    expect(result.proposal.userFields).toEqual(["amount"]);
  });

  test("an unknown dataset ref errors naming the available keys of the same shape", () => {
    const s = session();
    putEntity(s, { type: "order", id: "o-42", data: ORDER });
    putEntity(s, { type: "order", id: "o-delivered", data: { ...ORDER, id: "o-delivered" } });
    putResult(s, { operationId: "ListOrders", data: [ORDER] });

    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: { from: { orderId: "entity:order:o-99" } },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("entity:order:o-99");
    expect(result.error).toContain("available: entity:order:o-42, entity:order:o-delivered");
    // A result-shaped key must not be offered as an entity substitute.
    expect(result.error).not.toContain("result:ListOrders");
  });

  test("the frozen body survives a later mutation of the dataset it came from", () => {
    const s = session();
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });

    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: { from: { orderId: "entity:order:o-42", currency: "entity:order:o-42" } },
      operations: OPERATIONS,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const before = JSON.stringify(result.proposal.body);

    const stored = s.datasets.get("entity:order:o-42");
    expect(stored).toBeDefined();
    (stored!.data as { currency: string }).currency = "EUR";
    (stored!.data as { id: string }).id = "o-changed";

    expect(JSON.stringify(result.proposal.body)).toBe(before);
    expect(result.proposal.preImage).toBeUndefined();
  });
});

describe("composeProposal: PATCH with a precondition", () => {
  function patchSession() {
    const s = session();
    const read = putResult(s, {
      operationId: "GetOrder",
      params: { id: "o-42" },
      data: { ...ORDER },
      etag: '"o-42-v1"',
    });
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });
    const list = putResult(s, { operationId: "ListOrders", data: [{ ...ORDER }] });
    return { s, readKey: read.key, listKey: list.key };
  }

  test("params.id and diff are derived, If-Match from the etag, PATCH undo is the same operation", () => {
    const { s, readKey, listKey } = patchSession();

    const result = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: { from: { id: readKey }, overrides: { status: "delivered" } },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.params).toEqual({ id: "o-42" });
    expect(result.proposal.headers).toEqual({ "If-Match": '"o-42-v1"' });
    expect(result.proposal.diff).toEqual([
      { field: "status", from: "shipped", to: "delivered" },
    ]);
    expect(result.proposal.preImage).toEqual(ORDER);
    expect(result.proposal.undoable).toBe(true);
    expect(result.proposal.undo).toEqual({
      operationId: "UpdateOrder",
      method: "PATCH",
      path: "/orders/{id}",
    });
    expect(result.proposal.invalidate).toEqual(
      expect.arrayContaining([listKey, "entity:order:o-42", readKey]),
    );
    expect(result.missingFields).toEqual([]);
  });

  test("a diff entry whose previous value is unknown makes the PATCH not undoable", () => {
    const s = session();
    const read = putResult(s, {
      operationId: "GetOrder",
      params: { id: "o-42" },
      data: { id: "o-42" },
      etag: '"o-42-v1"',
    });

    const result = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: { from: { id: read.key }, overrides: { note: "handed to courier" } },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.diff).toEqual([{ field: "note", to: "handed to courier" }]);
    expect(result.proposal.undoable).toBe(false);
    expect(result.proposal.undo).toBeNull();
  });

  test("an update with no known etag names the missing If-Match precondition", () => {
    const s = session();
    const read = putResult(s, {
      operationId: "GetOrder",
      params: { id: "o-42" },
      data: { ...ORDER },
    });

    const result = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: { from: { id: read.key }, overrides: { status: "delivered" } },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("If-Match");
    expect(result.error).toContain("ETag");
  });

  test("a path placeholder without a value is an error naming it", () => {
    const s = session();
    const result = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: {},
      operations: OPERATIONS,
      now: () => NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('"{id}"');
  });

  test("args.params fills a declared path placeholder", () => {
    const s = session();
    const createNote = op({
      id: "CreateNote",
      method: "POST",
      path: "/orders/{id}/notes",
      effect: "create",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      bodySchema: { required: ["text"], properties: { text: { type: "string" } } },
    });
    const result = composeProposal({
      session: s,
      op: createNote,
      args: { params: { id: "o-42" }, overrides: { text: "hello" } },
      operations: [createNote],
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.params).toEqual({ id: "o-42" });
    expect(result.proposal.body).toEqual({ text: "hello" });
  });

  test("an override naming neither a body property nor a parameter is refused, not dropped", () => {
    const s = session();
    const read = putResult(s, {
      operationId: "GetOrder",
      params: { id: "o-42" },
      data: { ...ORDER },
      etag: '"o-42-v1"',
    });

    const result = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: { from: { id: read.key }, overrides: { delivered: true } },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('"delivered"');
    expect(result.error).toContain("status");
    expect(result.error).toContain("note");
  });
});

describe("composeProposal: create, delete and validation", () => {
  test("a create with no matching delete operation has a null undo and honest false", () => {
    const s = session();
    putEntity(s, { type: "order", id: "o-42", data: ORDER });
    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: { from: { orderId: "entity:order:o-42" }, overrides: { amount: 500 } },
      operations: OPERATIONS,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.diff).toEqual([
      { field: "amount", to: 500 },
      { field: "orderId", to: "o-42" },
    ]);
    expect(result.proposal.undoable).toBe(false);
  });

  test("a create finds a sibling delete operation as its compensation", () => {
    const s = session();
    putEntity(s, { type: "order", id: "o-42", data: ORDER });
    const createPet = op({
      id: "CreatePet",
      method: "POST",
      path: "/pets",
      effect: "create",
      bodySchema: { required: ["name"], properties: { name: { type: "string" } } },
    });
    const deletePet = op({
      id: "DeletePet",
      method: "DELETE",
      path: "/pets/{petId}",
      effect: "delete",
      parameters: [{ name: "petId", in: "path", required: true, schema: { type: "string" } }],
    });

    const result = composeProposal({
      session: s,
      op: createPet,
      args: { overrides: { name: "rex" } },
      operations: [createPet, deletePet],
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.undoable).toBe(true);
    expect(result.proposal.undo).toEqual({
      operationId: "DeletePet",
      method: "DELETE",
      path: "/pets/{petId}",
    });
  });

  test("a delete records the whole preImage as the diff and is never undoable", () => {
    const s = session();
    const read = putResult(s, {
      operationId: "GetOrder",
      params: { id: "o-42" },
      data: { ...ORDER },
      etag: '"o-42-v1"',
    });
    const deleteOrder = op({
      id: "DeleteOrder",
      method: "DELETE",
      path: "/orders/{id}",
      effect: "delete",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
    });

    const result = composeProposal({
      session: s,
      op: deleteOrder,
      args: { from: { id: read.key } },
      operations: [deleteOrder, GET_ORDER],
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.diff).toHaveLength(1);
    expect(result.proposal.diff[0]?.from).toEqual(ORDER);
    expect(result.proposal.preImage).toEqual(ORDER);
    expect(result.proposal.undoable).toBe(false);
    expect(result.proposal.undo).toBeNull();
  });

  test("a composed body that violates the schema is refused with field-prefixed errors", () => {
    const s = session();
    putEntity(s, { type: "order", id: "o-42", data: ORDER });
    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: {
        from: { orderId: "entity:order:o-42" },
        overrides: { amount: "lots" },
      },
      operations: OPERATIONS,
      now: () => NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("amount");
    expect(result.error).toContain("must be number");
  });

  test("a header parameter cannot be sourced from a dataset: the server derives it", () => {
    const s = session();
    const read = putResult(s, {
      operationId: "GetOrder",
      params: { id: "o-42" },
      data: { ...ORDER },
      etag: '"o-42-v1"',
    });
    const result = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: { from: { id: read.key, "If-Match": read.key } },
      operations: OPERATIONS,
      now: () => NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("If-Match");
    expect(result.error).toContain("server");
  });
});

describe("composeProposal: proposal identity and lifetime", () => {
  test("two proposals composed in the same millisecond get different ids", () => {
    const s = session();
    putEntity(s, { type: "order", id: "o-42", data: ORDER });
    const args = { from: { orderId: "entity:order:o-42" }, overrides: { amount: 100 } };

    const first = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args,
      operations: OPERATIONS,
      now: () => NOW,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    s.proposals.set(first.proposal.id, first.proposal);

    const second = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args,
      operations: OPERATIONS,
      now: () => NOW,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(first.proposal.id).not.toBe(second.proposal.id);
    expect(first.proposal.id).toBe(`p-CreateRefund-${NOW.toString(36)}`);
    expect(second.proposal.id).toBe(`p-CreateRefund-${NOW.toString(36)}-2`);
  });

  test("createdAt comes from the injected clock and expiresAt is ten minutes later", () => {
    const s = session();
    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: { overrides: { orderId: "o-42", amount: 1 } },
      operations: OPERATIONS,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.createdAt).toBe(new Date(NOW).toISOString());
    expect(result.proposal.expiresAt).toBe(new Date(NOW + 10 * 60 * 1000).toISOString());
    expect(result.proposal.requires).toEqual([]);
  });
});
