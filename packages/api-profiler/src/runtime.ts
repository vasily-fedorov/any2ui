/**
 * The only place `src` touches host globals.
 *
 * Both tsc programs apply to `src` (`types: []` for the source program, so no
 * Node or Bun globals leak in). The CLI and the LLM client genuinely need
 * `process`, `fetch`, `AbortController` and `Bun.file`, so their shapes are
 * declared here — module-scoped, never global. A stray `process.pid` in any
 * other `src` file therefore still fails the source program with TS2591, which
 * is exactly the guard `tsconfig.json` exists to provide. `Bun.write` is
 * deliberately absent: the CLI writes through `node:fs/promises`.
 */

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export interface FetchInitLike {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignalLike;
}

export type FetchLike = (url: string, init?: FetchInitLike) => Promise<FetchResponseLike>;

declare const fetch: FetchLike;

export const runtimeFetch: FetchLike = fetch;

export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener?(type: "abort", listener: () => void): void;
}

export interface AbortControllerLike {
  readonly signal: AbortSignalLike;
  abort(reason?: unknown): void;
}

declare const AbortController: { new (): AbortControllerLike };

export function runtimeAbortController(): AbortControllerLike {
  return new AbortController();
}

export interface TimerHandleLike {
  readonly handle: unknown;
}

declare const setTimeout: (callback: () => void, ms: number) => TimerHandleLike;
declare const clearTimeout: (handle: TimerHandleLike) => void;

export function runtimeSetTimeout(callback: () => void, ms: number): TimerHandleLike {
  return setTimeout(callback, ms);
}

export function runtimeClearTimeout(handle: TimerHandleLike): void {
  clearTimeout(handle);
}

export interface ProcessLike {
  argv: string[];
  env: Record<string, string | undefined>;
  cwd(): string;
  exit(code?: number): never;
  stdout: { write(chunk: string): boolean };
  stderr: { write(chunk: string): boolean };
}

declare const process: ProcessLike;

export const runtimeProcess: ProcessLike = process;

export interface BunFileLike {
  text(): Promise<string>;
}

export interface BunLike {
  file(path: string): BunFileLike;
}

declare const Bun: BunLike;

export const bunRuntime: BunLike = Bun;
