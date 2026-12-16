import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { HttpEnv, TargetBundle } from "./context";
import { jsonError, openTurn } from "./context";
import { capabilitiesOf } from "../agui/capabilities";
import { aguiMessagesToTurn, parseAguiAction, parseRunAgentInput } from "../agui/input";
import { runtimeConsole } from "../runtime";
import { actionToTurn } from "./action";
import { executeProposal } from "../write/execute";
import type { ExecuteResult } from "../write/execute";
import { markProgress } from "../process/progress";

async function readJson(c: Context): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

function executionText(result: ExecuteResult): string {
  if (result.ok) {
    return `The write executed successfully. Result: ${JSON.stringify(result.result)}`;
  }
  if (result.kind === "validation" && result.fieldErrors !== undefined && result.fieldErrors.length > 0) {
    const fields = result.fieldErrors.map((entry) => `${entry.field}: ${entry.message}`).join("; ");
    return `The target rejected the write. fieldErrors: ${fields}`;
  }
  return `The write failed (${result.kind}): ${result.message}`;
}

/** How many dialog turns the session keeps for a client that sends only the new message. */
const HISTORY_TURNS_LIMIT = 12;

/**
 * Text of the surfaces rendered in a turn, for the session history.
 *
 * A surface-only answer carries no TEXT_MESSAGE, so the next turn would see
 * an assistant message with nothing in it.  The literal Text components are
 * the answer the human read; bindings ({"@path": ...}) resolve per dataset and
 * are skipped, the dataset refs are already in the prompt.
 */
function surfaceText(operations: readonly unknown[]): string {
  const parts: string[] = [];
  for (const op of operations) {
    if (typeof op !== "object" || op === null) continue;
    const record = op as Record<string, unknown>;
    const surface = (record["createSurface"] ?? record["updateComponents"]) as
      | Record<string, unknown>
      | undefined;
    const components = surface?.["components"];
    if (!Array.isArray(components)) continue;
    for (const component of components) {
      if (typeof component !== "object" || component === null) continue;
      const props = component as Record<string, unknown>;
      if (props["component"] !== "Text") continue;
      const text = props["text"];
      if (typeof text === "string" && text.trim().length > 0) parts.push(text);
    }
  }
  return parts.join("\n");
}

/** Keep the last HISTORY_TURNS_LIMIT messages of the dialog, oldest first. */
function trimHistory(history: { role: "user" | "assistant"; text: string }[]): void {
  while (history.length > HISTORY_TURNS_LIMIT) history.shift();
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
    let turnMessages = aguiMessagesToTurn(input.messages);
    if (actionParsed.action !== undefined) {
      const action = actionParsed.action;
      if (actionParsed.legacy === true) {
        runtimeConsole.error("a2uiAction flat form is deprecated; send a2uiAction.userAction");
      }
      const turn = actionToTurn(action);
      if (turn.selectedRef !== null) session.screenContext.selectedRef = turn.selectedRef;
      if (action.name === "select_goal") {
        const goalId = action.context["goalId"];
        const known = bundle.processes.some((process) => process.id === goalId);
        if (typeof goalId !== "string" || !known) {
          return jsonError(c, 400, `unknown goal "${String(goalId)}" for target "${session.targetId}"`);
        }
        session.activeGoal = goalId;
      }
      let text = turn.text;
      const proposalId = action.context["proposalId"];
      if (typeof proposalId === "string" && proposalId.length > 0) {
        const proposal = session.proposals.get(proposalId);
        const values: Record<string, unknown> = {};
        if (proposal !== undefined) {
          for (const name of proposal.userFields) {
            if (Object.hasOwn(action.context, name)) values[name] = action.context[name];
          }
        }
        const result = await executeProposal({
          session,
          proposalId,
          values,
          cfg: bundle.config,
          operations: bundle.operations,
          fetchImpl: env.fetchImpl,
          now: env.now,
          signalFactory: env.signal,
        });
        if (result.ok && proposal !== undefined) {
          for (const process of bundle.processes) {
            const previous = session.processProgress[process.id] ?? [];
            session.processProgress[process.id] = markProgress(process, previous, {
              operationId: proposal.operationId,
              result: result.result,
            });
          }
        }
        text = `${text}\n${executionText(result)}`;
      }
      turnMessages = [...turnMessages, { role: "user", text }];
    }

    // AG-UI carries the dialog in `messages`: a client that sends the thread
    // back is trusted as is; one that sends only the new message gets the
    // turns the session remembers.
    const clientCarriesHistory = turnMessages.some((message) => message.role === "assistant");
    const newUserText = [...turnMessages].reverse().find((message) => message.role === "user")?.text ?? "";
    const messagesForTurn = clientCarriesHistory
      ? turnMessages
      : [...session.history, ...turnMessages];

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
      const answerText: string[] = [];
      try {
        for await (const chunk of openTurn(env, session, bundle, messagesForTurn, { surfaces })) {
          if (chunk.type === "text") {
            if (chunk.text.length === 0) continue;
            answerText.push(chunk.text);
            if (!textOpen) {
              textOpen = true;
              messageId = `text-${textSeq}`;
              textSeq += 1;
              await send({ type: "TEXT_MESSAGE_START", messageId, role: "assistant" });
            }
            await send({ type: "TEXT_MESSAGE_CONTENT", messageId, delta: chunk.text });
          } else if (chunk.type === "surface") {
            await closeText();
            const text = surfaceText(chunk.operations);
            if (text.length > 0) answerText.push(text);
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
      if (newUserText.length > 0) {
        session.history.push({ role: "user", text: newUserText });
        session.history.push({ role: "assistant", text: answerText.join("\n") });
        trimHistory(session.history);
      }
      await send({ type: "RUN_FINISHED", threadId, runId });
    });
  };
}

export function mountAgui(app: Hono, env: HttpEnv): void {
  const handler = aguiHandler(env);
  app.post("/awp", handler);
  app.post("/ag-ui", handler);
}
