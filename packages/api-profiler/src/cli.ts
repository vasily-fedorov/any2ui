import { ApiProfileSchema } from "@a2ui/shared-protocol";
import type { ApiProfile, OperationProfile } from "@a2ui/shared-protocol";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DiscriminatedProfileSchema,
  ProfileOverridesSchema,
  canReuse,
  canReusePass2,
  discriminatedPathFor,
  hashOperations,
  pass2ProvenanceGaps,
} from "./artifacts";
import type { CacheKey, DiscriminatedProfile, Pass2Key, ProfileOverrides } from "./artifacts";
import { GeneratedProfileSchema } from "./generated-profile";
import type { GeneratedProfile } from "./generated-profile";
import { assertRunnable } from "./invariants";
import { createOpenAiLlm } from "./llm";
import type { Llm } from "./llm";
import { loadSpecText } from "./load-spec";
import { mergeProfile } from "./merge";
import { parseSpec } from "./parse-spec";
import type { OperationInput } from "./parse-spec";
import { PASS1_PROMPT_VERSION, pass1 } from "./pass1-cartography";
import { PASS2_PROMPT_VERSION, pass2 } from "./pass2-discriminate";
import { runtimeProcess } from "./runtime";
import { parseArgs } from "./options";
import type { CliOptions } from "./options";
import { findWorkspaceRoot } from "./workspace-root";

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
 * prompt bump (or a changed pass-1 input) must not re-buy the expensive pass-1
 * call.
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
  let llm: Llm | undefined;
  // Built on the first call that actually needs the gateway: a fully reused run
  // must work without `OPENAI_API_KEY`, and a pass-2-only regeneration must not
  // be blocked by anything pass 1 needs.
  const gateway = (): Llm => {
    if (llm !== undefined) return llm;
    const apiKey = runtimeProcess.env["OPENAI_API_KEY"];
    if (apiKey === undefined || apiKey.length === 0) {
      throw new Error("OPENAI_API_KEY is not set; profiling needs the LLM gateway");
    }
    llm = createOpenAiLlm({ baseUrl: options.baseUrl, apiKey, model: options.model });
    return llm;
  };

  const lines: string[] = [];
  const specIds = operations.map((op) => op.id);

  let generated: GeneratedProfile;
  if (storedGenerated !== undefined && pass1Decision.reuse) {
    if (sameIds(Object.keys(storedGenerated.operations), specIds)) {
      generated = storedGenerated;
      lines.push(`pass1: reused ${options.generatedPath} (key matches)`);
    } else {
      lines.push(`pass1: regenerated (ids in ${options.generatedPath} do not match the spec)`);
      generated = buildGenerated(options, spec, specHash, await pass1(operations, gateway()));
    }
  } else {
    lines.push(`pass1: generated (${describeWhy(pass1Decision, options.force)})`);
    generated = buildGenerated(options, spec, specHash, await pass1(operations, gateway()));
  }

  // Pass 2's key now includes the pass-1 provenance of the artifact it will
  // actually be merged with (`generated`, which may just have been rebuilt).
  const pass2Key: Pass2Key = {
    targetId: options.target,
    specHash: generated.specHash,
    model: options.model,
    promptVersion: PASS2_PROMPT_VERSION,
    pass1PromptVersion: generated.promptVersion,
    pass1SpecHash: generated.specHash,
    pass1OperationsHash: hashOperations(generated.operations),
  };
  const pass2Decision = canReusePass2(storedDiscriminated, pass2Key, "discriminated profile");

  let discriminated: DiscriminatedProfile;
  const generatedIdList = Object.keys(generated.operations);
  if (storedDiscriminated !== undefined && pass2Decision.reuse) {
    if (sameIds(Object.keys(storedDiscriminated.operations), generatedIdList)) {
      discriminated = storedDiscriminated;
      lines.push(`pass2: reused ${discriminatedPath} (key matches)`);
    } else {
      lines.push(`pass2: regenerated (ids in ${discriminatedPath} do not match pass 1)`);
      discriminated = await runPass2(options, generated, operations, gateway());
    }
  } else {
    lines.push(`pass2: generated (${describeWhy(pass2Decision, options.force)})`);
    discriminated = await runPass2(options, generated, operations, gateway());
  }

  assertRunnable(
    mergeProfile({ generated, discriminated: discriminated.operations, operations }),
    specIds,
  );

  if (generated !== storedGenerated) await writeJson(options.generatedPath, generated);
  if (discriminated !== storedDiscriminated) await writeJson(discriminatedPath, discriminated);

  const usage = llm?.usage?.() ?? {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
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
  lines.push(
    `tokens: input=${usage.inputTokens} output=${usage.outputTokens} ` +
      `total=${usage.totalTokens} requests=${usage.requests}`,
  );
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
    pass1PromptVersion: generated.promptVersion,
    pass1SpecHash: generated.specHash,
    pass1OperationsHash: hashOperations(generated.operations),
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
  const provenanceGaps = pass2ProvenanceGaps(generated, discriminated);
  if (provenanceGaps.length > 0) {
    throw new Error(
      `merge: the discriminated artifact was not derived from this generated artifact ` +
        `(${provenanceGaps.join("; ")}); re-run profile`,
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
  assertRunnable(profile, specIds);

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
  const { operations, specHash } = parseSpec(source);
  const specIds = operations.map((op) => op.id);
  // The artifact's own prompt version is informational here, but its specHash is
  // not: a profile built from an older spec can still be internally consistent
  // and pass every invariant. `check` is a report, so this is a warning.
  const warnings: string[] = [];
  if (specHash !== profile.specHash) {
    warnings.push(
      `warning: profile specHash ${profile.specHash.slice(0, 12)} != current spec ` +
        `${specHash.slice(0, 12)}; re-run profile and merge`,
    );
  }
  assertRunnable(profile, specIds);
  runtimeProcess.stdout.write(
    [
      `checked ${options.finalPath}`,
      ...summaryLines(profile, specIds),
      "invariants: ok",
      ...warnings,
    ].join("\n") + "\n",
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
