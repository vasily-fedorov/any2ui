import { ApiProfileSchema } from "@a2ui/shared-protocol";
import type { ApiProfile, OperationProfile } from "@a2ui/shared-protocol";
import type { ProfileOverrides } from "./artifacts";
import type { GeneratedProfile } from "./generated-profile";
import type { OperationInput } from "./parse-spec";
import type { Pass2Entry, Pass2Result } from "./pass2-discriminate";

/**
 * Everything the merge genuinely needs. The plan wrote
 * `mergeProfile(generated: ApiProfile, overrides)` because it treated pass 1's
 * output as an `ApiProfile`; the recorded ruling is that pass 1 emits
 * `GeneratedProfile`, which has no `method`/`path` and no `when`/`not`. So the
 * seam is explicit instead of pretending one type is the other:
 *
 * - `generated` — groups + pass-1 metadata (the artifact on disk),
 * - `discriminated` — pass 2's `when`/`not` (its own artifact),
 * - `operations` — the parsed spec, the only source of `method`/`path`.
 *
 * `overrides` stays the second, optional argument so a caller that has no human
 * edits reads naturally: `mergeProfile(base)`.
 */
export interface MergeBase {
  generated: GeneratedProfile;
  discriminated: Pass2Result;
  operations: readonly OperationInput[];
}

/**
 * Belt and braces: `ProfileOverridesSchema` already rejects these keys when an
 * overrides *file* is read, but `mergeProfile` is a public function and a caller
 * can hand-build the object. Corrupting the seam must fail loudly either way.
 */
const FORBIDDEN_OVERRIDE_KEYS = ["id", "method", "path", "manual"] as const;

const NOTES_LIMIT = 200;

function truncateNote(text: string): string {
  return text.length <= NOTES_LIMIT ? text : `${text.slice(0, NOTES_LIMIT - 1)}…`;
}

/** The existing text yields room to `extra`: truncating the join ate the marker. */
function appendNote(existing: string | undefined, extra: string): string {
  const marker = truncateNote(extra);
  if (existing === undefined || existing.length === 0) return marker;
  const separator = "; ";
  const room = NOTES_LIMIT - separator.length - marker.length;
  if (room <= 1) return marker;
  const base = existing.endsWith("…") ? existing.slice(0, -1) : existing;
  const head = base.length <= room ? base : `${base.slice(0, room - 1)}…`;
  return `${head}${separator}${marker}`;
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

/**
 * Generated profile + pass-2 text + parsed spec + human overrides -> the final,
 * runnable `ApiProfile`.
 *
 * Precedence per operation: generated metadata, then pass 2's `when`/`not`, then
 * overrides (which also stamp `manual: true`). `hidden` and `mergedInto` are
 * applied last: a merged-away operation stays in `operations` and in exactly one
 * group because the build invariants demand complete coverage — it is marked
 * hidden and its note names the survivor.
 *
 * Unknown ids anywhere in the overrides are an error, not a no-op: a typo in a
 * hand edit would otherwise silently do nothing and be discovered only when the
 * next agent picks the wrong tool.
 */
export function mergeProfile(base: MergeBase, overrides: ProfileOverrides = {}): ApiProfile {
  const byId = new Map(base.operations.map((op) => [op.id, op]));
  const specIds = sortedUnique(byId.keys());
  const generatedIds = sortedUnique(Object.keys(base.generated.operations));
  const pass2Ids = sortedUnique(Object.keys(base.discriminated));

  const notInSpec = sortedUnique(generatedIds.filter((id) => !byId.has(id)));
  const missingFromGenerated = sortedUnique(specIds.filter((id) => !base.generated.operations[id]));
  const missingFromPass2 = sortedUnique(generatedIds.filter((id) => base.discriminated[id] === undefined));
  const extraInPass2 = sortedUnique(pass2Ids.filter((id) => base.generated.operations[id] === undefined));
  if (notInSpec.length > 0 || missingFromGenerated.length > 0) {
    throw new Error(
      [
        "merge: generated profile does not match the spec",
        notInSpec.length > 0 ? `not in spec: ${notInSpec.join(", ")}` : "",
        missingFromGenerated.length > 0
          ? `missing from generated profile: ${missingFromGenerated.join(", ")}`
          : "",
      ]
        .filter((line) => line.length > 0)
        .join("; "),
    );
  }
  if (missingFromPass2.length > 0 || extraInPass2.length > 0) {
    throw new Error(
      [
        "merge: pass-2 output does not match the generated profile",
        missingFromPass2.length > 0 ? `missing: ${missingFromPass2.join(", ")}` : "",
        extraInPass2.length > 0 ? `unexpected: ${extraInPass2.join(", ")}` : "",
      ]
        .filter((line) => line.length > 0)
        .join("; "),
    );
  }

  const overrideOperations = overrides.operations ?? {};
  const unknownOverrideIds = sortedUnique(
    Object.keys(overrideOperations).filter((id) => !byId.has(id)),
  );
  const unknownHidden = sortedUnique((overrides.hidden ?? []).filter((id) => !byId.has(id)));
  const mergedInto = overrides.mergedInto ?? {};
  const unknownMerged = sortedUnique(
    [...Object.keys(mergedInto), ...Object.values(mergedInto)].filter((id) => !byId.has(id)),
  );
  const unknownIds = sortedUnique([...unknownOverrideIds, ...unknownHidden, ...unknownMerged]);
  if (unknownIds.length > 0) {
    throw new Error(`merge: overrides reference unknown operations: ${unknownIds.join(", ")}`);
  }

  for (const [id, patch] of Object.entries(overrideOperations)) {
    const forbidden = FORBIDDEN_OVERRIDE_KEYS.filter((key) => key in patch);
    if (forbidden.length > 0) {
      throw new Error(`merge: override for ${id} sets ${forbidden.join(", ")}, which is not editable`);
    }
  }

  const operations: Record<string, OperationProfile> = {};
  for (const id of sortedUnique([...generatedIds])) {
    const input = byId.get(id);
    const generated = base.generated.operations[id];
    const discriminated = base.discriminated[id] as Pass2Entry;
    if (input === undefined || generated === undefined) {
      throw new Error(`merge: internal gap for ${id}`);
    }

    let notes = generated.notes;
    if (discriminated.notes !== undefined) notes = appendNote(notes, discriminated.notes);

    const operation: OperationProfile = {
      id,
      method: input.method,
      path: input.path,
      usefulness: generated.usefulness ?? "rare",
      effect: generated.effect ?? "read",
      adminOnly: generated.adminOnly ?? false,
      requires: [...(generated.requires ?? [])],
      when: discriminated.when,
      not: discriminated.not,
      aliases: [...(generated.aliases ?? [])],
      intents: [...(generated.intents ?? [])],
    };
    if (notes !== undefined) operation.notes = notes;
    operations[id] = operation;
  }

  // Human overrides last, and stamped: the artifact must be reviewable as
  // "these fields did not come from the model".
  for (const [id, patch] of Object.entries(overrideOperations)) {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      (operations[id] as Record<string, unknown>)[key] = value;
    }
    // Defaults the override may have removed (e.g. `requires` set to undefined
    // is skipped above); stamping happens after so it always wins.
    operations[id]!.manual = true;
  }
  for (const id of overrides.hidden ?? []) {
    operations[id]!.hidden = true;
  }
  for (const [from, to] of Object.entries(mergedInto)) {
    const operation = operations[from]!;
    operation.hidden = true;
    operation.notes = appendNote(operation.notes, `merged into ${to}`);
  }

  return ApiProfileSchema.parse({
    version: 1,
    targetId: base.generated.targetId,
    specHash: base.generated.specHash,
    promptVersion: base.generated.promptVersion,
    model: base.generated.model,
    generatedAt: base.generated.generatedAt,
    groups: base.generated.groups,
    operations,
  });
}
