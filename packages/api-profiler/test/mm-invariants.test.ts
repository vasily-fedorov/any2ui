import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { ApiProfileSchema, checkProfileInvariants } from "@a2ui/shared-protocol";
import type { ApiProfile } from "@a2ui/shared-protocol";
import { parseSpec } from "@a2ui/shared-protocol/openapi";
import type { OperationInput } from "@a2ui/shared-protocol/openapi";
import { evalMenu, loadQuestions } from "../src/eval";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const specPath = join(repoRoot, "specs", "mattermost.yaml");
const profilePath = join(repoRoot, "profiles", "mattermost.json");
const evalPath = join(repoRoot, "evals", "mattermost.jsonl");
const configPath = join(repoRoot, "config", "mattermost.yaml");

interface LoadedSpec {
  operations: OperationInput[];
  ids: string[];
}

let specPromise: Promise<LoadedSpec> | undefined;

function loadSpec(): Promise<LoadedSpec> {
  specPromise ??= (async () => {
    const text = await Bun.file(specPath).text();
    const { operations } = parseSpec(text);
    return { operations, ids: operations.map((operation) => operation.id) };
  })();
  return specPromise;
}

let profilePromise: Promise<ApiProfile> | undefined;

function loadProfile(): Promise<ApiProfile> {
  profilePromise ??= (async () => {
    const text = await Bun.file(profilePath).text();
    return ApiProfileSchema.parse(JSON.parse(text));
  })();
  return profilePromise;
}

describe("mattermost spec + profile invariants", () => {
  test("the merged spec yields 603 distinct operations", async () => {
    const { operations, ids } = await loadSpec();
    expect(operations.length).toBe(603);
    expect(new Set(ids).size).toBe(603);
  });

  test("the profile covers every operation and has no orphans", async () => {
    const { ids } = await loadSpec();
    const profile = await loadProfile();
    expect(Object.keys(profile.operations)).toHaveLength(603);
    expect(checkProfileInvariants(profile, ids)).toEqual([]);
  });

  test("no group is empty and no operation is grouped twice", async () => {
    const { ids } = await loadSpec();
    const profile = await loadProfile();
    expect(profile.groups.length).toBeGreaterThan(0);
    const counts = new Map<string, number>();
    for (const group of profile.groups) {
      expect(group.operationIds.length).toBeGreaterThan(0);
      for (const id of group.operationIds) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    for (const id of ids) expect(counts.get(id)).toBe(1);
  });

  test("SearchFiles survives disambiguation with both endpoints", async () => {
    const { ids } = await loadSpec();
    const profile = await loadProfile();
    const searchIds = ids.filter((id) => id.startsWith("SearchFiles")).sort();
    expect(searchIds).toEqual(["SearchFiles", "SearchFiles_POST"]);
    expect(new Set(searchIds).size).toBe(2);
    const first = profile.operations["SearchFiles"];
    const second = profile.operations["SearchFiles_POST"];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first?.method).toBe("POST");
    expect(second?.method).toBe("POST");
    expect([first?.path, second?.path].sort()).toEqual([
      "/api/v4/files/search",
      "/api/v4/teams/{team_id}/files/search",
    ]);
  });

  test("every requires entry is a plausible scope string", async () => {
    const profile = await loadProfile();
    const knownOddities = new Set<string>();
    for (const operation of Object.values(profile.operations)) {
      expect(Array.isArray(operation.requires)).toBe(true);
      for (const scope of operation.requires) {
        expect(scope.length).toBeGreaterThan(0);
        expect(scope).toBe(scope.trim());
        expect(scope.length).toBeLessThanOrEqual(80);
        // Most scopes are Mattermost permission ids (snake_case). The upstream
        // description of ListCPAValues literally says `view members` with a
        // space, so the model faithfully copied it; allowlist only measured
        // prose-shaped oddities instead of silently normalising them away.
        const snake = /^[a-z][a-z0-9_]*$/.test(scope);
        if (!snake) knownOddities.add(`${operation.id}:${scope}`);
        expect(snake || scope === "view members").toBe(true);
        expect(scope.split(/\s+/).length).toBeLessThanOrEqual(2);
      }
    }
    expect([...knownOddities].sort()).toEqual(["ListCPAValues:view members"]);
  });

  test("a requires: manage_system operation exists and reports its adminOnly flag", async () => {
    const profile = await loadProfile();
    const guarded = Object.values(profile.operations).filter((operation) =>
      operation.requires.includes("manage_system"),
    );
    expect(guarded.length).toBeGreaterThan(0);
    for (const operation of guarded) expect(typeof operation.adminOnly).toBe("boolean");
  });
});

describe("mattermost eval suite", () => {
  test("evals/mattermost.jsonl has 30 questions, each expectation in the profile and allowed", async () => {
    const { operations } = await loadSpec();
    const profile = await loadProfile();
    const config = parseYaml(await Bun.file(configPath).text()) as {
      allow?: { methods?: unknown; paths?: unknown };
    };
    const methods = config.allow?.methods;
    const paths = config.allow?.paths;
    expect(Array.isArray(methods)).toBe(true);
    expect(Array.isArray(paths)).toBe(true);
    if (!Array.isArray(methods) || !Array.isArray(paths)) return;
    const allow = { methods: methods as string[], paths: paths as string[] };

    const questions = loadQuestions(await Bun.file(evalPath).text());
    expect(questions).toHaveLength(30);
    const menuNames = new Set(evalMenu({ operations, profile, allow }).map((tool) => tool.name));

    for (const question of questions) {
      const entry = profile.operations[question.expect];
      expect(entry).toBeDefined();
      if (entry === undefined) continue;
      expect(allow.methods.map((method) => method.toUpperCase())).toContain(
        entry.method.toUpperCase(),
      );
      expect(entry.method.toUpperCase()).not.toBe("HEAD");
      expect(menuNames.has(question.expect)).toBe(true);
      expect(question.q.toLowerCase()).not.toContain(question.expect.toLowerCase());
    }

    const expectedEntries = questions.map((question) => profile.operations[question.expect]);
    const expectedPaths = expectedEntries.map((entry) => entry?.path ?? "");
    expect(expectedPaths.some((path) => path.includes("/channels"))).toBe(true);
    expect(expectedPaths.some((path) => path.includes("/users"))).toBe(true);
    expect(expectedPaths.some((path) => path.includes("/teams"))).toBe(true);
    expect(expectedPaths.some((path) => path.includes("/posts"))).toBe(true);
    expect(expectedPaths.some((path) => path.includes("/files"))).toBe(true);
    expect(
      expectedEntries.some(
        (entry) =>
          entry !== undefined &&
          (entry.requires.includes("manage_system") ||
            /permission|role|scheme/i.test(entry.path) ||
            /Role|Scheme|Permission/.test(entry.id)),
      ),
    ).toBe(true);
  });
});
