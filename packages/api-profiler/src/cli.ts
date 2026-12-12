import { ApiProfileSchema, checkProfileInvariants } from "@a2ui/shared-protocol";
import type { ApiGroup, ApiProfile, OperationProfile } from "@a2ui/shared-protocol";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { GeneratedProfile } from "./generated-profile";
import { createOpenAiLlm } from "./llm";
import { loadSpecText } from "./load-spec";
import { parseSpec } from "./parse-spec";
import type { OperationInput } from "./parse-spec";
import { PASS1_PROMPT_VERSION, pass1 } from "./pass1-cartography";
import type { Pass1Operations } from "./pass1-cartography";
import { runtimeProcess } from "./runtime";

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

/**
 * `checkProfileInvariants` is typed against the final profile but reads only
 * ids and groups. This view supplies pass-2 placeholders so the CLI reuses the
 * shared gate instead of re-implementing its rules. It is validated through
 * `ApiProfileSchema.parse` so a shared-contract change (a new required field, a
 * stricter `when`) fails here instead of silently desynchronising; the view
 * never reaches disk, and `<pass2>` is an intentional visible placeholder since
 * the schema demands a non-empty `when` that pass 1 has no real value for.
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
    if (input === undefined) throw new Error(`invariant view: unknown operation ${id}`);
    const operation: OperationProfile = {
      id,
      method: input.method,
      path: input.path,
      usefulness: partial.usefulness ?? "rare",
      effect: partial.effect ?? "read",
      adminOnly: partial.adminOnly ?? false,
      requires: partial.requires ?? [],
      when: partial.when ?? "<pass2>",
      not: partial.not ?? "",
      aliases: partial.aliases ?? [],
      intents: partial.intents ?? [],
    };
    if (partial.notes !== undefined) operation.notes = partial.notes;
    operations[id] = operation;
  }
  return ApiProfileSchema.parse({ version: 1, ...envelope, groups: result.groups, operations });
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
