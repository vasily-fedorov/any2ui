import type { Hono } from "hono";
import type { SessionState } from "@a2ui/shared-protocol";
import type { HttpEnv, TargetBundle } from "./context";
import { jsonError, refreshHealth, sessionIdOf } from "./context";
import { payloadFrom } from "./health";

/**
 * `POST /api/session/config { sessionId, targetId }`: the only way a session
 * changes target.
 *
 * `/api/chat` rejects a body `targetId` on purpose, so a switch has exactly one
 * door and one set of rules: a caller names an id, never a path. The id is
 * checked against the allowlist the server passes in (`listTargets()`, the config
 * directory) before the loader ever sees it, so `../../etc/passwd` cannot become a
 * read.
 */

/** `listTargets()` when the caller did not inject one; the switch must never widen it. */
export type TargetAllowlist = () => readonly string[];

interface SwitchBody {
  sessionId: string;
  targetId: string;
}

function parseSwitchBody(value: unknown): { ok: true; body: SwitchBody } | { ok: false; error: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "body must be a JSON object: { sessionId, targetId }" };
  }
  const record = value as Record<string, unknown>;
  const sessionId = sessionIdOf(value);
  // `/api/chat` rejects `""` with this same message; accepting it here would fall
  // through to "unknown session", which names the wrong problem.
  if (sessionId === undefined || sessionId.length === 0) {
    return { ok: false, error: '"sessionId" must be a non-empty string' };
  }
  const targetId = record["targetId"];
  if (typeof targetId !== "string" || targetId.length === 0) {
    return { ok: false, error: '"targetId" must be a non-empty string' };
  }
  return { ok: true, body: { sessionId, targetId } };
}

/**
 * Clears everything that described the previous target.
 *
 * A ref stored under petstore must never resolve against orders: the tables look
 * alike and the write paths differ, so a surviving key is a wrong-API write
 * waiting to happen rather than stale UI. `turns` is reset with the data because
 * the metric's per-session turn number would otherwise straddle two targets, and
 * the goal and the selection belong to surfaces the switch just discarded.
 */
function resetForTarget(session: SessionState, targetId: string): void {
  session.targetId = targetId;
  session.datasets.clear();
  session.proposals.clear();
  session.processProgress = {};
  session.screenContext.selectedRef = null;
  session.activeGoal = null;
  session.turns = 0;
}

/**
 * Registers the switch.
 *
 * A same-target request is answered with the full payload instead of being
 * refused: the client re-asserts its target on reload, and failing that would
 * clear a table nobody asked to clear.
 */
export function mountSessionConfig(app: Hono, env: HttpEnv, targets: TargetAllowlist): void {
  app.post("/api/session/config", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return jsonError(c, 400, "body must be JSON: { sessionId, targetId }");
    }
    const parsed = parseSwitchBody(raw);
    if (!parsed.ok) return jsonError(c, 400, parsed.error);

    const session = env.sessions.get(parsed.body.sessionId);
    if (session === undefined) {
      return jsonError(c, 400, `unknown session "${parsed.body.sessionId}"; open /api/chat first`);
    }

    const allowed = targets();
    if (!allowed.includes(parsed.body.targetId)) {
      return jsonError(
        c,
        400,
        `unknown target "${parsed.body.targetId}"; allowed targets: ${allowed.join(", ")}`,
      );
    }

    // The allowlist passed, but the target's spec or profile may still be
    // unreadable; that is a 404 because the entry exists and its file does not.
    let bundle: TargetBundle;
    try {
      bundle = await env.deps.target(parsed.body.targetId);
    } catch (error) {
      return jsonError(c, 404, (error as Error).message);
    }

    if (parsed.body.targetId !== session.targetId) {
      resetForTarget(session, parsed.body.targetId);
    }
    // Mutated in place, never re-created: the store keys the session by the id the
    // client is holding, and `getOrCreate` would hand back this same object
    // anyway. The probe is explicit so a switch proves it talked to the new target.
    const snapshot = await refreshHealth(env, session, bundle);
    return c.json(payloadFrom(session, bundle, snapshot));
  });
}
