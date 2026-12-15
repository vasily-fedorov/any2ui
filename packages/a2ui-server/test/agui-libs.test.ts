import { describe, expect, test } from "bun:test";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { AgentToRendererMessageSchema } from "@a2ui/web_core/v1_0";

describe("AG-UI and A2UI test validators", () => {
  test("RunAgentInputSchema accepts a minimal run input", () => {
    expect(
      RunAgentInputSchema.safeParse({ threadId: "t1", runId: "r1", messages: [] }).success,
    ).toBe(true);
  });

  test("AgentToRendererMessageSchema accepts a basic createSurface", () => {
    const op = {
      version: "1.0",
      createSurface: {
        surfaceId: "main",
        catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
        components: [{ id: "root", component: "Text", text: "hi" }],
      },
    };
    expect(AgentToRendererMessageSchema.safeParse(op).success).toBe(true);
  });
});
