import { describe, expect, test } from "bun:test";
import { BUN_IDLE_TIMEOUT_SECONDS, serveOptions } from "../src/serve";

describe("serveOptions", () => {
  test("idleTimeout уходит выше 10-секундного дефолта Bun и остаётся в пределах 255", () => {
    const fetch = (async () => new Response("ok")) as unknown as Parameters<typeof serveOptions>[1];
    const options = serveOptions(4096, fetch);
    expect(options.port).toBe(4096);
    expect(options.fetch).toBe(fetch);
    expect(options.idleTimeout).toBeGreaterThan(10);
    expect(options.idleTimeout).toBeLessThanOrEqual(255);
    expect(options.idleTimeout).toBe(BUN_IDLE_TIMEOUT_SECONDS);
  });
});
