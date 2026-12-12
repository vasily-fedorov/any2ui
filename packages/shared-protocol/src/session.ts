export interface DatasetEntry {
  key: string;
  operationId: string;
  fetchedAt: string;
  etag?: string;
  data: unknown;
  rows?: unknown[];
}

export interface Proposal {
  id: string;
  operationId: string;
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
  diff: Array<{ field: string; from?: unknown; to: unknown }>;
  preImage?: unknown;
  undoable: boolean;
  createdAt: string;
  expiresAt: string;
}

export interface SessionState {
  id: string;
  targetId: string;
  activeGoal: string | null;
  screenContext: { surfaceId: string; selectedRef: string | null };
  datasets: Map<string, DatasetEntry>;
  proposals: Map<string, Proposal>;
  health: { status: "ok" | "degraded" | "down" | "unknown"; checkedAt: string; version?: string };
  turns: number;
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

export function createSession(targetId: string): SessionState {
  return {
    id: `${targetId}-${Date.now().toString(36)}`,
    targetId,
    activeGoal: null,
    screenContext: { surfaceId: "main", selectedRef: null },
    datasets: new Map(),
    proposals: new Map(),
    health: { status: "unknown", checkedAt: new Date().toISOString() },
    turns: 0,
  };
}
