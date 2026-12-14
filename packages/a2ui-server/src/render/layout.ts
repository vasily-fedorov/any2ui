import type { A2uiComponent } from "@a2ui/shared-protocol";
import type { ResultDigest } from "../dataset/types";
import { catalog, catalogComponentNames, componentValidator } from "./catalog";
import {
  ARRAY_ITEM,
  childSlotsFor,
  dataBindingPropsFor,
  unionDescriptionAt,
  unionObjectBranchCountAt,
} from "./schema-walk";

/**
 * The gate every LLM-authored layout passes before it reaches the client
 * (design §4.4). One pass returns *all* problems, because the retry budget is
 * one: the model has to be able to fix everything from a single error list.
 *
 * Checks, in the order the design lists them:
 *
 * 0. the wire envelope — every entry is an object with a non-empty string `id`
 *    and `component`. Neither the vendored nor the custom schemas declare
 *    `id` (they validate a component body, not the envelope), while
 *    `web_core`'s `InternalComponentPayload.id` is mandatory, so an id-less
 *    layout would otherwise pass and then fail to render;
 * 1. exactly one root — a component nobody references — and its id is `root`,
 *    because `createSurface` carries no `rootId` and `SurfaceModel.rootId`
 *    defaults to `"root"`;
 * 2. every child reference resolves to an existing component. The positions
 *    that count are read from the component's *schema* (`schema-walk.ts`), so
 *    payload that happens to use a key like `children` is not an edge;
 * 3. no cycles;
 * 4. every component type exists in the merged catalog and its properties
 *    satisfy that component's schema (custom components validate too, because
 *    they are in the same catalog the validators were compiled from);
 * 5. required fields are present — the schema `required` list does this, plus
 *    one explicit rule: a component whose schema requires `children` must give
 *    a non-empty array. `ChildList` has no `minItems`, so a `Column` with
 *    `children: []` would otherwise compile into a blank surface.
 */

export type LayoutValidation = { ok: true } | { ok: false; errors: string[] };

/** Cap per component so one deeply-wrong value cannot drown the rest. */
const MAX_ERRORS_PER_COMPONENT = 8;

/**
 * Envelope keys the protocol defines on every component. They are legal on the
 * component object itself, so an `additionalProperties` complaint about one *at
 * the root* is the schema's, never the layout's — and telling the model to
 * delete `id` would be actively wrong.
 *
 * Only the root: sixteen objects inside the vendored schemas set
 * `additionalProperties: false` (`Tabs.tabs` items, `ChoicePicker.options`
 * items, `DataBinding`, `Action.event`, `@metadata`, …) and those mean what they
 * say. A stray `id` in a tab entry is a typo the client would drop, so it must
 * be reported like any other extra key.
 */
const PROTOCOL_KEYS: ReadonlySet<string> = new Set([
  "id",
  "component",
  "@catalogId",
  "@accessibility",
  "@metadata",
  "@checks",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

interface Reference {
  /** Where the reference lives, e.g. `children[0]`, for the error message. */
  at: string;
  /** The referenced component id. */
  id: string;
}

/** Collect the ids a `ChildList`-shaped value names. */
function collectListRefs(value: unknown, at: string, refs: Reference[]): void {
  if (isStringArray(value)) {
    value.forEach((id, index) => refs.push({ at: `${at}[${index}]`, id }));
    return;
  }
  if (isRecord(value) && typeof value["componentId"] === "string") {
    // The dynamic-list template: the template component is rendered too, so it
    // is referenced, not a root.
    refs.push({ at: `${at}.componentId`, id: value["componentId"] });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => collectListRefs(entry, `${at}[${index}]`, refs));
  }
}

/**
 * Every child reference a component makes, with its location.
 *
 * The positions come from the component's schema, not from key names, so a
 * `DataTable` over rows that carry `children`, a `FormCard` field whose
 * `default` carries `child`, and an `Action`'s `context` never register as
 * edges. `childSlotsFor` walks `properties`/`items`/`allOf` and stops at refs
 * to `$defs/Child`, `ChildList`, `ComponentId`; nothing else is followed.
 */
function referencesOf(component: A2uiComponent): Reference[] {
  const refs: Reference[] = [];

  const emit = (value: unknown, at: string, kind: "single" | "list"): void => {
    if (kind === "list") {
      collectListRefs(value, at, refs);
      return;
    }
    if (typeof value === "string") refs.push({ at, id: value });
  };

  const walk = (
    value: unknown,
    segments: readonly string[],
    at: string,
    kind: "single" | "list",
  ): void => {
    const [segment, ...rest] = segments;
    if (segment === undefined) {
      emit(value, at, kind);
      return;
    }
    if (segment === ARRAY_ITEM) {
      if (!Array.isArray(value)) return;
      value.forEach((entry, index) => walk(entry, rest, `${at}[${index}]`, kind));
      return;
    }
    if (!isRecord(value)) return;
    walk(value[segment], rest, at === "" ? segment : `${at}.${segment}`, kind);
  };

  for (const slot of childSlotsFor(component.component)) {
    walk(component, slot.path, "", slot.kind);
  }
  return refs;
}

/** `components[2] (table)` — the prefix every error carries. */
function where(index: number, component: unknown): string {
  const id = isRecord(component) ? component["id"] : undefined;
  if (!isNonEmptyString(id)) return `components[${index}]`;
  return `components[${index}] (${id})`;
}

/** RFC 6901 segment unescaping for ajv's `instancePath`. */
function unescapeSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

/** Instance path from ajv (`/columns/0/key`) as a readable `.columns[0].key`. */
function readablePath(instancePath: string): string {
  if (instancePath === "") return "";
  const segments = instancePath.split("/").slice(1).map(unescapeSegment);
  let out = "";
  for (const segment of segments) {
    if (/^\d+$/.test(segment)) out += `[${segment}]`;
    else out += `${out === "" ? "" : "."}${segment}`;
  }
  return out;
}

function allowedShapes(): string {
  return catalogComponentNames.join(", ");
}

interface AjvLikeError {
  keyword: string;
  instancePath: string;
  message?: string;
  params: Record<string, unknown>;
}

/**
 * One actionable line for an ajv error; only the keywords the catalog uses.
 *
 * `componentName` is the schema context, used to name the shapes a failed union
 * accepts. The union line absorbs its branches' complaints: `must be object`
 * three times over is worse than nothing, because only one branch is ever meant.
 */
function describeAjvError(componentName: string, error: AjvLikeError): string | null {
  const path = readablePath(error.instancePath);
  const at = path === "" ? "" : `${path}: `;
  const params = error.params;

  switch (error.keyword) {
    case "required":
      return `${at}missing required property "${String(params["missingProperty"])}"`;
    case "const":
      return `${at}must equal "${String(params["allowedValue"])}"`;
    case "enum":
      return `${at}must be one of ${(params["allowedValues"] as unknown[]).join(", ")}`;
    case "type":
      return `${at}must be ${String(params["type"])}`;
    case "additionalProperties": {
      const property = String(params["additionalProperty"]);
      // Envelope keys are legal only on the component object itself; at any
      // deeper path the schema's `additionalProperties: false` is the rule.
      if (error.instancePath === "" && PROTOCOL_KEYS.has(property)) return null;
      return `${at}unexpected property "${property}"`;
    }
    case "oneOf":
    case "anyOf": {
      const union = unionDescriptionAt(componentName, error.instancePath);
      if (union === null) return `${at}must match exactly one allowed shape`;
      const example = union.example === null ? "" : ` (e.g. ${union.example})`;
      return `${at}must be ${union.shapes}${example}`;
    }
    case "format": {
      const format = String(params["format"]);
      const example =
        format === "date"
          ? ' (e.g. "2026-01-02")'
          : format === "time"
            ? ' (e.g. "13:45:00")'
            : format === "date-time"
              ? ' (e.g. "2026-01-02T13:45:00")'
              : "";
      return `${at}must be a valid ${format}${example}`;
    }
    case "minItems":
      return `${at}must list at least ${String(params["limit"])} item(s)`;
    case "if": {
      const failing = params["failingKeyword"];
      if (failing === "then") return `${at}does not match the required form`;
      if (failing === "else") return `${at}must not match the excluded form`;
      return `${at}${error.message ?? "does not match the component schema"}`;
    }
    default:
      return `${at}${error.message ?? "does not match the component schema"}`;
  }
}

/** Schema errors for one component, deduplicated and capped. */
function schemaErrors(index: number, component: A2uiComponent): string[] {
  const validate = componentValidator(component.component);
  if (validate === undefined) {
    return [
      `${where(index, component)}: unknown component "${component.component}"; ` +
        `use one of: ${allowedShapes()}`,
    ];
  }

  const valid = validate(component);
  if (valid) return [];

  // `component` narrows to `never` past ajv's type guard, so the name comes
  // from the validated body rather than the narrowed argument.
  const body: Record<string, unknown> = component;
  const componentName = String(body["component"]);
  const raw = validate.errors ?? [];

  // A failed `oneOf`/`anyOf` owns its branches: they are alternatives that were
  // each rejected, so printing one line per branch gives the model a list of
  // things not to write. The union itself is rewritten into one line naming the
  // accepted shapes, and branch complaints at the same instance path are
  // dropped. Errors *inside* a branch (e.g. `rows/@path: must be a string`) are
  // kept: they usually pinpoint the actual mistake.
  //
  // Two keywords at the union's own path survive the collapse, and only when the
  // union has exactly one object-shaped branch. Then the stray key or missing
  // field is unambiguous — `DataTable.rows` is array | binding, the binding is
  // the only object, so `rows: unexpected property "bogus"` is a real diagnosis
  // — and the branch must have been the one the value carried, because there is
  // no other object branch ajv could have complained about at this path.
  //
  // With two or more object branches ajv reports each failing branch's
  // `required`/`additionalProperties` at the union's own path, and the lines
  // name the branch the value did not choose: a valid `{event: {name: "go"}}`
  // yields `missing required property "functionCall"` and `unexpected property
  // "event"`. Both are dropped and the shape summary — always correct — stands
  // alone. A branch `type` mismatch is never specific: `must be array` three
  // times over is the branch-shape noise the collapse exists to remove.
  const unionPaths = new Set(
    raw
      .filter((error) => error.keyword === "oneOf" || error.keyword === "anyOf")
      .map((error) => error.instancePath),
  );
  const singleObjectBranch = new Set<string>();
  for (const instancePath of unionPaths) {
    const objectBranches = unionObjectBranchCountAt(componentName, instancePath);
    if (objectBranches === 1) singleObjectBranch.add(instancePath);
  }

  const seen = new Set<string>();
  const lines: string[] = [];
  for (const error of raw) {
    if (unionPaths.has(error.instancePath)) {
      const specific =
        singleObjectBranch.has(error.instancePath) &&
        (error.keyword === "additionalProperties" || error.keyword === "required");
      if (error.keyword !== "oneOf" && error.keyword !== "anyOf" && !specific) continue;
    }
    const described = describeAjvError(component.component, error);
    if (described === null) continue;
    const line = `${where(index, component)}: ${described}`;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }

  if (lines.length <= MAX_ERRORS_PER_COMPONENT) return lines;
  const shown = lines.slice(0, MAX_ERRORS_PER_COMPONENT);
  shown.push(
    `${where(index, component)}: ${lines.length - MAX_ERRORS_PER_COMPONENT} more schema error(s) ` +
      `suppressed; fix the ones above and re-submit`,
  );
  return shown;
}

/**
 * Required `children` must be non-empty. The catalog's `ChildList` allows `[]`,
 * which would render an empty container and look like a layout bug rather than
 * a validation miss.
 */
function emptyChildrenError(index: number, component: A2uiComponent): string | null {
  const validate = componentValidator(component.component);
  if (validate === undefined) return null;
  const schema = catalog.components[component.component];
  const required = schema?.["required"];
  if (!Array.isArray(required) || !required.includes("children")) return null;
  const children = component["children"];
  if (Array.isArray(children) && children.length === 0) {
    return (
      `${where(index, component)}: children must list at least one component id; ` +
      `a layout container with no children renders nothing`
    );
  }
  return null;
}

/**
 * Inline arrays where the component expects a data binding.
 *
 * The schema permits both shapes, so only the server can tell the model that
 * inlining is the wrong one; the error names the component and the property so
 * the single repair budget is enough to fix it.
 */
function inlineBindingErrors(index: number, component: A2uiComponent): string[] {
  const lines: string[] = [];
  for (const prop of dataBindingPropsFor(component.component)) {
    const value = component[prop];
    if (!Array.isArray(value)) continue;
    lines.push(
      `${where(index, component)}: ${prop} must be a binding, not an inline array — ` +
        `write {"@path": "/datasets/<ref>/rows"} and put the rows in the data model`,
    );
  }
  return lines;
}

/** Every string under a component that is a JSON pointer into the data model. */
function pathsOf(value: unknown, out: string[], depth = 0): void {
  if (depth > 8) return;
  if (Array.isArray(value)) {
    for (const entry of value) pathsOf(entry, out, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  const path = value["@path"];
  if (typeof path === "string") out.push(path);
  for (const entry of Object.values(value)) pathsOf(entry, out, depth + 1);
}

const DATASETS_PREFIX = "/datasets/";

/**
 * A `@path` under `/datasets/<key>/...` must name a key the session holds.
 *
 * RFC 6901 segments are unescaped before the lookup, matching the escaping
 * `fallbackTableLayout` applies: a ref containing `/` or `~` would otherwise
 * compare unequal to the stored key.
 */
function danglingPathErrors(
  index: number,
  component: A2uiComponent,
  datasetKeys: readonly string[] | undefined,
): string[] {
  if (datasetKeys === undefined) return [];
  const known = new Set(datasetKeys);
  const paths: string[] = [];
  pathsOf(component, paths);
  const lines: string[] = [];
  for (const path of paths) {
    if (!path.startsWith(DATASETS_PREFIX)) continue;
    const segment = path.slice(DATASETS_PREFIX.length).split("/")[0] ?? "";
    const key = unescapeSegment(segment);
    if (known.has(key)) continue;
    const available = [...known].sort().join(", ") || "none";
    lines.push(
      `${where(index, component)}: @path "${path}" does not resolve — no dataset "${key}" ` +
        `in this session (available: ${available}); bind a ref the digests list`,
    );
  }
  return lines;
}

/**
 * The proposal ids a card would submit or confirm, with their property path.
 *
 * Only the two write cards carry one: FormCard names it on `submitAction`, and
 * ConfirmCard on both `proposalId` and `confirmAction`. A card rendered before
 * any write tool ran cannot name a real proposal, so the caller passes the
 * session's own proposal ids and the prompt's invented value is caught here.
 */
function proposalIdsOf(component: A2uiComponent): Array<{ at: string; id: string }> {
  const found: Array<{ at: string; id: string }> = [];
  if (component.component === "FormCard") {
    const submit = component["submitAction"];
    if (isRecord(submit) && typeof submit["proposalId"] === "string" && submit["proposalId"] !== "") {
      found.push({ at: "submitAction.proposalId", id: submit["proposalId"] });
    }
  }
  if (component.component === "ConfirmCard") {
    const proposalId = component["proposalId"];
    if (typeof proposalId === "string" && proposalId !== "") {
      found.push({ at: "proposalId", id: proposalId });
    }
    const confirm = component["confirmAction"];
    if (isRecord(confirm) && typeof confirm["proposalId"] === "string" && confirm["proposalId"] !== "") {
      found.push({ at: "confirmAction.proposalId", id: confirm["proposalId"] });
    }
  }
  return found;
}

/**
 * A card's proposal id must name a proposal the session actually holds.
 *
 * A live turn showed the model skipping the write tool and rendering a FormCard
 * whose `submitAction.proposalId` was the operation name (`addPet`), which the
 * client then POSTed to `/api/execute` as an unknown proposal. The schema-only
 * check cannot catch it (any non-empty string is valid), so the orchestrator
 * supplies the session's proposal ids and the model gets one repair round with
 * the available ids named.
 */
function unknownProposalErrors(
  index: number,
  component: A2uiComponent,
  proposalIds: readonly string[] | undefined,
): string[] {
  if (proposalIds === undefined) return [];
  const known = new Set(proposalIds);
  const lines: string[] = [];
  for (const entry of proposalIdsOf(component)) {
    if (known.has(entry.id)) continue;
    const available = [...known].sort().join(", ") || "none";
    lines.push(
      `${where(index, component)}: ${entry.at} names proposal "${entry.id}", which is not a ` +
        `proposal composed in this session (available: ${available}); call the write tool first ` +
        `— its result returns the real proposalId`,
    );
  }
  return lines;
}

/** Depth-first cycle walk; returns the offending id paths in visit order. */
function findCycles(ids: readonly string[], edges: ReadonlyMap<string, string[]>): string[][] {
  const cycles: string[][] = [];
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];

  const walk = (id: string): void => {
    const current = state.get(id);
    if (current === "done") return;
    if (current === "visiting") {
      const start = stack.indexOf(id);
      cycles.push([...stack.slice(start), id]);
      return;
    }
    state.set(id, "visiting");
    stack.push(id);
    for (const next of edges.get(id) ?? []) {
      if (edges.has(next)) walk(next);
    }
    stack.pop();
    state.set(id, "done");
  };

  for (const id of ids) walk(id);
  return cycles;
}

/** The id `web_core`'s `SurfaceModel` looks for when `createSurface` names none. */
const REQUIRED_ROOT_ID = "root";

/** `null`, an array, a string — say what arrived, without echoing arbitrary text. */
function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value;
}

/** Dataset keys resolvable in the session; `undefined` skips the dangling-ref check. */
export interface LayoutValidationOptions {
  datasetKeys?: readonly string[];
  /**
   * Proposal ids the session holds; `undefined` skips the check so a standalone
   * schema-only validation stays usable. A live turn passes the session's map so
   * a card cannot send the user to a proposal that does not exist.
   */
  proposalIds?: readonly string[];
}

/**
 * Validates a flat component list against the catalog (design §4.4).
 *
 * Returns every problem found, in check order, each prefixed with
 * `components[i] (id)` so the model can locate and fix it in one retry.
 *
 * The input is typed, but it comes from a model: a non-object entry must produce
 * an error line, not a `TypeError`, so every entry is treated as unknown first.
 *
 * Two rules are structural rather than schema-deep:
 *
 * - a data-bearing property (`DataTable.rows` and anything shaped like it) must
 *   be a `{"@path"}` binding, never an inline array. The schema accepts both, but
 *   inlining rows means the row payload travels inside the component instead of
 *   the data model, which is the one place the design forbids it.
 * - every `@path` under `/datasets/` must name a dataset the session actually
 *   holds; a dangling ref renders an empty surface with no error anywhere else.
 */
export function validateLayout(
  components: readonly A2uiComponent[],
  options: LayoutValidationOptions = {},
): LayoutValidation {
  const errors: string[] = [];

  if (components.length === 0) {
    return {
      ok: false,
      errors: [
        "layout is empty: submit at least one component, and exactly one of them a root",
      ],
    };
  }

  const entries: readonly unknown[] = components;

  // 0. the wire envelope. `id` and `component` are what the client keys the
  // surface by and what selects the validator, and no catalog schema declares
  // them, so nothing else checks them. Every entry is treated as unknown first:
  // a `null` from the model must become an error line, not a `TypeError`.
  let envelopeIntact = true;
  const members: { index: number; component: Record<string, unknown> }[] = [];
  for (const [index, entry] of entries.entries()) {
    if (!isRecord(entry)) {
      envelopeIntact = false;
      errors.push(
        `components[${index}]: must be an object, found ${describeValue(entry)}; ` +
          `each component is {"id", "component", ...properties}`,
      );
      continue;
    }
    let intact = true;
    if (!isNonEmptyString(entry["id"])) {
      intact = false;
      errors.push(
        `components[${index}]: "id" must be a non-empty string ` +
          `(each component needs a unique id)`,
      );
    }
    if (!isNonEmptyString(entry["component"])) {
      intact = false;
      errors.push(
        `components[${index}]: "component" must be a non-empty string naming a catalog component`,
      );
    }
    if (intact) members.push({ index, component: entry });
    else envelopeIntact = false;
  }

  // 4 and 5. Schema conformance needs only the body, so it runs for every
  // well-formed entry even when another entry is broken — the retry budget is
  // one, and the model should see both problems at once.
  const schemaLines: string[] = [];
  for (const member of members) {
    const component = member.component as A2uiComponent;
    schemaLines.push(...schemaErrors(member.index, component));
    const empty = emptyChildrenError(member.index, component);
    if (empty !== null) schemaLines.push(empty);
    schemaLines.push(...inlineBindingErrors(member.index, component));
    schemaLines.push(...danglingPathErrors(member.index, component, options.datasetKeys));
    schemaLines.push(...unknownProposalErrors(member.index, component, options.proposalIds));
  }

  // The graph checks are meaningless with a malformed envelope: a component with
  // no id is not in the graph, so a root count taken from it would be a lie.
  if (!envelopeIntact) {
    errors.push(...schemaLines);
    return { ok: false, errors };
  }

  const positions = new Map<string, number>();
  const duplicates: string[] = [];
  for (const { index, component } of members) {
    const id = component["id"] as string;
    if (positions.has(id)) duplicates.push(id);
    else positions.set(id, index);
  }

  for (const { index, component } of members) {
    const id = component["id"] as string;
    const earlier = positions.get(id);
    if (earlier !== index && duplicates.includes(id)) {
      errors.push(
        `${where(index, component)}: duplicate id "${id}"; ` +
          `already used by components[${earlier ?? index}], and every reference would be ambiguous`,
      );
    }
  }

  // 1. exactly one root — a component no other component references.
  const inbound = new Map<string, number>();
  for (const id of positions.keys()) inbound.set(id, 0);
  const edges = new Map<string, string[]>();
  const unresolved: string[] = [];

  members.forEach(({ index, component }) => {
    const refs = referencesOf(component as A2uiComponent);
    const id = component["id"] as string;
    edges.set(
      id,
      refs.map((reference) => reference.id),
    );
    for (const reference of refs) {
      if (positions.has(reference.id)) {
        inbound.set(reference.id, (inbound.get(reference.id) ?? 0) + 1);
      } else {
        // 2. every reference resolves.
        unresolved.push(
          `${where(index, component)}: ${reference.at} references unknown component ` +
            `"${reference.id}"; every child id must match a component's id`,
        );
      }
    }
  });

  errors.push(...unresolved);

  if (duplicates.length === 0) {
    const roots = [...positions.keys()].filter((id) => (inbound.get(id) ?? 0) === 0);
    if (roots.length !== 1) {
      const listed = roots.length === 0 ? "none" : roots.map((id) => `"${id}"`).join(", ");
      errors.push(
        `data layout has ${roots.length} root components (${listed}); ` +
          `exactly one component must be unreferenced — nest the rest under it`,
      );
    } else {
      // `createSurface` carries no `rootId` (shared-protocol `stream.ts`) and
      // `web_core`'s `SurfaceModel.rootId` defaults to `"root"`, so a layout
      // rooted anywhere else validates and then renders nothing.
      const rootId = roots[0] ?? "";
      if (rootId !== REQUIRED_ROOT_ID) {
        errors.push(
          `layout root must have id "${REQUIRED_ROOT_ID}", found "${rootId}" — ` +
            `rename the top component to "${REQUIRED_ROOT_ID}"`,
        );
      }
    }
  }

  // 3. no cycles, over resolved edges only.
  for (const cycle of findCycles([...positions.keys()], edges)) {
    const at = positions.get(cycle[0] ?? "");
    const member = members.find((candidate) => candidate.index === at);
    if (member === undefined || at === undefined) continue;
    errors.push(
      `${where(at, member.component)}: cycle in child references ${cycle.join(" -> ")}; ` +
        `remove the reference that closes the loop`,
    );
  }

  // 4 and 5. catalog membership + schema conformance (required included).
  errors.push(...schemaLines);

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/** Column keys every table should lead with when the digest happens to have them. */
const PREFERRED_COLUMNS = ["id", "name", "status"] as const;

/** Maximum columns a fallback table shows; more does not fit a chat surface. */
const MAX_FALLBACK_COLUMNS = 6;

/** `created_at` -> `Created at`, `id` -> `ID`. Stable, not locale-aware. */
function labelFor(key: string): string {
  if (key === "id") return "ID";
  const spaced = key.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Preferred keys present in `fields`, then the rest, capped at six. */
function fallbackColumns(fields: readonly string[]): string[] {
  const ordered: string[] = [];
  for (const preferred of PREFERRED_COLUMNS) {
    if (fields.includes(preferred)) ordered.push(preferred);
  }
  for (const field of fields) {
    if (!ordered.includes(field)) ordered.push(field);
  }
  return ordered.slice(0, MAX_FALLBACK_COLUMNS);
}

/** RFC 6901 escaping for a JSON-pointer segment: `~` -> `~0`, `/` -> `~1`. */
function escapePointerSegment(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

/**
 * The last-resort layout: a `DataTable` over the digest's dataset (design §4.4).
 *
 * Used after the single repair cycle fails. Columns come from the digest's
 * observed fields — never invented — capped at six and led by `id`/`name`/
 * `status` when present; rows are the dataset path, so no row payload travels
 * to the client inside the layout. The result is validated in the test suite, so
 * a fallback that would itself be rejected fails the build.
 *
 * The digest ref is an entity id, not a pointer segment, so it is escaped per
 * RFC 6901: a ref containing `/` or `~` would otherwise address the wrong node.
 */
export function fallbackTableLayout(digest: ResultDigest): A2uiComponent[] {
  const columns = fallbackColumns(digest.fields).map((key) => ({
    key,
    label: labelFor(key),
  }));
  return [
    {
      id: "root",
      component: "DataTable",
      columns,
      rows: { "@path": `/datasets/${escapePointerSegment(digest.ref)}/rows` },
      emptyText: "No records matched.",
    },
  ];
}
