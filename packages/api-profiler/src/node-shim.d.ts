/**
 * Module-scoped declarations for the Node built-ins the CLI genuinely imports.
 *
 * The source program runs with `"types": []`, so it has no Node or Bun ambient
 * types at all: `import { mkdir } from "node:fs/promises"` would fail with
 * TS2307. Declaring the two functions used (and nothing more) keeps the CLI
 * typechecked without weakening the guard — an undeclared global still errors,
 * and any other Node module stays unavailable.
 */

declare module "node:fs/promises" {
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  export function writeFile(path: string, data: string, encoding?: "utf8"): Promise<void>;
  export function readFile(path: string, encoding: "utf8"): Promise<string>;
}

declare module "node:path" {
  export function dirname(path: string): string;
  export function join(...parts: string[]): string;
}
