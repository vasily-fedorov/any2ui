import { existsSync, readFileSync } from "node:fs";
import { ApiProfileSchema, checkProfileInvariants } from "@a2ui/shared-protocol";
import type { ApiProfile } from "@a2ui/shared-protocol";
import { runtimeConsole } from "../runtime";

/** Logs one line; injectable so tests assert the message without capturing stderr. */
export type Logger = (message: string) => void;

export interface LoadProfileOptions {
  /** Inject for tests: returns file text, or `undefined` when the file is absent. */
  readText?: (path: string) => string | undefined;
  /**
   * Operation ids of the spec the profile must match. When supplied, the
   * profile is cross-checked and a mismatch throws — that cross-check is the
   * build gate's entire point: a profile describing operations the spec does
   * not have would produce tools the server cannot execute.
   */
  specOperationIds?: readonly string[];
  log?: Logger;
}

const defaultReadText = (path: string): string | undefined => {
  if (!existsSync(path)) return undefined;
  return readFileSync(path, "utf8");
};

/**
 * Reads a generated profile for a target.
 *
 * Returns `undefined` (never throws) when the path is absent or no path was
 * configured: an unanalyzed target is a supported operating mode, and the
 * caller logs `profile: fallback` and runs from spec summaries. A profile that
 * *is* present but malformed, or that fails the spec cross-check, throws loudly.
 */
export function loadProfile(
  profilePath: string | undefined,
  options: LoadProfileOptions = {},
): ApiProfile | undefined {
  const log = options.log ?? ((message: string) => runtimeConsole.error(message));
  const readText = options.readText ?? defaultReadText;

  const text = profilePath === undefined ? undefined : readText(profilePath);
  if (text === undefined) {
    log("profile: fallback");
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${profilePath}: profile is not valid JSON: ${(error as Error).message}`);
  }

  const result = ApiProfileSchema.safeParse(parsed);
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`${profilePath}: invalid profile: ${detail}`);
  }

  const profile = result.data;
  if (options.specOperationIds !== undefined) {
    const errors = checkProfileInvariants(profile, options.specOperationIds);
    if (errors.length > 0) {
      throw new Error(
        `${profilePath}: profile does not match the spec:\n  ${errors.join("\n  ")}`,
      );
    }
  }
  return profile;
}
