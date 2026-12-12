import { ApiProfileSchema } from "@a2ui/shared-protocol";
import type { ApiProfile, OperationProfile } from "@a2ui/shared-protocol";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DiscriminatedProfileSchema,
  GENERATED_SUFFIX,
  ProfileOverridesSchema,
  canReuse,
  discriminatedPathFor,
} from "./artifacts";
import type { CacheKey, DiscriminatedProfile, ProfileOverrides } from "./artifacts";
import { GeneratedProfileSchema } from "./generated-profile";
import type { GeneratedProfile } from "./generated-profile";
import { profileViolations } from "./invariants";
import { createOpenAiLlm } from "./llm";
import type { Llm } from "./llm";
import { loadSpecText } from "./load-spec";
import { mergeProfile } from "./merge";
import { parseSpec } from "./parse-spec";
import type { OperationInput } from "./parse-spec";
import { PASS1_PROMPT_VERSION, pass1 } from "./pass1-cartography";
import { PASS2_PROMPT_VERSION, pass2 } from "./pass2-discriminate";
import { runtimeProcess } from "./runtime";
import { anchorAt, findWorkspaceRoot } from "./workspace-root";

const COMMANDS = ["profile", "merge", "check"] as const;
type Command = (typeof COMMANDS)[number];

interface CliOptions {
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

const USAGE = [
  "usage: api-profiler <profile|merge|check> --target <id> [flags]",
  "",
  "  profile  --spec <path|url> [--generated <file>] [--force] [--model <id>] [--base-url <url>]",
  "           runs pass 1 + pass 2 as two artifacts, <target>.generated.json and",
  "           <target>.discriminated.json; reuses either when specHash/promptVersion/model",
  "           match (--force regenerates both).",
  "  merge    [--generated <file>] [--overrides <file>] [--out <file>]",
  "           merges both artifacts (plus overrides when present) into <target>.json.",
  "  check    [--out <file>] validates <target>.json against the spec, throwing on violations.",
].join("\n");

function parseArgs(argv: string[], root: string | undefined): CliOptions {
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
  // `--out` means "the file this command writes or reads": the generated
  // artifact for `profile`, the merged profile for `merge` and `check`. The
  // discriminated path is always derived, so the two artifacts of one run can
  // never collide.
  return {
    command: command as Command,
    spec: flags.get("spec") ?? anchored(`specs/${target}.yaml`),
    target,
    generatedPath: anchored(
      flags.get("generated") ??
        (command === "profile" ? flags.get("out") : undefined) ??
        `profiles/${target}${GENERATED_SUFFIX}`,
    ),
    finalPath: anchored(flags.get("out") ?? `profiles/${target}.json`),
    overridesPath: anchored(flags.get("overrides") ?? `profiles/${target}.overrides.json`),
    model: flags.get("model") ?? env["A2UI_LLM_MODEL"] ?? DEFAULTS.model,
    baseUrl: flags.get("base-url") ?? env["OPENAI_BASE_URL"] ?? DEFAULTS.baseUrl,
    force,
  };
}

/**
 * A missing artifact is `undefined` (the caller says "no artifact on disk"); one
 * that exists but does not validate throws, naming `--force` where it applies,
 * because silently regenerating over a corrupt file destroys the only record of
 * what was there.
 */
async function readArtifact<T>(
  path: string,
  parse: (value: unknown) => T,
  label: string,
  hint = "",
): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return undefined;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} ${path} is not valid JSON: ${(error as Error).message}${hint}`);
  }
  try {
    return parse(json);
  } catch (error) {
    throw new Error(
      `${label} ${path} failed validation: ${(error as Error).message.slice(0, 200)}${hint}`,
    );
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

const USEFULNESS = ["core", "common", "rare", "noise"] as const;
type Usefulness = (typeof USEFULNESS)[number];

function countUsefulness(operations: Record<string, OperationProfile>): Record<Usefulness, number> {
  const counts: Record<Usefulness, number> = { core: 0, common: 0, rare: 0, noise: 0 };
  for (const operation of Object.values(operations)) counts[operation.usefulness] += 1;
  return counts;
}

function summaryLines(profile: ApiProfile, specIds: readonly string[]): string[] {
  const usefulness = countUsefulness(profile.operations);
  const all = Object.values(profile.operations);
  return [
    `operations: ${all.length} (spec ${specIds.length})`,
    `groups: ${profile.groups.length}`,
    `usefulness: core=${usefulness.core} common=${usefulness.common} ` +
      `rare=${usefulness.rare} noise=${usefulness.noise}`,
    `adminOnly: ${all.filter((op) => op.adminOnly).length}, ` +
      `hidden: ${all.filter((op) => op.hidden === true).length}, ` +
      `manual: ${all.filter((op) => op.manual === true).length}`,
  ];
}

const generatedParser = (value: unknown): GeneratedProfile => GeneratedProfileSchema.parse(value);
const discriminatedParser = (value: unknown): DiscriminatedProfile =>
  DiscriminatedProfileSchema.parse(value);

/** Why a pass is running rather than reusing: `--force`, or the key mismatch. */
function describeWhy(decision: ReturnType<typeof canReuse>, force: boolean): string {
  if (force || decision.reuse) return "--force";
  return decision.reason;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return [...left].sort().join("\n") === [...right].sort().join("\n");
}

function buildGenerated(
  options: CliOptions,
  spec: { info: { title: string; version: string }; servers: Array<{ url: string }> },
  specHash: string,
  result: Awaited<ReturnType<typeof pass1>>,
): GeneratedProfile {
  return {
    version: 1,
    targetId: options.target,
    specHash,
    promptVersion: PASS1_PROMPT_VERSION,
    model: options.model,
    generatedAt: new Date().toISOString(),
    openapi: {
      title: spec.info.title,
      version: spec.info.version,
      serverUrl: spec.servers[0]?.url ?? null,
    },
    groups: result.groups,
    operations: result.operations,
  };
}

/**
 * One `profile` run; pass 1 and pass 2 consult their own artifact. Reuse is per
 * pass because they are separate calls with separate prompt versions: a pass-2
 * prompt bump must not re-buy the expensive pass-1 call.
 */
async function runProfile(options: CliOptions): Promise<number> {
  const startedAt = Date.now();
  const source = await loadSpecText(options.spec);
  const { spec, operations, specHash } = parseSpec(source);
  runtimeProcess.stdout.write(
    `spec: ${options.spec} -> "${spec.info.title}" ${spec.openapi}, ` +
      `${operations.length} operations, hash ${specHash.slice(0, 12)}\n`,
  );

  const discriminatedPath = discriminatedPathFor(options.generatedPath);
  const pass1Key: CacheKey = {
    targetId: options.target,
    specHash,
    model: options.model,
    promptVersion: PASS1_PROMPT_VERSION,
  };
  const pass2Key: CacheKey = { ...pass1Key, promptVersion: PASS2_PROMPT_VERSION };

  const storedGenerated = options.force
    ? undefined
    : await readArtifact(
        options.generatedPath,
        generatedParser,
        "generated profile",
        "; re-run with --force to regenerate",
      );
  const storedDiscriminated = options.force
    ? undefined
    : await readArtifact(
        discriminatedPath,
        discriminatedParser,
        "discriminated profile",
        "; re-run with --force to regenerate",
      );

  const pass1Decision = canReuse(storedGenerated, pass1Key, "generated profile");
  const pass2Decision = canReuse(storedDiscriminated, pass2Key, "discriminated profile");
  const needsLlm = !pass1Decision.reuse || !pass2Decision.reuse;
  const apiKey = runtimeProcess.env["OPENAI_API_KEY"];
  if (needsLlm && (apiKey === undefined || apiKey.length === 0)) {
    throw new Error("OPENAI_API_KEY is not set; profiling needs the LLM gateway");
  }
  const llm = createOpenAiLlm({
    baseUrl: options.baseUrl,
    apiKey: apiKey ?? "",
    model: options.model,
  });

  const lines: string[] = [];
  const specIds = operations.map((op) => op.id);

  let generated: GeneratedProfile;
  if (storedGenerated !== undefined && pass1Decision.reuse) {
    if (sameIds(Object.keys(storedGenerated.operations), specIds)) {
      generated = storedGenerated;
      lines.push(`pass1: reused ${options.generatedPath} (key matches)`);
    } else {
      lines.push(`pass1: regenerated (ids in ${options.generatedPath} do not match the spec)`);
      generated = buildGenerated(options, spec, specHash, await pass1(operations, llm));
    }
  } else {
    lines.push(`pass1: generated (${describeWhy(pass1Decision, options.force)})`);
    generated = buildGenerated(options, spec, specHash, await pass1(operations, llm));
  }

  let discriminated: DiscriminatedProfile;
  const generatedIdList = Object.keys(generated.operations);
  if (storedDiscriminated !== undefined && pass2Decision.reuse) {
    if (sameIds(Object.keys(storedDiscriminated.operations), generatedIdList)) {
      discriminated = storedDiscriminated;
      lines.push(`pass2: reused ${discriminatedPath} (key matches)`);
    } else {
      lines.push(`pass2: regenerated (ids in ${discriminatedPath} do not match pass 1)`);
      discriminated = await runPass2(options, generated, operations, llm);
    }
  } else {
    lines.push(`pass2: generated (${describeWhy(pass2Decision, options.force)})`);
    discriminated = await runPass2(options, generated, operations, llm);
  }

  const violations = profileViolations(
    mergeProfile({ generated, discriminated: discriminated.operations, operations }),
    specIds,
  );
  if (violations.length > 0) {
    throw new Error(`profile invariants violated:\n${violations.join("\n")}`);
  }

  if (generated !== storedGenerated) await writeJson(options.generatedPath, generated);
  if (discriminated !== storedDiscriminated) await writeJson(discriminatedPath, discriminated);

  const usage = llm.usage?.();
  const artefacts = [
    generated === storedGenerated ? `${options.generatedPath} (unchanged)` : options.generatedPath,
    discriminated === storedDiscriminated ? `${discriminatedPath} (unchanged)` : discriminatedPath,
  ];
  lines.push(`artifacts: ${artefacts.join(", ")}`);
  lines.push(
    `operations: ${Object.keys(generated.operations).length}, groups: ${generated.groups.length}`,
  );
  lines.push("invariants: ok");
  lines.push(`elapsed: ${((Date.now() - startedAt) / 1000).toFixed(2)}s`);
  if (usage !== undefined) {
    lines.push(
      `tokens: input=${usage.inputTokens} output=${usage.outputTokens} ` +
        `total=${usage.totalTokens} requests=${usage.requests}`,
    );
  }
  lines.push(`next: api-profiler merge --target ${options.target}`);
  runtimeProcess.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runPass2(
  options: CliOptions,
  generated: GeneratedProfile,
  operations: OperationInput[],
  llm: Llm,
): Promise<DiscriminatedProfile> {
  const entries = await pass2(generated.operations, llm, operations);
  return {
    version: 1,
    targetId: options.target,
    specHash: generated.specHash,
    promptVersion: PASS2_PROMPT_VERSION,
    model: options.model,
    generatedAt: new Date().toISOString(),
    operations: entries,
  };
}

async function runMerge(options: CliOptions): Promise<number> {
  const generated = await readArtifact(
    options.generatedPath,
    generatedParser,
    "generated profile",
  );
  if (generated === undefined) {
    throw new Error(`merge: ${options.generatedPath} not found; run profile first`);
  }
  const discriminatedPath = discriminatedPathFor(options.generatedPath);
  const discriminated = await readArtifact(
    discriminatedPath,
    discriminatedParser,
    "discriminated profile",
  );
  if (discriminated === undefined) {
    throw new Error(`merge: ${discriminatedPath} not found; run profile first`);
  }
  if (
    discriminated.specHash !== generated.specHash ||
    discriminated.targetId !== generated.targetId
  ) {
    throw new Error(
      "merge: the two artifacts disagree on targetId/specHash; re-run profile to regenerate both",
    );
  }

  const overrides = await readArtifact(
    options.overridesPath,
    (value) => ProfileOverridesSchema.parse(value) as ProfileOverrides,
    "overrides file",
  );

  const source = await loadSpecText(options.spec);
  const { operations, specHash } = parseSpec(source);
  if (specHash !== generated.specHash) {
    runtimeProcess.stdout.write(
      `warning: ${options.spec} hash ${specHash.slice(0, 12)} != artifact ` +
        `${generated.specHash.slice(0, 12)}; the profile is stale, re-run profile\n`,
    );
  }

  const profile = mergeProfile(
    { generated, discriminated: discriminated.operations, operations },
    overrides ?? {},
  );
  const specIds = operations.map((op) => op.id);
  const violations = profileViolations(profile, specIds);
  if (violations.length > 0) {
    throw new Error(`profile is not runnable:\n${violations.join("\n")}`);
  }

  await writeJson(options.finalPath, profile);
  const lines = [
    `wrote ${options.finalPath}`,
    ...summaryLines(profile, specIds),
    "invariants: ok",
    overrides === undefined
      ? `overrides: none (${options.overridesPath} absent)`
      : `overrides: applied from ${options.overridesPath}`,
  ];
  runtimeProcess.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runCheck(options: CliOptions): Promise<number> {
  const profile = await readArtifact(
    options.finalPath,
    (value) => ApiProfileSchema.parse(value),
    "profile",
  );
  if (profile === undefined) {
    throw new Error(`check: ${options.finalPath} not found; run merge first`);
  }

  const source = await loadSpecText(options.spec);
  const { operations } = parseSpec(source);
  const specIds = operations.map((op) => op.id);
  const violations = profileViolations(profile, specIds);
  if (violations.length > 0) {
    throw new Error(`profile is not runnable:\n${violations.join("\n")}`);
  }
  runtimeProcess.stdout.write(
    [`checked ${options.finalPath}`, ...summaryLines(profile, specIds), "invariants: ok"].join("\n") +
      "\n",
  );
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const root = await findWorkspaceRoot(runtimeProcess.cwd());
  const options = parseArgs(argv, root);
  if (options.command === "profile") return runProfile(options);
  if (options.command === "merge") return runMerge(options);
  return runCheck(options);
}

try {
  const code = await main(runtimeProcess.argv.slice(2));
  runtimeProcess.exit(code);
} catch (error) {
  runtimeProcess.stderr.write(`${(error as Error).message}\n`);
  runtimeProcess.exit(1);
}
