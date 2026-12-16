import type { Proposal, SessionState } from "@a2ui/shared-protocol";
import type { TargetConfig } from "../config";
import type { OperationDescriptor } from "../openapi/parser";
import type { AbortSignalApi, FetchLike } from "../runtime";
import { targetRequest } from "../target/client";
import type { TargetResponse } from "../target/client";
import { bodyValidatorFor, deepCopy, putUndoBody } from "./compose";

/**
 * Execution and honest compensation of a frozen write (design §7.2–7.3).
 *
 * The proposal is the only input: the body, headers and invalidation list were all
 * fixed at compose time, so nothing here re-reads a dataset that may have changed
 * between confirmation and execution. `values` is the single exception, and it is
 * restricted to the fields compose declared the human may fill.
 *
 * Every failure is classified, because the transport has to answer four different
 * ways: a validation failure belongs in the form, a conflict means "re-read", and a
 * target error is the server's to report, not the user's to fix.
 */

export type ExecuteResult =
  | { ok: true; result: unknown; undoAvailable: boolean }
  | {
      ok: false;
      kind: "validation" | "conflict" | "error";
      fieldErrors?: { field: string; message: string }[];
      message: string;
    };

export interface ExecuteInput {
  session: SessionState;
  proposalId: string;
  values: Record<string, unknown>;
  cfg: TargetConfig;
  operations: readonly OperationDescriptor[];
  fetchImpl?: FetchLike;
  now?: () => number;
  signalFactory?: AbortSignalApi;
}

export interface UndoInput {
  session: SessionState;
  proposalId: string;
  values?: Record<string, unknown>;
  cfg: TargetConfig;
  operations: readonly OperationDescriptor[];
  fetchImpl?: FetchLike;
  now?: () => number;
  signalFactory?: AbortSignalApi;
}

export interface UndoResult {
  ok: boolean;
  message: string;
}

/** The UI hint, not a guarantee: it decides only how long the button stays. */
export const UNDO_WINDOW_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/** A short, single-line description of a target body for an error message. */
function describeBody(json: unknown): string {
  if (typeof json === "string") return json.slice(0, 200);
  return JSON.stringify(json ?? null).slice(0, 200);
}

/** `{errors:[{field,message}]}` from a 422, or `[]` when the body is not that shape. */
function fieldErrorsFromTarget(json: unknown): { field: string; message: string }[] {
  if (!isRecord(json)) return [];
  const errors = json["errors"];
  if (!Array.isArray(errors)) return [];
  const out: { field: string; message: string }[] = [];
  for (const entry of errors) {
    if (!isRecord(entry)) continue;
    const field = entry["field"];
    const message = entry["message"];
    if (typeof field !== "string" || typeof message !== "string") continue;
    out.push({ field, message });
  }
  return out;
}

/** The operation a proposal must call, resolved by id from the classified list. */
function operationFor(
  proposal: Proposal,
  operations: readonly OperationDescriptor[],
): OperationDescriptor | undefined {
  return operations.find((candidate) => candidate.id === proposal.operationId);
}

function findProposal(session: SessionState, id: string): Proposal | undefined {
  return session.proposals.get(id);
}

/**
 * Whether a successful execute has something to undo.
 *
 * An `update` replaces a known state, so its compensation is expressible from the
 * preImage alone. A `create` needs the created id back from the target: without it
 * there is no path to delete, and claiming an undo exists would be a lie.
 */
function undoAvailableFor(proposal: Proposal, result: unknown): boolean {
  if (!proposal.undoable) return false;
  if (proposal.undo === null) return false;
  if (proposal.operationId !== proposal.undo.operationId) {
    // A create's compensation deletes by id, so the id must have come back.
    return isRecord(result) && result["id"] !== undefined;
  }
  return true;
}

/**
 * The body schema's `properties` for one operation, or an empty record.
 *
 * `bodySchema.properties` is `unknown` on the descriptor; callers index it only
 * after this narrowing, so a malformed schema degrades to "no property declares
 * a type" rather than throwing.
 */
function bodyPropertiesOf(op: OperationDescriptor): Record<string, unknown> {
  const schema = op.bodySchema;
  if (schema === undefined) return {};
  return isRecord(schema.properties) ? schema.properties : {};
}

/**
 * One `values` entry coerced to the type its body property declares.
 *
 * The FormCard has one control per field type, and the shapes do not line up for
 * every schema: an `array of string` field (`photoUrls` on petstore's `Pet`) is a
 * single text input, and a `number` control can still yield a string. Without
 * this the wire body carried `"photoUrls": "url1"` and Ajv refused it with
 * `must be array` — a validation error no human could fix from the form, because
 * the form never had a way to produce an array.
 *
 * Deliberately narrow: only the two unambiguous conversions happen here. An
 * object or a nested array is left exactly as sent, so a value the schema does
 * not explain still fails validation with its own message instead of being
 * silently reshaped.
 */
export function coerceFormValue(schema: unknown, value: unknown): unknown {
  if (!isRecord(schema)) return value;
  const type = schema["type"];

  if (type === "array" && typeof value === "string") {
    const separator = value.includes("\n") ? /\r?\n/ : /,/;
    const items = value
      .split(separator)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const itemSchema = schema["items"];
    return items.map((entry) => coerceFormValue(itemSchema, entry));
  }

  if ((type === "number" || type === "integer") && typeof value === "string") {
    if (value.trim().length === 0) return value;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return value;
    return type === "integer" ? Math.trunc(parsed) : parsed;
  }

  if (type === "boolean" && (value === "true" || value === "false")) return value === "true";

  return value;
}

/**
 * Executes a confirmed proposal.
 *
 * `values` is merged into a copy of the frozen body, never into the stored one: the
 * confirmation showed the human a specific request, and a second execute of the same
 * proposal must send that same request plus that same completion, not a body mutated
 * by the first attempt.
 */
export async function executeProposal(input: ExecuteInput): Promise<ExecuteResult> {
  const { session, proposalId, values, cfg, operations } = input;
  const now = input.now ?? (() => Date.now());

  const proposal = findProposal(session, proposalId);
  if (proposal === undefined) {
    return { ok: false, kind: "validation", message: `unknown proposal ${proposalId}` };
  }

  if (proposal.execution !== undefined) {
    return {
      ok: false,
      kind: "conflict",
      message: "this proposal has already been executed; compose a new one",
    };
  }
  if (proposal.undoneAt !== undefined) {
    return {
      ok: false,
      kind: "conflict",
      message: "this proposal has already been executed and undone; compose a new one",
    };
  }
  if (proposal.inflight === true) {
    return {
      ok: false,
      kind: "conflict",
      message: "this proposal is already being executed; wait for that request to finish",
    };
  }

  if (now() > Date.parse(proposal.expiresAt)) {
    return { ok: false, kind: "conflict", message: "this proposal expired; ask again" };
  }

  const op = operationFor(proposal, operations);
  if (op === undefined) {
    return {
      ok: false,
      kind: "error",
      message: `internal: operation "${proposal.operationId}" is not in the classified list`,
    };
  }

  const schemaProperties = bodyPropertiesOf(op);
  const bodyProperties = new Set(Object.keys(schemaProperties));
  for (const name of Object.keys(values)) {
    if (!proposal.userFields.includes(name) || !bodyProperties.has(name)) {
      const accepted = proposal.userFields.length === 0 ? "none" : proposal.userFields.join(", ");
      return {
        ok: false,
        kind: "validation",
        message: `"${name}" is not a field this proposal accepts; accepted: ${accepted}`,
      };
    }
  }

  // An optional form control left untouched yields "" (or null). Sending it
  // would hand the API a value the human never entered — a live turn failed
  // with `status: must be equal to one of the allowed values` because the
  // unselected choice picker contributed "". Drop such values for fields the
  // schema does not require; a required field keeps its empty value so the
  // validation error names it.
  const requiredNames = new Set<string>();
  const bodySchemaRaw: unknown = op.bodySchema;
  if (isRecord(bodySchemaRaw) && Array.isArray(bodySchemaRaw["required"])) {
    for (const name of bodySchemaRaw["required"] as unknown[]) {
      if (typeof name === "string") requiredNames.add(name);
    }
  }
  const filled: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(values)) {
    if ((value === "" || value === null) && !requiredNames.has(name)) continue;
    filled[name] = coerceFormValue(schemaProperties[name], value);
  }
  const body = { ...(isRecord(proposal.body) ? deepCopy(proposal.body) : {}), ...filled };

  const validator = bodyValidatorFor(op);
  if (validator !== null && !validator(body)) {
    const errors = validator.errors ?? [];
    const fieldErrors: { field: string; message: string }[] = [];
    const messages: string[] = [];
    for (const error of errors) {
      const field = (error.instancePath ?? "").replace(/^\//, "").replace(/\//g, ".");
      const message = error.message ?? "is invalid";
      if (field.length > 0) fieldErrors.push({ field, message });
      messages.push(field.length === 0 ? message : `${field}: ${message}`);
    }
    return {
      ok: false,
      kind: "validation",
      message: messages.join("; ") || "the request body is invalid",
      ...(fieldErrors.length === 0 ? {} : { fieldErrors }),
    };
  }

  // The claim must be taken before the await: a check-then-await-then-record
  // guard lets two overlapping callers both pass.
  proposal.inflight = true;
  let response: TargetResponse;
  try {
    response = await targetRequest(
      cfg,
      op,
      { params: proposal.params, body, headers: proposal.headers },
      input.fetchImpl,
      input.signalFactory,
    );
  } catch (error) {
    // Nothing was written, so the proposal stays retryable: a stale claim would
    // turn a transient transport error into a dead proposal.
    delete proposal.inflight;
    return { ok: false, kind: "error", message: (error as Error).message };
  }
  delete proposal.inflight;

  if (isSuccess(response.status)) {
    const etag = response.headers["etag"];
    proposal.execution = {
      at: new Date(now()).toISOString(),
      result: response.json,
      ...(etag === undefined ? {} : { etag }),
    };
    for (const key of proposal.invalidate) session.datasets.delete(key);
    return { ok: true, result: response.json, undoAvailable: undoAvailableFor(proposal, response.json) };
  }

  if (response.status === 422) {
    const fieldErrors = fieldErrorsFromTarget(response.json);
    return {
      ok: false,
      kind: "validation",
      message: fieldErrors.length === 0 ? describeBody(response.json) : "the target rejected the request",
      ...(fieldErrors.length === 0 ? {} : { fieldErrors }),
    };
  }

  if (response.status === 409) {
    return {
      ok: false,
      kind: "conflict",
      message: "the data changed since you read it; re-read and try again",
    };
  }

  if (response.status === 403) {
    const scopes = proposal.requires;
    const listed = scopes.map((scope) => `"${scope}"`).join(", ");
    const message =
      scopes.length > 0
        ? `insufficient permissions: this operation requires ${listed}`
        : op.adminOnly
          ? "insufficient permissions: this operation is admin-only"
          : "the target rejected the request (403)";
    return { ok: false, kind: "error", message };
  }

  return {
    ok: false,
    kind: "error",
    message: `the target responded ${response.status}: ${describeBody(response.json)}`,
  };
}

/** The body a compensation call sends, and the reason it cannot when it is `null`. */
function compensationBody(
  proposal: Proposal,
  operations: readonly OperationDescriptor[],
): { ok: true; body: unknown; params: Record<string, unknown> } | { ok: false; message: string } {
  const undo = proposal.undo;
  if (undo === null) return { ok: false, message: "this proposal has no compensation" };

  if (proposal.operationId === undo.operationId) {
    if (undo.method.toUpperCase() === "PUT") {
      if (!isRecord(proposal.preImage)) {
        return { ok: false, message: "the previous state is unknown; nothing to restore" };
      }
      const op = operations.find((candidate) => candidate.id === undo.operationId);
      if (op === undefined) {
        return { ok: false, message: "internal: the compensation operation is not in the classified list" };
      }
      const body = putUndoBody(op, proposal.preImage);
      if (body === null) {
        return {
          ok: false,
          message: "the previous state cannot be expressed as this operation's body",
        };
      }
      return { ok: true, body, params: proposal.params };
    }
    const reversed: Record<string, unknown> = {};
    for (const entry of proposal.diff) {
      if (entry.from === undefined) {
        return { ok: false, message: `the previous value of "${entry.field}" is unknown; the change is not reversible` };
      }
      reversed[entry.field] = entry.from;
    }
    return { ok: true, body: reversed, params: proposal.params };
  }

  const created = isRecord(proposal.execution?.result) ? proposal.execution.result["id"] : undefined;
  if (created === undefined) {
    return { ok: false, message: "the target returned no id, so the created record cannot be removed" };
  }
  // A compensation path repeats the create's own placeholders and adds one new
  // record id; filling a placeholder the create already bound would delete from a
  // different parent resource.
  const added = [...undo.path.matchAll(/\{([^}]+)\}/g)]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined && proposal.params[name] === undefined);
  const placeholder = added[0];
  if (placeholder === undefined || added.length !== 1) {
    return { ok: false, message: "the compensation path names no single record to delete" };
  }
  return { ok: true, body: undefined, params: { ...proposal.params, [placeholder]: created } };
}

/**
 * Undoes a successful execute inside the 15 second window.
 *
 * A failure leaves the session exactly as it was — no invalidation, the execution
 * record still present — because the honest answer to "the target refused the
 * compensation" is "retry", and a cleaned-up proposal could not be retried.
 */
export async function undoProposal(input: UndoInput): Promise<UndoResult> {
  const { session, proposalId, cfg, operations } = input;
  const now = input.now ?? (() => Date.now());

  const proposal = findProposal(session, proposalId);
  if (proposal === undefined) return { ok: false, message: `unknown proposal ${proposalId}` };

  if (proposal.inflight === true) {
    return {
      ok: false,
      message: "this proposal is already being executed or undone; wait for that request to finish",
    };
  }

  if (proposal.execution === undefined) {
    return {
      ok: false,
      message:
        proposal.undoneAt === undefined
          ? "this proposal has not been executed; there is nothing to undo"
          : "this proposal has been undone",
    };
  }
  if (!proposal.undoable) {
    // A delete genuinely offers no recovery, so its own sentence is the honest
    // one. A create without a returned id is a different case, and answering
    // "deleted" there would describe a deletion that cannot have happened.
    const effect = operations.find((candidate) => candidate.id === proposal.operationId)?.effect;
    return {
      ok: false,
      message:
        effect === "delete"
          ? "deleted; recovery is not available"
          : "this change cannot be undone; no compensation is expressible",
    };
  }

  if (now() - Date.parse(proposal.execution.at) > UNDO_WINDOW_MS) {
    return { ok: false, message: "the 15 second undo window has passed" };
  }

  const compensation = compensationBody(proposal, operations);
  if (!compensation.ok) return { ok: false, message: compensation.message };

  const op = operations.find((candidate) => candidate.id === proposal.undo?.operationId);
  if (op === undefined) {
    return { ok: false, message: "internal: the compensation operation is not in the classified list" };
  }

  const headers: Record<string, string> = {};
  const executionEtag = proposal.execution.etag;
  if (executionEtag !== undefined) headers["If-Match"] = executionEtag;

  // Same claim as execute: a double undo must not send two compensations.
  proposal.inflight = true;
  let response: TargetResponse;
  try {
    response = await targetRequest(
      cfg,
      op,
      {
        params: compensation.params,
        ...(compensation.body === undefined ? {} : { body: compensation.body }),
        headers,
      },
      input.fetchImpl,
      input.signalFactory,
    );
  } catch (error) {
    delete proposal.inflight;
    return { ok: false, message: (error as Error).message };
  }
  delete proposal.inflight;

  if (!isSuccess(response.status)) {
    return {
      ok: false,
      message: `the target refused the undo: ${response.status} ${describeBody(response.json)}`,
    };
  }

  for (const key of proposal.invalidate) session.datasets.delete(key);
  proposal.undoneAt = new Date(now()).toISOString();
  delete proposal.execution;
  proposal.undoable = false;
  return { ok: true, message: "the change was undone" };
}
