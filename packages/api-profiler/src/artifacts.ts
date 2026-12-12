import { OperationProfileSchema } from "@a2ui/shared-protocol";
import type { OperationProfile } from "@a2ui/shared-protocol";
import { z } from "zod";
import type { GeneratedProfile } from "./generated-profile";
import { PASS2_NOT_LIMIT, PASS2_WHEN_LIMIT } from "./pass2-discriminate";
import { sha256Hex } from "./sha256";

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
    /**
     * Deliberately *not* a literal of `PASS2_PROMPT_VERSION`: a prompt bump must
     * leave the stored file parseable. `canReusePass2` compares it, so a stale
     * pass 2 is regenerated on its own instead of becoming an invalid artifact
     * (which would force `--force` and re-buy pass 1).
     */
    promptVersion: z.string().min(1),
    model: z.string().min(1),
    generatedAt: z.string().min(1),
    /**
     * The pass-1 envelope this text was derived from. Optional so an artifact
     * written before provenance existed still parses: it is then stale (and
     * `canReusePass2` names the missing field) so pass 2 alone regenerates. The
     * merge refuses to combine an artifact whose provenance does not match, so
     * stale text can never be inherited silently.
     */
    pass1PromptVersion: z.string().min(1).optional(),
    pass1SpecHash: z.string().min(1).optional(),
    pass1OperationsHash: z.string().min(1).optional(),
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

/**
 * Pass 2 additionally pins the pass-1 artifact it was derived from. Without
 * that, a forced pass-1 re-run (or a hand-edited pass-1 file with an unchanged
 * `specHash`) leaves pass-2 text described against metadata that no longer
 * exists, and the merge inherits the stale values.
 */
export interface Pass2Key extends CacheKey {
  pass1PromptVersion: string;
  pass1SpecHash: string;
  pass1OperationsHash: string;
}

export type ReuseDecision = { reuse: true } | { reuse: false; reason: string };

const KEY_FIELDS = ["targetId", "specHash", "model", "promptVersion"] as const;

const PASS2_KEY_FIELDS = [
  "targetId",
  "specHash",
  "model",
  "promptVersion",
  "pass1PromptVersion",
  "pass1SpecHash",
  "pass1OperationsHash",
] as const;

function shortValue(value: string | undefined): string {
  if (value === undefined) return "(missing)";
  return value.length > 24 ? `${value.slice(0, 24)}…` : value;
}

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

/**
 * Reuse decision for the pass-2 artifact: the same key as pass 1 plus the pass-1
 * provenance. A stale, missing-provenance, or prompt-bumped pass 2 regenerates
 * pass 2 alone; the pass-1 call is never part of this decision, so it survives.
 */
export function canReusePass2(
  existing: DiscriminatedProfile | undefined,
  wanted: Pass2Key,
  artifact: string,
): ReuseDecision {
  if (existing === undefined) return { reuse: false, reason: `no usable ${artifact} on disk` };
  const current: Record<string, string | undefined> = {
    targetId: existing.targetId,
    specHash: existing.specHash,
    model: existing.model,
    promptVersion: existing.promptVersion,
    pass1PromptVersion: existing.pass1PromptVersion,
    pass1SpecHash: existing.pass1SpecHash,
    pass1OperationsHash: existing.pass1OperationsHash,
  };
  const differing = PASS2_KEY_FIELDS.filter((field) => current[field] !== wanted[field]);
  if (differing.length === 0) return { reuse: true };
  return {
    reuse: false,
    reason: differing
      .map((field) => `${field} ${shortValue(current[field])} != ${shortValue(wanted[field])}`)
      .join(", "),
  };
}

/**
 * Content hash of pass 1's operations, canonicalised by sorted id so the value
 * is identical whether it is hashed in memory or re-read from the artifact file
 * (JSON object order is not a contract). It is what lets the merge tell "pass 2
 * was derived from this exact pass-1 output" from "from an older one".
 */
export function hashOperations(operations: Record<string, unknown>): string {
  const canonical = Object.keys(operations)
    .sort()
    .map((id) => [id, operations[id]] as const);
  return sha256Hex(JSON.stringify(canonical));
}

/**
 * Everything that must hold for the two artifacts to describe the same run.
 * Returned as named gaps rather than a boolean so the merge error names the
 * field that diverged and therefore the fix (`re-run profile`).
 */
export function pass2ProvenanceGaps(
  generated: GeneratedProfile,
  discriminated: DiscriminatedProfile,
): string[] {
  const gaps: string[] = [];
  const compare = (field: string, actual: string | undefined, expected: string): void => {
    if (actual === undefined) gaps.push(`${field} is missing`);
    else if (actual !== expected) {
      gaps.push(`${field} ${shortValue(actual)} != ${shortValue(expected)}`);
    }
  };
  compare("targetId", discriminated.targetId, generated.targetId);
  compare("specHash", discriminated.specHash, generated.specHash);
  compare("model", discriminated.model, generated.model);
  compare("pass1PromptVersion", discriminated.pass1PromptVersion, generated.promptVersion);
  compare("pass1SpecHash", discriminated.pass1SpecHash, generated.specHash);
  compare(
    "pass1OperationsHash",
    discriminated.pass1OperationsHash,
    hashOperations(generated.operations),
  );
  return gaps;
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
 * strict, so they are rejected rather than silently accepted. `strict()` also
 * means a misspelled key (`wheen`) or a field that is not editable here (`id`,
 * `method`, `path`, `manual`, `hidden`) fails at parse time instead of being
 * stripped and merged as a no-op.
 *
 * `id` is omitted (it is the record key) and the defaulted fields are
 * re-declared with `removeDefault()`. Without that, a hand edit touching only
 * `when` would arrive with `not: ""` filled in by the default and silently wipe
 * pass 2's discrimination text.
 */
const OverridableOperationSchema = OperationProfileSchema.omit({
  id: true,
  method: true,
  path: true,
  manual: true,
  hidden: true,
})
  .extend({
    requires: OperationProfileSchema.shape.requires.removeDefault(),
    aliases: OperationProfileSchema.shape.aliases.removeDefault(),
    intents: OperationProfileSchema.shape.intents.removeDefault(),
    not: OperationProfileSchema.shape.not.removeDefault(),
  })
  .partial()
  .strict();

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

