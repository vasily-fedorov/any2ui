/**
 * The catalog id the server publishes (`packages/a2ui-server/src/render/catalog.ts`).
 *
 * `createSurface` names it and the renderer rejects a surface whose catalog is
 * unknown, so a client-defined id would drop every surface. It lives in this
 * tiny module so the catalog builder and the stream reducer agree without either
 * importing the other.
 */
export const CATALOG_ID = "https://a2ui.local/catalogs/a2ui/v1/catalog.json";
