import { catalog } from "./catalog";
import type { JsonSchema } from "./catalog";

/**
 * A compact property reference for the model's `render_layout` tool.
 *
 * The catalog summary in block A gives one purpose line per component, which is
 * enough to pick a shape but not to write one. A live run proved the gap: the
 * model emitted `{"type":"Column"}` instead of `{"component":"Column"}` and
 * `{"dataset":...,"field":...}` instead of `{"rows":{"@path":...},"key":...}`,
 * because nothing in the prompt said what the properties are called. The retry
 * budget was spent guessing, and the turn fell back to a server-rendered table.
 *
 * Derivation is mechanical, so it cannot drift from the catalog: each line is
 * `Name(requiredProps): props`. A property whose schema is a `$ref` to
 * `common_types.json` is reported as its `Dynamic*` shape (`DynamicString` ->
 * `text-or-@path`), which is what the model needs to know, and one level of
 * nested object/array item properties is flattened with dots so real leaf keys
 * are visible.
 */
export const MAX_REFERENCE_LINE = 400;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `allOf` members flattened into one `properties`/`required` view. */
function flatten(schema: JsonSchema): { properties: Record<string, unknown>; required: string[] } {
  const properties: Record<string, unknown> = {};
  const required = new Set<string>();

  const merge = (node: JsonSchema): void => {
    if (isRecord(node["properties"])) Object.assign(properties, node["properties"]);
    if (Array.isArray(node["required"])) {
      for (const entry of node["required"]) {
        if (typeof entry === "string") required.add(entry);
      }
    }
    if (Array.isArray(node["allOf"])) {
      for (const member of node["allOf"]) {
        if (isRecord(member)) merge(member);
      }
    }
  };

  merge(schema);
  return { properties, required: [...required].sort() };
}

function refShape(ref: unknown): string | null {
  if (typeof ref !== "string") return null;
  const name = ref.slice(ref.lastIndexOf("/") + 1);
  if (name === "DynamicString") return "string-or-@path";
  if (name === "DynamicBoolean") return "boolean-or-@path";
  if (name === "DynamicNumber") return "number-or-@path";
  if (name === "DynamicStringList") return "string-list-or-@path";
  if (name === "ChildList") return "id-list-or-{componentId,path}";
  if (name === "Child") return "component-id";
  return null;
}

/**
 * A property's short type: literal/primitive type first, then a known `$ref`
 * shape, then a nested object's own keys, else `any`.
 */
function typeOf(schema: unknown, depth: number): string {
  if (!isRecord(schema)) return "any";
  const shape = refShape(schema["$ref"]);
  if (shape !== null) return shape;
  const constValue = schema["const"];
  if (typeof constValue === "string") return JSON.stringify(constValue);
  const type = schema["type"];
  if (typeof type === "string") return type;
  if (Array.isArray(type)) return type.filter((entry) => typeof entry === "string").join("|");
  if (Array.isArray(schema["enum"])) {
    const values = schema["enum"];
    if (values.every((value) => typeof value === "string")) {
      return values.map((value) => JSON.stringify(value)).join("|");
    }
    return "enum";
  }
  if (isRecord(schema["oneOf"])) return "any";
  if (Array.isArray(schema["oneOf"])) {
    const shapes = schema["oneOf"].map((branch) => typeOf(branch, depth));
    return [...new Set(shapes)].join("|");
  }
  if (depth > 0 && isRecord(schema["items"])) return `array<${typeOf(schema["items"], depth - 1)}>`;
  return "any";
}

/** `columns.key,label,type` — one nested entry, so the model sees real leaf keys. */
function nestedHint(name: string, schema: unknown): string | null {
  if (!isRecord(schema)) return null;
  const target = isRecord(schema["items"]) ? schema["items"] : schema;
  const properties = target["properties"];
  if (!isRecord(properties)) return null;
  const required = Array.isArray(target["required"])
    ? target["required"].filter((entry): entry is string => typeof entry === "string")
    : [];
  const keys = Object.keys(properties)
    .sort()
    .map((key) => (required.includes(key) ? `${key}!` : key));
  return keys.length === 0 ? null : `${name}.{${keys.join(",")}}`;
}

/**
 * One line per component: `Column(id,component,children): children: id-list-or-{componentId,path}`.
 *
 * Sorted by component name and stable across runs, so the tool schema — and
 * therefore the cached prompt prefix — does not change between turns.
 */
export function componentReference(): string {
  const names = Object.keys(catalog.components).sort();
  return names
    .map((name) => {
      const schema = catalog.components[name];
      if (!isRecord(schema)) return `${name}: (no schema)`;
      const { properties, required } = flatten(schema);
      const signatures = Object.keys(properties)
        .sort()
        .map((key) => {
          const property = properties[key];
          const type = typeOf(property, 1);
          return `${key}: ${type}`;
        });
      const nested = Object.keys(properties)
        .sort()
        .map((key) => nestedHint(key, properties[key]))
        .filter((hint): hint is string => hint !== null);
      const line = [`${name}(${required.join(",")})`, signatures.join(", "), ...nested]
        .filter((part) => part.length > 0)
        .join(" | ");
      return line.length > MAX_REFERENCE_LINE ? `${line.slice(0, MAX_REFERENCE_LINE - 1)}…` : line;
    })
    .join("\n");
}

/** The tool description: what to do, and the property reference it needs. */
export function renderLayoutDescription(): string {
  return [
    "Render the answer as A2UI components. Call this once per turn, after any data tool.",
    "Prefer structured widgets (List/Row/Column/Card) over one long Text: put enumerations in `dataModel` and bind them with a List template path.",
    'Every component is a flat object: {"id","component",...props}. Exactly one has id "root".',
    'Bind dataset rows as {"@path": "/datasets/<dataset ref>/rows"}; never inline row payload.',
    "Component reference:",
    componentReference(),
  ].join("\n");
}
