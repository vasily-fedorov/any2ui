import { describe, expect, test } from "bun:test";
import { catalog, catalogComponentNames } from "../src/render/catalog";
import { componentReference } from "../src/render/reference";

/**
 * The reference is derived from the catalog, so it may not drift from it. These
 * assertions are about machine-consumed structure — every catalog component is
 * present, and the property names a run actually needs are reachable — not about
 * any wording.
 */
describe("componentReference", () => {
  const lines = componentReference().split("\n");
  const byName = new Map(
    lines.map((line) => [line.slice(0, line.indexOf("(")), line] as const),
  );

  test("every catalog component has exactly one line", () => {
    expect([...byName.keys()].sort()).toEqual([...catalogComponentNames].sort());
    expect(lines).toHaveLength(catalogComponentNames.length);
  });

  test("each line names the envelope and the component's own required properties", () => {
    for (const name of catalogComponentNames) {
      const line = byName.get(name);
      expect(line).toBeDefined();
      const signature = line?.slice(line.indexOf("(") + 1, line.indexOf(")"));
      expect(signature?.split(",")).toContain("component");
      const schema = catalog.components[name];
      const required = Array.isArray(schema?.["required"])
        ? schema["required"].filter((entry): entry is string => typeof entry === "string")
        : [];
      for (const property of required) {
        expect(signature?.split(",")).toContain(property);
      }
    }
  });

  test("DataTable shows the exact property names the model guessed wrong without it", () => {
    const line = byName.get("DataTable");
    expect(line).toContain("columns: array");
    expect(line).toContain("rows:");
    expect(line).toContain("columns.{key!,label!,type}");
    expect(line).toContain('component: "DataTable"');
    expect(line).not.toContain("dataset:");
    expect(line).not.toContain("field:");
  });

  test("allOf-composed components are not empty", () => {
    for (const name of ["Button", "TextField", "CheckBox"]) {
      const line = byName.get(name);
      const signature = line?.slice(line.indexOf("(") + 1, line.indexOf(")"));
      expect(signature?.split(",").length).toBeGreaterThan(1);
    }
    expect(byName.get("Button")).toContain("child: component-id");
  });

  test("ChildList and dynamic bindings are described, not left as any", () => {
    expect(byName.get("Column")).toContain("id-list-or-{componentId,path}");
    expect(byName.get("Text")).toContain("string-or-@path");
  });

  test("the reference is stable across calls", () => {
    expect(componentReference()).toBe(componentReference());
  });
});
