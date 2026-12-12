import type { ApiGroup } from "@a2ui/shared-protocol";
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
