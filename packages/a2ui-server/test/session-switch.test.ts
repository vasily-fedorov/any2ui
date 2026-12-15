import { describe, expect, test } from "bun:test";
import type { ApiProfile, ProcessSpec, Proposal, SessionState } from "@a2ui/shared-protocol";
import type { TargetConfig } from "../src/config";
import type { OperationDescriptor } from "../src/openapi/parser";
import type { FetchLike, FetchResponseLike } from "../src/runtime";
import type { LlmEvent, LlmRequest, LlmStream } from "../src/orchestrator/chat";
import { RENDER_LAYOUT_TOOL } from "../src/orchestrator/chat";
import { createServer } from "../src/server";
import type { ServerDeps, TargetBundle } from "../src/server";
import { createSessionStore } from "../src/session/store";
import type { SessionStore } from "../src/session/store";
import { putResult } from "../src/dataset/store";
import type { ServerUIMessage } from "../src/http/stream";

/**
 * `POST /api/session/config` is the only way a session changes target.
 *
 * Every test here drives the real app through `app.request`, so what is pinned
 * is the HTTP contract the client sees: status, the named reason, and the
 * session-payload shape shared with `GET /api/session`. The resets are asserted
 * on the in-memory session the route mutates, because "the old table's ref no
 * longer resolves" is the actual danger a switch has to remove.
 */

const PET_CONFIG: TargetConfig = {
  id: "petstore",
  title: "Petstore",
  openapiPath: "/specs/petstore.yaml",
  baseUrl: "http://target.test/api/v3",
  processPaths: [],
  models: { render: "render-model", plan: "plan-model" },
  allow: { methods: ["GET"], paths: ["*"] },
};

/** Declares a health path, so a probe against it is distinguishable from petstore's. */
const ORDERS_CONFIG: TargetConfig = {
  id: "orders",
  title: "Orders & Refunds",
  openapiPath: "/specs/orders.json",
  baseUrl: "http://target.test:8090",
  processPaths: [],
  healthPath: "/health",
  models: { render: "render-model", plan: "plan-model" },
  allow: { methods: ["GET"], paths: ["*"] },
};

const GET_PETS: OperationDescriptor = {
  id: "GetPets",
  method: "GET",
  path: "/pet/findByStatus",
  summary: "",
  description: "",
  parameters: [{ name: "status", in: "query", required: false, schema: { type: "string" } }],
  effect: "read",
  adminOnly: false,
  requires: [],
  descriptionForLlm: "Find pets by status",
};

const PROFILE: ApiProfile = {
  version: 1,
  targetId: "petstore",
  specHash: "spec-hash",
  promptVersion: "v1",
  model: "m",
  generatedAt: "2026-01-01T00:00:00.000Z",
  groups: [{ id: "pets", title: "Pets", purpose: "", operationIds: ["GetPets"] }],
  operations: {},
};

/** One compiled process, so the session adopts a goal and the rail has steps. */
const PET_FLOW: ProcessSpec = {
  id: "petstore-flow",
  title: "Find and list pets",
  steps: [
    { title: "Find pets", doneWhen: { operationId: "GetPets" } },
    { title: "Render the table", doneWhen: { operationId: RENDER_LAYOUT_TOOL } },
  ],
  rules: [],
  toolAffinity: ["GetPets"],
  warnings: [],
};

const PET_BUNDLE: TargetBundle = {
  config: PET_CONFIG,
  operations: [GET_PETS],
  profile: PROFILE,
  processes: [PET_FLOW],
};

/**
 * The orders target has no profile and no compiled processes: the switch test
 * wants a target whose own pill list is empty, so an adopted goal cannot be
 * mistaken for the old target's goal surviving.
 */
const ORDERS_BUNDLE: TargetBundle = {
  config: ORDERS_CONFIG,
  operations: [],
  profile: undefined,
  processes: [],
};

/** The dataset key a no-params `GetPets` call produces, computed without a turn. */
function petDatasetKey(): string {
  return putResult(createSessionStore().getOrCreate("key-check", "petstore"), {
    operationId: "GetPets",
    data: [],
  }).key;
}

function basicTable(datasetKey: string, columns: string[] = ["id", "name"]): Record<string, unknown> {
  return {
    components: [
      { id: "root", component: "Column", children: ["rows"] },
      { id: "rows", component: "List", children: { componentId: "row", path: `/datasets/${datasetKey}/rows` } },
      { id: "row", component: "Row", children: columns.map((_, index) => `c${index}`) },
      ...columns.map((field, index) => ({
        id: `c${index}`,
        component: "Text",
        text: { "@path": field },
      })),
    ],
  };
}

const LAYOUT: Record<string, unknown> = basicTable(petDatasetKey(), ["id"]);

function layoutFor(key: string): Record<string, unknown> {
  return basicTable(key, ["id"]);
}

const USAGE = { promptTokens: 100, completionTokens: 10, cacheHitTokens: 80 };

/** A stream answering each step with a fixed script and recording the requests. */
function llmWithSteps(steps: readonly (readonly LlmEvent[])[]): {
  llm: LlmStream;
  requests: LlmRequest[];
} {
  const requests: LlmRequest[] = [];
  let index = 0;
  return {
    requests,
    llm: {
      async *stream(req: LlmRequest): AsyncGenerator<LlmEvent, void, void> {
        requests.push(req);
        const script = steps[Math.min(index, steps.length - 1)] ?? [];
        index += 1;
        for (const event of script) yield event;
      },
    },
  };
}

/** Read `GetPets`, then render the bound table. */
function readThenRender(): readonly (readonly LlmEvent[])[] {
  return [
    [
      { type: "tool-call", id: "c1", name: "GetPets", args: {} },
      { type: "finish", usage: USAGE },
    ],
    [
      { type: "text", text: "Two pets." },
      { type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: LAYOUT },
      { type: "finish", usage: USAGE },
    ],
  ];
}

/** Renders a layout that names a dataset key from another target, twice. */
function danglingLayout(key: string): readonly (readonly LlmEvent[])[] {
  const layout = layoutFor(key);
  return [
    [
      { type: "tool-call", id: "c1", name: RENDER_LAYOUT_TOOL, args: layout },
      { type: "finish", usage: USAGE },
    ],
    [
      { type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: layout },
      { type: "finish", usage: USAGE },
    ],
  ];
}

/**
 * A target server that answers the orders health path with a version and the
 * petstore read with rows. Every URL is recorded, which is how a test proves a
 * switch probed the new target instead of reusing the old snapshot.
 */
function probeFetch(): { fetch: FetchLike; urls: string[] } {
  const urls: string[] = [];
  const fetch: FetchLike = async (url: string): Promise<FetchResponseLike> => {
    urls.push(url);
    if (url.endsWith("/health")) {
      return {
        status: 200,
        headers: { forEach: () => {} },
        text: async () => JSON.stringify({ version: "9.9.9" }),
      };
    }
    if (url.includes("/pet/findByStatus")) {
      return {
        status: 200,
        headers: { forEach: () => {} },
        text: async () => JSON.stringify([{ id: 1, name: "doggie" }]),
      };
    }
    return { status: 404, headers: { forEach: () => {} }, text: async () => "{}" };
  };
  return { fetch, urls };
}

function proposal(): Proposal {
  return {
    id: "p1",
    operationId: "CreatePet",
    method: "POST",
    path: "/pet",
    params: {},
    body: { name: "rex" },
    headers: {},
    diff: [],
    requires: [],
    undo: null,
    userFields: [],
    invalidate: [],
    undoable: false,
    createdAt: "1970-01-01T00:00:00.000Z",
    expiresAt: "1970-01-01T00:05:00.000Z",
  };
}

interface Harness {
  app: ReturnType<typeof createServer>;
  sessions: SessionStore;
  session: SessionState;
  urls: string[];
  metrics: string[];
  oldKey: string;
}

/**
 * A session already holding what a switch must clear: one dataset under
 * petstore, a proposal, a pinned row, an adopted goal, recorded step progress and
 * three turns. Every field the reset touches is populated here, because a reset
 * assertion over an already-empty field proves nothing.
 */
function harness(overrides: Partial<ServerDeps> = {}, activeGoal: string | null = "pets"): Harness {
  const probe = probeFetch();
  const sessions = createSessionStore();
  const session = sessions.getOrCreate("s1", "petstore");
  const stored = putResult(session, { operationId: "GetPets", data: [{ id: 1 }] });
  session.turns = 3;
  session.activeGoal = activeGoal;
  session.screenContext.selectedRef = "entity:pet:1";
  session.proposals.set("p1", proposal());
  // Seeded because the switch must clear it: leaving it at `createSession`'s `{}`
  // would make the reset assertion below hold no matter what the reset does.
  session.processProgress = { petstore: [{ title: "Find pets", done: true }] };
  const metrics: string[] = [];
  const app = createServer({
    target: (targetId) => {
      if (targetId === "petstore") return PET_BUNDLE;
      if (targetId === "orders") return ORDERS_BUNDLE;
      throw new Error(`unknown target: ${targetId}`);
    },
    targets: () => ["orders", "petstore"],
    sessions,
    fetchImpl: probe.fetch,
    now: () => 0,
    defaultTargetId: "petstore",
    metricSink: (line) => metrics.push(line),
    ...overrides,
  });
  return { app, sessions, session, urls: probe.urls, metrics, oldKey: stored.key };
}

async function switchTo(
  app: Harness["app"],
  targetId: unknown,
  sessionId: unknown = "s1",
): Promise<Response> {
  return app.request("/api/session/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, targetId }),
  });
}

/** The UI chunks an SSE body carries, read back through the same protocol. */
async function sseChunks(response: Response): Promise<Record<string, unknown>[]> {
  const text = await response.text();
  const chunks: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice("data: ".length).trim();
    if (payload === "[DONE]" || payload.length === 0) continue;
    chunks.push(JSON.parse(payload) as Record<string, unknown>);
  }
  return chunks;
}

function userMessage(text: string): ServerUIMessage {
  return { id: "m1", role: "user", parts: [{ type: "text", text }] };
}

async function chat(app: Harness["app"], sessionId = "s1"): Promise<Record<string, unknown>[]> {
  return sseChunks(
    await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, messages: [userMessage("show pets")] }),
    }),
  );
}

describe("POST /api/session/config body validation", () => {
  test("a malformed body is a 400 naming the JSON shape", async () => {
    const { app } = harness({ llm: () => llmWithSteps([]).llm });
    const res = await app.request("/api/session/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(String(body["error"])).toContain("JSON");
  });

  test("a missing sessionId and a missing targetId each name the field", async () => {
    const { app } = harness({ llm: () => llmWithSteps([]).llm });
    const noSession = await app.request("/api/session/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetId: "orders" }),
    });
    expect(noSession.status).toBe(400);
    expect(String(((await noSession.json()) as Record<string, unknown>)["error"])).toContain(
      "sessionId",
    );

    const noTarget = await app.request("/api/session/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s1" }),
    });
    expect(noTarget.status).toBe(400);
    expect(String(((await noTarget.json()) as Record<string, unknown>)["error"])).toContain(
      "targetId",
    );
  });

  test("an empty sessionId names the field instead of falling through to unknown", async () => {
    const { app } = harness({ llm: () => llmWithSteps([]).llm });
    const res = await switchTo(app, "orders", "");
    expect(res.status).toBe(400);
    // `/api/chat` says the same thing for the same body; two doors, one message.
    expect(String(((await res.json()) as Record<string, unknown>)["error"])).toContain(
      '"sessionId" must be a non-empty string',
    );
  });

  test("a non-string targetId is a 400, not a lookup", async () => {
    const { app } = harness({ llm: () => llmWithSteps([]).llm });
    const res = await switchTo(app, 7);
    expect(res.status).toBe(400);
    expect(String(((await res.json()) as Record<string, unknown>)["error"])).toContain("targetId");
  });

  test("an unknown session cannot be opened by a switch", async () => {
    const { app } = harness({ llm: () => llmWithSteps([]).llm });
    const res = await app.request("/api/session/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "fresh", targetId: "orders" }),
    });
    expect(res.status).toBe(400);
    expect(String(((await res.json()) as Record<string, unknown>)["error"])).toContain(
      "unknown session",
    );
  });
});

describe("POST /api/session/config allowlist", () => {
  test("an id outside the allowlist is a 400 naming the allowed ids", async () => {
    const { app } = harness({ llm: () => llmWithSteps([]).llm });
    const res = await switchTo(app, "evil");
    expect(res.status).toBe(400);
    const error = String(((await res.json()) as Record<string, unknown>)["error"]);
    expect(error).toContain("evil");
    expect(error).toContain("orders");
    expect(error).toContain("petstore");
  });

  test("a path-like id is refused by the allowlist, never resolved", async () => {
    const { app, sessions } = harness({ llm: () => llmWithSteps([]).llm });
    const res = await switchTo(app, "../../etc/passwd");
    expect(res.status).toBe(400);
    expect(String(((await res.json()) as Record<string, unknown>)["error"])).toContain(
      "../../etc/passwd",
    );
    // Nothing was retargeted: the path was never handed to the loader.
    expect(sessions.get("s1")?.targetId).toBe("petstore");
  });

  test("an allowed target whose spec cannot load is a 404", async () => {
    const { app, sessions, session, oldKey } = harness({
      llm: () => llmWithSteps([]).llm,
      target: (targetId) => {
        if (targetId === "orders") throw new Error("orders.json: file not found");
        return PET_BUNDLE;
      },
    });
    const res = await switchTo(app, "orders");
    expect(res.status).toBe(404);
    expect(String(((await res.json()) as Record<string, unknown>)["error"])).toContain(
      "file not found",
    );
    // The load happens before the reset precisely so a target that cannot load
    // leaves the session intact: moving the reset above the load would silently
    // discard the petstore datasets on a request that answers 404.
    expect(sessions.get("s1")).toBe(session);
    expect(session.targetId).toBe("petstore");
    expect(session.datasets.has(oldKey)).toBe(true);
    expect(session.turns).toBe(3);
  });
});

describe("POST /api/session/config reset semantics", () => {
  test("a real switch clears every target-specific field and keeps the session id", async () => {
    const probe = harness({ llm: () => llmWithSteps([]).llm });
    const res = await switchTo(probe.app, "orders");
    expect(res.status).toBe(200);
    const payload = (await res.json()) as Record<string, unknown>;
    expect(payload["sessionId"]).toBe("s1");
    expect(payload["targetId"]).toBe("orders");
    expect(payload["title"]).toBe("Orders & Refunds");
    expect(payload["datasets"]).toEqual([]);

    // The same object, mutated in place: `getOrCreate` would have minted a new
    // one only for an unknown id, and the client still holds this id.
    const session = probe.sessions.get("s1");
    expect(session).toBe(probe.session);
    expect(session?.targetId).toBe("orders");
    expect(session?.datasets.size).toBe(0);
    expect(session?.proposals.size).toBe(0);
    expect(session?.processProgress).toEqual({});
    expect(session?.screenContext.selectedRef).toBeNull();
    expect(session?.activeGoal).toBeNull();
    expect(session?.turns).toBe(0);
  });

  test("a real switch re-probes health against the new target", async () => {
    const probe = harness({ llm: () => llmWithSteps([]).llm });
    const before = probe.urls.length;
    const res = await switchTo(probe.app, "orders");
    expect(res.status).toBe(200);

    const probesAfter = probe.urls.slice(before);
    expect(probesAfter).toContain("http://target.test:8090/health");
    const payload = (await res.json()) as Record<string, unknown>;
    const health = payload["health"] as Record<string, unknown>;
    const data = health["data"] as Record<string, unknown>;
    expect(health["type"]).toBe("data-health");
    expect(data["status"]).toBe("ok");
    expect(data["version"]).toBe("9.9.9");
    expect(probe.session.health.version).toBe("9.9.9");
  });

  test("a same-target switch is a no-op that still answers the full payload", async () => {
    const probe = harness({ llm: () => llmWithSteps([]).llm });
    const res = await switchTo(probe.app, "petstore");
    expect(res.status).toBe(200);
    const payload = (await res.json()) as Record<string, unknown>;

    expect(payload["sessionId"]).toBe("s1");
    expect(payload["targetId"]).toBe("petstore");
    expect(payload["title"]).toBe("Petstore");
    const datasets = payload["datasets"] as Array<Record<string, unknown>>;
    expect(datasets.map((entry) => entry["key"])).toEqual([probe.oldKey]);
    const goals = payload["goals"] as Record<string, unknown>;
    expect(Array.isArray(goals["goals"])).toBe(true);
    expect(Array.isArray(goals["steps"])).toBe(true);
    expect(payload["health"]).toBeDefined();

    // A reload must not clear the table or the conversation it belongs to.
    expect(probe.session.datasets.has(probe.oldKey)).toBe(true);
    expect(probe.session.turns).toBe(3);
    expect(probe.session.screenContext.selectedRef).toBe("entity:pet:1");
  });

  test("a goal from the old target cannot be referenced after a switch", async () => {
    const probe = harness({ llm: () => llmWithSteps([]).llm });
    expect(probe.session.activeGoal).toBe("pets");

    const switched = await switchTo(probe.app, "orders");
    expect(switched.status).toBe(200);
    expect(probe.session.datasets.has(probe.oldKey)).toBe(false);

    const session = (await (await probe.app.request("/api/session?sessionId=s1")).json()) as Record<
      string,
      unknown
    >;
    expect(session["datasets"]).toEqual([]);

    // A layout naming the old key must not render: the ref is gone, so the
    // server refuses it instead of drawing a table bound to nothing.
    const steps = llmWithSteps(danglingLayout(probe.oldKey));
    const app = createServer({
      target: (targetId) => (targetId === "orders" ? ORDERS_BUNDLE : PET_BUNDLE),
      targets: () => ["orders", "petstore"],
      sessions: probe.sessions,
      fetchImpl: (url, init) => probeFetch().fetch(url, init),
      now: () => 0,
      defaultTargetId: "petstore",
      llm: () => steps.llm,
      metricSink: (line) => probe.metrics.push(line),
    });
    const chunks = await chat(app);
    expect(chunks.some((chunk) => chunk["type"] === "data-surface")).toBe(false);
    const metric = JSON.parse(probe.metrics.at(-1) ?? "{}") as Record<string, unknown>;
    expect(metric["renderMode"]).toBe("text");
    expect(metric["targetId"]).toBe("orders");
  });
});

describe("GET /api/session goals payload", () => {
  test("the session read carries the same goals object the stream emits", async () => {
    const steps = llmWithSteps(readThenRender());
    const probe = harness({ llm: () => steps.llm }, null);
    const chunks = await chat(probe.app);
    const part = chunks.find((chunk) => chunk["type"] === "data-goals");
    expect(part).toBeDefined();
    const streamed = part?.["data"] as Record<string, unknown>;
    expect(streamed["activeGoal"]).toBe("petstore-flow");

    const res = await probe.app.request("/api/session?sessionId=s1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["goals"]).toEqual(streamed);

    const rail = body["goals"] as Record<string, unknown>;
    expect(Object.keys(rail).sort()).toEqual(["activeGoal", "goals", "steps"]);
    const stepList = rail["steps"] as Array<Record<string, unknown>>;
    expect(stepList.map((step) => step["title"])).toEqual(["Find pets", "Render the table"]);
    // The turn's successful GetPets call closed the first box, and the reload
    // must show that rather than a fresh unchecked rail.
    expect(stepList.map((step) => step["done"])).toEqual([true, false]);
    const pills = rail["goals"] as Array<Record<string, unknown>>;
    expect(pills.map((pill) => pill["id"])).toContain("petstore-flow");
  });

  test("a switch answers the same payload type as the read", async () => {
    const probe = harness({ llm: () => llmWithSteps([]).llm });
    const read = (await (
      await probe.app.request("/api/session?sessionId=s1")
    ).json()) as Record<string, unknown>;
    const switched = (await (await switchTo(probe.app, "petstore")).json()) as Record<
      string,
      unknown
    >;
    expect(Object.keys(switched).sort()).toEqual(Object.keys(read).sort());
    expect(switched["goals"]).toEqual(read["goals"]);
    expect(switched["datasets"]).toEqual(read["datasets"]);
  });
});

describe("the chat route keeps its own target rule", () => {
  test("a chat body naming a targetId is still a 400", async () => {
    const { app } = harness({ llm: () => llmWithSteps([]).llm });
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s1", targetId: "orders", messages: [] }),
    });
    expect(res.status).toBe(400);
    expect(String(((await res.json()) as Record<string, unknown>)["error"])).toContain(
      "session-config endpoint",
    );
  });
});
