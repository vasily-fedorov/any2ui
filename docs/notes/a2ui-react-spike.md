# Spike: `@a2ui/react` renders a custom catalog (Task 1)

**Verdict: works.** `@a2ui/react@0.17.1` + `@a2ui/web_core@0.18.0` mount a
hardcoded `createSurface` → `updateComponents` → `updateDataModel` flow, render
all 18 basic components plus a custom `HelloCard`, resolve `{ "@path": ... }`
bindings, and dispatch a `Button` action into a global handler — all verified in
a real browser, not just by typecheck.

The brief's API guesses were **wrong in four material ways**, documented below.
Everything a client author needs is in the "Recommendation for Task 12" section.

---

## 1. Exact versions

| Package | Version |
| --- | --- |
| `@a2ui/react` | `0.17.1` |
| `@a2ui/web_core` | `0.18.0` |
| `react` / `react-dom` | `19.2.0` |
| `zod` | `3.25.76` |
| `vite` (dev) | `6.0.7` |
| `@vitejs/plugin-react` (dev) | `4.3.4` |
| `typescript` (dev) | `5.7.2` |
| `@types/react` / `@types/react-dom` (dev) | `19.0.2` |

All dependencies are pinned exactly (`bun add --exact`); `package.json` has no
range specifiers. Transitive packages (`@a2ui/markdown-it`, `lit`, `clsx`, …)
come from `@a2ui/react`'s own dependencies.

Spike location: `spikes/a2ui-react/`.

```bash
cd spikes/a2ui-react
bun install
bun run check      # headless assertions, no DOM
bun run typecheck  # tsc --noEmit, strict
bun run build      # vite build
bun run verify     # all three
bun run dev        # http://localhost:5199
```

---

## 2. Registering a custom component — real signature

```ts
import { createComponentImplementation } from "@a2ui/react";
import { CommonSchemas } from "@a2ui/web_core/v1_0";
import { z } from "zod";

const HelloCardApi = {
  name: "HelloCard",
  allowedParents: ["Column", "Row", "List"],
  schema: z.object({
    title: CommonSchemas.DynamicString,
    body: CommonSchemas.DynamicString.optional(),
    weight: z.number().optional(),
  }),
};

export const HelloCard = createComponentImplementation(HelloCardApi, ({ props }) => (
  <div>
    <div>{props.title}</div>
    <div>{props.body ?? ""}</div>
  </div>
));
```

**The published signature is two arguments, not one object:**

```ts
declare function createComponentImplementation<Api extends ComponentApi>(
  api: Api,
  RenderComponent: React.FC<ReactA2uiComponentProps<ResolveA2uiProps<InferredComponentApiSchemaType<Api>>>>,
): ReactComponentImplementation;
```

The brief wrote `createComponentImplementation({ ...api, view: ({ node }) => ... })`.
That does not compile, and `node` is not what the render function receives.

What `RenderComponent` receives (`ReactA2uiComponentProps<T>`):

| Prop | Meaning |
| --- | --- |
| `props` | Values inferred from the Zod schema, **already resolved** (`{ "@path": ... }` unwrapped). Dynamic props additionally get `setX(value)` setters. |
| `buildChild` | `(id, basePath?) => ReactNode` for child references. |
| `accessibilityRef` / `validationErrorsRef` | Ref callbacks for ARIA + validation wiring. |
| `context`, `metadata` | Deprecated / getter: surface and envelope metadata. |

**Schema trap (cost 20 minutes):** the schema must hold *only the component's own
properties*. `id` and `component` belong to the protocol envelope and the
validator **strips them before parsing**. A schema that declares `id` — for
example by extending `CommonSchemas.ComponentCommon`, which contains `id` — fails
every message with:

```
Validation failed for component 'HelloCard' (hello): id: Expected string, received undefined
```

**Binding trap:** a property typed `z.string()` *rejects* an `@path` payload at
validation time (`title: Expected string, received object`); it does not silently
pass through. Any property that may be data-bound must use
`CommonSchemas.DynamicString` / `DynamicNumber` / `DynamicBoolean` /
`DynamicValue` / `Action`.

`createBinderlessComponentImplementation(api, ({ context, buildChild }) => ...)`
is the escape hatch when you want raw `ComponentContext`; not needed here.

---

## 3. Catalog construction

```ts
import { Catalog, type FunctionImplementation } from "@a2ui/web_core";
import { BASIC_FUNCTIONS, basicCatalog } from "@a2ui/web_core/catalogs/basic/v1";

const basicComponents: readonly ReactCatalogComponent[] = [...basicCatalog.components.values()];

export const spikeCatalog = new Catalog<ReactCatalogComponent, FunctionImplementation>(
  "https://a2ui.local/catalogs/a2ui/v1/catalog.json", // id (URI)
  "1.0",                                              // protocolVersion
  [...basicComponents, HelloCard],                    // components
  BASIC_FUNCTIONS,                                    // functions
  undefined,                                          // themeSchema | CatalogOptions
  "A2UI spike catalog: the v1.0 basic components plus HelloCard.", // instructions
);
```

Constructor: `new Catalog(id, protocolVersion, components?, functions?, themeSchemaOrOptions?, instructions?)`.
The version is the **second** positional argument in 0.18.0; the old
`(id, components, functions, …)` order still exists but is deprecated. Passing
`"1.0"` is required: `createSurface` messages carry `version: "1.0"` and the
surface's protocol version is checked for compatibility.

**Basic components do NOT come from the package root.** The brief imported
`BASIC_COMPONENTS`, `BASIC_FUNCTIONS`, `BASIC_CATALOG_ID` from `@a2ui/web_core`.
Reality in 0.18.0:

- `@a2ui/web_core` root exports **none** of them, and there is no **v1.0**
  `BASIC_CATALOG_ID`: the only such export is the v0.8 catalog id
  (`@a2ui/web_core/src/v0_8/basic_catalog/catalog.d.ts`), which is a different
  catalog and does not apply here.
- They live in the versioned entry point
  `@a2ui/web_core/catalogs/basic/v1` (`basicCatalog`, `BASIC_COMPONENTS`,
  `BASIC_FUNCTIONS`, though not `BASIC_CATALOG_ID`).
- Prefer `basicCatalog.components` over `BASIC_COMPONENTS`. The array is typed
  `ComponentApi[]`, which drops the `WebComponentImplementation` (`tagName` +
  `element`) that the entries really are, and the renderer needs that to emit
  `<a2ui-basic-text>`. The catalog's map keeps the precise type, so no cast is
  needed. Using the array would require an `as unknown as ...` assertion, which
  the task rules discourage (they forbid only `as any` / `@ts-ignore` /
  `@ts-expect-error`).

`basicCatalog.id` is `https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`;
the spike builds a **new** catalog under the brief's `catalogId` instead, so the
custom `HelloCard` is part of the same catalog the surface names.

Components resolve by `catalogId` from `createSurface`. An unknown `catalogId`
throws `Catalog not found: ...`.

Runtime contents of the spike catalog: 19 components (18 basic + `HelloCard`) and
15 functions — verified by `bun run check` and printed on every run.

---

## 4. Mounting a surface

**There is no provider and no `surfaceId` prop.** `A2uiSurface` takes the surface
*model object*:

```tsx
<A2uiSurface surface={surface} />
```

Full mount path (as implemented in `src/main.tsx`):

```tsx
const [processor] = useState(
  () => new MessageProcessor<ReactCatalogComponent>([spikeCatalog], handleAction),
);
useEffect(() => {
  const sync = () => setSurfaces(Array.from(processor.model.surfacesMap.values()));
  const created = processor.onSurfaceCreated(sync);
  const deleted = processor.onSurfaceDeleted(sync);
  processor.processMessages(spikeMessages);
  sync();
  return () => { created.unsubscribe(); deleted.unsubscribe(); };
}, [processor]);
```

`MessageProcessor(catalogs, actionHandler?)` owns all surfaces. Get them from
`processor.model.surfacesMap` (`ReadonlyMap<string, SurfaceModel>`) or
`processor.getSurface(id)`. Surfaces are plain state objects; re-render when a
surface is created/deleted.

`surfaceId` is required — but as a field of the **messages**
(`createSurface.surfaceId`), not as a React prop. It becomes `SurfaceModel.id`.
The root component id defaults to `'root'`; a component tree whose top id is not
`root` renders nothing (`rootId` is not inferred from the payload).

The old `(surfaceId, …)` / provider shape the brief's `<A2uiSurface surfaceId="main" />`
implies belongs to `@a2ui/react/v0_8` (`A2UIProvider` + `A2UIRenderer`), the
legacy v0.8 renderer. The package's README documents A2UI v0.8 as deprecated
for backward compatibility; the installed `v0_8` declarations carry no
per-symbol `@deprecated` tags. The deprecated markers in the root entry are on
`ReactComponentImplementation.render` / `ReactRenderProps`, superseded by
`view({ node, buildChild })`.

### Markdown

`Text` renders markdown through a global renderer. Without one it shows the raw
string and logs a warning. `MarkdownContext` takes `(markdown, options?) => Promise<string>`
returning **HTML**; the app is responsible for sanitizing it. The spike passes a
minimal escape-and-wrap function, avoiding a dependency on `@a2ui/markdown-it`.

### Styles

Basic components are W3C custom elements rendering into **light DOM** (verified:
no shadow roots). Call `injectBasicCatalogStyles()` from
`@a2ui/web_core/catalogs/basic/v1` once at startup, or they are unstyled.

---

## 5. How an action reaches your code

The subscription is **not** a prop on `A2uiSurface`. It is the second argument of
`MessageProcessor`, which receives actions from every surface it owns:

```ts
const processor = new MessageProcessor([spikeCatalog], (action: ActionPayload) => {
  console.log(action);
});
```

`ActionPayload` (from `@a2ui/web_core`):

```ts
{
  name: string;               // "ping" — the event name from the payload
  surfaceId: string;          // "main"
  sourceComponentId: string;  // "ping" — the component id that emitted it
  timestamp: string;          // ISO 8601
  context: Record<string, unknown>; // resolved; @path entries replaced with values
  catalogId?: string;
  userMessage?: string;
  metadata?: A2uiMetadata;
}
```

Per-surface listeners also exist: `surface.onAction.subscribe(listener)` returns
a `{ unsubscribe() }`. Errors and warnings have the same shape
(`surface.onError`, `surface.onWarning`).

Payload that produces it:

```json
{ "id": "ping", "component": "Button", "child": "pingLabel",
  "action": { "event": { "name": "ping",
    "context": { "source": "spike-button", "title": { "@path": "/title" } } } } }
```

Verified payload captured in the browser:

```json
{ "name": "ping", "surfaceId": "main", "sourceComponentId": "ping",
  "timestamp": "2026-12-12T14:43:15.137Z",
  "context": { "source": "spike-button", "title": "Hello from A2UI" } }
```

Note `context.title` arrived as the **resolved string**, not `{ "@path": ..." }`.

---

## 6. Does `{ "@path": "/x" }` work?

Yes, in any property whose schema declares a dynamic type, and it stays live.

- **String position** (`Text.text`, `HelloCard.title`): resolves.
- **Number position** (`Slider.value`): resolves (`7` from data model).
- **Action context**: resolves.
- **Updates after mount**: an `updateDataModel` for `/msg` propagates into the
  same node instance (node identity preserved; value flips `first` → `second`).
- **Two-way**: bindings carry `set(value)`; calling it writes the data model
  (`before` → `after` verified).
- **Missing path**: the prop degrades to `{ path }` (no `value`) and the surface
  emits one `MISSING_DATA_BINDING` warning. It does not throw.

Two layers hold a binding differently, which matters when writing assertions:

| Layer | What you see for a bound prop |
| --- | --- |
| Node layer (`NodeResolver` → `node.props`, i.e. `getValue(node.props)`) | `ResolvedBinding { value, path, set }` |
| React view layer (`createComponentImplementation` → `props`) | the bare `value` (plus `setX(value)` setters) |

The React renderer unwraps bindings in `useNodeView`/`toViewProps`; do not expect
a wrapper object inside a view.

---

## 7. What did NOT work / workarounds

| Attempt | Result | Workaround |
| --- | --- | --- |
| `createComponentImplementation({ ...api, view })` (brief) | Does not compile; no `node` argument | Two-arg factory, render function takes `{ props }` |
| `import { Catalog, BASIC_COMPONENTS, BASIC_FUNCTIONS, BASIC_CATALOG_ID } from "@a2ui/web_core"` (brief) | Three of four names are not exported | `Catalog` from root; the rest from `@a2ui/web_core/catalogs/basic/v1`; `BASIC_CATALOG_ID` has no equivalent, use `basicCatalog.id` or your own id |
| `new Catalog(id, "1.0", [...BASIC_COMPONENTS, HelloCard], BASIC_FUNCTIONS)` with `BASIC_COMPONENTS as ...` | Type error: `ComponentApi[]` lacks `tagName`/`element`; the only fix is an `as unknown as` assertion | Take `[...basicCatalog.components.values()]`, already typed as implementations |
| Extending `CommonSchemas.ComponentCommon` into the component schema | Every message fails: `id: Expected string, received undefined` (validator strips the envelope) | Declare only own properties |
| `z.string()` for a bindable property | `@path` payload rejected at validation | `CommonSchemas.DynamicString` / `DynamicNumber` / … |
| `<A2uiSurface surfaceId="main" />` (brief) | No such prop | `<A2uiSurface surface={surface} />` from the processor |
| `onAction` prop on a surface/provider | Belongs to the v0.8 renderer | `new MessageProcessor(catalogs, actionHandler)` or `surface.onAction.subscribe` |
| Reading `node.props.title` directly | It is a `ResolvedBinding`, not a string | `.value`, or assert at the React layer where it is unwrapped |
| `resolve.rootNode.get()` to read a signal | `Signal` exposes `.value` / `getValue(signal)` for `@a2ui/web_core`'s implementation | `getValue(signal)` |
| Top-level component id other than `root` | Renders nothing (`rootId` defaults to `root`) | Name the root component `root`, or construct the surface with the right `rootId` |
| `createSurface` without `catalogId` | Surface is created, then `updateComponents` fails: `names no catalogId and surface has no default catalogId` | Always pass `catalogId` |
| Unknown component type, default validation | **Accepted**; resolves to a placeholder node (`state: "unknown-type"`, `impl: undefined`) | Pass `STRICT_VALIDATION` in `MessageProcessorOptions` to reject it |
| `allowedParents` declared but unenforced? | Enforced: `Component 'h' (HelloCard) cannot be placed under parent 'root' (Card)` | Keep `allowedParents` accurate |
| Markdown renderer returning `string` | Type error: `MarkdownRenderer` returns `Promise<string>` | Return a promise |
| `vite build` chunk size | Warning only: 736 kB JS / 207 kB gzip | Fine for a spike; code-split in the real app |
| `@a2ui/react` with no `dist` prebuilt entry | Package ships prebuilt `index.js` + `chunk-*.js`; no build step needed | — |

Non-issue seen in the console: `favicon.ico` 404 (no favicon in the spike).
Lit prints a dev-mode notice in the Vite dev server; absent in the build.

---

## 8. Verified how

**Verified by browser** (Playwright, Chromium, real DOM both on the Vite dev
server `:5199` and on `vite preview` of the production build `:5200`):

- `<h1>`, custom `HelloCard` card, basic `Card`-wrapped `Text`, and `Button` all
  render with the exact bound strings.
- Rendered custom elements: `a2ui-basic-column`, `a2ui-basic-text`,
  `a2ui-react-hellocard` (the React custom component's host tag),
  `a2ui-card`, `a2ui-basic-button`.
- No shadow roots anywhere (`hasShadowRoots: false`) — Light DOM confirmed.
- Clicking the button produced exactly one `ActionPayload` with
  `name: "ping"`, `sourceComponentId: "ping"`, ISO timestamp, and
  `context: { source: "spike-button", title: "Hello from A2UI" }`, and the
  on-page action log updated.
- The only console error is the `favicon.ico` 404.

**Verified by build / headless only:**

- All 20 assertions in `bun run check` (catalog contents, `toJson()` round-trip,
  surface creation, node resolution, binding values and writability, action
  payload shape, data model contents). These bypass React entirely via
  `NodeResolver` + `getValue`.
- `bunx tsc --noEmit` under `strict` with `noUnusedLocals`,
  `noUnusedParameters`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`; zero
  errors, zero `as any` / `@ts-ignore`. Reproduced on a clean copy of the spike
  (`bun install --frozen-lockfile` with no pre-existing `node_modules`): the
  script uses no Node globals, so no `@types/node` is needed.
- `vite build` (259 modules, 3.6 s).
- The `updateDataModel`-after-mount reactivity, `Slider` number binding,
  `MISSING_DATA_BINDING` warning, `allowedParents` rejection, unknown-type
  placeholder, missing-`catalogId` rejection, and two-surface behavior were
  probed in throwaway Bun scripts (results recorded in section 7); they were not
  browser-driven.
- The Task 12 snippet in section 9 was pasted into a scratch module and passed
  `tsc --noEmit`; its re-entry guard was checked by feeding the same list twice,
  which must not throw.

**Not verified:** Firefox/Safari, SSR, multiple concurrent browsers, the
production bundle across a CDN, accessibility behavior of the generated hosts.

---

## 9. Recommendation for Task 12 (Next.js client)

Minimal, verified-shape code. Put the catalog in a module that is safe to import
on both server and client (it imports `@a2ui/react`, which guards
`customElements`/`window`, but keep the surface itself client-only).

```tsx
"use client";

import { useEffect, useRef, useState } from "react";
import { A2uiSurface, createComponentImplementation, type ReactCatalogComponent } from "@a2ui/react";
import {
  Catalog,
  MessageProcessor,
  type ActionPayload,
  type FunctionImplementation,
  type ProcessableMessage,
  type SurfaceModel,
} from "@a2ui/web_core";
import { BASIC_FUNCTIONS, basicCatalog, injectBasicCatalogStyles } from "@a2ui/web_core/catalogs/basic/v1";
import { CommonSchemas } from "@a2ui/web_core/v1_0";
import { z } from "zod";

// --- catalog (module scope; build once) ---
const HelloCardApi = {
  name: "HelloCard",
  allowedParents: ["Column", "Row", "List"],
  schema: z.object({
    title: CommonSchemas.DynamicString,
    body: CommonSchemas.DynamicString.optional(),
    weight: z.number().optional(),
  }),
};

const HelloCard = createComponentImplementation(HelloCardApi, ({ props }) => (
  <div>
    <strong>{props.title}</strong>
    <div>{props.body}</div>
  </div>
));

const basicComponents: readonly ReactCatalogComponent[] = [...basicCatalog.components.values()];

export const appCatalog = new Catalog<ReactCatalogComponent, FunctionImplementation>(
  "https://a2ui.local/catalogs/a2ui/v1/catalog.json",
  "1.0",
  [...basicComponents, HelloCard],
  BASIC_FUNCTIONS,
);

// --- component ---
export function A2uiView({ messages, onAction }: {
  messages: readonly ProcessableMessage[];
  onAction: (action: ActionPayload) => void;
}) {
  const [processor, setProcessor] = useState(
    () => new MessageProcessor<ReactCatalogComponent>([appCatalog], onAction),
  );
  const [surfaces, setSurfaces] = useState<SurfaceModel<ReactCatalogComponent>[]>([]);
  const applied = useRef<readonly ProcessableMessage[]>([]);

  useEffect(() => {
    injectBasicCatalogStyles();
    const sync = () => setSurfaces(Array.from(processor.model.surfacesMap.values()));
    const created = processor.onSurfaceCreated(sync);
    const deleted = processor.onSurfaceDeleted(sync);
    sync();
    return () => { created.unsubscribe(); deleted.unsubscribe(); };
  }, [processor]);

  useEffect(() => {
    // processMessages is NOT idempotent: replaying a `createSurface` throws
    // `A2uiIntegrityError: Surface main already exists.` (verified against
    // 0.18.0). Apply only messages this processor has not seen, so a re-render
    // or a fresh array identity never replays the list.
    const seen = applied.current;
    const isExtension =
      messages.length >= seen.length &&
      seen.every((message, index) => message === messages[index]);
    if (!isExtension) {
      // Replaced, not appended: the old surfaces still exist, so replaying
      // would throw. Hand the whole list to a fresh processor instead.
      applied.current = [];
      setProcessor(new MessageProcessor<ReactCatalogComponent>([appCatalog], onAction));
      return;
    }
    const pending = messages.slice(seen.length);
    if (pending.length === 0) return;
    processor.processMessages(pending);
    applied.current = messages;
  }, [processor, messages, onAction]);

  return <>{surfaces.map((surface) => <A2uiSurface key={surface.id} surface={surface} />)}</>;
}
```

Notes for Task 12:

1. `MessageProcessor` is stateful and not a React value — hold it in
   `useState(() => new MessageProcessor(...))`, never construct it per render.
2. `processMessages` is synchronous; call it in an effect, not during render.
3. Keep `onAction` referentially stable (`useCallback`) or the processor keeps
   the first handler it was constructed with.
4. `injectBasicCatalogStyles()` once per app, on the client.
5. Give the processor a `MarkdownContext` if you want markdown in `Text`
   (`@a2ui/markdown-it` is the upstream option), or text renders raw.
6. Passing `STRICT_VALIDATION` in `MessageProcessorOptions` turns silent
   unknown-component placeholders into errors — recommended for a server that
   generates catalogs.
7. Streaming: append messages as they arrive; do not recreate the processor.
   Keep the prefix guard above — `processMessages` is **not** idempotent.
   Replaying the full list re-sends `createSurface`, which throws
   `A2uiIntegrityError: Surface main already exists.` The spike itself dodges
   this only because its effect is keyed on `[processor]` and processes its
   hardcoded list exactly once; a `messages` prop that changes identity will
   hit it immediately without the guard.
8. Treat `messages` as append-only within one conversation. A list that is not
   an extension of the previous one (a different conversation, or a refetched
   array of new message objects) restarts the processor in the guard; that is
   correct but rebuilds the surfaces, so keep message object identities stable
   while streaming.
