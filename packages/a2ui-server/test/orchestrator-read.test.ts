import { describe, expect, test } from "bun:test";
import type { ApiProfile, ProcessSpec } from "@a2ui/shared-protocol";
import { sha256Hex } from "@a2ui/shared-protocol/openapi";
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
import { stableStringify } from "../src/prompt/serialize";
import { buildPrompt, groupMapFromProfile } from "../src/prompt/blocks";
import { catalogSummaryForPrompt } from "../src/render/catalog";
import { buildTools } from "../src/tools/build";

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
    requires: [],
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
    /** Response headers as the target client hands them back: keys lower-cased. */
    headers?: Record<string, string>;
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
        headers: options.headers ?? {},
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

/** The key `putResult` derives, so a layout's `@path` resolves against the session. */
function datasetKey(params: Record<string, unknown> = {}): string {
  return `result:GetPets:${sha256Hex(stableStringify(params)).slice(0, 8)}`;
}

function tableArgs(params: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    components: [
      {
        id: "root",
        component: "DataTable",
        columns: [
          { key: "id", label: "ID" },
          { key: "name", label: "Name" },
        ],
        rows: { "@path": `/datasets/${datasetKey(params)}/rows` },
      },
    ],
  };
}

const TABLE_ARGS = tableArgs();

function surfaceParts(chunks: readonly StreamChunk[]): { id: string; json: string }[] {
  const surface = chunks.find(
    (chunk): chunk is Extract<StreamChunk, { type: "surface" }> => chunk.type === "surface",
  );
  if (surface === undefined) return [];
  const create = surface.operations.find((op) => "createSurface" in op)?.createSurface;
  const structure =
    create === undefined
      ? null
      : {
          surfaceId: create.surfaceId,
          catalogId: create.catalogId,
          components: create.components,
        };
  return [
    {
      id: surface.id,
      json: JSON.stringify({ createSurface: structure }),
    },
    { id: `${surface.id}:data`, json: JSON.stringify(create?.dataModel ?? {}) },
  ];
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
        { type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: tableArgs({ status: "available" }) },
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

  test("the first surface is an inline createSurface snapshot", async () => {
    const h = await collect([
      [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
      [{ type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS }, { type: "finish", usage: USAGE }],
    ]);
    const surface = h.chunks.find(
      (chunk): chunk is Extract<StreamChunk, { type: "surface" }> => chunk.type === "surface",
    );
    expect(surface?.operations[0]).toMatchObject({
      version: "1.0",
      createSurface: { surfaceId: "main" },
    });
    expect(surface?.operations[0]).toHaveProperty("createSurface.components");
    expect(surface?.operations[0]).toHaveProperty("createSurface.dataModel");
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
      [{ type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: tableArgs({ status: "sold" }) }, { type: "finish", usage: USAGE }],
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
    expect(h.chunks.some((chunk) => chunk.type === "surface")).toBe(false);
    const metric = JSON.parse(h.metrics[0] ?? "{}") as Record<string, unknown>;
    expect(metric["renderMode"]).toBe("text");
    expect(metric["fallback"]).toBe(false);
    const toolMessage = h.requests[1]?.messages.find((message) => message.role === "tool");
    expect(toolMessage?.role === "tool" ? toolMessage.content : "").toContain("503");
  });

  test("write-операция не исполняется и не ударяет по таргету", async () => {
    const deletePet = op({
      id: "DeletePet",
      method: "DELETE",
      path: "/pet/{petId}",
      effect: "delete",
      parameters: [{ name: "petId", in: "path", required: true, schema: { type: "integer" } }],
    });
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
    expect(chunks.some((chunk) => chunk.type === "surface")).toBe(false);
    // The write is composed and stored, never sent: the old refusal is gone, the
    // guarantee it encoded (no HTTP without confirmation) is not.
    expect(session.proposals.size).toBe(1);
    const [proposal] = [...session.proposals.values()];
    expect(proposal?.operationId).toBe("DeletePet");
    const toolMessage = script.requests[1]?.messages.find((message) => message.role === "tool");
    const content = toolMessage?.role === "tool" ? toolMessage.content : "";
    expect(content).toContain(proposal!.id);
    expect(content).toContain("nothing has been sent yet");
  });
});

describe("read persists the target ETag", () => {
  test("a read whose response carries ETag stores it on the dataset entry", async () => {
    const h = await collect(
      [
        [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
        textOnlyStream("ok"),
      ],
      { data: { id: "o-42", etag: "\"o-42-v1\"" }, headers: { etag: "\"o-42-v1\"" } },
    );

    const [key] = [...h.ctx.session.datasets.keys()];
    expect(key).toBeDefined();
    expect(h.ctx.session.datasets.get(key!)?.etag).toBe("\"o-42-v1\"");
  });

  test("a read without an ETag header leaves the property absent, not empty", async () => {
    const h = await collect([
      [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
      textOnlyStream("ok"),
    ]);

    const [key] = [...h.ctx.session.datasets.keys()];
    expect(key).toBeDefined();
    // `exactOptionalPropertyTypes` makes absent and `undefined` different states,
    // and the write path distinguishes an unknown precondition from a known one by
    // presence alone, so an absent header must not create the key.
    expect("etag" in h.ctx.session.datasets.get(key!)!).toBe(false);
  });
});

describe("write tool-call becomes a stored proposal", () => {
  test("a write composes and returns its proposalId without touching the target", async () => {
    const refund = op({
      id: "CreateRefund",
      method: "POST",
      path: "/refunds",
      effect: "create",
      bodySchema: {
        required: ["orderId", "amount"],
        properties: {
          orderId: { type: "string" },
          amount: { type: "number" },
          reason: { type: "string" },
        },
      },
    });
    const session = createSessionStore().getOrCreate("s1", "petstore");
    session.datasets.set("entity:order:o-42", {
      key: "entity:order:o-42",
      operationId: "entity:order",
      fetchedAt: new Date(0).toISOString(),
      data: { id: "o-42", currency: "USD" },
    });

    const script = scriptedLlm([
      [
        {
          type: "tool-call",
          id: "c1",
          name: "CreateRefund",
          args: { from: { orderId: "entity:order:o-42" }, overrides: { reason: "damaged" } },
        },
        { type: "finish", usage: USAGE },
      ],
      textOnlyStream("Готово."),
    ]);
    const calls: string[] = [];
    const chunks: StreamChunk[] = [];
    for await (const chunk of runTurn({
      session,
      config: CONFIG,
      processes: [],
      operations: [refund],
      messages: [{ role: "user", text: "refund order 42" }],
      model: "render-model",
      llmClient: script.llm,
      metricSink: () => {},
      now: () => 1_700_000_000_000,
      targetRequest: async (_cfg, operation) => {
        calls.push(operation.id);
        return { status: 200, headers: {}, json: {} };
      },
    })) {
      chunks.push(chunk);
    }

    // The write path never performs HTTP: the confirmation flow owns that.
    expect(calls).toEqual([]);
    expect(session.proposals.size).toBe(1);
    const [proposal] = [...session.proposals.values()];
    expect(proposal?.operationId).toBe("CreateRefund");
    expect(proposal?.body).toEqual({ orderId: "o-42", reason: "damaged" });

    const toolMessage = script.requests[1]?.messages.find((message) => message.role === "tool");
    const content = toolMessage?.role === "tool" ? toolMessage.content : "";
    expect(content).toContain(proposal!.id);
    expect(content).toContain("amount");
    expect(content).toContain("undoable: false");
  });

  test("a compose error reaches the model as the tool result, not as a crash", async () => {
    const refund = op({
      id: "CreateRefund",
      method: "POST",
      path: "/refunds",
      effect: "create",
      bodySchema: {
        required: ["orderId", "amount"],
        properties: { orderId: { type: "string" }, amount: { type: "number" } },
      },
    });
    const session = createSessionStore().getOrCreate("s1", "petstore");
    const script = scriptedLlm([
      [
        { type: "tool-call", id: "c1", name: "CreateRefund", args: { from: { orderId: "entity:order:o-99" } } },
        { type: "finish", usage: USAGE },
      ],
      textOnlyStream("Не удалось."),
    ]);
    for await (const _chunk of runTurn({
      session,
      config: CONFIG,
      processes: [],
      operations: [refund],
      messages: [{ role: "user", text: "refund order 99" }],
      model: "render-model",
      llmClient: script.llm,
      metricSink: () => {},
      now: () => 0,
    })) {
      void _chunk;
    }

    expect(session.proposals.size).toBe(0);
    const toolMessage = script.requests[1]?.messages.find((message) => message.role === "tool");
    const content = toolMessage?.role === "tool" ? toolMessage.content : "";
    expect(content).toContain("entity:order:o-99");
    expect(content).toContain("does not exist");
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
    expect(turnMessage?.role === "user" ? turnMessage.content : "").toContain("doggie");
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

describe("fallback binds the dataset this turn last read", () => {
  test("a re-read of an existing key wins over the last-inserted entry", async () => {
    // Turn 1 stores `status=available`, turn 2 stores `status=sold`, turn 3
    // re-reads `available` and never renders. `putResult` refreshes the first key
    // in place, so it stays first in insertion order: a fallback that took the
    // last Map entry would bind the sold rows to an available-pets answer.
    const session = createSessionStore().getOrCreate("s1", "petstore");
    const sold = tableArgs({ status: "sold" });
    const available = tableArgs({ status: "available" });
    const steps: readonly (readonly LlmEvent[])[] = [
      [
        { type: "tool-call", id: "c1", name: "GetPets", args: { params: { status: "available" } } },
        { type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: available },
        { type: "finish", usage: USAGE },
      ],
      [
        { type: "tool-call", id: "c3", name: "GetPets", args: { params: { status: "sold" } } },
        { type: "tool-call", id: "c4", name: RENDER_LAYOUT_TOOL, args: sold },
        { type: "finish", usage: USAGE },
      ],
      [
        { type: "tool-call", id: "c5", name: "GetPets", args: { params: { status: "available" } } },
        { type: "finish", usage: USAGE },
      ],
    ];
    const script = scriptedLlm(steps);
    const metrics: string[] = [];
    const ctx: TurnContext = {
      session,
      config: CONFIG,
      profile: PROFILE,
      processes: PROCESSES,
      operations: [GET_PETS],
      messages: [{ role: "user", text: "go" }],
      model: "render-model",
      llmClient: script.llm,
      now: () => 0,
      metricSink: (line) => metrics.push(line),
      targetRequest: async () => ({ status: 200, headers: {}, json: PETS }),
    };

    for (let turn = 0; turn < 2; turn += 1) for await (const _chunk of runTurn(ctx)) void _chunk;
    expect([...session.datasets.keys()]).toEqual([datasetKey({ status: "available" }), datasetKey({ status: "sold" })]);

    const chunks: StreamChunk[] = [];
    for await (const chunk of runTurn(ctx)) chunks.push(chunk);

    const structure = surfaceParts(chunks).find((part) => part.id === "main")!.json;
    expect(structure).toContain(`/datasets/${datasetKey({ status: "available" })}/rows`);
    expect(structure).not.toContain(datasetKey({ status: "sold" }));
    const metric = JSON.parse(metrics.at(-1) ?? "{}") as Record<string, unknown>;
    expect(metric["renderMode"]).toBe("fallback");
    expect(metric["fallback"]).toBe(true);
  });
});

describe("layout acceptance in one message", () => {
  test("[GOOD, BAD] keeps the accepted layout and does not claim a fallback", async () => {
    const broken = { components: [{ id: "nope", component: "DataTable", columns: [] }] };
    const h = await collect([
      [
        { type: "tool-call", id: "c1", name: "GetPets", args: {} },
        { type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: broken },
        { type: "finish", usage: USAGE },
      ],
      [
        { type: "tool-call", id: "c3", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS },
        { type: "tool-call", id: "c4", name: RENDER_LAYOUT_TOOL, args: broken },
        { type: "finish", usage: USAGE },
      ],
    ]);

    const metric = JSON.parse(h.metrics[0] ?? "{}") as Record<string, unknown>;
    expect(metric["renderMode"]).toBe("layout");
    expect(metric["fallback"]).toBe(false);
    const structure = surfaceParts(h.chunks).find((part) => part.id === "main")!.json;
    expect(structure).toContain("DataTable");
    expect(structure).toContain("@path");
  });
});

describe("provider failure", () => {
  test("a throw mid-turn yields one notice and one honest metric", async () => {
    const metrics: string[] = [];
    const llm: LlmStream = {
      async *stream(): AsyncGenerator<LlmEvent, void, void> {
        yield { type: "text", text: "partial" };
        throw new Error("gateway unreachable");
      },
    };
    const ctx: TurnContext = {
      session: createSessionStore().getOrCreate("s1", "petstore"),
      config: CONFIG,
      profile: PROFILE,
      processes: PROCESSES,
      operations: [GET_PETS],
      messages: [{ role: "user", text: "go" }],
      model: "render-model",
      llmClient: llm,
      now: () => 0,
      metricSink: (line) => metrics.push(line),
      targetRequest: async () => ({ status: 200, headers: {}, json: PETS }),
    };

    const chunks: StreamChunk[] = [];
    for await (const chunk of runTurn(ctx)) chunks.push(chunk);

    expect(chunks.filter((chunk) => chunk.type === "text").map((chunk) => chunk.type === "text" ? chunk.text : "").join("")).toBe(
      "partial",
    );
    const notice = chunks.find((chunk): chunk is Extract<StreamChunk, { type: "data-notice" }> => chunk.type === "data-notice");
    expect(notice).toBeDefined();
    expect(notice!.data.message).toContain("gateway unreachable");
    expect(chunks.some((chunk) => chunk.type === "surface")).toBe(false);

    expect(metrics).toHaveLength(1);
    const metric = JSON.parse(metrics[0]!) as Record<string, unknown>;
    expect(metric["failed"]).toBe(true);
    expect(metric["renderMode"]).toBe("text");
    expect(metric["fallback"]).toBe(false);
    // The session still counts the turn, so turn numbers stay monotonic.
    expect(ctx.session.turns).toBe(1);
  });

  test("a provider throw after a read renders the fallback and says so honestly", async () => {
    const metrics: string[] = [];
    const llm: LlmStream = {
      async *stream(req): AsyncGenerator<LlmEvent, void, void> {
        // The read step answers; the next step, the one that would render over
        // the stored dataset, never reaches the provider.
        if (req.messages.some((message) => message.role === "tool")) {
          throw new Error("gateway dropped mid-turn");
        }
        yield { type: "tool-call", id: "c1", name: "GetPets", args: {} };
        yield { type: "finish", usage: USAGE };
      },
    };
    const ctx: TurnContext = {
      session: createSessionStore().getOrCreate("s1", "petstore"),
      config: CONFIG,
      profile: PROFILE,
      processes: PROCESSES,
      operations: [GET_PETS],
      messages: [{ role: "user", text: "go" }],
      model: "render-model",
      llmClient: llm,
      now: () => 0,
      metricSink: (line) => metrics.push(line),
      targetRequest: async () => ({ status: 200, headers: {}, json: PETS }),
    };

    const chunks: StreamChunk[] = [];
    for await (const chunk of runTurn(ctx)) chunks.push(chunk);

    // A surface travels as a structure part and a data part under one id; the
    // fallback must emit that pair exactly once, neither zero times nor twice.
    expect(surfaceParts(chunks).filter((part) => part.id === "main")).toHaveLength(1);
    expect(surfaceParts(chunks).filter((part) => part.id === "main:data")).toHaveLength(1);
    const notice = chunks.find(
      (chunk): chunk is Extract<StreamChunk, { type: "data-notice" }> => chunk.type === "data-notice",
    );
    expect(notice).toBeDefined();
    expect(notice!.data.message).toContain("already read");
    expect(notice!.data.message).toContain("gateway dropped mid-turn");

    expect(metrics).toHaveLength(1);
    const metric = JSON.parse(metrics[0]!) as Record<string, unknown>;
    expect(metric["renderMode"]).toBe("fallback");
    expect(metric["fallback"]).toBe(true);
    expect(metric["failed"]).toBe(true);
  });
});

describe("prefixHash covers the render tool", () => {
  test("the render tool participates in the hashed prefix, not only the request", async () => {
    const h = await collect([
      [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
      [{ type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS }, { type: "finish", usage: USAGE }],
    ]);
    expect(h.requests[0]!.tools.map((tool) => tool.name).sort()).toEqual(["GetPets", RENDER_LAYOUT_TOOL]);

    // The same prompt without the render tool: if the two hashes matched, the
    // tool block would be outside the cache key and a reference rewrite could
    // never move it.
    const entries = Object.values(buildTools([GET_PETS], PROFILE)).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    const withoutRender = buildPrompt({
      catalogSummary: catalogSummaryForPrompt(),
      tools: entries,
      groupMap: groupMapFromProfile(PROFILE),
      processes: PROCESSES,
      goal: null,
      facts: "",
      digests: [],
      hint: null,
    });
    const metric = JSON.parse(h.metrics[0] ?? "{}") as Record<string, unknown>;
    expect(withoutRender.system).toBe(h.requests[0]!.system);
    expect(metric["prefixHash"]).not.toBe(withoutRender.prefixHash);
  });
});

describe("dangling dataset refs", () => {
  test("a @path naming no dataset is rejected with the ref in the message", async () => {
    const ghost = {
      components: [
        {
          id: "root",
          component: "DataTable",
          columns: [{ key: "id", label: "ID" }],
          rows: { "@path": "/datasets/result:GetPets:ghost/rows" },
        },
      ],
    };
    const h = await collect([
      [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
      [{ type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: ghost }, { type: "finish", usage: USAGE }],
      [{ type: "tool-call", id: "c3", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS }, { type: "finish", usage: USAGE }],
    ]);

    const rejection = h.requests[2]?.messages.at(-1);
    const text = rejection?.role === "tool" ? rejection.content : "";
    expect(text).toContain("result:GetPets:ghost");
    expect(text).toContain("does not resolve");
    const metric = JSON.parse(h.metrics[0] ?? "{}") as Record<string, unknown>;
    expect(metric["validationRetries"]).toBe(1);
    expect(metric["renderMode"]).toBe("layout");
  });

  test("inline rows are rejected as a binding violation, naming component and prop", async () => {
    const inline = {
      components: [
        {
          id: "root",
          component: "DataTable",
          columns: [{ key: "id", label: "ID" }],
          rows: [{ id: 1, name: "doggie" }],
        },
      ],
    };
    const h = await collect([
      [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
      [{ type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: inline }, { type: "finish", usage: USAGE }],
      [{ type: "tool-call", id: "c3", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS }, { type: "finish", usage: USAGE }],
    ]);
    const rejection = h.requests[2]?.messages.at(-1);
    const text = rejection?.role === "tool" ? rejection.content : "";
    expect(text).toContain("components[0] (root)");
    expect(text).toContain("rows must be a binding");
    const metric = JSON.parse(h.metrics[0] ?? "{}") as Record<string, unknown>;
    expect(metric["validationRetries"]).toBe(1);
    expect(metric["renderMode"]).toBe("layout");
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
        "failed",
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

describe("process progress", () => {
  /**
   * A two-step process over the fake target's one read tool and one write tool,
   * so a turn can prove which call ticks which box without a provider.
   */
  function process(): ProcessSpec {
    return {
      id: "refunds",
      title: "Возврат заказа",
      steps: [
        { title: "Найти заказ", doneWhen: { operationId: "GetPets" } },
        {
          title: "Оформить возврат",
          doneWhen: { operationId: "CreateRefund", resultPredicate: "result.status === 'created'" },
        },
      ],
      rules: ["Возврат возможен только после доставки"],
      toolAffinity: ["GetPets", "CreateRefund"],
      warnings: [],
    };
  }

  const CREATE_REFUND = op({
    id: "CreateRefund",
    method: "POST",
    path: "/refunds",
    effect: "create",
  });

  async function withProcesses(
    steps: readonly (readonly LlmEvent[])[],
    options: { status?: number; activeGoal?: string | null } = {},
  ): Promise<Harness & { session: TurnContext["session"] }> {
    const script = scriptedLlm(steps);
    const session = createSessionStore().getOrCreate("s1", "petstore");
    session.activeGoal = options.activeGoal ?? "refunds";
    const ctx: TurnContext = {
      session,
      config: CONFIG,
      profile: PROFILE,
      processes: [process()],
      operations: [GET_PETS, CREATE_REFUND],
      messages: [{ role: "user", text: "отметь заказ" }],
      model: "render-model",
      llmClient: script.llm,
      now: () => 0,
      metricSink: () => undefined,
      targetRequest: async (): Promise<TargetResponse> => ({
        status: options.status ?? 200,
        headers: {},
        json: options.status !== undefined && options.status >= 300 ? { error: "nope" } : PETS,
      }),
    };

    const chunks: StreamChunk[] = [];
    for await (const chunk of runTurn(ctx)) chunks.push(chunk);

    return {
      chunks,
      ctx,
      session,
      requests: script.requests,
      metrics: [],
      digests: () => [],
      targetCalls: [],
    };
  }

  function goals(h: Harness): Extract<StreamChunk, { type: "data-goals" }> {
    const part = h.chunks.find(
      (chunk): chunk is Extract<StreamChunk, { type: "data-goals" }> => chunk.type === "data-goals",
    );
    expect(part).toBeDefined();
    return part!;
  }

  test("успешный вызов отмечает ровно свой шаг в data-goals", async () => {
    const h = await withProcesses([
      [
        { type: "tool-call", id: "c1", name: "GetPets", args: {} },
        { type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS },
        { type: "finish", usage: USAGE },
      ],
    ]);

    expect(h.session.processProgress["refunds"]!.map((entry) => entry.done)).toEqual([true, false]);
    const part = goals(h);
    expect(part.data.activeGoal).toBe("refunds");
    expect(part.data.steps.map((entry) => entry.done)).toEqual([true, false]);
    expect(part.data.goals[0]).toEqual({ id: "refunds", label: "Возврат заказа", kind: "process" });
  });

  test("провалившийся вызов не отмечает ничего", async () => {
    const h = await withProcesses(
      [[{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }]],
      { status: 500 },
    );

    // A failed call ticks nothing: either no state was created or every step is
    // still false, which is what the rail must show.
    const state = h.session.processProgress["refunds"] ?? [];
    expect(state.every((entry) => entry.done === false)).toBe(true);
    expect(goals(h).data.steps.map((entry) => entry.done)).toEqual([false, false]);
  });

  test("предикат вызова на запись блокирует отметку, пока результат его не выполнит", async () => {
    const h = await withProcesses([
      [
        { type: "tool-call", id: "c1", name: "GetPets", args: {} },
        { type: "tool-call", id: "c2", name: "CreateRefund", args: { params: {} } },
        { type: "finish", usage: USAGE },
      ],
    ]);

    // The write composes a proposal: nothing has been sent, so no step closes.
    expect(h.session.processProgress["refunds"]!.map((entry) => entry.done)).toEqual([true, false]);
    expect(h.session.proposals.size).toBe(1);
  });

  test("без процессов data-goals сохраняет только группы профиля", async () => {
    const h = await collect([
      [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
    ]);

    expect(h.ctx.session.processProgress).toEqual({});
    expect(goals(h).data.steps).toEqual([]);
    expect(goals(h).data.goals).toEqual([{ id: "pets", label: "Pets", kind: "group" }]);
  });
});

describe("write cards must cite a composed proposal", () => {
  function formArgs(proposalId: string): Record<string, unknown> {
    return {
      components: [
        {
          id: "root",
          component: "FormCard",
          fields: [{ name: "name", label: "Name", type: "text" }],
          submitAction: { event: "submit", proposalId },
        },
      ],
    };
  }

  test("an invented proposalId is rejected and the retry names the composed ids", async () => {
    const h = await collect([
      [
        { type: "tool-call", id: "c1", name: "GetPets", args: {} },
        { type: "finish", usage: USAGE },
      ],
      [
        { type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: formArgs("addPet") },
        { type: "finish", usage: USAGE },
      ],
      [
        { type: "tool-call", id: "c3", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS },
        { type: "finish", usage: USAGE },
      ],
    ]);

    expect(h.requests).toHaveLength(3);
    const rejection = h.requests[2]?.messages.filter((message) => message.role === "tool").at(-1);
    const text = rejection?.role === "tool" ? rejection.content : "";
    expect(text).toContain('submitAction.proposalId names proposal "addPet"');
    expect(text).toContain("available: none");
    const metric = JSON.parse(h.metrics[0] ?? "{}") as Record<string, unknown>;
    expect(metric["validationRetries"]).toBe(1);
    expect(metric["fallback"]).toBe(false);
    expect(surfaceParts(h.chunks).find((part) => part.id === "main")!.json).toContain("DataTable");
  });

  test("a FormCard naming the composed proposal passes", async () => {
    const createPet = op({
      id: "CreatePet",
      method: "POST",
      path: "/pets",
      effect: "create",
      bodySchema: {
        required: ["name"],
        properties: {
          name: { type: "string" },
          photoUrls: { type: "array", items: { type: "string" } },
        },
      },
    });
    const session = createSessionStore().getOrCreate("s1", "petstore");
    const NOW = 1_700_000_000_000;
    const script = scriptedLlm([
      [
        {
          type: "tool-call",
          id: "c1",
          name: "CreatePet",
          args: { userFields: ["name", "photoUrls"] },
        },
        { type: "finish", usage: USAGE },
      ],
      [
        {
          type: "tool-call",
          id: "c2",
          name: RENDER_LAYOUT_TOOL,
          args: formArgs("p-CreatePet-loyw3v28"),
        },
        { type: "finish", usage: USAGE },
      ],
    ]);

    const chunks: StreamChunk[] = [];
    for await (const chunk of runTurn({
      session,
      config: CONFIG,
      processes: [],
      operations: [createPet],
      messages: [{ role: "user", text: "add a pet" }],
      model: "render-model",
      llmClient: script.llm,
      metricSink: () => {},
      now: () => NOW,
    })) {
      chunks.push(chunk);
    }

    expect(session.proposals.has("p-CreatePet-loyw3v28")).toBe(true);
    const surface = surfaceParts(chunks).find((part) => part.id === "main")!.json;
    expect(surface).toContain("FormCard");
    expect(surface).toContain("p-CreatePet-loyw3v28");
  });
});
