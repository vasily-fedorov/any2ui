import type {
  ApiProfile,
  A2uiComponent,
  A2uiWireMessage,
  FormField,
  ProcessSpec,
  Proposal,
  SessionState,
} from "@a2ui/shared-protocol";
import { sha256Hex } from "@a2ui/shared-protocol/openapi";
import type { TargetConfig } from "../config";
import type { ResultDigest } from "../dataset/types";
import { DIGEST_SAMPLE_SIZE, putResult } from "../dataset/store";
import type { Clock } from "../dataset/store";
import { recordTurn } from "../metrics";
import type { RenderMode, TurnMetric } from "../metrics";
import type { OperationDescriptor } from "../openapi/parser";
import { activeProcessSteps, adoptDefaultGoal, buildGoalPills, markProgress } from "../process/progress";
import { buildPrompt, groupMapFromProfile, renderTurnBlock } from "../prompt/blocks";
import { stableStringify } from "../prompt/serialize";
import { CATALOG_ID, catalogSummaryForPrompt } from "../render/catalog";
import { fallbackTableLayout, validateLayout, type PendingProposalForm } from "../render/layout";
import { renderLayoutDescription } from "../render/reference";
import type { FetchLike } from "../runtime";
import { targetRequest as defaultTargetRequest } from "../target/client";
import type { TargetRequestOptions, TargetResponse } from "../target/client";
import { buildTools } from "../tools/build";
import type { ToolDefinition } from "../tools/build";
import { composeProposal } from "../write/compose";
import type { ToolArgs } from "../write/compose";
import type { DataGoalsPart, DataHealthPart } from "@a2ui/shared-protocol";

/**
 * A turn-level notice the client renders as a banner (design has no message
 * channel for provider failures).
 *
 * It lives here rather than in `shared-protocol` because it is transport
 * bookkeeping this server emits, not part of the A2UI wire spec: the existing
 * `health` part carries target state, not "this turn failed". `http/stream.ts`
 * registers it as the `notice` data type.
 */
export interface DataNoticePart {
  type: "data-notice";
  id: "notice";
  data: { kind: "error"; message: string };
}

/**
 * The read orchestrator (design §4.5, §6.3–6.4).
 *
 * One turn is up to two LLM steps: the first calls a read tool, the server
 * fetches and stores the result into the session dataset, and the second step is
 * where the model renders an A2UI layout over the stored ref. The layout is
 * validated before it reaches the client; a failure is reported back as the
 * tool's result so the model can repair it in one retry, and a second failure
 * falls back to a table generated from the digest.
 *
 * This module is deliberately free of the AI SDK: `LlmStream` is the seam, so
 * the whole loop is testable offline. `src/llm/gateway.ts` is the only adapter.
 */

/** A chat message as the orchestrator sees it; the HTTP layer maps UI messages onto it. */
export interface TurnMessage {
  role: "user" | "assistant";
  text: string;
}

export interface LlmUsage {
  /** Total prompt tokens, cached ones included (the provider's convention). */
  promptTokens: number;
  completionTokens: number;
  /** Prompt tokens the provider served from its cache. */
  cacheHitTokens: number;
}

export type LlmEvent =
  | { type: "text"; text: string }
  | { type: "tool-call"; id: string; name: string; args: unknown }
  | { type: "finish"; usage: LlmUsage };

/** A tool call the assistant made, as it is echoed back in the next request. */
export interface LlmToolCallOut {
  id: string;
  name: string;
  args: unknown;
}

export type LlmChatMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls: readonly LlmToolCallOut[] }
  | { role: "tool"; toolCallId: string; toolName: string; content: string };

export interface LlmToolSpec {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
}

export interface LlmRequest {
  system: string;
  messages: readonly LlmChatMessage[];
  tools: readonly LlmToolSpec[];
}

/** The one thing the orchestrator asks of a model. */
export interface LlmStream {
  stream(req: LlmRequest): AsyncIterable<LlmEvent>;
}

/** The read call the orchestrator makes; injected so tests never touch a socket. */
export type TargetRequestImpl = (
  cfg: Pick<TargetConfig, "baseUrl" | "auth">,
  op: OperationDescriptor,
  options: TargetRequestOptions,
  fetchImpl?: FetchLike,
) => Promise<TargetResponse>;

export interface TurnContext {
  session: SessionState;
  config: TargetConfig;
  profile?: ApiProfile;
  processes: readonly ProcessSpec[];
  /** Every classified business operation: tool name -> descriptor resolution needs them. */
  operations: readonly OperationDescriptor[];
  messages: readonly TurnMessage[];
  /** Render model, normally `config.models.render`. */
  model: string;
  llmClient: LlmStream;
  targetRequest?: TargetRequestImpl;
  fetchImpl?: FetchLike;
  /** Injected clock: TTFT/total durations and dataset timestamps. */
  now?: Clock;
  /** Metric sink; defaults to `var/metrics.jsonl`. */
  metricSink?: (line: string) => void;
  /** Set false to disable A2UI surfaces for this turn (plain-text mode). */
  surfaces?: boolean;
}

export interface SurfaceChunk {
  type: "surface";
  id: string;
  operations: A2uiWireMessage[];
}

/** What a turn emits, in order. Text streams as it arrives. */
export type StreamChunk =
  | { type: "text"; text: string }
  | SurfaceChunk
  | DataGoalsPart
  | DataHealthPart
  | DataNoticePart;

/** The tool the model must call to author a surface. */
export const RENDER_LAYOUT_TOOL = "render_layout";

/** Read step, render step, repair step, plus slack. */
const MAX_STEPS = 4;

/** One repair attempt, as the plan prescribes; a second failure falls back. */
const MAX_LAYOUT_RETRIES = 1;

const RENDER_LAYOUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    components: {
      type: "array",
      description:
        'Flat list of A2UI components; exactly one must have id "root" and reference the rest.',
      items: { type: "object" },
    },
    dataModel: {
      type: "object",
      description: "Optional initial root data model for the surface.",
      additionalProperties: true,
    },
  },
  required: ["components"],
  additionalProperties: false,
};

/**
 * Sessions whose `createSurface` has been sent. A `WeakSet` drops the marker with
 * the session, so it never outlives the state it describes.
 *
 * It is not on `SessionState` because that shape is shared protocol, while surface
 * bookkeeping is a server transport detail. Every turn emits an inline snapshot:
 * the first turn sends `createSurface`, later turns send `deleteSurface` first so
 * the client replaces rather than merges stale components and data.
 */
const surfaceCreated = new WeakSet<SessionState>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rowsOf(entry: { data: unknown; rows?: unknown[] }): unknown[] {
  return entry.rows ?? (Array.isArray(entry.data) ? entry.data : [entry.data]);
}

function collectFields(rows: readonly unknown[]): string[] {
  const fields = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    for (const key of Object.keys(row)) fields.add(key);
  }
  return [...fields].sort();
}

/**
 * A digest rebuilt from a stored entry.
 *
 * The stored `DatasetEntry` carries the payload, not the summary, so every turn
 * rebuilds the digest instead of keeping a second copy: the summary is a pure
 * function of the payload, and a cached one could describe rows that were
 * replaced in place when the same query ran again.
 */
export function digestFromEntry(entry: {
  key: string;
  operationId: string;
  data: unknown;
  rows?: unknown[];
}): ResultDigest {
  const rows = rowsOf(entry);
  return {
    ref: entry.key,
    operationId: entry.operationId,
    count: rows.length,
    fields: collectFields(rows),
    sample: rows.slice(0, DIGEST_SAMPLE_SIZE),
    truncated: rows.length > DIGEST_SAMPLE_SIZE,
  };
}

/** Digests of every dataset in the session, so an earlier turn's ref stays usable. */
export function sessionDigests(session: SessionState): ResultDigest[] {
  return [...session.datasets.values()].map(digestFromEntry);
}

/**
 * Goal pills and step progress for the rail.
 *
 * Pills are processes first, then profile groups (see `buildGoalPills`); steps
 * belong to whichever process `activeGoal` names. Both are pure functions of the
 * session and the loaded processes, so no model call is involved in drawing the
 * rail and the same turn state always yields the same part.
 */
export function goalsPart(
  session: SessionState,
  profile: ApiProfile | undefined,
  processes: readonly ProcessSpec[],
): DataGoalsPart {
  return {
    type: "data-goals",
    id: "goals",
    data: {
      goals: buildGoalPills(profile, processes),
      activeGoal: session.activeGoal,
      steps: activeProcessSteps(processes, session.processProgress, session.activeGoal),
    },
  };
}

/**
 * The surface's canonical A2UI wire operations.
 *
 * One `createSurface` snapshot carries the components and root data model; later
 * turns on the same session prepend `deleteSurface` so the client replaces the
 * surface instead of merging stale content.
 */
export function surfaceOperations(
  session: SessionState,
  components: readonly A2uiComponent[],
  extraDataModel: Record<string, unknown> = {},
): A2uiWireMessage[] {
  const surfaceId = session.screenContext.surfaceId;
  const datasets: Record<string, { rows: unknown[] }> = {};
  for (const [key, entry] of session.datasets) datasets[key] = { rows: rowsOf(entry) };
  const dataModel = { ...extraDataModel, datasets };
  const operations: A2uiWireMessage[] = [];
  if (surfaceCreated.has(session)) {
    operations.push({ version: "1.0", deleteSurface: { surfaceId } });
  }
  surfaceCreated.add(session);
  operations.push({
    version: "1.0",
    createSurface: { surfaceId, catalogId: CATALOG_ID, components: [...components], dataModel },
  });
  return operations;
}

/** The one non-business tool, built once so prompt hashing and the request agree. */
function renderToolSpec(): LlmToolSpec {
  return {
    name: RENDER_LAYOUT_TOOL,
    description: renderLayoutDescription(),
    parametersJsonSchema: RENDER_LAYOUT_SCHEMA,
  };
}

/** The tool list the model sees: business tools plus the render tool when enabled. */
function llmToolsFor(entries: readonly ToolDefinition[], renderTool: LlmToolSpec | null): LlmToolSpec[] {
  const tools: LlmToolSpec[] = entries.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: tool.parametersJsonSchema,
  }));
  if (renderTool !== null) tools.push(renderTool);
  return tools;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

type Layout = { components: A2uiComponent[]; dataModel: Record<string, unknown> };

/** `render_layout` args -> component list and data model, or one line the model can act on. */
function componentsFromArgs(args: unknown): Parsed<Layout> {
  if (!isRecord(args) || !Array.isArray(args["components"])) {
    return {
      ok: false,
      error:
        'render_layout: "components" must be an array of component objects, ' +
        'e.g. [{"id":"root","component":"Column","children":["title"]},' +
        '{"id":"title","component":"Text","text":"Hello"}]',
    };
  }
  const dataModel = args["dataModel"];
  if (dataModel !== undefined && !isRecord(dataModel)) {
    return {
      ok: false,
      error: 'render_layout: "dataModel" must be an object when present',
    };
  }
  // Entries reach `validateLayout` as they arrived, malformed ones included: its
  // envelope check turns a null or an id-less object into one actionable line,
  // and filtering here would hide exactly the mistake the model has to fix. The
  // cast states what that validator's own contract already promises — it treats
  // every entry as unknown before trusting it.
  return {
    ok: true,
    value: {
      components: args["components"] as A2uiComponent[],
      dataModel: dataModel ?? {},
    },
  };
}

/** Read-tool args: only `params` is meaningful; a `from` map is a write-path shape. */
function readArgs(args: unknown): Parsed<Record<string, unknown>> {
  if (args === undefined || args === null) return { ok: true, value: {} };
  if (!isRecord(args)) return { ok: false, error: "tool arguments must be an object" };
  const from = args["from"];
  if (isRecord(from) && Object.keys(from).length > 0) {
    return {
      ok: false,
      error:
        "read tools take values from `params`; `from`/`overrides`/`userFields` belong to " +
        "write tools",
    };
  }
  const params = args["params"];
  if (params === undefined) return { ok: true, value: {} };
  if (!isRecord(params)) return { ok: false, error: "`params` must be an object" };
  return { ok: true, value: params };
}

/**
 * Write-tool args as the `ToolArgs` contract.
 *
 * Each member is validated by shape here rather than left to compose: a `from` that
 * arrived as an array would otherwise be coerced into an empty map and compose a
 * body from nothing, which looks like the model's call succeeded.
 */
function writeArgsFrom(args: unknown): Parsed<ToolArgs> {
  if (args === undefined || args === null) return { ok: true, value: {} };
  if (!isRecord(args)) return { ok: false, error: "tool arguments must be an object" };

  const from = args["from"];
  if (from !== undefined) {
    if (!isRecord(from)) return { ok: false, error: "`from` must be an object of name to dataset key" };
    for (const [name, value] of Object.entries(from)) {
      if (typeof value !== "string") {
        return { ok: false, error: `from.${name} must be a dataset key string` };
      }
    }
  }

  const overrides = args["overrides"];
  if (overrides !== undefined && !isRecord(overrides)) {
    return { ok: false, error: "`overrides` must be an object of body fields" };
  }

  const params = args["params"];
  if (params !== undefined && !isRecord(params)) {
    return { ok: false, error: "`params` must be an object" };
  }

  const userFields = args["userFields"];
  if (userFields !== undefined) {
    if (!Array.isArray(userFields)) return { ok: false, error: "`userFields` must be an array of names" };
    for (const name of userFields) {
      if (typeof name !== "string") return { ok: false, error: "`userFields` must hold strings" };
    }
  }

  return {
    ok: true,
    value: {
      ...(isRecord(params) ? { params } : {}),
      ...(isRecord(from) && Object.keys(from).length > 0 ? { from: from as Record<string, string> } : {}),
      ...(isRecord(overrides) ? { overrides } : {}),
      ...(Array.isArray(userFields) ? { userFields: userFields as string[] } : {}),
    },
  };
}

/**
 * The tool result for a stored proposal.
 *
 * Carries everything the model needs to render the right component and nothing it
 * could mistake for an outcome: the id, the frozen body, the fields still missing,
 * and whether an undo will exist. A false `undoable` is stated rather than omitted,
 * because a model that assumes an undo would promise one the server cannot honour.
 */
function describeProposal(proposal: Proposal, missingFields: readonly FormField[]): string {
  const lines = [
    `${proposal.operationId} composed as proposal ${proposal.id}; nothing has been sent yet.`,
    `method: ${proposal.method} ${proposal.path}`,
    `body: ${JSON.stringify(proposal.body)}`,
    `undoable: ${proposal.undoable ? "true" : "false"}`,
  ];
  if (missingFields.length > 0) {
    const fields = missingFields.map((field) => field.name).join(", ");
    lines.push(`missingFields: ${fields} (collect them in TextFields and submit them)`);
  }
  if (proposal.diff.length > 0) {
    const changes = proposal.diff
      .map((entry) => `${entry.field}: ${JSON.stringify(entry.from ?? null)} -> ${JSON.stringify(entry.to)}`)
      .join("; ");
    lines.push(`diff: ${changes}`);
  }
  const formHint =
    missingFields.length > 0
      ? ` and TextField components for ${missingFields.map((f) => f.name).join(", ")} bound to /form/<field>`
      : "";
  lines.push(
    `render a basic Column with Text${formHint} and a Button whose action.event is ` +
      `{"name":"confirm","context":{"proposalId":"${proposal.id}"` +
      (missingFields.length > 0 ? `,<field>:{"@path":"/form/<field>"}` : "") +
      `}}; never invent proposalId`,
  );
  return lines.join("\n");
}

/** Short human description of a failed fetch, for the model's tool result. */
function describeFailure(status: number, json: unknown): string {
  const detail =
    typeof json === "string" ? json.slice(0, 300) : JSON.stringify(json ?? null).slice(0, 300);
  return `target responded ${status}: ${detail}`;
}

/**
 * The message list for a request: block D first, then the model's own history.
 *
 * Block D travels as a user-role preamble *before* the user's message. The
 * system message must stay byte-identical across turns for the provider cache to
 * hit, and without the digests the model cannot name a dataset ref, so it would
 * render an empty or invented surface.
 */
function baseMessages(turn: string, messages: readonly TurnMessage[]): LlmChatMessage[] {
  const out: LlmChatMessage[] = [{ role: "user", content: turn }];
  for (const message of messages) {
    if (message.role === "user") out.push({ role: "user", content: message.text });
    else out.push({ role: "assistant", content: message.text, toolCalls: [] });
  }
  return out;
}

function hashOrNull(value: unknown): string | null {
  return value === undefined ? null : sha256Hex(stableStringify(value));
}

/** Outcome of one tool call, as the loop needs it. */
interface CallOutcome {
  content: string;
  /** A validated layout to render; `null` means "not accepted". */
  layout?: Layout | null;
  /** The layout was rejected and must go back a second time. */
  retryable?: boolean;
  /** A layout was rejected and there is no repair budget left. */
  exhausted?: boolean;
}

/**
 * Runs one turn and yields its chunks.
 *
 * Chunk order is text deltas as they arrive, then `surface`, then
 * `data-goals`. `data-health` is deliberately absent: health is checked on
 * session load and on an explicit request, not on every turn, and a test pins
 * that absence.
 *
 * `renderMode` is `"layout"` when the model authored a layout that passed
 * validation, and `"fallback"` when the server had to render
 * `fallbackTableLayout` — either because validation stayed broken after the
 * repair budget, or because the model read data and never rendered. A turn with
 * no surface and no data is `"text"`.
 */
export async function* runTurn(ctx: TurnContext): AsyncGenerator<StreamChunk, void, void> {
  const now = ctx.now ?? (() => Date.now());
  const doTargetRequest = ctx.targetRequest ?? defaultTargetRequest;
  const startedAt = now();
  const surfacesEnabled = ctx.surfaces !== false;

  // A target with one compiled process has an unambiguous goal, and the rail is
  // supposed to show its steps before the user clicks anything (spec §13.2
  // scenario 6). Doing it here covers /api/chat and /api/action, which both run a
  // turn; /api/session adopts it too so a reload shows the same rail.
  adoptDefaultGoal(ctx.session, ctx.processes);

  const tools = buildTools(ctx.operations, ctx.profile);
  const entries = Object.values(tools).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const toolByName = new Map(entries.map((tool) => [tool.name, tool]));
  const opById = new Map(ctx.operations.map((op) => [op.id, op]));

  const renderTool = renderToolSpec();
  const prompt = buildPrompt({
    catalogSummary: catalogSummaryForPrompt(),
    tools: entries,
    additionalTools: surfacesEnabled ? [renderTool] : [],
    groupMap: groupMapFromProfile(ctx.profile),
    processes: ctx.processes,
    goal: ctx.session.activeGoal,
    facts: surfacesEnabled ? "" : "A2UI is disabled for this run: answer in plain text and do not call render_layout.",
    digests: sessionDigests(ctx.session),
    hint: null,
  });

  const llmTools = llmToolsFor(entries, surfacesEnabled ? renderTool : null);
  const messages = baseMessages(prompt.turn, ctx.messages);

  const toolCalls: string[] = [];
  const usage: LlmUsage = { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0 };
  let ttftMs = 0;
  let sawText = false;
  let layout: Layout | null = null;
  let layoutRetries = 0;
  let layoutExhausted = false;
  let readHappened = false;
  let lastReadKey: string | null = null;
  /** Proposals composed in this turn, with the fields the user still has to fill. */
  const turnForms: PendingProposalForm[] = [];
  /** Set when the provider itself failed; the turn then ends with a notice. */
  let providerError: string | null = null;

  /**
   * Records one successful tool call against every loaded process.
   *
   * Only called where the call genuinely succeeded: a target error, an unknown
   * tool and a rejected layout all return before this, so a failed call never
   * ticks a box (spec §9.4). A write's compose turn is not a success either — it
   * only freezes a proposal — so a write step is marked by `/api/execute`, where
   * the target actually accepted it.
   */
  const noteProgress = (operationId: string, result: unknown): void => {
    if (ctx.processes.length === 0) return;
    for (const process of ctx.processes) {
      const previous = ctx.session.processProgress[process.id] ?? [];
      ctx.session.processProgress[process.id] = markProgress(process, previous, {
        operationId,
        result,
      });
    }
  };

  const callTool = async (call: LlmToolCallOut): Promise<CallOutcome> => {
    if (call.name === RENDER_LAYOUT_TOOL && !surfacesEnabled) {
      return { content: "render_layout is not available for this run" };
    }
    if (call.name === RENDER_LAYOUT_TOOL) {
      const parsed = componentsFromArgs(call.args);
      if (!parsed.ok) {
        if (layoutRetries >= MAX_LAYOUT_RETRIES) return { content: parsed.error, exhausted: true };
        layoutRetries += 1;
        return { content: parsed.error, retryable: true };
      }
      const validation = validateLayout(parsed.value.components, {
        datasetKeys: [...ctx.session.datasets.keys()],
        proposalIds: [...ctx.session.proposals.keys()],
        forms: turnForms,
      });
      if (validation.ok) return { content: "layout accepted", layout: parsed.value };
      if (layoutRetries < MAX_LAYOUT_RETRIES) {
        layoutRetries += 1;
        return {
          content: [
            `layout rejected; fix every line and call ${RENDER_LAYOUT_TOOL} again.`,
            `Repairs left: ${MAX_LAYOUT_RETRIES - layoutRetries}.`,
            ...validation.errors,
          ].join("\n"),
          retryable: true,
        };
      }
      return {
        content: "layout rejected again; no repairs left, the server renders a fallback table",
        exhausted: true,
      };
    }

    const tool = toolByName.get(call.name);
    if (tool === undefined) {
      return {
        content: `unknown tool "${call.name}"; available: ${[...toolByName.keys()].join(", ")}`,
      };
    }

    toolCalls.push(call.name);

    if (!tool.readOnly) {
      const op = opById.get(tool.operationId);
      if (op === undefined) {
        return { content: `internal: operation "${tool.operationId}" is not in the classified list` };
      }

      const writeArgs = writeArgsFrom(call.args);
      if (!writeArgs.ok) return { content: writeArgs.error };

      const composed = composeProposal({
        session: ctx.session,
        op,
        args: writeArgs.value,
        operations: ctx.operations,
        now,
      });
      if (!composed.ok) return { content: composed.error };

      // A write stops here on purpose: the proposal is frozen and stored, and only
      // a confirmed `/api/execute` may perform HTTP. Returning the id is how the
      // model learns the value it must put into `action.event.context.proposalId`.
      ctx.session.proposals.set(composed.proposal.id, composed.proposal);
      turnForms.push({
        id: composed.proposal.id,
        fields: composed.missingFields.map((field) => field.name),
      });
      const notes = composed.ignoredUserFields.map(
        (field) =>
          `note: "${field.name}" is ${field.reason}, so it was left out of userFields — ` +
          "a form cannot fill it; pass it in `overrides` (e.g. from a dataset) or omit it",
      );
      return {
        content: [describeProposal(composed.proposal, composed.missingFields), ...notes].join("\n"),
      };
    }

    const parsed = readArgs(call.args);
    if (!parsed.ok) return { content: parsed.error };

    const op = opById.get(tool.operationId);
    if (op === undefined) {
      return { content: `internal: operation "${tool.operationId}" is not in the classified list` };
    }

    let response: TargetResponse;
    try {
      response = await doTargetRequest(ctx.config, op, { params: parsed.value }, ctx.fetchImpl);
    } catch (error) {
      return { content: `${call.name} failed: ${(error as Error).message}` };
    }
    if (response.status < 200 || response.status >= 300) {
      return { content: `${call.name} failed: ${describeFailure(response.status, response.json)}` };
    }

    const etag = response.headers["etag"];
    const stored = putResult(
      ctx.session,
      {
        operationId: op.id,
        data: response.json,
        params: parsed.value,
        ...(etag === undefined ? {} : { etag }),
      },
      now,
    );
    readHappened = true;
    lastReadKey = stored.key;
    noteProgress(op.id, response.json);
    const digest = digestFromEntry({
      key: stored.key,
      operationId: op.id,
      data: response.json,
    });
    return {
      content: [
        `${call.name}: ${digest.count} row(s) stored as ${digest.ref}`,
        `fields: ${digest.fields.join(", ") || "none"}`,
        digest.truncated ? "truncated: yes (the surface binds the ref, not the rows)" : "",
        `render rows from /datasets/${digest.ref}/rows`,
      ]
        .filter((line) => line.length > 0)
        .join("\n"),
    };
  };

  for (let step = 0; step < MAX_STEPS && layout === null; step += 1) {
    const assistantText: string[] = [];
    const calls: LlmToolCallOut[] = [];

    let stepFailed = false;
    try {
      for await (const event of ctx.llmClient.stream({
        system: prompt.system,
        messages,
        tools: llmTools,
      })) {
        if (event.type === "text") {
          if (!sawText) {
            sawText = true;
            ttftMs = now() - startedAt;
          }
          assistantText.push(event.text);
          yield { type: "text", text: event.text };
        } else if (event.type === "tool-call") {
          calls.push({ id: event.id, name: event.name, args: event.args });
        } else {
          usage.promptTokens += event.usage.promptTokens;
          usage.completionTokens += event.usage.completionTokens;
          usage.cacheHitTokens += event.usage.cacheHitTokens;
        }
      }
    } catch (error) {
      // The provider is an external dependency: a refused connection or a
      // malformed stream must reach the client as a notice it can render, and
      // must still produce a metric — a silent 500 measures nothing.
      stepFailed = true;
      providerError = error instanceof Error ? error.message : String(error);
    }
    if (stepFailed) break;

    if (calls.length === 0) break;
    messages.push({ role: "assistant", content: assistantText.join(""), toolCalls: calls });

    let continueTurn = false;
    let stopTurn = false;
    for (const call of calls) {
      // Every call in one assistant message is executed, so each gets exactly one
      // result; a dangling tool call would make the next request invalid.
      const outcome = await callTool(call);
      messages.push({
        role: "tool",
        toolCallId: call.id,
        toolName: call.name,
        content: outcome.content,
      });
      const acceptedLayout =
        outcome.layout !== undefined && outcome.layout !== null;
      if (acceptedLayout) layout = outcome.layout ?? null;
      // `exhausted` marks this call's failure only: a sibling call in the same
      // message may have been accepted, and reporting `fallback` for the model's
      // own layout would make the metric describe a surface nobody saw.
      if (outcome.exhausted === true) stopTurn = true;
      if (outcome.retryable === true || !acceptedLayout) continueTurn = true;
    }

    // Block D is "this turn", and a read just changed what this turn knows: the
    // next step must see the new digest or it cannot reference `@path`. The
    // preamble is rewritten in place, so it stays the first user message.
    messages[0] = { role: "user", content: renderTurnBlock(sessionDigests(ctx.session), null) };

    if (layout !== null || stopTurn || !continueTurn) break;
  }

  if (surfacesEnabled && layout === null && readHappened && lastReadKey !== null) {
    // The key of the last successful read *in this turn*, not the last Map entry:
    // `putResult` refreshes an existing key in place, so re-reading the first
    // dataset leaves it early in insertion order while a later one stays last.
    const entry = ctx.session.datasets.get(lastReadKey);
    if (entry !== undefined) {
      // The model read data but never produced an acceptable layout. A validated
      // table beats a silent client, and `fallback` makes it visible in metrics.
      layout = { components: fallbackTableLayout(digestFromEntry(entry)), dataModel: {} };
      layoutExhausted = true;
    }
  }

  let renderMode: RenderMode = "text";
  let fallback = false;
  if (layout !== null && surfacesEnabled) {
    fallback = layoutExhausted;
    renderMode = fallback ? "fallback" : "layout";
    for (const chunk of [
      {
        type: "surface" as const,
        id: ctx.session.screenContext.surfaceId,
        operations: surfaceOperations(ctx.session, layout.components, layout.dataModel),
      },
    ]) yield chunk;
  }

  yield goalsPart(ctx.session, ctx.profile, ctx.processes);

  if (providerError !== null) {
    // A fallback table only exists because the step loop stopped before a model
    // layout was accepted; telling that client the turn "produced no answer"
    // would contradict the rows it is looking at.
    yield {
      type: "data-notice",
      id: "notice",
      data: {
        kind: "error",
        message:
          layout === null
            ? `The model provider failed: ${providerError}. This turn produced no answer; retry.`
            : `The model provider failed: ${providerError}. Showing the data this turn already read; retry for a full answer.`,
      },
    };
  }

  ctx.session.turns += 1;
  const totalMs = now() - startedAt;
  const metric: TurnMetric = {
    ts: new Date(now()).toISOString(),
    sessionId: ctx.session.id,
    turn: ctx.session.turns,
    targetId: ctx.config.id,
    model: ctx.model,
    prefixHash: prompt.prefixHash,
    profileHash: hashOrNull(ctx.profile),
    processHash: ctx.processes.length === 0 ? null : hashOrNull(ctx.processes),
    promptTokens: usage.promptTokens,
    cacheHitTokens: usage.cacheHitTokens,
    cacheMissTokens: Math.max(0, usage.promptTokens - usage.cacheHitTokens),
    completionTokens: usage.completionTokens,
    ttftMs,
    totalMs,
    toolCalls,
    renderMode,
    validationRetries: layoutRetries,
    fallback,
    failed: providerError !== null,
  };
  recordTurn(metric, ctx.metricSink);
}
