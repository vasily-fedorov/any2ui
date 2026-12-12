/**
 * The only place `src` touches host globals.
 *
 * Both tsc programs apply to `src`. The source program runs with `types: []`,
 * so no Node or Bun globals leak in: a stray `process.pid` in any other `src`
 * file fails with TS2591, which is the guard `tsconfig.json` exists to provide.
 * Host capabilities the server genuinely needs are declared here — module
 * scoped, never global — and imported explicitly.
 */

export interface ProcessLike {
  readonly env: Record<string, string | undefined>;
  cwd(): string;
}

declare const process: ProcessLike;

export const runtimeProcess: ProcessLike = process;

export interface ConsoleLike {
  error(...data: unknown[]): void;
}

declare const console: ConsoleLike;

export const runtimeConsole: ConsoleLike = console;

/**
 * The slice of `AbortSignal` the target client needs: only the deadline
 * factory and the `aborted` flag. The source program has no DOM lib, so the
 * global is declared here rather than referenced from `target/client.ts`; the
 * value handed to `fetch` is still the host's real signal, passed through
 * structurally.
 */
export interface AbortSignalLike {
  readonly aborted: boolean;
}

export interface AbortSignalApi {
  timeout(ms: number): AbortSignalLike;
}

declare const AbortSignal: AbortSignalApi;

export const runtimeAbortSignal: AbortSignalApi = AbortSignal;

/**
 * The structural `fetch` seam. Declaring the request/response shapes here keeps
 * the source program free of DOM types while letting every caller and test pass
 * either the host `fetch` or a fake by structure, not by name.
 */
export interface RequestInitLike {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignalLike;
}

export interface HeadersLike {
  forEach(callback: (value: string, key: string) => void): void;
}

export interface FetchResponseLike {
  status: number;
  headers: HeadersLike;
  text(): Promise<string>;
}

export interface FetchLike {
  (url: string, init: RequestInitLike): Promise<FetchResponseLike>;
}

declare const fetch: FetchLike;

export const runtimeFetch: FetchLike = fetch;

/**
 * Query-string builder. `URLSearchParams` is a host/WHATWG global, absent from
 * the `types: []` program, so it is exposed through this seam like the rest.
 */
export interface QueryParamsLike {
  append(name: string, value: string): void;
  toString(): string;
}

export interface QueryParamsApi {
  new (): QueryParamsLike;
}

declare const URLSearchParams: QueryParamsApi;

export const runtimeURLSearchParams: QueryParamsApi = URLSearchParams;

