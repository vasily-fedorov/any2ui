import { existsSync, readFileSync } from "node:fs";

/**
 * Reads a spec file for a target, failing with the path in the message.
 *
 * Config loading deliberately does not check that the spec exists: the `orders`
 * target is a legitimate not-yet-running service, and `listTargets()` must keep
 * working while it is down. The failure belongs here, at the first real read,
 * and it must name the path so the operator knows which target is incomplete.
 */
export function readSpecText(openapiPath: string): string {
  if (!existsSync(openapiPath)) {
    throw new Error(
      `spec not found: ${openapiPath} (the target is not reachable yet, or its spec has not been generated)`,
    );
  }
  const text = readFileSync(openapiPath, "utf8");
  if (text.trim().length === 0) {
    throw new Error(`spec is empty: ${openapiPath}`);
  }
  return text;
}
