import type { ProcessableMessagePayload } from "@a2ui/web_core";
import { CATALOG_ID } from "./catalog";

/**
 * Hardcoded agent messages for the spike: create the surface, populate the
 * component tree, then fill the data model. `ProcessableMessagePayload` is the
 * real type `MessageProcessor.processMessages` accepts.
 *
 * The tree demonstrates:
 * - `Text` bound to `{ "@path": "/title" }` (data binding in a text position)
 * - `HelloCard` as a custom component, with `title` bound and `body` bound
 * - `Button` whose `action.event.name` is `ping`, with its action context
 *   binding `title` to `{ "@path": "/title" }` (resolved before dispatch)
 * - a `Card` from the basic catalog wrapping the bound `Text`
 */
export const spikeMessages: ProcessableMessagePayload = [
  {
    version: "1.0",
    createSurface: {
      surfaceId: "main",
      catalogId: CATALOG_ID,
      sendDataModel: true,
    },
  },
  {
    version: "1.0",
    updateComponents: {
      surfaceId: "main",
      components: [
        { id: "root", component: "Column", children: ["heading", "hello", "card", "ping"] },
        { id: "heading", component: "Text", text: { "@path": "/title" }, variant: "body" },
        {
          id: "hello",
          component: "HelloCard",
          title: { "@path": "/title" },
          body: { "@path": "/body" },
        },
        { id: "card", component: "Card", child: "cardText" },
        { id: "cardText", component: "Text", text: { "@path": "/note" }, variant: "caption" },
        { id: "ping", component: "Button", child: "pingLabel", action: { event: { name: "ping", context: { source: "spike-button", title: { "@path": "/title" } } } } },
        { id: "pingLabel", component: "Text", text: "Ping the host" },
      ],
    },
  },
  {
    version: "1.0",
    updateDataModel: {
      surfaceId: "main",
      path: "/",
      value: {
        title: "Hello from A2UI",
        body: "Rendered by @a2ui/react 0.17.1 from hardcoded protocol messages.",
        note: "This Text sits inside a basic Card and is bound to /note.",
      },
    },
  },
];
