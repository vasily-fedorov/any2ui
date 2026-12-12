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
 * Sorting, not caller order, decides every list here: two builds of the same
 * config must serialize identically or the cache misses for no reason.
 */

/** Stable section separator. Explicit rather than incidental blank lines. */
const SEP = "\n\n";

export interface BuildPromptInput {
  /** Compact component description from `render/catalog.ts` (Task 8). */
  catalogSummary: string;
  /** Output of `buildTools`, already collision-free. */
  tools: readonly ToolDefinition[];
  /** Rendered group map; empty string means "no profile", not "no groups". */
  groupMap: string;
  processes: readonly ProcessSpec[];
  goal: string | null;
  facts: string;
  digests: readonly ResultDigest[];
  hint: string | null;
}

export interface BuildPromptResult {
  /** A+B+C. Identical for every turn that does not change config or session. */
  system: string;
  /** `sha256(stableStringify({ A, B }))` — the prefix-cache key. */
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
        "1. Call a tool only when the user's request needs target data.",
        "2. Never invent ids, fields or values: take them from a dataset ref or",
        "   from what the user typed.",
        "3. Render with the catalog's components only; a path such as",
        "   /datasets/<key>/rows refers to data the server already holds.",
        "4. Write effects (create/update/delete) never run directly: they produce",
        "   a proposal the user confirms.",
        "5. If no tool fits, say what is missing rather than guessing.",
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
        "Render: confirm card naming item 7.",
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

function sectionBlocksB(input: BuildPromptInput): { heading: string; body: string } {
  const tools = [...input.tools].sort((a, b) => {
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return a.operationId < b.operationId ? -1 : a.operationId > b.operationId ? 1 : 0;
  });
  const processes = [...input.processes].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  const toolBlock =
    tools.length > 0
      ? ["### TOOLS", ...tools.map(renderTool)].join(SEP)
      : ["### TOOLS", "No tools are available for this target."].join(SEP);

  // An empty group map is not "no groups": it means no profile was loaded, and
  // the model must know its descriptions are raw spec summaries. Saying so is
  // what makes the block honest instead of silently thinner.
  const groupBlock =
    input.groupMap.trim().length > 0
      ? ["### GROUPS", input.groupMap.trim()].join(SEP)
      : ["### GROUPS", "API analysis: unavailable"].join(SEP);

  const processBlock =
    processes.length > 0
      ? ["### PROCESSES", ...processes.map(renderProcess)].join(SEP)
      : ["### PROCESSES", "No compiled processes for this target."].join(SEP);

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
 * Digest fields are printed in a fixed order and never include the rows, so the
 * model can name what it found without the prompt growing with the result size.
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
 */
export function buildPrompt(input: BuildPromptInput): BuildPromptResult {
  const a = block("A", sectionBlocksA(input.catalogSummary));
  const b = block("B", sectionBlocksB(input));
  const c = block("C", sectionBlocksC(input.goal, input.facts));

  return {
    system: [a, b, c].join(SEP),
    prefixHash: sha256Hex(stableStringify({ A: a, B: b })),
    turn: renderTurnBlock(input.digests, input.hint),
  };
}
