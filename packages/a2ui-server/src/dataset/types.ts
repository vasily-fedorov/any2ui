/**
 * The result digest the model is allowed to see (design §6.4).
 *
 * Rows never enter the prompt: a read result is stored in a dataset and only
 * this summary — where the rows live, how many there are, which fields they
 * carry — travels to the model, which then renders a layout that references the
 * dataset path. `packages/a2ui-server/src/dataset/store.ts` (Task 7) produces
 * these; the prompt assembler only renders them.
 *
 * Optional fields stay optional here on purpose: `filtersSeen` is absent when
 * the caller did not observe filters, and inventing `{}` would add prompt bytes
 * that change per turn for no information.
 */
export interface ResultDigest {
  /** Dataset key, e.g. `result:GetPets:7f3a`. */
  ref: string;
  operationId: string;
  count: number;
  /** Union of the keys across rows. */
  fields: string[];
  /** Up to five rows, for the model to describe without seeing everything. */
  sample: unknown[];
  filtersSeen?: Record<string, unknown[]>;
  truncated: boolean;
}
