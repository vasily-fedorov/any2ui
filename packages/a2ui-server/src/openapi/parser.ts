import { DESCRIPTION_CHAR_LIMIT, parseSpec } from "@a2ui/shared-protocol/openapi";
import type { OperationInput } from "@a2ui/shared-protocol/openapi";
import type { Effect } from "@a2ui/shared-protocol";

/**
 * One operation as the server reasons about it: the profiler's flattened
 * `OperationInput` plus the write-path and presentation fields the server adds.
 *
 * `effect` drives the `read` vs proposal path in the tool layer; `adminOnly`
 * gates an operation behind `requires`; `descriptionForLlm` is the string the
 * tool definition carries (profile-authored when a profile entry exists).
 */
export interface OperationDescriptor {
  id: string;
  method: string;
  path: string;
  summary: string;
  description: string;
  parameters: OperationInput["parameters"];
  bodySchema?: OperationInput["bodySchema"];
  effect: Effect;
  adminOnly: boolean;
  /**
   * Permission scopes the profile declares. Not inferable from the spec, so the
   * parser starts empty and the classifier fills it from a profile entry; a 403
   * names these so the refusal explains what was missing rather than only that
   * something was.
   */
  requires: string[];
  descriptionForLlm: string;
}

/** Methods whose plain meaning is a write, refined by a profile entry when one exists. */
const METHOD_EFFECT: Readonly<Record<string, Effect>> = {
  GET: "read",
  HEAD: "read",
  OPTIONS: "read",
  POST: "create",
  PUT: "update",
  PATCH: "update",
  DELETE: "delete",
};

function effectForMethod(method: string): Effect {
  return METHOD_EFFECT[method.toUpperCase()] ?? "read";
}

/**
 * Collapses whitespace and cuts at the last word boundary within `limit`,
 * appending an ellipsis only when something was dropped. A hard slice would
 * cut a word in half and read as corruption in the prompt.
 */
export function truncateWords(input: string, limit: number = DESCRIPTION_CHAR_LIMIT): string {
  const collapsed = input.replace(/\s+/g, " ").trim();
  if (collapsed.length <= limit) return collapsed;
  const window = collapsed.slice(0, limit - 1);
  const boundary = window.lastIndexOf(" ");
  const base = boundary > 0 ? window.slice(0, boundary) : window;
  return `${base.trimEnd()}…`;
}

/** `${summary} ${description}` on one collapsed line, cut at a word boundary. */
function fallbackDescription(summary: string, description: string): string {
  return truncateWords(`${summary} ${description}`.trim());
}

/**
 * Parses OpenAPI YAML or JSON text into descriptors.
 *
 * This delegates to the canonical `parseSpec` (shared with the profiler) so the
 * server and the profile generator always see identical operations and ids —
 * a second parser would drift and silently mismatch every profile entry.
 * `effect` and `adminOnly` are inferred from the method here; `classifyOperations`
 * overrides them from the profile when one is supplied. `descriptionForLlm`
 * starts as the spec fallback and is replaced for profiled operations there.
 */
export function parseOperations(specText: string, baseUrl?: string): OperationDescriptor[] {
  const { operations } = parseSpec(specText, baseUrl);
  return operations.map((operation) => ({
    id: operation.id,
    method: operation.method,
    path: operation.path,
    summary: operation.summary,
    description: operation.description,
    parameters: operation.parameters,
    ...(operation.bodySchema === undefined ? {} : { bodySchema: operation.bodySchema }),
    effect: effectForMethod(operation.method),
    adminOnly: false,
    requires: [],
    descriptionForLlm: fallbackDescription(operation.summary, operation.description),
  }));
}

/** Exposed for tests and for the tool layer's fallback when no profile exists. */
export { fallbackDescription };
