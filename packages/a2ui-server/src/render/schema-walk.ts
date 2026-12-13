import type { JsonSchema } from "./catalog";
import { catalogDocument, commonTypesDocument } from "./catalog";

/**
 * Schema navigation for the layout validator (design §4.4).
 *
 * `childSlotsFor` answers *where* a component names other components, by
 * resolving that component's catalog schema rather than by matching key names.
 * A property counts only when its schema resolves — through a local or
 * `common_types.json` `$ref`, including inside `allOf`/`oneOf`/`anyOf` — to
 * `common_types.json#/$defs/Child`, `ChildList`, or `ComponentId`. So a table
 * whose rows happen to carry `children` (orgs, trees) or a form field whose
 * `default` carries `child` is payload, not a component edge, and is never
 * walked. This is the schema-driven approach, not a hand-maintained key map: a
 * component added to the catalog becomes walkable with no change here.
 *
 * `unionDescriptionAt` names the shapes a failed `oneOf`/`anyOf` accepts, e.g.
 * `a string, a {"@path"} binding, or a {"@call"} function call`, so the retry
 * prompt gets the shape to write instead of one `must be object` per branch.
 *
 * Both are pure functions of the vendored schemas: no clock, locale, I/O, and
 * no mutation of the catalog documents.
 */

/** A property position that holds component ids, and the id shape it holds. */
export interface ChildSlot {
  /** Property path; `*` stands for any array entry. */
  readonly path: readonly string[];
  /** `single` holds one component id; `list` is a `ChildList`. */
  readonly kind: "single" | "list";
}

/** Segment standing for "every entry" in a slot path. */
export const ARRAY_ITEM = "*";

/** The `$defs` names that make a position a component edge. */
const CHILD_DEF_KINDS: ReadonlyMap<string, ChildSlot["kind"]> = new Map<string, ChildSlot["kind"]>([
  ["Child", "single"],
  ["ComponentId", "single"],
  ["ChildList", "list"],
]);

/**
 * The two schema documents, keyed by the file name a relative ref uses. The
 * catalog document is the merged view: our five custom components sit next to
 * the vendored eighteen, so custom components are walkable like basic ones.
 */
const DOCUMENTS: ReadonlyMap<string, JsonSchema> = new Map<string, JsonSchema>([
  ["catalog.json", catalogDocument],
  ["common_types.json", commonTypesDocument],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** RFC 6901 segment unescaping for a `$ref` JSON pointer. */
function unescapePointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

interface RefParts {
  /** `null` for a same-document ref (`#/$defs/...`). */
  readonly file: string | null;
  readonly segments: readonly string[];
}

function refParts(ref: string): RefParts {
  const hash = ref.indexOf("#");
  const file = hash <= 0 ? null : ref.slice(0, hash);
  const pointer = hash === -1 ? "" : ref.slice(hash + 1);
  const segments = pointer
    .split("/")
    .filter((segment) => segment !== "")
    .map(unescapePointerSegment);
  return { file, segments };
}

/** The `$defs` name a ref points at, when it points straight at one. */
function defNameOf(ref: string): string | null {
  const { segments } = refParts(ref);
  return segments.length === 2 && segments[0] === "$defs" ? (segments[1] ?? null) : null;
}

/** Walk a JSON pointer from a document root. */
function lookup(segments: readonly string[], document: JsonSchema): JsonSchema | undefined {
  let node: unknown = document;
  for (const segment of segments) {
    if (!isRecord(node)) return undefined;
    node = node[segment];
  }
  return isRecord(node) ? node : undefined;
}

/** The document a ref's file prefix names, if it is one of ours. */
function documentFor(file: string): JsonSchema | undefined {
  const direct = DOCUMENTS.get(file);
  if (direct !== undefined) return direct;
  if (file.endsWith("/common_types.json")) return commonTypesDocument;
  if (file.endsWith("/catalog.json")) return catalogDocument;
  return undefined;
}

interface Located {
  readonly schema: JsonSchema;
  readonly document: JsonSchema;
}

/** Follow one `$ref` to the schema it names. */
function deref(ref: string, document: JsonSchema): Located | undefined {
  const { file, segments } = refParts(ref);
  const target = file === null ? document : documentFor(file);
  if (target === undefined) return undefined;
  const schema = lookup(segments, target);
  return schema === undefined ? undefined : { schema, document: target };
}

/**
 * Every child-bearing position of a catalog component, in schema order.
 *
 * Descends only through schema structure — `properties`, `items`, and the
 * composition keywords — so runtime payload under a plain object property (a
 * table row, a form field's `default`, an action's `context`) is never
 * inspected: the schema does not declare those as child positions. A `$ref` to
 * anything other than the three child definitions stops the walk, which is what
 * keeps `$defs/ComponentCommon.id` and `$defs/Action` from becoming edges.
 */
export function childSlotsFor(componentName: string): ChildSlot[] {
  const root = lookup(["components", componentName], catalogDocument);
  if (root === undefined) return [];

  const slots: ChildSlot[] = [];
  const seen = new Set<string>();

  const visit = (node: JsonSchema, path: readonly string[], depth: number): void => {
    if (depth > 12) return;
    const ref = node["$ref"];
    if (typeof ref === "string") {
      const def = defNameOf(ref);
      const kind = def === null ? undefined : CHILD_DEF_KINDS.get(def);
      if (kind === undefined) return;
      const key = `${kind}:${path.join(".")}`;
      if (seen.has(key)) return;
      seen.add(key);
      slots.push({ path, kind });
      return;
    }

    for (const keyword of ["allOf", "oneOf", "anyOf"] as const) {
      const members = node[keyword];
      if (!Array.isArray(members)) continue;
      for (const member of members) {
        if (isRecord(member)) visit(member, path, depth + 1);
      }
    }

    const properties = node["properties"];
    if (isRecord(properties)) {
      for (const [key, value] of Object.entries(properties)) {
        if (isRecord(value)) visit(value, [...path, key], depth + 1);
      }
    }

    const items = node["items"];
    if (isRecord(items)) visit(items, [...path, ARRAY_ITEM], depth + 1);
  };

  visit(root, [], 0);
  return slots;
}

/**
 * `located` plus everything it inherits from, without entering a union's
 * branches: `$ref`, `allOf`, and the `if`/`then`/`else` refinement. `oneOf` and
 * `anyOf` themselves are the thing being described, not something to inherit.
 */
function refinements(located: Located, seen = new Set<JsonSchema>(), depth = 0): Located[] {
  if (depth > 8 || seen.has(located.schema)) return [];
  seen.add(located.schema);
  const out: Located[] = [located];

  const ref = located.schema["$ref"];
  if (typeof ref === "string") {
    const target = deref(ref, located.document);
    if (target !== undefined) out.push(...refinements(target, seen, depth + 1));
  }

  for (const keyword of ["allOf", "if", "then", "else"] as const) {
    const members = located.schema[keyword];
    if (Array.isArray(members)) {
      for (const member of members) {
        if (isRecord(member)) out.push(...refinements({ schema: member, document: located.document }, seen, depth + 1));
      }
    } else if (isRecord(members)) {
      out.push(...refinements({ schema: members, document: located.document }, seen, depth + 1));
    }
  }
  return out;
}

/** `located` plus everything reachable through composition, unions included. */
function expansions(located: Located, seen = new Set<JsonSchema>(), depth = 0): Located[] {
  if (depth > 8 || seen.has(located.schema)) return [];
  seen.add(located.schema);
  const out: Located[] = [located];

  const ref = located.schema["$ref"];
  if (typeof ref === "string") {
    const target = deref(ref, located.document);
    if (target !== undefined) out.push(...expansions(target, seen, depth + 1));
  }
  for (const keyword of ["allOf", "oneOf", "anyOf"] as const) {
    const members = located.schema[keyword];
    if (!Array.isArray(members)) continue;
    for (const member of members) {
      if (isRecord(member)) out.push(...expansions({ schema: member, document: located.document }, seen, depth + 1));
    }
  }
  return out;
}

/** Schemas describing the value at an instance path inside one component. */
function nodesAt(componentName: string, segments: readonly string[]): Located[] {
  const root = lookup(["components", componentName], catalogDocument);
  if (root === undefined) return [];

  let frontier: Located[] = [{ schema: root, document: catalogDocument }];
  for (const segment of segments) {
    const index = /^\d+$/.test(segment);
    const next: Located[] = [];
    const seen = new Set<JsonSchema>();
    for (const located of frontier) {
      for (const variant of expansions(located, seen)) {
        const properties = variant.schema["properties"];
        const child = index
          ? variant.schema["items"]
          : isRecord(properties)
            ? properties[segment]
            : undefined;
        if (isRecord(child)) next.push({ schema: child, document: variant.document });
      }
    }
    frontier = next;
  }
  return frontier;
}

interface UnionBranch {
  readonly schema: JsonSchema;
  readonly document: JsonSchema;
}

/**
 * The union that failed at an instance path, or `null`.
 *
 * The *last* union found wins: `DateTimeInput.min` is a `DynamicString`
 * (`allOf[0]`) refined by an `if`/`then` whose `then` is the format union
 * (`allOf[1]`), and ajv reports that later union because it is the one the
 * value actually failed. Used only to word the message, never to pass or fail.
 */
function unionAt(componentName: string, segments: readonly string[]): UnionBranch[] | null {
  let found: UnionBranch[] | null = null;
  for (const node of nodesAt(componentName, segments)) {
    for (const refined of refinements(node)) {
      for (const keyword of ["oneOf", "anyOf"] as const) {
        const members = refined.schema[keyword];
        if (!Array.isArray(members) || members.length < 2) continue;
        found = members
          .filter(isRecord)
          .map((member) => ({ schema: member, document: refined.document }));
      }
    }
  }
  return found;
}

/**
 * Whether a union branch is object-shaped: its `$ref`/`allOf`/`if`/`then`/
 * `else` refinements declare `type: "object"`, or no `type` at all (an object
 * schema may omit it and constrain keys only).
 */
function isObjectShaped(branch: UnionBranch): boolean {
  let objectish = false;
  let typed = false;
  for (const { schema } of refinements({ schema: branch.schema, document: branch.document })) {
    const type = schema["type"];
    if (typeof type === "string") typed = true;
    if (type === "object" || (Array.isArray(type) && type.includes("object"))) objectish = true;
  }
  return objectish || !typed;
}

/**
 * How many object-shaped branches the union at a path has, or `null` when the
 * path holds no union or the branches cannot be resolved.
 *
 * The layout validator keeps a union's own `additionalProperties`/`required`
 * complaints only when this is exactly `1`: with one object branch the stray
 * key (`bogus` in `{"@path": "x", "bogus": 1}`) and the missing field are
 * unambiguous, but with two ajv reports both branches' complaints at the same
 * instance path and the lines name the branch the value did not choose
 * (`action: missing required property "functionCall"` for a valid `event`).
 */
export function unionObjectBranchCountAt(
  componentName: string,
  instancePath: string,
): number | null {
  const segments = instancePath
    .split("/")
    .slice(1)
    .map(unescapePointerSegment);
  const branches = unionAt(componentName, segments);
  if (branches === null || branches.length === 0) return null;
  return branches.filter(isObjectShaped).length;
}

/** Canonical shapes for the `$defs` entries whose generic form is unhelpful. */
const DEF_SHAPES = new Map<string, string>([
  ["DataBinding", 'a {"@path"} binding'],
  ["FunctionCall", 'a {"@call"} function call'],
  ["Child", "a component id"],
  ["ComponentId", "a component id"],
]);

/** Concrete examples for the ISO 8601 formats, appended to the union line. */
const ISO_EXAMPLES = new Map<string, string>([
  ["date", '"2026-01-02"'],
  ["time", '"13:45:00"'],
  ["date-time", '"2026-01-02T13:45:00"'],
]);

/** `a`, `a or b`, `a, b, or c` — duplicates removed. */
function joinShapes(shapes: readonly string[]): string {
  const unique = [...new Set(shapes)];
  if (unique.length === 0) return "a value of the accepted shape";
  if (unique.length === 1) return unique[0] ?? "a value";
  if (unique.length === 2) return `${unique[0]} or ${unique[1]}`;
  return `${unique.slice(0, -1).join(", ")}, or ${unique[unique.length - 1]}`;
}

/**
 * Component properties that are either an inline array or a `{"@path"}` binding.
 *
 * Found structurally, not by key name: a property qualifies when one resolved
 * branch is an array schema and another is `common_types.json#/$defs/DataBinding`
 * (or declares `{"@path"}` itself). `DataTable.rows` is the only such property in
 * this catalog, but a component added later joins with no change here — and a
 * property that is *only* an array (`columns`, `fields`) is not a data-bearing
 * binding slot and is not reported.
 */
export function dataBindingPropsFor(componentName: string): string[] {
  const root = lookup(["components", componentName], catalogDocument);
  if (root === undefined) return [];
  const properties = isRecord(root["properties"]) ? root["properties"] : {};
  const out: string[] = [];
  for (const [key, schema] of Object.entries(properties)) {
    if (!isRecord(schema)) continue;
    const branches = expansions({ schema, document: catalogDocument });
    const arrayish = branches.some((branch) => branch.schema["type"] === "array");
    const binding = branches.some((branch) => {
      const ref = branch.schema["$ref"];
      if (typeof ref === "string" && defNameOf(ref) === "DataBinding") return true;
      const props = branch.schema["properties"];
      return isRecord(props) && isRecord(props["@path"]);
    });
    if (arrayish && binding) out.push(key);
  }
  return out;
}

/** How a value inside an object template is shown: `"…"` for strings. */
function templateValue(node: JsonSchema, document: JsonSchema, depth: number): string {
  const target = typeof node["$ref"] === "string" ? (deref(node["$ref"], document) ?? { schema: node, document }) : { schema: node, document };
  const required = target.schema["required"];
  if (Array.isArray(required) && required.length > 0) {
    return objectShape(target.schema, target.document, depth);
  }
  const type = target.schema["type"];
  if (type === "string" || (Array.isArray(type) && type.includes("string"))) return '"…"';
  return "…";
}

/** A compact `{"key": …}` template from an object schema's required list. */
function objectShape(node: JsonSchema, document: JsonSchema, depth: number): string {
  const required = Array.isArray(node["required"])
    ? node["required"].filter((entry): entry is string => typeof entry === "string")
    : [];
  if (required.length === 0 || depth > 3) return "an object";
  const properties = isRecord(node["properties"]) ? node["properties"] : {};
  const parts = required.map((key) => {
    const value = properties[key];
    return `${JSON.stringify(key)}: ${templateValue(isRecord(value) ? value : {}, document, depth + 1)}`;
  });
  return `{${parts.join(", ")}}`;
}

/** Human shape of one `oneOf`/`anyOf` branch. */
function shapeOf(node: JsonSchema, document: JsonSchema, depth = 0): string {
  if (depth > 6) return "a value";

  const ref = node["$ref"];
  if (typeof ref === "string") {
    const def = defNameOf(ref);
    const known = def === null ? undefined : DEF_SHAPES.get(def);
    if (known !== undefined) return known;
    if (def !== null && def.endsWith("Function") && def !== "FunctionCall") {
      return "a function call";
    }
    const target = deref(ref, document);
    if (target === undefined) return "a value";
    return shapeOf(target.schema, target.document, depth + 1);
  }

  for (const keyword of ["oneOf", "anyOf"] as const) {
    const branches = node[keyword];
    if (Array.isArray(branches) && branches.length >= 2) {
      return joinShapes(branches.filter(isRecord).map((branch) => shapeOf(branch, document, depth + 1)));
    }
  }

  const constant = node["const"];
  if (constant !== undefined) return JSON.stringify(constant);

  const allowed = node["enum"];
  if (Array.isArray(allowed)) {
    const shown = allowed.slice(0, 8).map((value) => String(value));
    return `one of ${shown.join(", ")}${allowed.length > 8 ? ", …" : ""}`;
  }

  const type = node["type"];
  if (Array.isArray(type)) {
    return joinShapes(
      type
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => shapeOf({ type: entry }, document, depth + 1)),
    );
  }

  const format = node["format"];
  if (typeof format === "string") {
    if (format === "date" || format === "time" || format === "date-time") {
      return `an ISO 8601 ${format}`;
    }
    return `a value matching the "${format}" format`;
  }

  switch (type) {
    case "string":
      return "a string";
    case "number":
    case "integer":
      return "a number";
    case "boolean":
      return "a boolean";
    case "null":
      return "null";
    case "array": {
      const items = node["items"];
      if (!isRecord(items)) return "an array";
      const itemShape = shapeOf(items, document, depth + 1);
      return itemShape === "an object" ? "an array of objects" : `an array of ${itemShape}`;
    }
    case "object":
      return objectShape(node, document, depth);
    default:
      return "a value";
  }
}

/** What a failed union accepts, and concrete examples when formats are involved. */
export interface UnionDescription {
  /** e.g. `a string, a {"@path"} binding, or a {"@call"} function call`. */
  readonly shapes: string;
  /** e.g. `"2026-01-02", "13:45:00", "2026-01-02T13:45:00"`, or `null`. */
  readonly example: string | null;
}

/**
 * Describe the union that failed at an instance path inside one component.
 *
 * Returns `null` when the value is not under a union, so callers can fall back
 * to the plain per-keyword line.
 */
export function unionDescriptionAt(
  componentName: string,
  instancePath: string,
): UnionDescription | null {
  const segments = instancePath
    .split("/")
    .slice(1)
    .map(unescapePointerSegment);
  const branches = unionAt(componentName, segments);
  if (branches === null || branches.length === 0) return null;

  const formats = branches
    .map((branch) => branch.schema["format"])
    .filter((format): format is string => typeof format === "string");
  const examples = formats
    .map((format) => ISO_EXAMPLES.get(format))
    .filter((example): example is string => example !== undefined);

  return {
    shapes: joinShapes(branches.map((branch) => shapeOf(branch.schema, branch.document))),
    example: formats.length >= 2 && examples.length === formats.length ? examples.join(", ") : null,
  };
}
