import { Catalog, type FunctionImplementation } from "@a2ui/web_core";
import { BASIC_FUNCTIONS, basicCatalog } from "@a2ui/web_core/catalogs/basic/v1";
import { CommonSchemas } from "@a2ui/web_core/v1_0";
import { z } from "zod";
import { createComponentImplementation, type ReactCatalogComponent } from "@a2ui/react";

/**
 * Catalog id required by the task brief, used verbatim.
 * It must also be the `catalogId` in the createSurface message.
 */
export const CATALOG_ID = "https://a2ui.local/catalogs/a2ui/v1/catalog.json";

/**
 * Component API. Properties are declared with `CommonSchemas.DynamicString`,
 * not `z.string()`: a plain `z.string()` property receives the raw payload and
 * a `{ "@path": ... }` object would reach the view unresolved.
 *
 * The schema holds only the component's OWN properties. `id` and `component`
 * are the protocol envelope: the validator strips them before parsing, so a
 * schema that declares `id` (e.g. by extending `CommonSchemas.ComponentCommon`)
 * fails every message with "id: Expected string, received undefined".
 */
export const HelloCardApi = {
  name: "HelloCard",
  allowedParents: ["Column", "Row", "List"],
  schema: z.object({
    title: CommonSchemas.DynamicString,
    body: CommonSchemas.DynamicString.optional(),
    weight: z.number().optional(),
  }),
};

/**
 * `createComponentImplementation(api, renderFn)` — two arguments in
 * @a2ui/react 0.17.1. The render function receives `{ props, buildChild, ... }`
 * where `props` is inferred from the Zod schema and already resolved.
 */
export const HelloCard = createComponentImplementation(
  HelloCardApi,
  ({ props }) => (
    <div style={cardStyle} data-spike="hello-card">
      <div style={cardTitleStyle}>{props.title}</div>
      <div style={cardBodyStyle}>{props.body ?? ""}</div>
    </div>
  ),
);

/**
 * Basic components come from `@a2ui/web_core/catalogs/basic/v1`, not the
 * package root: the root does not re-export the basic catalog.
 *
 * Read them off `basicCatalog.components` rather than importing
 * `BASIC_COMPONENTS`: the latter is declared `ComponentApi[]`, losing the
 * `WebComponentImplementation` (tagName + element) that the entries really are
 * and that the renderer needs to render `<a2ui-basic-text>`. The catalog's map
 * keeps the precise type, so no assertion is required. Order is the published
 * document order.
 */
const basicComponents: readonly ReactCatalogComponent[] = [...basicCatalog.components.values()];

export const spikeCatalog = new Catalog<ReactCatalogComponent, FunctionImplementation>(
  CATALOG_ID,
  "1.0",
  [...basicComponents, HelloCard],
  BASIC_FUNCTIONS,
  undefined,
  "A2UI spike catalog: the v1.0 basic components plus HelloCard.",
);

const cardStyle = {
  border: "1px solid #d0d7de",
  borderRadius: 10,
  padding: "14px 16px",
  margin: "8px 0",
  background: "#fff",
  boxShadow: "0 1px 2px rgba(0,0,0,0.06)",
} as const;

const cardTitleStyle = {
  fontSize: 16,
  fontWeight: 600,
  marginBottom: 6,
  color: "#111827",
} as const;

const cardBodyStyle = { fontSize: 14, color: "#4b5563" } as const;
