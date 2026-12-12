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
  readonly stderr: { write(chunk: string): boolean };
}

declare const process: ProcessLike;

export const runtimeProcess: ProcessLike = process;

export interface ConsoleLike {
  error(...data: unknown[]): void;
}

declare const console: ConsoleLike;

export const runtimeConsole: ConsoleLike = console;

