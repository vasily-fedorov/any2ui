import type { DataGoalsPart, DataHealthPart, DataSurfacePart, GoalPill, ProcessStepState } from "@a2ui/shared-protocol";
import { CATALOG_ID } from "./a2ui-config";
import type { ServerDataPart } from "./stream-types";

/**
 * One reducer for both data-part paths.
 *
 * `useChat`'s `onData` sees a part once, live; `message.parts` contains every
 * part again when the hook re-renders, and after a history restore it is the
 * only source. One reducer fed by both means the two paths cannot drift. Surface
 * parts are the exception that needs identity: `processMessages` is not
 * idempotent, so replaying a `createSurface` throws, and a surface part is
 * therefore applied exactly once per content key even when both paths deliver
 * it.
 */

export interface WorkspaceState {
  /** A2UI wire messages per surface id, in arrival order. Append-only within a conversation. */
  surfaces: Record<string, DataSurfacePart["data"]["messages"]>;
  goals: DataGoalsPart["data"] | null;
  health: DataHealthPart["data"] | null;
  notice: { kind: "error"; message: string } | null;
  /** Content key of the notice on screen, so a replay of the same part is a no-op. */
  noticeKey: string | null;
  /**
   * Notices the user dismissed, by content key.
   *
   * The history path replays every data part on each `messages` change, so
   * remembering only `notice: null` would resurrect a dismissed banner on the next
   * turn. The key is what makes dismissal outlive the replay without hiding a
   * *different* failure later.
   */
  dismissedNotices: ReadonlySet<string>;
  /**
   * Every notice key that has been shown, dismissed or not.
   *
   * A session can hold several notices at once — a failing turn with and without a
   * layout produce different text — and the user only ever sees and dismisses the
   * newest. Recording just that one key let the replay resurrect an older banner,
   * so dismissal folds in everything shown up to that moment.
   */
  seenNotices: ReadonlySet<string>;
  appliedSurfaceParts: ReadonlySet<string>;
}

export const initialWorkspaceState: WorkspaceState = {
  surfaces: {},
  goals: null,
  health: null,
  notice: null,
  noticeKey: null,
  dismissedNotices: new Set(),
  seenNotices: new Set(),
  appliedSurfaceParts: new Set(),
};

export type WorkspaceAction =
  /**
   * `replay` marks a part re-dispatched from `message.parts` rather than received
   * live. Only the notice case cares: a dismissal must survive the replay, while a
   * *new* failure with identical text is a new event and must still be shown.
   */
  | { type: "part"; part: ServerDataPart; replay?: boolean }
  | { type: "dismiss-notice" }
  | { type: "reset" };

/** The surface a part belongs to: `main:data` carries the data model of `main`. */
export function surfaceIdOf(partId: string | undefined): string {
  if (partId === undefined) return "main";
  return partId.endsWith(":data") ? partId.slice(0, -":data".length) : partId;
}

/**
 * Order-independent JSON, so the same part arriving through `onData` and through
 * `message.parts` produces one key even if the two objects were built separately.
 */
function stableStringify(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

function surfaceKey(part: { id?: string; data: DataSurfacePart["data"] }): string {
  return `${part.id ?? "main"}\u0000${stableStringify(part.data.messages)}`;
}

/**
 * The `createSurface` the server sends once per server-side session.
 *
 * Its own bookkeeping is a `WeakSet` keyed by session, so a page reload against
 * a live session receives `updateComponents` for a surface this browser never
 * opened. The processor rejects that with "Surface not found for message: main",
 * and the catalog id is a constant, so the client opens the surface itself
 * instead of showing an empty pane until the server restarts.
 *
 * A part that already carries the server's own `createSurface` must not get a
 * second one: `processMessages` throws "Surface main already exists" for a
 * replayed create.
 */
function openIfNeeded(
  surfaceId: string,
  known: DataSurfacePart["data"]["messages"],
  incoming: DataSurfacePart["data"]["messages"],
): DataSurfacePart["data"]["messages"] {
  const opens = (messages: DataSurfacePart["data"]["messages"]) =>
    messages.some((message) => "createSurface" in message);
  if (known.length > 0 || opens(incoming)) return [];
  return [{ version: "1.0", createSurface: { surfaceId, catalogId: CATALOG_ID } }];
}

export function workspaceReducer(state: WorkspaceState, action: WorkspaceAction): WorkspaceState {
  switch (action.type) {
    case "reset":
      return initialWorkspaceState;
    case "dismiss-notice": {
      if (state.notice === null) return state;
      const dismissed = new Set(state.dismissedNotices);
      for (const key of state.seenNotices) dismissed.add(key);
      if (state.noticeKey !== null) dismissed.add(state.noticeKey);
      return { ...state, notice: null, noticeKey: null, dismissedNotices: dismissed };
    }
    case "part": {
      const part = action.part;
      switch (part.type) {
        case "data-surface": {
          const key = surfaceKey(part);
          if (state.appliedSurfaceParts.has(key)) return state;
          const id = surfaceIdOf(part.id);
          const existing = state.surfaces[id] ?? [];
          const applied = new Set(state.appliedSurfaceParts);
          applied.add(key);
          return {
            ...state,
            surfaces: {
              ...state.surfaces,
              [id]: [...existing, ...openIfNeeded(id, existing, part.data.messages), ...part.data.messages],
            },
            appliedSurfaceParts: applied,
          };
        }
        case "data-goals":
          return { ...state, goals: part.data };
        case "data-health":
          return { ...state, health: part.data };
        case "data-notice": {
          const key = stableStringify(part.data);
          if (state.noticeKey === key) return state;
          if (action.replay === true && state.dismissedNotices.has(key)) return state;
          const next = { kind: part.data.kind, message: part.data.message } as const;
          const seen = new Set(state.seenNotices);
          seen.add(key);
          return { ...state, notice: next, noticeKey: key, seenNotices: seen };
        }
      }
    }
  }
}

/** The goal pills and step list the rail draws, or `null` before the first part. */
export function railModel(
  goals: WorkspaceState["goals"],
): { pills: GoalPill[]; steps: ProcessStepState[]; activeGoal: string | null } | null {
  if (goals === null) return null;
  return { pills: goals.goals, steps: goals.steps, activeGoal: goals.activeGoal };
}
