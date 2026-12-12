import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** How far up from the cwd the workspace marker is looked for. */
const MAX_DEPTH = 8;

export type PackageReader = (path: string) => Promise<string | undefined>;

/**
 * Reads a file, treating any failure as "not there". `package.json` frequently
 * lives at a filesystem root the process cannot read, and that is not an error.
 */
export const readFileIfPresent: PackageReader = async (path) => {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
};

function isWorkspaceManifest(text: string | undefined): boolean {
  if (text === undefined) return false;
  try {
    const manifest = JSON.parse(text) as { workspaces?: unknown };
    return Array.isArray(manifest.workspaces);
  } catch {
    return false;
  }
}

/**
 * The CLI is documented as `bun run --cwd packages/api-profiler src/cli.ts ...`
 * but profiles belong to the workspace (`profiles/<target>.json` is what the
 * server loads, and the generators' artifacts are committed at the repo root).
 * Deriving paths from the cwd would silently write a second, package-local
 * `profiles/` tree, so the default output paths are anchored at the nearest
 * ancestor that declares `workspaces`.
 *
 * Returns `undefined` when no such ancestor exists (e.g. a checkout of the
 * package alone); the caller then keeps cwd-relative defaults rather than
 * inventing a root.
 */
export async function findWorkspaceRoot(
  startDir: string,
  read: PackageReader = readFileIfPresent,
): Promise<string | undefined> {
  let current = startDir;
  for (let depth = 0; depth <= MAX_DEPTH; depth += 1) {
    if (isWorkspaceManifest(await read(join(current, "package.json")))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

/**
 * Anchors a repo-relative path at `root`. Absolute paths and paths that already
 * climb out (`../x`) are returned untouched: an explicit `--out` means what it
 * says.
 */
export function anchorAt(root: string, path: string): string {
  if (path.startsWith("/") || path.startsWith("../")) return path;
  return join(root, path);
}
