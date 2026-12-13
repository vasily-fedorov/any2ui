import { describe, expect, test } from "bun:test";
import { compareCells, formatCell, partitionFieldErrors, resolveRows, stabilize } from "../src/a2ui/widgets/logic";

describe("DataTable cell formatter", () => {
  test("currency formats as USD money", () => {
    expect(formatCell(1234.5, "currency")).toBe("$1,234.50");
  });

  test("number formats with grouping and no forced decimals", () => {
    expect(formatCell(1234, "number")).toBe("1,234");
  });

  test("date formats a locale date, not the raw ISO string", () => {
    expect(formatCell("2024-03-04", "date")).toBe("Mar 4, 2024");
  });

  test("date leaves an unparseable value untouched", () => {
    expect(formatCell("not-a-date", "date")).toBe("not-a-date");
  });

  test("status returns a readable label and a tone", () => {
    expect(formatCell("available", "status")).toEqual({ label: "Available", tone: "ok" });
    expect(formatCell("pending", "status")).toEqual({ label: "Pending", tone: "warn" });
    expect(formatCell("sold", "status")).toEqual({ label: "Sold", tone: "danger" });
    expect(formatCell("in_review", "status")).toEqual({ label: "In review", tone: "neutral" });
  });

  test("a missing value is an em dash for every type", () => {
    expect(formatCell(undefined, "currency")).toBe("—");
    expect(formatCell(null, "status")).toBe("—");
    expect(formatCell(undefined)).toBe("—");
  });

  test("plain text is stringified", () => {
    expect(formatCell("Fluffy")).toBe("Fluffy");
    expect(formatCell(7, "text")).toBe("7");
  });

  test("a nested record shows its name, never [object Object]", () => {
    expect(formatCell({ id: 2, name: "Cats" }, "text")).toBe("Cats");
    expect(formatCell([{ id: 1, name: "tag1" }, { id: 2, name: "tag2" }], "text")).toBe("tag1, tag2");
  });

  test("a nested record without a name stays inspectable", () => {
    expect(formatCell({ id: 2 }, "text")).toBe('{"id":2}');
  });
});

describe("rows binding narrowing", () => {
  test("an array of records is kept", () => {
    expect(resolveRows([{ id: 1 }, { id: 2 }])).toHaveLength(2);
  });

  test("a still-bound object is not rendered as rows", () => {
    expect(resolveRows({ "@path": "/datasets/pets/rows" })).toEqual([]);
    expect(resolveRows(undefined)).toEqual([]);
    expect(resolveRows("nope")).toEqual([]);
  });
});

describe("FormCard field errors", () => {
  test("an error highlights exactly its field", () => {
    const result = partitionFieldErrors(
      [{ name: "name" }, { name: "status" }],
      [{ field: "name", message: "Name is required" }],
    );
    expect(result.byField["name"]).toBe("Name is required");
    expect(result.byField["status"]).toBeUndefined();
    expect(result.unknown).toEqual([]);
  });

  test("an error naming an unknown field is shown, not dropped", () => {
    const result = partitionFieldErrors(
      [{ name: "name" }],
      [{ field: "weight", message: "Weight must be positive" }],
    );
    expect(result.byField["weight"]).toBeUndefined();
    expect(result.unknown).toEqual([{ field: "weight", message: "Weight must be positive" }]);
  });

  test("errors without a named field are shown", () => {
    const result = partitionFieldErrors([{ name: "name" }], [{ field: "", message: "Bad request" }]);
    expect(result.unknown).toEqual([{ field: "", message: "Bad request" }]);
  });
});

describe("stable table identity", () => {
  test("rebuilt rows with the same content keep the previous reference", () => {
    const first = stabilize(null, [{ id: 1 }, { id: 2 }]);
    const second = stabilize(first, [{ id: 1 }, { id: 2 }]);
    expect(second).toBe(first);
    expect(second.value).toBe(first.value);
  });

  test("changed content produces a new reference", () => {
    const first = stabilize(null, [{ id: 1 }]);
    const second = stabilize(first, [{ id: 1 }, { id: 2 }]);
    expect(second).not.toBe(first);
    expect(second.value).toHaveLength(2);
  });

describe("DataTable column comparator", () => {
  test("string-encoded numbers sort numerically, not lexicographically", () => {
    const rows = ["10", "9", "100", "2"];
    expect([...rows].sort((a, b) => compareCells(a, b, "number"))).toEqual(["2", "9", "10", "100"]);
  });

  test("real numbers and currency values sort numerically", () => {
    expect([...([1000, 9.5, 250])].sort((a, b) => compareCells(a, b, "currency"))).toEqual([9.5, 250, 1000]);
  });

  test("dates sort chronologically", () => {
    const rows = ["2024-03-04", "2023-12-31", "2024-01-15"];
    expect([...rows].sort((a, b) => compareCells(a, b, "date"))).toEqual([
      "2023-12-31",
      "2024-01-15",
      "2024-03-04",
    ]);
  });

  test("text sorts naturally, so item2 precedes item10", () => {
    expect(["item10", "item2"].sort((a, b) => compareCells(a, b, "text"))).toEqual(["item2", "item10"]);
  });

  test("a missing value sorts last in both directions", () => {
    expect(compareCells(undefined, 5, "number")).toBe(1);
    expect(compareCells(5, null, "number")).toBe(-1);
    expect(compareCells(undefined, undefined, "number")).toBe(0);
  });

  test("two missing values compare equal, whatever their kind", () => {
    // `null` and `undefined` are different values but the same absence: a comparator
    // that says each is greater than the other is not antisymmetric.
    expect(compareCells(null, undefined, "text")).toBe(0);
    expect(compareCells(undefined, null, "text")).toBe(0);
  });
});
});
