import type { ReactCatalogComponent } from "@a2ui/react";
import { Catalog, type FunctionImplementation } from "@a2ui/web_core";
import { BASIC_FUNCTIONS, basicCatalog } from "@a2ui/web_core/catalogs/basic/v1";
import { ConfirmCard } from "./widgets/ConfirmCard";
import { DataTable } from "./widgets/DataTable";
import { FormCard } from "./widgets/FormCard";
import { HealthCard } from "./widgets/HealthCard";
import { RecordCard } from "./widgets/RecordCard";
import { CATALOG_ID } from "@/lib/a2ui-config";

export { CATALOG_ID } from "@/lib/a2ui-config";

/**
 * The five workspace widgets as catalog entries, keyed by the names the server
 * catalogue publishes. Exported as a record so the registry test can assert the
 * names and the absence of envelope keys without reaching into the catalog.
 */
export const customComponents = {
  DataTable,
  RecordCard,
  FormCard,
  ConfirmCard,
  HealthCard,
} satisfies Record<string, ReactCatalogComponent>;

const basicComponents: readonly ReactCatalogComponent[] = [...basicCatalog.components.values()];

/**
 * One catalog under the server's id: the 18 v1.0 basic components plus the five
 * custom widgets. The second positional argument is the protocol version in
 * `web_core@0.18.0`; the older `(id, components, functions)` order is deprecated.
 */
export const appCatalog = new Catalog<ReactCatalogComponent, FunctionImplementation>(
  CATALOG_ID,
  "1.0",
  [...basicComponents, ...Object.values(customComponents)],
  BASIC_FUNCTIONS,
  undefined,
  "A2UI workspace catalog: the v1.0 basic components plus DataTable, RecordCard, FormCard, ConfirmCard and HealthCard.",
);
