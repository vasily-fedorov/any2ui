import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import type { UIDataTypes, UIMessage, UIMessageChunk } from "ai";
import type { DataGoalsPart, DataHealthPart, DataSurfacePart } from "@a2ui/shared-protocol";
import type { StreamChunk } from "../orchestrator/chat";

/**
 * The HTTP transport for one turn: orchestrator chunks -> AI SDK UI chunks.
 *
 * Kept a pure function so the wire contract is tested without a socket: the
 * Hono handlers feed it a chunk list, and a test asserts the exact chunk array.
 * `writer.merge` would do the same job for a live model stream, but it needs the
 * provider's stream object, which would make the SSE shape untestable offline.
 */

/** Data part names this server emits, as `DATA_TYPES` for `UIMessage`. */
export interface ServerDataTypes extends UIDataTypes {
  surface: DataSurfacePart["data"];
  goals: DataGoalsPart["data"];
  health: DataHealthPart["data"];
}

export type ServerUIMessage = UIMessage<unknown, ServerDataTypes>;
export type ServerChunk = UIMessageChunk<unknown, ServerDataTypes>;

/** Text parts need an id in the UI protocol; one per turn is enough. */
const TEXT_ID = "text-0";

/**
 * Maps chunks to UI chunks, opening and closing the text part exactly once.
 *
 * Text deltas may interleave with nothing else in this build, so a single text
 * part per turn is correct and ids stay stable for the client's reducer.
 */
export function toUiChunks(chunks: readonly StreamChunk[]): ServerChunk[] {
  const out: ServerChunk[] = [];
  let textOpen = false;

  for (const chunk of chunks) {
    if (chunk.type === "text") {
      if (!textOpen) {
        out.push({ type: "text-start", id: TEXT_ID });
        textOpen = true;
      }
      out.push({ type: "text-delta", id: TEXT_ID, delta: chunk.text });
      continue;
    }
    out.push(chunk);
  }

  if (textOpen) out.push({ type: "text-end", id: TEXT_ID });
  return out;
}

/** The response type `createUIMessageStreamResponse` produces, without naming a DOM global. */
export type StreamResponse = ReturnType<typeof createUIMessageStreamResponse>;

/** Wraps a finished chunk list as an SSE response, which is what the route returns. */
export function chunkResponse(chunks: readonly StreamChunk[]): StreamResponse {
  const uiChunks = toUiChunks(chunks);
  const stream = createUIMessageStream<ServerUIMessage>({
    execute: ({ writer }) => {
      for (const chunk of uiChunks) writer.write(chunk);
    },
    onError: (error) => (error instanceof Error ? error.message : "stream failed"),
  });
  return createUIMessageStreamResponse({ stream });
}
