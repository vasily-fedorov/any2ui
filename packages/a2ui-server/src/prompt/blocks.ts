import { sha256Hex } from "@a2ui/shared-protocol/openapi";
import type { ApiProfile, ProcessSpec } from "@a2ui/shared-protocol";
import type { ResultDigest } from "../dataset/types";
import type { ToolDefinition } from "../tools/build";
import { stableStringify } from "./serialize";

/**
 * Four-block prompt assembly (design §8).
 *
 * ```
 * A  immutable per deploy   role, output rules, compact A2UI catalog, few-shot
 * B  configuration          tool definitions, group map, compiled ProcessSpecs
 * C  session                active goal, accumulated facts
 * D  turn                   dataset digests, relevance hint
 * ```
 *
 * A+B are a pure function of the target config and profile, and their hash is
 * the prefix-cache key. C follows them in the system message. **D never enters
 * the system message**: it is returned as `turn` so the orchestrator sends it as
 * the `user` role, keeping `system` byte-identical across turns that differ only
 * in their data. That is the entire point — a 64k-token prefix costs ~1/50th on
 * a cache hit, and one changed byte above the volatile part drops the cache to
 * zero.
 *
 * `prefixHash` covers A, B *and* the tool JSON Schemas: the provider caches the
 * tool definitions alongside the message text, and the schemas are not rendered
 * into `system`, so the hash input is the canonical payload rather than the
 * prompt string. Tools that are not rendered into block B at all (the
 * orchestrator's `render_layout`, whose description is a multi-kilobyte
 * component reference) arrive through `additionalTools` and are hashed the same
 * way: a schema change moves the hash, and a description change moves it through
 * a digest of the text, so a rewritten reference can never report a false hit.
 *
 * Sorting, not caller order, decides every list here: two builds of the same
 * config must serialize identically or the cache misses for no reason.
 */

/** Stable section separator. Explicit rather than incidental blank lines. */
const SEP = "\n\n";

/** Block B `GROUPS` body when no profile group map was supplied. */
export const API_ANALYSIS_UNAVAILABLE = "API analysis: unavailable";

/** Block B `TOOLS` body when the tool list is empty. */
export const NO_TOOLS_NOTICE = "No tools are available for this target.";

/** Block B `PROCESSES` body when no compiled `ProcessSpec` was supplied. */
export const NO_PROCESSES_NOTICE = "No compiled processes for this target.";

export interface BuildPromptInput {
  /** Compact component description from `render/catalog.ts` (Task 8). */
  catalogSummary: string;
  /** Output of `buildTools`, already collision-free. */
  tools: readonly ToolDefinition[];
  /**
   * Tools the provider receives but block B does not render, because their
   * description is a large reference (the orchestrator's `render_layout`). They
   * are still part of the cached prefix, so they enter `prefixHash`.
   */
  additionalTools?: readonly HashedTool[];
  /** Rendered group map; empty string means "no profile", not "no groups". */
  groupMap: string;
  processes: readonly ProcessSpec[];
  goal: string | null;
  facts: string;
  digests: readonly ResultDigest[];
  hint: string | null;
}

/** A provider tool that is hashed but not rendered into `system`. */
export interface HashedTool {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
}

export interface BuildPromptResult {
  /** A+B+C. Identical for every turn that does not change config or session. */
  system: string;
  /**
   * The prefix-cache key: `sha256(stableStringify({ a, b, toolSchemas, extraTools }))`.
   * Covers the whole provider-visible cached prefix — the A and B text, every
   * tool's JSON Schema (which travels out-of-band in `parametersJsonSchema` and
   * is not rendered into `system`), and the extra tools' description digests.
   * Hashing A+B alone would report a hit while a schema or tool-reference change
   * had invalidated the provider's cache.
   */
  prefixHash: string;
  /** Block D: volatile turn data, to be sent as the `user` role. */
  turn: string;
}

/**
 * `- <title>: <id>, <id>` per group, groups sorted by id.
 *
 * Group order in the profile JSON is a generation artifact; sorting by id makes
 * the map depend on the profile's content only, so regenerating a profile with
 * the same groups in another order cannot invalidate the cache.
 */
export function groupMapFromProfile(profile: ApiProfile | undefined): string {
  if (profile === undefined) return "";
  return [...profile.groups]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((group) => `- ${group.title}: ${group.operationIds.join(", ")}`)
    .join("\n");
}

function sectionBlocksA(catalogSummary: string): { heading: string; body: string } {
  return {
    heading: "## BLOCK A — FIXED INSTRUCTIONS",
    body: [
      "### ROLE",
      [
        "You are the UI agent for one API target. You translate the user's",
        "intent into tool calls, then into an A2UI surface the client renders.",
        "",
        "### OUTPUT RULES",
        "1. Always answer with a rendered surface. Even when the request needs no data tool —",
        "   'what can you do?', 'what entities exist?', a summary, a question — call",
        "   render_layout. A prose-only reply reaches the client without any widget and counts",
        "   as a failed turn; use plain text only when render_layout is unavailable or the call",
        "   was rejected.",
        "2. Prefer real widgets over prose. Every list, table, menu or set of items is a",
        "   List/Row/Card structure over a dataModel array: put the rows in render_layout's",
        "   dataModel (e.g. {\"entities\": [{...}, ...]}) and render a List whose children is",
        "   {\"componentId\": \"<rowId>\", \"path\": \"/entities\"}, with Texts bound by relative",
        "   {\"@path\": \"<field>\"}. Text is for short labels and one or two sentences only —",
        "   never put a whole list or long description into a single Text block.",
        "3. Call a data tool only when the user's request needs target data.",
        "4. Never invent ids, fields or values: take them from a dataset ref or",
        "   from what the user typed.",
        "5. Render with the catalog's components only; a path such as",
        "   /datasets/<key>/rows refers to data the server already holds.",
        "6. Write effects (create/update/delete) never run directly: call the write tool first —",
        "   compose the args from `from`, `overrides` and `userFields` — then render the returned",
        "   proposalId in a basic Button action (`action.event.context.proposalId`). Never invent a",
        "   proposalId and never render a write action before the write tool has returned one.",
        "7. A form the user fills in is never plain prose: render a TextField for every missing",
        "   field bound to /form/<field> and a Button that submits the proposal with those bindings",
        "   in action.event.context; a reply without them leaves the user nothing to send.",
        "8. If no tool fits, say what is missing rather than guessing — in a surface, per rule 1.",
      ].join("\n"),
      "### CATALOG",
      catalogSummary.trim().length > 0
        ? catalogSummary.trim()
        : "Catalog summary unavailable; use the standard A2UI components.",
      // Deliberately generic tool names: block A is shared by every target, so a
      // real petstore operation id here would name a tool another target lacks.
      "### EXAMPLES",
      [
        "User: show the open items",
        "Call: listItems { params: { status: \"open\" } } → dataset",
        "Render: table over /datasets/<key>/rows.",
        "",
        "User: delete item 7",
        "Call: deleteItem { params: { itemId: 7 } } → proposal (not executed)",
        "Render: a Column with Text 'Delete item 7?' and a Button whose action.event.context is {proposalId: <returned id>}.",
        "",
        "User: what entities do you have?",
        "Call: no data tool; pass dataModel {\"entities\": [{\"name\": \"Pets\", \"fields\": \"id, name, status\", \"operations\": \"search, get, add, update, delete\"}]} (one row per group from the tool list).",
        "Render: root Column [title Text, List children {\"componentId\": \"entityRow\", \"path\": \"/entities\"}];",
        "entityRow = Card [Column [Text {\"@path\": \"name\"}, Row [Text \"Поля:\" caption, Text {\"@path\": \"fields\"}], Row [Text \"Операции:\" caption, Text {\"@path\": \"operations\"}]].",
        "Never answer this with prose or a single long Text.",
        "",
        "User: create an item",
        "Call: createItem { userFields: [\"name\", \"photoUrls\"] } → proposal",
        "Render: a Column with TextFields bound to /form/<field> and a Button whose action.event.context is {proposalId: <returned id>, name: {\"@path\": \"/form/name\"}}.",
      ].join("\n"),
    ].join(SEP),
  };
}

function tagFor(tool: ToolDefinition): string {
  const tags: string[] = [tool.effect];
  if (tool.readOnly) tags.push("read-only");
  if (tool.adminOnly) tags.push("admin");
  return tags.join(", ");
}

/**
 * One tool per entry, sorted by name.
 *
 * The description is emitted verbatim: when a profile exists it already carries
 * the sharpened `when` / `NOT:` line, and re-wrapping it would hide the
 * distinction the profile was generated to express.
 */
function renderTool(tool: ToolDefinition): string {
  const lines = [`### ${tool.name} (${tagFor(tool)})`, `${tool.method} ${tool.path}`];
  if (tool.description.trim().length > 0) lines.push(tool.description.trim());
  return lines.join("\n");
}

function renderProcess(process: ProcessSpec): string {
  const lines = [`### ${process.title}`, `id: ${process.id}`];
  for (const [index, step] of process.steps.entries()) {
    const predicate =
      step.doneWhen.resultPredicate === undefined ? "" : ` — ${step.doneWhen.resultPredicate}`;
    lines.push(`${index + 1}. ${step.title} (done when ${step.doneWhen.operationId}${predicate})`);
  }
  if (process.rules.length > 0) lines.push(`Rules: ${process.rules.join("; ")}`);
  if (process.toolAffinity.length > 0) {
    lines.push(`Preferred tools: ${process.toolAffinity.join(", ")}`);
  }
  if (process.warnings.length > 0) lines.push(`Warnings: ${process.warnings.join("; ")}`);
  return lines.join("\n");
}

/** Tools in the order block B renders them; the hash payload uses the same order. */
function sortedTools(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return [...tools].sort((a, b) => {
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return a.operationId < b.operationId ? -1 : a.operationId > b.operationId ? 1 : 0;
  });
}

function sortedHashedTools(tools: readonly HashedTool[]): HashedTool[] {
  return [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function sectionBlocksB(input: BuildPromptInput): { heading: string; body: string } {
  const tools = sortedTools(input.tools);
  const processes = [...input.processes].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  const toolBlock =
    tools.length > 0
      ? ["### TOOLS", ...tools.map(renderTool)].join(SEP)
      : ["### TOOLS", NO_TOOLS_NOTICE].join(SEP);

  // An empty group map is not "no groups": it means no profile was loaded, and
  // the model must know its descriptions are raw spec summaries. Saying so is
  // what makes the block honest instead of silently thinner.
  const groupBlock =
    input.groupMap.trim().length > 0
      ? ["### GROUPS", input.groupMap.trim()].join(SEP)
      : ["### GROUPS", API_ANALYSIS_UNAVAILABLE].join(SEP);

  const processBlock =
    processes.length > 0
      ? ["### PROCESSES", ...processes.map(renderProcess)].join(SEP)
      : ["### PROCESSES", NO_PROCESSES_NOTICE].join(SEP);

  return {
    heading: "## BLOCK B — TARGET CONFIGURATION",
    body: [toolBlock, groupBlock, processBlock].join(SEP),
  };
}

function sectionBlocksC(goal: string | null, facts: string): { heading: string; body: string } {
  return {
    heading: "## BLOCK C — SESSION",
    body: [
      "### ACTIVE GOAL",
      goal === null || goal.trim().length === 0 ? "none" : goal.trim(),
      "### ACCUMULATED FACTS",
      facts.trim().length > 0 ? facts.trim() : "none",
    ].join("\n"),
  };
}

function block(name: string, parts: { heading: string; body: string }): string {
  return `${parts.heading}\n${parts.body}`;
}

/**
 * Block D content, sent as the `user` role rather than appended to `system`.
 *
 * Digest fields and up to five sample rows are printed in a fixed order (design
 * §1.6, §6.4): the model needs real values to fill literal cards and forms and
 * to match a user's "order 42" to an id, while the rest of the result stays
 * behind the dataset ref.
 */
export function renderTurnBlock(digests: readonly ResultDigest[], hint: string | null): string {
  const sorted = [...digests].sort((a, b) => {
    if (a.ref !== b.ref) return a.ref < b.ref ? -1 : 1;
    return a.operationId < b.operationId ? -1 : a.operationId > b.operationId ? 1 : 0;
  });

  const digestLines =
    sorted.length === 0
      ? ["none"]
      : sorted.flatMap((digest) => {
          const lines = [
            `- ${digest.ref} (${digest.operationId}): count ${digest.count}`,
            `  fields: ${digest.fields.join(", ") || "none"}`,
          ];
          if (digest.sample.length > 0) {
            lines.push("  sample:");
            for (const row of digest.sample) lines.push(`  - ${JSON.stringify(row)}`);
          }
          if (digest.truncated) lines.push("  truncated: yes");
          if (digest.filtersSeen !== undefined) {
            const seen = Object.keys(digest.filtersSeen).sort();
            if (seen.length > 0) lines.push(`  filters: ${seen.join(", ")}`);
          }
          return lines;
        });

  return [
    "## BLOCK D — THIS TURN",
    "### DATASET DIGESTS",
    ...digestLines,
    "### RELEVANCE HINT",
    hint === null || hint.trim().length === 0 ? "none" : hint.trim(),
  ].join("\n");
}

/**
 * Assembles the prompt for one turn.
 *
 * `system` and `prefixHash` are functions of the stable blocks only; `turn`
 * carries the volatile data. A caller that puts `turn` into the system message
 * defeats the cache — the exported doc comment says so at the one place a caller
 * reads before wiring this up.
 *
 * The hash input is a separate canonical payload, not `system`: the provider
 * caches the message text *and* the tool definitions, and the JSON Schemas are
 * never rendered into `system` (they would bloat the prose). Hashing text alone
 * would miss a schema-only change and report a false hit.
 */
export function buildPrompt(input: BuildPromptInput): BuildPromptResult {
  const a = block("A", sectionBlocksA(input.catalogSummary));
  const b = block("B", sectionBlocksB(input));
  const c = block("C", sectionBlocksC(input.goal, input.facts));
  const toolSchemas = sortedTools(input.tools).map((tool) => ({
    name: tool.name,
    parametersJsonSchema: tool.parametersJsonSchema,
  }));
  // A tool that never reaches `system` still reaches the provider, so it is part
  // of the cached prefix. Its description is too large to hash verbatim alongside
  // the schemas, but hashing nothing would leave a rewritten reference reporting
  // a false hit; the digest moves the hash without inflating the payload.
  const extraTools = sortedHashedTools(input.additionalTools ?? []).map((tool) => ({
    name: tool.name,
    parametersJsonSchema: tool.parametersJsonSchema,
    descriptionDigest: sha256Hex(tool.description),
  }));

  return {
    system: [a, b, c].join(SEP),
    prefixHash: sha256Hex(stableStringify({ a, b, toolSchemas, extraTools })),
    turn: renderTurnBlock(input.digests, input.hint),
  };
}
