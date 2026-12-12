import { checkProfileInvariants } from "@a2ui/shared-protocol";
import type { ApiGroup, ApiProfile, OperationProfile } from "@a2ui/shared-protocol";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createOpenAiLlm } from "./llm";
import { parseSpec } from "./parse-spec";
import type { OperationInput } from "./parse-spec";
import { PASS1_PROMPT_VERSION, pass1 } from "./pass1-cartography";
import type { Pass1Operations } from "./pass1-cartography";
import { bunRuntime, runtimeFetch, runtimeProcess } from "./runtime";

/**
 * The generator artifact. Deliberately not an `ApiProfile`: `when`/`not` belong
 * to pass 2, so emitting them here (even empty) would be fabricated data. The
 * invariant gate below reuses the shared checker through a view type.
 */
export interface GeneratedProfile {
  version: 1;
  targetId: string;
  specHash: string;
  promptVersion: string;
  model: string;
  generatedAt: string;
  openapi: { title: string; version: string; serverUrl: string | null };
  groups: ApiGroup[];
  operations: Pass1Operations;
}

interface CliOptions {
  spec: string;
  target: string;
  out: string;
  model: string;
  baseUrl: string;
}

const DEFAULTS = {
  model: "deepseek-flash",
  baseUrl: "http://localhost:4000/v1",
} as const;

function parseArgs(argv: string[]): CliOptions {
  const [command, ...rest] = argv;
  if (command !== "profile") {
    throw new Error(
      "usage: api-profiler profile --spec <path|url> --target <id> " +
        "[--out <file>] [--model <id>] [--base-url <url>]",
    );
  }

  const flags = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index];
    const value = rest[index + 1];
    if (key === undefined || !key.startsWith("--") || value === undefined) {
      throw new Error(`malformed argument near "${key ?? ""}"; every flag takes one value`);
    }
    flags.set(key.slice(2), value);
  }

  const spec = flags.get("spec");
  const target = flags.get("target");
  if (spec === undefined || spec.length === 0) throw new Error("missing required flag --spec");
  if (target === undefined || target.length === 0) throw new Error("missing required flag --target");

  const env = runtimeProcess.env;
  return {
    spec,
    target,
    out: flags.get("out") ?? `profiles/${target}.generated.json`,
    model: flags.get("model") ?? env["A2UI_LLM_MODEL"] ?? DEFAULTS.model,
    baseUrl: flags.get("base-url") ?? env["OPENAI_BASE_URL"] ?? DEFAULTS.baseUrl,
  };
}

function isUrl(source: string): boolean {
  return source.startsWith("http://") || source.startsWith("https://");
}

/**
 * `--spec` accepts a local path or an http(s) URL: Task 17 profiles a live mock
 * over HTTP, so the CLI cannot be file-only. Failures name the source verbatim.
 */
async function loadSpecText(source: string): Promise<string> {
  if (isUrl(source)) {
    let response;
    try {
      response = await runtimeFetch(source);
    } catch (error) {
      throw new Error(`failed to fetch spec from ${source}: ${(error as Error).message}`);
    }
    if (!response.ok) {
      throw new Error(`failed to fetch spec from ${source}: HTTP ${response.status}`);
    }
    return response.text();
  }

  // `--cwd packages/api-profiler` makes the package the cwd, but `specs/` lives
  // at the workspace root. Try as given, then the root; name both on failure.
  const candidates = [source, `../../${source}`];
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const text = await bunRuntime.file(candidate).text();
      if (candidate !== source) runtimeProcess.stdout.write(`resolved spec path: ${candidate}\n`);
      return text;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `failed to read spec from ${source}: ${(lastError as Error).message} ` +
      `(tried ${candidates.join(", ")})`,
  );
}

/**
 * `checkProfileInvariants` is typed against the final profile but reads only
 * ids and groups. This view supplies pass-2 placeholders so the CLI reuses the
 * shared gate instead of re-implementing its rules; the view never reaches disk
 * and `when: ""` is intentional — pass 1 has no `when` to report.
 */
function invariantView(
  result: { groups: ApiGroup[]; operations: Pass1Operations },
  ops: OperationInput[],
  envelope: Pick<ApiProfile, "targetId" | "specHash" | "promptVersion" | "model" | "generatedAt">,
): ApiProfile {
  const byId = new Map(ops.map((op) => [op.id, op]));
  const operations: Record<string, OperationProfile> = {};
  for (const [id, partial] of Object.entries(result.operations)) {
    const input = byId.get(id);
    const operation: OperationProfile = {
      id,
      method: input?.method ?? "",
      path: input?.path ?? "",
      usefulness: partial.usefulness ?? "rare",
      effect: partial.effect ?? "read",
      adminOnly: partial.adminOnly ?? false,
      requires: partial.requires ?? [],
      when: "",
      not: "",
      aliases: partial.aliases ?? [],
      intents: partial.intents ?? [],
    };
    if (partial.notes !== undefined) operation.notes = partial.notes;
    operations[id] = operation;
  }
  return { version: 1, ...envelope, groups: result.groups, operations };
}

const USEFULNESS = ["core", "common", "rare", "noise"] as const;
type Usefulness = (typeof USEFULNESS)[number];

function countUsefulness(operations: Pass1Operations): Record<Usefulness, number> {
  const counts: Record<Usefulness, number> = { core: 0, common: 0, rare: 0, noise: 0 };
  for (const operation of Object.values(operations)) {
    const key = operation.usefulness;
    if (key !== undefined) counts[key] += 1;
  }
  return counts;
}

async function main(argv: string[]): Promise<number> {
  const options = parseArgs(argv);
  const apiKey = runtimeProcess.env["OPENAI_API_KEY"];
  if (apiKey === undefined || apiKey.length === 0) {
    throw new Error("OPENAI_API_KEY is not set; the profiler needs the LLM gateway");
  }

  const startedAt = Date.now();
  const source = await loadSpecText(options.spec);
  const { spec, operations, specHash } = parseSpec(source);
  runtimeProcess.stdout.write(
    `spec: ${options.spec} -> "${spec.info.title}" ${spec.openapi}, ` +
      `${operations.length} operations, hash ${specHash.slice(0, 12)}\n`,
  );

  const llm = createOpenAiLlm({ baseUrl: options.baseUrl, apiKey, model: options.model });
  const result = await pass1(operations, llm);
  const elapsedSeconds = (Date.now() - startedAt) / 1000;

  const envelope = {
    targetId: options.target,
    specHash,
    promptVersion: PASS1_PROMPT_VERSION,
    model: options.model,
    generatedAt: new Date().toISOString(),
  } as const;

  const generated: GeneratedProfile = {
    version: 1,
    ...envelope,
    openapi: {
      title: spec.info.title,
      version: spec.info.version,
      serverUrl: spec.servers[0]?.url ?? null,
    },
    groups: result.groups,
    operations: result.operations,
  };

  const violations = checkProfileInvariants(
    invariantView(result, operations, envelope),
    operations.map((operation) => operation.id),
  );
  if (violations.length > 0) {
    throw new Error(`profile invariants violated:\n${violations.join("\n")}`);
  }

  await mkdir(dirname(options.out), { recursive: true });
  await writeFile(options.out, `${JSON.stringify(generated, null, 2)}\n`, "utf8");

  const usefulness = countUsefulness(result.operations);
  const usage = llm.usage?.();
  const lines = [
    `wrote ${options.out}`,
    `operations: ${Object.keys(result.operations).length}, groups: ${result.groups.length}`,
    `usefulness: core=${usefulness.core} common=${usefulness.common} ` +
      `rare=${usefulness.rare} noise=${usefulness.noise}`,
    `invariants: ok (${operations.length} ops, exactly one group each)`,
    `elapsed: ${elapsedSeconds.toFixed(1)}s`,
    usage === undefined
      ? "tokens: not reported"
      : `tokens: input=${usage.inputTokens} output=${usage.outputTokens} ` +
        `total=${usage.totalTokens} requests=${usage.requests}`,
  ];
  if (usage !== undefined) {
    lines.push(
      `json-mode rejected: ${String(usage.jsonModeRejected)}; ` +
        `brace extraction: ${String(usage.braceExtractionUsed)}; ` +
        `retry: ${String(usage.retryUsed)}`,
    );
  }
  runtimeProcess.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

try {
  const code = await main(runtimeProcess.argv.slice(2));
  runtimeProcess.exit(code);
} catch (error) {
  runtimeProcess.stderr.write(`${(error as Error).message}\n`);
  runtimeProcess.exit(1);
}
