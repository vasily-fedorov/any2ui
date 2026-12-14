import type { ApiProfile, Effect, OperationProfile } from "@a2ui/shared-protocol";
import type { OperationDescriptor } from "../openapi/parser";
import { descriptionFromProfile } from "../openapi/classify";

/**
 * One tool as data, not as an AI SDK object.
 *
 * The `ai` package pulls Node types into the program, and this package's source
 * program runs with `"types": []` on purpose (see `src/runtime.ts`). Keeping the
 * built tool a plain record means the tool builder is testable now and Task 9
 * adapts it to `jsonSchema()`/`tool()` at the one place that already owns the
 * AI SDK dependency. `parametersJsonSchema` is a JSON Schema *value*, so the
 * adapter is a passthrough rather than a reconstruction.
 *
 * `effect` and `readOnly` are the write/read marker: Task 11 only executes an
 * operation after a confirmed proposal, and it must be able to tell the two
 * apart from the tool alone. `operationId` is the profile/spec key the executor
 * needs; `name` is the sanitized, collision-free name the model sees.
 */
export interface ToolDefinition {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
  operationId: string;
  method: string;
  path: string;
  effect: Effect;
  /** True for `effect: "read"`: the only effects that may hit the target directly. */
  readOnly: boolean;
  adminOnly: boolean;
}

const NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_NAME_LENGTH = 64;

/**
 * Mirrors the canonical id sanitizer in `shared-protocol/src/openapi/parse-spec.ts`.
 *
 * `OperationDescriptor.id` is already sanitized by the spec parser, so for real
 * operations this is the identity function — it is here to hold the contract
 * when a caller hands over a hand-built descriptor, and re-running it must never
 * change an already-valid id. The rules are duplicated rather than imported
 * because the shared parser keeps its sanitizer private, and widening the shared
 * package is Task 8's surface, not this one's.
 */
export function sanitizeToolName(raw: string): string {
  if (NAME_PATTERN.test(raw)) return raw;
  const replaced = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, MAX_NAME_LENGTH);
  const trimmed = replaced.replace(/^_+|_+$/g, "");
  return trimmed.length > 0 ? trimmed : "operation";
}

/** Truncates the base so `base + "_" + suffix` stays inside the 64-char contract. */
function withSuffix(base: string, suffix: string): string {
  const tail = `_${suffix}`;
  return `${base.slice(0, Math.max(0, MAX_NAME_LENGTH - tail.length))}${tail}`;
}

/**
 * Picks an unused tool name: the sanitized id, then `<id>_<METHOD>` (the method
 * suffix the design prescribes for collisions), then `<id>_<n>`.
 *
 * The caller assigns names in a sorted order, so which side of a collision keeps
 * the bare name is decided by (id, method, path) rather than by whatever order
 * the spec happened to list operations in — the same spec always produces the
 * same names, which is what keeps the prompt prefix cacheable.
 */
function uniqueName(base: string, method: string, used: Set<string>): string {
  if (!used.has(base)) return base;
  const byMethod = withSuffix(base, method.toUpperCase());
  if (!used.has(byMethod)) return byMethod;
  for (let counter = 2; ; counter += 1) {
    const candidate = withSuffix(base, String(counter));
    if (!used.has(candidate)) return candidate;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The spec schema when it is a JSON Schema object, else the loosest useful type. */
function paramSchema(schema: unknown): Record<string, unknown> {
  return isRecord(schema) ? schema : { type: "string" };
}

/**
 * Which declaration wins when one parameter name appears in several `in`
 * locations. OpenAPI permits `id` in path *and* query; emitting both under one
 * `properties` key would silently keep the last one and could pair the surviving
 * type with the other declaration's `required`, so the collision is resolved
 * here instead: the smallest rank supplies the base schema, and a type conflict
 * widens it rather than picking a side.
 */
const PARAM_PRECEDENCE = new Map<string, number>([
  ["path", 0],
  ["query", 1],
  ["cookie", 2],
]);

function precedenceRank(location: string): number {
  return PARAM_PRECEDENCE.get(location) ?? PARAM_PRECEDENCE.size;
}

/** Non-empty `type` string of a schema, if it has one. */
function schemaType(schema: Record<string, unknown>): string | undefined {
  return typeof schema["type"] === "string" ? schema["type"] : undefined;
}

/**
 * Widens the base schema's `type` to the union of every declared one.
 *
 * Types are de-duplicated and sorted so the emitted schema — and therefore the
 * prompt prefix hash — does not depend on the order the spec listed parameters
 * in. A schema without a `type` is left alone: there is nothing to widen.
 */
function widenType(base: Record<string, unknown>, others: readonly Record<string, unknown>[]): Record<string, unknown> {
  const baseType = schemaType(base);
  if (baseType === undefined) return base;
  const types = new Set<string>([baseType]);
  for (const other of others) {
    const otherType = schemaType(other);
    if (otherType !== undefined) types.add(otherType);
  }
  if (types.size === 1) return base;
  return { ...base, type: [...types].sort() };
}

/**
 * The JSON Schema the model must satisfy when calling this operation.
 *
 * The four properties are the `ToolArgs` contract in design §6.3:
 * - `params` — the declared path/query parameters. `in: "header"` is excluded:
 *   auth and content headers are set by the target client from config, never by
 *   the model, and exposing them would invite the model to invent tokens.
 * - `from` — parameter name to dataset key, so a write can reuse a value the
 *   user already picked instead of retyping it.
 * - `overrides` — the request body properties, present only when the operation
 *   declares a JSON body. Deliberately **no `required`**: a write call may omit
 *   required body fields, and compose turns those into `userFields` for the
 *   FormCard (design §6.3). Requiring them here made the model drop the tool
 *   call and invent a `proposalId` out of the operation name.
 * - `userFields` — body fields the human still has to fill in.
 *
 * `from` and `userFields` are declared unconditionally: they are meaningful for
 * a read (sourcing a filter) as well as a write, and an executor that cannot see
 * them must reject a valid call. `required` is only emitted on `params` when
 * non-empty so an operation with no mandatory path/query input carries no
 * dangling empty array.
 */
export function parametersJsonSchemaFor(operation: OperationDescriptor): Record<string, unknown> {
  const declared = operation.parameters.filter(
    (parameter) => parameter.in !== "header" && parameter.name.length > 0,
  );

  // One name, one `properties` entry: the highest-precedence declaration decides
  // the base schema, equal-ranked duplicates keep the first, and a type conflict
  // across locations widens instead of silently dropping a declaration.
  interface ParamSlot {
    location: string;
    schema: Record<string, unknown>;
    others: Record<string, unknown>[];
  }
  const slots = new Map<string, ParamSlot>();
  const requiredParams: string[] = [];
  const seenRequired = new Set<string>();

  for (const parameter of declared) {
    const schema = paramSchema(parameter.schema);
    const slot = slots.get(parameter.name);
    if (slot === undefined) {
      slots.set(parameter.name, { location: parameter.in, schema, others: [] });
    } else if (precedenceRank(parameter.in) < precedenceRank(slot.location)) {
      slot.others.push(slot.schema);
      slot.schema = schema;
      slot.location = parameter.in;
    } else {
      slot.others.push(schema);
    }
    if (parameter.required && !seenRequired.has(parameter.name)) {
      seenRequired.add(parameter.name);
      requiredParams.push(parameter.name);
    }
  }

  const properties: Record<string, unknown> = {};
  if (slots.size > 0) {
    properties["params"] = {
      type: "object",
      properties: Object.fromEntries(
        [...slots].map(([name, slot]) => [name, widenType(slot.schema, slot.others)]),
      ),
      ...(requiredParams.length > 0 ? { required: requiredParams } : {}),
      additionalProperties: false,
    };
  }
  properties["from"] = { type: "object", additionalProperties: { type: "string" } };

  const body = operation.bodySchema;
  if (body !== undefined) {
    properties["overrides"] = {
      type: "object",
      properties: body.properties,
      additionalProperties: true,
    };
    properties["userFields"] = { type: "array", items: { type: "string" } };
  }

  return { type: "object", properties, additionalProperties: false };
}

/** Sorting key that does not depend on the caller's array order. */
function orderKey(operation: OperationDescriptor): string {
  return `${operation.id}\u0000${operation.method}\u0000${operation.path}`;
}

/**
 * The profile entry for an operation, or `undefined` when the profile has none.
 *
 * `Object.hasOwn` rather than `profile.operations[id]`: an id such as
 * `constructor` or `toString` would otherwise resolve to an inherited function
 * and throw when its fields are read. A record parsed from JSON has a normal
 * prototype, so own-ness is the only correct test here.
 */
function profileEntry(
  profile: ApiProfile | undefined,
  id: string,
): OperationProfile | undefined {
  if (profile === undefined || !Object.hasOwn(profile.operations, id)) return undefined;
  return profile.operations[id];
}

/**
 * Builds the model-facing tool list from operations plus the profile.
 *
 * Filters here as well as in `classifyOperations` on purpose: this function is
 * public and takes a bare descriptor list, so a caller that skipped the
 * classifier must still never hand the model a `noise` or `hidden` operation.
 *
 * **Pass the same profile you classified with.** When a profile entry exists it
 * is authoritative for `description`, `effect` and `adminOnly` — the classifier
 * already applied those to its `business` descriptors, and reading them back from
 * the descriptor instead would let a profile-declared `delete` reach the model
 * marked read-only. An operation the profile does not cover falls back to the
 * descriptor's own `descriptionForLlm`/`effect`/`adminOnly`; a differing or
 * absent profile is therefore honoured rather than rejected, but a bare
 * descriptor list built with profile P and read with profile Q yields exactly
 * the bare-descriptor result for everything Q does not mention.
 *
 * The result has a null prototype so an operation id of `__proto__` becomes an
 * ordinary own key instead of replacing the record's prototype (which would
 * leave `Object.keys` blind to the tool while property access still found it).
 */
export function buildTools(
  operations: readonly OperationDescriptor[],
  profile?: ApiProfile,
): Record<string, ToolDefinition> {
  const tools: Record<string, ToolDefinition> = Object.create(null) as Record<
    string,
    ToolDefinition
  >;
  const used = new Set<string>();

  const sorted = [...operations].sort((a, b) => {
    const left = orderKey(a);
    const right = orderKey(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });

  for (const operation of sorted) {
    const entry = profileEntry(profile, operation.id);
    if (entry?.hidden === true || entry?.usefulness === "noise") continue;

    const name = uniqueName(sanitizeToolName(operation.id), operation.method, used);
    used.add(name);

    const profiled = entry === undefined ? operation.descriptionForLlm : descriptionFromProfile(entry);
    const description =
      profiled.trim().length > 0 ? profiled : `${operation.method} ${operation.path}`;
    const effect = entry === undefined ? operation.effect : entry.effect;

    tools[name] = {
      name,
      description,
      parametersJsonSchema: parametersJsonSchemaFor(operation),
      operationId: operation.id,
      method: operation.method,
      path: operation.path,
      effect,
      readOnly: effect === "read",
      adminOnly: entry === undefined ? operation.adminOnly : entry.adminOnly,
    };
  }

  return tools;
}
