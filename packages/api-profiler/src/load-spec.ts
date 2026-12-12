import {
  bunRuntime,
  runtimeAbortController,
  runtimeClearTimeout,
  runtimeFetch,
  runtimeProcess,
  runtimeSetTimeout,
} from "./runtime";
import type { FetchLike } from "./runtime";

/** How long a remote spec fetch may take before it is reported as timed out. */
export const SPEC_FETCH_TIMEOUT_MS = 30_000;

export class SpecFetchTimeoutError extends Error {
  override name = "SpecFetchTimeoutError";
}

function isUrl(source: string): boolean {
  return source.startsWith("http://") || source.startsWith("https://");
}

/**
 * `--spec` accepts a local path or an http(s) URL: Task 17 profiles a live mock
 * over HTTP, so the CLI cannot be file-only. Failures name the source verbatim,
 * and a hung endpoint surfaces as its own timeout error rather than a bare
 * forever-pending fetch.
 */
export interface LoadSpecOptions {
  timeoutMs?: number;
  /** Injection point for tests; defaults to the host `fetch`. */
  fetchImpl?: FetchLike;
}

export async function loadSpecText(
  source: string,
  options: LoadSpecOptions = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? SPEC_FETCH_TIMEOUT_MS;
  const doFetch = options.fetchImpl ?? runtimeFetch;
  if (isUrl(source)) {
    const controller = runtimeAbortController();
    const timer = runtimeSetTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await doFetch(source, { signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new SpecFetchTimeoutError(
          `failed to fetch spec from ${source}: timed out after ${timeoutMs}ms`,
        );
      }
      throw new Error(`failed to fetch spec from ${source}: ${(error as Error).message}`);
    } finally {
      runtimeClearTimeout(timer);
    }
    if (!response.ok) {
      throw new Error(`failed to fetch spec from ${source}: HTTP ${response.status}`);
    }
    return response.text();
  }

  // `--cwd packages/api-profiler` makes the package the cwd, but `specs/` lives
  // at the workspace root. Try as given, then the root; name both on failure.
  const candidates = [source, `../../${source}`];
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const text = await bunRuntime.file(candidate).text();
      if (candidate !== source) runtimeProcess.stdout.write(`resolved spec path: ${candidate}\n`);
      return text;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `failed to read spec from ${source}: ${(lastError as Error).message} ` +
      `(tried ${candidates.join(", ")})`,
  );
}
