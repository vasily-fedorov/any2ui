import type { FormField } from "./session";

/**
 * Compact render description the LLM produces instead of raw A2UI components.
 * `packages/a2ui-server/src/render/view.ts` expands it into components +
 * dataModel. Kept deliberately flat: `type` selects the widget, every other
 * property is optional and only meaningful for some widgets.
 */
export interface ViewSpec {
  type: "table" | "record" | "form" | "confirm" | "health" | "text";
  title?: string;
  summary?: string;
  /** Dataset key whose rows back a table widget. */
  datasetKey?: string;
  /** A2UI data path for rows, e.g. `/datasets/pets/rows`. */
  rowsPath?: string;
  columns?: Array<{ key: string; label: string }>;
  rowAction?: { event: string; idField: string };
  /** Fields shown by form / record widgets. */
  fields?: FormField[];
  /** Whether a submit action is required, for form widgets. */
  submitLabel?: string;
}
