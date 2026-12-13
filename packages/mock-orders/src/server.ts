import type { Hono } from "hono";
import { createApp } from "./app";

/**
 * The process entry point: binds `:8090` and nothing else.
 *
 * `src` compiles with `types: []` (no Bun, no Node, no DOM), so the host globals
 * this file needs are declared locally and narrowly. Keeping them here means no
 * other module can reach `Bun`, `process` or `console`, which is what makes the
 * rest of the package testable in a plain Bun process without a port.
 */

interface BunServer {
  port: number;
  stop(): void;
}

type AppFetch = (request: Parameters<Hono["fetch"]>[0]) => ReturnType<Hono["fetch"]>;

interface BunServeOptions {
  port: number;
  fetch: AppFetch;
}

declare const Bun: { serve(options: BunServeOptions): BunServer };
declare const process: { env: Record<string, string | undefined> };
declare const console: { log(message: string): void };

/** `PORT` from the environment, else 8090; an unusable value falls back too. */
export function devPort(env: Record<string, string | undefined>): number {
  const raw = env["PORT"];
  if (raw === undefined || raw.length === 0) return 8090;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 8090;
}

const app = createApp();
const port = devPort(process.env);
const server = Bun.serve({ port, fetch: (request: Parameters<Hono["fetch"]>[0]) => app.fetch(request) });

// stdout, not a logger: this is the only line the mock prints, and `bun run dev`
// is expected to show where to curl without redirecting a log file.
console.log(`mock-orders listening on http://localhost:${server.port}`);
