import { describe, expect, test } from "bun:test";
import type { ApiProfile } from "@a2ui/shared-protocol";
import { sha256Hex } from "@a2ui/shared-protocol/openapi";
import {
  ActivitySnapshotEventSchema,
  RunErrorEventSchema,
  RunFinishedEventSchema,
  RunStartedEventSchema,
  TextMessageContentEventSchema,
  TextMessageEndEventSchema,
  TextMessageStartEventSchema,
} from "@ag-ui/core/schemas";
import { AgentToRendererMessageSchema } from "@a2ui/web_core/v1_0";
import type { TargetConfig } from "../src/config";
import type { LlmEvent, LlmRequest, LlmStream } from "../src/orchestrator/chat";
import { RENDER_LAYOUT_TOOL } from "../src/orchestrator/chat";
import type { OperationDescriptor } from "../src/openapi/parser";
import { createServer } from "../src/server";
import type { ServerDeps, TargetBundle } from "../src/server";
import { stableStringify } from "../src/prompt/serialize";

const CATALOG_ID = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
const USAGE = { promptTokens: 100, completionTokens: 10, cacheHitTokens: 80 };

function datasetKey(params: Record<string, unknown> = {}): string {
  return `result:GetPets:${sha256Hex(stableStringify(params)).slice(0, 8)}`;
}

function basicTable(params: Record<string, unknown> = {}): Record<string, unknown> {
  const key = datasetKey(params);
  return {
    components: [
      { id: "root", component: "Column", children: ["rows"] },
      { id: "rows", component: "List", children: { componentId: "row", path: `/datasets/${key}/rows` } },
      { id: "row", component: "Row", children: ["name", "status"] },
      { id: "name", component: "Text", text: { "@path": "name" } },
      { id: "status", component: "Text", text: { "@path": "status" } },
    ],
  };
}

function readThenRender(): readonly (readonly LlmEvent[])[] {
  return [
    [
      { type: "tool-call", id: "c1", name: "GetPets", args: { params: { status: "available" } } },
      { type: "finish", usage: USAGE },
    ],
    [
      { type: "text", text: "Available pets." },
      { type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: basicTable({ status: "available" }) },
      { type: "finish", usage: USAGE },
    ],
  ];
}

function scriptedLlm(steps: readonly (readonly LlmEvent[])[]): { llm: LlmStream; requests: LlmRequest[] } {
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

const BUNDLE: TargetBundle = { config: CONFIG, operations: [GET_PETS], profile: PROFILE, processes: [] };

const CREATE_REFUND: OperationDescriptor = {
  id: "CreateRefund",
  method: "POST",
  path: "/refunds",
  effect: "create",
  bodySchema: {
    required: ["orderId", "amount"],
    properties: { orderId: { type: "string" }, amount: { type: "number" }, reason: { type: "string" } },
  },
  summary: "",
  description: "",
  parameters: [],
  adminOnly: false,
  requires: [],
  descriptionForLlm: "Create refund",
};

const BUNDLE_WITH_WRITE: TargetBundle = { ...BUNDLE, operations: [GET_PETS, CREATE_REFUND] };

function deps(llm: LlmStream, overrides: Partial<ServerDeps> = {}): ServerDeps {
  return {
    target: () => BUNDLE,
    fetchImpl: async (url: string) => {
      if (url.includes("/pet/findByStatus")) {
        return {
          status: 200,
          headers: { forEach: () => {} },
          text: async () => JSON.stringify([{ id: 1, name: "doggie", status: "available" }]),
        };
      }
      return { status: 404, headers: { forEach: () => {} }, text: async () => "{}" };
    },
    now: () => 0,
    defaultTargetId: "petstore",
    metricSink: () => {},
    llm: () => llm,
    ...overrides,
  };
}

async function sseEvents(res: Response): Promise<Record<string, unknown>[]> {
  const text = await res.text();
  return text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5).trim()) as Record<string, unknown>);
}

function runInput(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    threadId: "t1",
    runId: "r1",
    messages: [{ id: "m1", role: "user", content: "show pets" }],
    forwardedProps: { a2uiRendererCapabilities: { "1.0": { supportedCatalogIds: [CATALOG_ID] } } },
    ...extra,
  };
}

describe("POST /awp AG-UI transport", () => {
  test("validates RunAgentInput before opening the stream", async () => {
    const script = scriptedLlm(readThenRender());
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: "t1", runId: "r1" }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("messages");
  });

  test("emits RUN_STARTED, text, ACTIVITY_SNAPSHOT(a2ui-surface), RUN_FINISHED and zero CUSTOM", async () => {
    const script = scriptedLlm(readThenRender());
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(runInput()),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = await sseEvents(res);
    expect(events[0]?.type).toBe("RUN_STARTED");
    expect(events.at(-1)?.type).toBe("RUN_FINISHED");
    expect(events.some((event) => event.type === "CUSTOM")).toBe(false);
    const snapshot = events.find((event) => event.type === "ACTIVITY_SNAPSHOT");
    expect(snapshot?.activityType).toBe("a2ui-surface");
    expect(String(snapshot?.messageId)).toMatch(/^a2ui-surface-/);
    const ops = (snapshot?.content as { a2ui_operations?: unknown[] })?.a2ui_operations;
    expect(Array.isArray(ops)).toBe(true);
    expect(ops && ops.length).toBeGreaterThan(0);
    expect(ops && "createSurface" in (ops[0] as Record<string, unknown>)).toBe(true);
    expect(ops?.every((op) => AgentToRendererMessageSchema.safeParse(op).success)).toBe(true);
    const schemas: Record<string, { safeParse(value: unknown): { success: boolean } }> = {
      RUN_STARTED: RunStartedEventSchema,
      RUN_FINISHED: RunFinishedEventSchema,
      RUN_ERROR: RunErrorEventSchema,
      ACTIVITY_SNAPSHOT: ActivitySnapshotEventSchema,
      TEXT_MESSAGE_START: TextMessageStartEventSchema,
      TEXT_MESSAGE_CONTENT: TextMessageContentEventSchema,
      TEXT_MESSAGE_END: TextMessageEndEventSchema,
    };
    for (const event of events) {
      const schema = schemas[String(event.type)];
      if (schema !== undefined) expect(schema.safeParse(event).success).toBe(true);
    }
  });

  test("without capabilities answers text and emits no surfaces and no error", async () => {
    const script = scriptedLlm([[{ type: "text", text: "No UI tools available." }, { type: "finish", usage: USAGE }]]);
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runInput({ forwardedProps: {} })),
    });
    expect(res.status).toBe(200);
    const events = await sseEvents(res);
    expect(events.some((event) => event.type === "RUN_ERROR")).toBe(false);
    expect(events.some((event) => event.type === "ACTIVITY_SNAPSHOT")).toBe(false);
    expect(events.some((event) => event.type === "TEXT_MESSAGE_CONTENT")).toBe(true);
    expect(script.requests[0]?.tools.some((tool) => tool.name === RENDER_LAYOUT_TOOL)).toBe(false);
  });

  test("legacy a2uiClientCapabilities with only v0.9 is text without error", async () => {
    const script = scriptedLlm([[{ type: "text", text: "Text only." }, { type: "finish", usage: USAGE }]]);
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        runInput({
          forwardedProps: {
            a2uiClientCapabilities: {
              "v0.9": { supportedCatalogIds: ["https://a2ui.org/specification/v0_9/basic_catalog.json"] },
            },
          },
        }),
      ),
    });
    const events = await sseEvents(res);
    expect(events.some((event) => event.type === "RUN_ERROR")).toBe(false);
    expect(events.some((event) => event.type === "ACTIVITY_SNAPSHOT")).toBe(false);
  });

  test("a legacy-only a2uiClientCapabilities with a 1.0 entry enables surfaces", async () => {
    const script = scriptedLlm(readThenRender());
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        runInput({
          forwardedProps: {
            a2uiClientCapabilities: { "1.0": { supportedCatalogIds: [CATALOG_ID] } },
          },
        }),
      ),
    });
    const events = await sseEvents(res);
    expect(events.some((event) => event.type === "ACTIVITY_SNAPSHOT")).toBe(true);
  });

  test("a second run on the same thread emits deleteSurface before createSurface", async () => {
    const script = scriptedLlm([...readThenRender(), ...readThenRender()]);
    const app = createServer(deps(script.llm));
    await (await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runInput()),
    })).text();
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runInput({ runId: "r2" })),
    });
    const events = await sseEvents(res);
    const snapshot = events.find((event) => event.type === "ACTIVITY_SNAPSHOT");
    const ops = ((snapshot?.content as { a2ui_operations?: Record<string, unknown>[] })?.a2ui_operations) ?? [];
    expect("deleteSurface" in (ops[0] ?? {})).toBe(true);
    expect("createSurface" in (ops[1] ?? {})).toBe(true);
  });

  test("a new thread gets createSurface", async () => {
    const script = scriptedLlm([...readThenRender(), ...readThenRender()]);
    const app = createServer(deps(script.llm));
    await (await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runInput()),
    })).text();
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runInput({ threadId: "t2", runId: "r2" })),
    });
    const events = await sseEvents(res);
    const ops = ((events.find((event) => event.type === "ACTIVITY_SNAPSHOT")?.content as {
      a2ui_operations?: Record<string, unknown>[];
    })?.a2ui_operations) ?? [];
    expect("createSurface" in (ops[0] ?? {})).toBe(true);
  });

  test("provider failure after the stream opens becomes RUN_ERROR, not a notice", async () => {
    const llm: LlmStream = {
      async *stream() {
        throw new Error("provider down");
      },
    };
    const app = createServer(deps(llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runInput()),
    });
    expect(res.status).toBe(200);
    const events = await sseEvents(res);
    expect(events.some((event) => event.type === "RUN_ERROR")).toBe(true);
    expect(events.some((event) => event.type === "RUN_FINISHED")).toBe(false);
    const error = events.find((event) => event.type === "RUN_ERROR");
    expect(error?.message).toBeTruthy();
    expect(RunErrorEventSchema.safeParse(error).success).toBe(true);
  });

  test("CORS preflight allows a chrome-extension origin", async () => {
    const script = scriptedLlm(readThenRender());
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "OPTIONS",
      headers: {
        origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        "access-control-request-method": "POST",
      },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
    );
  });

  test("accepts canonical a2uiAction.userAction and answers with a run", async () => {
    const script = scriptedLlm([[{ type: "text", text: "Order accepted." }, { type: "finish", usage: USAGE }]]);
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        runInput({
          messages: [],
          forwardedProps: {
            a2uiRendererCapabilities: { "1.0": { supportedCatalogIds: [CATALOG_ID] } },
            a2uiAction: {
              userAction: {
                name: "order_submit",
                surfaceId: "main",
                sourceComponentId: "submit",
                context: { client: "Romashka" },
              },
            },
          },
        }),
      ),
    });
    expect(res.status).toBe(200);
    const events = await sseEvents(res);
    expect(events[0]?.type).toBe("RUN_STARTED");
    expect(events.at(-1)?.type).toBe("RUN_FINISHED");
    expect(events.some((event) => event.type === "RUN_ERROR")).toBe(false);
    const userTexts = script.requests[0]?.messages.filter((message) => message.role === "user") ?? [];
    expect(userTexts.some((message) => message.content.includes("order_submit"))).toBe(true);
  });

  test("accepts the legacy flat a2uiAction form", async () => {
    const script = scriptedLlm([[{ type: "text", text: "Order accepted." }, { type: "finish", usage: USAGE }]]);
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        runInput({
          messages: [],
          forwardedProps: {
            a2uiRendererCapabilities: { "1.0": { supportedCatalogIds: [CATALOG_ID] } },
            a2uiAction: { name: "order_submit", surfaceId: "main", context: { client: "Romashka" } },
          },
        }),
      ),
    });
    expect(res.status).toBe(200);
    const events = await sseEvents(res);
    expect(events.some((event) => event.type === "RUN_ERROR")).toBe(false);
  });

  test("a malformed a2uiAction is 400 before the stream opens", async () => {
    const script = scriptedLlm(readThenRender());
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        runInput({
          forwardedProps: { a2uiRendererCapabilities: { "1.0": { supportedCatalogIds: [CATALOG_ID] } }, a2uiAction: {} },
        }),
      ),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("a2uiAction");
  });

  test("an action with proposalId executes the stored proposal and includes the result in the turn", async () => {
    const scripted = scriptedLlm([
      [
        { type: "tool-call", id: "c1", name: "CreateRefund", args: { overrides: { orderId: "o-42", amount: 5 }, userFields: ["reason"] } },
        { type: "finish", usage: USAGE },
      ],
      [{ type: "text", text: "Proposal created." }, { type: "finish", usage: USAGE }],
      [{ type: "text", text: "Refund executed." }, { type: "finish", usage: USAGE }],
    ]);
    let proposalId = "";
    const app = createServer(deps(scripted.llm, {
      target: () => BUNDLE_WITH_WRITE,
      fetchImpl: async (url: string) => {
        if (url.includes("/refunds")) {
          return { status: 201, headers: { forEach: () => {} }, text: async () => JSON.stringify({ id: "r-9", status: "succeeded" }) };
        }
        return { status: 200, headers: { forEach: () => {} }, text: async () => "{}" };
      },
    }));
    // First run composes a proposal (no target HTTP); the tool result in the second LLM request carries it.
    await (await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runInput()),
    })).text();
    const toolMessage = scripted.requests[1]?.messages.find((message) => message.role === "tool");
    const match = /proposal (p-CreateRefund-[a-z0-9-]+)/.exec(toolMessage?.role === "tool" ? toolMessage.content : "");
    proposalId = match?.[1] ?? "";
    expect(proposalId.length).toBeGreaterThan(0);
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        runInput({
          runId: "r2",
          messages: [],
          forwardedProps: {
            a2uiRendererCapabilities: { "1.0": { supportedCatalogIds: [CATALOG_ID] } },
            a2uiAction: {
              userAction: { name: "confirm", surfaceId: "main", context: { proposalId, reason: "damaged" } },
            },
          },
        }),
      ),
    });
    expect(res.status).toBe(200);
    const events = await sseEvents(res);
    expect(events.some((event) => event.type === "RUN_ERROR")).toBe(false);
    const lastUser = scripted.requests[2]?.messages.filter((message) => message.role === "user").at(-1);
    expect(lastUser?.role === "user" ? lastUser.content : "").toContain("executed successfully");
  });

  test("session keeps the dialog when a client sends only the new message", async () => {
    const script = scriptedLlm([
      [{ type: "text", text: "Запомнил." }, { type: "finish", usage: USAGE }],
      [{ type: "text", text: "Вас зовут Василий." }, { type: "finish", usage: USAGE }],
    ]);
    const app = createServer(deps(script.llm));
    const headers = { "content-type": "application/json", accept: "text/event-stream" };
    await (
      await app.request("/awp", {
        method: "POST",
        headers,
        body: JSON.stringify(
          runInput({ runId: "r1", messages: [{ id: "m1", role: "user", content: "Меня зовут Василий." }] }),
        ),
      })
    ).text();
    await (
      await app.request("/awp", {
        method: "POST",
        headers,
        body: JSON.stringify(
          runInput({ runId: "r2", messages: [{ id: "m2", role: "user", content: "Как меня зовут?" }] }),
        ),
      })
    ).text();
    const dialog = (script.requests[1]?.messages ?? []).map((message) => `${message.role}:${message.content}`);
    expect(dialog).toContain("user:Меня зовут Василий.");
    expect(dialog).toContain("assistant:Запомнил.");
    expect(dialog.at(-1)).toBe("user:Как меня зовут?");
  });

  test("a client that sends the whole thread gets no duplicate history", async () => {
    const script = scriptedLlm([
      [{ type: "text", text: "Вас зовут Василий." }, { type: "finish", usage: USAGE }],
    ]);
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        runInput({
          runId: "r1",
          messages: [
            { id: "m1", role: "user", content: "Меня зовут Василий." },
            { id: "a1", role: "assistant", content: "Запомнил." },
            { id: "m2", role: "user", content: "Как меня зовут?" },
          ],
        }),
      ),
    });
    await res.text();
    const userTexts = (script.requests[0]?.messages ?? [])
      .filter((message) => message.role === "user")
      .map((message) => message.content);
    expect(userTexts.filter((text) => text === "Меня зовут Василий.")).toHaveLength(1);
    expect(userTexts.at(-1)).toBe("Как меня зовут?");
  });
});
