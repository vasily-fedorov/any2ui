import type { OperationDescriptor } from "../openapi/parser";
import {
  runtimeAbortSignal,
  runtimeFetch,
  runtimeProcess,
  runtimeURLSearchParams,
} from "../runtime";
import type {
  AbortSignalApi,
  AbortSignalLike,
  FetchLike,
  FetchResponseLike,
  HeadersLike,
  QueryParamsLike,
  RequestInitLike,
} from "../runtime";
import type { TargetConfig } from "../config";

export const DEFAULT_TIMEOUT_MS = 20_000;

/** Thrown when the call outlives its deadline; distinguishable from a network error. */
export class TargetTimeoutError extends Error {
  override name = "TargetTimeoutError";

  readonly timeoutMs: number;

  constructor(method: string, path: string, timeoutMs: number) {
    super(`${method} ${path}: target did not respond within ${timeoutMs}ms`);
    this.timeoutMs = timeoutMs;
  }
}

/** Thrown before the request when the model named something the operation lacks. */
export class TargetRequestError extends Error {
  override name = "TargetRequestError";
}

export interface TargetRequestOptions {
  params?: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface TargetResponse {
  status: number;
  headers: Record<string, string>;
  json: unknown;
}

const BODY_EFFECTS: ReadonlySet<string> = new Set(["create", "update", "delete"]);

const SUPPORTED_LOCATIONS: ReadonlySet<string> = new Set(["path", "query", "header"]);

function encodePathValue(value: unknown): string {
  return encodeURIComponent(String(value));
}

function renderPath(
  op: OperationDescriptor,
  declared: ReadonlyMap<string, { name: string; in: string; required: boolean }>,
  params: Record<string, unknown>,
): string {
  return op.path.replace(/\{([^}]+)\}/g, (_match, name: string) => {
    const value = params[name];
    if (value === undefined || value === null) {
      const spec = declared.get(name);
      const requirement = spec?.required === false ? "is required by the path template" : "is required";
      throw new TargetRequestError(
        `${op.id}: path parameter "${name}" ${requirement} and was not provided`,
      );
    }
    return encodePathValue(value);
  });
}

/** `a=1&a=2` for arrays, a single `name=value` otherwise; nullish is dropped. */
function appendQuery(search: QueryParamsLike, name: string, value: unknown): void {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    for (const item of value) appendQuery(search, name, item);
    return;
  }
  search.append(name, typeof value === "object" ? JSON.stringify(value) : String(value));
}

/** Response headers are keyed lower-case: that is the canonical form callers can rely on. */
function collectHeaders(responseHeaders: HeadersLike): Record<string, string> {
  const headers: Record<string, string> = {};
  responseHeaders.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return headers;
}

/**
 * Timeout classification, in this order:
 *
 * 1. `signal.aborted` wins outright. The client owns the deadline signal, so if
 *    it fired, whatever `fetch`/`Response.text()` threw is the consequence of
 *    our deadline — a `DOMException`, a bare `Error`, or anything else. This is
 *    what keeps a stalled body and a signal-unaware fetch impl distinguishable.
 * 2. Only when the signal has not flipped do we fall back to the error's own
 *    name (`TimeoutError`/`AbortError`): that shape still means "this request
 *    was aborted" even if the abort came from elsewhere in the stack.
 *
 * Anything else is a transport failure and propagates untouched: a real network
 * error must never be relabelled as a timeout.
 */
function isTimeout(error: unknown, signal: AbortSignalLike): boolean {
  if (signal.aborted) return true;
  if (typeof error !== "object" || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

function rethrowClassified(
  error: unknown,
  signal: AbortSignalLike,
  method: string,
  path: string,
  timeoutMs: number,
): never {
  if (isTimeout(error, signal)) throw new TargetTimeoutError(method, path, timeoutMs);
  throw error;
}

/**
 * Calls one target operation.
 *
 * Parameter discipline is the point: every key the caller supplies must be
 * declared by the operation, and every path placeholder must be filled —
 * silently dropping an invented parameter or leaving `{petId}` in the URL would
 * make a model's mistake look like a server bug. Query arrays repeat the name
 * (`a=1&a=2`), auth is read from `cfg.auth.tokenEnv` at call time and never
 * logged, and only write effects carry a JSON body.
 *
 * Non-2xx responses are returned, not thrown: the write path maps 422 field
 * errors from the body. Only transport failures and timeouts throw.
 */
export async function targetRequest(
  cfg: Pick<TargetConfig, "baseUrl" | "auth">,
  op: OperationDescriptor,
  options: TargetRequestOptions,
  fetchImpl: FetchLike = runtimeFetch,
  signalFactory: AbortSignalApi = runtimeAbortSignal,
): Promise<TargetResponse> {
  const params = options.params ?? {};
  const declared = new Map(op.parameters.map((parameter) => [parameter.name, parameter]));

  for (const name of Object.keys(params)) {
    const parameter = declared.get(name);
    if (parameter === undefined) {
      const known = op.parameters.map((candidate) => candidate.name).join(", ") || "none";
      throw new TargetRequestError(
        `${op.id}: unknown parameter "${name}" (declared: ${known})`,
      );
    }
    if (!SUPPORTED_LOCATIONS.has(parameter.in)) {
      throw new TargetRequestError(
        `${op.id}: parameter "${name}" is declared in "${parameter.in}", which is not supported`,
      );
    }
  }

  const path = renderPath(op, declared, params);
  const search = new runtimeURLSearchParams();
  for (const parameter of op.parameters) {
    if (parameter.in !== "query") continue;
    appendQuery(search, parameter.name, params[parameter.name]);
  }

  const headers: Record<string, string> = { ...options.headers };
  for (const parameter of op.parameters) {
    if (parameter.in !== "header") continue;
    const value = params[parameter.name];
    if (value === undefined || value === null) continue;
    headers[parameter.name] = String(value);
  }

  if (cfg.auth !== undefined) {
    const token = runtimeProcess.env[cfg.auth.tokenEnv];
    if (token === undefined || token.length === 0) {
      throw new TargetRequestError(
        `${op.id}: auth token environment variable "${cfg.auth.tokenEnv}" is not set`,
      );
    }
    headers["Authorization"] = `Bearer ${token}`;
  }

  const method = op.method.toUpperCase();
  let body: string | undefined;
  if (options.body !== undefined) {
    if (!BODY_EFFECTS.has(op.effect)) {
      throw new TargetRequestError(
        `${op.id}: a request body is only allowed for write operations (effect is "${op.effect}")`,
      );
    }
    body = JSON.stringify(options.body);
    headers["content-type"] = "application/json";
  }

  const base = cfg.baseUrl.replace(/\/+$/, "");
  const query = search.toString();
  const url = `${base}${path.startsWith("/") ? path : `/${path}`}${query.length > 0 ? `?${query}` : ""}`;

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signal = signalFactory.timeout(timeoutMs);
  const init: RequestInitLike = {
    method,
    headers,
    signal,
    ...(body === undefined ? {} : { body }),
  };

  let response: FetchResponseLike;
  let text: string;
  try {
    response = await fetchImpl(url, init);
    text = await response.text();
  } catch (error) {
    rethrowClassified(error, signal, method, path, timeoutMs);
  }

  let json: unknown = undefined;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }

  return { status: response.status, headers: collectHeaders(response.headers), json };
}
