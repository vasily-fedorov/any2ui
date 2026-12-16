import { describe, expect, test } from "bun:test";
import type { Proposal } from "@a2ui/shared-protocol";
import type { TargetConfig } from "../src/config";
import { putEntity, putResult } from "../src/dataset/store";
import type { OperationDescriptor } from "../src/openapi/parser";
import { createSessionStore } from "../src/session/store";
import type { FetchLike, FetchResponseLike, RequestInitLike } from "../src/runtime";
import { executeProposal, undoProposal } from "../src/write/execute";
import { composeProposal } from "../src/write/compose";
import type { ComposeInput } from "../src/write/compose";

/**
 * Execution tests. The target is a `FetchLike`, so every assertion here is about
 * what the server sends and how it maps an answer back — never about a socket.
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
      status: { type: "string", enum: ["pending", "shipped", "delivered", "cancelled"] },
      note: { type: "string" },
    },
  },
});

const DELETE_ORDER = op({
  id: "DeleteOrder",
  method: "DELETE",
  path: "/orders/{id}",
  effect: "delete",
  parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
});

const CFG: TargetConfig = {
  id: "orders",
  title: "Orders",
  openapiPath: "/specs/orders.json",
  baseUrl: "http://target.test",
  processPaths: [],
  models: { render: "render", plan: "plan" },
  allow: { methods: ["GET", "POST", "PATCH", "DELETE"], paths: ["*"] },
};

const NOW = 1_700_000_000_000;

const ORDER = {
  id: "o-42",
  status: "shipped",
  total: 650,
  currency: "USD",
  customer_id: "c-1004",
  etag: '"o-42-v1"',
  refund_id: null,
};

function session() {
  return createSessionStore().getOrCreate("s1", "orders");
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): FetchResponseLike {
  const entries = Object.entries(headers);
  return {
    status,
    headers: {
      forEach(callback: (value: string, key: string) => void): void {
        for (const [key2, value2] of entries) callback(value2, key2);
      },
    },
    text: async () => (body === undefined ? "" : JSON.stringify(body)),
  };
}

interface Recorded {
  url: string;
  init: RequestInitLike;
}

function fakeFetch(
  respond: (url: string, init: RequestInitLike) => FetchResponseLike,
): { fetch: FetchLike; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  return { fetch, calls };
}

/** A composed refund proposal whose body still needs `amount`. */
function refundProposal(s: ReturnType<typeof session>, fields?: string[]): Proposal {
  putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });
  const input: ComposeInput = {
    session: s,
    op: CREATE_REFUND,
    args: {
      from: { orderId: "entity:order:o-42", currency: "entity:order:o-42" },
      overrides: { reason: "damaged" },
      ...(fields === undefined ? {} : { userFields: fields }),
    },
    operations: [CREATE_REFUND],
    now: () => NOW,
  };
  const result = composeProposal(input);
  if (!result.ok) throw new Error(`fixture compose failed: ${result.error}`);
  s.proposals.set(result.proposal.id, result.proposal);
  return result.proposal;
}

function patchProposal(s: ReturnType<typeof session>): Proposal {
  const read = putResult(s, {
    operationId: "UpdateOrder",
    params: { id: "o-42" },
    data: { ...ORDER },
    etag: '"o-42-v1"',
  });
  putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });
  const result = composeProposal({
    session: s,
    op: UPDATE_ORDER,
    args: { from: { id: read.key }, overrides: { status: "delivered" } },
    operations: [UPDATE_ORDER],
    now: () => NOW,
  });
  if (!result.ok) throw new Error(`fixture compose failed: ${result.error}`);
  s.proposals.set(result.proposal.id, result.proposal);
  return result.proposal;
}

describe("executeProposal: validation", () => {
  test("an unknown proposal is a validation failure naming it", async () => {
    const s = session();
    const { fetch } = fakeFetch(() => jsonResponse({}));
    const result = await executeProposal({
      session: s,
      proposalId: "p-nope",
      values: {},
      cfg: CFG,
      operations: [CREATE_REFUND],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("validation");
    expect(result.message).toContain("p-nope");
  });

  test("an expired proposal is a conflict asking for a fresh one", async () => {
    const s = session();
    const proposal = refundProposal(s, ["amount"]);
    const { fetch, calls } = fakeFetch(() => jsonResponse({}, 201));
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: { amount: 500 },
      cfg: CFG,
      operations: [CREATE_REFUND],
      fetchImpl: fetch,
      now: () => NOW + 11 * 60 * 1000,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("conflict");
    expect(result.message).toContain("expired");
    expect(calls).toHaveLength(0);
  });

  test("a value outside userFields is refused, naming the key and the accepted ones", async () => {
    const s = session();
    const proposal = refundProposal(s, ["amount"]);
    const { fetch, calls } = fakeFetch(() => jsonResponse({}, 201));
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: { currency: "EUR" },
      cfg: CFG,
      operations: [CREATE_REFUND],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("validation");
    expect(result.message).toContain("currency");
    expect(result.message).toContain("amount");
    expect(calls).toHaveLength(0);
  });

  test("a value that is a parameter rather than a body property is refused too", async () => {
    const s = session();
    const proposal = patchProposal(s);
    // A PATCH has no userFields, so any supplied value is out of contract.
    const { fetch } = fakeFetch(() => jsonResponse({}, 200));
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: { id: "o-99" },
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("validation");
    expect(result.message).toContain("id");
  });

  test("the sent body is byte-identical to the frozen body plus values", async () => {
    const s = session();
    const proposal = refundProposal(s, ["amount"]);
    const { fetch, calls } = fakeFetch(() => jsonResponse({ id: "r-2" }, 201));
    await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: { amount: 500 },
      cfg: CFG,
      operations: [CREATE_REFUND],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      ...(proposal.body as Record<string, unknown>),
      amount: 500,
    });
    // The proposal itself stays frozen: merging must not mutate it.
    expect(proposal.body).toEqual({ orderId: "o-42", currency: "USD", reason: "damaged" });
    expect(calls[0]?.url).toBe("http://target.test/refunds");
  });
});

describe("executeProposal: FormCard values match the schema", () => {
  /** `POST /pet`-shaped: `photoUrls` is an array the form can only collect as text. */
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
      },
    },
  });

  function petProposal(s: ReturnType<typeof session>): Proposal {
    const result = composeProposal({
      session: s,
      op: CREATE_PET,
      args: { userFields: ["name", "photoUrls", "status"] },
      operations: [CREATE_PET],
      now: () => NOW,
    });
    if (!result.ok) throw new Error(`fixture compose failed: ${result.error}`);
    s.proposals.set(result.proposal.id, result.proposal);
    return result.proposal;
  }

  test("one URL per line becomes the array the body schema declares", async () => {
    const s = session();
    const proposal = petProposal(s);
    const { fetch, calls } = fakeFetch(() => jsonResponse({ id: 42 }, 200));
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {
        name: "Rex",
        photoUrls: "https://example.test/rex-1.jpg\nhttps://example.test/rex-2.jpg",
        status: "available",
      },
      cfg: CFG,
      operations: [CREATE_PET],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      name: "Rex",
      photoUrls: ["https://example.test/rex-1.jpg", "https://example.test/rex-2.jpg"],
      status: "available",
    });
  });

  test("a comma-separated single line works too, and blanks are dropped", async () => {
    const s = session();
    const proposal = petProposal(s);
    const { fetch, calls } = fakeFetch(() => jsonResponse({ id: 42 }, 200));
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: { name: "Rex", photoUrls: " https://a.test/1.jpg , ,https://a.test/2.jpg " },
      cfg: CFG,
      operations: [CREATE_PET],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    expect(JSON.parse(String(calls[0]?.init.body))["photoUrls"]).toEqual([
      "https://a.test/1.jpg",
      "https://a.test/2.jpg",
    ]);
  });

  test("an untouched optional control (empty string) is not sent to the API", async () => {
    const s = session();
    const proposal = petProposal(s);
    const { fetch, calls } = fakeFetch(() => jsonResponse({ id: 43 }, 200));
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: { name: "Rex", photoUrls: "https://a.test/1.jpg", status: "" },
      cfg: CFG,
      operations: [CREATE_PET],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      name: "Rex",
      photoUrls: ["https://a.test/1.jpg"],
    });
  });

  test("a required field left empty is still sent so validation can name it", async () => {
    const s = session();
    const proposal = petProposal(s);
    const { fetch, calls } = fakeFetch(() => jsonResponse({ id: 44 }, 200));
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: { name: "", photoUrls: "https://a.test/1.jpg" },
      cfg: CFG,
      operations: [CREATE_PET],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    expect(JSON.parse(String(calls[0]?.init.body))["name"]).toBe("");
  });

  test("a numeric field sent as text is sent as a number", async () => {
    const s = session();
    const proposal = refundProposal(s, ["amount"]);
    const { fetch, calls } = fakeFetch(() => jsonResponse({ id: "r-2" }, 201));
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: { amount: "500" },
      cfg: CFG,
      operations: [CREATE_REFUND],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    expect(JSON.parse(String(calls[0]?.init.body))["amount"]).toBe(500);
  });
});

describe("executeProposal: target answers", () => {
  test("a 422 maps the target's errors to fieldErrors with its exact text", async () => {
    const s = session();
    const proposal = refundProposal(s, ["amount"]);
    const { fetch } = fakeFetch(() =>
      jsonResponse(
        { errors: [{ field: "amount", message: "Refund exceeds order total" }] },
        422,
      ),
    );
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: { amount: 5000 },
      cfg: CFG,
      operations: [CREATE_REFUND],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("validation");
    expect(result.fieldErrors).toEqual([
      { field: "amount", message: "Refund exceeds order total" },
    ]);
    // A refused write writes no execution: there is nothing to undo.
    expect(proposal.execution).toBeUndefined();
  });

  test("a 409 asks for a re-read rather than pretending the body was wrong", async () => {
    const s = session();
    const proposal = patchProposal(s);
    const { fetch } = fakeFetch(() => jsonResponse({ error: "stale" }, 409));
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("conflict");
    expect(result.message).toContain("changed");
  });

  test("a 403 names the operation's scopes", async () => {
    const s = session();
    const guarded = { ...CREATE_REFUND, requires: ["manage_system"] };
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });
    const composed = composeProposal({
      session: s,
      op: guarded,
      args: {
        from: { orderId: "entity:order:o-42" },
        overrides: { amount: 1 },
      },
      operations: [guarded],
      now: () => NOW,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);

    const { fetch } = fakeFetch(() => jsonResponse({}, 403));
    const result = await executeProposal({
      session: s,
      proposalId: composed.proposal.id,
      values: {},
      cfg: CFG,
      operations: [guarded],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("error");
    expect(result.message).toContain("manage_system");
  });

  test("a 403 without declared scopes gives the generic sentence", async () => {
    const s = session();
    const proposal = refundProposal(s, ["amount"]);
    const { fetch } = fakeFetch(() => jsonResponse({}, 403));
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: { amount: 1 },
      cfg: CFG,
      operations: [CREATE_REFUND],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toBe("the target rejected the request (403)");
  });

  test("any other non-2xx is an error carrying the status and a short body", async () => {
    const s = session();
    const proposal = refundProposal(s, ["amount"]);
    const { fetch } = fakeFetch(() => jsonResponse({ error: "boom" }, 500));
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: { amount: 1 },
      cfg: CFG,
      operations: [CREATE_REFUND],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe("error");
    expect(result.message).toContain("500");
    expect(result.message).toContain("boom");
  });

  test("success stores the execution, deletes exactly invalidate, and reports undoAvailable", async () => {
    const s = session();
    const proposal = refundProposal(s, ["amount"]);
    const untouched = putResult(s, { operationId: "ListRefunds", data: [{ id: "r-1" }] });
    const invalidated = proposal.invalidate;
    expect(invalidated.length).toBeGreaterThan(0);

    const { fetch } = fakeFetch(() =>
      jsonResponse({ id: "r-2", status: "succeeded" }, 201, { etag: '"o-42-v2"' }),
    );
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: { amount: 500 },
      cfg: CFG,
      operations: [CREATE_REFUND],
      fetchImpl: fetch,
      now: () => NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result).toEqual({ id: "r-2", status: "succeeded" });
    expect(result.undoAvailable).toBe(false);
    expect(proposal.execution?.at).toBe(new Date(NOW).toISOString());
    expect(proposal.execution?.etag).toBe('"o-42-v2"');
    for (const key of invalidated) expect(s.datasets.has(key)).toBe(false);
    // Nothing outside the stored list is touched.
    expect(s.datasets.has(untouched.key)).toBe(true);
  });

  test("undoAvailable is true for a PATCH that succeeded", async () => {
    const s = session();
    const proposal = patchProposal(s);
    const { fetch } = fakeFetch(() =>
      jsonResponse({ ...ORDER, status: "delivered" }, 200, { etag: '"o-42-v2"' }),
    );
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.undoAvailable).toBe(true);
  });
});

describe("undoProposal", () => {
  async function executedPatch(
    respond: (url: string, init: RequestInitLike) => FetchResponseLike = () =>
      jsonResponse({ ...ORDER, status: "delivered" }, 200, { etag: '"o-42-v2"' }),
  ) {
    const s = session();
    const proposal = patchProposal(s);
    const { fetch, calls } = fakeFetch(respond);
    const result = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW,
    });
    if (!result.ok) throw new Error(`fixture execute failed: ${result.message}`);
    return { s, proposal, calls, fetch };
  }

  test("a PATCH undo sends only the reversed diff, under the execution's etag", async () => {
    const { s, proposal, calls, fetch } = await executedPatch();

    const undone = await undoProposal({
      session: s,
      proposalId: proposal.id,
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW + 1_000,
    });

    expect(undone.ok).toBe(true);
    expect(calls).toHaveLength(2);
    const undoCall = calls[1]!;
    expect(undoCall.init.method).toBe("PATCH");
    expect(undoCall.url).toBe("http://target.test/orders/o-42");
    expect(JSON.parse(String(undoCall.init.body))).toEqual({ status: "shipped" });
    expect(undoCall.init.headers?.["If-Match"]).toBe('"o-42-v2"');
  });

  test("after 15 seconds the undo refuses and says why", async () => {
    const { s, proposal, calls, fetch } = await executedPatch();
    calls.length = 0;

    const undone = await undoProposal({
      session: s,
      proposalId: proposal.id,
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW + 15_001,
    });

    expect(undone.ok).toBe(false);
    expect(undone.message).toContain("15 second");
    expect(calls).toHaveLength(0);
  });

  test("a refusing target leaves execution and datasets intact so the undo can be retried", async () => {
    const s = session();
    const proposal = patchProposal(s);
    const invalidatedBefore = [...proposal.invalidate];
    const response = { status: 200 };
    const fetch: FetchLike = async () =>
      response.status === 200
        ? jsonResponse({ ...ORDER, status: "delivered" }, 200, { etag: '"o-42-v2"' })
        : jsonResponse({ error: "nope" }, 409);

    const executed = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(executed.ok).toBe(true);
    // Restore a dataset the execute had removed, so the retry has something to keep.
    s.datasets.set("entity:order:o-42", {
      key: "entity:order:o-42",
      operationId: "entity:order",
      fetchedAt: new Date(NOW).toISOString(),
      data: { ...ORDER },
    });
    response.status = 409;

    const undone = await undoProposal({
      session: s,
      proposalId: proposal.id,
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW + 1_000,
    });

    expect(undone.ok).toBe(false);
    expect(undone.message).toContain("409");
    expect(proposal.execution).toBeDefined();
    expect(s.datasets.has("entity:order:o-42")).toBe(true);
    expect(invalidatedBefore.length).toBeGreaterThan(0);
  });

  test("a delete proposal is honestly not undoable", async () => {
    const s = session();
    const read = putResult(s, {
      operationId: "UpdateOrder",
      params: { id: "o-42" },
      data: { ...ORDER },
      etag: '"o-42-v1"',
    });
    const composed = composeProposal({
      session: s,
      op: DELETE_ORDER,
      args: { from: { id: read.key } },
      operations: [DELETE_ORDER],
      now: () => NOW,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);

    const { fetch } = fakeFetch(() => jsonResponse({}, 204));
    await executeProposal({
      session: s,
      proposalId: composed.proposal.id,
      values: {},
      cfg: CFG,
      operations: [DELETE_ORDER],
      fetchImpl: fetch,
      now: () => NOW,
    });

    const undone = await undoProposal({
      session: s,
      proposalId: composed.proposal.id,
      cfg: CFG,
      operations: [DELETE_ORDER],
      fetchImpl: fetch,
      now: () => NOW + 1_000,
    });
    expect(undone.ok).toBe(false);
    expect(undone.message).toContain("deleted; recovery is not available");
  });

  test("a proposal that never executed refuses with that reason", async () => {
    const s = session();
    const proposal = patchProposal(s);
    const { fetch } = fakeFetch(() => jsonResponse({}));
    const undone = await undoProposal({
      session: s,
      proposalId: proposal.id,
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(undone.ok).toBe(false);
    expect(undone.message).toContain("not");
    expect(undone.message).toContain("executed");
  });

  test("a create the target answered without an id refuses the undo without claiming a deletion", async () => {
    const s = session();
    const createNote = op({
      id: "CreateNote",
      method: "POST",
      path: "/orders/{id}/notes",
      effect: "create",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      bodySchema: { required: ["text"], properties: { text: { type: "string" } } },
    });
    const deleteNote = op({
      id: "DeleteNote",
      method: "DELETE",
      path: "/orders/{id}/notes/{noteId}",
      effect: "delete",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "noteId", in: "path", required: true, schema: { type: "string" } },
      ],
    });
    const composed = composeProposal({
      session: s,
      op: createNote,
      args: { params: { id: "o-42" }, overrides: { text: "note" } },
      operations: [createNote, deleteNote],
      now: () => NOW,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);

    const { fetch } = fakeFetch(() => jsonResponse({ text: "note" }, 201));
    const executed = await executeProposal({
      session: s,
      proposalId: composed.proposal.id,
      values: {},
      cfg: CFG,
      operations: [createNote, deleteNote],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(executed.ok).toBe(true);
    if (!executed.ok) return;
    // No id came back, so the delete cannot be addressed: no undo is promised.
    expect(executed.undoAvailable).toBe(false);

    const undone = await undoProposal({
      session: s,
      proposalId: composed.proposal.id,
      cfg: CFG,
      operations: [createNote, deleteNote],
      fetchImpl: fetch,
      now: () => NOW + 1_000,
    });
    expect(undone.ok).toBe(false);
    expect(undone.message).not.toContain("deleted");
  });

  test("a create undo deletes the created record by the id in the result", async () => {
    const s = session();
    const createNote = op({
      id: "CreateNote",
      method: "POST",
      path: "/orders/{id}/notes",
      effect: "create",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      bodySchema: { required: ["text"], properties: { text: { type: "string" } } },
    });
    const deleteNote = op({
      id: "DeleteNote",
      method: "DELETE",
      path: "/orders/{id}/notes/{noteId}",
      effect: "delete",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "noteId", in: "path", required: true, schema: { type: "string" } },
      ],
    });
    const read = putResult(s, {
      operationId: "UpdateOrder",
      params: { id: "o-42" },
      data: { ...ORDER },
      etag: '"o-42-v1"',
    });

    const composed = composeProposal({
      session: s,
      op: createNote,
      args: { from: { id: read.key }, overrides: { text: "called customer" } },
      operations: [createNote, deleteNote],
      now: () => NOW,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);
    expect(composed.proposal.undoable).toBe(true);

    const { fetch, calls } = fakeFetch(() => jsonResponse({ id: "n-7", text: "called customer" }, 201));
    const executed = await executeProposal({
      session: s,
      proposalId: composed.proposal.id,
      values: {},
      cfg: CFG,
      operations: [createNote, deleteNote],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(executed.ok).toBe(true);
    if (!executed.ok) return;
    expect(executed.undoAvailable).toBe(true);

    const undone = await undoProposal({
      session: s,
      proposalId: composed.proposal.id,
      cfg: CFG,
      operations: [createNote, deleteNote],
      fetchImpl: fetch,
      now: () => NOW + 1_000,
    });
    expect(undone.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.init.method).toBe("DELETE");
    expect(calls[1]?.url).toBe("http://target.test/orders/o-42/notes/n-7");
    expect(calls[1]?.init.body).toBeUndefined();
  });
});

/**
 * Review round 1: a proposal is one confirmation of one request. Executing it
 * twice must not write twice, and the compensation the human was promised must be
 * the one that is sent.
 */

describe("executeProposal: a proposal is single-use", () => {
  test("a second execute is a conflict and the target sees exactly one write", async () => {
    const s = session();
    const proposal = patchProposal(s);
    const { fetch, calls } = fakeFetch(() =>
      jsonResponse({ ...ORDER, status: "delivered" }, 200, { etag: '"o-42-v2"' }),
    );

    const first = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(first.ok).toBe(true);

    const second = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW + 1_000,
    });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.kind).toBe("conflict");
    expect(second.message).toContain("already been executed");
    expect(calls).toHaveLength(1);
  });

  test("two overlapping executes write once: the second is refused while the first is in flight", async () => {
    const s = session();
    const proposal = patchProposal(s);
    const { fetch, calls } = fakeFetch(() =>
      jsonResponse({ ...ORDER, status: "delivered" }, 200, { etag: '"o-42-v2"' }),
    );

    // Both calls are started before either is awaited: the first runs to its
    // `await` inside `targetRequest` with the proposal already claimed, so the
    // second must be refused without issuing a request of its own. A guard that
    // only reads `execution` (written after the await) would let both write —
    // which is exactly the double-click on a confirm card.
    const first = executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW,
    });
    const second = executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW + 1,
    });

    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(secondResult.ok).toBe(false);
    if (secondResult.ok) return;
    expect(secondResult.kind).toBe("conflict");
    expect(secondResult.message).toContain("already being executed");
    expect(calls).toHaveLength(1);
    expect(firstResult.ok).toBe(true);

    // A spent claim must not wedge the proposal: the execution is recorded and
    // the claim is cleared.
    expect(proposal.execution).toBeDefined();
    expect(proposal.inflight).toBeUndefined();
  });

  test("two overlapping undos send one compensation, not two", async () => {
    const s = session();
    const proposal = patchProposal(s);
    const { fetch, calls } = fakeFetch(() =>
      jsonResponse({ ...ORDER, status: "shipped" }, 200, { etag: '"o-42-v3"' }),
    );
    await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW,
    });
    const afterExecute = calls.length;

    const first = undoProposal({
      session: s,
      proposalId: proposal.id,
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW + 1_000,
    });
    const second = undoProposal({
      session: s,
      proposalId: proposal.id,
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW + 1_000,
    });
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult.ok).toBe(true);
    expect(secondResult.ok).toBe(false);
    expect(calls.length - afterExecute).toBe(1);
  });

  test("a failed execute clears the claim so the user can retry", async () => {
    const s = session();
    const proposal = patchProposal(s);
    const { fetch } = fakeFetch(() => jsonResponse({ error: "boom" }, 500));

    const first = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(first.ok).toBe(false);
    expect(proposal.inflight).toBeUndefined();

    const retry = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW + 1,
    });
    // Retry reached the target again rather than being refused as "in progress".
    expect(retry.ok).toBe(false);
    if (retry.ok) return;
    expect(retry.kind).toBe("error");
  });

  test("the executed request carries the dataset's etag, never a caller's", async () => {
    const s = session();
    const proposal = patchProposal(s);
    const { fetch, calls } = fakeFetch(() =>
      jsonResponse({ ...ORDER, status: "delivered" }, 200, { etag: '"o-42-v2"' }),
    );

    await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.headers?.["If-Match"]).toBe('"o-42-v1"');
  });
});

describe("undoProposal: a successful undo is final", () => {
  /** A PATCH that already ran, plus the fetch that saw it. */
  async function executedPatchAgain() {
    const s = session();
    const proposal = patchProposal(s);
    const { fetch, calls } = fakeFetch(() =>
      jsonResponse({ ...ORDER, status: "delivered" }, 200, { etag: '"o-42-v2"' }),
    );
    const run = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW,
    });
    if (!run.ok) throw new Error(`fixture execute failed: ${run.message}`);
    return { s, proposal, calls, fetch };
  }

  test("a second undo refuses and the target sees exactly one compensation", async () => {
    const { s, proposal, calls, fetch } = await executedPatchAgain();

    const first = await undoProposal({
      session: s,
      proposalId: proposal.id,
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW + 1_000,
    });
    expect(first.ok).toBe(true);
    expect(calls).toHaveLength(2);

    const second = await undoProposal({
      session: s,
      proposalId: proposal.id,
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW + 2_000,
    });
    expect(second.ok).toBe(false);
    expect(second.message).toContain("undone");
    expect(calls).toHaveLength(2);
  });

  test("an executed proposal cannot be executed again after its undo", async () => {
    const { s, proposal, calls, fetch } = await executedPatchAgain();
    const undone = await undoProposal({
      session: s,
      proposalId: proposal.id,
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW + 1_000,
    });
    expect(undone.ok).toBe(true);
    const before = calls.length;

    const again = await executeProposal({
      session: s,
      proposalId: proposal.id,
      values: {},
      cfg: CFG,
      operations: [UPDATE_ORDER],
      fetchImpl: fetch,
      now: () => NOW + 2_000,
    });
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.kind).toBe("conflict");
    expect(calls).toHaveLength(before);
  });
});

describe("undoProposal: the compensation body is the confirmed one", () => {
  const NESTED = op({
    id: "UpdateShipping",
    method: "PATCH",
    path: "/orders/{id}",
    effect: "update",
    parameters: [
      { name: "id", in: "path", required: true, schema: { type: "string" } },
      { name: "If-Match", in: "header", required: true, schema: { type: "string" } },
    ],
    bodySchema: { required: [], properties: { shipping: { type: "object" } } },
  });

  test("mutating the dataset after compose does not change the PATCH undo body", async () => {
    const s = session();
    const stored = { id: "o-42", etag: '"o-42-v1"', shipping: { speed: "standard" } };
    const read = putResult(s, {
      operationId: "GetOrder",
      params: { id: "o-42" },
      data: stored,
      etag: '"o-42-v1"',
    });
    putEntity(s, { type: "order", id: "o-42", data: stored });

    const composed = composeProposal({
      session: s,
      op: NESTED,
      args: { from: { id: read.key }, overrides: { shipping: { speed: "express" } } },
      operations: [NESTED],
      now: () => NOW,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);

    const { fetch, calls } = fakeFetch(() =>
      jsonResponse({ ...stored, shipping: { speed: "express" } }, 200, { etag: '"o-42-v2"' }),
    );
    const executed = await executeProposal({
      session: s,
      proposalId: composed.proposal.id,
      values: {},
      cfg: CFG,
      operations: [NESTED],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(executed.ok).toBe(true);

    stored.shipping.speed = "overnight";

    const undone = await undoProposal({
      session: s,
      proposalId: composed.proposal.id,
      cfg: CFG,
      operations: [NESTED],
      fetchImpl: fetch,
      now: () => NOW + 1_000,
    });
    expect(undone.ok).toBe(true);
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ shipping: { speed: "standard" } });
  });

  test("a PUT undo sends the schema's properties, not the read representation", async () => {
    const s = session();
    const putOrder = op({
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
    const read = putResult(s, {
      operationId: "UpdateOrder",
      params: { id: "o-42" },
      data: { ...ORDER, created_at: "2026-11-07T16:20:00Z" },
      etag: '"o-42-v1"',
    });
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });

    const composed = composeProposal({
      session: s,
      op: putOrder,
      args: { from: { id: read.key }, overrides: { status: "delivered" } },
      operations: [putOrder],
      now: () => NOW,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);
    expect(composed.proposal.undoable).toBe(true);

    const { fetch, calls } = fakeFetch(() =>
      jsonResponse({ ...ORDER, status: "delivered" }, 200, { etag: '"o-42-v2"' }),
    );
    const executed = await executeProposal({
      session: s,
      proposalId: composed.proposal.id,
      values: {},
      cfg: CFG,
      operations: [putOrder],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(executed.ok).toBe(true);

    const undone = await undoProposal({
      session: s,
      proposalId: composed.proposal.id,
      cfg: CFG,
      operations: [putOrder],
      fetchImpl: fetch,
      now: () => NOW + 1_000,
    });
    expect(undone.ok).toBe(true);
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ status: "shipped" });
  });
});

describe("executeProposal: 403 explains an admin-only operation too", () => {
  test("adminOnly with no requires is not answered with the generic sentence", async () => {
    const s = session();
    const guarded = { ...CREATE_REFUND, adminOnly: true };
    putEntity(s, { type: "order", id: "o-42", data: { ...ORDER } });
    const composed = composeProposal({
      session: s,
      op: guarded,
      args: { from: { orderId: "entity:order:o-42" }, overrides: { amount: 1 } },
      operations: [guarded],
      now: () => NOW,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);

    const { fetch } = fakeFetch(() => jsonResponse({}, 403));
    const result = await executeProposal({
      session: s,
      proposalId: composed.proposal.id,
      values: {},
      cfg: CFG,
      operations: [guarded],
      fetchImpl: fetch,
      now: () => NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("insufficient permissions");
    expect(result.message).not.toBe("the target rejected the request (403)");
  });
});
