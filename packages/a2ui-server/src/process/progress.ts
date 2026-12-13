import type {
  ApiProfile,
  GoalPill,
  ProcessSpec,
  ProcessStepState,
  SessionState,
} from "@a2ui/shared-protocol";

/**
 * Deterministic step progress (spec §9.4): a step closes on a successful tool
 * call with the right operation id and, when declared, a true `resultPredicate`.
 * No model judges "is it done"; the same call always produces the same boxes.
 */

/** The longest predicate the compile-time gate will accept. */
export const PREDICATE_MAX_LENGTH = 200;

/**
 * `result` followed by identifier or index accesses. Kept as a fragment so the
 * whole grammar below reads as one sentence rather than three regexes.
 */
const PATH = String.raw`result(?:\.[A-Za-z_$][A-Za-z0-9_$]*|\[(?:\d+|'[^'\\\r\n]*'|"[^"\\\r\n]*")\])*`;

/** Comparison operators, longest first so `>=` is never read as `>` + `=`. */
const OPERATOR = String.raw`===|!==|>=|<=|>|<`;

/**
 * A JSON literal: number, single- or double-quoted string, boolean, null.
 *
 * Raw line terminators are excluded from a quoted body on purpose. A gate that
 * accepted them would let a predicate like `result.a === '<LF>x'` through, and
 * `new Function` then rejects it, so the step would be silently stuck at
 * "not done" forever instead of the compiler reporting what is wrong.
 */
const LITERAL = String.raw`-?\d+(?:\.\d+)?|'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*"|true|false|null`;

const TERM = String.raw`${PATH}\s*(?:${OPERATOR})\s*(?:${LITERAL})`;

const PREDICATE_PATTERN = new RegExp(
  String.raw`^\s*${TERM}(?:\s*(?:&&|\|\|)\s*${TERM})*\s*$`,
);

/**
 * Gate for the one `eval`-shaped decision in the server.
 *
 * A predicate is executed as generated code, so an arbitrary string is an
 * arbitrary-code surface even though `resultPredicate` only ever comes from the
 * compile artefact. Only comparisons of `result` fields against JSON literals,
 * joined by `&&`/`||`, are accepted; a call, a statement separator, or an
 * assignment is refused at compile time and thereby never evaluated at runtime.
 * The refusal carries a reason so the compiler can put it into `warnings`
 * instead of silently narrowing the step.
 */
export function assertPredicateShape(predicate: string): { ok: true } | { ok: false; reason: string } {
  if (predicate.length > PREDICATE_MAX_LENGTH) {
    return {
      ok: false,
      reason:
        `resultPredicate is ${predicate.length} characters; the limit is ` +
        `${PREDICATE_MAX_LENGTH}`,
    };
  }
  if (!PREDICATE_PATTERN.test(predicate)) {
    return {
      ok: false,
      reason:
        "resultPredicate must compare result fields to JSON literals with " +
        "=== !== > >= < <= joined by && or ||; calls, assignments and ';' are refused",
    };
  }
  return { ok: true };
}

type Predicate = (result: unknown) => boolean;

/**
 * Compiles a predicate once per call. `assertPredicateShape` has already
 * established the grammar, and `new Function` is still wrapped: a predicate that
 * passes the shape check can throw at runtime (`result.a.b` on `undefined`), and
 * a thrown predicate means "not done", never a failed turn.
 */
function predicateFor(predicate: string): Predicate {
  if (!assertPredicateShape(predicate).ok) return () => false;
  let fn: (result: unknown) => unknown;
  try {
    fn = new Function("result", `return (${predicate});`) as (result: unknown) => unknown;
  } catch {
    return () => false;
  }
  return (result: unknown): boolean => {
    try {
      return fn(result) === true;
    } catch {
      return false;
    }
  };
}

function stepState(step: ProcessSpec["steps"][number], done: boolean): ProcessStepState {
  return {
    title: step.title,
    done,
    ...(done ? { operationId: step.doneWhen.operationId } : {}),
  };
}

/**
 * One successful call advances at most one step.
 *
 * The first not-yet-done step whose operation matches (and whose predicate, when
 * present, is true) closes. Later steps keep `done:false`, and a repeat of the
 * same operation therefore ticks the *next* matching step rather than two boxes
 * at once: a process that lists the same read twice is two deliberate
 * checkpoints, not a doubled count of one call. An already-done step is never
 * reset, because progress only ever accumulates inside a session.
 *
 * `state` may be shorter than the spec (a model-change replay, a session started
 * before a recompile); missing entries are materialised from the spec so the
 * rail never renders fewer steps than the prose has.
 */
export function markProgress(
  process: ProcessSpec,
  state: readonly ProcessStepState[],
  call: { operationId: string; result: unknown },
): ProcessStepState[] {
  const existing = process.steps.map((step, index) => state[index]?.done === true);
  let advanced = false;

  return process.steps.map((step, index) => {
    if (existing[index] === true) return stepState(step, true);
    if (advanced) return stepState(step, false);
    if (step.doneWhen.operationId !== call.operationId) return stepState(step, false);

    const predicate =
      step.doneWhen.resultPredicate === undefined ? undefined : predicateFor(step.doneWhen.resultPredicate);
    if (predicate !== undefined && !predicate(call.result)) return stepState(step, false);

    advanced = true;
    return stepState(step, true);
  });
}

/**
 * Goal pills: processes first, then profile groups, each sorted by id.
 *
 * Process pills win an id collision because dynamic progress outranks a static
 * group of the same name: a client that keyed goals by id would otherwise drop
 * the only pill that can show check marks. The sort is by codepoint (no locale)
 * so the rail is byte-for-byte stable across hosts and turns.
 */
export function buildGoalPills(
  profile: ApiProfile | undefined,
  processes: readonly ProcessSpec[],
): GoalPill[] {
  const processPills: GoalPill[] = [...processes]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((process) => ({ id: process.id, label: process.title, kind: "process" }));
  const taken = new Set(processPills.map((pill) => pill.id));
  const groupPills: GoalPill[] =
    profile === undefined
      ? []
      : [...profile.groups]
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .filter((group) => !taken.has(group.id))
          .map((group) => ({ id: group.id, label: group.title, kind: "group" }));
  return [...processPills, ...groupPills];
}

/**
 * Steps for the rail when `activeGoal` names a compiled process.
 *
 * An absent process id or absent progress is an empty list, and a known process
 * with no progress yet yields every step as `done:false` — the rail must show
 * the checkpoints before the first call, otherwise the author cannot see what
 * the compiler understood. The title comes from the spec, not from stored state,
 * so a recompiled prose updates the labels of an already-advanced session.
 */
/**
 * Adopts the target's only compiled process as the active goal on first use.
 *
 * Spec §13.2 scenario 6 expects that opening the orders target already shows the
 * refund goal with step 1 unchecked, so a target with exactly one process has an
 * unambiguous goal and needs no click to reach the progress view. With several
 * processes the choice is the user's (`select_goal`): adopting one would pick on
 * their behalf. Returns whether the session changed.
 */
export function adoptDefaultGoal(session: SessionState, processes: readonly ProcessSpec[]): boolean {
  if (session.activeGoal !== null || processes.length !== 1) return false;
  const only = processes[0];
  if (only === undefined) return false;
  session.activeGoal = only.id;
  return true;
}

export function activeProcessSteps(
  processes: readonly ProcessSpec[],
  progress: Readonly<Record<string, ProcessStepState[]>>,
  activeGoal: string | null,
): ProcessStepState[] {
  if (activeGoal === null) return [];
  const process = processes.find((candidate) => candidate.id === activeGoal);
  if (process === undefined) return [];
  const state = progress[process.id] ?? [];
  return process.steps.map((step, index) => stepState(step, state[index]?.done === true));
}
