import { describe, expect, test } from "bun:test";
import { catalog, catalogComponentNames } from "../src/render/catalog";
import { componentReference, renderLayoutDescription } from "../src/render/reference";
import { RENDER_LAYOUT_TOOL, runTurn } from "../src/orchestrator/chat";
import type { LlmEvent, LlmStream, TurnContext } from "../src/orchestrator/chat";
import type { TargetConfig } from "../src/config";
import { createSessionStore } from "../src/session/store";

/**
 * The reference is derived from the catalog, so it may not drift from it. These
 * assertions are about machine-consumed structure — every catalog component is
 * present, and the property names a run actually needs are reachable — not about
 * any wording.
 */
describe("componentReference", () => {
  const lines = componentReference().split("\n");
  const byName = new Map(
    lines.map((line) => [line.slice(0, line.indexOf("(")), line] as const),
  );

  test("every catalog component has exactly one line", () => {
    expect([...byName.keys()].sort()).toEqual([...catalogComponentNames].sort());
    expect(lines).toHaveLength(catalogComponentNames.length);
  });

  test("each line names the envelope and the component's own required properties", () => {
    for (const name of catalogComponentNames) {
      const line = byName.get(name);
      expect(line).toBeDefined();
      const signature = line?.slice(line.indexOf("(") + 1, line.indexOf(")"));
      expect(signature?.split(",")).toContain("component");
      const schema = catalog.components[name];
      const required = Array.isArray(schema?.["required"])
        ? schema["required"].filter((entry): entry is string => typeof entry === "string")
        : [];
      for (const property of required) {
        expect(signature?.split(",")).toContain(property);
      }
    }
  });

  test("DataTable shows the exact property names the model guessed wrong without it", () => {
    const line = byName.get("DataTable");
    expect(line).toContain("columns: array");
    expect(line).toContain("rows:");
    expect(line).toContain("columns.{key!,label!,type}");
    expect(line).toContain('component: "DataTable"');
    expect(line).not.toContain("dataset:");
    expect(line).not.toContain("field:");
  });

  test("allOf-composed components are not empty", () => {
    for (const name of ["Button", "TextField", "CheckBox"]) {
      const line = byName.get(name);
      const signature = line?.slice(line.indexOf("(") + 1, line.indexOf(")"));
      expect(signature?.split(",").length).toBeGreaterThan(1);
    }
    expect(byName.get("Button")).toContain("child: component-id");
  });

  test("ChildList and dynamic bindings are described, not left as any", () => {
    expect(byName.get("Column")).toContain("id-list-or-{componentId,path}");
    expect(byName.get("Text")).toContain("string-or-@path");
  });

  test("the reference is stable across calls", () => {
    expect(componentReference()).toBe(componentReference());
  });
});

// ---------------------------------------------------------------------------
// Fix round 1, minor 10: the tool the orchestrator sends actually carries the
// reference. Asserting `componentReference()` only guards the generator; this
// guards the wiring between it and the request.
// ---------------------------------------------------------------------------

describe("render_layout tool description", () => {
  const CONFIG: TargetConfig = {
    id: "petstore",
    title: "Petstore",
    openapiPath: "/specs/petstore.yaml",
    baseUrl: "http://target.test/api/v3",
    processPaths: [],
    models: { render: "render-model", plan: "plan-model" },
    allow: { methods: ["GET"], paths: ["*"] },
  };

  test("the request's render_layout description contains the component reference", async () => {
    const captured: { tools: readonly { name: string; description: string }[] }[] = [];
    const llm: LlmStream = {
      async *stream(request): AsyncGenerator<LlmEvent, void, void> {
        captured.push({ tools: request.tools });
        yield { type: "text", text: "ok" };
        yield { type: "finish", usage: { promptTokens: 1, completionTokens: 1, cacheHitTokens: 0 } };
      },
    };
    const ctx: TurnContext = {
      session: createSessionStore().getOrCreate("s1", "petstore"),
      config: CONFIG,
      processes: [],
      operations: [],
      messages: [{ role: "user", text: "hi" }],
      model: "render-model",
      llmClient: llm,
      now: () => 0,
      metricSink: () => {},
    };
    for await (const _chunk of runTurn(ctx)) void _chunk;

    const spec = captured[0]?.tools.find((tool) => tool.name === RENDER_LAYOUT_TOOL);
    expect(spec).toBeDefined();
    expect(spec!.description).toContain(componentReference());
    expect(spec!.description).toBe(renderLayoutDescription());
  });
});
