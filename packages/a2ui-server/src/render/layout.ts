import type { A2uiComponent } from "@a2ui/shared-protocol";
import type { ResultDigest } from "../dataset/types";
import { catalog, catalogComponentNames, componentValidator } from "./catalog";

/**
 * The gate every LLM-authored layout passes before it reaches the client
 * (design §4.4). One pass returns *all* problems, because the retry budget is
 * one: the model has to be able to fix everything from a single error list.
 *
 * Checks, in the order the design lists them:
 *
 * 1. exactly one root — a component nobody references;
 * 2. every `child`/`children` (and the other child-carrying properties the
 *    catalog defines) resolves to an existing component;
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

/**
 * Properties whose value names other components.
 *
 * Kept explicit rather than inferred: the API envelope's `id` is a component
 * name, not a child reference, and inferring "any string property" would make
 * `Text.text` look like a reference. `children` accepts either the static array
 * of ids or the `{ componentId, path }` list template.
 */
const CHILD_KEYS = ["child", "trigger", "content"] as const;
const CHILD_LIST_KEYS = ["children", "actions"] as const;

/** Cap per component so one deeply-wrong value cannot drown the rest. */
const MAX_ERRORS_PER_COMPONENT = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

interface Reference {
  /** Where the reference lives, e.g. `children[0]`, for the error message. */
  at: string;
  /** The referenced component id. */
  id: string;
}

/**
 * Every child reference a component makes, with its location.
 *
 * Recursive so references nested in `tabs[].child` or a custom component's
 * `sections` are found too; only the keys above count, so arbitrary string
 * properties never become phantom edges.
 */
function referencesOf(component: A2uiComponent): Reference[] {
  const refs: Reference[] = [];

  const visit = (value: unknown, at: string): void => {
    if (Array.isArray(value)) {
      value.forEach((entry, index) => visit(entry, `${at}[${index}]`));
      return;
    }
    if (!isRecord(value)) return;

    for (const [key, child] of Object.entries(value)) {
      const path = at === "" ? key : `${at}.${key}`;
      if ((CHILD_KEYS as readonly string[]).includes(key)) {
        if (typeof child === "string") refs.push({ at: path, id: child });
        else visit(child, path);
        continue;
      }
      if ((CHILD_LIST_KEYS as readonly string[]).includes(key)) {
        if (isStringArray(child)) {
          child.forEach((id, index) => refs.push({ at: `${path}[${index}]`, id }));
        } else if (isRecord(child) && typeof child["componentId"] === "string") {
          // The dynamic-list template: the template component is rendered too,
          // so it is referenced, not a root.
          refs.push({ at: `${path}.componentId`, id: child["componentId"] });
        } else {
          visit(child, path);
        }
        continue;
      }
      visit(child, path);
    }
  };

  const { id: _id, component: _component, ...body } = component;
  visit(body, "");
  return refs;
}

/** `components[2] (table)` — the prefix every error carries. */
function where(index: number, component: A2uiComponent): string {
  return `components[${index}] (${component.id})`;
}

/** Instance path from ajv (`/columns/0/key`) as a readable `.columns[0].key`. */
function readablePath(instancePath: string): string {
  if (instancePath === "") return "";
  const segments = instancePath.split("/").slice(1);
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

/** One actionable line for an ajv error; only the keywords the catalog uses. */
function describeAjvError(error: {
  keyword: string;
  instancePath: string;
  message?: string;
  params: Record<string, unknown>;
}): string {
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
    case "additionalProperties":
      return `${at}unexpected property "${String(params["additionalProperty"])}"`;
    case "oneOf":
      return `${at}must match exactly one allowed shape`;
    case "format":
      return `${at}must be a valid ${String(params["format"])}`;
    case "minItems":
      return `${at}must list at least ${String(params["limit"])} item(s)`;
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

  const seen = new Set<string>();
  const lines: string[] = [];
  for (const error of validate.errors ?? []) {
    const line = `${where(index, component)}: ${describeAjvError(error)}`;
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

/**
 * Validates a flat component list against the catalog (design §4.4).
 *
 * Returns every problem found, in check order, each prefixed with
 * `components[i] (id)` so the model can locate and fix it in one retry.
 */
export function validateLayout(components: readonly A2uiComponent[]): LayoutValidation {
  const errors: string[] = [];

  if (components.length === 0) {
    return {
      ok: false,
      errors: [
        "layout is empty: submit at least one component, and exactly one of them a root",
      ],
    };
  }

  const positions = new Map<string, number>();
  const duplicates: string[] = [];
  components.forEach((component, index) => {
    if (positions.has(component.id)) duplicates.push(component.id);
    else positions.set(component.id, index);
  });

  for (const [index, component] of components.entries()) {
    const earlier = positions.get(component.id);
    if (earlier !== index && duplicates.includes(component.id)) {
      errors.push(
        `${where(index, component)}: duplicate id "${component.id}"; ` +
          `already used by components[${earlier ?? index}], and every reference would be ambiguous`,
      );
    }
  }

  // 1. exactly one root — a component no other component references.
  const inbound = new Map<string, number>();
  for (const id of positions.keys()) inbound.set(id, 0);
  const edges = new Map<string, string[]>();
  const unresolved: string[] = [];

  components.forEach((component, index) => {
    const refs = referencesOf(component);
    edges.set(
      component.id,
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
    }
  }

  // 3. no cycles, over resolved edges only.
  for (const cycle of findCycles([...positions.keys()], edges)) {
    const at = positions.get(cycle[0] ?? "");
    const component = components[at ?? 0];
    if (component === undefined || at === undefined) continue;
    errors.push(
      `${where(at, component)}: cycle in child references ${cycle.join(" -> ")}; ` +
        `remove the reference that closes the loop`,
    );
  }

  // 4 and 5. catalog membership + schema conformance (required included).
  components.forEach((component, index) => {
    errors.push(...schemaErrors(index, component));
    const empty = emptyChildrenError(index, component);
    if (empty !== null) errors.push(empty);
  });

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

/**
 * The last-resort layout: a `DataTable` over the digest's dataset (design §4.4).
 *
 * Used after the single repair cycle fails. Columns come from the digest's
 * observed fields — never invented — capped at six and led by `id`/`name`/
 * `status` when present; rows are the dataset path, so no row payload travels
 * to the client inside the layout. The result is validated in the test suite, so
 * a fallback that would itself be rejected fails the build.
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
      rows: { "@path": `/datasets/${digest.ref}/rows` },
      emptyText: "No records matched.",
    },
  ];
}
