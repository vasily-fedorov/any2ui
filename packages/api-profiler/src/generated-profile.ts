import { GroupSchema, OperationProfileSchema } from "@a2ui/shared-protocol";
import type { ApiGroup } from "@a2ui/shared-protocol";
import { z } from "zod";
import type { Pass1Operations } from "./pass1-cartography";

/**
 * The pass-1 generator artifact. Pass 2 consumes *this*, not `ApiProfile`:
 * `when`/`not` are pass-2 output, so emitting them here (even empty) would be
 * fabricated data. `ApiProfileSchema` cannot validate it for the same reason;
 * the CLI validates an in-memory invariant view instead and never writes that
 * view to disk.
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

/**
 * A stored artifact must never be trusted by shape alone: a truncated or
 * hand-edited file would otherwise feed a half-populated profile into the merge.
 *
 * `requires`/`aliases`/`intents` use `removeDefault()` even though this is our
 * own output: a file missing them did not come from pass 1, and silently
 * defaulting would hide that. `manual`/`hidden` are `z.never()` for the same
 * reason pass 1 rejects them from the model — they belong in the overrides file.
 */
const GeneratedOperationSchema = OperationProfileSchema.omit({
  id: true,
  method: true,
  path: true,
  when: true,
  not: true,
  manual: true,
  hidden: true,
}).extend({
  requires: OperationProfileSchema.shape.requires.removeDefault(),
  aliases: OperationProfileSchema.shape.aliases.removeDefault(),
  intents: OperationProfileSchema.shape.intents.removeDefault(),
  manual: z.never({ message: "manual belongs in the overrides file" }).optional(),
  hidden: z.never({ message: "hidden belongs in the overrides file" }).optional(),
});

export const GeneratedProfileSchema = z
  .object({
    version: z.literal(1),
    targetId: z.string().min(1),
    specHash: z.string().min(1),
    promptVersion: z.string().min(1),
    model: z.string().min(1),
    generatedAt: z.string().min(1),
    openapi: z
      .object({
        title: z.string(),
        version: z.string(),
        serverUrl: z.string().nullable(),
      })
      .strict(),
    groups: z.array(GroupSchema).min(1),
    operations: z.record(z.string(), GeneratedOperationSchema),
  })
  .strict();
