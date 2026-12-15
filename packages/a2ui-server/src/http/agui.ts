import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { HttpEnv, TargetBundle } from "./context";
import { jsonError, openTurn } from "./context";
import { capabilitiesOf } from "../agui/capabilities";
import { aguiMessagesToTurn, parseAguiAction, parseRunAgentInput } from "../agui/input";

async function readJson(c: Context): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

function aguiHandler(env: HttpEnv) {
  return async (c: Context) => {
    const raw = await readJson(c);
    if (!raw.ok) return jsonError(c, 400, "body must be JSON (RunAgentInput)");
    const parsed = parseRunAgentInput(raw.value);
    if (!parsed.ok) return jsonError(c, 400, parsed.error);
    const input = parsed.value;

    const actionParsed = parseAguiAction(input.forwardedProps);
    if (!actionParsed.ok) return jsonError(c, 400, actionParsed.error);

    const existing = env.sessions.get(input.threadId);
    const targetId = existing?.targetId ?? env.deps.defaultTargetId ?? "petstore";
    let bundle: TargetBundle;
    try {
      bundle = await env.deps.target(targetId);
    } catch (error) {
      return jsonError(c, 404, (error as Error).message);
    }
    const session = existing ?? env.sessions.getOrCreate(input.threadId, bundle.config.id);
    const surfaces = capabilitiesOf(input.forwardedProps).surfaces;
    const turnMessages = aguiMessagesToTurn(input.messages);

    const threadId = input.threadId;
    const runId = input.runId;
    return streamSSE(c, async (stream) => {
      let textOpen = false;
      let textSeq = 0;
      let messageId = "";
      const send = async (event: Record<string, unknown>): Promise<void> => {
        await stream.writeSSE({ data: JSON.stringify(event) });
      };
      const closeText = async (): Promise<void> => {
        if (!textOpen) return;
        await send({ type: "TEXT_MESSAGE_END", messageId });
        textOpen = false;
      };
      await send({ type: "RUN_STARTED", threadId, runId });
      let failed = false;
      try {
        for await (const chunk of openTurn(env, session, bundle, turnMessages, { surfaces })) {
          if (chunk.type === "text") {
            if (chunk.text.length === 0) continue;
            if (!textOpen) {
              textOpen = true;
              messageId = `text-${textSeq}`;
              textSeq += 1;
              await send({ type: "TEXT_MESSAGE_START", messageId, role: "assistant" });
            }
            await send({ type: "TEXT_MESSAGE_CONTENT", messageId, delta: chunk.text });
          } else if (chunk.type === "surface") {
            await closeText();
            await send({
              type: "ACTIVITY_SNAPSHOT",
              messageId: `a2ui-surface-${chunk.id}`,
              activityType: "a2ui-surface",
              content: { a2ui_operations: chunk.operations },
              replace: true,
            });
          } else if (chunk.type === "data-notice") {
            await closeText();
            await send({ type: "RUN_ERROR", message: chunk.data.message, code: "turn_failed" });
            failed = true;
            break;
          }
        }
      } catch (error) {
        await closeText();
        await send({
          type: "RUN_ERROR",
          message: error instanceof Error ? error.message : String(error),
          code: "internal_error",
        });
        failed = true;
      }
      if (failed) return;
      await closeText();
      await send({ type: "RUN_FINISHED", threadId, runId });
    });
  };
}

export function mountAgui(app: Hono, env: HttpEnv): void {
  const handler = aguiHandler(env);
  app.post("/awp", handler);
  app.post("/ag-ui", handler);
}
