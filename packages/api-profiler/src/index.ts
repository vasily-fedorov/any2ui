export { parseSpec } from "./parse-spec";
export type { OpenApiDoc, OperationInput, ParsedSpec } from "./parse-spec";
export { chunk } from "./chunk";
export {
  pass1,
  PASS1_CHUNK_SIZE,
  PASS1_MAX_TOKENS,
  PASS1_NOTES_LIMIT,
  PASS1_PROMPT_VERSION,
  PASS1_SYSTEM_PROMPT,
} from "./pass1-cartography";
export type { Pass1Operations, Pass1Result } from "./pass1-cartography";
export type { GeneratedProfile } from "./generated-profile";
export { GeneratedProfileSchema } from "./generated-profile";
export {
  pass2,
  truncateSmart,
  PASS2_CHUNK_SIZE,
  PASS2_MAX_TOKENS,
  PASS2_NOT_LIMIT,
  PASS2_PROMPT_VERSION,
  PASS2_SYSTEM_PROMPT,
  PASS2_WHEN_LIMIT,
} from "./pass2-discriminate";
export type { Pass2Entry, Pass2Result } from "./pass2-discriminate";
export {
  DiscriminatedProfileSchema,
  DISCRIMINATED_SUFFIX,
  GENERATED_SUFFIX,
  Pass2EntrySchema,
  ProfileOverridesSchema,
  canReuse,
  canReusePass2,
  discriminatedPathFor,
  hashOperations,
  pass2ProvenanceGaps,
} from "./artifacts";
export type {
  CacheKey,
  DiscriminatedProfile,
  Pass2Key,
  ProfileOverrides,
  ReuseDecision,
} from "./artifacts";
export { mergeProfile } from "./merge";
export type { MergeBase } from "./merge";
export { assertRunnable, profileViolations } from "./invariants";
export { parseArgs, USAGE } from "./options";
export type { CliOptions, Command } from "./options";
export { loadSpecText, SPEC_FETCH_TIMEOUT_MS, SpecFetchTimeoutError } from "./load-spec";
export { createOpenAiLlm, extractJson } from "./llm";
export type { Llm, LlmUsage, OpenAiLlmConfig } from "./llm";
export { sha256Hex } from "./sha256";
