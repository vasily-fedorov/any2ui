/**
 * Pure view-model helpers for the five workspace widgets.
 *
 * They live outside the `.tsx` files so the table formatter and the form-error
 * mapping can be tested without a DOM: the React rendering is verified in a
 * browser instead, which is the only place a hook or a custom element is real.
 */

export type ColumnType = "text" | "number" | "date" | "status" | "currency";

export type Tone = "ok" | "warn" | "danger" | "neutral";

export interface StatusCell {
  label: string;
  tone: Tone;
}

export type CellValue = string | StatusCell;

export type Row = Record<string, unknown>;

export interface FieldError {
  field: string;
  message: string;
}

const CURRENCY = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const NUMBER = new Intl.NumberFormat("en-US");
const DATE = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });

const OK_STATUSES = new Set([
  "available",
  "active",
  "alive",
  "approved",
  "completed",
  "delivered",
  "done",
  "healthy",
  "ok",
  "paid",
  "success",
]);

const WARN_STATUSES = new Set([
  "degraded",
  "in progress",
  "paused",
  "pending",
  "processing",
  "queued",
  "scheduled",
  "waiting",
]);

const DANGER_STATUSES = new Set([
  "blocked",
  "cancelled",
  "canceled",
  "dead",
  "down",
  "error",
  "expired",
  "failed",
  "rejected",
  "sold",
  "unavailable",
]);

/**
 * Readable status text and a tone the table and the health card both colour by.
 *
 * The label only lifts the first letter: `in_review` becomes `In review`, not
 * `In Review`, because the source value is an identifier, not a title.
 */
export function statusOf(value: unknown): StatusCell {
  const raw = String(value).trim();
  const spaced = raw.replace(/[_-]+/g, " ").toLowerCase();
  const label = spaced.length === 0 ? spaced : spaced.charAt(0).toUpperCase() + spaced.slice(1);
  const tone: Tone = OK_STATUSES.has(spaced)
    ? "ok"
    : WARN_STATUSES.has(spaced)
      ? "warn"
      : DANGER_STATUSES.has(spaced)
        ? "danger"
        : "neutral";
  return { label, tone };
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * The comparator one column sorts by.
 *
 * TanStack's `basic` compares raw values, so a column whose numbers arrive as
 * strings (`"10"` vs `"9"`, which is what a JSON dataset gives us) sorts
 * lexicographically and reads as a defect in the table. Coercing through the same
 * helpers `formatCell` uses keeps the order consistent with what the reader sees.
 */
export function compareCells(left: unknown, right: unknown, type: ColumnType = "text"): number {
  if (left === right) return 0;
  // Both nullish is `0`, not "left is greater": returning 1 in each direction would
  // make the comparator non-antisymmetric, which is a comparator bug even when the
  // two cells render identically.
  if (left === undefined || left === null) {
    return right === undefined || right === null ? 0 : 1;
  }
  if (right === undefined || right === null) return -1;
  if (type === "number" || type === "currency") {
    const leftNumber = asNumber(left);
    const rightNumber = asNumber(right);
    if (leftNumber !== null && rightNumber !== null) return leftNumber - rightNumber;
  }
  if (type === "date") {
    const leftTime = asTime(left);
    const rightTime = asTime(right);
    if (leftTime !== null && rightTime !== null) return leftTime - rightTime;
  }
  return String(left).localeCompare(String(right), "en-US", { numeric: true });
}

function asTime(value: unknown): number | null {
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.getTime();
}

/**
 * A nested record's readable text.
 *
 * `String({...})` would print `[object Object]`, which tells the reader nothing.
 * A record with a `name`, `label` or `title` is almost always a reference to an
 * entity (a category, a tag), so that string is the useful part; anything else
 * falls back to compact JSON so the value stays inspectable instead of lost.
 */
function objectText(value: unknown): string {
  if (typeof value !== "object" || value === null) return String(value);
  const record = value as Record<string, unknown>;
  for (const key of ["name", "label", "title"]) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim() !== "") return candidate;
  }
  return JSON.stringify(value);
}

/**
 * One table cell as text, or as a label plus tone for a status column.
 *
 * A missing value is an em dash for every type. An unparseable date or currency
 * keeps its original text instead of fabricating a date or a zero, so a bad
 * server value is visible rather than silently corrected.
 */
export function formatCell(value: unknown, type: ColumnType = "text"): CellValue {
  if (value === undefined || value === null) return "—";
  switch (type) {
    case "currency": {
      const amount = asNumber(value);
      return amount === null ? String(value) : CURRENCY.format(amount);
    }
    case "number": {
      const amount = asNumber(value);
      return amount === null ? String(value) : NUMBER.format(amount);
    }
    case "date": {
      const date = value instanceof Date ? value : new Date(String(value));
      return Number.isNaN(date.getTime()) ? String(value) : DATE.format(date);
    }
    case "status":
      return statusOf(value);
    case "text":
      return Array.isArray(value)
        ? value.map(objectText).join(", ")
        : objectText(value);
  }
}

/**
 * The array branch of `DataTable.rows`, or an empty list.
 *
 * The server's schema allows either literal rows or a `{ "@path": ... }`
 * binding. The binder unwraps a live binding before the view sees it, but a
 * missing path degrades to the binding object itself; rendering that object as
 * a row would be worse than showing the empty state.
 */
export function resolveRows(value: unknown): Row[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is Row => typeof entry === "object" && entry !== null && !Array.isArray(entry));
}

/**
 * Splits execute `fieldErrors` into errors owned by a known field and errors
 * that name nothing the form can highlight.
 *
 * Both halves are returned: a server field the client did not build (a typo, a
 * renamed parameter) must still reach the human, so it cannot be dropped just
 * because no input exists to mark invalid.
 */
export function partitionFieldErrors(
  fields: readonly { name: string }[],
  errors: readonly FieldError[],
): { byField: Record<string, string>; unknown: FieldError[] } {
  const known = new Set(fields.map((field) => field.name));
  const byField: Record<string, string> = {};
  const unknown: FieldError[] = [];
  for (const error of errors) {
    if (error.field !== "" && known.has(error.field)) {
      byField[error.field] = error.message;
    } else {
      unknown.push(error);
    }
  }
  return { byField, unknown };
}

/**
 * Identity for a value across renders, keyed by its content.
 *
 * The A2UI renderer rebuilds arrays and objects of a resolved prop on every pass,
 * so a table's `data` is a new array even when nothing changed. TanStack keys its
 * row models on that identity and the surface then re-renders forever, so the
 * component needs a value that keeps its reference while the content is equal.
 */
export interface StableCell<T> {
  signature: string;
  value: T;
}

/** The previous cell when the content is unchanged, else a cell holding the new value. */
export function stabilize<T>(previous: StableCell<T> | null, value: T): StableCell<T> {
  const signature = JSON.stringify(value);
  return previous !== null && previous.signature === signature ? previous : { signature, value };
}

/** Tailwind text colour for a tone; the class strings stay literal for the scanner. */
export function toneText(tone: Tone): string {
  switch (tone) {
    case "ok":
      return "text-ok";
    case "warn":
      return "text-warn";
    case "danger":
      return "text-danger";
    case "neutral":
      return "text-muted";
  }
}

/** Visual label for a value without a JSON representation. */
export function displayValue(value: unknown): string {
  if (value === undefined) return "—";
  if (value === null) return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}
