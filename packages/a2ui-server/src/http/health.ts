import type { Hono } from "hono";
import type { DataGoalsPart, DataHealthPart, SessionState } from "@a2ui/shared-protocol";
import { goalsPart } from "../orchestrator/chat";
import { adoptDefaultGoal } from "../process/progress";
import { healthPart } from "../target/health";
import type { HttpEnv, TargetBundle } from "./context";
import { jsonError, refreshHealth } from "./context";

/**
 * The read endpoints and the session snapshot shape.
 *
 * They live apart from `server.ts` because that file composes route families
 * while this one owns a payload: the snapshot now carries goals and steps, and a
 * shape with two consumers (a fresh load and a target switch) belongs next to its
 * siblings. `server.ts` still owns CORS and the error mapping, so both routes
 * behave as they did inline.
 */

/** One dataset as the client lists it: identity and provenance, never the rows. */
export interface SessionDatasetSummary {
  key: string;
  operationId: string;
  fetchedAt: string;
}

/**
 * The session snapshot `GET /api/session` returns and `POST /api/session/config`
 * echoes.
 *
 * One type, one shape: the client re-asserts its target on reload through the
 * switch and should not need a second parser for the answer. `goals` is the
 * `data-goals` data object itself (`{goals, activeGoal, steps}`), not a sibling
 * shape, so the rail is rebuilt after a reload by the reducer that already
 * consumes the stream part.
 */
export interface SessionPayload {
  sessionId: string;
  targetId: string;
  title: string;
  activeGoal: string | null;
  health: DataHealthPart;
  selectedRef: string | null;
  datasets: SessionDatasetSummary[];
  goals: DataGoalsPart["data"];
}

/**
 * Probes health and builds the payload for one loaded bundle.
 *
 * Health is always re-probed: a snapshot from before a switch, or from another
 * process, describes a server this request is not talking to. The goal adoption
 * runs after the probe so the rail's steps and the payload's `activeGoal` agree
 * on a target with exactly one process, which is the reload case the client
 * renders.
 */
export async function sessionPayload(
  env: HttpEnv,
  session: SessionState,
  bundle: TargetBundle,
): Promise<SessionPayload> {
  return payloadFrom(session, bundle, await refreshHealth(env, session, bundle));
}

/**
 * The payload from a probe the caller already ran.
 *
 * The switch probes once and then builds through here, so a switch that states
 * "health was re-probed" cannot silently probe a second time and report the
 * second answer as if it were the first.
 */
export function payloadFrom(
  session: SessionState,
  bundle: TargetBundle,
  snapshot: Awaited<ReturnType<typeof refreshHealth>>,
): SessionPayload {
  adoptDefaultGoal(session, bundle.processes);
  return {
    sessionId: session.id,
    targetId: session.targetId,
    title: bundle.config.title,
    activeGoal: session.activeGoal,
    health: healthPart(snapshot),
    selectedRef: session.screenContext.selectedRef,
    datasets: [...session.datasets.values()].map((entry) => ({
      key: entry.key,
      operationId: entry.operationId,
      fetchedAt: entry.fetchedAt,
    })),
    goals: goalsPart(session, bundle.profile, bundle.processes).data,
  };
}

/** `GET /api/session?sessionId=...`: the snapshot a page reload hydrates from. */
export function mountSessionReads(app: Hono, env: HttpEnv): void {
  app.get("/api/session", async (c) => {
    const id = c.req.query("sessionId");
    if (id === undefined) return jsonError(c, 400, "sessionId query parameter is required");
    const session = env.sessions.get(id);
    if (session === undefined) return jsonError(c, 400, `unknown session "${id}"; open /api/chat first`);

    let bundle: TargetBundle;
    try {
      bundle = await env.deps.target(session.targetId);
    } catch (error) {
      return jsonError(c, 404, (error as Error).message);
    }
    return c.json(await sessionPayload(env, session, bundle));
  });

  // The server's own liveness, not the target's: an unreachable target is a
  // session-card state, and this route must keep answering meanwhile.
  app.get("/api/health", (c) =>
    c.json({ status: "ok", service: "a2ui-server", time: new Date(env.now()).toISOString() }),
  );
}
