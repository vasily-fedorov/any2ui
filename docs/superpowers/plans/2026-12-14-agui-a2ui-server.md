# AG-UI / A2UI v1.0 Server Consolidation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `packages/a2ui-server` the only application in the repository and make it speak the standard A2UI v1.0 binding over AG-UI (`POST /awp`, alias `POST /ag-ui`) with the official basic catalog v1.0.

**Architecture:** The orchestrator keeps producing internal `StreamChunk`s; a new canonical `surface` chunk carries a list of `A2uiWireMessage` operations that the AG-UI transport renders as `ACTIVITY_SNAPSHOT` and the legacy `/api/*` transport renders as `data-surface` parts. The wire catalog becomes the vendored official basic v1.0 catalog only; the five old custom components are replaced by basic compositions. Actions arrive in `forwardedProps.a2uiAction.userAction` (the flat form stays as legacy), and an action carrying `proposalId` executes the stored proposal before the ordinary LLM turn.

**Tech Stack:** Bun 1.3.14, TypeScript 5.7.2 (`types: []` for package `src`), Hono 5.0.2, Vercel AI SDK 6, zod 3.25.76, `@ag-ui/core@1.0.5`, `@a2ui/web_core@0.18.0` (exact test-only devDependencies of `a2ui-server`), Ajv 8.20.0.

**Spec:** `docs/superpowers/specs/2026-12-14-agui-a2ui-server-design.md`

## Global Constraints

- `packages/a2ui-server` is the only application; delete `packages/web-client/**` and its root-script references.
- Exact dependency pins only (`bunfig.toml` has `exact = true`): no `^`/`~` in `package.json`.
- Package `src` compiles with `types: []`; host globals only via `src/runtime.ts`; no `/// <reference types=... />` in `packages/*/src`.
- Never use `as any`, `@ts-ignore`, or `@ts-expect-error`.
- The wire catalog is always `https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`; the names `DataTable`, `RecordCard`, `FormCard`, `ConfirmCard`, `HealthCard` must not remain in the catalog, validator, prompt, or emitted surfaces.
- `/awp` and `/ag-ui` emit no `CUSTOM`. Standard order is `RUN_STARTED` → text groups and/or `ACTIVITY_SNAPSHOT` → `RUN_FINISHED`; errors after the stream opens are `RUN_ERROR` only.
- Internal `POST /api/chat`, `POST /api/action`, `POST /api/execute`, `/api/session*`, `/api/health` remain mounted with their current `data-surface` transport.
- Do not change `config/`, `profiles/`, `processes/`, `evals/`, `specs/`, or `packages/api-profiler`.

---

### Task 1: Remove the web client and add AG-UI/A2UI contract devDependencies

**Files:**
- Delete: `packages/web-client/**`
- Modify: `package.json` (remove `dev:client` and the now-empty `build` script)
- Modify: `packages/a2ui-server/package.json` (add exact devDependencies `@ag-ui/core: 1.0.5`, `@a2ui/web_core: 0.18.0`)
- Modify: `bun.lock` (via `bun install`)
- Test: create `packages/a2ui-server/test/agui-libs.test.ts`

- [ ] **Step 1: Write the dependency smoke test**

Create `packages/a2ui-server/test/agui-libs.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { AgentToRendererMessageSchema } from "@a2ui/web_core/v1_0";

describe("AG-UI and A2UI test validators", () => {
  test("RunAgentInputSchema accepts a minimal run input", () => {
    expect(
      RunAgentInputSchema.safeParse({ threadId: "t1", runId: "r1", messages: [] }).success,
    ).toBe(true);
  });

  test("AgentToRendererMessageSchema accepts a basic createSurface", () => {
    const op = {
      version: "1.0",
      createSurface: {
        surfaceId: "main",
        catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
        components: [{ id: "root", component: "Text", text: "hi" }],
      },
    };
    expect(AgentToRendererMessageSchema.safeParse(op).success).toBe(true);
  });
});
```

- [ ] **Step 2: Run it to confirm it fails before the dependencies exist**

Run: `cd packages/a2ui-server && bun test test/agui-libs.test.ts`
Expected: FAIL (cannot resolve `@ag-ui/core` / `@a2ui/web_core`).

- [ ] **Step 3: Remove the client and install the two exact test-only dependencies**

```bash
cd /home/fvv/workspace/a2ui
rm -rf packages/web-client
python3 - <<'PY'
import json
root = json.load(open("package.json"))
root["scripts"].pop("dev:client", None)
root["scripts"].pop("build", None)
with open("package.json", "w") as f:
    json.dump(root, f, indent=2)
    f.write("\n")
srv = json.load(open("packages/a2ui-server/package.json"))
srv["devDependencies"]["@ag-ui/core"] = "1.0.5"
srv["devDependencies"]["@a2ui/web_core"] = "0.18.0"
with open("packages/a2ui-server/package.json", "w") as f:
    json.dump(srv, f, indent=2)
    f.write("\n")
PY
bun install
```

- [ ] **Step 4: Run the smoke test, the full suite, and typecheck**

Run: `cd packages/a2ui-server && bun test test/agui-libs.test.ts`
Expected: PASS (2 tests).

Run: `cd /home/fvv/workspace/a2ui && bun test && bun run typecheck`
Expected: all remaining tests pass; typecheck exit 0.

- [ ] **Step 5: Commit**

```bash
git rm -r packages/web-client
git add package.json bun.lock packages/a2ui-server/package.json packages/a2ui-server/test/agui-libs.test.ts
git commit -m "chore: remove web client and add AG-UI/A2UI contract test dependencies"
```

---

### Task 2: Canonical surface operations and legacy `data-surface` mapping

**Files:**
- Modify: `packages/shared-protocol/src/stream.ts`
- Modify: `packages/a2ui-server/src/orchestrator/chat.ts`
- Modify: `packages/a2ui-server/src/http/stream.ts`
- Modify: `packages/a2ui-server/src/index.ts`
- Test: `packages/a2ui-server/test/orchestrator-read.test.ts`, `packages/a2ui-server/test/http-routes.test.ts`

**Interfaces:**
- Produces: `A2uiWireMessage` includes `deleteSurface`; `createSurface` gains optional `components`/`dataModel`.
- Produces: `SurfaceChunk { type: "surface"; id: string; operations: A2uiWireMessage[] }`.
- Produces: `surfaceOperations(session, components, extraDataModel?): A2uiWireMessage[]` exported from `orchestrator/chat.ts`.
- `RENDER_LAYOUT_TOOL` args become `{ components, dataModel? }`; `CallOutcome.layout` becomes `{ components, dataModel }`.

- [ ] **Step 1: Extend the shared wire message type**

In `packages/shared-protocol/src/stream.ts`, replace `A2uiWireMessage` with:

```ts
export type A2uiWireMessage =
  | {
      version: "1.0";
      createSurface: {
        surfaceId: string;
        catalogId: string;
        components?: A2uiComponent[];
        dataModel?: Record<string, unknown>;
      };
    }
  | { version: "1.0"; updateComponents: { surfaceId: string; components: A2uiComponent[] } }
  | { version: "1.0"; updateDataModel: { surfaceId: string; path: string; value: unknown } }
  | { version: "1.0"; deleteSurface: { surfaceId: string } };
```

- [ ] **Step 2: Write the failing surface-chunk test in `orchestrator-read.test.ts`**

Replace the `surfaceParts` helper with:

```ts
function surfaceParts(chunks: readonly StreamChunk[]): { id: string; json: string }[] {
  const surface = chunks.find(
    (chunk): chunk is Extract<StreamChunk, { type: "surface" }> => chunk.type === "surface",
  );
  if (surface === undefined) return [];
  const create = surface.operations.find((op) => "createSurface" in op)?.createSurface;
  return [
    { id: surface.id, json: JSON.stringify(create?.components ?? []) },
    { id: `${surface.id}:data`, json: JSON.stringify(create?.dataModel ?? {}) },
  ];
}
```

Replace every `chunk.type === "data-surface"` with `chunk.type === "surface"` in this file. Add inside `describe("read turn")`:

```ts
test("the first surface is an inline createSurface snapshot", async () => {
  const h = await collect([
    [{ type: "tool-call", id: "c1", name: "GetPets", args: {} }, { type: "finish", usage: USAGE }],
    [{ type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: TABLE_ARGS }, { type: "finish", usage: USAGE }],
  ]);
  const surface = h.chunks.find(
    (chunk): chunk is Extract<StreamChunk, { type: "surface" }> => chunk.type === "surface",
  );
  expect(surface?.operations[0]).toMatchObject({
    version: "1.0",
    createSurface: { surfaceId: "main" },
  });
  expect(surface?.operations[0]).toHaveProperty("createSurface.components");
  expect(surface?.operations[0]).toHaveProperty("createSurface.dataModel");
});
```

- [ ] **Step 3: Run the focused test to see it fail**

Run: `cd packages/a2ui-server && bun test test/orchestrator-read.test.ts`
Expected: FAIL (`StreamChunk` has no `surface`; still yields `data-surface`).

- [ ] **Step 4: Implement `surfaceOperations` and the surface chunk**

In `packages/a2ui-server/src/orchestrator/chat.ts`:

1. Import `A2uiWireMessage` from `@a2ui/shared-protocol`.
2. Add:

```ts
export interface SurfaceChunk {
  type: "surface";
  id: string;
  operations: A2uiWireMessage[];
}
```

3. Change `StreamChunk` to use `SurfaceChunk` instead of the two `DataSurfacePart` variants.
4. Replace `surfaceChunks` with:

```ts
export function surfaceOperations(
  session: SessionState,
  components: readonly A2uiComponent[],
  extraDataModel: Record<string, unknown> = {},
): A2uiWireMessage[] {
  const surfaceId = session.screenContext.surfaceId;
  const datasets: Record<string, { rows: unknown[] }> = {};
  for (const [key, entry] of session.datasets) datasets[key] = { rows: rowsOf(entry) };
  const dataModel = { ...extraDataModel, datasets };
  const operations: A2uiWireMessage[] = [];
  if (surfaceCreated.has(session)) {
    operations.push({ version: "1.0", deleteSurface: { surfaceId } });
  }
  surfaceCreated.add(session);
  operations.push({
    version: "1.0",
    createSurface: { surfaceId, catalogId: CATALOG_ID, components: [...components], dataModel },
  });
  return operations;
}
```

5. Extend `RENDER_LAYOUT_SCHEMA.properties` with `dataModel: { type: "object", description: "Optional initial root data model for the surface.", additionalProperties: true }` (still required only `components`).
6. Change `componentsFromArgs` to return `Parsed<Layout>` where:

```ts
type Layout = { components: A2uiComponent[]; dataModel: Record<string, unknown> };
```

Validation: `args.components` must be an array; `args.dataModel` when present must be a record; return `{ components, dataModel }` (empty object when absent). Update the error example to a basic `Column`/`Text` example.
7. Change `CallOutcome.layout` type to `Layout | null`; on accepted layout return `{ content: "layout accepted", layout: parsed.value }`.
8. In `runTurn`: `validateLayout(parsed.value.components, ...)`; fallback assigns `layout = { components: fallbackTableLayout(digestFromEntry(entry)), dataModel: {} }`; emitting becomes:

```ts
for (const chunk of [
  {
    type: "surface" as const,
    id: ctx.session.screenContext.surfaceId,
    operations: surfaceOperations(ctx.session, layout.components, layout.dataModel),
  },
]) yield chunk;
```

- [ ] **Step 5: Map `SurfaceChunk` to legacy `data-surface` in `http/stream.ts`**

Import `A2uiWireMessage` from `@a2ui/shared-protocol`. Add:

```ts
function surfaceUiChunks(chunk: Extract<StreamChunk, { type: "surface" }>): ServerChunk[] {
  const structure: A2uiWireMessage[] = [];
  const data: A2uiWireMessage[] = [];
  for (const op of chunk.operations) {
    if ("createSurface" in op) {
      const { surfaceId, catalogId, components, dataModel } = op.createSurface;
      structure.push({ version: "1.0", createSurface: { surfaceId, catalogId } });
      if (components !== undefined) {
        structure.push({ version: "1.0", updateComponents: { surfaceId, components } });
      }
      if (dataModel !== undefined) {
        data.push({ version: "1.0", updateDataModel: { surfaceId, path: "/", value: dataModel } });
      }
    } else if ("updateDataModel" in op) {
      data.push(op);
    } else {
      structure.push(op);
    }
  }
  const out: ServerChunk[] = [
    { type: "data-surface", id: chunk.id, data: { messages: structure } } as ServerChunk,
  ];
  if (data.length > 0) {
    out.push({
      type: "data-surface",
      id: `${chunk.id}:data`,
      data: { messages: data },
    } as ServerChunk);
  }
  return out;
}
```

In `createChunkEmitter.emit`:

```ts
if (chunk.type === "text") { /* existing text handling */ }
if (chunk.type === "surface") return surfaceUiChunks(chunk);
return [chunk];
```

Export `surfaceOperations` and `SurfaceChunk` from `src/index.ts`.

- [ ] **Step 6: Confirm the legacy HTTP tests still describe `/api/chat`**

No edits are needed in `packages/a2ui-server/test/http-routes.test.ts` or `packages/a2ui-server/test/session-switch.test.ts` in this task: both drive `/api/chat` through the legacy mapper in `http/stream.ts`, which keeps emitting `data-surface`. If they fail, the mapper in Step 5 is wrong; fix the mapper, do not change the assertions.

- [ ] **Step 7: Run focused tests, full suite, typecheck**

Run: `cd packages/a2ui-server && bun test test/orchestrator-read.test.ts test/http-routes.test.ts test/session-switch.test.ts`
Expected: PASS.

Run: `cd /home/fvv/workspace/a2ui && bun test && bun run typecheck`
Expected: PASS / exit 0.

- [ ] **Step 8: Commit**

```bash
git add packages/shared-protocol/src/stream.ts packages/a2ui-server/src/orchestrator/chat.ts packages/a2ui-server/src/http/stream.ts packages/a2ui-server/src/index.ts packages/a2ui-server/test/orchestrator-read.test.ts packages/a2ui-server/test/http-routes.test.ts packages/a2ui-server/test/session-switch.test.ts
git commit -m "feat(protocol): canonical A2UI surface operations with inline createSurface snapshots"
```

---

### Task 3: Official basic catalog v1.0 only and basic-component compositions

**Files:**
- Modify: `packages/a2ui-server/src/render/catalog.ts`
- Modify: `packages/a2ui-server/src/render/layout.ts`
- Modify: `packages/a2ui-server/src/render/reference.ts`
- Modify: `packages/a2ui-server/src/prompt/blocks.ts`
- Modify: `packages/a2ui-server/src/orchestrator/chat.ts` (`describeProposal`)
- Modify tests: `packages/a2ui-server/test/layout-validate.test.ts`, `render-reference.test.ts`, `prompt-blocks.test.ts`, `orchestrator-read.test.ts`, `tools.test.ts`, `session-switch.test.ts`, `http-routes.test.ts`

**Interfaces:**
- `CATALOG_ID` becomes `https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`.
- `catalogComponentNames` contains only the 18 official basic components; `catalog.functions` carries the official functions.
- `validateLayout` rejects unknown/basic-excluded names (`DataTable`, `RecordCard`, `FormCard`, `ConfirmCard`, `HealthCard`), validates a `List.children` template `path` under `/datasets/`, and checks any literal `proposalId` under `action.event.context` against `options.proposalIds`.

- [ ] **Step 1: Update the catalog tests first**

In `packages/a2ui-server/test/layout-validate.test.ts`:

- Replace the catalog identity assertion with:

```ts
test("publishes the official basic catalog id and protocol version", () => {
  expect(catalog.catalogId).toBe("https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json");
  expect(CATALOG_ID).toBe(catalog.catalogId);
  expect(catalog.protocolVersion).toBe("1.0");
  expect(Object.keys(catalog.functions).length).toBeGreaterThan(0);
});
```

- Replace the "ships the 18 basic components and our 5 custom ones" test with:

```ts
test("ships exactly the 18 official basic components", () => {
  expect(basicComponentNames.length).toBe(18);
  expect(catalogComponentNames).toEqual(basicComponentNames);
  for (const custom of ["DataTable", "RecordCard", "FormCard", "ConfirmCard", "HealthCard"]) {
    expect(catalogComponentNames).not.toContain(custom);
    expect(componentValidator(custom)).toBeUndefined();
  }
});
```

- Delete the "the vendored catalog is not mutated by our additions", "all 23 components compile, custom ones included", and the entire `describe("custom components", ...)` block.
- Update the slot-table expectation to exactly the 18 basic components:

```ts
expect(slots).toEqual({
  AudioPlayer: [],
  Button: ["child:single"],
  Card: ["child:single"],
  CheckBox: [],
  ChoicePicker: [],
  Column: ["children:list"],
  DateTimeInput: [],
  Divider: [],
  Icon: [],
  Image: [],
  List: ["children:list"],
  Modal: ["trigger:single", "content:single"],
  Row: ["children:list"],
  Slider: [],
  Tabs: ["tabs.*.child:single"],
  Text: [],
  TextField: [],
  Video: [],
});
```

- Replace `DataTable` fixtures with a valid basic table helper:

```ts
function basicTable(datasetKey: string, columns: string[] = ["id", "name"]): A2uiComponent[] {
  return [
    { id: "root", component: "Column", children: ["rows"] },
    { id: "rows", component: "List", children: { componentId: "row", path: `/datasets/${datasetKey}/rows` } },
    { id: "row", component: "Row", children: columns.map((_, index) => `c${index}`) },
    ...columns.map((field, index) => ({
      id: `c${index}`,
      component: "Text",
      text: { "@path": field },
    })),
  ];
}
```

- Apply these exact test edits in `packages/a2ui-server/test/layout-validate.test.ts` (each assertion below was measured on the basic catalog):
  - `"a DataTable missing a required property is an error"` → `"a List missing a required property is an error"`: `validateLayout([{ id: "root", component: "List" }])` errors contain `missing required property "children"`.
  - `"a wrong component const fails the schema"` → use `const validate = componentValidator("List")` and `validate({ id: "t", component: "Card", children: ["t"] }) === false` with an error whose `keyword === "const"`.
  - `"every error names the component index and id"` fixture `t` becomes `{ id: "t", component: "List" }` (missing `children`); `"all errors are returned, not just the first"` fixture `a` becomes `{ id: "a", component: "List" }`.
  - Delete `"row payload keys are never component edges"`, `"a DataTable over a @path binding is untouched by row payload"`, `"a FormCard field default carrying child passes"` and `"RecordCard section fields carrying child pass"`: the components they exercised are gone; `"an Action event context carrying child/children is payload"` stays as the payload-not-edge guard.
  - `"a nested union in a custom component collapses the same way"` → `"a DynamicStringList union collapses to one line naming its shapes"`: `validateLayout([{ id: "root", component: "ChoicePicker", options: [{ label: "a", value: "a" }], value: 5 }])` yields exactly `'components[0] (root): value: must be an array of a string, a {"@path"} binding, or a {"@call"} function call'`.
  - `"a stray key inside a binding names the key and the shape"` in `union collapse keeps a specific diagnosis` → fixture:

    ```ts
    const r = validateLayout([
      { id: "root", component: "List", children: { componentId: "t", path: "/x", bogus: 1 } },
      { id: "t", component: "Text", text: "hi" },
    ]);
    ```

    expected errors in order: `'components[0] (root): children: unexpected property "bogus"'`, `'components[0] (root): children: must be an array of a component id or {"componentId": "…", "path": "…"}'`.
  - The same replacement applies to `"the single object branch's stray key and the numeric text still collapse as before"`: use the `List.children` fixture above and keep the `Text` numeric check.
  - `"valid layouts of the touched components still pass"`: replace its `DataTable` layout with `basicTable("a")` (expect `{ ok: true }`).
  - `"a schema error on a well-formed entry is still reported beside a broken one"`: root `{ id: "root", component: "List" }`; expected line `'components[0] (root): missing required property "children"'`.
  - Delete the `"binding discipline"` tests `"inline rows are rejected..."` and `"a pure array property is not a binding slot and stays legal"` (the inline-binding rule is removed in Step 4). Rewrite its three dangling-ref tests with `Text` components:
    - unknown ref: `[{ id: "root", component: "Text", text: { "@path": "/datasets/result:GetPets:ghost/rows" } }]` with `datasetKeys: ["result:GetPets:aaaa1111"]` → errors contain `@path ".../datasets/result:GetPets:ghost/rows" does not resolve` and `available: result:GetPets:aaaa1111`;
    - escaped ref: same with `"@path": "/datasets/entity~1pet~1:1/rows"` and `datasetKeys: ["entity/pet/:1"]` → `{ ok: true }`;
    - non-dataset path: `Card`+`Text` fixture with `{ "@path": "/user/name" }` stays as-is.
  - In `describe("catalogSummaryForPrompt")`, change `expect(names.length).toBe(23)` to `18`.
  - Rewrite `describe("fallbackTableLayout")` assertions for the new Column/List shape:
    - `"produces a layout that passes validateLayout"` unchanged;
    - `"caps columns at six, preferring id, name, status first"`: the text `@path`s in the returned layout (`layout.filter(c => c.component === "Text").map(c => (c as Record<string, any>).text["@path"])` — write the accessor without `any`: `const text = c["text"]; if (typeof text === "object" && text !== null && !Array.isArray(text)) return String((text as Record<string, unknown>)["@path"]); return ""` ) equal `["id", "name", "status", "created_at", "age", "breed"]`;
    - `"binds rows to the dataset path, never to inline data"`: the `List` component's `children` equals `{ componentId: "row", path: "/datasets/result:GetPets:7f3a/rows" }`;
    - `"survives a digest with no fields"` → `fallbackTableLayout({ ...digest, fields: [] })` equals `[{ id: "root", component: "Text", text: "No records matched." }]` and passes `validateLayout`;
    - the two RFC 6901 escaping tests assert the `List` children's `path` is `/datasets/result~1GetPet:7/rows` and `/datasets/result~0GetPet:7/rows`.
- Delete `describe("custom components", ...)` and replace the custom `proposalIds` tests at the bottom with:

```ts
describe("proposal ids in action.event.context", () => {
  function button(proposalId: string): A2uiComponent[] {
    return [
      { id: "root", component: "Column", children: ["b"] },
      {
        id: "b",
        component: "Button",
        child: "label",
        action: { event: { name: "confirm", context: { proposalId } } },
      },
      { id: "label", component: "Text", text: "Submit" },
    ];
  }

  test("a context proposalId absent from the session is rejected", () => {
    const r = validateLayout(button("addPet"), { proposalIds: [] });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected failure");
    expect(r.errors.join("\n")).toContain('action.event.context.proposalId names proposal "addPet"');
    expect(r.errors.join("\n")).toContain("not a proposal composed in this session");
  });

  test("a context proposalId present in the session passes", () => {
    expect(validateLayout(button("p-real"), { proposalIds: ["p-real"] })).toEqual({ ok: true });
  });

  test("without proposalIds the proposal check is skipped", () => {
    expect(validateLayout(button("addPet"))).toEqual({ ok: true });
  });
});
```

- Add a dangling `List.children.path` test:

```ts
test("a List template path under /datasets/ must name a session dataset", () => {
  const r = validateLayout(
    [
      { id: "root", component: "Column", children: ["rows"] },
      { id: "rows", component: "List", children: { componentId: "item", path: "/datasets/result:GetPets:ghost/rows" } },
      { id: "item", component: "Text", text: { "@path": "name" } },
    ],
    { datasetKeys: ["result:GetPets:real"] },
  );
  expect(r.ok).toBe(false);
  if (r.ok) throw new Error("expected failure");
  expect(r.errors.join("\n")).toContain('@path "/datasets/result:GetPets:ghost/rows" does not resolve');
});
```

- [ ] **Step 2: Run the catalog/layout tests to confirm failure**

Run: `cd packages/a2ui-server && bun test test/layout-validate.test.ts`
Expected: FAIL (old `CATALOG_ID` and custom components still present).

- [ ] **Step 3: Reduce `src/render/catalog.ts` to the official basic catalog**

- Change `CATALOG_ID` to `"https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"`.
- Delete the entire `CUSTOM_COMPONENTS` object.
- Set `const mergedComponents: Record<string, JsonSchema> = basicCatalogData.components;` (or drop `mergedComponents` and use `basicCatalogData.components` directly).
- Keep `catalogSchema` with `$id: CATALOG_ID`, `catalogId: CATALOG_ID`, `components: mergedComponents`.
- Set `catalog.functions` to `basicCatalogData.functions ?? {}`.
- Remove `ConfirmCard`, `DataTable`, `FormCard`, `HealthCard`, `RecordCard` entries from `PURPOSE_OVERRIDES`; update comments mentioning custom components.
- Do not change `COMMON_TYPES_ID`/`commonTypesSchema` (the ref-trap fix stays).

- [ ] **Step 4: Update `src/render/layout.ts`**

1. Remove `dataBindingPropsFor` from imports and delete `inlineBindingErrors` plus its call.
2. Replace `proposalIdsOf` with a recursive scan:

```ts
function proposalIdsOf(component: A2uiComponent): Array<{ at: string; id: string }> {
  const found: Array<{ at: string; id: string }> = [];
  const visit = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((entry, index) => visit(entry, `${path}[${index}]`));
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      const nextPath = path === "" ? key : `${path}.${key}`;
      if (key === "proposalId" && typeof child === "string" && child !== "") {
        found.push({ at: nextPath, id: child });
      } else {
        visit(child, nextPath);
      }
    }
  };
  if (isRecord(component["action"])) visit(component["action"], "action");
  return found;
}
```

Leave `unknownProposalErrors` message text as it is (it will now name `action.event.context.proposalId`).
3. Replace `fallbackTableLayout` with:

```ts
export function fallbackTableLayout(digest: ResultDigest): A2uiComponent[] {
  const fields = fallbackColumns(digest.fields);
  if (fields.length === 0) {
    return [{ id: "root", component: "Text", text: "No records matched." }];
  }
  const rowPath = `/datasets/${escapePointerSegment(digest.ref)}/rows`;
  const columnIds = fields.map((_, index) => `c${index}`);
  return [
    { id: "root", component: "Column", children: ["rows"] },
    {
      id: "rows",
      component: "List",
      children: { componentId: "row", path: rowPath },
    },
    { id: "row", component: "Row", children: columnIds },
    ...fields.map((field, index) => ({
      id: `c${index}`,
      component: "Text",
      text: { "@path": field },
    })),
  ];
}
```

4. Extend `pathsOf` to collect `children.path`:

```ts
function pathsOf(value: unknown, out: string[], depth = 0): void {
  if (depth > 8) return;
  if (Array.isArray(value)) {
    for (const entry of value) pathsOf(entry, out, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  const path = value["@path"];
  if (typeof path === "string") out.push(path);
  const children = value["children"];
  if (isRecord(children) && typeof children["path"] === "string") out.push(children["path"]);
  for (const entry of Object.values(value)) pathsOf(entry, out, depth + 1);
}
```

5. Update the `validateLayout` doc comment: replace the `DataTable.rows` inline-binding paragraph with the basic-catalog statement and mention `List.children.path`.

- [ ] **Step 5: Update `src/render/reference.ts`, `src/prompt/blocks.ts`, and `describeProposal`**

In `render/reference.ts`:
- Add `if (name === "DynamicStringList") return "string-list-or-@path";` in `refShape`.
- Update the doc example from `DataTable(...)` to a basic `Column/List` description.

In `prompt/blocks.ts`, replace output rule 4 and the two write examples with:

```ts
"4. Write effects (create/update/delete) never run directly: call the write tool first —",
"   compose the args from `from`, `overrides` and `userFields` — then render the returned",
"   proposalId in a basic Button action (`action.event.context.proposalId`). Never invent a",
"   proposalId and never render a write action before the write tool has returned one.",
```

```ts
"User: delete item 7",
"Call: deleteItem { params: { itemId: 7 } } → proposal (not executed)",
"Render: a Column with Text 'Delete item 7?' and a Button whose action.event.context is {proposalId: <returned id>}.",
"",
"User: create an item",
"Call: createItem { userFields: [\"name\", \"photoUrls\"] } → proposal",
"Render: a Column with TextFields bound to /form/<field> and a Button whose action.event.context is {proposalId: <returned id>, name: {\"@path\": \"/form/name\"}}.",
```

In `orchestrator/chat.ts` `describeProposal`, replace the `render a FormCard/ConfirmCard...` line with:

```ts
const formHint =
  missingFields.length > 0
    ? ` and TextField components for ${missingFields.map((f) => f.name).join(", ")} bound to /form/<field>`
    : "";
lines.push(
  `render a basic Column with Text${formHint} and a Button whose action.event is ` +
    `{"name":"confirm","context":{"proposalId":"${proposal.id}"` +
    (missingFields.length > 0 ? `,<field>:{"@path":"/form/<field>"}` : "") +
    `}}; never invent proposalId`,
);
```

- [ ] **Step 6: Update all fixtures/assertions that used custom components**

Use this helper in `orchestrator-read.test.ts`, `http-routes.test.ts`, and `session-switch.test.ts`:

```ts
function basicTable(datasetKey: string, columns: string[] = ["id", "name"]): Record<string, unknown> {
  return {
    components: [
      { id: "root", component: "Column", children: ["rows"] },
      { id: "rows", component: "List", children: { componentId: "row", path: `/datasets/${datasetKey}/rows` } },
      { id: "row", component: "Row", children: columns.map((_, index) => `c${index}`) },
      ...columns.map((field, index) => ({
        id: `c${index}`,
        component: "Text",
        text: { "@path": field },
      })),
    ],
  };
}
```

- `orchestrator-read.test.ts`: `tableArgs(params)` returns `basicTable(datasetKey(params), ["name", "status"])`. Replace `toContain("DataTable")` assertions with `toContain("List")` (or `"Column"` where checking the root); replace `component: "DataTable"` broken fixtures (`BROKEN`, `broken`) with `{ id: "nope", component: "List" }` / `{ id: "nope", component: "List" }` (missing `children` is still a schema failure whose message contains `missing`). Replace the `"a @path naming no dataset is rejected with the ref in the message"` fixture with:

```ts
const ghost = {
  components: [
    { id: "root", component: "Text", text: { "@path": "/datasets/result:GetPets:ghost/rows" } },
  ],
};
```

Delete the `"inline rows are rejected as a binding violation, naming component and prop"` test: the inline-binding rule is removed with `DataTable` in Step 4. Replace the `formArgs` helper with:

```ts
function formArgs(proposalId: string): Record<string, unknown> {
  return {
    components: [
      { id: "root", component: "Column", children: ["name", "submit"] },
      { id: "name", component: "TextField", label: "Name", value: { "@path": "/form/name" } },
      {
        id: "submit",
        component: "Button",
        child: "submitLabel",
        action: { event: { name: "confirm", context: { proposalId } } },
      },
      { id: "submitLabel", component: "Text", text: "Submit" },
    ],
  };
}
```

Update the two proposal-id assertions to expect `action.event.context.proposalId names proposal "addPet"` and `toContain("Button")`.
- `http-routes.test.ts`: `layoutFor(params)` returns `basicTable(datasetKey(params), ["id"])`; `expect(JSON.stringify(structure?.["data"])).toContain("Column")` instead of `"DataTable"`.
- `session-switch.test.ts`: `LAYOUT` becomes `basicTable(petDatasetKey(), ["id"])`, and `layoutFor(key)` returns `basicTable(key, ["id"])`; no custom-component assertions exist in that file.
- `render-reference.test.ts`: replace the `DataTable` test with a `List`/`Column` test:

```ts
test("List and Column show the exact property names the model needs", () => {
  const list = byName.get("List");
  expect(list).toContain("children: id-list-or-{componentId,path}");
  expect(list).toContain('component: "List"');
  const column = byName.get("Column");
  expect(column).toContain("children: id-list-or-{componentId,path}");
  expect(column).toContain('component: "Column"');
});
```

- `prompt-blocks.test.ts`: replace `DataTable` in `catalogSummary` and the fake render-tool description strings with `List`/`Column` (`"Components: Column, Text, List."` and `"Component reference:\\nColumn(id,component,children)"`).
- `tools.test.ts`: the test title/comment mentions FormCard only; no behavioral change needed.

- [ ] **Step 7: Run focused tests, full suite, and typecheck**

Run: `cd packages/a2ui-server && bun test test/layout-validate.test.ts test/render-reference.test.ts test/prompt-blocks.test.ts test/orchestrator-read.test.ts test/http-routes.test.ts test/session-switch.test.ts test/tools.test.ts`
Expected: PASS.

Run: `cd /home/fvv/workspace/a2ui && bun test && bun run typecheck`
Expected: PASS / exit 0.

- [ ] **Step 8: Commit**

```bash
git add packages/a2ui-server/src/render/catalog.ts packages/a2ui-server/src/render/layout.ts packages/a2ui-server/src/render/reference.ts packages/a2ui-server/src/prompt/blocks.ts packages/a2ui-server/src/orchestrator/chat.ts packages/a2ui-server/test/layout-validate.test.ts packages/a2ui-server/test/render-reference.test.ts packages/a2ui-server/test/prompt-blocks.test.ts packages/a2ui-server/test/orchestrator-read.test.ts packages/a2ui-server/test/tools.test.ts packages/a2ui-server/test/session-switch.test.ts packages/a2ui-server/test/http-routes.test.ts
git commit -m "feat(render): switch to the official basic catalog v1.0 and basic compositions"
```

---

### Task 4: AG-UI input validation, capabilities, and the `/awp` stream

**Files:**
- Create: `packages/a2ui-server/src/agui/input.ts`
- Create: `packages/a2ui-server/src/agui/capabilities.ts`
- Create: `packages/a2ui-server/src/http/agui.ts`
- Modify: `packages/a2ui-server/src/orchestrator/chat.ts` (`TurnContext.surfaces`, no-surface mode)
- Modify: `packages/a2ui-server/src/http/context.ts` (`openTurn` options)
- Modify: `packages/a2ui-server/src/server.ts` (CORS + mount `/awp`, `/ag-ui`)
- Modify: `packages/a2ui-server/src/index.ts`
- Test: create `packages/a2ui-server/test/agui.test.ts`

**Interfaces:**
- `parseRunAgentInput(value: unknown): { ok: true; value: RunAgentInput } | { ok: false; error: string }`
- `aguiMessagesToTurn(messages: readonly AguiMessage[]): { role: "user" | "assistant"; text: string }[]`
- `parseAguiAction(forwardedProps: unknown): { ok: true; action?: AguiAction; legacy?: boolean } | { ok: false; error: string }`
- `capabilitiesOf(forwardedProps: unknown): { surfaces: boolean }`
- `mountAgui(app: Hono, env: HttpEnv): void` mounts `POST /awp` and `POST /ag-ui`.
- `TurnContext.surfaces?: boolean`; `openTurn(..., options: { health?: boolean; surfaces?: boolean })`.

- [ ] **Step 1: Write the failing AG-UI transport tests**

Create `packages/a2ui-server/test/agui.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import type { ApiProfile } from "@a2ui/shared-protocol";
import { sha256Hex } from "@a2ui/shared-protocol/openapi";
import {
  ActivitySnapshotEventSchema,
  RunAgentInputSchema,
  RunErrorEventSchema,
  RunFinishedEventSchema,
  RunStartedEventSchema,
  TextMessageContentEventSchema,
  TextMessageEndEventSchema,
  TextMessageStartEventSchema,
} from "@ag-ui/core/schemas";
import { AgentToRendererMessageSchema } from "@a2ui/web_core/v1_0";
import type { TargetConfig } from "../src/config";
import type { LlmEvent, LlmRequest, LlmStream } from "../src/orchestrator/chat";
import { RENDER_LAYOUT_TOOL } from "../src/orchestrator/chat";
import type { OperationDescriptor } from "../src/openapi/parser";
import { createServer } from "../src/server";
import type { ServerDeps, TargetBundle } from "../src/server";
import { stableStringify } from "../src/prompt/serialize";

const CATALOG_ID = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
const USAGE = { promptTokens: 100, completionTokens: 10, cacheHitTokens: 80 };

function datasetKey(params: Record<string, unknown> = {}): string {
  return `result:GetPets:${sha256Hex(stableStringify(params)).slice(0, 8)}`;
}

function basicTable(params: Record<string, unknown> = {}): Record<string, unknown> {
  const key = datasetKey(params);
  return {
    components: [
      { id: "root", component: "Column", children: ["rows"] },
      { id: "rows", component: "List", children: { componentId: "row", path: `/datasets/${key}/rows` } },
      { id: "row", component: "Row", children: ["name", "status"] },
      { id: "name", component: "Text", text: { "@path": "name" } },
      { id: "status", component: "Text", text: { "@path": "status" } },
    ],
  };
}

function readThenRender(): readonly (readonly LlmEvent[])[] {
  return [
    [
      { type: "tool-call", id: "c1", name: "GetPets", args: { params: { status: "available" } } },
      { type: "finish", usage: USAGE },
    ],
    [
      { type: "text", text: "Available pets." },
      { type: "tool-call", id: "c2", name: RENDER_LAYOUT_TOOL, args: basicTable({ status: "available" }) },
      { type: "finish", usage: USAGE },
    ],
  ];
}

function scriptedLlm(steps: readonly (readonly LlmEvent[])[]): { llm: LlmStream; requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  let index = 0;
  return {
    requests,
    llm: {
      async *stream(req: LlmRequest): AsyncGenerator<LlmEvent, void, void> {
        requests.push(req);
        const script = steps[Math.min(index, steps.length - 1)] ?? [];
        index += 1;
        for (const event of script) yield event;
      },
    },
  };
}

const CONFIG: TargetConfig = {
  id: "petstore",
  title: "Petstore",
  openapiPath: "/specs/petstore.yaml",
  baseUrl: "http://target.test/api/v3",
  processPaths: [],
  models: { render: "render-model", plan: "plan-model" },
  allow: { methods: ["GET"], paths: ["*"] },
};

const GET_PETS: OperationDescriptor = {
  id: "GetPets",
  method: "GET",
  path: "/pet/findByStatus",
  summary: "",
  description: "",
  parameters: [{ name: "status", in: "query", required: false, schema: { type: "string" } }],
  effect: "read",
  adminOnly: false,
  requires: [],
  descriptionForLlm: "Find pets by status",
};

const PROFILE: ApiProfile = {
  version: 1,
  targetId: "petstore",
  specHash: "spec-hash",
  promptVersion: "v1",
  model: "m",
  generatedAt: "2026-01-01T00:00:00.000Z",
  groups: [{ id: "pets", title: "Pets", purpose: "", operationIds: ["GetPets"] }],
  operations: {},
};

const BUNDLE: TargetBundle = { config: CONFIG, operations: [GET_PETS], profile: PROFILE, processes: [] };

function deps(llm: LlmStream, overrides: Partial<ServerDeps> = {}): ServerDeps {
  return {
    target: () => BUNDLE,
    fetchImpl: async (url: string) => {
      if (url.includes("/pet/findByStatus")) {
        return {
          status: 200,
          headers: { forEach: () => {} },
          text: async () => JSON.stringify([{ id: 1, name: "doggie", status: "available" }]),
        };
      }
      return { status: 404, headers: { forEach: () => {} }, text: async () => "{}" };
    },
    now: () => 0,
    defaultTargetId: "petstore",
    metricSink: () => {},
    llm: () => llm,
    ...overrides,
  };
}

async function sseEvents(res: Response): Promise<Record<string, unknown>[]> {
  const text = await res.text();
  return text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5).trim()) as Record<string, unknown>);
}

function runInput(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    threadId: "t1",
    runId: "r1",
    messages: [{ id: "m1", role: "user", content: "show pets" }],
    forwardedProps: { a2uiRendererCapabilities: { "1.0": { supportedCatalogIds: [CATALOG_ID] } } },
    ...extra,
  };
}

describe("POST /awp AG-UI transport", () => {
  test("validates RunAgentInput before opening the stream", async () => {
    const script = scriptedLlm(readThenRender());
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: "t1" }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("messages");
  });

  test("emits RUN_STARTED, text, ACTIVITY_SNAPSHOT(a2ui-surface), RUN_FINISHED and zero CUSTOM", async () => {
    const script = scriptedLlm(readThenRender());
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(runInput()),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = await sseEvents(res);
    expect(events[0]?.type).toBe("RUN_STARTED");
    expect(events.at(-1)?.type).toBe("RUN_FINISHED");
    expect(events.some((event) => event.type === "CUSTOM")).toBe(false);
    const snapshot = events.find((event) => event.type === "ACTIVITY_SNAPSHOT");
    expect(snapshot?.activityType).toBe("a2ui-surface");
    expect(String(snapshot?.messageId)).toMatch(/^a2ui-surface-/);
    const ops = (snapshot?.content as { a2ui_operations?: unknown[] })?.a2ui_operations;
    expect(Array.isArray(ops)).toBe(true);
    expect(ops && ops.length).toBeGreaterThan(0);
    expect(ops && "createSurface" in (ops[0] as Record<string, unknown>)).toBe(true);
    expect(ops?.every((op) => AgentToRendererMessageSchema.safeParse(op).success)).toBe(true);
    const schemas: Record<string, { safeParse(value: unknown): { success: boolean } }> = {
      RUN_STARTED: RunStartedEventSchema,
      RUN_FINISHED: RunFinishedEventSchema,
      RUN_ERROR: RunErrorEventSchema,
      ACTIVITY_SNAPSHOT: ActivitySnapshotEventSchema,
      TEXT_MESSAGE_START: TextMessageStartEventSchema,
      TEXT_MESSAGE_CONTENT: TextMessageContentEventSchema,
      TEXT_MESSAGE_END: TextMessageEndEventSchema,
    };
    for (const event of events) {
      const schema = schemas[String(event.type)];
      if (schema !== undefined) expect(schema.safeParse(event).success).toBe(true);
    }
  });

  test("without capabilities answers text and emits no surfaces and no error", async () => {
    const script = scriptedLlm([[{ type: "text", text: "No UI tools available." }, { type: "finish", usage: USAGE }]]);
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runInput({ forwardedProps: {} })),
    });
    expect(res.status).toBe(200);
    const events = await sseEvents(res);
    expect(events.some((event) => event.type === "RUN_ERROR")).toBe(false);
    expect(events.some((event) => event.type === "ACTIVITY_SNAPSHOT")).toBe(false);
    expect(events.some((event) => event.type === "TEXT_MESSAGE_CONTENT")).toBe(true);
    expect(script.requests[0]?.tools.some((tool) => tool.name === RENDER_LAYOUT_TOOL)).toBe(false);
  });

  test("legacy a2uiClientCapabilities with only v0.9 is text without error", async () => {
    const script = scriptedLlm([[{ type: "text", text: "Text only." }, { type: "finish", usage: USAGE }]]);
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        runInput({
          forwardedProps: {
            a2uiClientCapabilities: {
              "v0.9": { supportedCatalogIds: ["https://a2ui.org/specification/v0_9/basic_catalog.json"] },
            },
          },
        }),
      ),
    });
    const events = await sseEvents(res);
    expect(events.some((event) => event.type === "RUN_ERROR")).toBe(false);
    expect(events.some((event) => event.type === "ACTIVITY_SNAPSHOT")).toBe(false);
  });

  test("a legacy-only a2uiClientCapabilities with a 1.0 entry enables surfaces", async () => {
    const script = scriptedLlm(readThenRender());
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        runInput({
          forwardedProps: {
            a2uiClientCapabilities: { "1.0": { supportedCatalogIds: [CATALOG_ID] } },
          },
        }),
      ),
    });
    const events = await sseEvents(res);
    expect(events.some((event) => event.type === "ACTIVITY_SNAPSHOT")).toBe(true);
  });

  test("a second run on the same thread emits deleteSurface before createSurface", async () => {
    const script = scriptedLlm(readThenRender());
    const app = createServer(deps(script.llm));
    await (await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runInput()),
    })).text();
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runInput({ runId: "r2" })),
    });
    const events = await sseEvents(res);
    const snapshot = events.find((event) => event.type === "ACTIVITY_SNAPSHOT");
    const ops = ((snapshot?.content as { a2ui_operations?: Record<string, unknown>[] })?.a2ui_operations) ?? [];
    expect("deleteSurface" in (ops[0] ?? {})).toBe(true);
    expect("createSurface" in (ops[1] ?? {})).toBe(true);
  });

  test("a new thread gets createSurface", async () => {
    const script = scriptedLlm(readThenRender());
    const app = createServer(deps(script.llm));
    await (await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runInput()),
    })).text();
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runInput({ threadId: "t2", runId: "r2" })),
    });
    const events = await sseEvents(res);
    const ops = ((events.find((event) => event.type === "ACTIVITY_SNAPSHOT")?.content as {
      a2ui_operations?: Record<string, unknown>[];
    })?.a2ui_operations) ?? [];
    expect("createSurface" in (ops[0] ?? {})).toBe(true);
  });

  test("provider failure after the stream opens becomes RUN_ERROR, not a notice", async () => {
    const llm: LlmStream = {
      async *stream() {
        throw new Error("provider down");
      },
    };
    const app = createServer(deps(llm));
    const res = await app.request("/awp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runInput()),
    });
    expect(res.status).toBe(200);
    const events = await sseEvents(res);
    expect(events.some((event) => event.type === "RUN_ERROR")).toBe(true);
    expect(events.some((event) => event.type === "RUN_FINISHED")).toBe(false);
    const error = events.find((event) => event.type === "RUN_ERROR");
    expect(error?.message).toBeTruthy();
    expect(RunErrorEventSchema.safeParse(error).success).toBe(true);
  });

  test("CORS preflight allows a chrome-extension origin", async () => {
    const script = scriptedLlm(readThenRender());
    const app = createServer(deps(script.llm));
    const res = await app.request("/awp", {
      method: "OPTIONS",
      headers: {
        origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        "access-control-request-method": "POST",
      },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
    );
  });
});
```

- [ ] **Step 2: Run the AG-UI test to see it fail**

Run: `cd packages/a2ui-server && bun test test/agui.test.ts`
Expected: FAIL with 404 on `/awp` (route does not exist yet).

- [ ] **Step 3: Implement `src/agui/input.ts`**

Create `packages/a2ui-server/src/agui/input.ts`:

```ts
/** The AG-UI RunAgentInput fields this server reads. */
export interface AguiMessage {
  id: string;
  role: string;
  content?: unknown;
}

export interface RunAgentInput {
  threadId: string;
  runId: string;
  messages: AguiMessage[];
  forwardedProps: Record<string, unknown>;
}

export interface AguiAction {
  version: string;
  name: string;
  surfaceId: string;
  sourceComponentId: string;
  timestamp: string;
  context: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseRunAgentInput(
  value: unknown,
): { ok: true; value: RunAgentInput } | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: "body must be a JSON object (RunAgentInput)" };
  const { threadId, runId, messages, forwardedProps } = value;
  if (typeof threadId !== "string" || threadId.length === 0) {
    return { ok: false, error: "RunAgentInput.threadId must be a non-empty string" };
  }
  if (typeof runId !== "string" || runId.length === 0) {
    return { ok: false, error: "RunAgentInput.runId must be a non-empty string" };
  }
  if (!Array.isArray(messages)) {
    return { ok: false, error: "RunAgentInput.messages must be an array" };
  }
  const parsed: AguiMessage[] = [];
  for (const [index, message] of messages.entries()) {
    if (!isRecord(message) || typeof message["id"] !== "string" || typeof message["role"] !== "string") {
      return { ok: false, error: `RunAgentInput.messages[${index}] must have string id and role` };
    }
    parsed.push({
      id: message["id"],
      role: message["role"],
      ...(message["content"] === undefined ? {} : { content: message["content"] }),
    });
  }
  if (forwardedProps !== undefined && !isRecord(forwardedProps)) {
    return { ok: false, error: "RunAgentInput.forwardedProps must be an object when present" };
  }
  return {
    ok: true,
    value: {
      threadId,
      runId,
      messages: parsed,
      forwardedProps: isRecord(forwardedProps) ? forwardedProps : {},
    },
  };
}

export function aguiMessageText(message: AguiMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  const parts: string[] = [];
  for (const part of message.content) {
    if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string") {
      parts.push(part["text"]);
    }
  }
  return parts.join("\n");
}

export function aguiMessagesToTurn(
  messages: readonly AguiMessage[],
): { role: "user" | "assistant"; text: string }[] {
  const out: { role: "user" | "assistant"; text: string }[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = aguiMessageText(message);
    if (text.length === 0 && message.role === "assistant") continue;
    out.push({ role: message.role, text });
  }
  return out;
}

export function parseAguiAction(
  forwardedProps: unknown,
): { ok: true; action?: AguiAction; legacy?: boolean } | { ok: false; error: string } {
  if (!isRecord(forwardedProps) || forwardedProps["a2uiAction"] === undefined) return { ok: true };
  const raw = forwardedProps["a2uiAction"];
  if (!isRecord(raw)) return { ok: false, error: "forwardedProps.a2uiAction must be an object" };
  const nested = raw["userAction"];
  if (nested !== undefined && !isRecord(nested)) {
    return { ok: false, error: "a2uiAction.userAction must be an object when present" };
  }
  const legacy = !isRecord(nested);
  const candidate = isRecord(nested) ? nested : raw;
  if (typeof candidate["name"] !== "string" || typeof candidate["surfaceId"] !== "string") {
    return { ok: false, error: 'a2uiAction requires string "name" and "surfaceId"' };
  }
  const contextRaw = candidate["context"];
  if (contextRaw !== undefined && !isRecord(contextRaw)) {
    return { ok: false, error: "a2uiAction.context must be an object when present" };
  }
  return {
    ok: true,
    legacy,
    action: {
      version: "1.0",
      name: candidate["name"],
      surfaceId: candidate["surfaceId"],
      sourceComponentId:
        typeof candidate["sourceComponentId"] === "string" ? candidate["sourceComponentId"] : "",
      timestamp: typeof candidate["timestamp"] === "string" ? candidate["timestamp"] : "",
      context: isRecord(contextRaw) ? contextRaw : {},
    },
  };
}
```

- [ ] **Step 4: Implement `src/agui/capabilities.ts`**

Create `packages/a2ui-server/src/agui/capabilities.ts`:

```ts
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
```

- [ ] **Step 5: Add the no-surface mode to `runTurn` and `openTurn`**

In `packages/a2ui-server/src/orchestrator/chat.ts`:

- Add `surfaces?: boolean` to `TurnContext`.
- At the top of `runTurn`: `const surfacesEnabled = ctx.surfaces !== false;`.
- Change `llmToolsFor(entries, renderTool)` to accept `renderTool: LlmToolSpec | null` and append `renderTool` only when non-null.
- In the `buildPrompt` call: `additionalTools: surfacesEnabled ? [renderTool] : []`, `facts: surfacesEnabled ? "" : "A2UI is disabled for this run: answer in plain text and do not call render_layout."`.
- `const llmTools = llmToolsFor(entries, surfacesEnabled ? renderTool : null);`.
- In `callTool`: if `call.name === RENDER_LAYOUT_TOOL && !surfacesEnabled`, return `{ content: "render_layout is not available for this run" }`.
- Guard fallback and surface emission with `surfacesEnabled`:

```ts
if (surfacesEnabled && layout === null && readHappened && lastReadKey !== null) {
  const entry = ctx.session.datasets.get(lastReadKey);
  if (entry !== undefined) {
    layout = { components: fallbackTableLayout(digestFromEntry(entry)), dataModel: {} };
    layoutExhausted = true;
  }
}
```

and only emit the `surface` chunk when `layout !== null && surfacesEnabled`; `renderMode`/`fallback` stay `"text"`/`false` when surfaces are disabled.

In `packages/a2ui-server/src/http/context.ts`, extend `openTurn` options:

```ts
options: { health?: boolean; surfaces?: boolean } = {},
```

and pass `surfaces: options.surfaces !== false` into `runTurn`'s context.

- [ ] **Step 6: Implement `src/http/agui.ts` and mount it**

Create `packages/a2ui-server/src/http/agui.ts`. Use Hono's `Context` type, `streamSSE` from `hono/streaming`, `parseRunAgentInput`/`parseAguiAction`/`aguiMessagesToTurn` from `../agui/input`, and `capabilitiesOf` from `../agui/capabilities`. In this task the action is only parsed and validated (its turn synthesis and proposal execution are added in Task 5):

```ts
import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { HttpEnv, TargetBundle } from "./context";
import { jsonError, openTurn } from "./context";
import { capabilitiesOf } from "../agui/capabilities";
import { aguiMessagesToTurn, parseAguiAction, parseRunAgentInput } from "../agui/input";

async function readJson(c: Context): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

function aguiHandler(env: HttpEnv): (c: Context) => Promise<Response> {
  return async (c) => {
    const raw = await readJson(c);
    if (!raw.ok) return jsonError(c, 400, "body must be JSON (RunAgentInput)");
    const parsed = parseRunAgentInput(raw.value);
    if (!parsed.ok) return jsonError(c, 400, parsed.error);
    const input = parsed.value;

    const actionParsed = parseAguiAction(input.forwardedProps);
    if (!actionParsed.ok) return jsonError(c, 400, actionParsed.error);

    const existing = env.sessions.get(input.threadId);
    const targetId = existing?.targetId ?? env.deps.defaultTargetId ?? "petstore";
    let bundle: TargetBundle;
    try {
      bundle = await env.deps.target(targetId);
    } catch (error) {
      return jsonError(c, 404, (error as Error).message);
    }
    const session = existing ?? env.sessions.getOrCreate(input.threadId, bundle.config.id);
    const surfaces = capabilitiesOf(input.forwardedProps).surfaces;
    const turnMessages = aguiMessagesToTurn(input.messages);

    const threadId = input.threadId;
    const runId = input.runId;
    return streamSSE(c, async (stream) => {
      let textOpen = false;
      let textSeq = 0;
      let messageId = "";
      const send = async (event: Record<string, unknown>): Promise<void> => {
        await stream.writeSSE({ data: JSON.stringify(event) });
      };
      const closeText = async (): Promise<void> => {
        if (!textOpen) return;
        await send({ type: "TEXT_MESSAGE_END", messageId });
        textOpen = false;
      };
      await send({ type: "RUN_STARTED", threadId, runId });
      let failed = false;
      try {
        for await (const chunk of openTurn(env, session, bundle, turnMessages, { surfaces })) {
          if (chunk.type === "text") {
            if (chunk.text.length === 0) continue;
            if (!textOpen) {
              textOpen = true;
              messageId = `text-${textSeq}`;
              textSeq += 1;
              await send({ type: "TEXT_MESSAGE_START", messageId, role: "assistant" });
            }
            await send({ type: "TEXT_MESSAGE_CONTENT", messageId, delta: chunk.text });
          } else if (chunk.type === "surface") {
            await closeText();
            await send({
              type: "ACTIVITY_SNAPSHOT",
              messageId: `a2ui-surface-${chunk.id}`,
              activityType: "a2ui-surface",
              content: { a2ui_operations: chunk.operations },
              replace: true,
            });
          } else if (chunk.type === "data-notice") {
            await closeText();
            await send({ type: "RUN_ERROR", message: chunk.data.message, code: "turn_failed" });
            failed = true;
            break;
          }
        }
      } catch (error) {
        await closeText();
        await send({
          type: "RUN_ERROR",
          message: error instanceof Error ? error.message : String(error),
          code: "internal_error",
        });
        failed = true;
      }
      if (failed) return;
      await closeText();
      await send({ type: "RUN_FINISHED", threadId, runId });
    });
  };
}

export function mountAgui(app: Hono, env: HttpEnv): void {
  const handler = aguiHandler(env);
  app.post("/awp", handler);
  app.post("/ag-ui", handler);
}
```

In `packages/a2ui-server/src/server.ts` add CORS for both paths before mounting:

```ts
const aguiCors = cors({
  origin: (origin) => (origin.startsWith("chrome-extension://") ? origin : "*"),
  allowMethods: ["POST", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization"],
});
app.use("/awp", aguiCors);
app.use("/ag-ui", aguiCors);
...
mountAgui(app, env);
```

And keep `/api/*` CORS unchanged. Export `mountAgui` and the AG-UI input/capability helpers from `src/index.ts`.

- [ ] **Step 7: Run the AG-UI tests, full suite, typecheck**

Run: `cd packages/a2ui-server && bun test test/agui.test.ts`
Expected: PASS (9 tests).

Run: `cd /home/fvv/workspace/a2ui && bun test && bun run typecheck`
Expected: PASS / exit 0.

- [ ] **Step 8: Commit**

```bash
git add packages/a2ui-server/src/agui/input.ts packages/a2ui-server/src/agui/capabilities.ts packages/a2ui-server/src/http/agui.ts packages/a2ui-server/src/orchestrator/chat.ts packages/a2ui-server/src/http/context.ts packages/a2ui-server/src/server.ts packages/a2ui-server/src/index.ts packages/a2ui-server/test/agui.test.ts
git commit -m "feat(agui): standard POST /awp transport with capabilities and ACTIVITY_SNAPSHOT"
```

---

### Task 5: AG-UI actions, canonical/legacy forms, and server-side proposal execution

**Files:**
- Modify: `packages/a2ui-server/src/http/agui.ts`
- Test: `packages/a2ui-server/test/agui.test.ts` (extend)
- Documentation: create `README.md`; modify `tz.md`

**Interfaces:**
- `parseAguiAction` canonical `forwardedProps.a2uiAction.userAction` and legacy flat `a2uiAction`.
- An action with string `context.proposalId` executes the stored proposal (`executeProposal`) with values restricted to `proposal.userFields`, then continues the normal turn.

- [ ] **Step 1: Add failing action tests to `packages/a2ui-server/test/agui.test.ts`**

Append to the `POST /awp AG-UI transport` describe:

```ts
test("accepts canonical a2uiAction.userAction and answers with a run", async () => {
  const script = scriptedLlm([[{ type: "text", text: "Order accepted." }, { type: "finish", usage: USAGE }]]);
  const app = createServer(deps(script.llm));
  const res = await app.request("/awp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(
      runInput({
        messages: [],
        forwardedProps: {
          a2uiRendererCapabilities: { "1.0": { supportedCatalogIds: [CATALOG_ID] } },
          a2uiAction: {
            userAction: {
              name: "order_submit",
              surfaceId: "main",
              sourceComponentId: "submit",
              context: { client: "Romashka" },
            },
          },
        },
      }),
    ),
  });
  expect(res.status).toBe(200);
  const events = await sseEvents(res);
  expect(events[0]?.type).toBe("RUN_STARTED");
  expect(events.at(-1)?.type).toBe("RUN_FINISHED");
  expect(events.some((event) => event.type === "RUN_ERROR")).toBe(false);
  const userTexts = script.requests[0]?.messages.filter((message) => message.role === "user") ?? [];
  expect(userTexts.some((message) => message.content.includes("order_submit"))).toBe(true);
});

test("accepts the legacy flat a2uiAction form", async () => {
  const script = scriptedLlm([[{ type: "text", text: "Order accepted." }, { type: "finish", usage: USAGE }]]);
  const app = createServer(deps(script.llm));
  const res = await app.request("/awp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(
      runInput({
        messages: [],
        forwardedProps: {
          a2uiRendererCapabilities: { "1.0": { supportedCatalogIds: [CATALOG_ID] } },
          a2uiAction: { name: "order_submit", surfaceId: "main", context: { client: "Romashka" } },
        },
      }),
    ),
  });
  expect(res.status).toBe(200);
  const events = await sseEvents(res);
  expect(events.some((event) => event.type === "RUN_ERROR")).toBe(false);
});

test("a malformed a2uiAction is 400 before the stream opens", async () => {
  const script = scriptedLlm(readThenRender());
  const app = createServer(deps(script.llm));
  const res = await app.request("/awp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(
      runInput({
        forwardedProps: { a2uiRendererCapabilities: { "1.0": { supportedCatalogIds: [CATALOG_ID] } }, a2uiAction: {} },
      }),
    ),
  });
  expect(res.status).toBe(400);
  expect(await res.text()).toContain("a2uiAction");
});

```

Add the write fixture before the `describe("POST /awp AG-UI transport", ...)` block:

```ts
const CREATE_REFUND: OperationDescriptor = {
  id: "CreateRefund",
  method: "POST",
  path: "/refunds",
  effect: "create",
  bodySchema: {
    required: ["orderId", "amount"],
    properties: { orderId: { type: "string" }, amount: { type: "number" }, reason: { type: "string" } },
  },
  summary: "",
  description: "",
  parameters: [],
  adminOnly: false,
  requires: [],
  descriptionForLlm: "Create refund",
};

const BUNDLE_WITH_WRITE: TargetBundle = { ...BUNDLE, operations: [GET_PETS, CREATE_REFUND] };
```

Then add the execution test inside the same `describe`:

```ts
test("an action with proposalId executes the stored proposal and includes the result in the turn", async () => {
  const scripted = scriptedLlm([
    [
      { type: "tool-call", id: "c1", name: "CreateRefund", args: { overrides: { orderId: "o-42", amount: 5 }, userFields: ["reason"] } },
      { type: "finish", usage: USAGE },
    ],
    [{ type: "text", text: "Proposal created." }, { type: "finish", usage: USAGE }],
    [{ type: "text", text: "Refund executed." }, { type: "finish", usage: USAGE }],
  ]);
  let proposalId = "";
  const app = createServer(deps(scripted.llm, {
    target: () => BUNDLE_WITH_WRITE,
    fetchImpl: async (url: string) => {
      if (url.includes("/refunds")) {
        return { status: 201, headers: { forEach: () => {} }, text: async () => JSON.stringify({ id: "r-9", status: "succeeded" }) };
      }
      return { status: 200, headers: { forEach: () => {} }, text: async () => "{}" };
    },
  }));
  // First run composes a proposal (no target HTTP); the tool result in the second LLM request carries it.
  await (await app.request("/awp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(runInput()),
  })).text();
  const toolMessage = scripted.requests[1]?.messages.find((message) => message.role === "tool");
  const match = /proposal (p-CreateRefund-[a-z0-9-]+)/.exec(toolMessage?.role === "tool" ? toolMessage.content : "");
  proposalId = match?.[1] ?? "";
  expect(proposalId.length).toBeGreaterThan(0);
  const res = await app.request("/awp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(
      runInput({
        runId: "r2",
        messages: [],
        forwardedProps: {
          a2uiRendererCapabilities: { "1.0": { supportedCatalogIds: [CATALOG_ID] } },
          a2uiAction: {
            userAction: { name: "confirm", surfaceId: "main", context: { proposalId, reason: "damaged" } },
          },
        },
      }),
    ),
  });
  expect(res.status).toBe(200);
  const events = await sseEvents(res);
  expect(events.some((event) => event.type === "RUN_ERROR")).toBe(false);
  const lastUser = scripted.requests[2]?.messages.filter((message) => message.role === "user").at(-1);
  expect(lastUser?.role === "user" ? lastUser.content : "").toContain("executed successfully");
});
```

- [ ] **Step 2: Run the action tests to confirm they fail**

Run: `cd packages/a2ui-server && bun test test/agui.test.ts`
Expected: FAIL on the canonical/legacy action tests (Task 4's handler validates the action but never turns it into a user message, so `order_submit` never reaches the LLM) and on the proposal test (no `executeProposal` call, so no "executed successfully" in the turn text).

- [ ] **Step 3: Implement action handling and proposal execution in `http/agui.ts`**

Modify `packages/a2ui-server/src/http/agui.ts` from Task 4 exactly as follows:

1. Extend the imports:

```ts
import { runtimeConsole } from "../runtime";
import { actionToTurn } from "./action";
import { executeProposal } from "../write/execute";
import type { ExecuteResult } from "../write/execute";
import { markProgress } from "../process/progress";
```

2. Add the execution-text helper before `aguiHandler`:

```ts
function executionText(result: ExecuteResult): string {
  if (result.ok) {
    return `The write executed successfully. Result: ${JSON.stringify(result.result)}`;
  }
  if (result.kind === "validation" && result.fieldErrors !== undefined && result.fieldErrors.length > 0) {
    const fields = result.fieldErrors.map((entry) => `${entry.field}: ${entry.message}`).join("; ");
    return `The target rejected the write. fieldErrors: ${fields}`;
  }
  return `The write failed (${result.kind}): ${result.message}`;
}
```

3. Change `const turnMessages = aguiMessagesToTurn(input.messages);` to `let turnMessages = aguiMessagesToTurn(input.messages);`.

4. Insert this action block after `const surfaces = capabilitiesOf(input.forwardedProps).surfaces;` and before `const threadId = input.threadId;`:

```ts
if (actionParsed.action !== undefined) {
  const action = actionParsed.action;
  if (actionParsed.legacy === true) {
    runtimeConsole.error("a2uiAction flat form is deprecated; send a2uiAction.userAction");
  }
  const turn = actionToTurn(action);
  if (turn.selectedRef !== null) session.screenContext.selectedRef = turn.selectedRef;
  if (action.name === "select_goal") {
    const goalId = action.context["goalId"];
    const known = bundle.processes.some((process) => process.id === goalId);
    if (typeof goalId !== "string" || !known) {
      return jsonError(c, 400, `unknown goal "${String(goalId)}" for target "${session.targetId}"`);
    }
    session.activeGoal = goalId;
  }
  let text = turn.text;
  const proposalId = action.context["proposalId"];
  if (typeof proposalId === "string" && proposalId.length > 0) {
    const proposal = session.proposals.get(proposalId);
    const values: Record<string, unknown> = {};
    if (proposal !== undefined) {
      for (const name of proposal.userFields) {
        if (Object.hasOwn(action.context, name)) values[name] = action.context[name];
      }
    }
    const result = await executeProposal({
      session,
      proposalId,
      values,
      cfg: bundle.config,
      operations: bundle.operations,
      fetchImpl: env.fetchImpl,
      now: env.now,
      signalFactory: env.signal,
    });
    if (result.ok && proposal !== undefined) {
      for (const process of bundle.processes) {
        const previous = session.processProgress[process.id] ?? [];
        session.processProgress[process.id] = markProgress(process, previous, {
          operationId: proposal.operationId,
          result: result.result,
        });
      }
    }
    text = `${text}\n${executionText(result)}`;
  }
  turnMessages = [...turnMessages, { role: "user", text }];
}
```

All `return jsonError(...)` statements inside the block run before `streamSSE` opens, so an unknown `select_goal` is still an HTTP 400 rather than a stream error.

- [ ] **Step 4: Run the action tests, full suite, typecheck**

Run: `cd packages/a2ui-server && bun test test/agui.test.ts`
Expected: PASS (all AG-UI tests).

Run: `cd /home/fvv/workspace/a2ui && bun test && bun run typecheck`
Expected: PASS / exit 0.

- [ ] **Step 5: Write `README.md` and update `tz.md`**

Create `README.md` at the repository root:

```markdown
# A2UI Server

A2UI v1.0 server (`packages/a2ui-server`) over OpenAPI targets. The repository contains no web client.

## Transports

- **AG-UI (standard A2UI binding):** `POST /awp` (alias `POST /ag-ui`) accepts `RunAgentInput` and streams
  `RUN_STARTED` → `TEXT_MESSAGE_START/CONTENT/END` and/or `ACTIVITY_SNAPSHOT{activityType:"a2ui-surface",
  content:{a2ui_operations:[...]}}` → `RUN_FINISHED`. Failures after the stream opens are `RUN_ERROR`;
  `CUSTOM` is never emitted. Capabilities arrive in `forwardedProps.a2uiRendererCapabilities` (or legacy
  `a2uiClientCapabilities`); without a `1.0` entry the run answers text without A2UI. Actions arrive in
  `forwardedProps.a2uiAction.userAction` (flat legacy form accepted); a context `proposalId` executes the
  stored proposal. The wire catalog is the official basic v1.0 catalog.
- **Internal legacy transport:** `POST /api/chat` and `POST /api/action` (AI SDK UIMessageStream with
  `data-surface`), plus `POST /api/execute`, `/api/session*`, `/api/health`. Kept for internal use only.

## Not implemented from `tz.md`

`SetupWorkspaceWidget`, `/api/stream`, `/api/proactive` and `shared-protocol/widget-schemas.ts` were not
implemented; the session config route is `POST /api/session/config` and the chat entry points are listed above.
```

Append to `tz.md`:

```markdown
---

## Статус реализации (2026-12-14)

Транспорт и каталог приведены к стандарту A2UI v1.0 / AG-UI: серверный эндпоинт `POST /awp` (алиас
`/ag-ui`), официальный basic catalog v1.0, `ACTIVITY_SNAPSHOT` с `a2ui_operations`, действия в
`a2uiAction.userAction`. Веб-клиент удалён — проект содержит только сервер `packages/a2ui-server`.
Пункты выше про `SetupWorkspaceWidget`, `/api/stream`, `/api/proactive` и `shared-protocol/widget-schemas.ts`
не реализованы; актуальное описание — в `README.md`.
```

- [ ] **Step 6: Run the full suite and typecheck after docs**

Run: `cd /home/fvv/workspace/a2ui && bun test && bun run typecheck`
Expected: PASS / exit 0.

- [ ] **Step 7: Commit**

```bash
git add README.md tz.md packages/a2ui-server/test/agui.test.ts packages/a2ui-server/src/http/agui.ts
git commit -m "feat(agui): accept canonical and legacy actions, execute proposals, document transport"
```

---

### Task 6: Acceptance verification against the reference harnesses

**Files:**
- No repository files (verification only; record results in the final report)
- Runtime: `packages/mock-orders`, `packages/a2ui-server`

- [ ] **Step 1: Run unit suites and typecheck**

Run: `cd /home/fvv/workspace/a2ui && bun test && bun run typecheck`
Expected: all tests pass, guards ok, all 5 packages exit 0.

- [ ] **Step 2: Start the mock and the server**

```bash
cd /home/fvv/workspace/a2ui
bun run --cwd packages/mock-orders dev &          # or scripts/orders-up.sh
OPENAI_API_KEY=... A2UI_CONFIG=orders PORT=4096 bun run --cwd packages/a2ui-server dev
```

Check `curl -sS http://127.0.0.1:4096/api/health` returns `{"status":"ok",...}`.

- [ ] **Step 3: Run the reference renderer `check.mjs` against `/awp`**

```bash
cd /home/fvv/workspace/a2ui-refcheck
node check.mjs http://localhost:4096/awp "" "Покажи список заказов"
```

Expected: `ok: true`, `zodErrors: []`, `surfacesRendered >= 1`, `CUSTOM` absent from the stream.
Then run the action path:

```bash
node check.mjs http://localhost:4096/awp "" "" --action '{"name":"confirm","surfaceId":"main","sourceComponentId":"btn","context":{}}'
```

Expected: a valid AG-UI run with no `RUN_ERROR` (the action is accepted; a missing proposal result is reported in text, not as a protocol error).

- [ ] **Step 4: Run the contract client against `/awp`**

```bash
cd /home/fvv/workspace/hermes-a2ui-adapter
.venv/bin/hermes-a2ui check --url http://localhost:4096/awp --token "" --text "Покажи список заказов"
```

Expected: `OK: контракт AG-UI + A2UI соблюдён`, `CUSTOM: 0`, exit 0.

- [ ] **Step 5: Verify T3/T4 and invalid input by hand**

```bash
# Т4 no capabilities -> text without A2UI and without RUN_ERROR
curl -sN -X POST http://localhost:4096/awp -H 'Content-Type: application/json' -H 'Accept: text/event-stream' \
  -d '{"threadId":"t-t4","runId":"r1","messages":[{"id":"m1","role":"user","content":"Покажи список заказов"}],"forwardedProps":{}}'
# invalid RunAgentInput -> HTTP 400
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://localhost:4096/awp -H 'Content-Type: application/json' -d '{"threadId":"t1"}'
```

Expected: first stream has `TEXT_MESSAGE_CONTENT`, no `ACTIVITY_SNAPSHOT`, no `RUN_ERROR`; second returns `400`.

- [ ] **Step 6: Stop services**

Stop the server (`kill`/Ctrl-C on the server process), the mock (`bash scripts/orders-up.sh --down`), and any container started for this check. Confirm ports 4096/8090 are free and `git status --short` is clean (except the untracked `task.md` input).
