/**
 * Module-scoped declarations for the Node built-ins `src` imports.
 *
 * The source program runs with `"types": []`, so it has no Node ambient types:
 * `import { readFileSync } from "node:fs"` would fail with TS2307. Declaring
 * exactly the functions used keeps the loader typechecked without weakening the
 * guard — an undeclared global still errors and every other Node module stays
 * unavailable.
 */

declare module "node:fs" {
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function readdirSync(path: string): string[];
  export function existsSync(path: string): boolean;
  export function statSync(path: string): { isDirectory(): boolean };
  export function appendFileSync(path: string, data: string): void;
  export function mkdirSync(path: string, options: { recursive: boolean }): string | undefined;
  export function writeFileSync(path: string, data: string, encoding: "utf8"): void;
}

declare module "node:path" {
  export function join(...parts: string[]): string;
  export function dirname(path: string): string;
  export function basename(path: string, suffix?: string): string;
  export function resolve(...parts: string[]): string;
  export function relative(from: string, to: string): string;
}
