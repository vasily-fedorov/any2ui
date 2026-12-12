import { describe, expect, test } from "bun:test";
import { anchorAt, findWorkspaceRoot } from "../src/workspace-root";

function reader(files: Record<string, string>): (path: string) => Promise<string | undefined> {
  return async (path: string) => files[path];
}

describe("findWorkspaceRoot", () => {
  test("находит ближайшего предка с workspaces", async () => {
    const root = await findWorkspaceRoot(
      "/repo/packages/api-profiler",
      reader({
        "/repo/packages/api-profiler/package.json": '{"name":"pkg"}',
        "/repo/packages/package.json": '{"name":"group"}',
        "/repo/package.json": '{"workspaces":["packages/*"]}',
      }),
    );
    expect(root).toBe("/repo");
  });

  test("останавливается на первом матче, а не идёт до корня", async () => {
    const root = await findWorkspaceRoot(
      "/repo/packages/api-profiler",
      reader({
        "/repo/packages/package.json": '{"workspaces":["*"]}',
        "/repo/package.json": '{"workspaces":["packages/*"]}',
      }),
    );
    expect(root).toBe("/repo/packages");
  });

  test("нет маркера — undefined, и cwd-относительные пути остаются как есть", async () => {
    const root = await findWorkspaceRoot("/standalone/pkg", reader({}));
    expect(root).toBeUndefined();
  });

  test("битый package.json не считается маркером", async () => {
    const root = await findWorkspaceRoot(
      "/repo/pkg",
      reader({ "/repo/pkg/package.json": "{nope", "/repo/package.json": '{"workspaces":[]}' }),
    );
    expect(root).toBe("/repo");
  });

  test("anchorAt не трогает абсолютный путь и явный ../", () => {
    expect(anchorAt("/repo", "profiles/petstore.json")).toBe("/repo/profiles/petstore.json");
    expect(anchorAt("/repo", "/tmp/x.json")).toBe("/tmp/x.json");
    expect(anchorAt("/repo", "../out/x.json")).toBe("../out/x.json");
  });
});
