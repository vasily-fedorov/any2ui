import { z } from "zod";

export const DoneWhenSchema = z.object({
  operationId: z.string().min(1),
  resultPredicate: z.string().min(1).optional(),
});

export const ProcessStepSchema = z.object({
  title: z.string().min(1),
  doneWhen: DoneWhenSchema,
});

export const ProcessSpecSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  steps: z.array(ProcessStepSchema),
  rules: z.array(z.string()).default([]),
  toolAffinity: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
});

export type ProcessSpec = z.infer<typeof ProcessSpecSchema>;
export type ProcessStep = z.infer<typeof ProcessStepSchema>;

/**
 * One committed compilation of a prose process, next to `profiles/*.json`.
 *
 * It is a file rather than a startup-time model call because spec §1.7 makes
 * pre-analysis an artefact: a request path that recompiled prose would pay an LLM
 * round trip to read a markdown file, and `/api/chat` latency would depend on it.
 * Every field except `spec` is provenance, so `canReuseCompiled` can tell "this
 * artefact describes the current prose" from "it is stale and the author must see
 * that" without parsing the spec.
 *
 * `promptVersion` and `model` are deliberately not literals: a prompt bump or a
 * model change must leave the stored file parseable (and thereby *stale*) instead
 * of making it invalid, which would force a hand edit to recover.
 */
export const CompiledProcessArtifactSchema = z
  .object({
    version: z.literal(1),
    processId: z.string().min(1),
    /** Repo-relative, so the artefact is readable from any checkout root. */
    prosePath: z.string().min(1),
    proseHash: z.string().min(1),
    promptVersion: z.string().min(1),
    model: z.string().min(1),
    compiledAt: z.string().min(1),
    spec: ProcessSpecSchema,
  })
  .strict();

export type CompiledProcessArtifact = z.infer<typeof CompiledProcessArtifactSchema>;

/**
 * Render-side progress for one step of a compiled process. Later tasks build
 * `{ title, done }` literals and optionally attach the operation that closed it.
 */
export interface ProcessStepState {
  title: string;
  done: boolean;
  operationId?: string;
}

/** A clickable goal offered in the proactive rail. */
export interface GoalPill {
  id: string;
  label: string;
  kind?: "process" | "group";
}
