import { describe, expect, test } from "bun:test";
import type { LanguageModelUsage } from "ai";
import { injectStreamUsage, toLlmUsage, toModelMessages, toToolSet, withStreamUsage } from "../src/llm/gateway";
import type { ProviderFetch } from "../src/llm/gateway";
import type { LlmRequest } from "../src/orchestrator/chat";

/**
 * The usage-injection guard.
 *
 * Measured against the gateway: a streamed request without
 * `stream_options.include_usage` comes back with no token counts at all, so the
 * metric requirement (`promptTokens`, `cacheHitTokens`) is unsatisfiable without
 * this rewrite. These assertions fail if the injection is removed, which is the
 * only way an offline test can protect a live-only behaviour.
 */
describe("stream usage injection", () => {
  test("streamed body gets stream_options.include_usage", () => {
    const body = JSON.stringify({ model: "m", stream: true, messages: [] });
    const rewritten = injectStreamUsage(body);
    const parsed = JSON.parse(rewritten ?? "{}") as Record<string, unknown>;
    expect(parsed["stream_options"]).toEqual({ include_usage: true });
    expect(parsed["stream"]).toBe(true);
    expect(parsed["model"]).toBe("m");
  });

  test("non-streamed body is untouched", () => {
    const body = JSON.stringify({ model: "m", messages: [] });
    const rewritten = injectStreamUsage(body);
    const parsed = JSON.parse(rewritten ?? "{}") as Record<string, unknown>;
    expect(parsed["stream"]).toBeUndefined();
    expect(parsed["stream_options"]).toBeUndefined();
    expect(rewritten).toBe(body);
  });

  test("stream: false is not treated as streamed", () => {
    const body = JSON.stringify({ model: "m", stream: false });
    expect(JSON.parse(injectStreamUsage(body) ?? "{}")["stream_options"]).toBeUndefined();
  });

  test("non-JSON and absent bodies pass through unchanged", () => {
    expect(injectStreamUsage(undefined)).toBeUndefined();
    expect(injectStreamUsage("not json")).toBe("not json");
    expect(injectStreamUsage("[1,2]")).toBe("[1,2]");
  });

  test("an explicit stream_options is preserved, not overwritten", () => {
    const body = JSON.stringify({ stream: true, stream_options: { include_usage: false } });
    expect(injectStreamUsage(body)).toBe(body);
  });
});

describe("withStreamUsage", () => {
  test("the wrapper rewrites the body it forwards, exactly once", async () => {
    const seen: unknown[] = [];
    const inner = (async (_input: Parameters<ProviderFetch>[0], init?: Parameters<ProviderFetch>[1]) => {
      seen.push(init?.body);
      return new Response(null, { status: 200 });
    }) as ProviderFetch;
    const wrapped = withStreamUsage(inner);
    await wrapped("http://gw/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ stream: true }),
    });
    const forwarded = JSON.parse(String(seen[0])) as Record<string, unknown>;
    expect(forwarded["stream_options"]).toEqual({ include_usage: true });
  });

  test("a request without a body is forwarded untouched", async () => {
    const seen: unknown[] = [];
    const inner = (async (_input: Parameters<ProviderFetch>[0], init?: Parameters<ProviderFetch>[1]) => {
      seen.push(init);
      return new Response(null, { status: 200 });
    }) as ProviderFetch;
    const wrapped = withStreamUsage(inner);
    await wrapped("http://gw/v1/chat/completions");
    expect(seen).toEqual([undefined]);
  });
});

describe("usage mapping", () => {
  test("provider usage maps to the three metric numbers", () => {
    const usage: LanguageModelUsage = {
      inputTokens: 1200,
      outputTokens: 30,
      totalTokens: 1230,
      cachedInputTokens: 1000,
      inputTokenDetails: { noCacheTokens: 200, cacheReadTokens: 1000, cacheWriteTokens: undefined },
      outputTokenDetails: { textTokens: 30, reasoningTokens: 0 },
    };
    expect(toLlmUsage(usage)).toEqual({ promptTokens: 1200, completionTokens: 30, cacheHitTokens: 1000 });
  });

  test("the empty usage the gateway returns without the opt-in becomes zeros, not NaN", () => {
    const usage: LanguageModelUsage = {
      inputTokens: undefined,
      outputTokens: undefined,
      totalTokens: undefined,
      inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined },
      outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
    };
    expect(toLlmUsage(usage)).toEqual({ promptTokens: 0, completionTokens: 0, cacheHitTokens: 0 });
  });
});

describe("adapter shapes", () => {
  const request: LlmRequest = {
    system: "s",
    messages: [
      { role: "user", content: "turn block" },
      { role: "assistant", content: "calling", toolCalls: [{ id: "c1", name: "GetPets", args: { params: {} } }] },
      { role: "tool", toolCallId: "c1", toolName: "GetPets", content: "3 rows" },
    ],
    tools: [{ name: "GetPets", description: "d", parametersJsonSchema: { type: "object" } }],
  };

  test("messages map to assistant tool-call and tool-result parts", () => {
    const messages = toModelMessages(request.messages);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
    const assistant = messages[1];
    expect(Array.isArray(assistant?.content)).toBe(true);
    const tool = messages[2];
    const part = Array.isArray(tool?.content) ? tool.content[0] : undefined;
    expect(part?.type).toBe("tool-result");
  });

  test("tool specs map to a ToolSet keyed by name", () => {
    const tools = toToolSet(request);
    expect(Object.keys(tools)).toEqual(["GetPets"]);
  });
});
