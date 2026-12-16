import type { ProcessStepState } from "./process";

export interface DatasetEntry {
  key: string;
  operationId: string;
  fetchedAt: string;
  etag?: string;
  data: unknown;
  rows?: unknown[];
}

/**
 * One frozen write, waiting for a human confirmation (design §7).
 *
 * Everything a call needs is resolved at compose time and stored, because the
 * confirmation may arrive turns later: re-resolving then would send a body the
 * human never saw. `body` therefore holds deep-copied values, never a dataset
 * reference, and `execution` is the only field a successful execute writes.
 */
export interface Proposal {
  id: string;
  operationId: string;
  method: string;
  path: string;
  /** Path and query values resolved at compose time; `{}` when the operation has none. */
  params: Record<string, unknown>;
  body: unknown;
  headers: Record<string, string>;
  diff: Array<{ field: string; from?: unknown; to: unknown }>;
  preImage?: unknown;
  /** Permission scopes the profile declares, so a 403 can name what was missing. */
  requires: string[];
  /** The compensating call, or null when undo is not expressible. */
  undo: { operationId: string; method: string; path: string } | null;
  /** Body fields the human may still fill; execute accepts `values` only for these. */
  userFields: string[];
  /** Dataset keys this write makes stale; execute deletes exactly these. */
  invalidate: string[];
  undoable: boolean;
  createdAt: string;
  expiresAt: string;
  /** Written by a successful execute; `at` drives the 15 s undo window. */
  execution?: { at: string; result: unknown; etag?: string };
  /** Written by a successful undo, which clears `execution`: a spent proposal stays spent. */
  undoneAt?: string;
  /**
   * Claimed before the target call and cleared when it settles: `execution` is
   * written only after the response, so without this a double-click would pass
   * the single-use check twice and write twice.
   */
  inflight?: boolean;
}

/** Health of the connected target, shared by session state and stream parts. */
export type HealthStatus = "ok" | "degraded" | "down" | "unknown";

/**
 * One finished turn of the dialog, kept in the session.
 *
 * AG-UI carries the conversation in `RunAgentInput.messages`, so a client is
 * expected to send the whole thread back on every run.  A thin client sends
 * only the new message; the session remembers the last turns so that such a
 * client still gets a dialog instead of a fresh model context per message.
 */
export interface SessionTurn {
  role: "user" | "assistant";
  text: string;
}

export interface SessionState {
  id: string;
  targetId: string;
  activeGoal: string | null;
  screenContext: { surfaceId: string; selectedRef: string | null };
  datasets: Map<string, DatasetEntry>;
  proposals: Map<string, Proposal>;
  health: { status: HealthStatus; checkedAt: string; version?: string };
  turns: number;
  /**
   * Step progress per compiled process id. Progress is derived from successful
   * tool calls only (spec §9.4), so it is session state, not a model output, and
   * the session TTL bounds it exactly like `datasets`.
   */
  processProgress: Record<string, ProcessStepState[]>;
  /** Last turns of the dialog, oldest first; bounded by the server. */
  history: SessionTurn[];
}

/** A field the server cannot fill from datasets and asks the user for. */
export interface FormField {
  name: string;
  label: string;
  type: "text" | "number" | "date" | "select" | "textarea" | "checkbox";
  required: boolean;
  options?: Array<{ value: unknown; label: string }>;
  default?: unknown;
  help?: string;
}

let sessionCounter = 0;

export function createSession(targetId: string): SessionState {
  sessionCounter += 1;
  return {
    id: `${targetId}-${Date.now().toString(36)}-${sessionCounter.toString(36)}`,
    targetId,
    activeGoal: null,
    screenContext: { surfaceId: "main", selectedRef: null },
    datasets: new Map(),
    proposals: new Map(),
    health: { status: "unknown", checkedAt: new Date().toISOString() },
    turns: 0,
    processProgress: {},
    history: [],
  };
}
