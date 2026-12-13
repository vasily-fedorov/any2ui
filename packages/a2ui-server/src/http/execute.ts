import type { Context, Hono } from "hono";
import type { HttpEnv } from "./context";
import { jsonError, sessionIdOf } from "./context";
import { executeProposal, undoProposal } from "../write/execute";
import type { ExecuteResult } from "../write/execute";
import { markProgress } from "../process/progress";

/**
 * `POST /api/execute` and `POST /api/execute/:proposalId/undo` (design §6.6, §7.2).
 *
 * The undo path carries the proposal id because an undo is an operation *on one
 * proposal*: a body-supplied id would let a caller name a different proposal than
 * the URL, so the id lives in the path and a body copy must agree with it.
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
 * Parses the undo body, which carries only the session.
 *
 * A body `proposalId` that disagrees with the path is refused rather than
 * silently outranked, and `values` is refused because the compensation body is
 * the reverse of the recorded diff.
 */
function parseUndoBody(
  value: unknown,
  pathProposalId: string,
): { ok: true; sessionId: string } | { ok: false; error: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "body must be a JSON object: { sessionId }" };
  }
  const record = value as Record<string, unknown>;
  if (record["targetId"] !== undefined) {
    return {
      ok: false,
      error:
        'body must not carry "targetId": a proposal belongs to the session and target ' +
        "that composed it",
    };
  }
  if (record["values"] !== undefined) {
    return {
      ok: false,
      error: '"values" is not accepted for undo: the compensation body is the reverse of the diff',
    };
  }
  const bodyProposalId = record["proposalId"];
  if (bodyProposalId !== undefined && bodyProposalId !== pathProposalId) {
    return {
      ok: false,
      error: `"proposalId" in the body (${String(bodyProposalId)}) does not match the path (${pathProposalId})`,
    };
  }
  const sessionId = sessionIdOf(value);
  if (sessionId === undefined) return { ok: false, error: '"sessionId" must be a non-empty string' };
  return { ok: true, sessionId };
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
    const parsed = parseWriteBody(raw.value);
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
    // A confirmed write is the successful call a process step waits for: the
    // compose turn only froze a proposal, and composing is not the outcome the
    // prose describes. Marked here, after the target accepted it, so a refused
    // execute leaves every box untouched.
    if (result.ok) {
      const operationId = session.proposals.get(parsed.body.proposalId)?.operationId;
      if (operationId !== undefined) {
        for (const process of bundle.processes) {
          const previous = session.processProgress[process.id] ?? [];
          session.processProgress[process.id] = markProgress(process, previous, {
            operationId,
            result: result.result,
          });
        }
      }
    }
    return c.json(mapped.body, mapped.status);
  });

  app.post("/api/execute/:proposalId/undo", async (c) => {
    const proposalId = c.req.param("proposalId");
    const raw = await readJson(c);
    if (!raw.ok) return jsonError(c, 400, "body must be JSON: { sessionId }");
    const parsed = parseUndoBody(raw.value, proposalId);
    if (!parsed.ok) return jsonError(c, 400, parsed.error);

    const session = env.sessions.get(parsed.sessionId);
    if (session === undefined) {
      return jsonError(c, 400, `unknown session "${parsed.sessionId}"; open /api/chat first`);
    }
    // 404, not 409: an id this session never composed is a caller bug, and no
    // window or compensability question can even be asked about it.
    if (!session.proposals.has(proposalId)) {
      return jsonError(c, 404, `unknown proposal "${proposalId}" in session "${parsed.sessionId}"`);
    }

    let bundle: Awaited<ReturnType<HttpEnv["deps"]["target"]>>;
    try {
      bundle = await env.deps.target(session.targetId);
    } catch (error) {
      return jsonError(c, 404, (error as Error).message);
    }

    const result = await undoProposal({
      session,
      proposalId,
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
