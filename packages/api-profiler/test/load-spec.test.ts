import { describe, expect, test } from "bun:test";
import { loadSpecText, SpecFetchTimeoutError } from "../src/load-spec";
import type { FetchInitLike, FetchLike, FetchResponseLike } from "../src/runtime";

/** A fetch that never resolves on its own; only the abort signal ends it. */
function hangingFetch(): FetchLike {
  return async (_url: string, init?: FetchInitLike): Promise<FetchResponseLike> => {
    const signal = init?.signal;
    return await new Promise<FetchResponseLike>((_resolve, reject) => {
      const stop = setTimeout(() => reject(new Error("aborted")), 2_000);
      const onAbort = (): void => {
        clearTimeout(stop);
        reject(new Error("aborted"));
      };
      if (signal?.aborted === true) onAbort();
      else signal?.addEventListener?.("abort", onAbort);
    });
  };
}

describe("loadSpecText", () => {
  test("зависший URL — отдельная ошибка таймаута с длительностью", async () => {
    await expect(
      loadSpecText("http://127.0.0.1:1/hang.yaml", { fetchImpl: hangingFetch(), timeoutMs: 50 }),
    ).rejects.toThrow(/timed out after 50ms/);
  });

  test("таймаут — SpecFetchTimeoutError, а не общая ошибка", async () => {
    let caught: unknown;
    try {
      await loadSpecText("http://127.0.0.1:1/hang.yaml", {
        fetchImpl: hangingFetch(),
        timeoutMs: 30,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SpecFetchTimeoutError);
  });

  test("HTTP 404 называет источник и статус", async () => {
    const fetchImpl: FetchLike = async () => ({
      ok: false,
      status: 404,
      text: async () => "missing",
    });
    await expect(
      loadSpecText("http://example.test/spec.yaml", { fetchImpl, timeoutMs: 1_000 }),
    ).rejects.toThrow(/failed to fetch spec from http:\/\/example\.test\/spec\.yaml: HTTP 404/);
  });

  test("не-таймаутовый сетевой сбой не выдаётся за таймаут", async () => {
    const fetchImpl: FetchLike = async () => {
      throw new Error("ECONNREFUSED");
    };
    await expect(
      loadSpecText("http://example.test/spec.yaml", { fetchImpl, timeoutMs: 1_000 }),
    ).rejects.toThrow(/ECONNREFUSED/);
  });
});
