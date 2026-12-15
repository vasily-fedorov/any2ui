import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import type { UIDataTypes, UIMessage, UIMessageChunk } from "ai";
import type {
  A2uiWireMessage,
  DataGoalsPart,
  DataHealthPart,
  DataSurfacePart,
} from "@a2ui/shared-protocol";
import type { DataNoticePart, StreamChunk } from "../orchestrator/chat";

/**
 * The HTTP transport for one turn: orchestrator chunks -> AI SDK UI chunks.
 *
 * The mapper is incremental (`createChunkEmitter`) so the route can push each
 * orchestrator chunk to the client the moment it is yielded: a text delta must
 * leave the server before the turn ends, or time-to-first-byte equals the whole
 * turn. `toUiChunks` is the same emitter over a finished array, which is what the
 * wire-shape tests assert.
 */

/** Data part names this server emits, as `DATA_TYPES` for `UIMessage`. */
export interface ServerDataTypes extends UIDataTypes {
  surface: DataSurfacePart["data"];
  goals: DataGoalsPart["data"];
  health: DataHealthPart["data"];
  notice: DataNoticePart["data"];
}

export type ServerUIMessage = UIMessage<unknown, ServerDataTypes>;
export type ServerChunk = UIMessageChunk<unknown, ServerDataTypes>;

/** Text parts need an id in the UI protocol; one per turn is enough. */
const TEXT_ID = "text-0";

export interface ChunkEmitter {
  /** UI chunks for one orchestrator chunk, in order. Empty for an empty delta. */
  emit(chunk: StreamChunk): ServerChunk[];
  /** The queued text-end, if a text part was opened. */
  finish(): ServerChunk[];
}

function surfaceUiChunks(chunk: Extract<StreamChunk, { type: "surface" }>): ServerChunk[] {
  const structure: A2uiWireMessage[] = [];
  const data: A2uiWireMessage[] = [];
  for (const op of chunk.operations) {
    if ("createSurface" in op) {
      const { surfaceId, catalogId, components, dataModel } = op.createSurface;
      structure.push({ version: "1.0", createSurface: { surfaceId, catalogId } });
      if (components !== undefined) {
        structure.push({ version: "1.0", updateComponents: { surfaceId, components } });
      }
      if (dataModel !== undefined) {
        data.push({ version: "1.0", updateDataModel: { surfaceId, path: "/", value: dataModel } });
      }
    } else if ("updateDataModel" in op) {
      data.push(op);
    } else {
      structure.push(op);
    }
  }
  const out: ServerChunk[] = [
    { type: "data-surface", id: chunk.id, data: { messages: structure } } as ServerChunk,
  ];
  if (data.length > 0) {
    out.push({
      type: "data-surface",
      id: `${chunk.id}:data`,
      data: { messages: data },
    } as ServerChunk);
  }
  return out;
}

/**
 * Opens and closes the text part exactly once across a turn.
 *
 * An empty delta opens nothing: `""` carries no information, and a client that
 * receives `text-start`/`text-end` alone renders an empty bubble. Text may
 * interleave with nothing else in this build, so one text part per turn is
 * correct and ids stay stable for the client's reducer.
 */
export function createChunkEmitter(): ChunkEmitter {
  let textOpen = false;
  return {
    emit(chunk: StreamChunk): ServerChunk[] {
      if (chunk.type === "surface") return surfaceUiChunks(chunk);
      if (chunk.type !== "text") return [chunk];
      if (chunk.text.length === 0) return [];
      if (!textOpen) {
        textOpen = true;
        return [
          { type: "text-start", id: TEXT_ID },
          { type: "text-delta", id: TEXT_ID, delta: chunk.text },
        ];
      }
      return [{ type: "text-delta", id: TEXT_ID, delta: chunk.text }];
    },
    finish(): ServerChunk[] {
      return textOpen ? [{ type: "text-end", id: TEXT_ID }] : [];
    },
  };
}

/** Maps a finished chunk list; the deterministic shape the wire tests assert. */
export function toUiChunks(chunks: readonly StreamChunk[]): ServerChunk[] {
  const emitter = createChunkEmitter();
  const out: ServerChunk[] = [];
  for (const chunk of chunks) out.push(...emitter.emit(chunk));
  out.push(...emitter.finish());
  return out;
}

/** The response type `createUIMessageStreamResponse` produces, without naming a DOM global. */
export type StreamResponse = ReturnType<typeof createUIMessageStreamResponse>;

/**
 * Streams a live chunk source as an SSE response.
 *
 * `execute` is async and drains the source itself, so the response goes out
 * before the turn completes; a provider failure that escapes the orchestrator
 * becomes an `error` chunk via `onError` instead of a 500 with no body.
 */
export function streamResponse(source: AsyncIterable<StreamChunk>): StreamResponse {
  const stream = createUIMessageStream<ServerUIMessage>({
    execute: async ({ writer }) => {
      const emitter = createChunkEmitter();
      for await (const chunk of source) {
        for (const ui of emitter.emit(chunk)) writer.write(ui);
      }
      for (const ui of emitter.finish()) writer.write(ui);
    },
    onError: (error) => (error instanceof Error ? error.message : "stream failed"),
  });
  return createUIMessageStreamResponse({ stream });
}

/** Wraps a finished chunk list as an SSE response. */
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
