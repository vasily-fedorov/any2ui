import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { appCatalog, CATALOG_ID, customComponents } from "../src/a2ui/catalog";

const CUSTOM_NAMES = ["ConfirmCard", "DataTable", "FormCard", "HealthCard", "RecordCard"] as const;

describe("custom component registry", () => {
  test("registers exactly the five custom components", () => {
    expect(Object.keys(customComponents).sort()).toEqual([...CUSTOM_NAMES].sort());
  });

  test("every custom implementation is registered under its server catalogue name", () => {
    for (const name of CUSTOM_NAMES) {
      const entry = appCatalog.components.get(name);
      expect(entry).toBeDefined();
      expect(entry?.name).toBe(name);
      expect(entry).toBe(customComponents[name]);
    }
  });
});

describe("catalog document", () => {
  test("uses the server's catalog id byte for byte", () => {
    expect(CATALOG_ID).toBe("https://a2ui.local/catalogs/a2ui/v1/catalog.json");
    expect(appCatalog.id).toBe(CATALOG_ID);
    expect(appCatalog.protocolVersion).toBe("1.0");
  });

  test("contains the 18 basic components plus the five custom ones", () => {
    expect(appCatalog.components.size).toBe(23);
    for (const name of ["Text", "Column", "Button"] as const) {
      expect(appCatalog.components.has(name)).toBe(true);
    }
    for (const name of CUSTOM_NAMES) {
      expect(appCatalog.components.has(name)).toBe(true);
    }
  });

  test("each custom schema declares only the component's own properties", () => {
    for (const name of CUSTOM_NAMES) {
      const schema = appCatalog.components.get(name)?.schema;
      if (!(schema instanceof z.ZodObject)) throw new Error(`${name} schema is not a ZodObject`);
      const keys = Object.keys(schema.shape);
      expect(keys).not.toContain("id");
      expect(keys).not.toContain("component");
    }
  });
});
