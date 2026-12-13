import { describe, expect, test } from "bun:test";
import { HEALTH_NOT_DECLARED, HEALTH_TIMEOUT_MS, checkHealth } from "../src/target/health";
import type { AbortSignalApi, AbortSignalLike, FetchLike } from "../src/runtime";

/**
 * The health probe's deadline, tested without a clock.
 *
 * A hanging probe is modelled as a fetch that only settles when its signal
 * aborts, and the injected factory hands it an already-aborted signal. If the
 * signal never reached `fetch`, the probe would never settle at all — so a
 * `down` result here is proof the deadline is wired, not proof of a timer.
 */

/** A signal that reports aborted immediately; the deadline already elapsed. */
function expiredSignal(): AbortSignalLike {
  return { aborted: true };
}

function recordingSignalFactory(): { api: AbortSignalApi; timeouts: number[] } {
  const timeouts: number[] = [];
  return {
    timeouts,
    api: {
      timeout(ms: number): AbortSignalLike {
        timeouts.push(ms);
        return expiredSignal();
      },
    },
  };
}

/** Rejects exactly when the signal it was given reports aborted. */
function hangingFetch(): FetchLike {
  return async (_url: string, init) => {
    if (init.signal?.aborted === true) throw new Error("The operation was aborted");
    return { status: 200, headers: { forEach: () => {} }, text: async () => "{}" };
  };
}

describe("checkHealth deadline", () => {
  test("a hanging probe is classified down, not left pending", async () => {
    const factory = recordingSignalFactory();
    const snapshot = await checkHealth(
      { baseUrl: "http://target.test", healthPath: "/health" },
      hangingFetch(),
      factory.api,
    );
    expect(snapshot.status).toBe("down");
    expect(snapshot.httpStatus).toBeNull();
    expect(snapshot.message).toContain("aborted");
    expect(factory.timeouts).toEqual([HEALTH_TIMEOUT_MS]);
  });

  test("the deadline applies to the base-URL probe too", async () => {
    const factory = recordingSignalFactory();
    const snapshot = await checkHealth({ baseUrl: "http://target.test" }, hangingFetch(), factory.api);
    expect(snapshot.status).toBe("down");
    expect(factory.timeouts).toEqual([HEALTH_TIMEOUT_MS]);
  });

  test("an answering probe is unaffected by the deadline", async () => {
    const factory = recordingSignalFactory();
    const fetch: FetchLike = async () => ({
      status: 200,
      headers: { forEach: () => {} },
      text: async () => JSON.stringify({ version: "1.2.3" }),
    });
    const snapshot = await checkHealth(
      { baseUrl: "http://target.test", healthPath: "/health" },
      fetch,
      factory.api,
    );
    expect(snapshot.status).toBe("ok");
    expect(snapshot.version).toBe("1.2.3");
  });

  test("a 4xx on a declared health path is degraded, not down", async () => {
    // The server answered, so the target is reachable; only the health endpoint
    // is wrong. Calling that `down` would hide a live target behind a config bug.
    const fetch: FetchLike = async () => ({ status: 404, headers: { forEach: () => {} }, text: async () => "" });
    const snapshot = await checkHealth({ baseUrl: "http://target.test", healthPath: "/health" }, fetch);
    expect(snapshot.status).toBe("degraded");
    expect(snapshot.httpStatus).toBe(404);
    expect(snapshot.message.length).toBeGreaterThan(0);
  });

  test("no declared health path still reports unknown, never ok", async () => {
    const fetch: FetchLike = async () => ({ status: 204, headers: { forEach: () => {} }, text: async () => "" });
    const snapshot = await checkHealth({ baseUrl: "http://target.test" }, fetch);
    expect(snapshot.status).toBe("unknown");
    expect(snapshot.message).toBe(HEALTH_NOT_DECLARED);
  });
});
