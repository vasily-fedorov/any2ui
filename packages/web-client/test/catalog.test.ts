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

describe("bindable props accept everything the server validates", () => {
  /**
   * The server's `DynamicString` is `string | {"@path"} | {"@call", args}`, and its
   * validator accepts a function call. A client schema narrower than that rejects a
   * legal message, and `processMessages` then throws — one prop takes the whole
   * surface down. `{"@call": "required", "args": {...}}` is a real server-legal
   * shape, verified against `validateLayout`.
   */
  test("RecordCard.title accepts a server-legal function call", () => {
    const schema = appCatalog.components.get("RecordCard")?.schema;
    if (schema === undefined) throw new Error("RecordCard is not registered");
    const parsed = schema.safeParse({
      title: { "@call": "required", args: { value: "x" } },
      fields: [{ label: "Name", value: "doggie" }],
    });
    expect(parsed.success).toBe(true);
  });

  test("RecordCard.title still rejects a value the server would reject", () => {
    const schema = appCatalog.components.get("RecordCard")?.schema;
    if (schema === undefined) throw new Error("RecordCard is not registered");
    const parsed = schema.safeParse({ title: 42, fields: [] });
    expect(parsed.success).toBe(false);
  });

  test("DataTable.rows accepts both the array and the binding branch", () => {
    const schema = appCatalog.components.get("DataTable")?.schema;
    if (schema === undefined) throw new Error("DataTable is not registered");
    const columns = [{ key: "name", label: "Name" }];
    expect(schema.safeParse({ columns, rows: [{ name: "Cat 1" }] }).success).toBe(true);
    expect(schema.safeParse({ columns, rows: { "@path": "/datasets/x/rows" } }).success).toBe(true);
  });
});
});
