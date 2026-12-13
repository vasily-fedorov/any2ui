import type { ApiProfile, ProcessSpec, SessionState } from "@a2ui/shared-protocol";
import type { TargetConfig } from "../config";
import type { OperationDescriptor } from "../openapi/parser";
import type { LlmStream, StreamChunk } from "../orchestrator/chat";
import { runTurn } from "../orchestrator/chat";
import { createSessionStore } from "../session/store";
import type { SessionStore } from "../session/store";
import type { Context } from "hono";
import type { FetchLike } from "../runtime";
import { runtimeFetch } from "../runtime";
import { checkHealth, healthPart } from "../target/health";
import type { HealthSnapshot } from "../target/health";
import type { ServerUIMessage } from "./stream";

/** Everything one turn needs, derived from the target and the session. */
export interface TargetBundle {
  config: TargetConfig;
  operations: OperationDescriptor[];
  profile: ApiProfile | undefined;
  processes: ProcessSpec[];
}

export interface ServerDeps {
  /** Target lookup; `loadTarget` in production. Injected so tests skip the filesystem. */
  target: (targetId: string) => TargetBundle | Promise<TargetBundle>;
  sessions?: SessionStore;
  /** LLM factory per model name. Required for any route that runs a turn. */
  llm?: (model: string) => LlmStream;
  fetchImpl?: FetchLike;
  metricSink?: (line: string) => void;
  now?: () => number;
  defaultTargetId?: string;
}

/** Shared state the route modules close over. */
export interface HttpEnv {
  sessions: SessionStore;
  fetchImpl: FetchLike;
  now: () => number;
  deps: ServerDeps;
}

export function createHttpEnv(deps: ServerDeps): HttpEnv {
  return {
    sessions: deps.sessions ?? createSessionStore(),
    fetchImpl: deps.fetchImpl ?? runtimeFetch,
    now: deps.now ?? (() => Date.now()),
    deps,
  };
}

export function llmFor(env: HttpEnv, model: string): LlmStream {
  if (env.deps.llm === undefined) {
    throw new Error("no llm factory configured; pass ServerDeps.llm");
  }
  return env.deps.llm(model);
}

/**
 * A JSON error response.
 *
 * Built through Hono's `Context.json` rather than a bare `new Response`: this
 * package's source program has no DOM lib (`types: []`), and Hono's own typed
 * response is the one shape every handler can return without naming that global.
 */
export function jsonError(c: Context, status: 400 | 404 | 500, message: string) {
  return c.json({ error: message }, status);
}

export function sessionIdOf(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const value = (body as Record<string, unknown>)["sessionId"];
  return typeof value === "string" ? value : undefined;
}

/**
 * Text of every text part, in order.
 *
 * Only text parts reach the orchestrator: a tool part from the client's own
 * history would describe a server-side call the orchestrator already recorded,
 * and replaying it would duplicate the dataset write.
 */
function textOf(message: ServerUIMessage): string {
  return message.parts
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

export function turnMessages(messages: readonly ServerUIMessage[]): { role: "user" | "assistant"; text: string }[] {
  const out: { role: "user" | "assistant"; text: string }[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = textOf(message);
    if (text.trim().length === 0 && message.role === "assistant") continue;
    out.push({ role: message.role, text });
  }
  return out;
}

export async function refreshHealth(
  env: HttpEnv,
  session: SessionState,
  bundle: TargetBundle,
): Promise<HealthSnapshot> {
  const snapshot = await checkHealth(bundle.config, env.fetchImpl);
  session.health = {
    status: snapshot.status,
    checkedAt: new Date(env.now()).toISOString(),
    ...(snapshot.version === null ? {} : { version: snapshot.version }),
  };
  return snapshot;
}

/** Runs one turn to completion and returns its chunks, ready for the SSE mapper. */
export async function collectTurn(
  env: HttpEnv,
  session: SessionState,
  bundle: TargetBundle,
  messages: { role: "user" | "assistant"; text: string }[],
): Promise<StreamChunk[]> {
  const model = bundle.config.models.render;
  const chunks: StreamChunk[] = [];
  for await (const chunk of runTurn({
    session,
    config: bundle.config,
    ...(bundle.profile === undefined ? {} : { profile: bundle.profile }),
    processes: bundle.processes,
    operations: bundle.operations,
    messages,
    model,
    llmClient: llmFor(env, model),
    ...(env.deps.fetchImpl === undefined ? {} : { fetchImpl: env.deps.fetchImpl }),
    ...(env.deps.metricSink === undefined ? {} : { metricSink: env.deps.metricSink }),
    now: env.now,
  })) {
    chunks.push(chunk);
  }
  return chunks;
}

export { healthPart };
