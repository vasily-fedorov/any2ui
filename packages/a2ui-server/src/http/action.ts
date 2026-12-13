import type { Hono } from "hono";
import { streamResponse } from "./stream";
import type { HttpEnv } from "./context";
import { jsonError, openTurn, sessionIdOf } from "./context";

/** The A2UI `action` a client sends (design §4.3). */
export interface ActionEnvelope {
  version: string;
  name: string;
  surfaceId: string;
  sourceComponentId: string;
  timestamp: string;
  context?: Record<string, unknown>;
}

/**
 * Accepts both envelopes the design names: `{sessionId, action: {...}}` and a
 * bare action whose `sessionId` sits beside it.
 */
export function actionOf(body: unknown): ActionEnvelope | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const record = body as Record<string, unknown>;
  const nested = record["action"];
  const candidate =
    typeof nested === "object" && nested !== null && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : record;
  if (typeof candidate["name"] !== "string" || typeof candidate["surfaceId"] !== "string") {
    return undefined;
  }
  const context = candidate["context"];
  return {
    version: typeof candidate["version"] === "string" ? candidate["version"] : "1.0",
    name: candidate["name"],
    surfaceId: candidate["surfaceId"],
    sourceComponentId:
      typeof candidate["sourceComponentId"] === "string" ? candidate["sourceComponentId"] : "",
    timestamp: typeof candidate["timestamp"] === "string" ? candidate["timestamp"] : "",
    ...(typeof context === "object" && context !== null && !Array.isArray(context)
      ? { context: context as Record<string, unknown> }
      : {}),
  };
}

/**
 * The user message an action stands for.
 *
 * `confirm` names the proposal; `select_row` names the row and yields the ref
 * the session records, so the next turn's block D can list it. Any other action
 * passes through by name so the model still sees what the user did.
 */
export function actionToTurn(action: ActionEnvelope): { text: string; selectedRef: string | null } {
  const context = action.context ?? {};
  if (action.name === "confirm") {
    const proposalId = typeof context["proposalId"] === "string" ? context["proposalId"] : "unknown";
    return { text: `The user confirmed proposal ${proposalId}.`, selectedRef: null };
  }
  if (action.name === "select_row") {
    const id = context["id"];
    const label = id === undefined ? "the selected row" : `row id=${String(id)}`;
    const entityType = typeof context["entityType"] === "string" ? context["entityType"] : "pet";
    return {
      text: `The user selected ${label} in the table.`,
      selectedRef: id === undefined ? null : `entity:${entityType}:${String(id)}`,
    };
  }
  return {
    text: `The user performed "${action.name}" on ${action.sourceComponentId}.`,
    selectedRef: null,
  };
}

/**
 * Registers `POST /api/action`: an action becomes one ordinary turn.
 *
 * Two validations, both `400`: the session must exist (an action cannot open
 * one) and the `surfaceId` must be the session's own surface — an action naming
 * a surface the session never built is a client bug, and accepting it would apply
 * a selection to the wrong screen context.
 */
export function mountAction(app: Hono, env: HttpEnv): void {
  app.post("/api/action", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return jsonError(c, 400, "body must be JSON: { sessionId, action }");
    }
    const sessionId = sessionIdOf(raw);
    const action = actionOf(raw);
    if (sessionId === undefined || action === undefined) {
      return jsonError(c, 400, "body must be JSON: { sessionId, action: { name, surfaceId, ... } }");
    }

    const session = env.sessions.get(sessionId);
    if (session === undefined) {
      return jsonError(c, 400, `unknown session "${sessionId}"; open /api/chat first`);
    }
    if (action.surfaceId !== session.screenContext.surfaceId) {
      return jsonError(c, 400, `unknown surfaceId "${action.surfaceId}"`);
    }

    let bundle: Awaited<ReturnType<HttpEnv["deps"]["target"]>>;
    try {
      bundle = await env.deps.target(session.targetId);
    } catch (error) {
      return jsonError(c, 404, (error as Error).message);
    }

      const turn = actionToTurn(action);
    if (turn.selectedRef !== null) session.screenContext.selectedRef = turn.selectedRef;
    // A rail pill is the only way to choose among several processes; the goal it
    // names must exist in the target's compiled set, or the rail would show steps
    // for a process the prose no longer describes.
    if (action.name === "select_goal") {
      const goalId = action.context?.["goalId"];
      const known = bundle.processes.some((process) => process.id === goalId);
      if (typeof goalId !== "string" || !known) {
        return jsonError(c, 400, `unknown goal "${String(goalId)}" for target "${session.targetId}"`);
      }
      session.activeGoal = goalId;
    }
    return streamResponse(openTurn(env, session, bundle, [{ role: "user", text: turn.text }]));
  });
}
