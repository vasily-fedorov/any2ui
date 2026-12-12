import { type FetchLike, runtimeFetch } from "./runtime";

/** The LLM seam. Tests inject a fake; the CLI wires the real gateway. */
export interface Llm {
  completeJson<T>(system: string, user: string, opts?: { maxTokens?: number }): Promise<T>;
  /** Optional because injected fakes need not account for anything. */
  usage?(): LlmUsage;
}

export interface LlmUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** The gateway rejected `response_format: json_object` and answered a plain request. */
  jsonModeRejected: boolean;
  /** The payload was parsed out of surrounding text, not as-is. */
  braceExtractionUsed: boolean;
  /** The single extra attempt with an explicit "return only JSON" instruction fired. */
  retryUsed: boolean;
}

export interface OpenAiLlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Injection point for tests; defaults to the host `fetch`. */
  fetchImpl?: FetchLike;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string | null } | null } | null> | null;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
}

const RETRY_INSTRUCTION =
  "\n\nReturn only JSON. No prose, no explanation, no markdown code fences.";

/**
 * Strips a leading markdown fence when the model wrapped the payload. Handles
 * both ```json and bare ``` openers, then trims.
 */
function stripFences(raw: string): string {
  const text = raw.trim();
  if (!text.startsWith("```")) return text;
  const withoutOpen = text.slice(3).replace(/^[a-zA-Z0-9_-]*\r?\n?/, "");
  const closing = withoutOpen.lastIndexOf("```");
  return (closing >= 0 ? withoutOpen.slice(0, closing) : withoutOpen).trim();
}

/**
 * Attempts strict parse, then the outermost `{...}` slice. Returns whether the
 * second path was needed so the caller can report fallback usage.
 */
export function extractJson(raw: string): { value: unknown; extracted: boolean } | undefined {
  const text = stripFences(raw);
  if (text.length === 0) return undefined;
  try {
    return { value: JSON.parse(text), extracted: false };
  } catch {
    // Fall through to brace extraction: models sometimes narrate around JSON.
  }
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first < 0 || last <= first) return undefined;
  try {
    return { value: JSON.parse(text.slice(first, last + 1)), extracted: true };
  } catch {
    return undefined;
  }
}

class LlmRequestError extends Error {
  override name = "LlmRequestError";
  constructor(
    message: string,
    readonly status: number,
    readonly detail: string,
  ) {
    super(message);
  }
}

/**
 * A 4xx only justifies dropping `response_format` when it plausibly *is* about
 * `response_format`. Any other client error (401, 404, 429, ...) is a real
 * failure and must surface as itself rather than masquerade as "json mode
 * rejected" and fire a second doomed request.
 */
function isJsonModeRejection(error: LlmRequestError): boolean {
  if (error.status !== 400 && error.status !== 422) return false;
  return /response_?format|json_object|json mode/i.test(error.detail);
}

/**
 * OpenAI-compatible chat client with the gateway's JSON handling made
 * explicit: `response_format: json_object` is a best-effort attempt, parsing
 * falls back to the outermost object, and one plain retry with a stricter
 * instruction covers gates that reject or ignore JSON mode.
 */
export function createOpenAiLlm(cfg: OpenAiLlmConfig): Llm {
  const doFetch = cfg.fetchImpl ?? runtimeFetch;
  const usage: LlmUsage = {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    jsonModeRejected: false,
    braceExtractionUsed: false,
    retryUsed: false,
  };

  const endpoint = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  async function request(
    system: string,
    user: string,
    maxTokens: number,
    jsonMode: boolean,
  ): Promise<{ content: string; parsed: { value: unknown; extracted: boolean } }> {
    usage.requests += 1;
    const body: Record<string, unknown> = {
      model: cfg.model,
      temperature: 0,
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    };
    if (jsonMode) body["response_format"] = { type: "json_object" };

    const response = await doFetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new LlmRequestError(`llm ${response.status}: ${detail}`, response.status, detail);
    }

    const payload = JSON.parse(await response.text()) as ChatCompletionResponse;
    usage.inputTokens += payload.usage?.prompt_tokens ?? 0;
    usage.outputTokens += payload.usage?.completion_tokens ?? 0;
    if (typeof payload.usage?.total_tokens === "number") {
      usage.totalTokens += payload.usage.total_tokens;
    } else {
      usage.totalTokens += (payload.usage?.prompt_tokens ?? 0) + (payload.usage?.completion_tokens ?? 0);
    }

    const content = payload.choices?.[0]?.message?.content ?? "";
    const parsed = extractJson(content);
    if (parsed === undefined) {
      throw new Error(`llm returned non-JSON payload: ${content.slice(0, 200)}`);
    }
    if (parsed.extracted) usage.braceExtractionUsed = true;
    return { content, parsed };
  }

  return {
    async completeJson<T>(system: string, user: string, opts?: { maxTokens?: number }): Promise<T> {
      const maxTokens = opts?.maxTokens ?? 24000;

      let first: { content: string; parsed: { value: unknown; extracted: boolean } } | undefined;
      try {
        first = await request(system, user, maxTokens, true);
      } catch (error) {
        if (error instanceof LlmRequestError && isJsonModeRejection(error)) {
          usage.jsonModeRejected = true;
        } else if (error instanceof LlmRequestError) {
          // Auth, not-found, rate-limit, server fault: this is the real error.
          throw error;
        }
      }

      if (first !== undefined) return first.parsed.value as T;

      usage.retryUsed = true;
      const second = await request(system + RETRY_INSTRUCTION, user, maxTokens, false);
      return second.parsed.value as T;
    },

    usage(): LlmUsage {
      return { ...usage };
    },
  };
}
