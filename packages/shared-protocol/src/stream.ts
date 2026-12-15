import type { ProcessStepState, GoalPill } from "./process";
import type { HealthStatus } from "./session";

/**
 * A2UI wire message emitted by the server (spec 4.3). Structurally typed here so
 * shared-protocol stays free of a `@a2ui/web_core` runtime dependency; later
 * packages re-export the richer web_core types alongside this shape. The
 * client->server `action` message is the other direction and is not a surface
 * message, so it is deliberately absent.
 */
export type A2uiComponent = { id: string; component: string } & Record<string, unknown>;

export type A2uiWireMessage =
  | {
      version: "1.0";
      createSurface: {
        surfaceId: string;
        catalogId: string;
        components?: A2uiComponent[];
        dataModel?: Record<string, unknown>;
      };
    }
  | { version: "1.0"; updateComponents: { surfaceId: string; components: A2uiComponent[] } }
  | { version: "1.0"; updateDataModel: { surfaceId: string; path: string; value: unknown } }
  | { version: "1.0"; deleteSurface: { surfaceId: string } };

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
    status: HealthStatus;
    version: string | null;
    latencyMs: number | null;
    httpStatus: number | null;
    message: string;
  };
}

export type StreamDataPart = DataSurfacePart | DataGoalsPart | DataHealthPart;
