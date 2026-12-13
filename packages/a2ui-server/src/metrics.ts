import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { workspaceRoot } from "./config";

/**
 * One turn's cost and shape, appended as one JSONL line (design §9, Task 9).
 *
 * `renderMode` carries `"text"` in addition to the plan's three values: a turn
 * where the model answered in prose and rendered no surface is a real outcome,
 * and labelling it `"fallback"` would make an empty result indistinguishable
 * from a failed render in the metrics. It stays `"text"` for a provider failure
 * too, because no render was attempted; `failed` is the field that says the turn
 * itself did not complete, so the two failures stay distinguishable.
 */
export type RenderMode = "layout" | "view" | "fallback" | "text";

export interface TurnMetric {
  ts: string;
  sessionId: string;
  turn: number;
  targetId: string;
  model: string;
  /** `buildPrompt`'s A+B+tools hash: the provider cache key this turn used. */
  prefixHash: string;
  /** Content hash of the profile, or `null` when the target runs without one. */
  profileHash: string | null;
  /** Content hash of the compiled processes, or `null` when none were loaded. */
  processHash: string | null;
  promptTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  completionTokens: number;
  ttftMs: number;
  totalMs: number;
  toolCalls: string[];
  renderMode: RenderMode;
  validationRetries: number;
  fallback: boolean;
  /**
   * The turn ended on a provider error. `renderMode` describes the surface this
   * turn *did* render (usually `"text"`), never the failure, so a reader that
   * only looks at `renderMode` cannot mistake a dead provider for a quiet turn.
   */
  failed: boolean;
}

/** `var/metrics.jsonl` under the workspace root (`var/` is gitignored). */
export function metricsPath(root: string = workspaceRoot()): string {
  return join(root, "var", "metrics.jsonl");
}

/**
 * Appends one metric line.
 *
 * A sink is injected by tests and by callers that ship metrics elsewhere; the
 * default writes the line to `var/metrics.jsonl`, creating the directory on
 * first write. Measurement must never take the request down, so a failing write
 * degrades to no metric rather than a failed turn — the alternative would make
 * a full disk break chat.
 */
export function recordTurn(m: TurnMetric, sink?: (line: string) => void): void {
  const line = JSON.stringify(m);
  if (sink !== undefined) {
    sink(line);
    return;
  }
  try {
    const dir = join(workspaceRoot(), "var");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "metrics.jsonl"), `${line}\n`);
  } catch {
    // Deliberately swallowed: see the doc comment.
  }
}
