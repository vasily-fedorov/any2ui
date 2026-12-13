import type { ApiProfile, CompiledProcessArtifact } from "@a2ui/shared-protocol";
import { readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseTargetConfig, targetFiles, workspaceRoot } from "../config";
import type { TargetConfig } from "../config";
import type { GatewayConfig } from "../llm/gateway";
import { DEFAULT_LLM_BASE_URL } from "../llm/gateway";
import { classifyOperations } from "../openapi/classify";
import { parseOperations } from "../openapi/parser";
import type { OperationDescriptor } from "../openapi/parser";
import { loadProfile } from "../profile/load";
import { runtimeFetch, runtimeProcess } from "../runtime";
import { artifactPath, hashProse, serializeArtifact } from "./artifacts";
import { COMPILE_PROMPT_VERSION, compileProcess } from "./compile";
import type { CompileOperation } from "./compile";

/**
 * `processes:compile` — the only place prose meets a model (spec §1.7, §9.2).
 *
 * The output is a committed artefact; `loadTarget` reads it and never calls this.
 * That split is why `/api/chat` latency cannot depend on a compile. The gateway
 * is contacted with `temperature: 0` and `response_format: json_object`, so a
 * re-run against unchanged prose is also a cache hit inside `compileProcess`.
 */

export const USAGE = [
  "usage: processes:compile compile [--target <id>|all] [--model <id>] [--base-url <url>]",
  "",
  "  compile   reads each target's processPaths, compiles the prose into a",
  "            ProcessSpec via the gateway, and writes processes/<id>.compiled.json.",
  "            --target defaults to all; --model defaults to the target's plan model.",
].join("\n");

export interface CliOptions {
  target: string;
  model?: string;
  baseUrl?: string;
}

/**
 * The CLI-only host globals, declared here rather than widened into
 * `src/runtime.ts`: `argv`, `exit`, `stdout` and `stderr` exist to bind a command
 * line, and the server program must not be able to reach them. This mirrors how
 * `src/main.ts` declares `Bun.serve` for the one file that binds a port.
 */
interface CliProcess {
  readonly argv: string[];
  readonly env: Record<string, string | undefined>;
  exit(code?: number): never;
  readonly stdout: { write(chunk: string): boolean };
  readonly stderr: { write(chunk: string): boolean };
}

declare const process: CliProcess;

const FLAGS = new Set(["target", "model", "base-url"]);

export function parseArgs(argv: string[]): CliOptions {
  const [command, ...rest] = argv;
  if (command !== "compile") throw new Error(USAGE);

  const flags = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 1) {
    const key = rest[index];
    if (key === undefined || !key.startsWith("--")) {
      throw new Error(`malformed argument "${key ?? ""}"; flags start with --`);
    }
    const name = key.slice(2);
    if (!FLAGS.has(name)) throw new Error(`unknown flag --${name}\n${USAGE}`);
    const value = rest[index + 1];
    if (value === undefined) throw new Error(`flag --${name} takes one value`);
    flags.set(name, value);
    index += 1;
  }
  return {
    target: flags.get("target") ?? "all",
    ...(flags.get("model") === undefined ? {} : { model: flags.get("model") as string }),
    ...(flags.get("base-url") === undefined ? {} : { baseUrl: flags.get("base-url") as string }),
  };
}

export interface CompletionUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

interface ChatResponse {
  choices?: Array<{ message?: { content?: string | null } | null } | null> | null;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}

interface LlmHttpError extends Error {
  status?: number;
}

function isJsonModeRejection(status: number | undefined, detail: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /response_?format|json_object|json mode/i.test(detail);
}

/** The gateway config from the environment, with the CLI's flags on top. */
export function gatewayConfig(options: { model: string; baseUrl?: string }): GatewayConfig {
  const env = runtimeProcess.env;
  const configured = options.baseUrl ?? env["LLM_BASE_URL"];
  const baseUrl =
    configured === undefined || configured.length === 0 ? DEFAULT_LLM_BASE_URL : configured;
  return { baseUrl, apiKey: env["OPENAI_API_KEY"] ?? "", model: options.model };
}

/**
 * A minimal OpenAI-compatible JSON completion over the runtime fetch seam.
 *
 * The orchestrator's `ai`-SDK adapter streams tool calls; a compile is one
 * non-streamed JSON answer, so it gets its own small client rather than a second
 * meaning for `LlmStream`. A gateway that rejects `response_format` gets exactly
 * one plain retry, matching the profiler's documented handling; any other status
 * surfaces immediately instead of burning a second doomed request.
 */
export function createGatewayComplete(cfg: GatewayConfig): {
  complete: (request: { system: string; user: string }) => Promise<string>;
  usage: () => CompletionUsage;
} {
  const usage: CompletionUsage = { requests: 0, inputTokens: 0, outputTokens: 0 };
  const endpoint = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  const send = async (
    request: { system: string; user: string },
    jsonMode: boolean,
  ): Promise<string> => {
    usage.requests += 1;
    const body: Record<string, unknown> = {
      model: cfg.model,
      temperature: 0,
      messages: [
        { role: "system", content: request.system },
        { role: "user", content: request.user },
      ],
    };
    if (jsonMode) body["response_format"] = { type: "json_object" };

    const response = await runtimeFetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.status < 200 || response.status >= 300) {
      const detail = (await response.text()).slice(0, 300);
      const error = new Error(`llm ${response.status}: ${detail}`) as LlmHttpError;
      error.status = response.status;
      throw error;
    }
    const payload = JSON.parse(await response.text()) as ChatResponse;
    usage.inputTokens += payload.usage?.prompt_tokens ?? 0;
    usage.outputTokens += payload.usage?.completion_tokens ?? 0;
    return payload.choices?.[0]?.message?.content ?? "";
  };

  return {
    usage: () => ({ ...usage }),
    complete: async (request) => {
      try {
        return await send(request, true);
      } catch (error) {
        const httpError = error as LlmHttpError;
        if (isJsonModeRejection(httpError.status, httpError.message)) {
          return await send(request, false);
        }
        throw error;
      }
    },
  };
}

/**
 * The classified operations the compiler may name: exactly what the tools expose.
 *
 * A compiler allowed to name an operation `classifyOperations` hides would emit a
 * step that can never be completed, so the CLI derives the list from the same
 * bucketing `loadTarget` uses rather than from the raw spec.
 */
async function operationsFor(config: TargetConfig): Promise<OperationDescriptor[]> {
  const text = await readSpec(config);
  const operations = parseOperations(text, config.baseUrl);
  const profile: ApiProfile | undefined = loadProfile(config.profilePath, {
    specOperationIds: operations.map((operation) => operation.id),
    log: () => undefined,
  });
  return classifyOperations(operations, profile, config.allow).business;
}

/**
 * The spec snapshot, or the target's live document when the snapshot is absent.
 *
 * `orders` points at `specs/orders.json`, which Task 17 generates from the running
 * mock. Compiling prose needs only the classified operations, so a missing
 * snapshot falls back to `<baseUrl>/openapi.json` instead of making this task
 * commit a spec that belongs to another one.
 */
async function readSpec(config: TargetConfig): Promise<string> {
  try {
    return readFileSync(config.openapiPath, "utf8");
  } catch {
    const url = `${config.baseUrl.replace(/\/+$/, "")}/openapi.json`;
    const response = await runtimeFetch(url, { method: "GET" });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`failed to fetch ${url}: HTTP ${response.status}`);
    }
    return response.text();
  }
}

async function compileTarget(
  config: TargetConfig,
  root: string,
  model: string,
  processesDir: string,
  complete: (request: { system: string; user: string }) => Promise<string>,
): Promise<{ path: string; warnings: number; operations: number }> {
  if (config.processPaths.length === 0) {
    throw new Error(
      `${config.id}: config declares no processes; add a processes/ entry or drop it from the run`,
    );
  }
  if (config.processPaths.length > 1) {
    // The artefact holds one spec per target, so a second prose file would be
    // silently ignored by anything reading processes/<id>.compiled.json.
    throw new Error(
      `${config.id}: ${config.processPaths.length} prose files declared, but ` +
        "processes/<id>.compiled.json holds one spec; split the targets",
    );
  }
  const prosePath = config.processPaths[0]!;
  const prose = readFileSync(prosePath, "utf8");
  const operations: CompileOperation[] = (await operationsFor(config)).map((operation) => ({
    id: operation.id,
    method: operation.method,
    path: operation.path,
    summary: operation.summary,
  }));

  const spec = await compileProcess({ id: config.id, prose, operations, complete, model });

  const artifact: CompiledProcessArtifact = {
    version: 1,
    processId: config.id,
    prosePath: relative(root, prosePath).split("\\").join("/"),
    proseHash: hashProse(prose),
    promptVersion: COMPILE_PROMPT_VERSION,
    model,
    compiledAt: new Date().toISOString(),
    spec,
  };
  const path = artifactPath(processesDir, config.id);
  writeFileSync(path, serializeArtifact(artifact), "utf8");
  return { path, warnings: spec.warnings.length, operations: operations.length };
}

export interface MainOptions {
  root?: string;
  /** Overrides `<root>/processes`; a test redirects the write without copying configs. */
  processesDir?: string;
  log?: (line: string) => void;
  /** Injection point for a test; defaults to the gateway client. */
  complete?: (request: { system: string; user: string }) => Promise<string>;
  usage?: () => CompletionUsage;
}

/** Runs `compile`; an unreadable prose or a refused gateway exits 1, never swallowed. */
export async function main(argv: string[], options: MainOptions = {}): Promise<number> {
  const parsed = parseArgs(argv);
  const root = options.root ?? workspaceRoot();
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const processesDir = options.processesDir ?? join(root, "processes");
  const files = targetFiles(root);

  let targets: string[];
  if (parsed.target === "all") {
    targets = [...files.keys()];
  } else {
    if (!files.has(parsed.target)) {
      throw new Error(`unknown target: ${parsed.target} (known: ${[...files.keys()].join(", ")})`);
    }
    targets = [parsed.target];
  }
  if (targets.length === 0) throw new Error(`no targets in ${root}/config`);

  for (const targetId of targets) {
    // Parsed through the same `targetFiles` scan and validator `loadConfig` uses,
    // but anchored at this run's `root`: an `--out`-style override must not read
    // a config from a different tree than the one it writes artefacts into.
    const configPath = files.get(targetId);
    if (configPath === undefined) throw new Error(`unknown target: ${targetId}`);
    const config = parseTargetConfig(readFileSync(configPath, "utf8"), {
      root,
      source: configPath,
    });
    const model = parsed.model ?? config.models.plan;
    const client =
      options.complete === undefined
        ? createGatewayComplete(
            gatewayConfig({
              model,
              ...(parsed.baseUrl === undefined ? {} : { baseUrl: parsed.baseUrl }),
            }),
          )
        : undefined;
    const result = await compileTarget(
      config,
      root,
      model,
      processesDir,
      options.complete ?? client!.complete,
    );
    log(`${result.path}: ${result.operations} allowed operation(s), ${result.warnings} warning(s), model=${model}`);
    const usage = options.usage?.() ?? client?.usage();
    if (usage !== undefined) {
      log(`  requests=${usage.requests} input=${usage.inputTokens} output=${usage.outputTokens}`);
    }
  }
  return 0;
}

if (process.argv[1]?.endsWith("cli.ts") === true) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      process.stderr.write(`${(error as Error).message}\n`);
      process.exit(1);
    });
}
