import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { runtimeProcess } from "./runtime";

/**
 * One selectable API target, as declared by `config/<id>.yaml`.
 *
 * `openapiPath`, `profilePath` and `processPaths` are absolute: the YAML writes
 * them repo-root-relative (design §6.2), and every consumer should be able to
 * hand the value straight to a reader without knowing the cwd.
 */
export interface TargetConfig {
  id: string;
  title: string;
  openapiPath: string;
  baseUrl: string;
  profilePath?: string;
  processPaths: string[];
  healthPath?: string;
  models: { render: string; plan: string };
  auth?: { type: "bearer"; tokenEnv: string };
  allow: { methods: string[]; paths: string[] };
}

/** The YAML surface. Keys differ from `TargetConfig` on purpose (short names). */
const RawConfigSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    // `z.string()` alone would accept `baseUrl: y`; the target URL must sit on a
    // server, so a non-absolute or non-http value is rejected here, not at call time.
    baseUrl: z
      .string()
      .min(1, "baseUrl must not be empty")
      .refine(
        (value) => /^https?:\/\/[^\s]+$/i.test(value),
        "baseUrl must be an absolute http(s) URL",
      ),
    openapi: z.string().min(1),
    profile: z.string().min(1).optional(),
    processes: z.array(z.string().min(1)).default([]),
    health: z.object({ path: z.string().min(1) }).strict().optional(),
    models: z
      .object({ render: z.string().min(1), plan: z.string().min(1) })
      .strict(),
    auth: z
      .object({ type: z.literal("bearer"), tokenEnv: z.string().min(1) })
      .strict()
      .optional(),
    allow: z
      .object({
        methods: z.array(z.string().min(1)).min(1),
        paths: z.array(z.string().min(1)).min(1),
      })
      .strict(),
  })
  .strict();

type RawConfig = z.infer<typeof RawConfigSchema>;

/** How far up from the cwd the workspace marker (`package.json` + `workspaces`) is sought. */
const MAX_DEPTH = 8;

/** Default target when neither an argument nor `A2UI_CONFIG` names one. */
export const DEFAULT_TARGET = "petstore";

function isWorkspaceRoot(dir: string): boolean {
  const manifest = join(dir, "package.json");
  if (!existsSync(manifest)) return false;
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      Array.isArray((parsed as { workspaces?: unknown }).workspaces)
    );
  } catch {
    return false;
  }
}

/**
 * The nearest ancestor declaring `workspaces`, so `./specs/...` in a config
 * resolves the same from the repo root and from inside a package. Falls back to
 * the cwd when there is no marker (a standalone checkout keeps cwd semantics).
 */
export function workspaceRoot(startDir: string = runtimeProcess.cwd()): string {
  let current = resolve(startDir);
  for (let depth = 0; depth <= MAX_DEPTH; depth += 1) {
    if (isWorkspaceRoot(current)) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(startDir);
}

/**
 * `CONFIG_DIR` overrides the target allowlist location. A relative value is
 * anchored at the workspace root, like every other config path, so the same
 * env value resolves identically from the repo root and from inside a package.
 * An absolute value stays absolute (`resolve` ignores `root` for one).
 */
export function configDir(root: string = workspaceRoot()): string {
  const configured = runtimeProcess.env["CONFIG_DIR"];
  return configured === undefined || configured.length === 0
    ? join(root, "config")
    : resolve(root, configured);
}

/**
 * Target file extensions in precedence order. `.yaml` wins over `.yml` for the
 * same id so a directory holding both spells out one target, not two: the
 * scan below consumes extensions outer-most, which makes that preference
 * independent of readdir's sort order.
 */
const TARGET_EXTENSIONS = [".yaml", ".yml"] as const;

/**
 * The target allowlist as `id -> absolute file path`.
 *
 * Every consumer that advertises a target must also be able to open it, so the
 * scan returns the exact file name it matched rather than reconstructing one
 * later: `alpha.yml` is advertised *and* loaded, instead of `listTargets`
 * saying `alpha` while `loadConfig` looks for a nonexistent `alpha.yaml`.
 * Sorted by id in plain code-unit order (`Array.prototype.sort` with no
 * comparator), so ordering is byte-for-byte deterministic and independent of
 * the host's locale or ICU data.
 */
export function targetFiles(root: string = workspaceRoot()): Map<string, string> {
  const dir = configDir(root);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`config directory not found: ${dir}`);
  }
  const names = readdirSync(dir).sort();
  const files = new Map<string, string>();
  for (const extension of TARGET_EXTENSIONS) {
    for (const name of names) {
      if (!name.endsWith(extension)) continue;
      const id = basename(name, extension);
      if (files.has(id)) continue;
      files.set(id, join(dir, name));
    }
  }
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The advertised target ids: the config directory itself is the allowlist. */
export function listTargets(root: string = workspaceRoot()): string[] {
  return [...targetFiles(root).keys()];
}

/**
 * The startup target: `A2UI_CONFIG` when set, else `DEFAULT_TARGET`.
 * `loadConfig` without an argument uses this.
 */
export function defaultTargetId(): string {
  const configured = runtimeProcess.env["A2UI_CONFIG"];
  return configured === undefined || configured.length === 0 ? DEFAULT_TARGET : configured;
}

function formatIssues(error: z.ZodError): string {
  // Lower-case just the first character of each issue so the message reads as a
  // sentence fragment while keeping zod's precise wording intact.
  return error.issues
    .map((issue) => {
      if (issue.code === "unrecognized_keys") {
        return `unrecognized key(s) in object: ${issue.keys.map((k) => `'${k}'`).join(", ")}`;
      }
      const first = issue.message.charAt(0);
      return `${first.toLowerCase()}${issue.message.slice(1)}`;
    })
    .join("; ");
}

function anchor(root: string, path: string): string {
  return resolve(root, path);
}

/**
 * Parses and validates one target config. Paths are anchored at `root` (the
 * workspace root by default). Throws on any unknown key, missing required key,
 * or malformed `baseUrl`.
 *
 * A referenced spec is deliberately *not* checked for existence here: the
 * `orders` target is a legitimate not-yet-running service, and a config that
 * cannot be listed until an unrelated server is up would break `listTargets`.
 * The reader that opens the spec reports the missing path by name.
 */
export function parseTargetConfig(
  text: string,
  options: { root?: string; source?: string } = {},
): TargetConfig {
  const root = options.root ?? workspaceRoot();
  const source = options.source ?? "config";
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    throw new Error(`${source}: not valid YAML: ${(error as Error).message}`);
  }
  const parsed = RawConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${source}: invalid target config: ${formatIssues(parsed.error)}`);
  }
  const config: RawConfig = parsed.data;
  return {
    id: config.id,
    title: config.title,
    openapiPath: anchor(root, config.openapi),
    baseUrl: config.baseUrl,
    ...(config.profile === undefined ? {} : { profilePath: anchor(root, config.profile) }),
    processPaths: config.processes.map((path) => anchor(root, path)),
    ...(config.health === undefined ? {} : { healthPath: config.health.path }),
    models: config.models,
    ...(config.auth === undefined ? {} : { auth: config.auth }),
    allow: config.allow,
  };
}

/**
 * Loads the config file the allowlist advertises for `targetId`, using the exact
 * path the directory scan found (so `.yaml` and `.yml` targets both load). An
 * unknown id is an error naming the known targets, never a silent fallback.
 */
export function loadConfig(targetId: string = defaultTargetId()): TargetConfig {
  const root = workspaceRoot();
  const files = targetFiles(root);
  const path = files.get(targetId);
  if (path === undefined) {
    const known = [...files.keys()];
    throw new Error(`unknown target: ${targetId} (known: ${known.join(", ") || "none"})`);
  }
  const source = `config/${basename(path)}`;
  const config = parseTargetConfig(readFileSync(path, "utf8"), { root, source });
  if (config.id !== targetId) {
    throw new Error(`${source} declares id "${config.id}"; the file name is the target id`);
  }
  return config;
}
