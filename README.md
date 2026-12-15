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
