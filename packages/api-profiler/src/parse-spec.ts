/**
 * `parseSpec` now lives in `@a2ui/shared-protocol/openapi` so both the profiler
 * CLI and the A2UI server import one canonical parser. Re-exported here (and
 * from `./index`) so every existing import path keeps working unchanged.
 */
export { parseSpec } from "@a2ui/shared-protocol/openapi";
export type { OpenApiDoc, OperationInput, ParsedSpec } from "@a2ui/shared-protocol/openapi";
