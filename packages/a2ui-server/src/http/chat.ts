import type { Hono } from "hono";
import type { ServerUIMessage } from "./stream";
import { chunkResponse } from "./stream";
import type { HttpEnv } from "./context";
import { collectTurn, healthPart, jsonError, refreshHealth, turnMessages } from "./context";

/** `POST /api/chat` body, in AI SDK UI message form. */
export interface ChatRequestBody {
  sessionId: string;
  targetId?: string;
  messages: ServerUIMessage[];
}

/**
 * Registers `POST /api/chat`.
 *
 * A brand-new session gets a `data-health` part before the turn's chunks: that
 * is the "on session load" case. An established session's turn carries no health
 * probe — a network round trip per message buys nothing the client cannot get
 * from `GET /api/session`.
 */
export function mountChat(app: Hono, env: HttpEnv): void {
  app.post("/api/chat", async (c) => {
    let body: ChatRequestBody;
    try {
      body = (await c.req.json()) as ChatRequestBody;
    } catch {
      return jsonError(c, 400, "body must be JSON: { sessionId, messages }");
    }
    if (typeof body.sessionId !== "string" || !Array.isArray(body.messages)) {
      return jsonError(c, 400, "body must be JSON: { sessionId, messages }");
    }

    const existing = env.sessions.get(body.sessionId);
    const targetId = body.targetId ?? existing?.targetId ?? env.deps.defaultTargetId ?? "petstore";
    let bundle: Awaited<ReturnType<HttpEnv["deps"]["target"]>>;
    try {
      bundle = await env.deps.target(targetId);
    } catch (error) {
      return jsonError(c, 404, (error as Error).message);
    }

    const isNew = existing === undefined;
    const session = env.sessions.getOrCreate(body.sessionId, bundle.config.id);
    const chunks = await collectTurn(env, session, bundle, turnMessages(body.messages));
    const out = isNew ? [healthPart(await refreshHealth(env, session, bundle)), ...chunks] : chunks;
    return chunkResponse(out);
  });
}
