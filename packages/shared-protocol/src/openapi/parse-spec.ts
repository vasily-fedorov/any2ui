import { parse as parseYaml } from "yaml";
import { sha256Hex } from "./sha256";

/** One callable operation, flattened from the OpenAPI document. */
export interface OperationInput {
  id: string;
  method: string;
  path: string;
  summary: string;
  description: string;
  parameters: Array<{ name: string; in: string; required: boolean; schema: unknown }>;
  bodySchema?: { required: string[]; properties: Record<string, unknown> };
}

/** A parsed OpenAPI document, `$ref`s resolved in place. */
export interface OpenApiDoc {
  openapi: string;
  info: { title: string; version: string };
  servers: Array<{ url: string }>;
  paths: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export interface ParsedSpec {
  spec: OpenApiDoc;
  operations: OperationInput[];
  specHash: string;
}

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

/** Spec order matters for stable hashing and stable prompts; keep it explicit. */
const METHODS_IN_ORDER: readonly string[] = HTTP_METHODS;

/**
 * The single character budget for an operation description shown to a model.
 *
 * Three call sites truncate to it and must not drift: the spec parser below, the
 * server's `truncateWords` (word-boundary cut) and the profiler's
 * `truncateSmart` (midpoint-aware word-boundary cut). Their algorithms differ on
 * purpose; only this limit is shared. `api-profiler/src/llm.ts` also slices an
 * HTTP error body at 300, but that is an error-detail cap, not this contract.
 */
export const DESCRIPTION_CHAR_LIMIT = 300;

const DESC_LIMIT = DESCRIPTION_CHAR_LIMIT;
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

class SpecError extends Error {
  override name = "SpecError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function truncate(input: string, limit: number): string {
  const collapsed = input.replace(/\s+/g, " ").trim();
  return collapsed.length <= limit ? collapsed : `${collapsed.slice(0, limit - 1).trimEnd()}…`;
}

function pointerToSegments(ref: string): string[] {
  if (!ref.startsWith("#/")) {
    throw new SpecError(`external $ref is not supported: ${ref}`);
  }
  return ref
    .slice(2)
    .split("/")
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
}

interface Resolution {
  value: unknown;
  /** No cycle marker was produced anywhere inside this subtree. */
  clean: boolean;
}

/**
 * Resolves every local `$ref` (`#/components/...`) in place and depth-first,
 * with a cycle guard so a recursive schema becomes a marker rather than a stack
 * overflow. External refs are rejected by name: silently dropping them would
 * produce a profile that looks complete but is not.
 *
 * Resolved targets are memoized per document. Without the cache a shared
 * subschema re-expands at every use, so a depth-`n` diamond costs `2^n` nodes;
 * with it the second branch of a diamond is a map hit. Only *cycle-free*
 * resolutions are cached: a resolution that produced a `$circularRef` depends
 * on the ancestor stack it was reached through, so it must be re-walked to keep
 * the marker exactly where it lands today. Callers must not mutate the result —
 * branches of a diamond share one resolved object.
 */
function resolveRefs(root: unknown, source: string): unknown {
  const memo = new Map<string, unknown>();
  const seen = new Set<string>();

  const locate = (segments: string[], ref: string, at: string): unknown => {
    let target: unknown = root;
    for (const segment of segments) {
      if (!isRecord(target) && !Array.isArray(target)) {
        throw new SpecError(`unresolved $ref ${ref} at ${at} in ${source}`);
      }
      target = (target as Record<string, unknown>)[segment];
      if (target === undefined) {
        throw new SpecError(`unresolved $ref ${ref} at ${at} in ${source}`);
      }
    }
    return target;
  };

  const walk = (node: unknown, at: string): Resolution => {
    if (Array.isArray(node)) {
      let clean = true;
      const value = node.map((item, index) => {
        const resolved = walk(item, `${at}/${index}`);
        if (!resolved.clean) clean = false;
        return resolved.value;
      });
      return { value, clean };
    }
    if (!isRecord(node)) return { value: node, clean: true };

    const ref = node["$ref"];
    if (typeof ref === "string") {
      const segments = pointerToSegments(ref);
      const key = segments.join("/");
      // Cycle check first: a ref that is already an ancestor must stay a marker
      // even if some earlier, acyclic use of it was memoized.
      if (seen.has(key)) return { value: { $circularRef: ref }, clean: false };

      const cached = memo.get(ref);
      if (cached !== undefined) return { value: cached, clean: true };

      seen.add(key);
      const resolved = walk(locate(segments, ref, at), ref);
      seen.delete(key);
      if (resolved.clean) memo.set(ref, resolved.value);
      // Sibling keys of a `$ref` are ignored by OpenAPI 3.0; only keep the target.
      return resolved;
    }

    let clean = true;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      const resolved = walk(value, `${at}/${key}`);
      if (!resolved.clean) clean = false;
      out[key] = resolved.value;
    }
    return { value: out, clean };
  };

  return walk(root, "#").value;
}

/** Recursively sorts object keys so equivalent documents hash identically. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
  return out;
}

/** `GET /pet/{petId}` -> `get_pet_petid`, matching the brief's synthesis rule. */
function synthesizeId(method: string, path: string): string {
  const slug = path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.replace(/[{}]/g, "").toLowerCase())
    .filter((segment) => segment.length > 0)
    .join("_");
  return sanitizeId([method.toLowerCase(), slug].filter((part) => part.length > 0).join("_"));
}

const MAX_ID_LENGTH = 64;

/** Regex replaces illegal characters and hard-caps at 64; empty input falls back. */
function sanitizeId(raw: string): string {
  if (ID_PATTERN.test(raw)) return raw;
  const replaced = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, MAX_ID_LENGTH);
  const trimmed = replaced.replace(/^_+|_+$/g, "");
  return trimmed.length > 0 ? trimmed : "operation";
}

/**
 * Truncates the *base* to make room for the suffix, so `base + "_" + suffix`
 * stays within the 64-char contract and the disambiguator is never cut off.
 */
function withSuffix(base: string, suffix: string): string {
  const tail = `_${suffix}`;
  return `${base.slice(0, Math.max(0, MAX_ID_LENGTH - tail.length))}${tail}`;
}

/**
 * Picks an unused id: the base itself, then `<base>_<METHOD>`, then a
 * monotonic `<base>_<n>` counter. The counter guarantees uniqueness; the old
 * `usedIds.size` fallback could repeat and merely hoped a free id existed.
 */
function uniqueId(base: string, method: string, used: Set<string>): string {
  if (!used.has(base)) return base;
  const byMethod = withSuffix(base, method.toUpperCase());
  if (!used.has(byMethod)) return byMethod;
  for (let counter = 2; ; counter++) {
    const candidate = withSuffix(base, String(counter));
    if (!used.has(candidate)) return candidate;
  }
}

interface CollectedOperation {
  id: string;
  method: string;
  path: string;
  node: Record<string, unknown>;
}

function collectOperations(
  spec: OpenApiDoc,
  pathLevelParameters: Map<string, unknown[]>,
): CollectedOperation[] {
  const collected: CollectedOperation[] = [];
  const usedIds = new Set<string>();

  for (const [path, rawItem] of Object.entries(spec.paths ?? {})) {
    if (!isRecord(rawItem)) continue;
    const item = rawItem;
    for (const method of METHODS_IN_ORDER) {
      const rawOperation = item[method];
      if (!isRecord(rawOperation)) continue;

      const declared = asString(rawOperation["operationId"]);
      const baseId = declared.length > 0 ? sanitizeId(declared) : synthesizeId(method, path);
      const id = uniqueId(baseId, method, usedIds);
      usedIds.add(id);

      pathLevelParameters.set(path, asArray(item["parameters"]));
      collected.push({ id, method: method.toUpperCase(), path, node: rawOperation });
    }
  }

  return collected;
}

function toParameters(
  pathLevel: unknown[],
  operationLevel: unknown,
): OperationInput["parameters"] {
  // Operation-level parameters override path-level ones by (name, in).
  const byKey = new Map<string, { name: string; in: string; required: boolean; schema: unknown }>();
  for (const raw of [...pathLevel, ...asArray(operationLevel)]) {
    if (!isRecord(raw)) continue;
    const name = asString(raw["name"]);
    const location = asString(raw["in"]);
    if (name.length === 0) continue;
    const resolved = isRecord(raw["schema"]) ? raw["schema"] : {};
    byKey.set(`${location}:${name}`, {
      name,
      in: location,
      // `required: true` is only meaningful for path params; honour what is written.
      required: raw["required"] === true,
      schema: resolved,
    });
  }
  return [...byKey.values()];
}

// Body media types the profiler can describe as JSON, in precedence order:
// exact application/json, then a vendor "+json" type, then a wildcard.
// Matching by predicate matters: a literal "application/*+json" key only matches
// a spec that writes that string, so a real application/vnd.api+json would lose
// to an XML entry listed first. Non-JSON bodies (XML, octet-stream, binary)
// return undefined so the prompt reports "no JSON body" rather than an empty one.
const JSON_MEDIA_PRECEDENCE: readonly ((mediaType: string) => boolean)[] = [
  (mediaType) => mediaType === "application/json",
  (mediaType) => mediaType.endsWith("+json"),
  (mediaType) => mediaType === "*/*",
];

/**
 * Upper bound on nodes copied into one `bodySchema`. Resolution memoizes shared
 * subschemas, so the resolved graph is linear in the spec, but serializing a
 * diamond still expands it to `2^depth` nodes. Pass 1 only reads top-level
 * property names and pass 2 only reads `required`, so nothing real needs the
 * full expansion: past the budget subtrees become `{ $truncated: true }`.
 */
const BODY_SCHEMA_NODE_BUDGET = 800;

function boundedClone(value: unknown, budget: { remaining: number }): unknown {
  if (budget.remaining <= 0) return { $truncated: true };
  budget.remaining -= 1;
  if (Array.isArray(value)) return value.map((item) => boundedClone(item, budget));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = boundedClone(item, budget);
  return out;
}

function toBodySchema(rawBody: unknown): OperationInput["bodySchema"] | undefined {
  if (!isRecord(rawBody)) return undefined;
  const content = rawBody["content"];
  if (!isRecord(content)) return undefined;

  const entries = Object.entries(content).filter(
    (entry): entry is [string, Record<string, unknown>] =>
      isRecord(entry[1]) && isRecord(entry[1]["schema"]),
  );

  const normalize = (mediaType: string): string =>
    mediaType.split(";")[0]!.trim().toLowerCase();

  let chosen: Record<string, unknown> | undefined;
  for (const matches of JSON_MEDIA_PRECEDENCE) {
    const entry = entries.find(([mediaType]) => matches(normalize(mediaType)));
    if (entry !== undefined) {
      chosen = entry[1]["schema"] as Record<string, unknown>;
      break;
    }
  }
  if (chosen === undefined) return undefined;

  const required = asArray(chosen["required"]).filter(
    (value): value is string => typeof value === "string",
  );
  const properties = isRecord(chosen["properties"])
    ? (boundedClone(chosen["properties"], { remaining: BODY_SCHEMA_NODE_BUDGET }) as Record<
        string,
        unknown
      >)
    : {};
  return { required, properties };
}

/**
 * Parses an OpenAPI document (YAML or JSON text) into the flat operation list
 * the profiler prompts over. `baseUrl` overrides the document's first server
 * entry; it is recorded on the returned doc so the CLI can report it.
 */
export function parseSpec(yamlOrJson: string, baseUrl?: string): ParsedSpec {
  const trimmed = yamlOrJson.trim();
  if (trimmed.length === 0) throw new SpecError("spec is empty");

  let document: unknown;
  if (trimmed.startsWith("{")) {
    try {
      document = JSON.parse(trimmed);
    } catch (error) {
      throw new SpecError(`spec is not valid JSON: ${(error as Error).message}`);
    }
  } else {
    try {
      document = parseYaml(trimmed);
    } catch (error) {
      throw new SpecError(`spec is not valid YAML: ${(error as Error).message}`);
    }
  }

  if (!isRecord(document)) throw new SpecError("spec root is not an object");
  if (typeof document["openapi"] !== "string") {
    throw new SpecError("spec is missing the `openapi` version field");
  }
  if (!isRecord(document["paths"])) {
    throw new SpecError("spec is missing a `paths` object");
  }

  const resolved = resolveRefs(document, "spec");
  if (!isRecord(resolved)) throw new SpecError("spec root is not an object");

  // Hash the *raw* document, not the resolved one. Resolution produces a DAG
  // whose shared subschemas would expand to `2^depth` nodes when serialized,
  // so hashing the resolved tree is what made a depth-16 diamond take seconds.
  // `$ref` strings are part of the raw document, so a referenced-schema change
  // still changes the hash; only comment/formatting noise is ignored.
  const specHash = sha256Hex(JSON.stringify(canonicalize(document)));

  const rawServers = asArray(resolved["servers"]);
  const servers: Array<{ url: string }> = rawServers
    .filter((entry): entry is Record<string, unknown> => isRecord(entry))
    .map((entry) => ({ url: asString(entry["url"]) }))
    .filter((entry) => entry.url.length > 0);
  if (baseUrl !== undefined && baseUrl.length > 0) {
    if (servers.length > 0) servers[0] = { url: baseUrl };
    else servers.push({ url: baseUrl });
  }

  const info = isRecord(resolved["info"]) ? resolved["info"] : {};
  const spec: OpenApiDoc = {
    ...(resolved as Record<string, unknown>),
    openapi: asString(resolved["openapi"]),
    info: { title: asString(info["title"]), version: asString(info["version"]) },
    servers,
    paths: resolved["paths"] as Record<string, Record<string, unknown>>,
  };

  const pathLevelParameters = new Map<string, unknown[]>();
  const collected = collectOperations(spec, pathLevelParameters);

  const operations: OperationInput[] = collected.map(({ id, method, path, node }) => {
    const parsed: OperationInput = {
      id,
      method,
      path,
      summary: asString(node["summary"]),
      description: truncate(asString(node["description"]), DESC_LIMIT),
      parameters: toParameters(pathLevelParameters.get(path) ?? [], node["parameters"]),
    };
    const bodySchema = toBodySchema(node["requestBody"]);
    return bodySchema === undefined ? parsed : { ...parsed, bodySchema };
  });

  return { spec, operations, specHash };
}
