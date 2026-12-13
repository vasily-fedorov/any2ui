import type { DataHealthPart } from "@a2ui/shared-protocol";

/**
 * The server origin. The plan's snippets said `:3001`, but the server binds
 * `PORT` with a **4096** default and no script in the repo overrides it, so the
 * default here is 4096. Keeping it in one module makes a different port an
 * environment change; the client itself stays on 3000 because the server's CORS
 * allows exactly that origin.
 */
export const API_BASE = process.env.NEXT_PUBLIC_API_BASE ?? "http://localhost:4096";

export interface FieldError {
  field: string;
  message: string;
}

export interface SessionSnapshot {
  sessionId: string;
  targetId: string;
  title: string;
  activeGoal: string | null;
  health: DataHealthPart["data"];
  selectedRef: string | null;
  datasets: Array<{ key: string; operationId: string; fetchedAt: string }>;
}

export interface ActionEnvelope {
  version: string;
  name: string;
  surfaceId: string;
  sourceComponentId: string;
  timestamp: string;
  context?: Record<string, unknown>;
}

export type ExecuteOutcome =
  | { ok: true; result: unknown; undoAvailable: boolean }
  | { ok: false; status: number; error: string; fieldErrors?: FieldError[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldErrorsOf(value: unknown): FieldError[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const errors: FieldError[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return undefined;
    const field = entry["field"];
    const message = entry["message"];
    if (typeof field !== "string" || typeof message !== "string") return undefined;
    errors.push({ field, message });
  }
  return errors;
}

/**
 * Session hydration. The server answers 400 for a session it has never opened,
 * which is the normal first-load state: the session is created by the first
 * `POST /api/chat`, and until then there is no target title or health to read.
 */
export async function fetchSession(sessionId: string): Promise<SessionSnapshot | null> {
  const response = await fetch(`${API_BASE}/api/session?sessionId=${encodeURIComponent(sessionId)}`);
  if (!response.ok) return null;
  const body: unknown = await response.json();
  if (!isRecord(body)) return null;
  const health = body["health"];
  if (!isRecord(health) || typeof health["data"] !== "object") return null;
  const data = health["data"] as DataHealthPart["data"];
  return {
    sessionId: String(body["sessionId"] ?? sessionId),
    targetId: String(body["targetId"] ?? ""),
    title: String(body["title"] ?? ""),
    activeGoal: typeof body["activeGoal"] === "string" ? body["activeGoal"] : null,
    health: data,
    selectedRef: typeof body["selectedRef"] === "string" ? body["selectedRef"] : null,
    datasets: Array.isArray(body["datasets"])
      ? body["datasets"].flatMap((entry) =>
          isRecord(entry) && typeof entry["key"] === "string"
            ? [{ key: entry["key"], operationId: String(entry["operationId"] ?? ""), fetchedAt: String(entry["fetchedAt"] ?? "") }]
            : [],
        )
      : [],
  };
}

/**
 * A write is one JSON call with one answer, unlike a turn; the caller gets a
 * typed outcome so a 422 can be routed into the form instead of a generic banner.
 */
export async function executeProposal(
  sessionId: string,
  proposalId: string,
  values?: Record<string, unknown>,
): Promise<ExecuteOutcome> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/api/execute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        values === undefined ? { sessionId, proposalId } : { sessionId, proposalId, values },
      ),
    });
  } catch (error) {
    return { ok: false, status: 0, error: error instanceof Error ? error.message : "network error" };
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (response.ok) {
    return {
      ok: true,
      result: isRecord(body) ? body["result"] : null,
      undoAvailable: isRecord(body) && body["undoAvailable"] === true,
    };
  }
  const error =
    isRecord(body) && typeof body["error"] === "string" ? body["error"] : `execute failed (${response.status})`;
  const fieldErrors = isRecord(body) ? fieldErrorsOf(body["fieldErrors"]) : undefined;
  return fieldErrors === undefined
    ? { ok: false, status: response.status, error }
    : { ok: false, status: response.status, error, fieldErrors };
}

export async function postAction(sessionId: string, action: ActionEnvelope): Promise<Response> {
  return fetch(`${API_BASE}/api/action`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, action }),
  });
}
