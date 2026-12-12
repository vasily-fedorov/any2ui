/**
 * The only place `src` touches host globals.
 *
 * Both tsc programs apply to `src` (`types: []` for the source program, so no
 * Node or Bun globals leak in). The CLI and the LLM client genuinely need
 * `process`, `fetch` and `Bun.file`/`Bun.write`, so their shapes are declared
 * here — module-scoped, never global. A stray `process.pid` in any other `src`
 * file therefore still fails the source program with TS2591, which is exactly
 * the guard `tsconfig.json` exists to provide.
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
}

export type FetchLike = (url: string, init?: FetchInitLike) => Promise<FetchResponseLike>;

declare const fetch: FetchLike;

export const runtimeFetch: FetchLike = fetch;

export interface ProcessLike {
  argv: string[];
  env: Record<string, string | undefined>;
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
  write(path: string, data: string): Promise<number>;
}

declare const Bun: BunLike;

export const bunRuntime: BunLike = Bun;
