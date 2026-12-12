import type { ProcessStepState, GoalPill } from "./process";

/**
 * A2UI wire message emitted by the server (spec 4.3). Structurally typed here so
 * shared-protocol stays free of a `@a2ui/web_core` runtime dependency; later
 * packages re-export the richer web_core types alongside this shape.
 */
export type A2uiWireMessage =
  | { version: string; createSurface: { surfaceId: string; catalogId: string } }
  | { version: string; updateComponents: { surfaceId: string; components: unknown[] } }
  | { version: string; updateDataModel: { surfaceId: string; path: string; value: unknown } }
  | { version: string; deleteSurface: { surfaceId: string } };

export interface DataSurfacePart {
  type: "data-surface";
  id: string;
  data: { messages: A2uiWireMessage[] };
}

export interface DataGoalsPart {
  type: "data-goals";
  id: "goals";
  data: { goals: GoalPill[]; activeGoal: string | null; steps: ProcessStepState[] };
}

export interface DataHealthPart {
  type: "data-health";
  id: "health";
  data: {
    status: string;
    version: string | null;
    latencyMs: number | null;
    httpStatus: number | null;
    message: string;
  };
}

export type StreamDataPart = DataSurfacePart | DataGoalsPart | DataHealthPart;
