import type { Hono } from "hono";

/**
 * The options `main.ts` hands to `Bun.serve`.
 *
 * Kept out of `main.ts` so the timeout choice is unit-testable: `main.ts`
 * declares `Bun.serve` locally and cannot be imported by a test.
 *
 * Bun's default `idleTimeout` is 10 seconds and applies while a response is
 * streaming, so a model turn that thinks longer than that is cut mid-stream
 * (`[Bun.serve]: request timed out after 10 seconds`). 255 is Bun's maximum
 * finite value; `0` would disable the timeout entirely and leave a dead
 * connection pinned forever.
 */
export const BUN_IDLE_TIMEOUT_SECONDS = 255;

type AppFetch = (
  request: Parameters<Hono["fetch"]>[0],
  env?: unknown,
  executionCtx?: unknown,
) => ReturnType<Hono["fetch"]>;

export interface BunServeOptions {
  port: number;
  idleTimeout: number;
  fetch: AppFetch;
}

export function serveOptions(port: number, fetch: AppFetch): BunServeOptions {
  return { port, idleTimeout: BUN_IDLE_TIMEOUT_SECONDS, fetch };
}
