import { describe, expect, test } from "bun:test";
import type { A2uiComponent } from "@a2ui/shared-protocol";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import type { ResultDigest } from "../src/dataset/types";
import {
  CATALOG_ID,
  basicComponentNames,
  catalog,
  catalogCompileErrors,
  catalogComponentNames,
  catalogSummaryForPrompt,
  componentValidator,
} from "../src/render/catalog";
import { fallbackTableLayout, validateLayout } from "../src/render/layout";
import { childSlotsFor } from "../src/render/schema-walk";
import basicCatalogData from "../src/render/data/basic-catalog.json" with { type: "json" };
import commonTypesData from "../src/render/data/common-types.json" with { type: "json" };

// ---------------------------------------------------------------------------
// The brief's acceptance tests (verbatim assertions).
// ---------------------------------------------------------------------------

describe("validateLayout", () => {
  test("a valid layout passes", () => {
    const r = validateLayout([
      { id: "root", component: "Column", children: ["t"] },
      { id: "t", component: "Text", text: "hi" },
    ]);
    expect(r.ok).toBe(true);
  });

  test("a nonexistent child is an error", () => {
    const r = validateLayout([{ id: "root", component: "Column", children: ["missing"] }]);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.errors.join()).toContain("missing");
  });

  test("two roots are an error", () => {
    const r = validateLayout([
      { id: "a", component: "Text", text: "1" },
      { id: "b", component: "Text", text: "2" },
    ]);
    expect(!r.ok && r.errors.join()).toContain("root");
  });

  test("a cycle is an error", () => {
    const r = validateLayout([
      { id: "a", component: "Column", children: ["b"] },
      { id: "b", component: "Column", children: ["a"] },
    ]);
    expect(!r.ok).toBe(true);
  });

  test("an unknown component is an error", () => {
    const r = validateLayout([{ id: "root", component: "Sparkline" }]);
    expect(!r.ok && r.errors.join()).toContain("unknown component");
  });

  test("a DataTable missing a required property is an error", () => {
    const r = validateLayout([{ id: "root", component: "DataTable", columns: [] }]);
    expect(!r.ok && r.errors.join()).toContain("rows");
  });
});

// ---------------------------------------------------------------------------
// Error quality: actionable, located, and complete in one pass.
// ---------------------------------------------------------------------------

describe("validateLayout error messages", () => {
  test("every error names the component index and id", () => {
    const r = validateLayout([
      { id: "root", component: "Column", children: ["t"] },
      { id: "t", component: "DataTable", columns: [] },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.length).toBeGreaterThan(0);
    for (const error of r.errors) expect(error).toMatch(/^components\[1\] \(t\)/);
  });

  test("all errors are returned, not just the first", () => {
    const r = validateLayout([
      { id: "root", component: "Column", children: ["a", "b", "nope"] },
      { id: "a", component: "DataTable", columns: [] },
      { id: "b", component: "Text" },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    const joined = r.errors.join("\n");
    expect(joined).toContain("unknown component");
    expect(joined).toContain("nope");
    expect(joined).toContain("components[1] (a): missing required property \"rows\"");
    expect(joined).toContain("components[2] (b): missing required property \"text\"");
  });

  test("a numeric Text fails with a type instruction", () => {
    const r = validateLayout([{ id: "root", component: "Text", text: 5 }]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors[0]).toContain("components[0] (root)");
    expect(r.errors.join()).toContain("text");
    expect(r.errors.join()).toContain(
      'must be a string, a {"@path"} binding, or a {"@call"} function call',
    );
  });

  test("a wrong component const fails the schema", () => {
    // The envelope's `component` both selects the validator and is constrained
    // by a `const` inside it; that redundancy is what stops a client from
    // rendering a DataTable body under a foreign label. Exercised on the
    // validator directly because `validateLayout` always picks the validator
    // named by the envelope and so can never reach a mismatched `const`.
    const validate = componentValidator("DataTable");
    if (validate === undefined) throw new Error("DataTable not compiled");
    expect(validate({ id: "t", component: "Card", columns: [], rows: [] })).toBe(false);
    const errors = validate.errors ?? [];
    expect(errors.some((error) => error.keyword === "const")).toBe(true);
  });

  test("a Column whose children name a missing id is located precisely", () => {
    const r = validateLayout([
      { id: "root", component: "Column", children: ["ok", "row9"] },
      { id: "ok", component: "Text", text: "fine" },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'components[0] (root): children[1] references unknown component "row9"; ' +
        "every child id must match a component's id",
    ]);
  });

  test("a required children array must be non-empty", () => {
    const r = validateLayout([{ id: "root", component: "Column", children: [] }]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join()).toContain("at least one component id");
  });

  test("a duplicate id is reported once", () => {
    const r = validateLayout([
      { id: "root", component: "Column", children: ["t"] },
      { id: "t", component: "Text", text: "1" },
      { id: "t", component: "Text", text: "2" },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join()).toContain("duplicate id \"t\"");
  });

  test("single-child properties count as references, so their targets are not roots", () => {
    const r = validateLayout([
      { id: "root", component: "Card", child: "t" },
      { id: "t", component: "Text", text: "hi" },
    ]);
    expect(r.ok).toBe(true);
  });

  test("nested child references inside tabs are followed", () => {
    const r = validateLayout([
      { id: "root", component: "Tabs", tabs: [{ title: "One", child: "ghost" }] },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join()).toContain('tabs[0].child references unknown component "ghost"');
  });
  test("a dynamic list template's componentId is a reference, not a root", () => {
    const r = validateLayout([
      { id: "root", component: "List", children: { componentId: "item", path: "/pets" } },
      { id: "item", component: "Text", text: { "@path": "/name" } },
    ]);
    expect(r.ok).toBe(true);
  });

  test("an empty layout fails", () => {
    const r = validateLayout([]);
    expect(r.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Fix round 1, Important 1: child edges come from the component's schema, not
// from a key name, so payload that happens to be called `child` is not an edge.
// ---------------------------------------------------------------------------

describe("schema-driven child references", () => {
  test("row payload keys are never component edges", () => {
    // Rows now live in the data model, not in the component, so the payload's own
    // `children`/`child` keys cannot be mistaken for references at all.
    const r = validateLayout([
      {
        id: "root",
        component: "DataTable",
        columns: [{ key: "id", label: "ID" }],
        rows: { "@path": "/datasets/orgs/rows" },
      },
    ]);
    expect(r).toEqual({ ok: true });
  });

  test("a DataTable over a @path binding is untouched by row payload", () => {
    const r = validateLayout([
      {
        id: "root",
        component: "DataTable",
        columns: [{ key: "name", label: "Name" }],
        rows: { "@path": "/datasets/orgs/rows" },
      },
    ]);
    expect(r).toEqual({ ok: true });
  });

  test("a FormCard field default carrying child passes", () => {
    const r = validateLayout([
      {
        id: "root",
        component: "FormCard",
        fields: [
          {
            name: "parent",
            label: "Parent",
            type: "select",
            default: { child: "not-a-component", children: ["nor-this"] },
          },
        ],
        submitAction: { event: "submit_form", proposalId: "p1" },
      },
    ]);
    expect(r).toEqual({ ok: true });
  });

  test("RecordCard section fields carrying child pass", () => {
    const r = validateLayout([
      {
        id: "root",
        component: "RecordCard",
        title: "Org",
        fields: [{ label: "Name", value: "Acme" }],
        sections: [{ title: "Extra", fields: [{ child: "payload-not-edge" }] }],
      },
    ]);
    expect(r).toEqual({ ok: true });
  });

  test("an Action event context carrying child/children is payload", () => {
    const r = validateLayout([
      { id: "root", component: "Column", children: ["b"] },
      {
        id: "b",
        component: "Button",
        child: "t",
        action: { event: { name: "go", context: { child: "x", children: ["y"] } } },
      },
      { id: "t", component: "Text", text: "Go" },
    ]);
    expect(r).toEqual({ ok: true });
  });

  test("RecordCard.actions is still a real reference and rejects an unknown id", () => {
    const r = validateLayout([
      {
        id: "root",
        component: "RecordCard",
        title: "Pet 7",
        fields: [{ label: "Name", value: "doggie" }],
        actions: ["ghost"],
      },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'components[0] (root): actions[0] references unknown component "ghost"; ' +
        "every child id must match a component's id",
    ]);
  });

  test("Column.children missing an id is still rejected", () => {
    const r = validateLayout([
      { id: "root", component: "Column", children: ["ok", "row9"] },
      { id: "ok", component: "Text", text: "fine" },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'components[0] (root): children[1] references unknown component "row9"; ' +
        "every child id must match a component's id",
    ]);
  });

  test("every catalog component's child slots match the catalog, not a key list", () => {
    const slots = Object.fromEntries(
      catalogComponentNames.map((name) => [
        name,
        childSlotsFor(name).map((slot) => `${slot.path.join(".")}:${slot.kind}`),
      ]),
    );
    expect(slots).toEqual({
      AudioPlayer: [],
      Button: ["child:single"],
      Card: ["child:single"],
      CheckBox: [],
      ChoicePicker: [],
      Column: ["children:list"],
      ConfirmCard: [],
      DataTable: [],
      DateTimeInput: [],
      Divider: [],
      FormCard: [],
      HealthCard: [],
      Icon: [],
      Image: [],
      List: ["children:list"],
      Modal: ["trigger:single", "content:single"],
      RecordCard: ["actions:list"],
      Row: ["children:list"],
      Slider: [],
      Tabs: ["tabs.*.child:single"],
      Text: [],
      TextField: [],
      Video: [],
    });
  });
});

// ---------------------------------------------------------------------------
// Fix round 1, Important 2: the envelope is checked explicitly, and a
// non-object entry is an error line rather than a TypeError.
// ---------------------------------------------------------------------------

describe("envelope validation", () => {
  test("a missing id is rejected with an actionable line", () => {
    const r = validateLayout([{ component: "Text", text: "hi" }] as unknown as A2uiComponent[]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'components[0]: "id" must be a non-empty string (each component needs a unique id)',
    ]);
  });

  test("a numeric id is rejected", () => {
    const r = validateLayout([{ id: 7, component: "Text", text: "hi" }] as unknown as A2uiComponent[]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join()).toContain('"id" must be a non-empty string');
  });

  test("an empty-string id is rejected", () => {
    const r = validateLayout([{ id: "", component: "Text", text: "hi" }]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join()).toContain('"id" must be a non-empty string');
  });

  test("a missing component name is rejected", () => {
    const r = validateLayout([{ id: "root" }] as unknown as A2uiComponent[]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'components[0]: "component" must be a non-empty string naming a catalog component',
    ]);
  });

  test("[null] returns an error rather than throwing", () => {
    const r = validateLayout([null] as unknown as A2uiComponent[]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'components[0]: must be an object, found null; each component is ' +
        '{"id", "component", ...properties}',
    ]);
  });

  test("a string entry returns an error rather than throwing", () => {
    const r = validateLayout(["Text"] as unknown as A2uiComponent[]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join()).toContain("must be an object, found string");
  });

  test("a number entry returns an error rather than throwing", () => {
    const r = validateLayout([3] as unknown as A2uiComponent[]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join()).toContain("must be an object, found number");
  });

  test("a broken envelope does not fabricate a root-count error", () => {
    const r = validateLayout([{ component: "Text", text: "hi" }] as unknown as A2uiComponent[]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join()).not.toContain("root components");
  });

  test("a schema error on a well-formed entry is still reported beside a broken one", () => {
    const r = validateLayout([
      { id: "root", component: "DataTable", columns: [] },
      { component: "Text", text: "hi" },
    ] as unknown as A2uiComponent[]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    const joined = r.errors.join("\n");
    expect(joined).toContain('components[0] (root): missing required property "rows"');
    expect(joined).toContain('components[1]: "id" must be a non-empty string');
  });
});

// ---------------------------------------------------------------------------
// Fix round 1, Important 3: the root's id must be "root".
// ---------------------------------------------------------------------------

describe("root id", () => {
  test('a layout rooted at "main" is rejected with a rename instruction', () => {
    const r = validateLayout([{ id: "main", component: "Text", text: "x" }]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'layout root must have id "root", found "main" — rename the top component to "root"',
    ]);
  });

  test('a layout rooted at "root" passes', () => {
    expect(validateLayout([{ id: "root", component: "Text", text: "x" }])).toEqual({ ok: true });
  });

  test("a nested component named root does not satisfy the rule", () => {
    const r = validateLayout([
      { id: "main", component: "Column", children: ["root"] },
      { id: "root", component: "Text", text: "x" },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join()).toContain('layout root must have id "root", found "main"');
  });
});

// ---------------------------------------------------------------------------
// Fix round 1, minors 1 and 2: one line per failed union, and actionable
// format errors.
// ---------------------------------------------------------------------------

describe("schema error wording", () => {
  test("a failed union collapses to one line naming the accepted shapes", () => {
    const r = validateLayout([{ id: "root", component: "Text", text: 5 }]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'components[0] (root): text: must be a string, a {"@path"} binding, or a ' +
        '{"@call"} function call',
    ]);
    expect(r.errors.join()).not.toContain("must be object");
  });

  test("a nested union in a custom component collapses the same way", () => {
    const r = validateLayout([
      { id: "root", component: "DataTable", columns: [{ key: "id", label: "ID" }], rows: 5 },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join()).toContain("rows: must be an array of objects or {\"@path\": \"…\"}");
    expect(r.errors.join()).not.toContain("must match exactly one allowed shape");
  });

  test("protocol envelope keys are never reported as unexpected properties", () => {
    const r = validateLayout([
      {
        id: "root",
        component: "Tabs",
        tabs: [{ title: "One", child: "t" }],
        "@catalogId": "https://a2ui.local/catalogs/a2ui/v1/catalog.json",
        "@accessibility": { label: "Tabs" },
      },
      { id: "t", component: "Text", text: "hi" },
    ]);
    expect(r.ok).toBe(true);
  });

  test("a timezone-less time is accepted, per the schema's ISO 8601 wording", () => {
    const r = validateLayout([
      { id: "root", component: "Column", children: ["d"] },
      { id: "d", component: "DateTimeInput", value: "", enableTime: true, min: "13:45:00" },
    ]);
    expect(r).toEqual({ ok: true });
  });

  test("a timezone-less date-time is accepted and a Z-suffixed one still is", () => {
    for (const min of ["2026-01-02T13:45:00", "2026-01-02T13:45:00Z"]) {
      const r = validateLayout([
        { id: "root", component: "Column", children: ["d"] },
        { id: "d", component: "DateTimeInput", value: "", min },
      ]);
      expect(r).toEqual({ ok: true });
    }
  });

  test("an unparseable min is rejected and the line names the accepted formats", () => {
    const r = validateLayout([
      { id: "root", component: "Column", children: ["d"] },
      { id: "d", component: "DateTimeInput", value: "", min: "tomorrow" },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'components[1] (d): min: must be an ISO 8601 date, an ISO 8601 time, or an ' +
        'ISO 8601 date-time (e.g. "2026-01-02", "13:45:00", "2026-01-02T13:45:00")',
    ]);
  });

  test("an out-of-range time is still rejected", () => {
    const r = validateLayout([
      { id: "root", component: "Column", children: ["d"] },
      { id: "d", component: "DateTimeInput", value: "", min: "25:00:00" },
    ]);
    expect(r.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Fix round 2: the protocol-key suppression belongs to the component envelope
// only, and a union keeps the specific diagnostics its branches agreed on.
// ---------------------------------------------------------------------------

describe("protocol keys are envelope-only", () => {
  test("a stray id in a tab entry is rejected", () => {
    const r = validateLayout([
      { id: "root", component: "Tabs", tabs: [{ title: "A", child: "t", id: "x" }] },
      { id: "t", component: "Text", text: "hi" },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual(['components[0] (root): tabs[0]: unexpected property "id"']);
  });

  test("the same tab entry without the stray key passes", () => {
    const r = validateLayout([
      { id: "root", component: "Tabs", tabs: [{ title: "A", child: "t" }] },
      { id: "t", component: "Text", text: "hi" },
    ]);
    expect(r).toEqual({ ok: true });
  });

  test("a stray id in a ChoicePicker option is rejected", () => {
    const r = validateLayout([
      {
        id: "root",
        component: "ChoicePicker",
        options: [{ label: "a", value: "a", id: 1 }],
        value: ["a"],
      },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual(['components[0] (root): options[0]: unexpected property "id"']);
  });

  test("a nested @checks is rejected too", () => {
    const r = validateLayout([
      { id: "root", component: "Tabs", tabs: [{ title: "A", child: "t", "@checks": [] }] },
      { id: "t", component: "Text", text: "hi" },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual(['components[0] (root): tabs[0]: unexpected property "@checks"']);
  });

  test("protocol keys on the component itself are still accepted", () => {
    for (const extra of [
      { "@catalogId": "https://a2ui.local/catalogs/a2ui/v1/catalog.json" },
      { "@metadata": { note: "kept" } },
      { "@checks": [] },
      { "@accessibility": { label: "Tabs" } },
    ]) {
      const r = validateLayout([
        { id: "root", component: "Tabs", tabs: [{ title: "A", child: "t" }], ...extra },
        { id: "t", component: "Text", text: "hi" },
      ]);
      expect(r).toEqual({ ok: true });
    }
  });
});

describe("union collapse keeps a specific diagnosis", () => {
  test("a stray key inside a binding names the key and the shape", () => {
    const r = validateLayout([
      {
        id: "root",
        component: "DataTable",
        columns: [{ key: "id", label: "ID" }],
        rows: { "@path": "x", bogus: 1 },
      },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'components[0] (root): rows: unexpected property "bogus"',
      'components[0] (root): rows: must be an array of objects or {"@path": "…"}',
    ]);
  });

  test("a type mismatch still collapses to the shape line alone", () => {
    const r = validateLayout([{ id: "root", component: "Text", text: 5 }]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'components[0] (root): text: must be a string, a {"@path"} binding, or a ' +
        '{"@call"} function call',
    ]);
  });

  test("branch-specific required fields are not reported when the branches disagree", () => {
    const r = validateLayout([{ id: "root", component: "Text", text: {} }]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'components[0] (root): text: must be a string, a {"@path"} binding, or a ' +
        '{"@call"} function call',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Fix round 3: a union keeps its own `required`/`additionalProperties` lines
// only when it has a single object-shaped branch.
// ---------------------------------------------------------------------------

describe("union retention needs a single object branch", () => {
  const button = (action: unknown): A2uiComponent[] => [
    { id: "root", component: "Column", children: ["b"] },
    { id: "b", component: "Button", child: "t", action },
    { id: "t", component: "Text", text: "hi" },
  ];
  const icon = (name: unknown): A2uiComponent[] => [
    { id: "root", component: "Column", children: ["i"] },
    { id: "i", component: "Icon", name },
  ];

  test("a two-object-branch union keeps the in-branch error and the shape, not the other branch", () => {
    const r = validateLayout(button({ event: { name: 5 } }));
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      "components[1] (b): action.event.name: must be string",
      'components[1] (b): action: must be {"event": {"name": "…"}} or {"functionCall": …}',
    ]);
  });

  test("a valid event action passes", () => {
    expect(validateLayout(button({ event: { name: "go" } }))).toEqual({ ok: true });
  });

  test("a stray key on a two-object-branch union is dropped, leaving the shape", () => {
    const r = validateLayout(button({ event: { name: "go" }, bogus: 1 }));
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'components[1] (b): action: must be {"event": {"name": "…"}} or {"functionCall": …}',
    ]);
  });

  test("a stray key on Icon.name is dropped, leaving the shape", () => {
    const r = validateLayout(icon({ svgPath: "M0 0", id: 1 }));
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.length).toBe(1);
    expect(r.errors[0]).toContain("name: must be one of accountCircle");
    expect(r.errors[0]).toContain('{"@path"} binding');
  });

  test("the single object branch's stray key and the numeric text still collapse as before", () => {
    const rows = validateLayout([
      {
        id: "root",
        component: "DataTable",
        columns: [{ key: "id", label: "ID" }],
        rows: { "@path": "x", bogus: 1 },
      },
    ]);
    expect(rows.ok).toBe(false);
    if (rows.ok) throw new Error("expected failure");
    expect(rows.errors).toEqual([
      'components[0] (root): rows: unexpected property "bogus"',
      'components[0] (root): rows: must be an array of objects or {"@path": "…"}',
    ]);

    const text = validateLayout([{ id: "root", component: "Text", text: 5 }]);
    expect(text.ok).toBe(false);
    if (text.ok) throw new Error("expected failure");
    expect(text.errors.length).toBe(1);
  });

  test("valid layouts of the touched components still pass", () => {
    expect(validateLayout(button({ functionCall: { "@call": "openUrl", args: { url: "https://x.test" } } }))).toEqual({
      ok: true,
    });
    expect(validateLayout(icon({ svgPath: "M0 0" }))).toEqual({ ok: true });
    expect(
      validateLayout([
        {
          id: "root",
          component: "DataTable",
          columns: [{ key: "id", label: "ID" }],
          rows: { "@path": "/datasets/a/rows" },
        },
      ]),
    ).toEqual({ ok: true });
    expect(
      validateLayout([
        { id: "root", component: "Tabs", tabs: [{ title: "A", child: "t" }] },
        { id: "t", component: "Text", text: "hi" },
      ]),
    ).toEqual({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// The catalog itself.
// ---------------------------------------------------------------------------

describe("catalog", () => {
  test("publishes our catalog id and protocol version", () => {
    expect(catalog.catalogId).toBe("https://a2ui.local/catalogs/a2ui/v1/catalog.json");
    expect(CATALOG_ID).toBe(catalog.catalogId);
    expect(catalog.protocolVersion).toBe("1.0");
    expect(catalog.functions).toEqual({});
  });

  test("ships the 18 basic components and our 5 custom ones", () => {
    expect(basicComponentNames.length).toBe(18);
    expect(catalogComponentNames.length).toBe(23);
    for (const custom of ["DataTable", "RecordCard", "FormCard", "ConfirmCard", "HealthCard"]) {
      expect(catalogComponentNames).toContain(custom);
    }
  });

  test("the vendored catalog is not mutated by our additions", () => {
    // The five custom components must live only in the merged view: the
    // vendored document is re-copied verbatim on a web_core upgrade.
    expect(Object.keys(basicCatalogData.components)).not.toContain("DataTable");
    expect(Object.keys(catalog.components)).toContain("DataTable");
  });

  test("all 18 basic components compile — the ref-trap guard", () => {
    expect(catalogCompileErrors()).toEqual([]);
    for (const name of basicComponentNames) {
      const validate = componentValidator(name);
      expect(validate).toBeDefined();
      expect(typeof validate).toBe("function");
    }
    expect(basicComponentNames.length).toBe(18);
  });

  test("all 23 components compile, custom ones included", () => {
    for (const name of catalogComponentNames) expect(componentValidator(name)).toBeDefined();
  });

  test("registering common_types under its own $id breaks 17 of 18 — the trap, pinned", () => {
    // This test does NOT exercise our loader; it demonstrates why the loader
    // re-identifies both documents into one URL space instead of trusting the
    // `$id` each file declares. If a future reader "fixes" the loader back to
    // `commonTypesData.$id`, `all 18 basic components compile` fails.
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    ajv.addSchema(commonTypesData, commonTypesData.$id);
    ajv.addSchema(basicCatalogData, basicCatalogData.$id);

    const failures: string[] = [];
    for (const name of Object.keys(basicCatalogData.components)) {
      try {
        ajv.compile({ $ref: `${basicCatalogData.$id}#/components/${name}` });
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    expect(failures.length).toBe(17);
    expect(failures[0]).toContain("can't resolve reference common_types.json#/$defs/");
  });

  test("fixing only the key leaves 12 failures: common_types refs catalog.json", () => {
    // Measured: keying common_types by the resolved sibling id repairs the 17,
    // but common_types' own refs (`catalog.json#/$defs/anyFunction`) resolve
    // against its declared `$id`. Both documents must therefore be re-identified
    // into the catalog's URL space — which is what the loader does.
    const resolvedSibling = new URL("common_types.json", basicCatalogData.$id).toString();
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    ajv.addSchema(commonTypesData, resolvedSibling);
    ajv.addSchema(basicCatalogData, basicCatalogData.$id);

    const failures: string[] = [];
    for (const name of basicComponentNames) {
      try {
        ajv.compile({ $ref: `${basicCatalogData.$id}#/components/${name}` });
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    expect(failures.length).toBe(12);
    expect(failures[0]).toContain("can't resolve reference catalog.json#/$defs/anyFunction");
  });

  test("string formats are enforced, not silently ignored", () => {
    const validate = componentValidator("DateTimeInput");
    if (validate === undefined) throw new Error("DateTimeInput not compiled");
    // `min` is a DynamicString refined by `format: date|time|date-time`.
    const ok = validate({
      id: "d",
      component: "DateTimeInput",
      value: "2026-01-02",
      min: "2026-01-01",
    });
    expect(ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Custom components.
// ---------------------------------------------------------------------------

describe("custom components", () => {
  const table: A2uiComponent = {
    id: "root",
    component: "DataTable",
    columns: [
      { key: "id", label: "ID" },
      { key: "name", label: "Name", type: "text" },
    ],
    rows: { "@path": "/datasets/result:GetPets:7f3a/rows" },
    rowAction: { event: "select_row", idField: "id" },
  };

  test("DataTable with columns and rows passes", () => {
    expect(validateLayout([table]).ok).toBe(true);
  });

  test("DataTable rejects literal rows: rows must be a binding", () => {
    const r = validateLayout([
      { id: "root", component: "DataTable", columns: [{ key: "id", label: "ID" }], rows: [{ id: 1 }] },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join("\n")).toContain(
      'components[0] (root): rows must be a binding, not an inline array',
    );
  });

  test("DataTable missing rows fails", () => {
    const r = validateLayout([{ id: "root", component: "DataTable", columns: [] }]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join()).toContain('missing required property "rows"');
  });

  test("children of a DataTable under a Text root fail with a root/parent error", () => {
    // `Card` takes one `child`; pointing it at a DataTable whose own `child`
    // does not exist blends both: the reference resolves to a Text that cannot
    // hold a table.
    const r = validateLayout([
      { id: "root", component: "Text", text: "hello" },
      { id: "table", component: "DataTable", columns: [], rows: [] },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    const joined = r.errors.join("\n");
    expect(joined).toContain("data layout has 2 root components");
    expect(joined).toContain('"root"');
    expect(joined).toContain('"table"');
  });

  test("a malformed DataTable column is located by index and property", () => {
    const r = validateLayout([
      {
        id: "root",
        component: "DataTable",
        columns: [{ key: "id" }, { key: "name", label: "Name", type: "bogus" }],
        rows: [],
      },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    const joined = r.errors.join("\n");
    expect(joined).toContain('components[0] (root): columns[0]: missing required property "label"');
    expect(joined).toContain("columns[1].type: must be one of");
  });

  test("RecordCard requires title and fields", () => {
    expect(
      validateLayout([
        { id: "root", component: "RecordCard", title: "Pet 7", fields: [{ label: "Name", value: "doggie" }] },
      ]).ok,
    ).toBe(true);
    const bad = validateLayout([{ id: "root", component: "RecordCard", title: "Pet 7" }]);
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error("expected failure");
    expect(bad.errors.join()).toContain('missing required property "fields"');
  });

  test("FormCard requires fields and submitAction", () => {
    expect(
      validateLayout([
        {
          id: "root",
          component: "FormCard",
          fields: [{ name: "status", label: "Status", type: "select" }],
          submitAction: { event: "submit_form", proposalId: "p1" },
        },
      ]).ok,
    ).toBe(true);
    const bad = validateLayout([{ id: "root", component: "FormCard", fields: [] }]);
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error("expected failure");
    expect(bad.errors.join()).toContain('missing required property "submitAction"');
  });

  test("ConfirmCard requires proposalId and confirmAction", () => {
    expect(
      validateLayout([
        {
          id: "root",
          component: "ConfirmCard",
          title: "Delete pet 7",
          proposalId: "p1",
          confirmAction: { event: "confirm", proposalId: "p1" },
          diff: [{ field: "name", from: "doggie", to: null, sensitive: false }],
        },
      ]).ok,
    ).toBe(true);
    const bad = validateLayout([
      { id: "root", component: "ConfirmCard", title: "Delete", confirmAction: { event: "c" } },
    ]);
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error("expected failure");
    const joined = bad.errors.join("\n");
    expect(joined).toContain('missing required property "proposalId"');
    expect(joined).toContain('confirmAction: missing required property "proposalId"');
  });

  test("HealthCard requires status and message", () => {
    expect(
      validateLayout([
        { id: "root", component: "HealthCard", status: "unknown", message: "no health endpoint" },
      ]).ok,
    ).toBe(true);
    const bad = validateLayout([{ id: "root", component: "HealthCard", status: "up" }]);
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error("expected failure");
    const joined = bad.errors.join("\n");
    expect(joined).toContain('missing required property "message"');
    expect(joined).toContain("must be one of ok, degraded, down, unknown");
  });
});

describe("proposal ids must name a composed proposal", () => {
  const FORM = {
    id: "root",
    component: "FormCard",
    fields: [{ name: "name", label: "Name", type: "text" }],
    submitAction: { event: "submit", proposalId: "addPet" },
  };

  test("a FormCard naming a proposal the session does not hold is rejected", () => {
    const r = validateLayout([FORM], { proposalIds: [] });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    const joined = r.errors.join("\n");
    expect(joined).toContain('submitAction.proposalId names proposal "addPet"');
    expect(joined).toContain("not a proposal composed in this session");
  });

  test("a FormCard naming a composed proposal passes", () => {
    expect(validateLayout([FORM], { proposalIds: ["addPet"] })).toEqual({ ok: true });
  });

  test("ConfirmCard checks both proposalId and confirmAction.proposalId", () => {
    const confirm = {
      id: "root",
      component: "ConfirmCard",
      title: "Delete pet 7",
      proposalId: "p-real",
      confirmAction: { event: "confirm", proposalId: "p-ghost" },
    };
    const r = validateLayout([confirm], { proposalIds: ["p-real"] });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join("\n")).toContain('confirmAction.proposalId');
    expect(r.errors.join("\n")).toContain('"p-ghost"');
  });

  test("without proposalIds the check is skipped, so standalone callers stay schema-only", () => {
    expect(validateLayout([FORM])).toEqual({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// Fallback layout.
// ---------------------------------------------------------------------------

describe("fallbackTableLayout", () => {
  const digest: ResultDigest = {
    ref: "result:GetPets:7f3a",
    operationId: "GetPets",
    count: 5,
    fields: ["created_at", "name", "id", "status", "age", "breed", "color", "weight"],
    sample: [{ id: 1, name: "doggie" }],
    truncated: false,
  };

  test("produces a layout that passes validateLayout", () => {
    const layout = fallbackTableLayout(digest);
    expect(validateLayout(layout)).toEqual({ ok: true });
  });

  test("caps columns at six, preferring id, name, status first", () => {
    const [table] = fallbackTableLayout(digest);
    const columns = table?.["columns"] as Array<{ key: string; label: string }>;
    expect(columns.map((column) => column.key)).toEqual([
      "id",
      "name",
      "status",
      "created_at",
      "age",
      "breed",
    ]);
    expect(columns[0]?.label).toBe("ID");
    expect(columns[3]?.label).toBe("Created at");
  });

  test("binds rows to the dataset path, never to inline data", () => {
    const [table] = fallbackTableLayout(digest);
    expect(table?.["rows"]).toEqual({ "@path": "/datasets/result:GetPets:7f3a/rows" });
  });

  test("survives a digest with no fields", () => {
    const layout = fallbackTableLayout({ ...digest, fields: [] });
    expect(validateLayout(layout)).toEqual({ ok: true });
  });

  test("escapes a ref containing a slash per RFC 6901", () => {
    const [table] = fallbackTableLayout({ ...digest, ref: "result/GetPet:7" });
    expect(table?.["rows"]).toEqual({ "@path": "/datasets/result~1GetPet:7/rows" });
  });

  test("escapes a ref containing a tilde per RFC 6901", () => {
    const [table] = fallbackTableLayout({ ...digest, ref: "result~GetPet:7" });
    expect(table?.["rows"]).toEqual({ "@path": "/datasets/result~0GetPet:7/rows" });
  });

  test("a slash-bearing ref still produces a validating layout", () => {
    expect(validateLayout(fallbackTableLayout({ ...digest, ref: "a/b~c" }))).toEqual({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// Prompt summary stability.
// ---------------------------------------------------------------------------

describe("catalogSummaryForPrompt", () => {
  test("is byte-identical across calls", () => {
    expect(catalogSummaryForPrompt()).toBe(catalogSummaryForPrompt());
  });

  test("is sorted by component name", () => {
    const names = catalogSummaryForPrompt()
      .split("\n")
      .map((line) => line.slice(2, line.indexOf(":")));
    expect(names).toEqual([...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(names.length).toBe(23);
  });

  test("has one line per component, each with a purpose", () => {
    for (const line of catalogSummaryForPrompt().split("\n")) {
      expect(line).toMatch(/^- [A-Za-z]+: \S/);
      expect(line.length).toBeLessThan(140);
    }
  });

  test("lists every catalog component exactly once", () => {
    const text = catalogSummaryForPrompt();
    for (const name of catalogComponentNames) {
      expect(text.split("\n").filter((line) => line.startsWith(`- ${name}:`)).length).toBe(1);
    }
  });
});

// ---------------------------------------------------------------------------
// Fix round 1, minors 8 and 9: inline row payload and dangling dataset refs.
// ---------------------------------------------------------------------------

describe("binding discipline", () => {
  const inline = [
    { id: "root", component: "DataTable", columns: [{ key: "id", label: "ID" }], rows: [{ id: 1 }] },
  ];

  test("inline rows are rejected with the component and the property named", () => {
    const r = validateLayout(inline);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors).toEqual([
      'components[0] (root): rows must be a binding, not an inline array — ' +
        'write {"@path": "/datasets/<ref>/rows"} and put the rows in the data model',
    ]);
  });

  test("a pure array property is not a binding slot and stays legal", () => {
    // `columns` is only ever an array; the rule must not fire on it.
    const r = validateLayout([
      {
        id: "root",
        component: "DataTable",
        columns: [{ key: "id", label: "ID" }],
        rows: { "@path": "/datasets/a/rows" },
      },
    ]);
    expect(r).toEqual({ ok: true });
  });

  test("an unknown dataset ref is rejected and names the ref", () => {
    const r = validateLayout(
      [
        {
          id: "root",
          component: "DataTable",
          columns: [{ key: "id", label: "ID" }],
          rows: { "@path": "/datasets/result:GetPets:ghost/rows" },
        },
      ],
      { datasetKeys: ["result:GetPets:aaaa1111"] },
    );
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    const joined = r.errors.join("\n");
    expect(joined).toContain('@path "/datasets/result:GetPets:ghost/rows" does not resolve');
    expect(joined).toContain("available: result:GetPets:aaaa1111");
  });

  test("a known dataset ref passes, escaped segments included", () => {
    const r = validateLayout(
      [
        {
          id: "root",
          component: "DataTable",
          columns: [{ key: "id", label: "ID" }],
          rows: { "@path": "/datasets/entity~1pet~1:1/rows" },
        },
      ],
      { datasetKeys: ["entity/pet/:1"] },
    );
    expect(r).toEqual({ ok: true });
  });

  test("a @path outside /datasets/ is not a dataset claim and passes", () => {
    const r = validateLayout(
      [
        {
          id: "root",
          component: "Card",
          child: "text",
        },
        { id: "text", component: "Text", text: { "@path": "/user/name" } },
      ],
      { datasetKeys: [] },
    );
    expect(r).toEqual({ ok: true });
  });
});
