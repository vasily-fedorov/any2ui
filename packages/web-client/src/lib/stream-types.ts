import type {
  DataGoalsPart,
  DataHealthPart,
  DataSurfacePart,
} from "@a2ui/shared-protocol";
import type { DataUIPart, UIMessage } from "ai";

/**
 * The four `data-*` part names the server emits, declared on the `UIMessage`
 * generic so `onData`, `message.parts` and `readUIMessageStream` all agree.
 *
 * `notice` is transport bookkeeping the server owns rather than a shared-protocol
 * wire type (the A2UI spec has no channel for a provider failure), so its shape
 * is mirrored here from `packages/a2ui-server/src/orchestrator/chat.ts`.
 */
export type ServerDataTypes = {
  surface: DataSurfacePart["data"];
  goals: DataGoalsPart["data"];
  health: DataHealthPart["data"];
  notice: { kind: "error"; message: string };
};

export type ServerUIMessage = UIMessage<unknown, ServerDataTypes>;
export type ServerDataPart = DataUIPart<ServerDataTypes>;
