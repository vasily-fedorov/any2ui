/** The AG-UI RunAgentInput fields this server reads. */
export interface AguiMessage {
  id: string;
  role: string;
  content?: unknown;
}

export interface RunAgentInput {
  threadId: string;
  runId: string;
  messages: AguiMessage[];
  forwardedProps: Record<string, unknown>;
}

export interface AguiAction {
  version: string;
  name: string;
  surfaceId: string;
  sourceComponentId: string;
  timestamp: string;
  context: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseRunAgentInput(
  value: unknown,
): { ok: true; value: RunAgentInput } | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: "body must be a JSON object (RunAgentInput)" };
  const { threadId, runId, messages, forwardedProps } = value;
  if (typeof threadId !== "string" || threadId.length === 0) {
    return { ok: false, error: "RunAgentInput.threadId must be a non-empty string" };
  }
  if (typeof runId !== "string" || runId.length === 0) {
    return { ok: false, error: "RunAgentInput.runId must be a non-empty string" };
  }
  if (!Array.isArray(messages)) {
    return { ok: false, error: "RunAgentInput.messages must be an array" };
  }
  const parsed: AguiMessage[] = [];
  for (const [index, message] of messages.entries()) {
    if (!isRecord(message) || typeof message["id"] !== "string" || typeof message["role"] !== "string") {
      return { ok: false, error: `RunAgentInput.messages[${index}] must have string id and role` };
    }
    parsed.push({
      id: message["id"],
      role: message["role"],
      ...(message["content"] === undefined ? {} : { content: message["content"] }),
    });
  }
  if (forwardedProps !== undefined && !isRecord(forwardedProps)) {
    return { ok: false, error: "RunAgentInput.forwardedProps must be an object when present" };
  }
  return {
    ok: true,
    value: {
      threadId,
      runId,
      messages: parsed,
      forwardedProps: isRecord(forwardedProps) ? forwardedProps : {},
    },
  };
}

export function aguiMessageText(message: AguiMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  const parts: string[] = [];
  for (const part of message.content) {
    if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string") {
      parts.push(part["text"]);
    }
  }
  return parts.join("\n");
}

export function aguiMessagesToTurn(
  messages: readonly AguiMessage[],
): { role: "user" | "assistant"; text: string }[] {
  const out: { role: "user" | "assistant"; text: string }[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = aguiMessageText(message);
    if (text.length === 0 && message.role === "assistant") continue;
    out.push({ role: message.role, text });
  }
  return out;
}

export function parseAguiAction(
  forwardedProps: unknown,
): { ok: true; action?: AguiAction; legacy?: boolean } | { ok: false; error: string } {
  if (!isRecord(forwardedProps) || forwardedProps["a2uiAction"] === undefined) return { ok: true };
  const raw = forwardedProps["a2uiAction"];
  if (!isRecord(raw)) return { ok: false, error: "forwardedProps.a2uiAction must be an object" };
  const nested = raw["userAction"];
  if (nested !== undefined && !isRecord(nested)) {
    return { ok: false, error: "a2uiAction.userAction must be an object when present" };
  }
  const legacy = !isRecord(nested);
  const candidate = isRecord(nested) ? nested : raw;
  if (typeof candidate["name"] !== "string" || typeof candidate["surfaceId"] !== "string") {
    return { ok: false, error: 'a2uiAction requires string "name" and "surfaceId"' };
  }
  const contextRaw = candidate["context"];
  if (contextRaw !== undefined && !isRecord(contextRaw)) {
    return { ok: false, error: "a2uiAction.context must be an object when present" };
  }
  return {
    ok: true,
    legacy,
    action: {
      version: "1.0",
      name: candidate["name"],
      surfaceId: candidate["surfaceId"],
      sourceComponentId:
        typeof candidate["sourceComponentId"] === "string" ? candidate["sourceComponentId"] : "",
      timestamp: typeof candidate["timestamp"] === "string" ? candidate["timestamp"] : "",
      context: isRecord(contextRaw) ? contextRaw : {},
    },
  };
}
