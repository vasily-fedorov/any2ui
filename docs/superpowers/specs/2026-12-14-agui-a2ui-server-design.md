# Design: A2UI server on the standard AG-UI / A2UI v1.0 binding

Date: 2026-12-14. Status: approved design, ready for implementation planning.
Inputs: `task.md` (P1–P6), `~/workspace/a2ui-browser/docs/2026-12-13-agui-a2ui-conformance-tz.md` (R1–R7),
`~/workspace/a2ui-refcheck/check.mjs`, `~/workspace/hermes-a2ui-adapter/test_agui_client.py`.

## Goal

The project keeps **only** the A2UI server (`packages/a2ui-server`); `packages/web-client` is removed.
The server's protocol transport becomes the standard A2UI v1.0 binding over AG-UI
(`@ag-ui/a2ui-middleware` de-facto format) while the A2UI payload stays v1.0-valid, and the
wire catalog becomes the official basic catalog v1.0 so that standard renderers (`check.mjs`,
`a2ui-browser`, `a2ui.el`) can render the surfaces without registering custom components.

## Decisions

1. **Client removed.** Delete `packages/web-client/**`, its tests, `dev:client` from root
   `package.json`, its dependencies from `bun.lock`. Nothing in the project may import or reference it.
2. **Official basic catalog v1.0 only on the wire.** `catalogId` is
   `https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json`. The five custom components
   (`DataTable`, `RecordCard`, `FormCard`, `ConfirmCard`, `HealthCard`) are removed from
   `render/catalog.ts`, the validator, prompt/reference and the fallback layout; their roles are
   expressed as compositions of basic components.
3. **AG-UI transport is added next to the existing internal transport.** `POST /awp` and alias
   `POST /ag-ui` are the standard endpoint. `POST /api/chat`, `POST /api/action`,
   `POST /api/execute`, `/api/session*`, `/api/health` remain as the internal/legacy transport
   (AI SDK `data-surface`), served by the same orchestrator.
4. **Write confirmation is executed by the AG-UI handler.** A `userAction` whose `context` carries a
   string `proposalId` is executed server-side by `executeProposal` (only `userFields` values from
   `context`), and the outcome is fed into the ordinary LLM turn that renders the follow-up surface
   in the same run. The LLM still never executes writes directly.

## Architecture

### 1. Internal turn model (single source for both transports)

`src/orchestrator/chat.ts` keeps producing internal `StreamChunk`s (text, surface, goals, health,
notice). Changes:

- A surface chunk becomes a canonical operation list instead of the two AI SDK data parts:
  `surfaceOperations(session, components, extraDataModel)` returns `A2uiWireMessage[]`:
  - first surface for a session: `[{version:"1.0", createSurface:{surfaceId, catalogId, components, dataModel}}]`;
  - a later surface: `[{version:"1.0", deleteSurface:{surfaceId}}, {version:"1.0", createSurface:{surfaceId, catalogId, components, dataModel}}]`.
  - `dataModel` merges any initial form data with `{datasets: {<key>: {rows}}}` from the session.
- The legacy `http/stream.ts` maps the same operation list into `data-surface` parts
  (structure + data model or one message), preserving existing `/api/chat` tests.
- `runTurn`/`openTurn` accept `surfaces: boolean` (default `true`). When `false` (AG-UI without
  capabilities): `render_layout` is not offered to the model, no fallback table is built, and no
  surface operations are emitted; text still streams.
- `createSurface` is sent inline with `components` and `dataModel`; the canonical root id stays
  `root` (the spec's `Surface` component has fixed `child: "root"`).

### 2. Catalog and validation

- `render/catalog.ts` compiles only the vendored `basic-catalog.json` + `common-types.json`
  (registration under the official catalog URL space, as the existing ref-resolution fix requires).
  `CATALOG_ID` becomes the official basic catalog id.
- `render/layout.ts` validates only basic components. Rules kept: envelope, one root with id
  `root`, resolved child references, no cycles, schema conformance, required non-empty `children`,
  `@path` bindings must resolve in the session (including `List.children` template `path`).
  Removed: custom-component-specific checks. Generalized: any literal `proposalId` inside an
  `action.event.context` must exist in `session.proposals`.
- `render/reference.ts` and prompt block A describe the basic catalog and the basic compositions;
  `describeProposal` renders a `Button` action (`name: "confirm"` or `"submit"`, context with
  `proposalId` and `/form/<field>` bindings) and a `Card`/`Column`/`Text` confirmation;
  `fallbackTableLayout` builds a `Column` + `List` + `Row`/`Text` template table over the digest.
- `shared-protocol/src/stream.ts`: add `deleteSurface` to `A2uiWireMessage`; allow optional
  `components`/`dataModel` on `createSurface`.

### 3. `POST /awp` and `POST /ag-ui` (AG-UI)

**Request validation before opening the stream** (400 JSON `{error}` on failure):
`RunAgentInput` (`threadId`, `runId`, `messages` required; `state`, `tools`, `context`,
`forwardedProps` optional). Unknown target on session creation → 404 JSON.

**Session key:** `threadId` maps to `env.sessions` (created on first valid run, default target).
`runId` is echoed.

**SSE stream (`Content-Type: text/event-stream`):**

```
RUN_STARTED{threadId, runId}
[TEXT_MESSAGE_START{messageId, role:"assistant"} → TEXT_MESSAGE_CONTENT{messageId, delta}* → TEXT_MESSAGE_END{messageId}]*
[ACTIVITY_SNAPSHOT{messageId:"a2ui-surface-<surfaceId>", activityType:"a2ui-surface",
                  content:{a2ui_operations:[...]}, replace:true}]*
RUN_FINISHED{threadId, runId}
```

- Text and activity groups may interleave; every text group is closed by `TEXT_MESSAGE_END`.
- `CUSTOM` is never emitted.
- After the stream opens, every failure is `RUN_ERROR{message, code?}` instead of the remaining
  events (no `RUN_FINISHED`). Before the stream opens, failures are HTTP status + JSON.
- `data-notice`, `data-goals`, `data-health` do not exist on this transport; health stays on
  `/api/health`.

**Capabilities (in `forwardedProps`):** read `a2uiRendererCapabilities` (canonical) or
`a2uiClientCapabilities` (legacy v0.9). A `"1.0"` entry whose `supportedCatalogIds` includes the
official basic catalog enables surfaces. Missing keys, a missing `"1.0"` entry, or an unsupported
catalog are not errors: the run answers as text without A2UI (`surfaces: false`).

**CORS:** `/awp` and `/ag-ui` allow `Origin: chrome-extension://*` and `*` without credentials,
methods `POST`/`OPTIONS`, headers `Content-Type`, `Authorization`. `/api/*` stays limited to
`http://localhost:3000`.

### 4. Actions

- Read `forwardedProps.a2uiAction.userAction` first; fall back to flat fields of `a2uiAction`
  (legacy, logged as deprecated). `name` and `surfaceId` are required; `sourceComponentId` and
  `timestamp` are optional; absent `context` means `{}`. Malformed action fields → 400 JSON before
  the stream.
- The action becomes a turn through the existing `actionToTurn` (`confirm`, `select_row` updates
  `screenContext.selectedRef`, others pass the name through). Text messages from `RunAgentInput`
  are included as user history; an action run with `messages: []` is still a valid turn.
  When the client sends no assistant messages (only the new user turn), the session prepends
  its own `history` — the last turns of this `threadId`, recorded after each successful run as
  the user text plus the model text and the literal `Text` components of the rendered surface —
  so a thin client still gets a dialog instead of a fresh model context per message.
- If `context` contains a string `proposalId`, the handler first calls `executeProposal` with
  values restricted to the proposal's `userFields` (other context keys are ignored). The outcome
  (success, 422 `fieldErrors`, 409, or other error) is appended to the synthetic user text for the
  LLM, which renders the follow-up surface/text in the same run.

### 5. Tests and docs

- `packages/a2ui-server/test/agui.test.ts`: request validation (400 on broken `RunAgentInput`),
  event order and `ACTIVITY_SNAPSHOT` (`a2ui_operations` non-empty array, first operation
  `createSurface` or `deleteSurface → createSurface`), zero `CUSTOM`, canonical and flat action
  forms, action with `proposalId` executes the proposal against the in-memory mock, capabilities
  T3/T4 (no `RUN_ERROR`, text only), text+surface in one run, `RUN_ERROR` after the stream opens,
  CORS preflight for a `chrome-extension://` origin, surface lifecycle (second run emits
  `deleteSurface` before `createSurface`, a new `threadId` gets `createSurface`).
- Event objects are validated against `@ag-ui/core@1.0.5` schemas and A2UI operations against
  `@a2ui/web_core@0.18.0` `AgentToRendererMessageSchema`; custom component names are rejected by
  validation. Because the web client is removed, `@ag-ui/core@1.0.5` and `@a2ui/web_core@0.18.0`
  are added as exact-pinned devDependencies of `packages/a2ui-server` for the test program only
  (the source program stays `types: []`).
- Existing tests are migrated where they used custom components or the old `data-surface` shape.
- `README.md` at the repository root documents the actual transport (`/awp` + alias, capabilities,
  actions, v1.0 basic catalog, `RUN_ERROR`, internal `/api/*`) and explicitly notes that the
  `tz.md` promises (`SetupWorkspaceWidget`, `/api/stream`, `/api/proactive`,
  `shared-protocol/widget-schemas.ts`) were not implemented; `tz.md` gets a short note pointing to the
  README.

## Acceptance

- `bun test` and `bun run typecheck` green, with new tests for P1–P5.
- `hermes-a2ui check --url http://localhost:4096/awp ...` → `OK: контракт AG-UI + A2UI соблюдён`,
  `CUSTOM: 0`; `~/workspace/a2ui-refcheck/check.mjs http://localhost:4096/awp "" "Покажи список заказов"`
  → `ok: true`, `zodErrors: []`, `surfacesRendered >= 1`.
- Without capabilities in `forwardedProps` → text without A2UI and without errors; invalid
  `RunAgentInput` → HTTP 400.
- Manual `a2ui.el` / `a2ui-browser` checks where the environment is available: surface renders and
  an action round-trips.

## Out of scope

- `api-profiler` and evals; A2A and MCP bindings; live Mattermost/Petstore acceptance; rewriting
  the historical `docs/notes/*` records; reviving the deleted web client.
