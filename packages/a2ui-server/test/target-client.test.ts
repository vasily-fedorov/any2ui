import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_TIMEOUT_MS,
  targetRequest,
  TargetRequestError,
  TargetTimeoutError,
} from "../src/target/client";
import type {
  AbortSignalApi,
  AbortSignalLike,
  FetchLike,
  FetchResponseLike,
  RequestInitLike,
} from "../src/runtime";
import type { OperationDescriptor } from "../src/openapi/parser";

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

interface RecordedCall {
  url: string;
  init: RequestInitLike;
}

function fakeFetch(
  respond: (url: string, init: RequestInitLike) => FetchResponseLike,
): { fetch: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  return { fetch, calls };
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): FetchResponseLike {
  const entries = Object.entries(headers);
  return {
    status,
    headers: {
      forEach(callback: (value: string, key: string) => void): void {
        for (const [entryKey, entryValue] of entries) callback(entryValue, entryKey);
      },
    },
    text: async () => JSON.stringify(body),
  };
}

const TOKEN_ENV = "A2UI_TEST_TARGET_TOKEN";

interface ManualDeadline {
  signal: AbortSignalLike;
  api: AbortSignalApi;
  abort(): void;
}

/**
 * Deadline seam for timeout tests: hands out one signal the test can abort at
 * will, so classification is exercised without a clock, a timer or a sleep.
 */
function manualDeadline(): ManualDeadline {
  const state = { aborted: false };
  const signal: AbortSignalLike = {
    get aborted(): boolean {
      return state.aborted;
    },
  };
  return {
    signal,
    api: {
      timeout: () => signal,
    },
    abort(): void {
      state.aborted = true;
    },
  };
}

afterEach(() => {
  delete process.env[TOKEN_ENV];
});

describe("targetRequest", () => {
  test("подставляет path/query/header и Authorization из env", async () => {
    process.env.PETSTORE_TOKEN = "t";
    const fake = fakeFetch(() => jsonResponse({ ok: true }, 200, { etag: "W/1" }));
    const res = await targetRequest(
      { baseUrl: "http://x/api", auth: { type: "bearer", tokenEnv: "PETSTORE_TOKEN" } },
      op({
        id: "GetPet",
        method: "GET",
        path: "/pet/{petId}",
        parameters: [{ name: "petId", in: "path", required: true, schema: { type: "integer" } }],
      }),
      { params: { petId: 10 } },
      fake.fetch,
    );
    expect(fake.calls[0]!.url).toBe("http://x/api/pet/10");
    expect(fake.calls[0]!.init.headers!["Authorization"]).toBe("Bearer t");
    expect(res.status).toBe(200);
    expect(res.headers["etag"]).toBe("W/1");
    delete process.env.PETSTORE_TOKEN;
  });

  test("path values are URL-encoded", async () => {
    const fake = fakeFetch(() => jsonResponse({}));
    await targetRequest(
      { baseUrl: "http://x" },
      op({
        id: "GetBySlug",
        path: "/items/{slug}",
        parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }],
      }),
      { params: { slug: "a/b c" } },
      fake.fetch,
    );
    expect(fake.calls[0]!.url).toBe("http://x/items/a%2Fb%20c");
  });

  test("a missing required path param throws instead of leaving a placeholder", async () => {
    const fake = fakeFetch(() => jsonResponse({}));
    await expect(
      targetRequest(
        { baseUrl: "http://x" },
        op({
          id: "GetPet",
          path: "/pet/{petId}",
          parameters: [{ name: "petId", in: "path", required: true, schema: {} }],
        }),
        {},
        fake.fetch,
      ),
    ).rejects.toThrow(/"petId"/);
    expect(fake.calls).toHaveLength(0);
  });

  test("array query params repeat the name and undefined values are dropped", async () => {
    const fake = fakeFetch(() => jsonResponse([]));
    await targetRequest(
      { baseUrl: "http://x/api" },
      op({
        id: "FindPets",
        path: "/pet/findByStatus",
        parameters: [
          { name: "status", in: "query", required: false, schema: { type: "array" } },
          { name: "limit", in: "query", required: false, schema: { type: "integer" } },
          { name: "page", in: "query", required: false, schema: { type: "integer" } },
        ],
      }),
      { params: { status: ["available", "sold"], limit: 10, page: undefined } },
      fake.fetch,
    );
    expect(fake.calls[0]!.url).toBe(
      "http://x/api/pet/findByStatus?status=available&status=sold&limit=10",
    );
  });

  test("declared header params are passed through, undeclared ones are not invented", async () => {
    const fake = fakeFetch(() => jsonResponse({}));
    await targetRequest(
      { baseUrl: "http://x" },
      op({
        id: "GetThing",
        path: "/thing",
        parameters: [
          { name: "X-Trace", in: "header", required: false, schema: { type: "string" } },
        ],
      }),
      { params: { "X-Trace": "abc" } },
      fake.fetch,
    );
    expect(fake.calls[0]!.init.headers!["X-Trace"]).toBe("abc");
  });

  test("an unknown parameter is an error naming it", async () => {
    const fake = fakeFetch(() => jsonResponse({}));
    await expect(
      targetRequest(
        { baseUrl: "http://x" },
        op({
          id: "GetPet",
          path: "/pet/{petId}",
          parameters: [{ name: "petId", in: "path", required: true, schema: {} }],
        }),
        { params: { petId: 10, extra: "no" } },
        fake.fetch,
      ),
    ).rejects.toThrow(TargetRequestError);
    expect(fake.calls).toHaveLength(0);
  });

  test("a POST body is JSON with content-type and the write effect", async () => {
    process.env[TOKEN_ENV] = "secret-token";
    const fake = fakeFetch(() => jsonResponse({ id: 1 }, 201));
    const res = await targetRequest(
      { baseUrl: "http://x/api", auth: { type: "bearer", tokenEnv: TOKEN_ENV } },
      op({ id: "AddPet", method: "POST", path: "/pet", effect: "create" }),
      { body: { name: "doggie", photoUrls: [] } },
      fake.fetch,
    );
    const call = fake.calls[0]!;
    expect(call.url).toBe("http://x/api/pet");
    expect(call.init.method).toBe("POST");
    expect(call.init.body).toBe('{"name":"doggie","photoUrls":[]}');
    expect(call.init.headers!["content-type"]).toBe("application/json");
    expect(call.init.headers!["Authorization"]).toBe("Bearer secret-token");
    expect(res.status).toBe(201);
    expect(res.json).toEqual({ id: 1 });
  });

  test("a read operation rejects a body", async () => {
    const fake = fakeFetch(() => jsonResponse({}));
    await expect(
      targetRequest(
        { baseUrl: "http://x" },
        op({ id: "GetPets", path: "/pet" }),
        { body: { nope: true } },
        fake.fetch,
      ),
    ).rejects.toThrow(TargetRequestError);
  });

  test("response header names are normalized to lower case", async () => {
    const fake = fakeFetch(() => jsonResponse({}, 200, { "Content-Type": "application/json", ETag: 'W/"2"' }));
    const res = await targetRequest(
      { baseUrl: "http://x" },
      op({ id: "GetPet", path: "/pet/1" }),
      {},
      fake.fetch,
    );
    expect(res.headers["content-type"]).toBe("application/json");
    expect(res.headers["etag"]).toBe('W/"2"');
  });

  test("a 404 returns status and json instead of throwing", async () => {
    const fake = fakeFetch(() =>
      jsonResponse({ message: "Pet not found" }, 404, { "content-type": "application/json" }),
    );
    const res = await targetRequest(
      { baseUrl: "http://x/api" },
      op({ id: "GetPet", path: "/pet/999" }),
      {},
      fake.fetch,
    );
    expect(res.status).toBe(404);
    expect(res.json).toEqual({ message: "Pet not found" });
  });

  test("a 422 keeps the field errors for the write path", async () => {
    const fake = fakeFetch(() =>
      jsonResponse({ errors: [{ field: "name", message: "required" }] }, 422),
    );
    const res = await targetRequest(
      { baseUrl: "http://x/api" },
      op({ id: "AddPet", method: "POST", path: "/pet", effect: "create" }),
      { body: {} },
      fake.fetch,
    );
    expect(res.status).toBe(422);
    expect(res.json).toEqual({ errors: [{ field: "name", message: "required" }] });
  });

  test("an empty response body yields undefined json", async () => {
    const fake = fakeFetch(() => ({
      status: 204,
      headers: { forEach: () => undefined },
      text: async () => "",
    }));
    const res = await targetRequest(
      { baseUrl: "http://x" },
      op({ id: "DeletePet", method: "DELETE", path: "/pet/1", effect: "delete" }),
      {},
      fake.fetch,
    );
    expect(res.status).toBe(204);
    expect(res.json).toBeUndefined();
  });

  test("a non-JSON error body is returned as text", async () => {
    const fake = fakeFetch(() => ({
      status: 500,
      headers: { forEach: () => undefined },
      text: async () => "boom",
    }));
    const res = await targetRequest(
      { baseUrl: "http://x" },
      op({ id: "GetPet", path: "/pet/1" }),
      {},
      fake.fetch,
    );
    expect(res.status).toBe(500);
    expect(res.json).toBe("boom");
  });

  test("a stalled body past the deadline is a TargetTimeoutError, not a raw DOMException", async () => {
    const gate = manualDeadline();
    const fetch: FetchLike = async (_url, init) => {
      expect(init.signal).toBe(gate.signal);
      return {
        status: 200,
        headers: { forEach: () => undefined },
        text: async () => {
          gate.abort();
          throw new DOMException("The operation timed out.", "TimeoutError");
        },
      };
    };
    const attempt = targetRequest(
      { baseUrl: "http://x" },
      op({ id: "GetPets", path: "/pet" }),
      { timeoutMs: 80 },
      fetch,
      gate.api,
    );
    await expect(attempt).rejects.toThrow(TargetTimeoutError);
    await expect(attempt).rejects.toThrow(/80ms/);
  });

  test("an aborted deadline classifies a plain Error with name Error as a timeout", async () => {
    const gate = manualDeadline();
    const fetch: FetchLike = async (_url, init) => {
      expect(init.signal).toBe(gate.signal);
      gate.abort();
      const error = new Error("socket closed");
      error.name = "Error";
      throw error;
    };
    const attempt = targetRequest(
      { baseUrl: "http://x" },
      op({ id: "GetPets", path: "/pet" }),
      {},
      fetch,
      gate.api,
    );
    await expect(attempt).rejects.toThrow(TargetTimeoutError);
    await expect(attempt).rejects.toThrow(/20000ms/);
  });

  test("a plain Error with a live signal propagates untouched", async () => {
    const gate = manualDeadline();
    const original = new TypeError("fetch failed");
    const fetch: FetchLike = async () => {
      throw original;
    };
    const attempt = targetRequest(
      { baseUrl: "http://x" },
      op({ id: "GetPets", path: "/pet" }),
      {},
      fetch,
      gate.api,
    );
    await expect(attempt).rejects.toBe(original);
    await expect(attempt).rejects.not.toBeInstanceOf(TargetTimeoutError);
  });

  test("name TimeoutError wins only when the signal did not fire (documented precedence)", async () => {
    const gate = manualDeadline();
    const fetch: FetchLike = async () => {
      const error = new Error("The operation timed out.");
      error.name = "TimeoutError";
      throw error;
    };
    const attempt = targetRequest(
      { baseUrl: "http://x" },
      op({ id: "GetPets", path: "/pet" }),
      { timeoutMs: 25 },
      fetch,
      gate.api,
    );
    await expect(attempt).rejects.toThrow(TargetTimeoutError);
    await expect(attempt).rejects.toThrow(/25ms/);
    expect(gate.signal.aborted).toBe(false);
  });

  test("every request init carries a live abort signal and the default is 20s", async () => {
    const signals: Array<{ aborted: boolean }> = [];
    const fetch: FetchLike = async (_url, init) => {
      if (init.signal !== undefined) signals.push(init.signal);
      return jsonResponse({});
    };
    const getPets = op({ id: "GetPets", path: "/pet" });
    await targetRequest({ baseUrl: "http://x" }, getPets, {}, fetch);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    expect(DEFAULT_TIMEOUT_MS).toBe(20_000);
  });

  test("a network failure throws rather than returning a status", async () => {
    const fetch: FetchLike = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(
      targetRequest({ baseUrl: "http://x" }, op({ id: "GetPets", path: "/pet" }), {}, fetch),
    ).rejects.toThrow("fetch failed");
  });

  test("a missing auth env var fails before the request", async () => {
    const fake = fakeFetch(() => jsonResponse({}));
    await expect(
      targetRequest(
        { baseUrl: "http://x", auth: { type: "bearer", tokenEnv: "A2UI_UNSET_TOKEN" } },
        op({ id: "GetPets", path: "/pet" }),
        {},
        fake.fetch,
      ),
    ).rejects.toThrow(/A2UI_UNSET_TOKEN/);
    expect(fake.calls).toHaveLength(0);
  });

  test("baseUrl trailing slash and query string compose correctly", async () => {
    const fake = fakeFetch(() => jsonResponse({}));
    await targetRequest(
      { baseUrl: "http://x/api/" },
      op({
        id: "FindPets",
        path: "/pet/findByStatus",
        parameters: [{ name: "status", in: "query", required: true, schema: {} }],
      }),
      { params: { status: "available" } },
      fake.fetch,
    );
    expect(fake.calls[0]!.url).toBe("http://x/api/pet/findByStatus?status=available");
  });

  test("the method is upper-cased and passed through", async () => {
    const fake = fakeFetch(() => jsonResponse({}));
    await targetRequest(
      { baseUrl: "http://x" },
      op({ id: "PatchPet", method: "patch", path: "/pet/1", effect: "update" }),
      {},
      fake.fetch,
    );
    expect(fake.calls[0]!.init.method).toBe("PATCH");
  });

  test("an Unsupported parameter location is rejected", async () => {
    const fake = fakeFetch(() => jsonResponse({}));
    await expect(
      targetRequest(
        { baseUrl: "http://x" },
        op({
          id: "GetPet",
          path: "/pet",
          parameters: [{ name: "cfg", in: "cookie", required: false, schema: {} }],
        }),
        { params: { cfg: "x" } },
        fake.fetch,
      ),
    ).rejects.toThrow(/cookie/);
  });
});
