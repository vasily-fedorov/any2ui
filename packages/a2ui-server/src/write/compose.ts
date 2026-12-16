import Ajv2020 from "ajv/dist/2020";
import type { ValidateFunction } from "ajv/dist/2020";
import addFormats from "ajv-formats";
import type { FormField, Proposal, SessionState } from "@a2ui/shared-protocol";
import type { OperationDescriptor } from "../openapi/parser";

/**
 * Composition of a frozen write (design §7.1).
 *
 * The model never sends a request: it names dataset refs and explicit values,
 * and this module turns them into a complete body plus the diff a human confirms.
 * Everything that can go wrong here is a model mistake, so each failure names what
 * was wrong and what was available; the caller turns that into a tool result and
 * the model retries.
 *
 * Returns a result instead of throwing, unlike the plan's sketch: the orchestrator
 * has to turn every failure into a tool-result string, and one discriminated result
 * keeps that conversion in a single place.
 */

/** The design §6.3 `ToolArgs`. */
export interface ToolArgs {
  params?: Record<string, unknown>;
  from?: Record<string, string>;
  overrides?: Record<string, unknown>;
  userFields?: string[];
}

export interface ComposeInput {
  session: SessionState;
  op: OperationDescriptor;
  args: ToolArgs;
  /** Needed to find a compensation operation for a create, and to compute `invalidate`. */
  operations: readonly OperationDescriptor[];
  /** Milliseconds since the epoch; injected so tests never touch the wall clock. */
  now?: () => number;
}

export type ComposeResult =
  | {
      ok: true;
      proposal: Proposal;
      missingFields: FormField[];
      /** Declared userFields a form control cannot fill (object / array of objects). */
      ignoredUserFields: { name: string; reason: string }[];
    }
  | { ok: false; error: string };

/** How long a proposal may wait for confirmation. */
export const PROPOSAL_TTL_MS = 10 * 60 * 1000;

/**
 * Ajv, built the way `render/catalog.ts` builds its own: draft 2020-12 because
 * that is what the spec documents declare, `strict: false` because the parsed
 * fragments may carry vendor keywords, and formats registered explicitly so a
 * `format` constraint is enforced rather than warned about and ignored.
 *
 * Compiled validators are cached per descriptor: compose and execute re-validate
 * the same body, and a per-call `compile` would re-walk the schema on every event.
 */
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

const bodyValidators = new WeakMap<OperationDescriptor, ValidateFunction | null>();

/**
 * The validator for one operation's body, or `null` when it declares none.
 *
 * The parsed body schema has `properties` but no `type`, so Ajv is handed an object
 * schema assembled here: without `type: "object"` a body of `[]` or `"x"` would
 * validate against a property-less schema. `additionalProperties: false` turns an
 * invented field into a failure here rather than a silent drop at the target.
 */
export function bodyValidatorFor(op: OperationDescriptor): ValidateFunction | null {
  const cached = bodyValidators.get(op);
  if (cached !== undefined) return cached;

  const schema = op.bodySchema;
  if (schema === undefined) {
    bodyValidators.set(op, null);
    return null;
  }

  const compiled = ajv.compile({
    type: "object",
    properties: schema.properties,
    additionalProperties: false,
    ...(schema.required.length === 0 ? {} : { required: schema.required }),
  });
  bodyValidators.set(op, compiled);
  return compiled;
}

/**
 * Deep copy of a composed value.
 *
 * `structuredClone` is not declared in this package's source program (`lib:
 * ["ES2023"]`, `types: []`), and reaching for a host seam would buy nothing: every
 * value that reaches a body came from `response.json` or from a JSON tool call, so
 * it is already JSON. That is exactly the domain `JSON.parse(JSON.stringify())` is
 * total on — no `Date`, `Map`, `Set`, `Infinity` or `undefined` can be present —
 * and a `undefined` object property the dataset still carries drops out here
 * instead of leaking into a frozen body.
 */
export function deepCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortedKeys(record: Record<string, unknown> | undefined): string[] {
  return record === undefined ? [] : Object.keys(record).sort();
}

function names(list: readonly string[]): string {
  return list.length === 0 ? "none" : list.join(", ");
}

function firstSegment(path: string): string {
  return path.replace(/^\/+/, "").split("/")[0] ?? "";
}

/**
 * Deterministic, collision-free proposal id.
 *
 * Reads only the injected clock and the session's own map: `crypto.randomUUID`
 * and `Math.random` are neither declared to this program nor reproducible in a
 * test, and a random id would make a compose assertion unwritable. The suffix
 * keeps two proposals composed in the same millisecond distinct.
 */
export function nextProposalId(session: SessionState, opId: string, at: number): string {
  const base = `p-${opId}-${at.toString(36)}`;
  let candidate = base;
  let suffix = 2;
  while (session.proposals.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

/** Path placeholders as written in the template, in order and deduplicated. */
function pathPlaceholders(path: string): string[] {
  const found: string[] = [];
  for (const match of path.matchAll(/\{([^}]+)\}/g)) {
    const name = match[1];
    if (name !== undefined && !found.includes(name)) found.push(name);
  }
  return found;
}

function isHeaderParameter(op: OperationDescriptor, name: string): boolean {
  return op.parameters.some((parameter) => parameter.name === name && parameter.in === "header");
}

function isIfMatch(name: string): boolean {
  return name.toLowerCase() === "if-match";
}

function isContentType(name: string): boolean {
  return name.toLowerCase() === "content-type";
}

function headerParameters(op: OperationDescriptor) {
  return op.parameters.filter((parameter) => parameter.in === "header");
}

function isComposableName(op: OperationDescriptor, name: string): boolean {
  if (isRecord(op.bodySchema?.properties) && op.bodySchema?.properties[name] !== undefined) return true;
  return op.parameters.some((parameter) => parameter.name === name && parameter.in !== "header");
}

/**
 * Headers are server-owned: `proposal.headers` is the single source of truth. A
 * caller-supplied `If-Match` would replace the dataset's ETag and make the
 * precondition describe a state the human never confirmed, so no argument may
 * name a header parameter. Compose is the only layer that sees raw args, so the
 * refusal lands here where the model can correct it rather than as a target 409.
 */
function rejectSuppliedHeader(
  op: OperationDescriptor,
  name: string,
  where: string,
): string | undefined {
  if (!isHeaderParameter(op, name)) return undefined;
  return (
    `"${name}" is a header parameter and must not be supplied in ${where}; ` +
    "the server derives it from the dataset (If-Match comes from the entity's ETag)"
  );
}

/** Dataset keys of the same shape: an `entity:` ref suggests entities, never results. */
function availableOfSameShape(session: SessionState, key: string): string[] {
  const wanted = key.split(":")[0] ?? "entity";
  return [...session.datasets.keys()]
    .filter((candidate) => (candidate.split(":")[0] ?? "") === wanted)
    .sort();
}

function typeIs(schema: unknown, name: string): boolean {
  return isRecord(schema) && schema["type"] === name;
}

/** The form field a missing required body property becomes. */
function formFieldFor(name: string, schema: unknown): FormField {
  if (!isRecord(schema)) return { name, label: name, type: "text", required: true };
  const enumValues = schema["enum"];
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    return {
      name,
      label: name,
      type: "select",
      required: true,
      options: enumValues.map((value) => ({ value, label: String(value) })),
    };
  }
  if (typeIs(schema, "boolean")) return { name, label: name, type: "checkbox", required: true };
  if (typeIs(schema, "number") || typeIs(schema, "integer")) {
    return { name, label: name, type: "number", required: true };
  }
  return { name, label: name, type: "text", required: true };
}

/**
 * Whether a body property's schema can be produced by a form control.
 *
 * The form has text, number, checkbox and choice controls: they yield scalars
 * (or comma-separated text for an array of scalars).  An object or an array of
 * objects cannot be typed there — a live turn let "category" (Category) and
 * "tags" (Tag[]) into userFields, the human typed "Cats", and the API rejected
 * the body with "must be object".  Such properties belong in `overrides`
 * (e.g. taken from a dataset) or are left out of the form.
 */
function formFillableSchema(schema: unknown): { ok: true } | { ok: false; reason: string } {
  if (!isRecord(schema)) return { ok: true };
  if (Array.isArray(schema["enum"])) return { ok: true };
  const type = schema["type"];
  if (type === "string" || type === "number" || type === "integer" || type === "boolean") {
    return { ok: true };
  }
  if (type === "object") return { ok: false, reason: "an object" };
  if (type === "array") {
    const items = schema["items"];
    if (isRecord(items)) {
      const itemType = items["type"];
      if (
        itemType === "string" ||
        itemType === "number" ||
        itemType === "integer" ||
        itemType === "boolean" ||
        Array.isArray(items["enum"])
      ) {
        return { ok: true };
      }
    }
    return { ok: false, reason: "an array of objects" };
  }
  return { ok: true };
}

/** `<field>: <message>` for each ajv error, in the order ajv produced them. */
function formatAjvErrors(
  errors: readonly { instancePath?: string; message?: string }[] | null | undefined,
): string[] {
  if (errors === null || errors === undefined) return [];
  return errors.map((error) => {
    const field = (error.instancePath ?? "").replace(/^\//, "").replace(/\//g, ".");
    const message = error.message ?? "is invalid";
    return field.length === 0 ? message : `${field}: ${message}`;
  });
}

/**
 * The compensation for a `create`: a delete whose path is the create's path plus
 * exactly one placeholder. Anything less specific could delete the wrong record,
 * and an operation with additional segments is a different resource.
 */
function compensationFor(
  op: OperationDescriptor,
  operations: readonly OperationDescriptor[],
): Proposal["undo"] {
  for (const candidate of operations) {
    if (candidate.effect !== "delete") continue;
    if (!candidate.path.startsWith(`${op.path}/`)) continue;
    const remainder = candidate.path.slice(op.path.length + 1);
    const placeholders = pathPlaceholders(remainder);
    if (placeholders.length !== 1) continue;
    if (remainder !== `{${placeholders[0]}}`) continue;
    return { operationId: candidate.id, method: candidate.method, path: candidate.path };
  }
  return null;
}

interface Resolution {
  /** Field values, keyed by the name the caller's `from` map used. */
  values: Record<string, unknown>;
  /** The first referenced entity, whole: the preImage and ETag source. */
  entity: { key: string; data: Record<string, unknown>; etag?: string } | undefined;
}

/**
 * The value `from` intends for one body or parameter name.
 *
 * The exact property wins when the entity has it. Otherwise the record's own
 * `id` answers the name that identifier is called: `id`, or `<type>Id` — the
 * design's example maps `orderId` to an order ref, and an order object has `id`,
 * not `orderId`.
 *
 * The type comes from the ref itself: `entity:<type>:<id>` states it, and a
 * `result:<operationId>:<hash>` ref gets it from that read's path (`GetOrder` on
 * `/orders/{id}` is an order). Both shapes matter: the orchestrator stores every
 * read as a `result:` key, so requiring an `entity:` ref would leave the
 * documented call unreachable from a chat turn. An `entity:` ref additionally
 * has to name the record's own id, so a copied dataset cannot lend another
 * record's identifier. Nothing else is guessed: a name like `customerId` is a
 * different field, and inventing it would send a request the human never saw.
 */
function singularOrType(type: string): string {
  return type.endsWith("s") && !type.endsWith("ss") ? type.slice(0, -1) : type;
}

function resourceTypeOf(
  refKey: string,
  operations: readonly OperationDescriptor[],
): string | undefined {
  const entityMatch = /^entity:([^:]+):.+$/.exec(refKey);
  if (entityMatch !== null) return singularOrType(entityMatch[1] ?? "");
  const resultMatch = /^result:([^:]+):/.exec(refKey);
  if (resultMatch === null) return undefined;
  const operationId = resultMatch[1];
  const read = operations.find((candidate) => candidate.id === operationId);
  if (read === undefined) return undefined;
  // The last literal segment, not the first: `/orders/{id}/notes/{noteId}`
  // returns a note, so its id must never be offered as an `orderId`.
  const segments = read.path.split("/").filter((segment) => segment.length > 0 && !segment.startsWith("{"));
  const last = segments[segments.length - 1];
  return last === undefined ? undefined : singularOrType(last);
}

function resolveEntityField(
  data: Record<string, unknown>,
  name: string,
  refKey: string,
  operations: readonly OperationDescriptor[],
): unknown {
  const exact = data[name];
  if (exact !== undefined) return exact;

  const type = resourceTypeOf(refKey, operations);
  const ownId = data["id"];
  if (type === undefined || ownId === undefined) return undefined;

  const entityMatch = /^entity:[^:]+:(.+)$/.exec(refKey);
  if (entityMatch !== null && String(ownId) !== (entityMatch[1] ?? "")) return undefined;

  if (name === "id" || name === `${type}Id`) return ownId;
  return undefined;
}

function resolveRefs(
  session: SessionState,
  op: OperationDescriptor,
  from: Record<string, string>,
  operations: readonly OperationDescriptor[],
): { ok: true; resolved: Resolution } | { ok: false; error: string } {
  const values: Record<string, unknown> = {};
  let entity: Resolution["entity"];

  for (const [target, key] of Object.entries(from)) {
    const headerError = rejectSuppliedHeader(op, target, "`from`");
    if (headerError !== undefined) return { ok: false, error: headerError };
    const entry = session.datasets.get(key);
    if (entry === undefined) {
      const available = availableOfSameShape(session, key);
      return {
        ok: false,
        error:
          `dataset key "${key}" for "${target}" does not exist; available: ` +
          `${available.length === 0 ? "none" : available.join(", ")}`,
      };
    }
    if (!isRecord(entry.data)) {
      return {
        ok: false,
        error:
          `dataset key "${key}" holds ${Array.isArray(entry.data) ? "a list" : "a scalar"}, ` +
          "not one entity; compose reads fields from a single object",
      };
    }
    const value = resolveEntityField(entry.data, target, key, operations);
    if (value === undefined) {
      return {
        ok: false,
        error: `dataset entity "${key}" has no field "${target}"; its fields: ${names(sortedKeys(entry.data))}`,
      };
    }
    if (!isComposableName(op, target)) {
      return {
        ok: false,
        error:
          `"${target}" is neither a body property nor a parameter of ${op.id}; ` +
          `parameters: ${names(op.parameters.map((parameter) => parameter.name).sort())}`,
      };
    }
    values[target] = value;
    if (entity === undefined) {
      entity = {
        key,
        data: entry.data,
        ...(entry.etag === undefined ? {} : { etag: entry.etag }),
      };
    }
  }

  return { ok: true, resolved: { values, entity } };
}

function rowsOf(entry: { data: unknown; rows?: unknown[] }): unknown[] {
  return entry.rows ?? (Array.isArray(entry.data) ? entry.data : [entry.data]);
}

function rowsTouch(rows: readonly unknown[], ids: ReadonlySet<string>): boolean {
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const id = row["id"];
    if (id !== undefined && ids.has(String(id))) return true;
  }
  return false;
}

/**
 * Every stored dataset the write can make stale: the entities it touches, every
 * read of the same resource, and any read whose rows carry a touched id.
 *
 * Computed at compose time, not at execute time: compose is the moment the write's
 * identity is fixed, a stored list is testable, and recomputing later would see a
 * dataset a later turn may already have replaced.
 */
function invalidateFor(
  session: SessionState,
  op: OperationDescriptor,
  resolved: Resolution,
  operations: readonly OperationDescriptor[],
): string[] {
  const touched = new Set<string>();
  if (resolved.entity !== undefined) {
    const entityId = resolved.entity.key.split(":")[2];
    if (entityId !== undefined) touched.add(entityId);
    const id = resolved.entity.data["id"];
    if (id !== undefined) touched.add(String(id));
  }
  for (const value of Object.values(resolved.values)) {
    if (typeof value === "string" || typeof value === "number") touched.add(String(value));
  }

  const resource = firstSegment(op.path);
  const readsOfResource = new Set(
    operations
      .filter((candidate) => candidate.effect === "read" && firstSegment(candidate.path) === resource)
      .map((candidate) => candidate.id),
  );

  const stale: string[] = [];
  for (const [key, entry] of session.datasets) {
    const segments = key.split(":");
    if (segments[0] === "entity") {
      if (touched.has(segments.slice(2).join(":"))) stale.push(key);
      continue;
    }
    if (segments[0] !== "result") continue;
    if (readsOfResource.has(entry.operationId)) {
      stale.push(key);
      continue;
    }
    if (rowsTouch(rowsOf(entry), touched)) stale.push(key);
  }
  return [...new Set(stale)];
}

/**
 * `update`: changed fields only; `create`: every body field; `delete`: the preImage.
 *
 * Both sides are deep-copied. `preImage[field]` is a live reference into the
 * dataset, so without the copy a later write to that entity would rewrite the diff a
 * human already confirmed — and the body a PATCH undo sends.
 */
function computeDiff(
  op: OperationDescriptor,
  body: Record<string, unknown>,
  preImage: Record<string, unknown> | undefined,
): Proposal["diff"] {
  if (op.effect === "delete") {
    if (preImage === undefined) return [{ field: "record", to: null }];
    return [{ field: "record", from: deepCopy(preImage), to: null }];
  }
  if (op.effect === "create") {
    return Object.keys(body)
      .sort()
      .map((field) => ({ field, to: deepCopy(body[field]) }));
  }
  if (preImage === undefined) return [];
  const diff: Proposal["diff"] = [];
  for (const field of Object.keys(body).sort()) {
    const from = preImage[field];
    const to = body[field];
    if (JSON.stringify(from) === JSON.stringify(to)) continue;
    diff.push(
      from === undefined
        ? { field, to: deepCopy(to) }
        : { field, from: deepCopy(from), to: deepCopy(to) },
    );
  }
  return diff;
}

/**
 * The body a `PUT` undo would send, or `null` when it cannot be honest.
 *
 * A `PUT` replaces the resource, so the compensation is the previous state — but
 * the previous *write* representation, not the read representation: a read also
 * carries `etag`, `created_at`, `id` and nested collections, and a schema with
 * `additionalProperties: false` rejects them. Picking exactly the schema's own
 * properties and re-validating the result is the only way to promise an undo that
 * will not fail after the human was told it was available.
 */
export function putUndoBody(
  op: OperationDescriptor,
  preImage: Record<string, unknown>,
): Record<string, unknown> | null {
  const properties = op.bodySchema?.properties;
  if (properties === undefined) return deepCopy(preImage);
  const body: Record<string, unknown> = {};
  for (const name of Object.keys(properties)) {
    if (preImage[name] !== undefined) body[name] = deepCopy(preImage[name]);
  }
  const validator = bodyValidatorFor(op);
  if (validator !== null && !validator(body)) return null;
  return body;
}

/**
 * Composes one write proposal, or explains why it cannot.
 *
 * The order is the brief's, and it is the order that makes each failure honest:
 * resolve refs, apply overrides, find missing required fields, validate, fill path
 * params, freeze, diff, precondition, compensation, invalidate, lifetime. A body
 * with a missing required field is deliberately *not* a validation failure: that is
 * the FormCard case, not a model mistake.
 */
export function composeProposal(input: ComposeInput): ComposeResult {
  const { session, op, args, operations } = input;
  const now = input.now ?? (() => Date.now());

  if (op.effect === "read") {
    return {
      ok: false,
      error: `${op.id} is a read operation; reads execute directly, not as proposals`,
    };
  }

  const from = args.from ?? {};
  const overrides = args.overrides ?? {};
  const explicitParams = args.params ?? {};
  if (!isRecord(from)) {
    return { ok: false, error: "`from` must be an object mapping a name to a dataset key" };
  }
  if (!isRecord(overrides)) {
    return { ok: false, error: "`overrides` must be an object of body fields" };
  }
  if (!isRecord(explicitParams)) {
    return { ok: false, error: "`params` must be an object" };
  }

  const bodyProperties = new Set(sortedKeys(op.bodySchema?.properties));
  const parameterNames = new Set(op.parameters.map((parameter) => parameter.name));

  for (const name of Object.keys(overrides)) {
    const headerError = rejectSuppliedHeader(op, name, "`overrides`");
    if (headerError !== undefined) return { ok: false, error: headerError };
    if (!bodyProperties.has(name) && !parameterNames.has(name)) {
      return {
        ok: false,
        error:
          `override "${name}" is neither a body property nor a parameter of ${op.id}; ` +
          `body properties: ${names([...bodyProperties].sort())}; ` +
          `parameters: ${names([...parameterNames].sort())}`,
      };
    }
  }

  for (const name of Object.keys(explicitParams)) {
    const headerError = rejectSuppliedHeader(op, name, "`params`");
    if (headerError !== undefined) return { ok: false, error: headerError };
    if (!parameterNames.has(name)) {
      return {
        ok: false,
        error:
          `"${name}" is not a parameter of ${op.id}; declared parameters: ` +
          `${names([...parameterNames].sort())}`,
      };
    }
  }

  const declaredUserFields = args.userFields ?? [];
  const fillableUserFields: string[] = [];
  const ignoredUserFields: { name: string; reason: string }[] = [];
  for (const name of declaredUserFields) {
    if (!bodyProperties.has(name)) {
      return {
        ok: false,
        error:
          `userFields names "${name}", which is not a body property of ${op.id}; ` +
          `body properties: ${names([...bodyProperties].sort())}`,
      };
    }
    const propertySchema = isRecord(op.bodySchema?.properties)
      ? (op.bodySchema.properties as Record<string, unknown>)[name]
      : undefined;
    const shape = formFillableSchema(propertySchema);
    if (!shape.ok) {
      // A form control cannot type an object: keep the field out of the form
      // instead of breaking the turn; the caller tells the model why.
      ignoredUserFields.push({ name, reason: shape.reason });
      continue;
    }
    fillableUserFields.push(name);
  }

  const resolved = resolveRefs(session, op, from, operations);
  if (!resolved.ok) return resolved;

  const body: Record<string, unknown> = {};
  const params: Record<string, unknown> = {};
  for (const [name, value] of Object.entries({
    ...explicitParams,
    ...resolved.resolved.values,
    ...overrides,
  })) {
    const parameter = op.parameters.find((candidate) => candidate.name === name);
    if (parameter !== undefined && parameter.in !== "header") params[name] = value;
    else if (bodyProperties.has(name)) body[name] = value;
    else params[name] = value;
  }

  for (const placeholder of pathPlaceholders(op.path)) {
    if (params[placeholder] === undefined) {
      return {
        ok: false,
        error:
          `${op.id}: path placeholder "{${placeholder}}" has no value; ` +
          "supply it in `from` or `overrides`",
      };
    }
  }

  const required = op.bodySchema?.required ?? [];
  const missingFields: FormField[] = [];
  const userFields: string[] = [];
  for (const name of required) {
    if (body[name] !== undefined) continue;
    missingFields.push(formFieldFor(name, op.bodySchema?.properties?.[name]));
    userFields.push(name);
  }
  for (const name of fillableUserFields) {
    if (body[name] === undefined && !userFields.includes(name)) userFields.push(name);
  }

  if (missingFields.length === 0) {
    const validator = bodyValidatorFor(op);
    if (validator !== null && !validator(body)) {
      return {
        ok: false,
        error: `${op.id} body is invalid: ${formatAjvErrors(validator.errors).join("; ") || "no detail"}`,
      };
    }
  }

  const preImage =
    op.effect === "update" || op.effect === "delete" ? resolved.resolved.entity?.data : undefined;

  const headers: Record<string, string> = {};
  if (op.effect === "update" || op.effect === "delete") {
    const unsatisfiable = headerParameters(op).find(
      (parameter) => parameter.required && !isIfMatch(parameter.name) && !isContentType(parameter.name),
    );
    if (unsatisfiable !== undefined) {
      return {
        ok: false,
        error:
          `${op.id} requires the header "${unsatisfiable.name}", which this server cannot derive ` +
          "from a dataset entry; it refuses to send a guessed value",
      };
    }
    const ifMatch = headerParameters(op).find((parameter) => isIfMatch(parameter.name));
    const etag = resolved.resolved.entity?.etag;
    if (ifMatch !== undefined) {
      if (etag !== undefined) {
        headers[ifMatch.name] = etag;
      } else if (ifMatch.required) {
        return {
          ok: false,
          error:
            `${op.id} requires "${ifMatch.name}", but no ETag is known for the entity; ` +
            "re-read it so the precondition can be sent",
        };
      }
    }
  }

  const diff = computeDiff(op, body, preImage);

  let undo: Proposal["undo"] = null;
  let undoable = false;
  if (op.effect === "update" && preImage !== undefined) {
    if (op.method.toUpperCase() === "PUT") {
      if (putUndoBody(op, preImage) !== null) {
        undo = { operationId: op.id, method: op.method, path: op.path };
        undoable = true;
      }
    } else if (op.method.toUpperCase() === "PATCH") {
      // Reversible only when every changed field has a known previous value and is
      // a body property: a reversed PATCH cannot express anything else.
      const reversible =
        diff.length > 0 &&
        diff.every((entry) => entry.from !== undefined && bodyProperties.has(entry.field));
      if (reversible) {
        undo = { operationId: op.id, method: op.method, path: op.path };
        undoable = true;
      }
    }
  } else if (op.effect === "create") {
    undo = compensationFor(op, operations);
    undoable = undo !== null;
  }

  const at = now();
  const proposal: Proposal = {
    id: nextProposalId(session, op.id, at),
    operationId: op.id,
    method: op.method,
    path: op.path,
    params,
    body: deepCopy(body),
    headers,
    diff,
    requires: [...op.requires],
    undo,
    userFields,
    invalidate: invalidateFor(session, op, resolved.resolved, operations),
    undoable,
    createdAt: new Date(at).toISOString(),
    expiresAt: new Date(at + PROPOSAL_TTL_MS).toISOString(),
    ...(preImage === undefined ? {} : { preImage: deepCopy(preImage) }),
  };

  return { ok: true, proposal, missingFields, ignoredUserFields };
}
