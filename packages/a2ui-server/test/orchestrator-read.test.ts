import { describe, expect, test } from "bun:test";
import type { ApiProfile, ProcessSpec } from "@a2ui/shared-protocol";
import type { TargetConfig } from "../src/config";
import type { ResultDigest } from "../src/dataset/types";
import type { OperationDescriptor } from "../src/openapi/parser";
import type {
  LlmChatMessage,
  LlmEvent,
  LlmRequest,
  LlmStream,
  StreamChunk,
  TurnContext,
} from "../src/orchestrator/chat";
import { RENDER_LAYOUT_TOOL, runTurn } from "../src/orchestrator/chat";
import type { TargetRequestOptions, TargetResponse } from "../src/target/client";
import { createSessionStore } from "../src/session/store";

/**
 * Offline orchestrator tests. The fake stream is scripted per step, the target
 * call is a function, and the clock is a counter — every assertion here is about
 * the loop's decisions, not about a provider or a socket.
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
    descriptionForLlm: "",
    ...overrides,
  };
}

const CONFIG: TargetConfig = {
  id: "petstore",
  title: "Petstore",
  openapiPath: "/specs/petstore.yaml",
  baseUrl: "http://target.test/api/v3",
  processPaths: [],
  models: { render: "render-model", plan: "plan-model" },
  allow: { methods: ["GET"], paths: ["*"] },
};

const GET_PETS = op({
  id: "GetPets",
  path: "/pet/findByStatus",
  parameters: [{ name: "status", in: "query", required: false, schema: { type: "string" } }],
  descriptionForLlm: "Find pets by status",
});

/** A profile so `data-goals` and `profileHash` have real content. */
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

const PROCESSES: ProcessSpec[] = [];

interface RecordedRequest {
  system: string;
  messages: readonly LlmChatMessage[];
  tools: readonly { name: string }[];
}

/**
 * A scripted stream: step N of the turn gets script N.
 *
 * `requests` keeps every `LlmRequest` the orchestrator sent, which is how the
 * `turn` preamble and the second-step history are asserted without a provider.
 */
function scriptedLlm(steps: readonly (readonly LlmEvent[])[]): {
  llm: LlmStream;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  let index = 0;
  return {
    requests,
    llm: {
      async *stream(req: LlmRequest): AsyncGenerator<LlmEvent, void, void> {
        requests.push({
          system: req.system,
          messages: [...req.messages],
          tools: [...req.tools],
        });
        const script = steps[index] ?? [];
        index += 1;
        for (const event of script) yield event;
      },
    },
  };
}

const USAGE = { promptTokens: 1000, completionTokens: 20, cacheHitTokens: 900 };

function textOnlyStream(text: string): readonly LlmEvent[] {
  return [{ type: "text", text }, { type: "finish", usage: USAGE }];
}

/** Three pets whose `doggie` name must never reach the component or system text. */
const PETS = [
  { id: 1, name: "doggie", status: "available" },
  { id: 2, name: "rex", status: "available" },
  { id: 3, name: "milo", status: "available" },
];

interface Harness {
  chunks: StreamChunk[];
  ctx: TurnContext;
  requests: RecordedRequest[];
  metrics: string[];
  digests: () => ResultDigest[];
  targetCalls: { operationId: string; options: TargetRequestOptions }[];
}

async function collect(
  steps: readonly (readonly LlmEvent[])[],
  options: {
    data?: unknown;
    status?: number;
    messages?: TurnContext["messages"];
    withoutProfile?: boolean;
    clock?: number[];
  } = {},
): Promise<Harness> {
  const script = scriptedLlm(steps);
  const metrics: string[] = [];
  const targetCalls: { operationId: string; options: TargetRequestOptions }[] = [];
  const session = createSessionStore().getOrCreate("s1", "petstore");
  const ticks = options.clock ?? [0, 5, 120];
  let tickIndex = 0;
  const now = (): number => {
    const value = ticks[Math.min(tickIndex, ticks.length - 1)];
    tickIndex += 1;
    return value ?? 0;
  };

  const ctx: TurnContext = {
    session,
    config: CONFIG,
    ...(options.withoutProfile === true ? {} : { profile: PROFILE }),
    processes: PROCESSES,
    operations: [GET_PETS],
    messages: options.messages ?? [{ role: "user", text: "show available pets" }],
    model: "render-model",
    llmClient: script.llm,
    now,
    metricSink: (line) => metrics.push(line),
    targetRequest: async (_cfg, operation, requestOptions): Promise<TargetResponse> => {
      targetCalls.push({ operationId: operation.id, options: requestOptions });
      return {
        status: options.status ?? 200,
        headers: {},
        json: options.data ?? PETS,
      };
    },
  };

  const chunks: StreamChunk[] = [];
  for await (const chunk of runTurn(ctx)) chunks.push(chunk);

  const { sessionDigests } = await import("../src/orchestrator/chat");
  return {
    chunks,
    ctx,
    requests: script.requests,
    metrics,
    digests: () => sessionDigests(session),
    targetCalls,
  };
}

const TABLE_ARGS = {
  components: [
    {
      id: "root",
      component: "DataTable",
      columns: [
        { key: "id", label: "ID" },
        { key: "name", label: "Name" },
      ],
      rows: { "@path": "/datasets/result:GetPets:deadbeef/rows" },
    },
  ],
};

function surfaceParts(chunks: readonly StreamChunk[]): { id: string; json: string }[] {
  return chunks
    .filter((chunk): chunk is Extract<StreamChunk, { type: "data-surface" }> => chunk.type === "data-surface")
    .map((chunk) => ({ id: chunk.id, json: JSON.stringify(chunk.data.messages) }));
}

describe("read turn", () => {
  test("read-ход кладёт данные в датасет и отдаёт surface", async () => {
    const h = await collect([
      [
        { type: "tool-call", id: "c1", name: "GetPets", args: { params: { status: "available" } } },
        { type: "finish", usage: USAGE },
      ],
      [
        { type: "text", text: "Вот доступные " },
        { type: "text", text: "питомцы." },
        { type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS },
        { type: "finish", usage: USAGE },
      ],
    ]);

    expect(h.ctx.session.datasets.size).toBe(1);
    const [key] = [...h.ctx.session.datasets.keys()];
    expect(key?.startsWith("result:GetPets:")).toBe(true);
    expect(h.digests()).toHaveLength(1);
    expect(h.digests()[0]?.count).toBe(3);

    const surfaces = surfaceParts(h.chunks);
    const structure = surfaces.find((part) => part.id === "main");
    expect(structure).toBeDefined();
    expect(structure!.json).toContain("DataTable");
    expect(structure!.json).toContain("@path");
    expect(structure!.json).not.toContain("doggie");

    const data = surfaces.find((part) => part.id === "main:data");
    expect(data!.json).toContain("doggie");

    expect(h.chunks.some((chunk) => chunk.type === "data-health")).toBe(false);
    expect(h.chunks.some((chunk) => chunk.type === "data-goals")).toBe(true);
    // Text arrives as its own deltas, so the SSE mapper can stream it.
    expect(h.chunks.filter((chunk) => chunk.type === "text").map((chunk) => chunk.text).join("")).toBe(
      "Вот доступные питомцы.",
    );

    const metric = JSON.parse(h.metrics[0] ?? "{}") as Record<string, unknown>;
    expect(metric["toolCalls"]).toEqual(["GetPets"]);
    expect(metric["renderMode"]).toBe("layout");
    expect(metric["fallback"]).toBe(false);
    expect(metric["validationRetries"]).toBe(0);
    expect(metric["promptTokens"]).toBe(2000);
    expect(metric["cacheHitTokens"]).toBe(1800);
    expect(Number(metric["promptTokens"])).toBeGreaterThan(Number(metric["cacheHitTokens"]));
    expect(metric["prefixHash"]).toEqual(expect.any(String));
    expect(metric["profileHash"]).toEqual(expect.any(String));
    expect(metric["processHash"]).toBeNull();
  });

  test("surface несёт createSurface один раз за сессию", async () => {
    const h = await collect([
      [
        { type: "tool-call", id: "c1", name: "GetPets", args: {} },
        { type: "finish", usage: USAGE },
      ],
      [{ type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS }, { type: "finish", usage: USAGE }],
    ]);

    const first = surfaceParts(h.chunks).find((part) => part.id === "main")!.json;
    expect(first).toContain("createSurface");
    expect(first).toContain("https://a2ui.local/catalogs/a2ui/v1/catalog.json");
  });

  test("tool args идут в params, а результат — в дайджест, не в компоненты", async () => {
    const h = await collect([
      [
        { type: "tool-call", id: "c1", name: "GetPets", args: { params: { status: "sold" } } },
        { type: "finish", usage: USAGE },
      ],
      [{ type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS }, { type: "finish", usage: USAGE }],
    ]);
    expect(h.targetCalls).toHaveLength(1);
    expect(h.targetCalls[0]?.options.params).toEqual({ status: "sold" });
    const structure = surfaceParts(h.chunks).find((part) => part.id === "main")!;
    expect(structure.json).not.toContain("doggie");
    expect(surfaceParts(h.chunks).find((part) => part.id === "main:data")!.json).toContain("doggie");
  });

  test("ошибка таргета возвращается модели, а не падает", async () => {
    const h = await collect(
      [
        [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
        textOnlyStream("Сервис недоступен."),
      ],
      { status: 503, data: { message: "unavailable" } },
    );
    expect(h.ctx.session.datasets.size).toBe(0);
    expect(h.chunks.some((chunk) => chunk.type === "data-surface")).toBe(false);
    const metric = JSON.parse(h.metrics[0] ?? "{}") as Record<string, unknown>;
    expect(metric["renderMode"]).toBe("text");
    expect(metric["fallback"]).toBe(false);
    const toolMessage = h.requests[1]?.messages.find((message) => message.role === "tool");
    expect(toolMessage?.role === "tool" ? toolMessage.content : "").toContain("503");
  });

  test("write-операция не исполняется и не ударяет по таргету", async () => {
    const deletePet = op({ id: "DeletePet", method: "DELETE", path: "/pet/{petId}", effect: "delete" });
    const session = createSessionStore().getOrCreate("s1", "petstore");
    const script = scriptedLlm([
      [
        { type: "tool-call", id: "c1", name: "DeletePet", args: { params: { petId: 10 } } },
        { type: "finish", usage: USAGE },
      ],
      textOnlyStream("Удаление не выполнено."),
    ]);
    const calls: string[] = [];
    const chunks: StreamChunk[] = [];
    for await (const chunk of runTurn({
      session,
      config: CONFIG,
      processes: [],
      operations: [deletePet],
      messages: [{ role: "user", text: "delete pet 10" }],
      model: "render-model",
      llmClient: script.llm,
      metricSink: () => {},
      now: () => 0,
      targetRequest: async (_cfg, operation) => {
        calls.push(operation.id);
        return { status: 200, headers: {}, json: {} };
      },
    })) {
      chunks.push(chunk);
    }
    expect(calls).toEqual([]);
    expect(chunks.some((chunk) => chunk.type === "data-surface")).toBe(false);
    const toolMessage = script.requests[1]?.messages.find((message) => message.role === "tool");
    expect(toolMessage?.role === "tool" ? toolMessage.content : "").toContain("write operation");
  });
});

describe("turn preamble", () => {
  test("turn приходит первым user-сообщением и несёт дайджест датасета", async () => {
    const h = await collect(
      [
        [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
        [{ type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS }, { type: "finish", usage: USAGE }],
      ],
      {
        messages: [
          { role: "user", text: "first" },
          { role: "assistant", text: "ok" },
          { role: "user", text: "second" },
        ],
      },
    );

    const first = h.requests[0]!;
    const [preamble, firstUser] = first.messages;
    expect(preamble?.role).toBe("user");
    expect(preamble?.role === "user" ? preamble.content : "").toContain("BLOCK D");
    expect(firstUser?.role === "user" ? firstUser.content : "").toBe("first");

    // The second step is where the model must see the fresh digest.
    const second = h.requests[1]!;
    const turnMessage = second.messages[0];
    expect(turnMessage?.role === "user" ? turnMessage.content : "").toContain("result:GetPets:");
    expect(turnMessage?.role === "user" ? turnMessage.content : "").toContain("count 3");
    // `turn` is user-role block D, never the system message.
    expect(second.system).not.toContain("result:GetPets:");
    expect(second.system).not.toContain("doggie");
    // The preamble sits before the user's own text on every step.
    const userTexts = second.messages.filter((message) => message.role === "user");
    expect(userTexts[0]?.role === "user" ? userTexts[0].content : "").toContain("BLOCK D");
    expect(userTexts.at(-1)?.role === "user" ? (userTexts.at(-1) as { content: string }).content : "").toBe(
      "second",
    );
  });

  test("system остаётся байт-идентичным между шагами одного хода", async () => {
    const h = await collect([
      [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
      [{ type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS }, { type: "finish", usage: USAGE }],
    ]);
    expect(h.requests).toHaveLength(2);
    expect(h.requests[0]!.system).toBe(h.requests[1]!.system);
  });

  test("без профиля turn всё равно идёт и дайджест доступен", async () => {
    const h = await collect(
      [
        [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
        textOnlyStream("no profile"),
      ],
      { withoutProfile: true },
    );
    expect(h.requests[0]!.system).toContain("API analysis: unavailable");
    expect(h.requests[1]!.messages[0]?.role).toBe("user");
    const metric = JSON.parse(h.metrics[0] ?? "{}") as Record<string, unknown>;
    expect(metric["profileHash"]).toBeNull();
  });
});

describe("layout validation", () => {
  const BROKEN = { components: [{ id: "nope", component: "DataTable", columns: [] }] };

  test("одна ошибка — один ретрай, второй провал — fallback", async () => {
    const h = await collect([
      [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
      [{ type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: BROKEN }, { type: "finish", usage: USAGE }],
      [{ type: "tool-call", id: "c3", name: RENDER_LAYOUT_TOOL, args: BROKEN }, { type: "finish", usage: USAGE }],
    ]);

    expect(h.requests).toHaveLength(3);
    const firstRejection = h.requests[2]?.messages.at(-1);
    expect(firstRejection?.role).toBe("tool");
    const rejectionText = firstRejection?.role === "tool" ? firstRejection.content : "";
    expect(rejectionText).toContain("layout rejected");
    expect(rejectionText).toContain("missing");
    expect(rejectionText).toContain("Repairs left: 0");

    const surfaces = surfaceParts(h.chunks);
    const structure = surfaces.find((part) => part.id === "main")!.json;
    expect(structure).toContain("DataTable");
    expect(structure).toContain("@path");
    expect(structure).not.toContain("doggie");

    const metric = JSON.parse(h.metrics[0] ?? "{}") as Record<string, unknown>;
    expect(metric["validationRetries"]).toBe(1);
    expect(metric["fallback"]).toBe(true);
    expect(metric["renderMode"]).toBe("fallback");
  });

  test("валидный layout после одного ретрая — не fallback", async () => {
    const h = await collect([
      [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
      [{ type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: BROKEN }, { type: "finish", usage: USAGE }],
      [
        { type: "tool-call", id: "c3", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS },
        { type: "finish", usage: USAGE },
      ],
    ]);
    const metric = JSON.parse(h.metrics[0] ?? "{}") as Record<string, unknown>;
    expect(metric["validationRetries"]).toBe(1);
    expect(metric["fallback"]).toBe(false);
    expect(metric["renderMode"]).toBe("layout");
    expect(surfaceParts(h.chunks).find((part) => part.id === "main")!.json).toContain("DataTable");
  });

  test("модель прочитала данные, но не отрендерила — fallback", async () => {
    const h = await collect([
      [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
      textOnlyStream("Вот данные."),
    ]);
    const metric = JSON.parse(h.metrics[0] ?? "{}") as Record<string, unknown>;
    expect(metric["fallback"]).toBe(true);
    expect(metric["renderMode"]).toBe("fallback");
    expect(surfaceParts(h.chunks).find((part) => part.id === "main")!.json).toContain("DataTable");
  });
});

describe("metric shape", () => {
  test("каждая метрика — одна JSON-строка с полным набором полей", async () => {
    const h = await collect([
      [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
      [{ type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS }, { type: "finish", usage: USAGE }],
    ]);
    expect(h.metrics).toHaveLength(1);
    expect(h.metrics[0]).not.toContain("\n");
    const metric = JSON.parse(h.metrics[0]!) as Record<string, unknown>;
    expect(Object.keys(metric).sort()).toEqual(
      [
        "cacheHitTokens",
        "cacheMissTokens",
        "completionTokens",
        "fallback",
        "model",
        "prefixHash",
        "processHash",
        "profileHash",
        "promptTokens",
        "renderMode",
        "sessionId",
        "targetId",
        "toolCalls",
        "totalMs",
        "ts",
        "ttftMs",
        "turn",
        "validationRetries",
      ].sort(),
    );
    expect(metric["cacheMissTokens"]).toBe(200);
    expect(metric["ttftMs"]).toBeGreaterThanOrEqual(0);
    expect(Number(metric["totalMs"])).toBeGreaterThanOrEqual(Number(metric["ttftMs"]));
  });
});
