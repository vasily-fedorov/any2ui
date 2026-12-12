import { OperationProfileSchema } from "@a2ui/shared-protocol";
import type { OperationProfile } from "@a2ui/shared-protocol";
import { z } from "zod";
import { PASS2_NOT_LIMIT, PASS2_WHEN_LIMIT, PASS2_PROMPT_VERSION } from "./pass2-discriminate";
import type { Pass2Result } from "./pass2-discriminate";

/** Suffixes the CLI treats as the generators' two artifacts. */
export const GENERATED_SUFFIX = ".generated.json";
export const DISCRIMINATED_SUFFIX = ".discriminated.json";

/**
 * Pass 2's persisted artifact, next to the pass-1 one.
 *
 * It is a separate file *because* it has its own cache key: pass 1 and pass 2
 * are separate LLM calls with separate prompt versions, and re-running only one
 * of them (a prompt tweak in pass 2) must not invalidate the other's work.
 * The merge consumes both artifacts; neither is the final profile.
 */
export const Pass2EntrySchema = z
  .object({
    when: z.string().min(1).max(PASS2_WHEN_LIMIT),
    not: z.string().max(PASS2_NOT_LIMIT),
    notes: z.string().min(1).optional(),
  })
  .strict();

export const DiscriminatedProfileSchema = z
  .object({
    version: z.literal(1),
    targetId: z.string().min(1),
    specHash: z.string().min(1),
    promptVersion: z.literal(PASS2_PROMPT_VERSION),
    model: z.string().min(1),
    generatedAt: z.string().min(1),
    operations: z.record(z.string(), Pass2EntrySchema),
  })
  .strict();

/**
 * Inferred from the schema rather than hand-written: with
 * `exactOptionalPropertyTypes`, a hand-written `notes?: string` and the schema's
 * `notes?: string | undefined` are not mutually assignable, and the artifact is
 * what reaches disk, so the schema is the source of truth.
 */
export type DiscriminatedProfile = z.infer<typeof DiscriminatedProfileSchema>;

/** What a run must match to reuse an artifact on disk. */
export interface CacheKey {
  targetId: string;
  specHash: string;
  model: string;
  promptVersion: string;
}

export type ReuseDecision = { reuse: true } | { reuse: false; reason: string };

const KEY_FIELDS = ["targetId", "specHash", "model", "promptVersion"] as const;

/**
 * Content-addressed reuse: an artifact is reusable exactly when every field of
 * the cache key matches. The mismatch is named field by field so the CLI can say
 * *why* it re-ran instead of a bare "regenerating".
 */
export function canReuse(
  existing: CacheKey | undefined,
  wanted: CacheKey,
  artifact: string,
): ReuseDecision {
  if (existing === undefined) return { reuse: false, reason: `no usable ${artifact} on disk` };
  const differing = KEY_FIELDS.filter((field) => existing[field] !== wanted[field]);
  if (differing.length === 0) return { reuse: true };
  return {
    reuse: false,
    reason: differing
      .map((field) => `${field} ${shortValue(existing[field])} != ${shortValue(wanted[field])}`)
      .join(", "),
  };
}

function shortValue(value: string): string {
  return value.length > 24 ? `${value.slice(0, 24)}…` : value;
}

/**
 * `profiles/petstore.generated.json` -> `profiles/petstore.discriminated.json`.
 * An `--out` that does not use the conventional suffix still keeps its stem, so
 * the two artifacts of one run never overwrite each other.
 */
export function discriminatedPathFor(generatedOut: string): string {
  if (generatedOut.endsWith(GENERATED_SUFFIX)) {
    return `${generatedOut.slice(0, -GENERATED_SUFFIX.length)}${DISCRIMINATED_SUFFIX}`;
  }
  if (generatedOut.endsWith(".json")) {
    return `${generatedOut.slice(0, -".json".length)}${DISCRIMINATED_SUFFIX}`;
  }
  return `${generatedOut}${DISCRIMINATED_SUFFIX}`;
}

/**
 * Empty arrays and objects are the common hand-edit leftovers; the schema is
 * strict, so they are rejected rather than silently accepted.
 *
 * `id` is omitted (it is the record key, and the merge rejects it as an edit)
 * and the defaulted fields are re-declared with `removeDefault()`. Without that,
 * a hand edit touching only `when` would arrive with `not: ""` filled in by the
 * default and silently wipe pass 2's discrimination text.
 */
const OverridableOperationSchema = OperationProfileSchema.omit({ id: true })
  .extend({
    requires: OperationProfileSchema.shape.requires.removeDefault(),
    aliases: OperationProfileSchema.shape.aliases.removeDefault(),
    intents: OperationProfileSchema.shape.intents.removeDefault(),
    not: OperationProfileSchema.shape.not.removeDefault(),
  })
  .partial();

export const ProfileOverridesSchema = z
  .object({
    operations: z.record(z.string(), OverridableOperationSchema).optional(),
    hidden: z.array(z.string().min(1)).optional(),
    mergedInto: z.record(z.string(), z.string().min(1)).optional(),
  })
  .strict();

/** Matches the plan's signature verbatim; the schema above validates files. */
export interface ProfileOverrides {
  operations?: Record<string, Partial<OperationProfile>>;
  hidden?: string[];
  mergedInto?: Record<string, string>;
}
