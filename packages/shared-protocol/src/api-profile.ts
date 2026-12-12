import { z } from "zod";

export const UsefulnessSchema = z.enum(["core", "common", "rare", "noise"]);
export const EffectSchema = z.enum(["read", "create", "update", "delete"]);

export const OperationProfileSchema = z.object({
  id: z.string().min(1),
  method: z.string().min(1),
  path: z.string().min(1),
  usefulness: UsefulnessSchema,
  effect: EffectSchema,
  adminOnly: z.boolean(),
  requires: z.array(z.string()).default([]),
  when: z.string().min(1).max(140),
  not: z.string().max(120).default(""),
  aliases: z.array(z.string()).default([]),
  intents: z.array(z.string()).default([]),
  notes: z.string().max(200).optional(),
  manual: z.boolean().optional(),
  hidden: z.boolean().optional(),
});

export const GroupSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  purpose: z.string().default(""),
  operationIds: z.array(z.string()).min(1),
});

export const ApiProfileSchema = z.object({
  version: z.literal(1),
  targetId: z.string().min(1),
  specHash: z.string().min(1),
  promptVersion: z.string().min(1),
  model: z.string().min(1),
  generatedAt: z.string().min(1),
  groups: z.array(GroupSchema).min(1),
  operations: z.record(z.string(), OperationProfileSchema),
});

export type Effect = z.infer<typeof EffectSchema>;
export type Usefulness = z.infer<typeof UsefulnessSchema>;
export type ApiProfile = z.infer<typeof ApiProfileSchema>;
export type OperationProfile = z.infer<typeof OperationProfileSchema>;
export type ApiGroup = z.infer<typeof GroupSchema>;

/**
 * Cross-checks a generated profile against the operation ids of the OpenAPI
 * spec it was generated from. Returns the error strings sorted, `[]` when clean.
 */
export function checkProfileInvariants(
  profile: ApiProfile,
  specOperationIds: readonly string[],
): string[] {
  const errors: string[] = [];
  const spec = new Set(specOperationIds);
  const ops = new Set(Object.keys(profile.operations));

  for (const id of ops) if (!spec.has(id)) errors.push(`operation not in spec: ${id}`);
  for (const id of spec) if (!ops.has(id)) errors.push(`operation missing from profile: ${id}`);

  const grouped = new Map<string, number>();
  for (const g of profile.groups) {
    for (const id of g.operationIds) {
      if (!ops.has(id)) errors.push(`group ${g.id} references unknown operation: ${id}`);
      grouped.set(id, (grouped.get(id) ?? 0) + 1);
    }
  }
  for (const id of ops) {
    const n = grouped.get(id) ?? 0;
    if (n === 0) errors.push(`operation not grouped: ${id}`);
    if (n > 1) errors.push(`operation grouped ${n} times: ${id}`);
  }
  return errors.sort();
}
