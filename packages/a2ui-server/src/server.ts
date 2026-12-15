import { Hono } from "hono";
import { cors } from "hono/cors";
import { join } from "node:path";
import { listTargets, loadConfig, workspaceRoot } from "./config";
import { mountAction } from "./http/action";
import { mountAgui } from "./http/agui";
import { mountChat } from "./http/chat";
import { mountExecute } from "./http/execute";
import { createHttpEnv, jsonError } from "./http/context";
import type { ServerDeps, TargetBundle } from "./http/context";
import { mountSessionReads } from "./http/health";
import { mountSessionConfig } from "./http/session-config";
import { classifyOperations } from "./openapi/classify";
import { parseOperations } from "./openapi/parser";
import { readSpecText } from "./openapi/spec-file";
import { loadCompiledProcesses } from "./process/artifacts";
import { loadProfile } from "./profile/load";
import { runtimeConsole } from "./runtime";

export type { ServerDeps, TargetBundle } from "./http/context";
export { mountSessionReads, payloadFrom, sessionPayload } from "./http/health";
export type { SessionDatasetSummary, SessionPayload } from "./http/health";
export { mountSessionConfig } from "./http/session-config";
export type { TargetAllowlist } from "./http/session-config";
export { parseTurnMessages } from "./http/context";
export type { ParsedTurnMessages, TurnMessagesResult } from "./http/context";
export { actionOf, actionToTurn } from "./http/action";
export type { ChatRequestBody } from "./http/chat";
export { mountExecute } from "./http/execute";
export { composeProposal, nextProposalId, PROPOSAL_TTL_MS } from "./write/compose";
export type { ComposeInput, ComposeResult, ToolArgs } from "./write/compose";
export { executeProposal, UNDO_WINDOW_MS, undoProposal } from "./write/execute";
export type { ExecuteInput, ExecuteResult, UndoInput, UndoResult } from "./write/execute";
export { chunkResponse, createChunkEmitter, streamResponse, toUiChunks } from "./http/stream";

/** Overrides a test needs: an injected artefact directory and a silent logger. */
export interface LoadTargetOptions {
  /** Directory holding `*.compiled.json`; defaults to `<workspaceRoot>/processes`. */
  processesDir?: string;
  /** Defaults to stderr: a degraded process list must be visible in production. */
  log?: (message: string) => void;
}

/** Loads a target by id: config, spec parse, classification, profile, compiled processes. */
export function loadTarget(targetId: string, options: LoadTargetOptions = {}): TargetBundle {
  const config = loadConfig(targetId);
  const operations = parseOperations(readSpecText(config.openapiPath), config.baseUrl);
  const profile = loadProfile(config.profilePath, {
    specOperationIds: operations.map((op) => op.id),
  });
  const { business } = classifyOperations(operations, profile, config.allow);
  const processesDir = options.processesDir ?? join(workspaceRoot(), "processes");
  const log = options.log ?? ((message: string) => runtimeConsole.error(message));
  const loaded = loadCompiledProcesses({
    targetId: config.id,
    processesDir,
    prosePaths: config.processPaths,
    operationIds: business.map((operation) => operation.id),
    model: config.models.plan,
  });
  for (const warning of loaded.warnings) log(warning);
  for (const process of loaded.processes) {
    for (const warning of process.warnings) log(`process ${process.id}: ${warning}`);
  }
  return {
    config,
    operations: business,
    profile,
    processes: loaded.processes,
    ...(loaded.warnings.length === 0 ? {} : { processWarnings: loaded.warnings }),
  };
}

/** The production dependency set: real config files, real profile, host fetch. */
export function defaultDeps(overrides: Partial<ServerDeps> = {}): ServerDeps {
  return { target: loadTarget, targets: listTargets, ...overrides };
}

/**
 * Builds the Hono app.
 *
 * Every capability comes in as a dependency, so a test mounts the app and calls
 * `app.request(...)` with no port bound, no clock, no network and no AI provider.
 * `data-health` is emitted when a session is created and on `GET /api/session`,
 * never on an established session's chat turn.
 */
export function createServer(deps: ServerDeps): Hono {
  const env = createHttpEnv(deps);
  const app = new Hono();

  app.use(
    "/api/*",
    cors({ origin: "http://localhost:3000", allowMethods: ["GET", "POST", "OPTIONS"] }),
  );
  const aguiCors = cors({
    origin: (origin) => (origin.startsWith("chrome-extension://") ? origin : "*"),
    allowMethods: ["POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  });
  app.use("/awp", aguiCors);
  app.use("/ag-ui", aguiCors);

  mountAgui(app, env);
  mountChat(app, env);
  mountAction(app, env);
  mountExecute(app, env);
  mountSessionReads(app, env);
  mountSessionConfig(app, env, deps.targets ?? listTargets);

  app.notFound((c) => jsonError(c, 404, `no route for ${c.req.method} ${c.req.path}`));

  // A route that throws before it can stream (a target loader bug, a JSON
  // serializer failure) must still answer JSON: the default Hono handler returns
  // a bare 500 the client cannot read, and this server's contract everywhere else
  // is `{error}`.
  app.onError((error, c) => jsonError(c, 500, error.message));

  return app;
}
