/**
 * Deterministic JSON serialization for prompt hashing.
 *
 * `JSON.stringify` follows insertion order, so two structurally equal configs
 * built in a different order hash differently — and a prefix cache keyed on that
 * hash would miss for no reason. This walker sorts object keys, drops object
 * properties whose value is `undefined`, and leaves array order intact (a list
 * of tools or steps is meaningful order, not a set).
 *
 * Only JSON-representable values are expected: prompt blocks are built from
 * parsed specs, profiles and process specs. Functions and symbols are treated
 * like `undefined` (dropped) rather than silently stringified, and a top-level
 * `undefined` renders as `null` instead of an empty string, so a hash is never
 * taken over an empty payload.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `undefined`-like values never reach the output: they are absent, not empty. */
function isAbsent(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function stringifyArray(items: readonly unknown[]): string {
  // `undefined` inside an array keeps its slot as `null`, matching JSON: dropping
  // it would silently renumber the list and change what the model sees.
  return `[${items.map((item) => (isAbsent(item) ? "null" : stableStringify(item))).join(",")}]`;
}

function stringifyObject(value: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    if (isAbsent(item)) continue;
    parts.push(`${JSON.stringify(key)}:${stableStringify(item)}`);
  }
  return `{${parts.join(",")}}`;
}

/** Stable JSON text: recursive key sort, `undefined` dropped, array order kept. */
export function stableStringify(value: unknown): string {
  if (isAbsent(value)) return "null";
  if (Array.isArray(value)) return stringifyArray(value);
  if (isRecord(value)) return stringifyObject(value);
  if (typeof value === "number" && !Number.isFinite(value)) return "null";
  return JSON.stringify(value);
}
