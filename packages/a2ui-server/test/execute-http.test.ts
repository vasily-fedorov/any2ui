import { describe, expect, test } from "bun:test";
import { createApp, openapiDoc } from "@a2ui/mock-orders";
import type { ApiProfile, ProcessSpec, SessionState } from "@a2ui/shared-protocol";
import type { TargetConfig } from "../src/config";
import { putEntity, putResult } from "../src/dataset/store";
import { classifyOperations } from "../src/openapi/classify";
import { parseOperations } from "../src/openapi/parser";
import type { OperationDescriptor } from "../src/openapi/parser";
import { createServer } from "../src/server";
import type { ServerDeps, TargetBundle } from "../src/server";
import { createSessionStore } from "../src/session/store";
import type { SessionStore } from "../src/session/store";
import type { AbortSignalApi, FetchLike, FetchResponseLike, RequestInitLike } from "../src/runtime";
import { targetRequest } from "../src/target/client";
import { composeProposal } from "../src/write/compose";
import { executeProposal, undoProposal } from "../src/write/execute";

/**
 * The write path against the real in-memory mock, over `app.fetch`.
 *
 * No port and no network: the mock is a Hono app, and a `FetchLike` that forwards
 * into `app.fetch` is the same seam the server uses in production, so the request
 * construction, the ETag round trip and the 422 body all cross a genuine handler.
 */

const MOCK_BASE = "http://mock.test";

/** The mock is a `Hono`, whose `fetch` takes a `Request` and answers a `Response`. */
function mockFetch(app: ReturnType<typeof createApp>): FetchLike {
  return async (url: string, init: RequestInitLike): Promise<FetchResponseLike> => {
    const request = new Request(url, {
      method: init.method ?? "GET",
      ...(init.headers === undefined ? {} : { headers: init.headers }),
      ...(init.body === undefined ? {} : { body: init.body }),
    });
    const response = await app.fetch(request);
    const text = await response.text();
    return {
      status: response.status,
      headers: {
        forEach(callback: (value: string, key: string) => void): void {
          response.headers.forEach((value, key) => callback(value, key));
        },
      },
      text: async () => text,
    };
  };
}

const SIGNALS: AbortSignalApi = { timeout: () => ({ aborted: false }) };

const CFG: TargetConfig = {
  id: "orders",
  title: "Orders & Refunds",
  openapiPath: "/specs/orders.json",
  baseUrl: MOCK_BASE,
  processPaths: [],
  models: { render: "render", plan: "plan" },
  allow: { methods: ["GET", "POST", "PATCH"], paths: ["*"] },
};

const SPEC = openapiDoc();
const ALL_OPERATIONS = parseOperations(JSON.stringify(SPEC), MOCK_BASE);
const { business } = classifyOperations(ALL_OPERATIONS, undefined, CFG.allow);

function operation(id: string): OperationDescriptor {
  const found = business.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`operation ${id} is not in the classified mock spec`);
  return found;
}

const GET_ORDER = operation("GetOrder");
const UPDATE_ORDER = operation("UpdateOrder");
const CREATE_REFUND = operation("CreateRefund");

const PROFILE: ApiProfile = {
  version: 1,
  targetId: "orders",
  specHash: "spec-hash",
  promptVersion: "v1",
  model: "m",
  generatedAt: "2026-01-01T00:00:00.000Z",
  groups: [{ id: "orders", title: "Orders", purpose: "", operationIds: business.map((op) => op.id) }],
  operations: {},
};

const BUNDLE: TargetBundle = { config: CFG, operations: business, profile: PROFILE, processes: [] };

function session(): SessionState {
  return createSessionStore().getOrCreate("s1", "orders");
}

/** One read through the server's own client, stored with the etag a write needs. */
async function readOrder(
  s: SessionState,
  fetchImpl: FetchLike,
  id: string,
): Promise<{ key: string; data: Record<string, unknown> }> {
  const response = await targetRequest(
    CFG,
    GET_ORDER,
    { params: { id } },
    fetchImpl,
    SIGNALS,
  );
  expect(response.status).toBe(200);
  const etag = response.headers["etag"];
  expect(etag).toBeDefined();
  const stored = putResult(
    s,
    {
      operationId: GET_ORDER.id,
      params: { id },
      data: response.json,
      ...(etag === undefined ? {} : { etag }),
    },
    () => 1_700_000_000_000,
  );
  return { key: stored.key, data: response.json as Record<string, unknown> };
}

/**
 * The order as an addressable entity, so a ref can supply `orderId` from the
 * record's own identifier. A read result is keyed by `result:<operation>:<hash>`
 * and has no `orderId` property; the entity ref is the honest source for one.
 */
function storeOrderEntity(s: SessionState, read: { data: Record<string, unknown> }): string {
  putEntity(s, {
    type: "order",
    id: String(read.data["id"]),
    data: read.data,
  });
  return `entity:order:${String(read.data["id"])}`;
}

describe("PATCH against the mock: compose, execute, undo", () => {
  test("the order changes, then returns to its original status with a further-bumped etag", async () => {
    const app = createApp();
    const fetchImpl = mockFetch(app);
    const s = session();

    const read = await readOrder(s, fetchImpl, "o-42");
    expect(read.data["status"]).toBe("delivered");
    expect(read.data["etag"]).toBe('"o-42-v1"');

    const composed = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: { from: { id: read.key }, overrides: { status: "shipped" } },
      operations: business,
      now: () => 1_700_000_000_000,
    });
    expect(composed.ok).toBe(true);
    if (!composed.ok) return;
    s.proposals.set(composed.proposal.id, composed.proposal);
    expect(composed.proposal.headers).toEqual({ "If-Match": '"o-42-v1"' });

    const executed = await executeProposal({
      session: s,
      proposalId: composed.proposal.id,
      values: {},
      cfg: CFG,
      operations: business,
      fetchImpl,
      signalFactory: SIGNALS,
      now: () => 1_700_000_000_000,
    });
    expect(executed.ok).toBe(true);
    if (!executed.ok) return;
    expect(executed.undoAvailable).toBe(true);
    expect((executed.result as Record<string, unknown>)["status"]).toBe("shipped");
    expect((executed.result as Record<string, unknown>)["etag"]).toBe('"o-42-v2"');

    const afterExecute = await targetRequest(CFG, GET_ORDER, { params: { id: "o-42" } }, fetchImpl, SIGNALS);
    expect((afterExecute.json as Record<string, unknown>)["status"]).toBe("shipped");

    const undone = await undoProposal({
      session: s,
      proposalId: composed.proposal.id,
      cfg: CFG,
      operations: business,
      fetchImpl,
      signalFactory: SIGNALS,
      now: () => 1_700_000_000_000 + 5_000,
    });
    expect(undone.ok).toBe(true);
    expect(undone.message).toContain("undone");

    const restored = await targetRequest(CFG, GET_ORDER, { params: { id: "o-42" } }, fetchImpl, SIGNALS);
    expect((restored.json as Record<string, unknown>)["status"]).toBe("delivered");
    expect((restored.json as Record<string, unknown>)["etag"]).toBe('"o-42-v3"');
    expect(restored.headers["etag"]).toBe('"o-42-v3"');
  });

  test("the read dataset this write invalidates is gone after execution", async () => {
    const app = createApp();
    const fetchImpl = mockFetch(app);
    const s = session();
    const read = await readOrder(s, fetchImpl, "o-42");

    const composed = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: { from: { id: read.key }, overrides: { status: "shipped" } },
      operations: business,
      now: () => 1,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);
    expect(composed.proposal.invalidate).toContain(read.key);

    await executeProposal({
      session: s,
      proposalId: composed.proposal.id,
      values: {},
      cfg: CFG,
      operations: business,
      fetchImpl,
      signalFactory: SIGNALS,
      now: () => 1,
    });
    expect(s.datasets.has(read.key)).toBe(false);
  });
});

describe("CreateRefund against a pending order", () => {
  test("the mock's exact 422 message arrives as fieldErrors", async () => {
    const app = createApp();
    const fetchImpl = mockFetch(app);
    const s = session();
    const read = await readOrder(s, fetchImpl, "o-pending");
    const orderKey = storeOrderEntity(s, read);

    const composed = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: {
        from: { orderId: orderKey, currency: read.key },
        overrides: { amount: 100, reason: "damaged" },
      },
      operations: business,
      now: () => 1,
    });
    expect(composed.ok).toBe(true);
    if (!composed.ok) return;
    s.proposals.set(composed.proposal.id, composed.proposal);
    expect(composed.proposal.undoable).toBe(false);

    const executed = await executeProposal({
      session: s,
      proposalId: composed.proposal.id,
      values: {},
      cfg: CFG,
      operations: business,
      fetchImpl,
      signalFactory: SIGNALS,
      now: () => 1,
    });

    expect(executed.ok).toBe(false);
    if (executed.ok) return;
    expect(executed.kind).toBe("validation");
    expect(executed.fieldErrors).toEqual([
      { field: "orderId", message: "Refund allowed only for delivered orders" },
    ]);
    expect(composed.proposal.execution).toBeUndefined();
  });
});

describe("CreateRefund against a delivered order: the mock-side request body", () => {
  test("POST /refunds carries orderId, currency and customer_id from the read dataset", async () => {
    // The request body is captured with a recording FetchLike wrapped around
    // app.fetch (the same seam production uses), so the assertion is about what
    // the mock actually received, not a hand-built expectation.
    const app = createApp();
    const inner = mockFetch(app);
    const captured: { url: string; method?: string; body?: string }[] = [];
    const recording: FetchLike = async (url, init) => {
      if ((init.method ?? "GET").toUpperCase() === "POST" && url.endsWith("/refunds")) {
        captured.push({
          url,
          ...(init.method === undefined ? {} : { method: init.method }),
          ...(init.body === undefined ? {} : { body: init.body }),
        });
      }
      return inner(url, init);
    };
    const sessions = createSessionStore();
    const s = sessions.getOrCreate("s1", "orders");
    const read = await readOrder(s, recording, "o-42");

    const composed = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: {
        from: { orderId: read.key, currency: read.key, customer_id: read.key },
        userFields: ["reason"],
      },
      operations: business,
      now: () => 1_700_000_000_000,
    });
    expect(composed.ok).toBe(true);
    if (!composed.ok) return;
    s.proposals.set(composed.proposal.id, composed.proposal);
    expect(composed.proposal.undoable).toBe(false);
    expect(composed.proposal.userFields).toEqual(["amount", "reason"]);
    expect(composed.proposal.body).toEqual({
      orderId: "o-42",
      currency: "USD",
      customer_id: "c-1004",
    });

    const server = createServer(deps(sessions, recording));
    const res = await server.request(
      "/api/execute",
      post({
        sessionId: "s1",
        proposalId: composed.proposal.id,
        values: { amount: 500, reason: "damaged" },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["ok"]).toBe(true);
    expect(body["undoAvailable"]).toBe(false);

    expect(captured).toHaveLength(1);
    const sent = JSON.parse(captured[0]!.body ?? "null") as Record<string, unknown>;
    expect(sent["orderId"]).toBe("o-42");
    expect(sent["currency"]).toBe("USD");
    expect(sent["customer_id"]).toBe("c-1004");
    expect(sent["amount"]).toBe(500);
    expect(sent["reason"]).toBe("damaged");
  });
});

function deps(
  sessions: SessionStore,
  fetchImpl: FetchLike,
  overrides: Partial<ServerDeps> = {},
): ServerDeps {
  return {
    target: () => BUNDLE,
    sessions,
    fetchImpl,
    now: () => 1_700_000_000_000,
    defaultTargetId: "orders",
    metricSink: () => {},
    ...overrides,
  };
}

function post(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

describe("POST /api/execute", () => {
  let sharedSessions: SessionStore;
  let sharedFetch: FetchLike;

  async function withProposal(): Promise<{
    app: ReturnType<typeof createServer>;
    sessions: SessionStore;
    proposalId: string;
  }> {
    const sessions = createSessionStore();
    const s = sessions.getOrCreate("s1", "orders");
    const fetchImpl = mockFetch(createApp());
    sharedSessions = sessions;
    sharedFetch = fetchImpl;
    const read = await readOrder(s, fetchImpl, "o-42");
    const composed = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: { from: { id: read.key }, overrides: { status: "shipped" } },
      operations: business,
      now: () => 1_700_000_000_000,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);
    const app = createServer(deps(sessions, fetchImpl));
    return { app, sessions, proposalId: composed.proposal.id };
  }

  test("a success answers 200 with the result and undoAvailable", async () => {
    const { app, proposalId } = await withProposal();
    const res = await app.request("/api/execute", post({ sessionId: "s1", proposalId, values: {} }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["ok"]).toBe(true);
    expect(body["undoAvailable"]).toBe(true);
    expect((body["result"] as Record<string, unknown>)["status"]).toBe("shipped");
  });

  test("a validation failure with fieldErrors is 422", async () => {
    const sessions = createSessionStore();
    const s = sessions.getOrCreate("s1", "orders");
    const fetchImpl = mockFetch(createApp());
    const read = await readOrder(s, fetchImpl, "o-pending");
    const orderKey = storeOrderEntity(s, read);
    const composed = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: {
        from: { orderId: orderKey, currency: read.key },
        overrides: { amount: 100 },
      },
      operations: business,
      now: () => 1_700_000_000_000,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);
    const app = createServer(deps(sessions, fetchImpl));

    const res = await app.request(
      "/api/execute",
      post({ sessionId: "s1", proposalId: composed.proposal.id, values: {} }),
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["error"]).toEqual(expect.any(String));
    expect(body["fieldErrors"]).toEqual([
      { field: "orderId", message: "Refund allowed only for delivered orders" },
    ]);
  });

  test("a validation failure without fieldErrors is 400", async () => {
    const { app, proposalId } = await withProposal();
    const res = await app.request(
      "/api/execute",
      post({ sessionId: "s1", proposalId, values: { currency: "EUR" } }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(String(body["error"])).toContain("currency");
  });

  test("an expired proposal is 409", async () => {
    const { app, proposalId } = await withProposal();
    const lateServer = createServer(
      deps(sharedSessions, sharedFetch, { now: () => 1_700_000_000_000 + 11 * 60 * 1000 }),
    );
    expect(app).toBeDefined();
    const res = await lateServer.request(
      "/api/execute",
      post({ sessionId: "s1", proposalId, values: {} }),
    );
    expect(res.status).toBe(409);
  });

  test("a target error is 502", async () => {
    const sessions = createSessionStore();
    const s = sessions.getOrCreate("s1", "orders");
    const fetchImpl = mockFetch(createApp());
    const read = await readOrder(s, fetchImpl, "o-42");
    const composed = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: { from: { id: read.key }, overrides: { status: "shipped" } },
      operations: business,
      now: () => 1_700_000_000_000,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);

    const failing: FetchLike = async () => ({
      status: 500,
      headers: { forEach: () => {} },
      text: async () => JSON.stringify({ error: "boom" }),
    });
    const app = createServer(deps(sessions, failing));
    const res = await app.request(
      "/api/execute",
      post({ sessionId: "s1", proposalId: composed.proposal.id, values: {} }),
    );
    expect(res.status).toBe(502);
  });

  test("an unknown session is 400 naming it", async () => {
    const { app, proposalId } = await withProposal();
    const res = await app.request("/api/execute", post({ sessionId: "nope", proposalId, values: {} }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(String(body["error"])).toContain("nope");
  });

  test("a body carrying targetId is rejected", async () => {
    const { app, proposalId } = await withProposal();
    const res = await app.request(
      "/api/execute",
      post({ sessionId: "s1", proposalId, values: {}, targetId: "petstore" }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(String(body["error"])).toContain("targetId");
  });

  test("a non-object values field is rejected", async () => {
    const { app, proposalId } = await withProposal();
    const res = await app.request(
      "/api/execute",
      post({ sessionId: "s1", proposalId, values: "many" }),
    );
    expect(res.status).toBe(400);
  });
});

describe("POST /api/execute/:proposalId/undo", () => {
  test("a successful undo answers 200 with the message", async () => {
    const sessions = createSessionStore();
    const s = sessions.getOrCreate("s1", "orders");
    const fetchImpl = mockFetch(createApp());
    const read = await readOrder(s, fetchImpl, "o-42");
    const composed = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: { from: { id: read.key }, overrides: { status: "shipped" } },
      operations: business,
      now: () => 1_700_000_000_000,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);

    const app = createServer(deps(sessions, fetchImpl));
    const executed = await app.request(
      "/api/execute",
      post({ sessionId: "s1", proposalId: composed.proposal.id, values: {} }),
    );
    expect(executed.status).toBe(200);

    const undone = await app.request(
      `/api/execute/${composed.proposal.id}/undo`,
      post({ sessionId: "s1" }),
    );
    expect(undone.status).toBe(200);
    const body = (await undone.json()) as Record<string, unknown>;
    expect(body["ok"]).toBe(true);
    expect(String(body["message"])).toContain("undone");
  });

  test("a refused undo is 409 carrying the reason", async () => {
    const sessions = createSessionStore();
    const s = sessions.getOrCreate("s1", "orders");
    const fetchImpl = mockFetch(createApp());
    const read = await readOrder(s, fetchImpl, "o-42");
    const composed = composeProposal({
      session: s,
      op: UPDATE_ORDER,
      args: { from: { id: read.key }, overrides: { status: "shipped" } },
      operations: business,
      now: () => 1_700_000_000_000,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);

    // The first server let the execute through; the second runs the undo past the
    // window, which is the honest refusal the route must report as 409.
    const executeApp = createServer(deps(sessions, fetchImpl));
    await executeApp.request(
      "/api/execute",
      post({ sessionId: "s1", proposalId: composed.proposal.id, values: {} }),
    );
    const lateApp = createServer(
      deps(sessions, fetchImpl, { now: () => 1_700_000_000_000 + 60_000 }),
    );
    const undone = await lateApp.request(
      `/api/execute/${composed.proposal.id}/undo`,
      post({ sessionId: "s1" }),
    );
    expect(undone.status).toBe(409);
    const body = (await undone.json()) as Record<string, unknown>;
    expect(body["ok"]).toBe(false);
    expect(String(body["error"])).toContain("15 second");
  });

  test("a body carrying targetId is rejected", async () => {
    const sessions = createSessionStore();
    sessions.getOrCreate("s1", "orders");
    const app = createServer(deps(sessions, mockFetch(createApp())));
    const res = await app.request(
      "/api/execute/p-x/undo",
      post({ sessionId: "s1", targetId: "petstore" }),
    );
    expect(res.status).toBe(400);
  });

  test("an id this session never composed is 404, not a conflict", async () => {
    const sessions = createSessionStore();
    sessions.getOrCreate("s1", "orders");
    const app = createServer(deps(sessions, mockFetch(createApp())));
    const res = await app.request("/api/execute/p-never/undo", post({ sessionId: "s1" }));
    expect(res.status).toBe(404);
    expect(String(((await res.json()) as Record<string, unknown>)["error"])).toContain("p-never");
  });

  test("a body proposalId that disagrees with the path is refused, not silently outranked", async () => {
    const sessions = createSessionStore();
    sessions.getOrCreate("s1", "orders");
    const app = createServer(deps(sessions, mockFetch(createApp())));
    const res = await app.request(
      "/api/execute/p-path/undo",
      post({ sessionId: "s1", proposalId: "p-body" }),
    );
    expect(res.status).toBe(400);
    const error = String(((await res.json()) as Record<string, unknown>)["error"]);
    expect(error).toContain("p-body");
    expect(error).toContain("p-path");
  });

  test("values are refused: the compensation body is the recorded diff", async () => {
    const sessions = createSessionStore();
    sessions.getOrCreate("s1", "orders");
    const app = createServer(deps(sessions, mockFetch(createApp())));
    const res = await app.request(
      "/api/execute/p-x/undo",
      post({ sessionId: "s1", values: { status: "shipped" } }),
    );
    expect(res.status).toBe(400);
    expect(String(((await res.json()) as Record<string, unknown>)["error"])).toContain("values");
  });
});

describe("execute marks process progress", () => {
  /**
   * A refund process whose last step is the write itself: composing a proposal
   * must not tick it, and the confirmed execute must.
   */
  const process: ProcessSpec = {
    id: "refunds",
    title: "Возврат заказа",
    steps: [
      { title: "Найти заказ", doneWhen: { operationId: "GetOrder" } },
      {
        title: "Оформить возврат",
        doneWhen: { operationId: "CreateRefund", resultPredicate: "result.status === 'succeeded'" },
      },
    ],
    rules: ["Возврат возможен только для доставленных заказов"],
    toolAffinity: ["GetOrder", "CreateRefund"],
    warnings: [],
  };

  function depsWithProcess(
    sessions: SessionStore,
    fetchImpl: FetchLike,
  ): ServerDeps {
    return {
      target: () => ({ ...BUNDLE, processes: [process] }),
      sessions,
      fetchImpl,
      now: () => 1_700_000_000_000,
      defaultTargetId: "orders",
      metricSink: () => {},
    };
  }

  async function composeRefund(sessions: SessionStore, fetchImpl: FetchLike): Promise<string> {
    const s = sessions.getOrCreate("s1", "orders");
    const read = await readOrder(s, fetchImpl, "o-delivered");
    const orderKey = storeOrderEntity(s, read);
    const composed = composeProposal({
      session: s,
      op: CREATE_REFUND,
      args: {
        from: { orderId: orderKey, currency: read.key },
        overrides: { amount: 25, reason: "too small" },
      },
      operations: business,
      now: () => 1_700_000_000_000,
    });
    if (!composed.ok) throw new Error(composed.error);
    s.proposals.set(composed.proposal.id, composed.proposal);
    return composed.proposal.id;
  }

  test("a successful execute ticks the write step", async () => {
    const sessions = createSessionStore();
    const fetchImpl = mockFetch(createApp());
    const proposalId = await composeRefund(sessions, fetchImpl);
    const session = sessions.getOrCreate("s1", "orders");

    // Composing froze a proposal and marked nothing: no step is closed by a
    // proposal that has not been sent.
    expect(session.processProgress["refunds"]).toBeUndefined();

    const app = createServer(depsWithProcess(sessions, fetchImpl));
    const ok = await app.request("/api/execute", post({ sessionId: "s1", proposalId, values: {} }));
    expect(ok.status).toBe(200);
    const state = session.processProgress["refunds"]!;
    expect(state.map((entry) => entry.title)).toEqual(["Найти заказ", "Оформить возврат"]);
    expect(state[0]!.done).toBe(false);
    expect(state[1]!.done).toBe(true);
  });

  test("a refused execute leaves the write step false and does not spend the proposal", async () => {
    const sessions = createSessionStore();
    const fetchImpl = mockFetch(createApp());
    const proposalId = await composeRefund(sessions, fetchImpl);
    const session = sessions.getOrCreate("s1", "orders");
    const app = createServer(depsWithProcess(sessions, fetchImpl));

    // A malformed value is refused before any target call, so nothing ran and no
    // box may close (the proposal must still be executable afterwards).
    const res = await app.request(
      "/api/execute",
      post({ sessionId: "s1", proposalId, values: { amount: -5 } }),
    );
    expect(res.status).toBe(400);
    // Nothing ran, so either no entry exists yet or every box is still false.
    const refusedState = session.processProgress["refunds"] ?? [];
    expect(refusedState.every((entry) => entry.done === false)).toBe(true);

    const retry = await app.request("/api/execute", post({ sessionId: "s1", proposalId, values: {} }));
    expect(retry.status).toBe(200);
    expect(session.processProgress["refunds"]!.at(-1)!.done).toBe(true);
  });
});
