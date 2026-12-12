import { describe, expect, test } from "bun:test";
import { parseArgs } from "../src/options";

const root = "/repo";

describe("parseArgs", () => {
  test("дефолты якорятся в корне workspace", () => {
    const options = parseArgs(["merge", "--target", "petstore"], root);
    expect(options.spec).toBe("/repo/specs/petstore.yaml");
    expect(options.generatedPath).toBe("/repo/profiles/petstore.generated.json");
    expect(options.finalPath).toBe("/repo/profiles/petstore.json");
    expect(options.overridesPath).toBe("/repo/profiles/petstore.overrides.json");
  });

  test("явный относительный --out не ребейзится (резолвится от cwd)", () => {
    const options = parseArgs(["merge", "--target", "petstore", "--out", "rel-out.json"], root);
    expect(options.finalPath).toBe("rel-out.json");
  });

  test("явные --spec/--generated/--overrides не ребейзятся, дефолты остаются якорными", () => {
    const options = parseArgs(
      [
        "profile",
        "--target",
        "petstore",
        "--spec",
        "local.yaml",
        "--generated",
        "gen.json",
        "--overrides",
        "ov.json",
      ],
      root,
    );
    expect(options.spec).toBe("local.yaml");
    expect(options.generatedPath).toBe("gen.json");
    expect(options.overridesPath).toBe("ov.json");
    expect(options.finalPath).toBe("/repo/profiles/petstore.json");
  });

  test("absolute --out остаётся собой", () => {
    const options = parseArgs(["check", "--target", "petstore", "--out", "/tmp/x.json"], root);
    expect(options.finalPath).toBe("/tmp/x.json");
  });

  test("без корня workspace пути остаются cwd-относительными", () => {
    const options = parseArgs(["merge", "--target", "petstore"], undefined);
    expect(options.finalPath).toBe("profiles/petstore.json");
  });

  test("--out у profile задаёт generated-артефакт, у merge — финальный профиль", () => {
    expect(parseArgs(["profile", "--target", "p", "--out", "o.json"], undefined).generatedPath).toBe(
      "o.json",
    );
    expect(parseArgs(["merge", "--target", "p", "--out", "o.json"], undefined).finalPath).toBe(
      "o.json",
    );
  });

  test("--force распознаётся без значения; отсутствие --target — ошибка", () => {
    expect(parseArgs(["profile", "--target", "p", "--force"], undefined).force).toBe(true);
    expect(() => parseArgs(["profile"], undefined)).toThrow(/missing required flag --target/);
    expect(() => parseArgs(["nope", "--target", "p"], undefined)).toThrow(/usage:/);
  });
});
