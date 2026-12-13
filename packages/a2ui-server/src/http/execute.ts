import type { Context, Hono } from "hono";
import type { HttpEnv } from "./context";
import { jsonError, sessionIdOf } from "./context";
import { executeProposal, undoProposal } from "../write/execute";
import type { ExecuteResult } from "../write/execute";

/**
 * `POST /api/execute` and `POST /api/undo` (design §7.2).
 *
 * Plain JSON, unlike `/api/chat`: a write is one call with one answer, and the next
 * chat turn refreshes the surface. Keeping that split means the confirmation UI
 * never has to parse a stream to learn whether the write ran.
 *
 * The status mapping is the contract encoded by `ExecuteResult`: a validation
 * failure that names fields belongs in the form (422), one that does not is a
 * client mistake (400), a conflict means re-read (409), and a target failure is
 * the server's report (502).
 */

interface WriteBody {
  sessionId: string;
  proposalId: string;
  values: Record<string, unknown>;
}

/** `{error}` on a bad body; both routes share the shape and the rules. */
function parseWriteBody(
  value: unknown,
  options: { values: boolean },
): { ok: true; body: WriteBody } | { ok: false; error: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "body must be a JSON object: { sessionId, proposalId }" };
  }
  const record = value as Record<string, unknown>;
  // Same rule as `/api/chat`: a session keeps one target, and a write must never
  // retarget the session that composed it.
  if (record["targetId"] !== undefined) {
    return {
      ok: false,
      error:
        'body must not carry "targetId": a proposal belongs to the session and target ' +
        "that composed it",
    };
  }
  const sessionId = sessionIdOf(value);
  if (sessionId === undefined) {
    return { ok: false, error: '"sessionId" must be a non-empty string' };
  }
  const proposalId = record["proposalId"];
  if (typeof proposalId !== "string" || proposalId.length === 0) {
    return { ok: false, error: '"proposalId" must be a non-empty string' };
  }

  const rawValues = record["values"];
  if (rawValues === undefined) {
    return { ok: true, body: { sessionId, proposalId, values: {} } };
  }
  if (typeof rawValues !== "object" || rawValues === null || Array.isArray(rawValues)) {
    return { ok: false, error: '"values" must be an object of field values when present' };
  }
  return { ok: true, body: { sessionId, proposalId, values: rawValues as Record<string, unknown> } };
}

/** The HTTP status and body one execute result maps to. */
function mapExecuteResult(result: ExecuteResult): { status: 200 | 400 | 409 | 422 | 502; body: unknown } {
  if (result.ok) {
    return { status: 200, body: { ok: true, result: result.result, undoAvailable: result.undoAvailable } };
  }
  if (result.kind === "validation") {
    return result.fieldErrors === undefined
      ? { status: 400, body: { error: result.message } }
      : { status: 422, body: { error: result.message, fieldErrors: result.fieldErrors } };
  }
  if (result.kind === "conflict") return { status: 409, body: { error: result.message } };
  return { status: 502, body: { error: result.message } };
}

async function readJson(c: Context): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

/**
 * Registers both write routes.
 *
 * The bundle is loaded from the session's own target, never from the request: an
 * execute can only run against the operations the composing turn was classified
 * with, or a proposal could be executed into a different API.
 */
export function mountExecute(app: Hono, env: HttpEnv): void {
  app.post("/api/execute", async (c) => {
    const raw = await readJson(c);
    if (!raw.ok) return jsonError(c, 400, "body must be JSON: { sessionId, proposalId, values? }");
    const parsed = parseWriteBody(raw.value, { values: true });
    if (!parsed.ok) return jsonError(c, 400, parsed.error);

    const session = env.sessions.get(parsed.body.sessionId);
    if (session === undefined) {
      return jsonError(
        c,
        400,
        `unknown session "${parsed.body.sessionId}"; open /api/chat first`,
      );
    }

    let bundle: Awaited<ReturnType<HttpEnv["deps"]["target"]>>;
    try {
      bundle = await env.deps.target(session.targetId);
    } catch (error) {
      return jsonError(c, 404, (error as Error).message);
    }

    const result = await executeProposal({
      session,
      proposalId: parsed.body.proposalId,
      values: parsed.body.values,
      cfg: bundle.config,
      operations: bundle.operations,
      fetchImpl: env.fetchImpl,
      signalFactory: env.signal,
      now: env.now,
    });

    const mapped = mapExecuteResult(result);
    return c.json(mapped.body, mapped.status);
  });

  app.post("/api/undo", async (c) => {
    const raw = await readJson(c);
    if (!raw.ok) return jsonError(c, 400, "body must be JSON: { sessionId, proposalId }");
    const parsed = parseWriteBody(raw.value, { values: false });
    if (!parsed.ok) return jsonError(c, 400, parsed.error);

    const session = env.sessions.get(parsed.body.sessionId);
    if (session === undefined) {
      return jsonError(
        c,
        400,
        `unknown session "${parsed.body.sessionId}"; open /api/chat first`,
      );
    }

    let bundle: Awaited<ReturnType<HttpEnv["deps"]["target"]>>;
    try {
      bundle = await env.deps.target(session.targetId);
    } catch (error) {
      return jsonError(c, 404, (error as Error).message);
    }

    const result = await undoProposal({
      session,
      proposalId: parsed.body.proposalId,
      cfg: bundle.config,
      operations: bundle.operations,
      fetchImpl: env.fetchImpl,
      signalFactory: env.signal,
      now: env.now,
    });

    return result.ok
      ? c.json({ ok: true, message: result.message }, 200)
      : c.json({ ok: false, error: result.message }, 409);
  });
}
