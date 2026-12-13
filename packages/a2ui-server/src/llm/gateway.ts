import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { jsonSchema, streamText, tool } from "ai";
import type { LanguageModelUsage, ModelMessage, ToolSet } from "ai";
import { runtimeProcess } from "../runtime";
import type { LlmEvent, LlmRequest, LlmStream, LlmUsage } from "../orchestrator/chat";

/**
 * The AI-SDK adapter for `LlmStream`. This file is the only place the `ai`
 * package is used; the orchestrator stays on plain interfaces so its tests never
 * construct a provider.
 */

/** Default gateway from the plan §Global Constraints. */
export const DEFAULT_LLM_BASE_URL = "http://localhost:4000/v1";

export interface GatewayConfig {
  baseUrl: string;
  apiKey: string;
  /** Model name per turn; the orchestrator's `model` field wins when set. */
  model: string;
}

function jsonBodyInit(body: string | undefined): unknown {
  if (typeof body !== "string") return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/**
 * Adds `stream_options.include_usage` to a streamed chat-completions body.
 *
 * Measured, not assumed: with the stock provider the gateway returns
 * `totalUsage` as `{"inputTokenDetails":{},"outputTokenDetails":{}}` — no token
 * counts at all — because it emits usage only when the request opts in via
 * `stream_options.include_usage`, and the provider never sends that field. The
 * metric requirement (`promptTokens`, `cacheHitTokens`) is unsatisfiable without
 * this, so the body is rewritten here rather than the numbers being guessed.
 *
 * Pure and idempotent: it takes the request body text and returns the text to
 * send. A non-streamed body, a non-JSON body, or a body that names a different
 * `stream_options` is left exactly as-is.
 */
export function injectStreamUsage(body: string | undefined): string | undefined {
  const parsed = jsonBodyInit(body);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return body;
  const record = parsed as Record<string, unknown>;
  if (record["stream"] !== true) return body;
  const existing = record["stream_options"];
  if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) {
    return body;
  }
  record["stream_options"] = { include_usage: true };
  return JSON.stringify(record);
}

/**
 * The provider's own `fetch` option type, taken from its constructor.
 *
 * Naming the provider's signature rather than `typeof globalThis.fetch` keeps
 * the source program honest: it runs with `types: []` (see `src/runtime.ts`),
 * where that global is not declared, and the option is the only shape a caller
 * has to satisfy anyway.
 */
export type ProviderFetch = NonNullable<Parameters<typeof createOpenAICompatible>[0]["fetch"]>;

declare const fetch: ProviderFetch;

/**
 * Injects the usage opt-in into every streamed request and forwards it.
 *
 * Split out so the body rewrite is testable without a provider: a test calls
 * `injectStreamUsage` directly, and this wrapper is the only thing a live smoke
 * run needs.
 */
export function withStreamUsage(inner: ProviderFetch = fetch): ProviderFetch {
  const forward = inner as (
    input: Parameters<ProviderFetch>[0],
    init?: { body?: unknown } & Record<string, unknown>,
  ) => ReturnType<ProviderFetch>;
  const wrapper = async (
    input: Parameters<ProviderFetch>[0],
    init?: Parameters<ProviderFetch>[1],
  ) => {
    const requestInit = init as (Record<string, unknown> & { body?: unknown }) | null | undefined;
    const body = requestInit?.body;
    if (typeof body !== "string") return forward(input, init as Parameters<typeof forward>[1]);
    const rewritten = injectStreamUsage(body);
    if (rewritten === undefined || rewritten === body) {
      return forward(input, init as Parameters<typeof forward>[1]);
    }
    return forward(input, { ...requestInit, body: rewritten } as Parameters<typeof forward>[1]);
  };
  // The host `fetch` carries a `preconnect` helper Bun adds; a wrapper that only
  // forwards requests cannot supply it, and the provider never calls it.
  return wrapper as ProviderFetch;
}

/** `LanguageModelUsage` -> the orchestrator's three numbers. */
export function toLlmUsage(usage: LanguageModelUsage): LlmUsage {
  const promptTokens = usage.inputTokens ?? 0;
  const cacheHitTokens =
    usage.cachedInputTokens ?? usage.inputTokenDetails.cacheReadTokens ?? 0;
  return {
    promptTokens,
    completionTokens: usage.outputTokens ?? 0,
    cacheHitTokens,
  };
}

/** The orchestrator message list -> the provider's `ModelMessage` list. */
export function toModelMessages(messages: LlmRequest["messages"]): ModelMessage[] {
  return messages.map((message): ModelMessage => {
    if (message.role === "user") return { role: "user", content: message.content };
    if (message.role === "assistant") {
      const parts: Array<{ type: "text"; text: string } | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }> = [];
      if (message.content.length > 0) parts.push({ type: "text", text: message.content });
      for (const call of message.toolCalls) {
        parts.push({
          type: "tool-call",
          toolCallId: call.id,
          toolName: call.name,
          input: call.args,
        });
      }
      return { role: "assistant", content: parts };
    }
    return {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          output: { type: "text", value: message.content },
        },
      ],
    };
  });
}

/** The tool specs -> the provider's `ToolSet`. */
export function toToolSet(request: LlmRequest): ToolSet {
  return Object.fromEntries(
    request.tools.map((spec) => [
      spec.name,
      tool({
        description: spec.description,
        inputSchema: jsonSchema(spec.parametersJsonSchema),
      }),
    ]),
  );
}

/**
 * Streams one model step through the gateway.
 *
 * Every step runs with `toolChoice: "auto"`; tool execution stays on this side
 * because the orchestrator needs the digest, the dataset write and validation to
 * happen between steps.
 */
export function createGatewayLlmStream(cfg: GatewayConfig, fetchImpl?: ProviderFetch): LlmStream {
  const provider = createOpenAICompatible({
    name: "a2ui-gateway",
    baseURL: cfg.baseUrl.replace(/\/+$/, ""),
    apiKey: cfg.apiKey,
    fetch: withStreamUsage(fetchImpl),
  });

  return {
    stream(request: LlmRequest): AsyncIterable<LlmEvent> {
      const result = streamText({
        model: provider(cfg.model),
        system: request.system,
        messages: toModelMessages(request.messages),
        tools: toToolSet(request),
        temperature: 0,
      });
      return (async function* (): AsyncGenerator<LlmEvent, void, void> {
        for await (const part of result.fullStream) {
          if (part.type === "text-delta") {
            yield { type: "text", text: part.text };
          } else if (part.type === "tool-call") {
            yield { type: "tool-call", id: part.toolCallId, name: part.toolName, args: part.input };
          }
        }
        yield { type: "finish", usage: toLlmUsage(await result.totalUsage) };
      })();
    },
  };
}

/**
 * The gateway config from the environment, via the runtime seam.
 *
 * `LLM_BASE_URL` defaults to the plan's gateway; a missing `OPENAI_API_KEY` is
 * not an error here — the provider surfaces it at request time, and the server
 * must still start so `/api/health` can answer.
 */
export function gatewayConfigFromEnv(model: string): GatewayConfig {
  const env = runtimeProcess.env;
  const baseUrl = env["LLM_BASE_URL"];
  const apiKey = env["OPENAI_API_KEY"];
  return {
    baseUrl: baseUrl === undefined || baseUrl.length === 0 ? DEFAULT_LLM_BASE_URL : baseUrl,
    apiKey: apiKey ?? "",
    model,
  };
}
