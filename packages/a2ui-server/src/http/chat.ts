import type { Hono } from "hono";
import type { HttpEnv } from "./context";
import { jsonError, openTurn, parseTurnMessages } from "./context";
import { streamResponse } from "./stream";

/** `POST /api/chat` body, in AI SDK UI message form. */
export interface ChatRequestBody {
  sessionId: string;
  messages: unknown;
}

interface ChatBody {
  sessionId: string;
  messages: { role: "user" | "assistant"; text: string }[];
}

/**
 * Validates the request body, naming the first problem.
 *
 * `targetId` is rejected rather than honoured: switching targets is a session
 * concern (the session-config endpoint), and silently mixing targets in a chat
 * body would retarget an open session behind the client's back.
 */
function parseChatBody(value: unknown): { ok: true; body: ChatBody } | { ok: false; error: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "body must be a JSON object: { sessionId, messages }" };
  }
  const record = value as Record<string, unknown>;
  if (record["targetId"] !== undefined) {
    return {
      ok: false,
      error:
        'body must not carry "targetId": a session keeps one target, and switching it belongs ' +
        "to the session-config endpoint, not to a chat turn",
    };
  }
  if (typeof record["sessionId"] !== "string" || record["sessionId"].length === 0) {
    return { ok: false, error: '"sessionId" must be a non-empty string' };
  }
  const parsed = parseTurnMessages(record["messages"]);
  if (!parsed.ok) return parsed;
  return { ok: true, body: { sessionId: record["sessionId"], messages: parsed.messages } };
}

/**
 * Registers `POST /api/chat`.
 *
 * The response starts before the turn does: `streamResponse` drains the turn's
 * live generator, so the first text delta reaches the client while later steps
 * are still running. A brand-new session gets a `data-health` part first (the
 * "on session load" case); an established session's turn carries no health probe.
 */
export function mountChat(app: Hono, env: HttpEnv): void {
  app.post("/api/chat", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return jsonError(c, 400, "body must be JSON: { sessionId, messages }");
    }
    const parsed = parseChatBody(raw);
    if (!parsed.ok) return jsonError(c, 400, parsed.error);
    const { sessionId, messages } = parsed.body;

    const existing = env.sessions.get(sessionId);
    const targetId = existing?.targetId ?? env.deps.defaultTargetId ?? "petstore";
    let bundle: Awaited<ReturnType<HttpEnv["deps"]["target"]>>;
    try {
      bundle = await env.deps.target(targetId);
    } catch (error) {
      return jsonError(c, 404, (error as Error).message);
    }

    const isNew = existing === undefined;
    const session = env.sessions.getOrCreate(sessionId, bundle.config.id);
    return streamResponse(openTurn(env, session, bundle, messages, { health: isNew }));
  });
}
