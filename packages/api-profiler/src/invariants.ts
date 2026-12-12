import { checkProfileInvariants } from "@a2ui/shared-protocol";
import type { ApiProfile } from "@a2ui/shared-protocol";
import { PASS2_NOT_LIMIT, PASS2_WHEN_LIMIT } from "./pass2-discriminate";

/**
 * Every reason the profile cannot be served, sorted, `[]` when runnable.
 *
 * The four build invariants live in `shared-protocol` (they are also what the
 * server checks on load); this adds the two things that only matter at build
 * time and would otherwise reach a running server: a `when` that is present but
 * blank, and duplicate group ids (which would make `groups` ambiguous for the
 * group map).
 */
export function profileViolations(profile: ApiProfile, specIds: readonly string[]): string[] {
  const violations = [...checkProfileInvariants(profile, specIds)];

  for (const [id, operation] of Object.entries(profile.operations)) {
    if (operation.when.trim().length === 0) violations.push(`operation has blank when: ${id}`);
    if (operation.when.length > PASS2_WHEN_LIMIT) violations.push(`operation when is too long: ${id}`);
    if (operation.not.length > PASS2_NOT_LIMIT) violations.push(`operation not is too long: ${id}`);
  }

  const groupCounts = new Map<string, number>();
  for (const group of profile.groups) {
    groupCounts.set(group.id, (groupCounts.get(group.id) ?? 0) + 1);
  }
  for (const [id, count] of groupCounts) {
    if (count > 1) violations.push(`duplicate group id ${id} (${count} times)`);
  }

  return violations.sort();
}

/**
 * The build gate: a violation is an error with the exact orphan list, never a
 * warning that lets a half-mapped profile reach a server.
 */
export function assertRunnable(profile: ApiProfile, specIds: readonly string[]): void {
  const violations = profileViolations(profile, specIds);
  if (violations.length === 0) return;
  throw new Error(`profile is not runnable:\n${violations.join("\n")}`);
}
