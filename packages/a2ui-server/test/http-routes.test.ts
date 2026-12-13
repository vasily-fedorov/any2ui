import { describe, expect, test } from "bun:test";
import type { ApiProfile } from "@a2ui/shared-protocol";
import type { TargetConfig } from "../src/config";
import { actionOf, actionToTurn, createServer, toUiChunks } from "../src/server";
import type { ServerDeps, TargetBundle } from "../src/server";
import type { LlmEvent, LlmRequest, LlmStream } from "../src/orchestrator/chat";
import { RENDER_LAYOUT_TOOL } from "../src/orchestrator/chat";
import type { OperationDescriptor } from "../src/openapi/parser";
import type { FetchLike, FetchResponseLike } from "../src/runtime";
import type { ServerUIMessage } from "../src/http/stream";

const CONFIG: TargetConfig = {
  id: "petstore",
  title: "Petstore",
  openapiPath: "/specs/petstore.yaml",
  baseUrl: "http://target.test/api/v3",
  processPaths: [],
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

const BUNDLE: TargetBundle = {
  config: CONFIG,
  operations: [GET_PETS],
  profile: PROFILE,
  processes: [],
};

const USAGE = { promptTokens: 100, completionTokens: 10, cacheHitTokens: 80 };

const LAYOUT = {
  components: [
    {
      id: "root",
      component: "DataTable",
      columns: [{ key: "id", label: "ID" }],
      rows: { "@path": "/datasets/result:GetPets:abc/rows" },
    },
  ],
};

/** A stream that answers each step with a fixed script and records requests. */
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

function readThenRender(): readonly (readonly LlmEvent[])[] {
  return [
    [
      { type: "tool-call", id: "c1", name: "GetPets", args: { params: { status: "available" } } },
      { type: "finish", usage: USAGE },
    ],
    [
      { type: "text", text: "Two pets." },
      { type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: LAYOUT },
      { type: "finish", usage: USAGE },
    ],
  ];
}

function petFetch(): FetchLike {
  return async (url: string): Promise<FetchResponseLike> => {
    if (url.includes("/pet/findByStatus")) {
      return {
        status: 200,
        headers: { forEach: () => {} },
        text: async () => JSON.stringify([{ id: 1, name: "doggie" }, { id: 2, name: "rex" }]),
      };
    }
    return { status: 404, headers: { forEach: () => {} }, text: async () => "{}" };
  };
}

function deps(overrides: Partial<ServerDeps> = {}): ServerDeps {
  return {
    target: () => BUNDLE,
    fetchImpl: petFetch(),
    now: () => 0,
    defaultTargetId: "petstore",
    ...overrides,
  };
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

describe("POST /api/chat", () => {
  test("стримит текст и data-surface, health только на новой сессии", async () => {
    const steps = llmWithSteps(readThenRender());
    const app = createServer(deps({ llm: () => steps.llm }));

    const first = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s1", messages: [userMessage("show pets")] }),
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain("text/event-stream");

    const chunks = await sseChunks(first);
    const types = chunks.map((chunk) => chunk["type"]);
    expect(types).toContain("text-delta");
    expect(types).toContain("data-surface");
    expect(types).toContain("data-goals");
    expect(types).toContain("data-health");

    const surface = chunks.filter((chunk) => chunk["type"] === "data-surface");
    const structure = surface.find((chunk) => chunk["id"] === "main");
    expect(JSON.stringify(structure?.["data"])).toContain("DataTable");
    expect(JSON.stringify(structure?.["data"])).not.toContain("doggie");

    const second = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s1", messages: [userMessage("again")] }),
    });
    const secondChunks = await sseChunks(second);
    expect(secondChunks.some((chunk) => chunk["type"] === "data-health")).toBe(false);
  });

  test("невалидное тело — 400, неизвестный таргет — 404", async () => {
    const app = createServer(deps({ llm: () => llmWithSteps([]).llm }));
    const bad = await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(bad.status).toBe(400);

    const unknownTarget = createServer({
      ...deps(),
      target: () => {
        throw new Error("unknown target: nope");
      },
    });
    const missing = await unknownTarget.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s1", targetId: "nope", messages: [userMessage("hi")] }),
    });
    expect(missing.status).toBe(404);
  });

  test("метрика уходит в sink с реальными токенами", async () => {
    const metrics: string[] = [];
    const steps = llmWithSteps(readThenRender());
    const app = createServer(deps({ llm: () => steps.llm, metricSink: (line) => metrics.push(line) }));
    await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s1", messages: [userMessage("show pets")] }),
    });
    expect(metrics).toHaveLength(1);
    const metric = JSON.parse(metrics[0]!) as Record<string, unknown>;
    expect(metric["promptTokens"]).toBe(200);
    expect(metric["cacheHitTokens"]).toBe(160);
    expect(metric["toolCalls"]).toEqual(["GetPets"]);
    expect(metric["model"]).toBe("render-model");
  });
});

describe("POST /api/action", () => {
  test("action синтезирует ход и сохраняет выбранный ref", async () => {
    const steps = llmWithSteps(readThenRender());
    const app = createServer(deps({ llm: () => steps.llm }));

    await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s1", messages: [userMessage("show pets")] }),
    });

    const requestsBefore = steps.requests.length;
    const res = await app.request("/api/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "s1",
        action: {
          version: "1.0",
          name: "select_row",
          surfaceId: "main",
          sourceComponentId: "table",
          timestamp: "2026-12-12T00:00:00Z",
          context: { id: 10 },
        },
      }),
    });
    expect(res.status).toBe(200);
    const chunks = await sseChunks(res);
    expect(chunks.length).toBeGreaterThan(0);

    const session = await app.request("/api/session?sessionId=s1");
    const body = (await session.json()) as Record<string, unknown>;
    expect(body["selectedRef"]).toBe("entity:pet:10");

    const synthesized = steps.requests[requestsBefore]?.messages.find(
      (message) => message.role === "user" && message.content.includes("row id=10"),
    );
    expect(synthesized?.role).toBe("user");
  });

  test("неизвестный surfaceId — 400, неизвестная сессия — 400", async () => {
    const app = createServer(deps({ llm: () => llmWithSteps([]).llm }));
    await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s1", messages: [userMessage("hi")] }),
    });

    const wrongSurface = await app.request("/api/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "s1",
        action: { version: "1.0", name: "select_row", surfaceId: "other", context: { id: 1 } },
      }),
    });
    expect(wrongSurface.status).toBe(400);

    const unknownSession = await app.request("/api/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "nope",
        action: { version: "1.0", name: "select_row", surfaceId: "main", context: { id: 1 } },
      }),
    });
    expect(unknownSession.status).toBe(400);
  });
});

describe("GET /api/session and /api/health", () => {
  test("session отдаёт health-часть и датасеты", async () => {
    const steps = llmWithSteps(readThenRender());
    const app = createServer(deps({ llm: () => steps.llm }));
    await app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s1", messages: [userMessage("show pets")] }),
    });

    const res = await app.request("/api/session?sessionId=s1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["targetId"]).toBe("petstore");
    const health = body["health"] as Record<string, unknown>;
    expect(health["type"]).toBe("data-health");
    // The petstore config declares no health path, so the snapshot says unknown.
    expect((health["data"] as Record<string, unknown>)["status"]).toBe("unknown");
    expect((body["datasets"] as unknown[]).length).toBe(1);
  });

  test("/api/health is about the server, not the target", async () => {
    const app = createServer(deps());
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["status"]).toBe("ok");
    expect(body["service"]).toBe("a2ui-server");
  });

  test("CORS allows the client origin", async () => {
    const app = createServer(deps());
    const res = await app.request("/api/health", { headers: { origin: "http://localhost:3000" } });
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
  });
});

describe("transport mapping", () => {
  test("text deltas open and close exactly one text part", () => {
    const chunks = toUiChunks([
      { type: "text", text: "a" },
      { type: "text", text: "b" },
      {
        type: "data-goals",
        id: "goals",
        data: { goals: [], activeGoal: null, steps: [] },
      },
    ]);
    expect(chunks[0]).toEqual({ type: "text-start", id: "text-0" });
    expect(chunks.filter((chunk) => chunk.type === "text-delta")).toHaveLength(2);
    expect(chunks.at(-1)).toEqual({ type: "text-end", id: "text-0" });
    expect(chunks.some((chunk) => chunk.type === "data-goals")).toBe(true);
  });

  test("a turn with no text emits no text part", () => {
    const chunks = toUiChunks([{ type: "text", text: "" }]);
    expect(chunks.filter((chunk) => chunk.type === "text-start")).toHaveLength(1);
    expect(toUiChunks([])).toEqual([]);
  });
});

describe("action parsing", () => {
  test("bare and nested envelopes are both accepted", () => {
    const action = { name: "select_row", surfaceId: "main", context: { id: 3 } };
    expect(actionOf({ sessionId: "s1", action })?.name).toBe("select_row");
    expect(actionOf({ sessionId: "s1", ...action })?.surfaceId).toBe("main");
    expect(actionOf({ sessionId: "s1" })).toBeUndefined();
  });

  test("confirm names the proposal", () => {
    expect(actionToTurn({ ...actionOf({ name: "confirm", surfaceId: "main", context: { proposalId: "p1" } })! })).toEqual({
      text: "The user confirmed proposal p1.",
      selectedRef: null,
    });
  });
});
