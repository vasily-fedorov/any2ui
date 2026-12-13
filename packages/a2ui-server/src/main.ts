import type { Hono } from "hono";
import { createServer, defaultDeps } from "./server";
import { createGatewayLlmStream, gatewayConfigFromEnv } from "./llm/gateway";
import { runtimeConsole, runtimeProcess } from "./runtime";
import { defaultTargetId } from "./config";

/**
 * The process entry point: a Hono server on `PORT` (4096 default) with the real
 * target loader and the gateway adapter. Everything testable lives in
 * `src/server.ts`; this file only binds a port.
 *
 * `Bun.serve` is referenced through a narrow local declaration because `src`
 * runs with `types: []` (see `src/runtime.ts`); the declare is right here, so it
 * cannot leak a Bun global into any other module.
 */
interface BunServer {
  port: number;
  stop(): void;
}

type AppFetch = (request: Parameters<Hono["fetch"]>[0], env?: unknown, executionCtx?: unknown) => ReturnType<Hono["fetch"]>;

interface BunServeOptions {
  port: number;
  fetch: AppFetch;
}

declare const Bun: { serve(options: BunServeOptions): BunServer };

/** `PORT` from the environment, else 4096. */
export function devPort(env: Record<string, string | undefined>): number {
  const raw = env["PORT"];
  if (raw === undefined || raw.length === 0) return 4096;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 4096;
}

const targetId = defaultTargetId();
const app = createServer(
  defaultDeps({
    defaultTargetId: targetId,
    llm: (model) => createGatewayLlmStream(gatewayConfigFromEnv(model)),
  }),
);

const port = devPort(runtimeProcess.env);
const server = Bun.serve({ port, fetch: (request) => app.fetch(request) });
runtimeConsole.error(`a2ui-server listening on http://localhost:${server.port} (target: ${targetId})`);
