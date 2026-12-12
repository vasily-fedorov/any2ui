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
