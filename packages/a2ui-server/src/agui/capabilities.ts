import { CATALOG_ID } from "../render/catalog";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function v10Capabilities(forwardedProps: unknown): Record<string, unknown> | undefined {
  if (!isRecord(forwardedProps)) return undefined;
  for (const key of ["a2uiRendererCapabilities", "a2uiClientCapabilities"]) {
    const group = forwardedProps[key];
    if (!isRecord(group) || !isRecord(group["1.0"])) continue;
    return group["1.0"];
  }
  return undefined;
}

export function capabilitiesOf(forwardedProps: unknown): { surfaces: boolean } {
  const entry = v10Capabilities(forwardedProps);
  if (entry === undefined) return { surfaces: false };
  const ids = entry["supportedCatalogIds"];
  if (!Array.isArray(ids)) return { surfaces: false };
  return { surfaces: ids.includes(CATALOG_ID) };
}
