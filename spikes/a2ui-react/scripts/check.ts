/**
 * Module-level check: proves the catalog module builds and registers HelloCard
 * next to the 18 basic components, plus that the messages process headlessly
 * into a surface with resolved bindings and a working action.
 *
 * No DOM: `@a2ui/react` guards `customElements`/`HTMLElement` at import time, so
 * importing `src/catalog.tsx` under Bun is safe. React is only used to build
 * the component descriptor, never to render.
 */
import { MessageProcessor, NodeResolver, getValue } from "@a2ui/web_core";
import type { ActionPayload, SurfaceModel } from "@a2ui/web_core";
import type { ReactCatalogComponent } from "@a2ui/react";
import { CATALOG_ID, spikeCatalog } from "../src/catalog";
import { spikeMessages } from "../src/messages";

const expectedBasic = 18;
let failures = 0;

function check(name: string, condition: boolean, detail: string): void {
  if (condition) {
    console.log(`PASS  ${name}`);
    return;
  }
  failures += 1;
  console.error(`FAIL  ${name} - ${detail}`);
}

const componentNames = [...spikeCatalog.components.keys()];
console.log(`catalog: ${spikeCatalog.id}`);
console.log(`protocolVersion: ${spikeCatalog.protocolVersion}`);
console.log(`components (${componentNames.length}): ${componentNames.join(", ")}`);
console.log(`functions (${spikeCatalog.functions.size}): ${[...spikeCatalog.functions.keys()].join(", ")}`);

check("catalog id matches brief", spikeCatalog.id === CATALOG_ID, spikeCatalog.id);
check("catalog speaks 1.0", spikeCatalog.protocolVersion === "1.0", String(spikeCatalog.protocolVersion));
check(
  "all basic components present",
  componentNames.length === expectedBasic + 1,
  `${componentNames.length} components`,
);
check("basic Text registered", spikeCatalog.components.has("Text"), "Text missing");
check("basic Button registered", spikeCatalog.components.has("Button"), "Button missing");
check("custom HelloCard registered", spikeCatalog.components.has("HelloCard"), "HelloCard missing");
check(
  "catalog serializes to a v1.0 document",
  (() => {
    const doc = spikeCatalog.toJson() as { catalogId?: unknown; components?: Record<string, unknown> };
    return doc.catalogId === CATALOG_ID && Object.keys(doc.components ?? {}).length === expectedBasic + 1;
  })(),
  "toJson() did not round-trip the catalog",
);

const actions: ActionPayload[] = [];
const processor = new MessageProcessor<ReactCatalogComponent>([spikeCatalog], (action) => {
  actions.push(action);
});
processor.processMessages(spikeMessages);

const surface = processor.getSurface("main") as SurfaceModel<ReactCatalogComponent> | undefined;
check("createSurface made surface 'main'", surface?.id === "main", "surface 'main' missing");
if (!surface) {
  throw new Error("cannot continue without surface 'main'");
}

const resolver = new NodeResolver(surface, surface.defaultCatalog);
const root = getValue(resolver.rootNode);
check("root component resolves", root?.type === "Column", `root is ${String(root?.type)}`);

const children = root ? (getValue(root.props).children as unknown) : undefined;
const nodes = Array.isArray(children) ? (children as { type: string; props: unknown }[]) : [];
check("root has 4 children", nodes.length === 4, `${nodes.length} children`);

const byType = (type: string) => nodes.find((node) => node.type === type);

/**
 * Only the node layer is asserted here: it keeps a dynamic value as a
 * `ResolvedBinding { value, path, set }`. The React view layer unwraps that to
 * the bare value, but that happens only in a browser render, so it is covered
 * by the browser verification, not by this script (see the two-layer table in
 * section 6 of docs/notes/a2ui-react-spike.md).
 */
type Binding = { value?: unknown; path?: string; set?: (next: unknown) => void };

const heading = byType("Text");
const headingText = heading ? getValue(heading.props as Parameters<typeof getValue>[0]) : undefined;
const headingBinding = (headingText as { text?: Binding } | undefined)?.text;
check(
  "basic Text @path binding resolves at the node layer",
  headingBinding?.value === "Hello from A2UI" && headingBinding?.path === "/title",
  JSON.stringify(headingText),
);

const hello = byType("HelloCard");
const helloProps = hello ? getValue(hello.props as Parameters<typeof getValue>[0]) : undefined;
const titleBinding = (helloProps as { title?: Binding } | undefined)?.title;
const bodyBinding = (helloProps as { body?: Binding } | undefined)?.body;
check(
  "custom HelloCard @path bindings resolve at the node layer",
  titleBinding?.value === "Hello from A2UI" && typeof bodyBinding?.value === "string",
  JSON.stringify(helloProps),
);
check(
  "bindings are writable (two-way)",
  typeof titleBinding?.set === "function",
  "title binding has no setter",
);

const button = byType("Button");
const buttonProps = button ? getValue(button.props as Parameters<typeof getValue>[0]) : undefined;
check(
  "Button action resolves to a callable",
  typeof (buttonProps as { action?: unknown })?.action === "function",
  JSON.stringify(Object.keys((buttonProps as object) ?? {})),
);

const buttonAction = (buttonProps as { action?: () => void | Promise<void> })?.action;
if (typeof buttonAction === "function") {
  await buttonAction();
}
const action = actions[0];
check("clicking Button emits one ActionPayload", actions.length === 1, `${actions.length} actions`);
check("action name is the payload event name", action?.name === "ping", String(action?.name));
check("action carries the source component id", action?.sourceComponentId === "ping", String(action?.sourceComponentId));
check(
  "action context resolves @path entries",
  (action?.context as { title?: unknown } | undefined)?.title === "Hello from A2UI",
  JSON.stringify(action?.context),
);
check(
  "action timestamp is ISO 8601",
  typeof action?.timestamp === "string" && !Number.isNaN(Date.parse(action.timestamp)),
  String(action?.timestamp),
);
check(
  "surface data model holds the updateDataModel value",
  (surface?.dataModel.get("/title") as unknown) === "Hello from A2UI",
  JSON.stringify(surface?.dataModel.get("/")),
);

resolver.dispose();
processor.dispose();

if (failures > 0) {
  throw new Error(`${failures} check(s) failed`);
}
console.log("\nAll checks passed.");
