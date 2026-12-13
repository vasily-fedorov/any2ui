import Ajv2020 from "ajv/dist/2020";
import type { ErrorObject, ValidateFunction } from "ajv/dist/2020";
import addFormats from "ajv-formats";
import basicCatalogData from "./data/basic-catalog.json" with { type: "json" };
import commonTypesData from "./data/common-types.json" with { type: "json" };

/**
 * The A2UI catalog the server publishes and validates against (design §4.1–4.2).
 *
 * The basic-catalog and common-types documents are vendored, byte-identical
 * copies from `@a2ui/web_core@0.18.0`; see `data/README.md` for provenance. The
 * package does not expose its schema JSON through `exports`, so importing them
 * is not an option and re-deriving them from the runtime catalog code would
 * drift silently.
 */

/** `catalogId` sent in `createSurface` and used to resolve every component ref. */
export const CATALOG_ID = "https://a2ui.local/catalogs/a2ui/v1/catalog.json";

/**
 * The id a relative ref inside `common-types.json` resolves to.
 *
 * `new URL("common_types.json", catalogId)` is a *host* global and source files
 * must stay free of those (only `src/runtime.ts` may touch them), so the sibling
 * id is derived with plain string slicing: drop the last path segment, append the
 * file name. The ref trap this guards is real and is documented at
 * `registerSchemas` below.
 */
function siblingId(baseId: string, fileName: string): string {
  const lastSlash = baseId.lastIndexOf("/");
  return `${baseId.slice(0, lastSlash + 1)}${fileName}`;
}

/**
 * A JSON Schema fragment. Structural and open: the catalog is data, and
 * narrowing it to a generated type would only add ceremony around `$ref`s.
 */
export type JsonSchema = Record<string, unknown>;

/** The wire-facing catalog document (design §4.2). */
export interface CatalogDoc {
  catalogId: string;
  protocolVersion: "1.0";
  /** Every renderable component, basic and custom, keyed by its `component` value. */
  components: Record<string, JsonSchema>;
  /** Reserved for A2UI function definitions; this catalog declares none. */
  functions: Record<string, JsonSchema>;
}

/**
 * Copy-on-write spread of the vendored JSON, with our five components merged
 * in. The vendored files stay untouched on disk, so re-copying them after a
 * `web_core` upgrade is a byte-for-byte drop-in.
 */
const CUSTOM_COMPONENTS: Record<string, JsonSchema> = {
  // Design §4.2, verbatim property lists. `id` is deliberately not declared:
  // the basic components do not declare it either, and none of these schemas
  // sets `additionalProperties: false` at the root, so the wire envelope's
  // `id` validates alongside the component's own fields.
  DataTable: {
    type: "object",
    description:
      "A table over a dataset, one row per record, with an optional per-row selection action.",
    properties: {
      component: { const: "DataTable" },
      columns: {
        type: "array",
        description: "Columns in display order.",
        items: {
          type: "object",
          properties: {
            key: { type: "string", description: "Path into the row object." },
            label: { type: "string" },
            type: { enum: ["text", "number", "date", "status", "currency"] },
          },
          required: ["key", "label"],
        },
      },
      rows: {
        description: "Ready-made rows, or a binding to an array in the data model.",
        oneOf: [
          { type: "array", items: { type: "object" } },
          {
            type: "object",
            properties: { "@path": { type: "string" } },
            required: ["@path"],
            additionalProperties: false,
          },
        ],
      },
      rowAction: {
        type: "object",
        description: "Event emitted when a row is clicked.",
        properties: {
          event: { type: "string" },
          idField: { type: "string", default: "id" },
        },
        required: ["event"],
      },
      emptyText: { type: "string" },
    },
    required: ["component", "columns", "rows"],
  },
  RecordCard: {
    type: "object",
    description:
      "One entity's identifying fields and details, with optional follow-up actions.",
    properties: {
      component: { const: "RecordCard" },
      title: { $ref: "common_types.json#/$defs/DynamicString" },
      subtitle: { $ref: "common_types.json#/$defs/DynamicString" },
      fields: {
        type: "array",
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            value: { type: ["string", "number", "boolean", "null"] },
            emphasis: { enum: ["normal", "warning", "danger"] },
          },
          required: ["label", "value"],
        },
      },
      sections: {
        type: "array",
        description: "Additional titled groups of fields.",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            fields: { type: "array", items: { type: "object" } },
          },
          required: ["title", "fields"],
        },
      },
      actions: { $ref: "common_types.json#/$defs/ChildList" },
    },
    required: ["component", "title", "fields"],
  },
  FormCard: {
    type: "object",
    description:
      "A form that collects the parameters an operation is missing and submits them as one proposal.",
    properties: {
      component: { const: "FormCard" },
      title: { type: "string" },
      description: { type: "string" },
      fields: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "API parameter name." },
            label: { type: "string" },
            type: { enum: ["text", "number", "date", "select", "textarea", "checkbox"] },
            required: { type: "boolean" },
            options: {
              type: "array",
              items: {
                type: "object",
                properties: { value: {}, label: { type: "string" } },
              },
            },
            default: {},
            help: { type: "string" },
          },
          required: ["name", "label", "type"],
        },
      },
      readonlyFields: {
        type: "array",
        description: "Fields known from context; shown but not editable.",
        items: { type: "object" },
      },
      submitLabel: { type: "string" },
      submitAction: {
        type: "object",
        properties: {
          event: { type: "string" },
          proposalId: { type: "string" },
        },
        required: ["event", "proposalId"],
      },
    },
    required: ["component", "fields", "submitAction"],
  },
  ConfirmCard: {
    type: "object",
    description:
      "Confirmation of a frozen write request, with a field-by-field diff before it runs.",
    properties: {
      component: { const: "ConfirmCard" },
      proposalId: { type: "string", description: "Identifier of the frozen request." },
      title: { type: "string" },
      summary: { type: "string" },
      operation: { type: "string", description: "Target API operationId." },
      method: { type: "string" },
      path: { type: "string" },
      diff: {
        type: "array",
        description: "Fields being changed: before → after.",
        items: {
          type: "object",
          properties: {
            field: { type: "string" },
            from: {},
            to: {},
            sensitive: { type: "boolean" },
          },
          required: ["field", "to"],
        },
      },
      destructive: { type: "boolean" },
      confirmAction: {
        type: "object",
        properties: { event: { type: "string" }, proposalId: { type: "string" } },
        required: ["event", "proposalId"],
      },
      cancelLabel: { type: "string" },
    },
    required: ["component", "title", "proposalId", "confirmAction"],
  },
  HealthCard: {
    type: "object",
    description: "Target API health: status, version, latency and the checked path.",
    properties: {
      component: { const: "HealthCard" },
      status: { enum: ["ok", "degraded", "down", "unknown"] },
      version: { type: ["string", "null"] },
      latencyMs: { type: ["number", "null"] },
      httpStatus: { type: ["number", "null"] },
      message: { type: "string" },
      checkedPath: { type: "string" },
      docsUrl: { type: ["string", "null"] },
    },
    required: ["component", "status", "message"],
  },
};

/**
 * The full catalog schema: the vendored document, re-identified as *our*
 * catalog, plus the five custom components.
 *
 * `$id` is rewritten deliberately. Relative refs inside the document
 * (`common_types.json#/$defs/...`) resolve against `$id`, so hosting the doc at
 * the published URL makes every one of those refs resolve inside the same URL
 * space as the sibling schema registered below. Keeping the upstream `$id`
 * while claiming the local `catalogId` would leave the two disagreeing and the
 * refs pointing at a URL the client never sees.
 */
const mergedComponents: Record<string, JsonSchema> = {
  ...basicCatalogData.components,
  ...CUSTOM_COMPONENTS,
};

const catalogSchema: JsonSchema = {
  ...basicCatalogData,
  $id: CATALOG_ID,
  catalogId: CATALOG_ID,
  components: mergedComponents,
};

/**
 * `common_types.json` re-identified into the catalog's URL space.
 *
 * THE REF TRAP, measured against `@a2ui/web_core@0.18.0`:
 *
 * - The catalog's refs are `common_types.json#/$defs/...`; resolved against its
 *   `$id` (`.../catalogs/basic/catalog.json`) that is
 *   `.../catalogs/basic/common_types.json`.
 * - The file declares `$id` `.../v1_0/common_types.json` — a different URL.
 *   Registering it as-is makes **17 of 18** basic components fail to compile
 *   with `can't resolve reference common_types.json#/$defs/DynamicString`.
 * - Registering it *under* the resolved sibling id repairs those 17 but leaves
 *   **12**: `common_types.json` refs `catalog.json#/$defs/anyFunction`, resolved
 *   against its own (upstream) `$id`, which no registered document hosts.
 * - Re-identifying both documents into one URL space yields **18/18**.
 *
 * Do not "fix" this back to `commonTypesData.$id`: that is the regression. The
 * test `all 18 basic components compile` is the guard.
 */
const COMMON_TYPES_ID = siblingId(CATALOG_ID, "common_types.json");
const commonTypesSchema: JsonSchema = { ...commonTypesData, $id: COMMON_TYPES_ID };

/**
 * The merged schema documents, by the file name a relative `$ref` uses.
 *
 * `schema-walk.ts` resolves refs against these instead of against ajv, so it
 * sees exactly the component map the validators were compiled from — custom
 * components included. Exported as the same object ajv registers, not a copy:
 * a second spread would be a drift risk.
 */
export const catalogDocument: JsonSchema = catalogSchema;
export const commonTypesDocument: JsonSchema = commonTypesSchema;

/**
 * Ajv, draft 2020-12 (both vendored files declare that `$schema`).
 *
 * `strict: false` because the catalog carries A2UI's own root keywords
 * (`protocolVersion`, `catalogId`, `instructions`) which are not JSON Schema
 * keywords; strict mode rejects them as unknown.
 *
 * Formats are registered explicitly: the catalog constrains `min`/`max` in
 * `DateTimeInput` with `format: date|time|date-time`, and without them ajv
 * ignores those constraints with a warning and silently accepts any string.
 *
 * `time` and `date-time` use ajv-formats' `iso-time` / `iso-date-time` modes,
 * which make the timezone offset optional. RFC 3339 requires an offset, but the
 * catalog's own description says only "ISO 8601", which permits a local time —
 * and a model writing `min: "13:45:00"` for a time picker is doing the right
 * thing. Rejecting it forced a `Z` that means something different. `date` stays
 * strict: a calendar date has no offset to omit.
 */
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addFormat("time", addFormats.get("iso-time"));
ajv.addFormat("date-time", addFormats.get("iso-date-time"));
ajv.addSchema(commonTypesSchema);
ajv.addSchema(catalogSchema);

/**
 * The published catalog document. Built from the same component map the
 * validator uses, so a component can never be renderable but unvalidated (or
 * the reverse).
 */
export const catalog: CatalogDoc = {
  catalogId: CATALOG_ID,
  protocolVersion: "1.0",
  components: mergedComponents,
  functions: {},
};

/**
 * ASCII comparators, never `localeCompare`: the summary feeds `prefixHash`, and
 * a locale-dependent order would change the prompt bytes on another host.
 */
function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Sorted names of the components the vendored catalog ships. */
export const basicComponentNames: readonly string[] = Object.keys(
  basicCatalogData.components,
).sort(asciiCompare);

/** Sorted names of every component in the published catalog. */
export const catalogComponentNames: readonly string[] = Object.keys(catalog.components).sort(
  asciiCompare,
);

/**
 * One-line purposes for the components that carry no `description` upstream.
 *
 * Fifteen of the eighteen basic schemas are undescribed, so a summary derived
 * from `description` alone would be blank for most of the catalog. These are
 * curated, not generated, and must stay a pure function of the name.
 */
const PURPOSE_OVERRIDES: Record<string, string> = {
  AudioPlayer: "plays an audio file from a URL",
  Button: "a clickable button whose label is a child component",
  Card: "wraps one child component in a card",
  CheckBox: "a labelled checkbox bound to a boolean value",
  ChoicePicker: "lets the user select one or more options from a list",
  Column: "stacks its children vertically",
  ConfirmCard: "confirms a frozen write request, showing a per-field diff",
  DataTable: "a table over a dataset with an optional per-row action",
  DateTimeInput: "captures a date and/or time",
  Divider: "a visual separator between blocks",
  FormCard: "collects missing parameters and submits them as one proposal",
  HealthCard: "target API health: status, version, latency",
  Icon: "a named icon",
  Image: "an image from a URL",
  List: "a vertical or horizontal list of children",
  Modal: "shows content when a trigger component is activated",
  RecordCard: "one entity's fields and details, with actions",
  Row: "arranges its children horizontally",
  Slider: "a numeric value chosen on a slider",
  Tabs: "titled tabs, each holding a child component",
  Text: "plain text, with optional simple Markdown",
  TextField: "a labelled single-line text input",
  Video: "a video from a URL",
};

/** First sentence of a description, or the whole string when it is one sentence. */
function firstSentence(text: string): string {
  const trimmed = text.trim();
  const end = trimmed.indexOf(". ");
  return end === -1 ? trimmed.replace(/\.$/, "") : trimmed.slice(0, end);
}

function purposeOf(name: string): string {
  const override = PURPOSE_OVERRIDES[name];
  if (override !== undefined) return override;
  const schema = catalog.components[name];
  const description = schema?.["description"];
  if (typeof description === "string" && description.trim() !== "") {
    return firstSentence(description);
  }
  return "no description";
}

/**
 * Compact catalog block for prompt A: one `- Name: purpose` line per component,
 * sorted by name (design §8, block A).
 *
 * Byte-stable by construction: no map iteration order, no clock, no locale, no
 * environment. Block A is the start of the provider-cached prefix, so one
 * unstable byte here costs the cache for every turn.
 */
export function catalogSummaryForPrompt(): string {
  return catalogComponentNames.map((name) => `- ${name}: ${purposeOf(name)}`).join("\n");
}

/**
 * The compiled validator for one component, or `undefined` when the catalog has
 * no such component. Validators are compiled once at module load: compiling per
 * call would re-walk the merged document for every layout check, and a catalog
 * that cannot compile should surface once, loudly, not on every request.
 */
export function componentValidator(name: string): ValidateFunction | undefined {
  return validators.get(name);
}

/** Component name -> compiled validator; populated below, after `catalog`. */
const validators = new Map<string, ValidateFunction>();
const compileFailures: string[] = [];

for (const name of catalogComponentNames) {
  try {
    validators.set(name, ajv.compile({ $ref: `${CATALOG_ID}#/components/${name}` }));
  } catch (error) {
    compileFailures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Catalog entries whose schema failed to compile, as
 * `<component>: <ajv message>`. Empty in a healthy build; the test suite asserts
 * it is empty so a broken catalog fails the build instead of degrading every
 * layout into "unknown component".
 */
export function catalogCompileErrors(): readonly string[] {
  return compileFailures;
}

/** Raw ajv errors of the last `componentValidator(name)` call, for formatters. */
export type CatalogValidationError = ErrorObject;
