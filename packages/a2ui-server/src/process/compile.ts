import { ProcessSpecSchema } from "@a2ui/shared-protocol";
import type { ProcessSpec, ProcessStep } from "@a2ui/shared-protocol";
import { sha256Hex } from "@a2ui/shared-protocol/openapi";
import { assertPredicateShape } from "./progress";

/**
 * Prose -> `ProcessSpec`, offline (spec §9.2, §1.7).
 *
 * The completion is injected so this module never constructs a provider: the CLI
 * wires the gateway and the tests inject a fake. `loadTarget` never calls this —
 * it reads the committed artefact — because a request path that compiled prose
 * would pay a model round trip to display a rail.
 */

export const COMPILE_PROMPT_VERSION = "process-compile/v3";

/** One operation the compiler may name, from the classified profile. */
export interface CompileOperation {
  id: string;
  method: string;
  path: string;
  summary: string;
}

export interface CompileInput {
  id: string;
  prose: string;
  operations: readonly CompileOperation[];
  /** One-shot JSON completion; injected so tests never touch a socket. */
  complete: (request: { system: string; user: string }) => Promise<string>;
  model: string;
  /** Injection point for the artefact timestamp; defaults to the host clock. */
  now?: () => number;
}

/**
 * The prompt lists every operation with method, path and summary, and pins the
 * output to the `ProcessSpec` shape. Ambiguity is explicitly routed into
 * `warnings` rather than guessed, because the rail shows warnings to the author
 * and a silent guess would be invisible.
 */
export const COMPILE_SYSTEM_PROMPT = [
  "You compile a written operating procedure (prose) into one ProcessSpec JSON object.",
  "",
  "Rules:",
  "1. Split the prose into ordered steps the user will actually take.",
  "2. Every step's doneWhen.operationId MUST be one of the allowed operation ids",
  "   listed below. Never invent an operation id.",
  "3. A step may add doneWhen.resultPredicate, but only as a comparison of the",
  "   call result against a JSON literal, for example: result.status === 'delivered'.",
  "   Use === !== > >= < <= joined by && or ||; no function calls, no assignments.",
  "4. Write `rules` as short sentences copied or distilled from the prose's",
  "   constraints (limits, preconditions, forbidden actions).",
  "5. Put in `toolAffinity` the operation ids the procedure prefers.",
  "6. Put anything ambiguous or unsupported into `warnings`. An honest warning is",
  "   better than an invented step or rule.",
  "7. A step is an action the USER performs. A pure display refresh (re-reading to",
  "   update a table or a card) is not a step: it happens because another step",
  "   succeeded, and a plain read would tick it before that step ran. Put such",
  "   refreshes in `rules`. When two steps legitimately use the same read, the",
  "   later one MUST carry a resultPredicate that tells it apart.",
  "8. A step that only makes sense after another step must come after it in the",
  "   list, and must not be satisfiable by the earlier step's call.",
  "9. Answer with one JSON object matching the ProcessSpec shape and nothing else:",
  '   {"id","title","steps":[{"title","doneWhen":{"operationId","resultPredicate"?}}],',
  '    "rules":[],"toolAffinity":[],"warnings":[]}',
  "",
  "Allowed operation ids:",
].join("\n");

/**
 * The operation list, one `- id (METHOD path) — summary` line each, sorted by id.
 *
 * Sorting makes the prompt a function of the operation set rather than of the
 * classifier's output order, so the same target compiles to a byte-identical
 * prompt and the module cache key does not move for a reason the author cannot
 * see.
 */
export function renderOperationList(operations: readonly CompileOperation[]): string {
  return [...operations]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((operation) => `- ${operation.id} (${operation.method} ${operation.path}) — ${operation.summary}`)
    .join("\n");
}

function systemPrompt(operations: readonly CompileOperation[]): string {
  return `${COMPILE_SYSTEM_PROMPT}\n${renderOperationList(operations)}`;
}

/**
 * The cache key: prose, prompt version, model and the operation ids.
 *
 * The ids are part of the key because a prompt without them is a different
 * question: adding an operation can turn a dropped step into a valid one, and a
 * stale spec that still points at a removed id would be a lie the artefact
 * cannot retract. Method/path/summary are excluded deliberately — they are
 * descriptive, and renaming a summary must not re-buy a compile.
 */
function cacheKey(id: string, prose: string, operations: readonly CompileOperation[], model: string): string {
  const ids = operations
    .map((operation) => operation.id)
    .sort()
    .join(",");
  return sha256Hex(`${id}\n${prose}\n${COMPILE_PROMPT_VERSION}\n${model}\n${ids}`);
}

/** Round-trips through JSON so a caller mutating the returned spec cannot poison the cache. */
function cloneSpec(spec: ProcessSpec): ProcessSpec {
  return JSON.parse(JSON.stringify(spec)) as ProcessSpec;
}

const cache = new Map<string, ProcessSpec>();

/** Tests are the only caller: a module-level cache must not leak between them. */
export function clearCompileCache(): void {
  cache.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strips a leading markdown fence. Models wrap JSON even when told not to; the
 * gateway's own extractor handles narration around the payload, but a fenced
 * block with no prose around it reaches here as-is.
 */
function stripFence(raw: string): string {
  const text = raw.trim();
  if (!text.startsWith("```")) return text;
  const withoutOpen = text.slice(3).replace(/^[a-zA-Z0-9_-]*\r?\n?/, "");
  const closing = withoutOpen.lastIndexOf("```");
  return (closing >= 0 ? withoutOpen.slice(0, closing) : withoutOpen).trim();
}

/** The model's answer as an object, or `undefined` when it is not JSON at all. */
function parseAnswer(raw: string): { value: unknown; error: string | null } {
  const text = stripFence(raw);
  if (text.length === 0) return { value: undefined, error: "the model returned an empty response" };
  try {
    return { value: JSON.parse(text), error: null };
  } catch {
    // Fall through to the outermost object slice: a model that narrates around
    // the payload is still usable, and rejecting it would waste the call.
  }
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      return { value: JSON.parse(text.slice(first, last + 1)), error: null };
    } catch {
      // The slice is not JSON either; report the original failure.
    }
  }
  return {
    value: undefined,
    error: `the model returned non-JSON: ${text.slice(0, 120)}`,
  };
}

/** The prose's first `# heading`, used only when the model omits a title. */
function titleFromProse(prose: string): string {
  for (const line of prose.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) {
      const heading = trimmed.replace(/^#+\s*/, "").trim();
      if (heading.length > 0) return heading;
    }
  }
  return "Untitled process";
}

/** Unvalidated step entries from the model, kept as `unknown` until checked. */
function rawSteps(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Validates one model step against the allowed operations, returning either a
 * usable step or the warning that replaced it.
 *
 * An unknown `operationId` drops the step rather than keeping it with a warning:
 * a step naming an unregistered tool can never be completed, so it would render a
 * permanently unchecked box. A predicate that fails the shape gate is dropped
 * from `doneWhen` while the step survives — the operation id alone still marks it
 * done, which is the honest degraded form.
 */
function validateStep(
  entry: unknown,
  index: number,
  allowed: ReadonlySet<string>,
  warnings: string[],
): ProcessStep | undefined {
  const position = `step ${index + 1}`;
  if (!isRecord(entry)) {
    warnings.push(`${position} is not an object; dropped`);
    return undefined;
  }
  const title = entry["title"];
  if (typeof title !== "string" || title.trim().length === 0) {
    warnings.push(`${position} has no title; dropped`);
    return undefined;
  }
  const doneWhen = entry["doneWhen"];
  if (!isRecord(doneWhen)) {
    warnings.push(`${position} ("${title}") has no doneWhen; dropped`);
    return undefined;
  }
  const operationId = doneWhen["operationId"];
  if (typeof operationId !== "string" || operationId.length === 0) {
    warnings.push(`${position} ("${title.trim()}") names no operationId; dropped`);
    return undefined;
  }
  if (!allowed.has(operationId)) {
    warnings.push(
      `${position} ("${title.trim()}") names operationId "${operationId}", which is not a ` +
        "classified operation of this target; dropped",
    );
    return undefined;
  }

  const predicate = doneWhen["resultPredicate"];
  if (predicate === undefined) {
    return { title: title.trim(), doneWhen: { operationId } };
  }
  if (typeof predicate !== "string" || predicate.length === 0) {
    warnings.push(`${position} ("${title.trim()}") has a non-string resultPredicate; dropped`);
    return { title: title.trim(), doneWhen: { operationId } };
  }
  const decision = assertPredicateShape(predicate);
  if (!decision.ok) {
    warnings.push(
      `${position} ("${title.trim()}") resultPredicate dropped: ${decision.reason}`,
    );
    return { title: title.trim(), doneWhen: { operationId } };
  }
  return { title: title.trim(), doneWhen: { operationId, resultPredicate: predicate } };
}

/** String entries of an array field, reporting a non-array instead of silently emptying it. */
function stringList(value: unknown, field: string, warnings: string[]): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push(`${field} is not an array; ignored`);
    return [];
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim().length > 0) out.push(entry.trim());
    else warnings.push(`${field} contains a non-string entry; dropped`);
  }
  return out;
}

/**
 * Compiles the prose into a validated spec.
 *
 * Two paths, both non-throwing by design: a well-formed answer goes through the
 * shape checks here and then `ProcessSpecSchema`; a malformed one becomes a spec
 * with `steps: []` and a warning naming what was wrong. The compiler never
 * returns a half-valid spec that would make the rail confidently wrong, and it
 * never throws on a model answer — a compile failure is an author-visible
 * warning, not a CLI crash that discards every other target.
 */
export async function compileProcess(input: CompileInput): Promise<ProcessSpec> {
  const key = cacheKey(input.id, input.prose, input.operations, input.model);
  const cached = cache.get(key);
  if (cached !== undefined) return cloneSpec(cached);

  const answer = await input.complete({
    system: systemPrompt(input.operations),
    user: input.prose,
  });
  const parsed = parseAnswer(answer);
  const fallbackTitle = titleFromProse(input.prose);

  const warnings: string[] = [];
  const allowed = new Set(input.operations.map((operation) => operation.id));

  let spec: ProcessSpec;
  if (parsed.error !== null || !isRecord(parsed.value)) {
    warnings.push(parsed.error ?? "the model answered with JSON that is not an object");
    spec = {
      id: input.id,
      title: fallbackTitle,
      steps: [],
      rules: [],
      toolAffinity: [],
      warnings,
    };
  } else {
    const object = parsed.value;
    // The id is the target id by contract; a model-chosen label is not an
    // ambiguity about the prose, so it is replaced silently rather than shown.
    const modelTitle = object["title"];
    const title =
      typeof modelTitle === "string" && modelTitle.trim().length > 0
        ? modelTitle.trim()
        : fallbackTitle;

    const steps: ProcessStep[] = [];
    // A second step on an operation that an earlier step already owns, with no
    // predicate to tell them apart, would close on the earlier step's call: the
    // rail would tick "refresh the table after creating" before anything was
    // created. Dropping it is the honest outcome, and the warning names the prose
    // the author has to clarify.
    const claimed = new Map<string, number>();
    for (const [index, entry] of rawSteps(object["steps"]).entries()) {
      const step = validateStep(entry, index, allowed, warnings);
      if (step === undefined) continue;
      const operationId = step.doneWhen.operationId;
      const claimedAt = claimed.get(operationId);
      // A plain repeat of an operation separated from its first use by a *different*
      // operation is the "refresh the list after the write" shape: its call can only
      // arrive after the write, so the earlier step's call would tick it early.
      // Two adjacent plain steps on one read are two deliberate checkpoints
      // (progress.test.ts pins that), and markProgress advances them one per call.
      const separated = claimedAt !== undefined && claimedAt < steps.length - 1;
      if (separated && step.doneWhen.resultPredicate === undefined) {
        warnings.push(
          `step ${index + 1} ("${step.title}") repeats operation "${operationId}" without a ` +
            "resultPredicate after another operation, so its call cannot be told apart from a " +
            "refresh; dropped",
        );
        continue;
      }
      claimed.set(operationId, steps.length);
      steps.push(step);
    }
    if (steps.length === 0 && !warnings.some((warning) => warning.includes("step"))) {
      warnings.push("the model produced no steps; the prose may be too vague to compile");
    }

    const modelWarnings = stringList(object["warnings"], "warnings", warnings);

    const rules = stringList(object["rules"], "rules", warnings);
    if (rules.length === 0) warnings.push("the model produced no rules");

    const affinity = stringList(object["toolAffinity"], "toolAffinity", warnings);
    const knownAffinity = [...new Set(affinity.filter((id) => allowed.has(id)))].sort();
    for (const id of affinity) {
      if (!allowed.has(id)) {
        warnings.push(`toolAffinity names "${id}", which is not a classified operation; dropped`);
      }
    }

    const candidate = {
      id: input.id,
      title,
      steps,
      rules,
      toolAffinity: knownAffinity,
      warnings: [...modelWarnings, ...warnings],
    };
    const result = ProcessSpecSchema.safeParse(candidate);
    if (!result.success) {
      const detail = result.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ");
      spec = {
        id: input.id,
        title,
        steps: [],
        rules: [],
        toolAffinity: [],
        warnings: [...warnings, `the compiled spec did not match ProcessSpecSchema: ${detail}`],
      };
    } else {
      spec = result.data;
    }
  }

  cache.set(key, cloneSpec(spec));
  return spec;
}
