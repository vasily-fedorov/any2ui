import type { ApiProfile, OperationProfile } from "@a2ui/shared-protocol";
import type { OperationDescriptor } from "./parser";

/** The `allow` block of a target config: method names plus path patterns. */
export interface AllowRule {
  methods: string[];
  paths: string[];
}

/** The three buckets a spec operation can land in. Disjoint and exhaustive. */
export interface ClassifiedOperations {
  business: OperationDescriptor[];
  system: OperationDescriptor[];
  ignored: OperationDescriptor[];
}

/**
 * Liveness/status endpoint names. Whether a path ending in one of these is
 * actually `system` is decided by `isSystem` below.
 */
const SYSTEM_SEGMENTS: ReadonlySet<string> = new Set([
  "health",
  "healthz",
  "status",
  "version",
  "docs",
  "redoc",
]);

/**
 * Machine-plumbing endpoints: the spec itself and session teardown. Never
 * offered to the model, but kept in `ignored` for audit rather than dropping
 * the operation from view entirely.
 */
const IGNORED_SEGMENTS: ReadonlySet<string> = new Set(["openapi.json", "openapi.yaml"]);

const IGNORED_PATHS: ReadonlySet<string> = new Set(["/auth/refresh", "/auth/logout"]);

/** Trailing path segment, lower-cased, ignoring a trailing slash. */
function lastSegment(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const segments = trimmed.split("/").filter((segment) => segment.length > 0);
  return (segments[segments.length - 1] ?? "").toLowerCase();
}

/** All non-empty segments of a path, trailing slash ignored. */
function pathSegments(path: string): string[] {
  return path
    .replace(/\/+$/, "")
    .split("/")
    .filter((segment) => segment.length > 0);
}

/** Most prefix segments a liveness path may carry before it is a resource path. */
const MAX_SYSTEM_PREFIX_SEGMENTS = 3;

/**
 * System when the final segment is a liveness/status name, no earlier segment is
 * a path parameter, and at most three segments precede it.
 *
 * Depth and parameters are *part of* the rule, not decoration: the brief's
 * "with any prefix" licenses `/api/v3/health`, but a resource sub-path like
 * `/orders/{id}/status` or `/repos/{owner}/{repo}/commits/{ref}/status` would
 * otherwise vanish into `system` and lose its tool with no warning — exactly the
 * silent loss this guard prevents. A `{param}` prefix marks an instance of a
 * business resource; a deep prefix (more than three segments) marks a nested
 * resource collection rather than a service-level probe. Both stay `business`.
 */
function isSystem(path: string): boolean {
  const segments = pathSegments(path);
  const terminal = segments[segments.length - 1];
  if (terminal === undefined || !SYSTEM_SEGMENTS.has(terminal.toLowerCase())) return false;
  const prefix = segments.slice(0, -1);
  if (prefix.some((segment) => segment.startsWith("{") && segment.endsWith("}"))) return false;
  return prefix.length <= MAX_SYSTEM_PREFIX_SEGMENTS;
}

/**
 * Ignored by path shape: `/openapi.json`/`.yaml` at any prefix, plus the exact
 * session endpoints. `/order/status` stays business; `/docs` is system above.
 */
function isIgnoredPath(path: string): boolean {
  const trimmed = path.replace(/\/+$/, "");
  if (IGNORED_PATHS.has(trimmed)) return true;
  return IGNORED_SEGMENTS.has(lastSegment(trimmed));
}

/**
 * Whether `path` matches one `allow.paths` pattern. `*` matches everything;
 * otherwise `*` is a wildcard within the pattern, so `/pet/*` matches
 * `/pet/{petId}` and `/pet/{petId}/uploadImage` but not `/store/order`.
 * Matching is anchored at both ends.
 */
export function matchesPath(path: string, pattern: string): boolean {
  if (pattern === "*") return true;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(path);
}

/**
 * Whether an operation passes the `allow` filter: its method is listed and its
 * path matches at least one pattern. Method comparison is case-insensitive.
 */
export function isAllowed(operation: { method: string; path: string }, allow: AllowRule): boolean {
  const method = operation.method.toUpperCase();
  const methodOk = allow.methods.some((allowed) => allowed.toUpperCase() === method);
  if (!methodOk) return false;
  return allow.paths.some((pattern) => matchesPath(operation.path, pattern));
}

/** Drops empty lines so a profile with no `notes` does not leave a dangling blank. */
function joinNonEmpty(lines: Array<string | undefined>): string {
  return lines
    .filter((line): line is string => line !== undefined && line.trim().length > 0)
    .join("\n");
}

/**
 * The tool description for a profiled operation: `when`, a `NOT:` line, then
 * optional `notes`. Empty `not`/`notes` are omitted rather than rendered as
 * blank lines. Without a profile entry the spec fallback is kept as-is.
 */
export function descriptionFromProfile(profile: OperationProfile): string {
  return joinNonEmpty([
    profile.when,
    profile.not.length > 0 ? `NOT: ${profile.not}` : undefined,
    profile.notes,
  ]);
}

/**
 * Splits operations into `business`, `system` and `ignored`.
 *
 * Precedence, decided once here so the buckets stay disjoint:
 * 1. `system` — liveness/status path (regardless of profile).
 * 2. `ignored` — spec/session path, profile `hidden: true`, or profile
 *    `usefulness: "noise"`.
 * 3. `business` — passes `allow` (method + path). Anything left out by `allow`
 *    is dropped entirely: not business, not reported, exactly as the allowlist
 *    means to narrow the surface.
 *
 * When a profile entry exists it also supplies `effect`, `adminOnly` and
 * `descriptionForLlm`; the spec-derived values are the fallback.
 */
export function classifyOperations(
  operations: readonly OperationDescriptor[],
  profile: ApiProfile | undefined,
  allow: AllowRule,
): ClassifiedOperations {
  const business: OperationDescriptor[] = [];
  const system: OperationDescriptor[] = [];
  const ignored: OperationDescriptor[] = [];

  for (const operation of operations) {
    const entry = profile?.operations[operation.id];

    if (isSystem(operation.path)) {
      system.push(operation);
      continue;
    }

    const profileHidden = entry?.hidden === true || entry?.usefulness === "noise";
    if (profileHidden || isIgnoredPath(operation.path)) {
      ignored.push(operation);
      continue;
    }

    if (!isAllowed(operation, allow)) continue;

    const enriched: OperationDescriptor =
      entry === undefined
        ? operation
        : {
            ...operation,
            effect: entry.effect,
            adminOnly: entry.adminOnly,
            requires: entry.requires,
            descriptionForLlm: descriptionFromProfile(entry),
          };
    business.push(enriched);
  }

  return { business, system, ignored };
}
