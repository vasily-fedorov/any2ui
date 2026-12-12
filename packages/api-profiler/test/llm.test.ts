import { describe, expect, test } from "bun:test";
import { createOpenAiLlm, extractJson } from "../src/llm";
import type { FetchInitLike, FetchLike, FetchResponseLike } from "../src/runtime";

interface Recorded {
  url: string;
  body: Record<string, unknown>;
}

function fakeFetch(
  respond: (call: Recorded, index: number) => { status?: number; body: string },
): { fetchImpl: FetchLike; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchImpl: FetchLike = async (url: string, init?: FetchInitLike): Promise<FetchResponseLike> => {
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    calls.push({ url, body });
    const result = respond(calls[calls.length - 1]!, calls.length - 1);
    const status = result.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => result.body,
    };
  };
  return { fetchImpl, calls };
}

function completion(content: string, usage?: Record<string, number>): string {
  return JSON.stringify({
    choices: [{ message: { content } }],
    ...(usage === undefined ? {} : { usage }),
  });
}

const cfg = { baseUrl: "http://localhost:4000/v1/", apiKey: "test-key", model: "deepseek-flash" };

describe("createOpenAiLlm", () => {
  test("парсит чистый JSON с первой попытки", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: completion('{"ok":true}', { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }),
    }));
    const llm = createOpenAiLlm({ ...cfg, fetchImpl });

    const result = await llm.completeJson<{ ok: boolean }>("sys", "user");

    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://localhost:4000/v1/chat/completions");
    expect(calls[0]!.body["model"]).toBe("deepseek-flash");
    expect(calls[0]!.body["temperature"]).toBe(0);
    expect(calls[0]!.body["max_tokens"]).toBe(24000);
    expect(calls[0]!.body["response_format"]).toEqual({ type: "json_object" });

    expect(llm.usage?.()).toMatchObject({
      requests: 1,
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
      jsonModeRejected: false,
      braceExtractionUsed: false,
      retryUsed: false,
    });
  });

  test("снимает markdown-забор вокруг JSON", async () => {
    const { fetchImpl } = fakeFetch(() => ({ body: completion('```json\n{"ok":1}\n```') }));
    const llm = createOpenAiLlm({ ...cfg, fetchImpl });
    expect(await llm.completeJson<{ ok: number }>("s", "u")).toEqual({ ok: 1 });
    expect(llm.usage?.().braceExtractionUsed).toBe(false);
  });

  test("фолбэк: вытаскивает внешний {...} из прозы", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: completion('Вот результат:\n{"ok":2}\nГотово.'),
    }));
    const llm = createOpenAiLlm({ ...cfg, fetchImpl });

    expect(await llm.completeJson<{ ok: number }>("s", "u")).toEqual({ ok: 2 });
    expect(calls).toHaveLength(1);
    expect(llm.usage?.().braceExtractionUsed).toBe(true);
  });

  test("maxTokens пробрасывается", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: completion('{"a":1}') }));
    const llm = createOpenAiLlm({ ...cfg, fetchImpl });
    await llm.completeJson("s", "u", { maxTokens: 1234 });
    expect(calls[0]!.body["max_tokens"]).toBe(1234);
  });

  test("шлюз отверг response_format → один повтор без него", async () => {
    const { fetchImpl, calls } = fakeFetch((_call, index) =>
      index === 0
        ? { status: 400, body: '{"error":"response_format is not supported"}' }
        : { body: completion('{"ok":3}') },
    );
    const llm = createOpenAiLlm({ ...cfg, fetchImpl });

    expect(await llm.completeJson<{ ok: number }>("s", "u")).toEqual({ ok: 3 });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body["response_format"]).toEqual({ type: "json_object" });
    expect(calls[1]!.body).not.toHaveProperty("response_format");

    const system = (calls[1]!.body["messages"] as Array<{ role: string; content: string }>)[0]!;
    expect(system.content).toContain("Return only JSON");

    expect(llm.usage?.()).toMatchObject({ jsonModeRejected: true, retryUsed: true, requests: 2 });
  });

  test("422 про response_format — тоже повод повторить без него", async () => {
    const { fetchImpl, calls } = fakeFetch((_call, index) =>
      index === 0
        ? { status: 422, body: '{"error":"Unrecognized request argument: response_format"}' }
        : { body: completion('{"ok":true}') },
    );
    const llm = createOpenAiLlm({ ...cfg, fetchImpl });
    expect(await llm.completeJson<{ ok: boolean }>("s", "u")).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    expect(llm.usage?.().jsonModeRejected).toBe(true);
  });

  test("429 — своя ошибка, без второго запроса и без jsonModeRejected", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      status: 429,
      body: '{"error":"rate limit exceeded"}',
    }));
    const llm = createOpenAiLlm({ ...cfg, fetchImpl });

    await expect(llm.completeJson("s", "u")).rejects.toThrow(/llm 429: .*rate limit/);
    expect(calls).toHaveLength(1);
    expect(llm.usage?.()).toMatchObject({ jsonModeRejected: false, retryUsed: false, requests: 1 });
  });

  test("503 на первой попытке → один повтор, затем успех", async () => {
    const { fetchImpl, calls } = fakeFetch((_call, index) =>
      index === 0
        ? { status: 503, body: '{"error":"upstream unavailable"}' }
        : { body: completion('{"ok":4}') },
    );
    const llm = createOpenAiLlm({ ...cfg, fetchImpl });

    expect(await llm.completeJson<{ ok: number }>("s", "u")).toEqual({ ok: 4 });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body["response_format"]).toEqual({ type: "json_object" });
    expect(llm.usage?.()).toMatchObject({
      jsonModeRejected: false,
      retryUsed: true,
      requests: 2,
    });
  });

  test("401 — своя ошибка, а не фантомный отказ json mode", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ status: 401, body: '{"error":"bad key"}' }));
    const llm = createOpenAiLlm({ ...cfg, fetchImpl });

    await expect(llm.completeJson("s", "u")).rejects.toThrow(/llm 401: .*bad key/);
    expect(calls).toHaveLength(1);
    expect(llm.usage?.()).toMatchObject({ jsonModeRejected: false, retryUsed: false });
  });

  test("400 не про response_format — не маскируется под отказ json mode", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      status: 400,
      body: '{"error":"context length exceeded"}',
    }));
    const llm = createOpenAiLlm({ ...cfg, fetchImpl });

    await expect(llm.completeJson("s", "u")).rejects.toThrow(/context length exceeded/);
    expect(calls).toHaveLength(1);
    expect(llm.usage?.().jsonModeRejected).toBe(false);
  });

  test("не-JSON дважды → ошибка с фрагментом ответа", async () => {
    let index = 0;
    const { fetchImpl } = fakeFetch(() => {
      index += 1;
      return { body: completion(index === 1 ? "не json" : "снова не json") };
    });
    const llm = createOpenAiLlm({ ...cfg, fetchImpl });

    await expect(llm.completeJson("s", "u")).rejects.toThrow(/non-JSON payload: снова не json/);
    expect(llm.usage?.().retryUsed).toBe(true);
  });

  test("токены накапливаются между вызовами", async () => {
    const { fetchImpl } = fakeFetch(() => ({
      body: completion('{"ok":true}', { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }),
    }));
    const llm = createOpenAiLlm({ ...cfg, fetchImpl });
    await llm.completeJson("s", "u");
    await llm.completeJson("s", "u");
    expect(llm.usage?.()).toMatchObject({ requests: 2, inputTokens: 20, outputTokens: 10, totalTokens: 30 });
  });

  test("usage() возвращает копию, а не живой объект", async () => {
    const { fetchImpl } = fakeFetch(() => ({ body: completion("{}") }));
    const llm = createOpenAiLlm({ ...cfg, fetchImpl });
    await llm.completeJson("s", "u");
    const snapshot = llm.usage?.();
    await llm.completeJson("s", "u");
    expect(snapshot?.requests).toBe(1);
    expect(llm.usage?.().requests).toBe(2);
  });

  test("заголовок авторизации уходит на шлюз", async () => {
    let auth = "";
    const fetchImpl: FetchLike = async (_url, init) => {
      auth = init?.headers?.["Authorization"] ?? "";
      return { ok: true, status: 200, text: async () => completion("{}") };
    };
    await createOpenAiLlm({ ...cfg, fetchImpl }).completeJson("s", "u");
    expect(auth).toBe("Bearer test-key");
  });
});

describe("extractJson", () => {
  test("чистый JSON не помечается как извлечённый", () => {
    expect(extractJson('{"a":1}')).toEqual({ value: { a: 1 }, extracted: false });
  });

  test("пустая строка и мусор без скобок — undefined", () => {
    expect(extractJson("")).toBeUndefined();
    expect(extractJson("просто текст")).toBeUndefined();
  });

  test("сбалансированные скобки восстанавливаются, битые — нет", () => {
    expect(extractJson('text {"a":{"b":2}} tail')).toEqual({ value: { a: { b: 2 } }, extracted: true });
    expect(extractJson("text {broken tail")).toBeUndefined();
  });
});
