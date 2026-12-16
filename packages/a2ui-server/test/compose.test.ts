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

const CREATE_PET = op({
  id: "AddPet",
  method: "POST",
  path: "/pet",
  effect: "create",
  bodySchema: {
    required: ["name", "photoUrls"],
    properties: {
      name: { type: "string" },
      photoUrls: { type: "array", items: { type: "string" } },
      status: { type: "string", enum: ["available", "pending", "sold"] },
      category: {
        type: "object",
        properties: { id: { type: "integer" }, name: { type: "string" } },
      },
      tags: { type: "array", items: { type: "object" } },
    },
  },
});

const OPERATIONS = [LIST_ORDERS, GET_ORDER, UPDATE_ORDER, CREATE_REFUND, CREATE_PET];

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

describe("composeProposal: userFields shape", () => {
  test("scalar, enum and array-of-scalars fields are accepted", () => {
    const result = composeProposal({
      session: session(),
      op: CREATE_PET,
      args: { userFields: ["name", "photoUrls", "status"] },
      operations: OPERATIONS,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.missingFields.map((field) => field.name)).toEqual(["name", "photoUrls"]);
  });

  test("an object field is left out of the form and reported", () => {
    const result = composeProposal({
      session: session(),
      op: CREATE_PET,
      args: { userFields: ["name", "photoUrls", "category"] },
      operations: OPERATIONS,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.userFields).toEqual(["name", "photoUrls"]);
    expect(result.ignoredUserFields).toEqual([{ name: "category", reason: "an object" }]);
  });

  test("an array of objects is left out too", () => {
    const result = composeProposal({
      session: session(),
      op: CREATE_PET,
      args: { userFields: ["name", "photoUrls", "tags"] },
      operations: OPERATIONS,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.userFields).toEqual(["name", "photoUrls"]);
    expect(result.ignoredUserFields).toEqual([{ name: "tags", reason: "an array of objects" }]);
  });
});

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

/**
 * Review round 1. Each test here pins a defect the write path had: a request the
 * human confirmed must be the request that executes, and no argument may change a
 * precondition the server derives.
 */

const UPDATE_ORDER_OPTIONAL_MATCH = op({
  id: "UpdateOrderOptionalMatch",
  method: "PATCH",
  path: "/orders/{id}",
  effect: "update",
  parameters: [
    { name: "id", in: "path", required: true, schema: { type: "string" } },
    { name: "If-Match", in: "header", required: false, schema: { type: "string" } },
  ],
  bodySchema: { required: [], properties: { status: { type: "string" } } },
});

const UPDATE_ORDER_VERSIONED = op({
  id: "UpdateOrderVersioned",
  method: "PATCH",
  path: "/orders/{id}",
  effect: "update",
  parameters: [
    { name: "id", in: "path", required: true, schema: { type: "string" } },
    { name: "X-Api-Version", in: "header", required: true, schema: { type: "string" } },
    { name: "If-Match", in: "header", required: true, schema: { type: "string" } },
  ],
  bodySchema: { required: [], properties: { status: { type: "string" } } },
});

const PUT_ORDER = op({
  id: "ReplaceOrder",
  method: "PUT",
  path: "/orders/{id}",
  effect: "update",
  parameters: [
    { name: "id", in: "path", required: true, schema: { type: "string" } },
    { name: "If-Match", in: "header", required: true, schema: { type: "string" } },
  ],
  bodySchema: {
    required: [],
    properties: { status: { type: "string" }, note: { type: "string" } },
  },
});

const PUT_ORDER_REQUIRED = op({
  id: "ReplaceOrderRequired",
  method: "PUT",
  path: "/orders/{id}",
  effect: "update",
  parameters: [
    { name: "id", in: "path", required: true, schema: { type: "string" } },
    { name: "If-Match", in: "header", required: true, schema: { type: "string" } },
  ],
  bodySchema: {
    required: ["reason"],
    properties: { status: { type: "string" }, reason: { type: "string" } },
  },
});

function readEntity(s: ReturnType<typeof session>, data: Record<string, unknown>) {
  return putResult(s, {
    operationId: "GetOrder",
    params: { id: String(data["id"]) },
    data,
    etag: '"o-42-v1"',
  });
}

describe("composeProposal: a read result ref can supply the record's own id", () => {
  test("orderId resolves from a result:GetOrder ref, which is the ref a turn actually produces", () => {
    const s = session();
    const read = readEntity(s, { ...ORDER });

    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: { from: { orderId: read.key }, overrides: { amount: 10 } },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // `entity:*` is not the only reachable shape: the orchestrator stores every
    // read as `result:<operationId>:<hash>`, so the documented `orderId` mapping
    // has to work from a read's own key or the write path is unreachable.
    expect(result.proposal.body).toEqual({ orderId: "o-42", amount: 10 });
  });

  test("a nested read ref lends its own id to its own resource, not the parent's", () => {
    const s = session();
    const getNote = op({
      id: "GetNote",
      method: "GET",
      path: "/orders/{orderId}/notes/{noteId}",
      effect: "read",
      parameters: [
        { name: "orderId", in: "path", required: true, schema: { type: "string" } },
        { name: "noteId", in: "path", required: true, schema: { type: "string" } },
      ],
    });
    const read = putResult(s, {
      operationId: "GetNote",
      params: { orderId: "o-42", noteId: "n-7" },
      data: { id: "n-7", body: "hello" },
    });

    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: { from: { orderId: read.key }, overrides: { amount: 1 } },
      operations: [...OPERATIONS, getNote],
      now: () => NOW,
    });

    // The resource of `/orders/{orderId}/notes/{noteId}` is a note, so a note id
    // must never be offered as an `orderId`: taking the first path segment would
    // fabricate exactly the value Important 3 exists to refuse.
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("orderId");
  });

  test("a from name that is neither a body property nor a parameter is refused at compose time", () => {
    const s = session();
    const read = readEntity(s, { ...ORDER });

    const result = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: { from: { id: read.key, etag: read.key }, overrides: { status: "delivered" } },
      operations: OPERATIONS,
      now: () => NOW,
    });

    // The order payload carries `etag`, so the old code happily put it into
    // `params` and died at execute as an "unknown parameter" 502.
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("etag");
  });

  test("a different <field>Id is still refused, naming the entity's real fields", () => {
    const s = session();
    const read = readEntity(s, { ...ORDER });

    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: { from: { customerId: read.key }, overrides: { orderId: "o-42", amount: 10 } },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("customerId");
    expect(result.error).toContain("customer_id");
  });

  test("an entity ref whose id segment disagrees with the record is refused", () => {
    const s = session();
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });
    // Rename the key so its id segment no longer matches the record's own id.
    const entry = s.datasets.get("entity:order:o-42");
    if (entry !== undefined) {
      s.datasets.delete("entity:order:o-42");
      s.datasets.set("entity:order:o-999", entry);
    }

    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: { from: { orderId: "entity:order:o-999" }, overrides: { amount: 10 } },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(false);
  });
});

describe("composeProposal: header parameters are server-owned in every argument", () => {
  test("args.params cannot forge If-Match", () => {
    const s = session();
    const read = readEntity(s, { ...ORDER });
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });

    const result = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: {
        from: { id: read.key },
        params: { "If-Match": '"forged-v99"' },
        overrides: { status: "delivered" },
      },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("If-Match");
    expect(result.error).toContain("dataset");
    expect(result.error).toContain("server");
  });

  test("overrides cannot forge If-Match either", () => {
    const s = session();
    const read = readEntity(s, { ...ORDER });
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });

    const result = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: {
        from: { id: read.key },
        overrides: { status: "delivered", "If-Match": '"forged-v99"' },
      },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("If-Match");
  });

  test("an undeclared name in args.params is refused naming the declared parameters", () => {
    const s = session();
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });

    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: {
        from: { orderId: "entity:order:o-42" },
        params: { nonsense: 1 },
        overrides: { amount: 1 },
      },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("nonsense");
    expect(result.error).toContain("parameters");
  });
});

describe("composeProposal: entity refs supply only their own identifier", () => {
  test("orderId from entity:order:o-42 resolves to the order's id", () => {
    const s = session();
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });

    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: { from: { orderId: "entity:order:o-42" }, overrides: { amount: 1 } },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.proposal.body as Record<string, unknown>)["orderId"]).toBe("o-42");
  });

  test("a foreign *Id name is refused and the entity's real fields are listed", () => {
    const s = session();
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });

    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: { from: { customerId: "entity:order:o-42" }, overrides: { amount: 1 } },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("customerId");
    expect(result.error).toContain("customer_id");
    expect(result.error).not.toContain('"o-42"');
  });

  test("an exact property still wins over the identifier fallback", () => {
    const s = session();
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });

    const result = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: {
        from: { customer_id: "entity:order:o-42" },
        overrides: { orderId: "o-42", amount: 1 },
      },
      operations: OPERATIONS,
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.proposal.body as Record<string, unknown>)["customer_id"]).toBe("c-1004");
  });
});

describe("composeProposal: only If-Match is ever filled from the dataset etag", () => {
  test("a required header this server cannot derive is refused, naming it", () => {
    const s = session();
    const read = readEntity(s, { ...ORDER });
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });

    const result = composeProposal({
      session: s,
      op: UPDATE_ORDER_VERSIONED,
      args: { from: { id: read.key }, overrides: { status: "delivered" } },
      operations: [UPDATE_ORDER_VERSIONED],
      now: () => NOW,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("X-Api-Version");
    expect(result.error).toContain("server");
  });

  test("an optional If-Match is still filled from the entity's etag", () => {
    const s = session();
    const read = readEntity(s, { ...ORDER });
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });

    const result = composeProposal({
      session: s,
      op: UPDATE_ORDER_OPTIONAL_MATCH,
      args: { from: { id: read.key }, overrides: { status: "delivered" } },
      operations: [UPDATE_ORDER_OPTIONAL_MATCH],
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.headers).toEqual({ "If-Match": '"o-42-v1"' });
  });

  test("an optional If-Match with no known etag is simply absent", () => {
    const s = session();
    const read = putResult(s, {
      operationId: "GetOrder",
      params: { id: "o-42" },
      data: { ...ORDER },
    });

    const result = composeProposal({
      session: s,
      op: UPDATE_ORDER_OPTIONAL_MATCH,
      args: { from: { id: read.key }, overrides: { status: "delivered" } },
      operations: [UPDATE_ORDER_OPTIONAL_MATCH],
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.headers).toEqual({});
  });
});

describe("composeProposal: the confirmed diff is frozen too", () => {
  const NESTED = op({
    id: "UpdateShipping",
    method: "PATCH",
    path: "/orders/{id}",
    effect: "update",
    parameters: [
      { name: "id", in: "path", required: true, schema: { type: "string" } },
      { name: "If-Match", in: "header", required: true, schema: { type: "string" } },
    ],
    bodySchema: {
      required: [],
      properties: { shipping: { type: "object" } },
    },
  });

  test("mutating the dataset after compose leaves diff.from and diff.to as confirmed", () => {
    const s = session();
    const stored = { id: "o-42", etag: '"o-42-v1"', shipping: { speed: "standard" } };
    const read = readEntity(s, stored);
    putEntity(s, { type: "order", id: "o-42", data: stored });

    const result = composeProposal({
      session: s,
      op: NESTED,
      args: { from: { id: read.key }, overrides: { shipping: { speed: "express" } } },
      operations: [NESTED],
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.diff).toEqual([
      { field: "shipping", from: { speed: "standard" }, to: { speed: "express" } },
    ]);

    stored.shipping.speed = "overnight";
    (result.proposal.body as { shipping: { speed: string } }).shipping.speed = "mutated";

    expect(result.proposal.diff).toEqual([
      { field: "shipping", from: { speed: "standard" }, to: { speed: "express" } },
    ]);
  });
});

describe("composeProposal: a PUT undo restores only the write schema's fields", () => {
  test("the undo of a PUT is offered when the schema properties satisfy its validator", () => {
    const s = session();
    const read = readEntity(s, { ...ORDER });
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });

    const result = composeProposal({
      session: s,
      op: PUT_ORDER,
      args: { from: { id: read.key }, overrides: { status: "delivered" } },
      operations: [PUT_ORDER],
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.undoable).toBe(true);
    expect(result.proposal.undo).toEqual({
      operationId: "ReplaceOrder",
      method: "PUT",
      path: "/orders/{id}",
    });
  });

  test("a PUT whose preImage cannot satisfy the schema is honestly not undoable", () => {
    const s = session();
    const read = readEntity(s, { ...ORDER });
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });

    const result = composeProposal({
      session: s,
      op: PUT_ORDER_REQUIRED,
      args: { from: { id: read.key }, overrides: { status: "delivered" } },
      operations: [PUT_ORDER_REQUIRED],
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // `reason` is required by the write schema and absent from the order.
    expect(result.proposal.undoable).toBe(false);
    expect(result.proposal.undo).toBeNull();
  });
});
