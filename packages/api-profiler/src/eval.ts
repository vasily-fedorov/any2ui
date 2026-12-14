/**
 * Tool-selection evaluation: does the model pick the operation a user's request
 * asks for?
 *
 * This measures selection only, never execution, so it runs without the target's
 * container. The model is offered the same menu the server offers — names,
 * descriptions and method/path — and answers with one operation name. Everything
 * is data: `runEval` reads a JSONL suite, asks an injected completion function,
 * and returns a report. The CLI at the bottom of this file wires the real
 * gateway; the tests never touch a socket.
 */
import { ApiProfileSchema, checkProfileInvariants } from "@a2ui/shared-protocol";
import type { ApiProfile } from "@a2ui/shared-protocol";
import { parseSpec } from "@a2ui/shared-protocol/openapi";
import type { OperationInput } from "@a2ui/shared-protocol/openapi";
import { parse as parseYaml } from "yaml";
import { extractJson, createOpenAiLlm, NON_JSON_REPLY_PREFIX } from "./llm";
import { loadSpecText } from "./load-spec";
import { runtimeProcess, bunRuntime } from "./runtime";
import { anchorAt, findWorkspaceRoot } from "./workspace-root";

/** The bar spec §13.4 sets for Mattermost; reported, never applied to scoring. */
export const EVAL_BAR = 0.9;

/** One line of a suite. `note` explains a deliberately tricky expectation. */
export interface EvalQuestion {
  q: string;
  expect: string;
  note?: string;
}

/**
 * One question the model got wrong. `reason` is present only when the reply was
 * not a usable tool name at all (no JSON, no `operation`, a name outside the
 * menu); a plain wrong choice explains itself through `expected` vs `got`.
 */
export interface EvalFailure {
  question: string;
  expected: string;
  got: string | null;
  reason?: string;
}

export interface EvalReport {
  targetId: string;
  total: number;
  correct: number;
  /** `correct / (total - skipped.length)`; `0` when every question was skipped. */
  accuracy: number;
  failures: EvalFailure[];
  skipped: Array<{ question: string; reason: string }>;
}

/**
 * The menu entry the prompt renders. This is a structural subset of
 * `buildTools`' `ToolDefinition` (`name`, `description`, `method`, `path`), so
 * the server's own output can be passed in without adapting it. Requiring
 * `method`/`path` is deliberate: the prompt shows them, and a caller that cannot
 * supply them is offering a menu this harness would mis-measure.
 */
export interface EvalTool {
  name: string;
  description: string;
  method: string;
  path: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A non-empty trimmed string, else `undefined`. */
function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Parses a JSONL suite. Blank lines are skipped, a malformed one is an error
 * that names its physical line number: dropping it silently would shrink the
 * denominator, which is exactly the kind of quiet suite rot this harness exists
 * to catch. An unknown key fails too, so `expected` instead of `expect` is a
 * typo the author hears about rather than a question that always scores wrong.
 */
export function loadQuestions(text: string): EvalQuestion[] {
  const questions: EvalQuestion[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0) continue;
    const lineNumber = index + 1;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(`eval: line ${lineNumber} is not valid JSON: ${(error as Error).message}`);
    }
    if (!isRecord(parsed)) {
      throw new Error(`eval: line ${lineNumber} must be a JSON object with "q" and "expect"`);
    }

    const unexpected = Object.keys(parsed).filter(
      (key) => key !== "q" && key !== "expect" && key !== "note",
    );
    if (unexpected.length > 0) {
      throw new Error(
        `eval: line ${lineNumber} has unknown key(s) ${unexpected.join(", ")}; ` +
          `only "q", "expect" and "note" are allowed`,
      );
    }

    const q = nonEmptyString(parsed["q"]);
    if (q === undefined) throw new Error(`eval: line ${lineNumber} has no non-empty "q"`);
    const expect = nonEmptyString(parsed["expect"]);
    if (expect === undefined) throw new Error(`eval: line ${lineNumber} has no non-empty "expect"`);

    const note = parsed["note"];
    if (note !== undefined && typeof note !== "string") {
      throw new Error(`eval: line ${lineNumber} has a non-string "note"`);
    }
    questions.push(note === undefined ? { q, expect } : { q, expect, note });
  }

  if (questions.length === 0) throw new Error("eval: the suite is empty; no question to run");
  return questions;
}

/**
 * The prompt for one question. The menu lives in `system` and the question in
 * `user`, so every question of a suite shares one stable prefix and the
 * gateway's prefix cache is not re-paid per question. The menu is sorted by tool
 * name so the text does not depend on the order the caller collected tools in.
 */
export function buildEvalPrompt(
  tools: readonly EvalTool[],
  question: EvalQuestion,
): { system: string; user: string } {
  const lines = [...tools]
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    .map((tool) => {
      const indented = tool.description.replace(/\r?\n/g, "\n  ");
      return `- ${tool.name} (${tool.method} ${tool.path})\n  ${indented}`;
    });

  const system = [
    "Ты выбираешь одну операцию HTTP API, которая обслуживает запрос пользователя.",
    "Ниже перечислены доступные инструменты: имя, метод и путь, описание.",
    "Выбери ровно один инструмент и ответь одним JSON-объектом без пояснений:",
    '{"operation":"<имя инструмента>"}',
    "",
    "Инструменты:",
    ...lines,
  ].join("\n");

  return { system, user: question.q };
}

interface Reply {
  /** Every name the reply named, in the order it named them, unfiltered. */
  named: string[];
  /** Set when the reply was not a usable answer at all. */
  problem?: string;
}

/**
 * Reads the chosen names out of one completion. Anything unexpected — prose, a
 * bare string, a non-string `operation` — becomes an empty list plus a reason,
 * never an exception: one bad reply must not abort a 30-question suite.
 */
function parseReply(raw: string): Reply {
  const extracted = extractJson(raw);
  if (extracted === undefined) return { named: [], problem: "the reply contained no JSON object" };
  const value = extracted.value;
  if (!isRecord(value)) return { named: [], problem: "the reply was JSON but not an object" };

  const operation = value["operation"];
  if (operation === undefined) return { named: [], problem: 'the reply had no "operation" field' };
  if (typeof operation === "string") {
    const name = operation.trim();
    if (name.length === 0) return { named: [], problem: 'the reply had an empty "operation"' };
    return { named: [name] };
  }
  if (Array.isArray(operation)) {
    if (operation.length === 0) return { named: [], problem: 'the reply had an empty "operation"' };
    const named = operation.filter((entry): entry is string => typeof entry === "string");
    if (named.length !== operation.length) {
      return { named: [], problem: 'the reply\'s "operation" list held a non-string entry' };
    }
    return { named: named.map((entry) => entry.trim()) };
  }
  return { named: [], problem: 'the reply\'s "operation" was neither a string nor a list' };
}

/** Trims a thrown message so one gateway error cannot flood the report. */
function shortReason(message: string): string {
  const collapsed = message.replace(/\s+/g, " ").trim();
  return collapsed.length <= 200 ? collapsed : `${collapsed.slice(0, 199)}…`;
}

/**
 * Runs every question of a suite and returns the report.
 *
 * `correct` needs the reply to name the expected operation exactly once: a
 * reply naming two tools is a real failure even when one of them is right,
 * because the server would have executed one arbitrary call. A thrown
 * completion (gateway down, timeout) skips that question and keeps going; the
 * skipped question leaves the denominator instead of counting as a free pass.
 */
export async function runEval(input: {
  targetId: string;
  questionsPath: string;
  /** One JSON completion, injected: tests never touch a socket. */
  complete: (prompt: { system: string; user: string }) => Promise<string>;
  /** The tool definitions the model may choose from (already built). */
  tools: readonly EvalTool[];
}): Promise<EvalReport> {
  let text: string;
  try {
    text = await bunRuntime.file(input.questionsPath).text();
  } catch (error) {
    throw new Error(
      `eval: cannot read questions from ${input.questionsPath}: ${(error as Error).message}`,
    );
  }
  const questions = loadQuestions(text);

  const menu = new Set(input.tools.map((tool) => tool.name));
  for (const [index, question] of questions.entries()) {
    if (!menu.has(question.expect)) {
      throw new Error(
        `eval: question ${index + 1} expects "${question.expect}", which is not offered by ` +
          `target "${input.targetId}" (${menu.size} tools on the menu); fix the suite or the profile`,
      );
    }
  }

  const failures: EvalFailure[] = [];
  const skipped: Array<{ question: string; reason: string }> = [];
  let correct = 0;

  for (const question of questions) {
    const prompt = buildEvalPrompt(input.tools, question);

    let raw: string;
    try {
      raw = await input.complete(prompt);
    } catch (error) {
      // Not every throw is an `Error`: a stub or a rejected string must still cost
      // one question, not the whole suite.
      const reason = error instanceof Error ? error.message : String(error);
      skipped.push({ question: question.q, reason: shortReason(reason) });
      continue;
    }

    const reply = parseReply(raw);
    const offered = reply.named.filter((name) => menu.has(name));
    const got = offered[0] ?? null;

    if (reply.named.length === 1 && reply.named[0] === question.expect) {
      correct += 1;
      continue;
    }

    const problem =
      reply.problem ??
      (reply.named.length > 0 && offered.length === 0
        ? `"${reply.named[0] ?? ""}" is not one of the offered tools`
        : undefined);
    failures.push({
      question: question.q,
      expected: question.expect,
      got,
      ...(problem === undefined ? {} : { reason: problem }),
    });
  }

  const answered = questions.length - skipped.length;
  const accuracy = answered === 0 ? 0 : correct / answered;

  return {
    targetId: input.targetId,
    total: questions.length,
    correct,
    accuracy,
    failures,
    skipped,
  };
}

/* ------------------------------------------------------------------------- *
 * The menu, replicated from the server
 *
 * `buildTools` and `classifyOperations` live in `packages/a2ui-server`, which
 * this package must not depend on (the server is the consumer of profiler
 * artifacts, not the other way round). The harness therefore reproduces their
 * observable shape — the same filtering, the same description text, the same
 * names — from the same inputs: the parsed spec and the committed profile.
 * Every rule below names the server function it mirrors, so a change there can
 * be found and copied here instead of being discovered as a silent score drift.
 * ------------------------------------------------------------------------- */

/** Mirrors `SYSTEM_SEGMENTS`/`isSystem` in a2ui-server/src/openapi/classify.ts. */
const SYSTEM_SEGMENTS: ReadonlySet<string> = new Set([
  "health",
  "healthz",
  "status",
  "version",
  "docs",
  "redoc",
]);

/** Mirrors `IGNORED_SEGMENTS`/`IGNORED_PATHS` in the same file. */
const IGNORED_SEGMENTS: ReadonlySet<string> = new Set(["openapi.json", "openapi.yaml"]);
const IGNORED_PATHS: ReadonlySet<string> = new Set(["/auth/refresh", "/auth/logout"]);

/** Mirrors `DESCRIPTION_CHAR_LIMIT` from shared-protocol's spec parser. */
const DESCRIPTION_CHAR_LIMIT = 300;

function pathSegments(path: string): string[] {
  return path
    .replace(/\/+$/, "")
    .split("/")
    .filter((segment) => segment.length > 0);
}

function isSystemPath(path: string): boolean {
  const segments = pathSegments(path);
  const terminal = segments[segments.length - 1];
  if (terminal === undefined || !SYSTEM_SEGMENTS.has(terminal.toLowerCase())) return false;
  const prefix = segments.slice(0, -1);
  if (prefix.some((segment) => segment.startsWith("{") && segment.endsWith("}"))) return false;
  return prefix.length <= 3;
}

function isIgnoredPath(path: string): boolean {
  const trimmed = path.replace(/\/+$/, "");
  if (IGNORED_PATHS.has(trimmed)) return true;
  const segments = pathSegments(trimmed);
  return IGNORED_SEGMENTS.has((segments[segments.length - 1] ?? "").toLowerCase());
}

/** Mirrors `matchesPath`: `*` is a wildcard, anchored at both ends. */
function matchesPath(path: string, pattern: string): boolean {
  if (pattern === "*") return true;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(path);
}

function isAllowed(
  operation: { method: string; path: string },
  allow: { methods: readonly string[]; paths: readonly string[] },
): boolean {
  const method = operation.method.toUpperCase();
  if (!allow.methods.some((allowed) => allowed.toUpperCase() === method)) return false;
  return allow.paths.some((pattern) => matchesPath(operation.path, pattern));
}

/** Mirrors `truncateWords`: collapse whitespace, cut at a word boundary. */
function truncateWords(input: string, limit: number): string {
  const collapsed = input.replace(/\s+/g, " ").trim();
  if (collapsed.length <= limit) return collapsed;
  const window = collapsed.slice(0, limit - 1);
  const boundary = window.lastIndexOf(" ");
  const base = boundary > 0 ? window.slice(0, boundary) : window;
  return `${base.trimEnd()}…`;
}

/** Mirrors `descriptionFromProfile`: `when`, a `NOT:` line, then notes. */
function descriptionFromProfile(entry: {
  when: string;
  not: string;
  // `| undefined` is spelled out because `exactOptionalPropertyTypes` treats a
  // present-but-undefined `notes` (which is what a parsed profile yields) as
  // incompatible with a merely optional one.
  notes?: string | undefined;
}): string {
  return [entry.when, entry.not.length > 0 ? `NOT: ${entry.not}` : undefined, entry.notes]
    .filter((line): line is string => line !== undefined && line.trim().length > 0)
    .join("\n");
}

/** Mirrors `sanitizeToolName` in a2ui-server/src/tools/build.ts. */
function sanitizeToolName(raw: string): string {
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(raw)) return raw;
  const replaced = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  const trimmed = replaced.replace(/^_+|_+$/g, "");
  return trimmed.length > 0 ? trimmed : "operation";
}

export interface EvalMenuInput {
  operations: readonly OperationInput[];
  /** Absent for a target the profiler has not run on yet: descriptions fall back to the spec. */
  profile?: ApiProfile;
  allow: { methods: readonly string[]; paths: readonly string[] };
}

/**
 * The tool menu the server would offer for these operations.
 *
 * Filtering order matches `classifyOperations`: a liveness path is never a
 * tool, a profile-hidden or noise operation is dropped, and the target's
 * `allow` block narrows the rest. An operation with no profile entry keeps the
 * spec's own description, exactly as `buildTools` falls back, so a target with
 * no profile yet still measures selection — just against weaker text.
 */
export function evalMenu(input: EvalMenuInput): EvalTool[] {
  const menu: EvalTool[] = [];
  const seen = new Map<string, string>();

  for (const operation of input.operations) {
    const entry =
      input.profile !== undefined && Object.hasOwn(input.profile.operations, operation.id)
        ? input.profile.operations[operation.id]
        : undefined;

    if (isSystemPath(operation.path)) continue;
    if (entry !== undefined && (entry.hidden === true || entry.usefulness === "noise")) continue;
    if (isIgnoredPath(operation.path)) continue;
    if (!isAllowed(operation, input.allow)) continue;

    const name = sanitizeToolName(operation.id);
    // `buildTools` resolves a sanitize collision with a method suffix. The
    // harness refuses to guess instead: a name two operations share would make
    // the prompt ambiguous and every expectation on it a coin flip.
    const owner = seen.get(name);
    if (owner !== undefined) {
      throw new Error(
        `eval: operations "${owner}" and "${operation.id}" both become tool name "${name}"; ` +
          "the server would rename one of them, so the menu cannot be reproduced",
      );
    }
    seen.set(name, operation.id);

    const description =
      entry !== undefined
        ? descriptionFromProfile(entry)
        : truncateWords(`${operation.summary} ${operation.description}`.trim(), DESCRIPTION_CHAR_LIMIT);

    menu.push({
      name,
      description: description.length > 0 ? description : `${operation.method} ${operation.path}`,
      method: operation.method,
      path: operation.path,
    });
  }

  return menu;
}

/* ------------------------------------------------------------------------- *
 * CLI: `bun run --cwd packages/api-profiler src/eval.ts --target <id>`
 * ------------------------------------------------------------------------- */

interface EvalCliOptions {
  target: string;
  questionsPath?: string;
  dumpPrompt: boolean;
  model: string;
  baseUrl: string;
}

/** Every flag `parseEvalArgs` understands; anything else is a caller mistake. */
const KNOWN_FLAGS: ReadonlySet<string> = new Set(["target", "questions", "model", "base-url"]);

const DEFAULT_MODEL = "deepseek-flash";
const DEFAULT_BASE_URL = "http://localhost:4000/v1";

function parseEvalArgs(argv: readonly string[]): EvalCliOptions {
  const flags = new Map<string, string>();
  let dumpPrompt = false;
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === undefined || !key.startsWith("--")) {
      throw new Error(`eval: malformed argument "${key ?? ""}"; flags start with --`);
    }
    const name = key.slice(2);
    if (name === "dump-prompt") {
      dumpPrompt = true;
      continue;
    }
    // A misspelled flag must not be stored and ignored: `--question evals/x.jsonl`
    // would otherwise score the default suite and label the result with it.
    if (!KNOWN_FLAGS.has(name)) throw new Error(`eval: unknown flag --${name}`);
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`eval: flag --${name} takes one value`);
    flags.set(name, value);
    index += 1;
  }

  const target = flags.get("target");
  if (target === undefined || target.length === 0) throw new Error("eval: missing required flag --target");
  const questionsPath = flags.get("questions");

  return {
    target,
    ...(questionsPath === undefined ? {} : { questionsPath }),
    dumpPrompt,
    model: flags.get("model") ?? runtimeProcess.env["A2UI_LLM_MODEL"] ?? DEFAULT_MODEL,
    baseUrl: flags.get("base-url") ?? runtimeProcess.env["OPENAI_BASE_URL"] ?? DEFAULT_BASE_URL,
  };
}

/**
 * Refuses a profile that drifted from the spec it was generated against.
 *
 * The server will not start on one (`profile/load.ts` → `checkProfileInvariants`),
 * so accepting it here would measure a menu production never offers: an orphaned
 * description, or a tool the model can see in the eval and not in the product. The
 * check is exported because a rule without a test is a rule that can be deleted —
 * the same reason the menu filters have theirs.
 */
export function assertProfileMatchesSpec(
  profile: ApiProfile,
  operations: readonly { id: string }[],
  profilePath: string,
): void {
  const violations = checkProfileInvariants(
    profile,
    operations.map((operation) => operation.id),
  );
  if (violations.length > 0) {
    throw new Error(
      `eval: ${profilePath} does not match the spec: ${violations.slice(0, 5).join("; ")}`,
    );
  }
}

interface FileConfig {
  openapi: string;
  profile?: string;
  allow: { methods: string[]; paths: string[] };
}

/**
 * A `string[]`, or a named error for the first entry that is not a string.
 *
 * `filter` would quietly build a menu from the entries that happened to be valid,
 * while the server's strict config schema refuses the file outright — so a typo
 * would show up as a smaller eval menu rather than as the broken config it is.
 */
function strictStrings(value: unknown[], name: string, path: string): string[] {
  return value.map((entry, index) => {
    if (typeof entry !== "string") {
      throw new Error(`eval: ${path}: ${name}[${index}] is not a string`);
    }
    return entry;
  });
}

/** The three fields the harness needs from `config/<id>.yaml`, validated by hand. */
function readFileConfig(text: string, path: string): FileConfig {
  const parsed: unknown = parseYaml(text);
  if (!isRecord(parsed)) throw new Error(`eval: ${path} is not a YAML mapping`);
  const openapi = nonEmptyString(parsed["openapi"]);
  if (openapi === undefined) throw new Error(`eval: ${path} declares no "openapi" path`);
  const allow = parsed["allow"];
  if (!isRecord(allow)) throw new Error(`eval: ${path} declares no "allow" block`);
  const methods = allow["methods"];
  const paths = allow["paths"];
  if (!Array.isArray(methods) || !Array.isArray(paths)) {
    throw new Error(`eval: ${path} needs "allow.methods" and "allow.paths" lists`);
  }
  const profile = nonEmptyString(parsed["profile"]);
  return {
    openapi,
    ...(profile === undefined ? {} : { profile }),
    allow: {
      methods: strictStrings(methods, "allow.methods", path),
      paths: strictStrings(paths, "allow.paths", path),
    },
  };
}

async function readTextOrThrow(path: string, what: string): Promise<string> {
  try {
    return await bunRuntime.file(path).text();
  } catch {
    throw new Error(`eval: ${what} not found: ${path}`);
  }
}

/**
 * Whether a run met the acceptance bar — and whether it measured it at all.
 *
 * The accuracy formula from the brief divides by the questions that answered, which
 * is right for a per-question score and wrong for a bar: "9 of 16 right, 7 gateway
 * faults" would read as 100% and certify an acceptance target nobody met. A run
 * with any skip therefore reports `not-measured`, never a pass.
 */
export type BarVerdict =
  | { kind: "pass" }
  | { kind: "fail" }
  | { kind: "not-measured"; skipped: number; total: number };

export function barVerdict(report: EvalReport): BarVerdict {
  if (report.skipped.length > 0) {
    return { kind: "not-measured", skipped: report.skipped.length, total: report.total };
  }
  return report.accuracy >= EVAL_BAR ? { kind: "pass" } : { kind: "fail" };
}

/** One line for the CLI, spelling out why a run was not measured. */
export function describeVerdict(verdict: BarVerdict): string {
  return verdict.kind === "not-measured"
    ? `not measured (${verdict.skipped} of ${verdict.total} questions skipped)`
    : verdict.kind;
}

function percent(accuracy: number): string {
  return `${(accuracy * 100).toFixed(1)}%`;
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseEvalArgs(argv);
  const root = await findWorkspaceRoot(runtimeProcess.cwd());
  if (root === undefined) {
    throw new Error("eval: no workspace root (package.json with workspaces) above the cwd");
  }

  const configPath = anchorAt(root, `config/${options.target}.yaml`);
  const config = readFileConfig(await readTextOrThrow(configPath, "target config"), configPath);

  const specPath = anchorAt(root, config.openapi);
  const { operations } = parseSpec(await loadSpecText(specPath), undefined);

  let profile: ApiProfile | undefined;
  if (config.profile !== undefined) {
    const profilePath = anchorAt(root, config.profile);
    const text = await readTextOrThrow(profilePath, "target profile");
    try {
      profile = ApiProfileSchema.parse(JSON.parse(text));
      assertProfileMatchesSpec(profile, operations, profilePath);
    } catch (error) {
      throw new Error(`eval: ${profilePath} failed validation: ${(error as Error).message.slice(0, 200)}`);
    }
  }

  const tools = evalMenu({
    operations,
    ...(profile === undefined ? {} : { profile }),
    allow: config.allow,
  });
  const questionsPath = anchorAt(root, options.questionsPath ?? `evals/${options.target}.jsonl`);
  const questions = loadQuestions(await readTextOrThrow(questionsPath, "question suite"));

  if (options.dumpPrompt) {
    const prompt = buildEvalPrompt(tools, questions[0] as EvalQuestion);
    runtimeProcess.stdout.write(
      [
        `target: ${options.target}`,
        `tools: ${tools.length}`,
        "----- system -----",
        prompt.system,
        "----- user -----",
        prompt.user,
        "",
      ].join("\n"),
    );
    return 0;
  }

  const apiKey = runtimeProcess.env["OPENAI_API_KEY"];
  if (apiKey === undefined || apiKey.length === 0) {
    throw new Error("eval: OPENAI_API_KEY is not set; the run needs the LLM gateway");
  }
  const llm = createOpenAiLlm({ baseUrl: options.baseUrl, apiKey, model: options.model });

  const report = await runEval({
    targetId: options.target,
    questionsPath,
    tools,
    complete: async (prompt) => {
      try {
        return JSON.stringify(await llm.completeJson<unknown>(prompt.system, prompt.user));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A non-JSON payload is the model *answering* in prose: score it, so it
        // becomes `got: null` and a failure. Every other fault — an HTTP status, a
        // refused connection, a timeout — has no reply at all and must skip the
        // question instead of being counted as sixteen wrong answers.
        if (message.startsWith(NON_JSON_REPLY_PREFIX)) return message;
        throw error;
      }
    },
  });

  const verdict = barVerdict(report);
  const answered = report.total - report.skipped.length;
  const lines = [
    `target: ${options.target}`,
    `model: ${options.model} at ${options.baseUrl}, temperature 0`,
    `questions: ${report.total}`,
    `answered: ${answered}`,
    `correct: ${report.correct}`,
    `accuracy: ${report.accuracy.toFixed(3)} (${percent(report.accuracy)} of the answered questions)`,
    `bar: ${(EVAL_BAR * 100).toFixed(0)}% -> ${describeVerdict(verdict)}`,
    `skipped: ${report.skipped.length}`,
  ];
  for (const skip of report.skipped) {
    lines.push(`skip: "${skip.question}" - ${skip.reason}`);
  }
  lines.push(`failures: ${report.failures.length}`);
  for (const failure of report.failures) {
    lines.push(
      `- question: ${failure.question}`,
      `  expected: ${failure.expected}`,
      `  got: ${failure.got === null ? "null" : failure.got}` +
        (failure.reason === undefined ? "" : ` (${failure.reason})`),
    );
  }
  runtimeProcess.stdout.write(`${lines.join("\n")}\n`);
  // Non-zero unless the bar was actually met: a CI gate cannot read prose, and
  // "not measured" must never look like success to one.
  return verdict.kind === "pass" ? 0 : 1;
}

/**
 * `import.meta.main` is declared locally because the source program has no host
 * types (see src/runtime.ts); it is read through the same seam idea, not a
 * global type reference.
 */
if ((import.meta as ImportMeta & { readonly main?: boolean }).main === true) {
  try {
    const code = await main(runtimeProcess.argv.slice(2));
    runtimeProcess.exit(code);
  } catch (error) {
    runtimeProcess.stderr.write(`${(error as Error).message}\n`);
    runtimeProcess.exit(1);
  }
}
