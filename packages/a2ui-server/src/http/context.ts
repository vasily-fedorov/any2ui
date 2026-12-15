import type { ApiProfile, ProcessSpec, SessionState } from "@a2ui/shared-protocol";
import type { TargetConfig } from "../config";
import type { OperationDescriptor } from "../openapi/parser";
import type { LlmStream, StreamChunk } from "../orchestrator/chat";
import { runTurn } from "../orchestrator/chat";
import { createSessionStore } from "../session/store";
import type { SessionStore } from "../session/store";
import type { Context } from "hono";
import type { AbortSignalApi, FetchLike } from "../runtime";
import { runtimeAbortSignal, runtimeFetch } from "../runtime";
import { checkHealth, healthPart } from "../target/health";
import type { HealthSnapshot } from "../target/health";
import type { ServerUIMessage } from "./stream";

/** Everything one turn needs, derived from the target and the session. */
export interface TargetBundle {
  config: TargetConfig;
  operations: OperationDescriptor[];
  profile: ApiProfile | undefined;
  processes: ProcessSpec[];
  /**
   * Target-level process problems (no artefact, corrupt artefact). Kept next to
   * the bundle rather than logged and forgotten so a test can assert the degraded
   * mode; production logs the same strings at load time.
   */
  processWarnings?: string[];
}

export interface ServerDeps {
  /** Target lookup; `loadTarget` in production. Injected so tests skip the filesystem. */
  target: (targetId: string) => TargetBundle | Promise<TargetBundle>;
  /**
   * The switchable target ids; `listTargets` in production. The session switch
   * validates against this before calling `target`, so a caller-supplied id is an
   * allowlist entry or a `400`, never a path the loader reads.
   */
  targets?: () => readonly string[];
  sessions?: SessionStore;
  /** LLM factory per model name. Required for any route that runs a turn. */
  llm?: (model: string) => LlmStream;
  fetchImpl?: FetchLike;
  metricSink?: (line: string) => void;
  now?: () => number;
  defaultTargetId?: string;
  /** Deadline factory for the health probe; defaults to the host `AbortSignal`. */
  signal?: AbortSignalApi;
}

/** Shared state the route modules close over. */
export interface HttpEnv {
  sessions: SessionStore;
  fetchImpl: FetchLike;
  now: () => number;
  signal: AbortSignalApi;
  deps: ServerDeps;
}

export function createHttpEnv(deps: ServerDeps): HttpEnv {
  return {
    sessions: deps.sessions ?? createSessionStore(),
    fetchImpl: deps.fetchImpl ?? runtimeFetch,
    now: deps.now ?? (() => Date.now()),
    signal: deps.signal ?? runtimeAbortSignal,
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

export interface ParsedTurnMessages {
  messages: { role: "user" | "assistant"; text: string }[];
}

export type TurnMessagesResult = ({ ok: true } & ParsedTurnMessages) | { ok: false; error: string };

/**
 * Validates the client's `messages` before any of it reaches the orchestrator.
 *
 * The body is untrusted: `parts` may be absent (an assistant turn with only a
 * tool call has none to replay), but a non-array `parts`, a non-object message,
 * or a non-string text part is a client bug whose message must name the offending
 * index instead of surfacing as a `TypeError`. Only text parts are read: a tool
 * part from the client's own history would describe a server-side call the
 * orchestrator already recorded, and replaying it would duplicate the dataset
 * write.
 *
 * A turn must carry at least one non-empty user text part, because a turn
 * without user text spends a model call on nothing the user asked.
 */
export function parseTurnMessages(value: unknown): TurnMessagesResult {
  if (!Array.isArray(value)) {
    return { ok: false, error: '"messages" must be an array of UI messages' };
  }
  const out: { role: "user" | "assistant"; text: string }[] = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return { ok: false, error: `messages[${index}] must be an object {"role", "parts"}` };
    }
    const message = entry as Record<string, unknown>;
    const role = message["role"];
    if (role !== "user" && role !== "assistant") {
      return { ok: false, error: `messages[${index}].role must be "user" or "assistant"` };
    }
    const rawParts = message["parts"];
    if (rawParts !== undefined && !Array.isArray(rawParts)) {
      return { ok: false, error: `messages[${index}].parts must be an array when present` };
    }
    const parts: unknown[] = rawParts ?? [];
    const texts: string[] = [];
    for (const [partIndex, part] of parts.entries()) {
      if (typeof part !== "object" || part === null || Array.isArray(part)) {
        return { ok: false, error: `messages[${index}].parts[${partIndex}] must be an object` };
      }
      const record = part as Record<string, unknown>;
      if (record["type"] !== "text") continue;
      const text = record["text"];
      if (typeof text !== "string") {
        return {
          ok: false,
          error: `messages[${index}].parts[${partIndex}].text must be a string`,
        };
      }
      texts.push(text);
    }
    const joined = texts.join("\n");
    if (joined.trim().length === 0 && role === "assistant") continue;
    out.push({ role, text: joined });
  }
  // An assistant-only history is not a turn: there is nobody to answer, so the
  // model call would be spent on nothing the user asked.
  const hasUserText = out.some((message) => message.role === "user" && message.text.trim().length > 0);
  if (!hasUserText) {
    return { ok: false, error: '"messages" must contain a non-empty user text part' };
  }
  return { ok: true, messages: out };
}

export async function refreshHealth(
  env: HttpEnv,
  session: SessionState,
  bundle: TargetBundle,
): Promise<HealthSnapshot> {
  const snapshot = await checkHealth(bundle.config, env.fetchImpl, env.signal);
  session.health = {
    status: snapshot.status,
    checkedAt: new Date(env.now()).toISOString(),
    ...(snapshot.version === null ? {} : { version: snapshot.version }),
  };
  return snapshot;
}

/**
 * One turn as a live chunk stream.
 *
 * The route hands this generator straight to `streamResponse`, so a text delta
 * reaches the client before the turn finishes; collecting first would make
 * time-to-first-byte equal the whole turn. `health: true` prepends the probe a
 * brand-new session needs.
 */
export async function* openTurn(
  env: HttpEnv,
  session: SessionState,
  bundle: TargetBundle,
  messages: { role: "user" | "assistant"; text: string }[],
  options: { health?: boolean; surfaces?: boolean } = {},
): AsyncGenerator<StreamChunk, void, void> {
  const model = bundle.config.models.render;
  if (options.health === true) {
    yield healthPart(await refreshHealth(env, session, bundle));
  }
  yield* runTurn({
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
    surfaces: options.surfaces !== false,
  });
}

export { healthPart };
