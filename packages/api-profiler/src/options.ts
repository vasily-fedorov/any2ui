import { GENERATED_SUFFIX } from "./artifacts";
import { runtimeProcess } from "./runtime";
import { anchorAt } from "./workspace-root";

const COMMANDS = ["profile", "merge", "check"] as const;
export type Command = (typeof COMMANDS)[number];

export interface CliOptions {
  command: Command;
  spec: string;
  target: string;
  generatedPath: string;
  finalPath: string;
  overridesPath: string;
  model: string;
  baseUrl: string;
  force: boolean;
}

const DEFAULTS = {
  model: "deepseek-flash",
  baseUrl: "http://localhost:4000/v1",
} as const;

export const USAGE = [
  "usage: api-profiler <profile|merge|check> --target <id> [flags]",
  "",
  "  profile  --spec <path|url> [--generated <file>] [--force] [--model <id>] [--base-url <url>]",
  "           runs pass 1 + pass 2 as two artifacts, <target>.generated.json and",
  "           <target>.discriminated.json; each pass is reused independently when its",
  "           key matches, so a stale pass 2 is regenerated without re-buying pass 1",
  "           (--force regenerates both).",
  "  merge    [--generated <file>] [--overrides <file>] [--out <file>]",
  "           merges both artifacts (plus overrides when present) into <target>.json.",
  "  check    [--out <file>] validates <target>.json against the spec, throwing on violations.",
].join("\n");

export function parseArgs(argv: string[], root: string | undefined): CliOptions {
  const [command, ...rest] = argv;
  if (command === undefined || !(COMMANDS as readonly string[]).includes(command)) {
    throw new Error(USAGE);
  }

  const flags = new Map<string, string>();
  let force = false;
  for (let index = 0; index < rest.length; index += 1) {
    const key = rest[index];
    if (key === undefined || !key.startsWith("--")) {
      throw new Error(`malformed argument "${key ?? ""}"; flags start with --`);
    }
    const name = key.slice(2);
    if (name === "force") {
      force = true;
      continue;
    }
    const value = rest[index + 1];
    if (value === undefined) throw new Error(`flag --${name} takes one value`);
    flags.set(name, value);
    index += 1;
  }

  const target = flags.get("target");
  if (target === undefined || target.length === 0) throw new Error("missing required flag --target");

  const env = runtimeProcess.env;
  const anchored = (path: string): string => (root === undefined ? path : anchorAt(root, path));
  // Only defaults are anchored at the workspace root. An explicit --spec, --out,
  // --generated or --overrides means what it says and resolves against the
  // caller's cwd, which is what anchorAt's own contract promises.
  return {
    command: command as Command,
    spec: flags.get("spec") ?? anchored(`specs/${target}.yaml`),
    target,
    generatedPath:
      flags.get("generated") ??
      (command === "profile" ? flags.get("out") : undefined) ??
      anchored(`profiles/${target}${GENERATED_SUFFIX}`),
    finalPath: flags.get("out") ?? anchored(`profiles/${target}.json`),
    overridesPath: flags.get("overrides") ?? anchored(`profiles/${target}.overrides.json`),
    model: flags.get("model") ?? env["A2UI_LLM_MODEL"] ?? DEFAULTS.model,
    baseUrl: flags.get("base-url") ?? env["OPENAI_BASE_URL"] ?? DEFAULTS.baseUrl,
    force,
  };
}
