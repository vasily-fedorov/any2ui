/**
 * Repo-wide guard against `/// <reference types=... />` inside package `src`.
 *
 * The two-config split (`tsconfig.json` with `types: []` for `src`,
 * `tsconfig.test.json` with `bun-types` for `test`) proves that host/Node globals
 * cannot leak into source *only while no source file re-opts in*. A triple-slash
 * directive is program-scoped: one line in one `src` file merges `bun-types`
 * (and through it `@types/node`) into the whole program, and `process`, `Buffer`
 * and friends become silently legal again — exactly the failure class the split
 * exists to prevent. TypeScript has no flag to forbid it, so this script is the
 * gate. It is wired into root `typecheck`, so it always runs.
 *
 * Usage: `bun run scripts/check-src-guards.ts` (root `check:guards`).
 * Exit 0 when clean, 1 listing every offender as `file:line: <directive>`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export interface Offender {
  /** Repo-relative path, POSIX-style, for stable output on any platform. */
  file: string;
  /** 1-based line number of the directive. */
  line: number;
  /** The offending line, trimmed. */
  text: string;
}

/**
 * Matches a triple-slash type reference, ignoring leading whitespace and
 * `xml`/`lib` references (which add no ambient host types). Case-sensitive on
 * the keyword, per the TypeScript directive grammar.
 */
const REFERENCE_TYPES = /^\s*\/\/\/\s*<reference\s+types\s*=/;

/** True when the line is a `/// <reference types=.../>` directive. */
export function isReferenceTypesDirective(line: string): boolean {
  return REFERENCE_TYPES.test(line);
}

/** Every offending line in one file's text, with 1-based line numbers. */
export function findOffenders(file: string, text: string): Offender[] {
  const offenders: Offender[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line !== undefined && isReferenceTypesDirective(line)) {
      offenders.push({ file, line: index + 1, text: line.trim() });
    }
  }
  return offenders;
}

/**
 * Recursively collects TypeScript source files under `dir`, skipping
 * `node_modules`/`dist`.
 *
 * `.mts`/`.cts` are included because `tsconfig.json`'s `include: ["src"]` picks
 * them up too, so a directive in one would reach the program while escaping this
 * scan. Detection is intentionally fail-closed: it is a line regex, so a
 * directive inside a block comment or template literal is reported even though
 * TypeScript would ignore it. Over-reporting costs a false positive a human
 * dismisses; under-reporting would silently reopen the hole this gate closes.
 */
export function collectSourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current).sort()) {
      if (entry === "node_modules" || entry === "dist") continue;
      const path = join(current, entry);
      if (statSync(path).isDirectory()) {
        walk(path);
      } else if (/\.(ts|tsx|mts|cts)$/.test(entry)) {
        files.push(path);
      }
    }
  };
  walk(dir);
  return files;
}

/** All `packages/<pkg>/src` directories under the repo root. */
export function packageSourceDirs(root: string): string[] {
  const packagesDir = join(root, "packages");
  if (!existsSync(packagesDir) || !statSync(packagesDir).isDirectory()) return [];
  return readdirSync(packagesDir)
    .sort()
    .map((name) => join(packagesDir, name, "src"))
    .filter((dir) => existsSync(dir) && statSync(dir).isDirectory());
}

/** Scans every `packages/*\/src` tree and returns all offenders, sorted by path. */
export function scanForOffenders(root: string): Offender[] {
  const offenders: Offender[] = [];
  for (const dir of packageSourceDirs(root)) {
    for (const file of collectSourceFiles(dir)) {
      const relativePath = relative(root, file).split("\\").join("/");
      offenders.push(...findOffenders(relativePath, readFileSync(file, "utf8")));
    }
  }
  return offenders.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));
}

/** Formats a stable, human-readable failure block. */
export function formatReport(offenders: readonly Offender[]): string {
  const lines = [
    `check:guards: ${offenders.length} forbidden triple-slash reference(s) in packages/*/src`,
    "A `/// <reference types=... />` directive merges host types into the whole",
    "program and defeats the `types: []` source guard. Remove it; host globals",
    "belong behind an explicit module seam (e.g. src/runtime.ts).",
    "",
    ...offenders.map((offender) => `  ${offender.file}:${offender.line}: ${offender.text}`),
  ];
  return lines.join("\n");
}

function main(): void {
  const root = resolve(import.meta.dir, "..");
  const offenders = scanForOffenders(root);
  if (offenders.length > 0) {
    process.stderr.write(`${formatReport(offenders)}\n`);
    process.exit(1);
  }
  const scanned = packageSourceDirs(root).length;
  process.stdout.write(`check:guards: ok (${scanned} package src trees, 0 directives)\n`);
}

if (import.meta.main) main();
