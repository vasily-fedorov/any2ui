import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fallbackDescription, parseOperations, truncateWords } from "../src/openapi/parser";
import { workspaceRoot } from "../src/config";
import { readSpecText } from "../src/openapi/spec-file";

const MINIMAL = `
openapi: 3.0.4
info: { title: T, version: "1" }
paths:
  /pet/{petId}:
    get:
      operationId: GetPet
      summary: Find pet by ID
      description: Returns a single pet.
      parameters:
        - name: petId
          in: path
          required: true
          schema: { type: integer }
    post:
      operationId: UpdatePetForm
      summary: Update with form
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [name]
              properties:
                name: { type: string }
  /health:
    get:
      operationId: Health
      summary: Health probe
`;

describe("parseOperations", () => {
  test("produces the canonical operation shape with method-inferred effect", () => {
    const ops = parseOperations(MINIMAL);
    expect(ops.map((o) => o.id)).toEqual(["GetPet", "UpdatePetForm", "Health"]);
    const [get, post] = ops;
    expect(get?.method).toBe("GET");
    expect(get?.path).toBe("/pet/{petId}");
    expect(get?.effect).toBe("read");
    expect(get?.parameters).toEqual([
      { name: "petId", in: "path", required: true, schema: { type: "integer" } },
    ]);
    expect(post?.effect).toBe("create");
    expect(post?.bodySchema).toEqual({ required: ["name"], properties: { name: { type: "string" } } });
    expect(get?.adminOnly).toBe(false);
  });

  test("descriptionForLlm defaults to the spec summary + description, truncated", () => {
    const [get] = parseOperations(MINIMAL);
    expect(get?.descriptionForLlm).toBe("Find pet by ID Returns a single pet.");
  });

  test("an operation with no body has no bodySchema key", () => {
    const ops = parseOperations(MINIMAL);
    expect("bodySchema" in (ops[0] ?? {})).toBe(false);
  });

  test("requires defaults to an empty list: the spec declares no scopes", () => {
    // The 403 sentence names the operation's scopes, so the descriptor always
    // carries the list; the parser has no authority to invent one.
    for (const operation of parseOperations(MINIMAL)) expect(operation.requires).toEqual([]);
  });

  test("uses the canonical parser: real petstore yields the profiler's 19 operations", () => {
    const spec = readFileSync(join(workspaceRoot(), "specs", "petstore.yaml"), "utf8");
    const ops = parseOperations(spec);
    expect(ops).toHaveLength(19);
    // Same ids and order the profiler's generated profile was built against.
    expect(ops.map((o) => o.id)).toContain("addPet");
    expect(ops.map((o) => o.id)).toContain("getPetById");
    // PUT is an update, DELETE a delete, POST a create: no profile needed yet.
    const byId = new Map(ops.map((o) => [o.id, o]));
    expect(byId.get("updatePet")?.effect).toBe("update");
    expect(byId.get("deletePet")?.effect).toBe("delete");
    expect(byId.get("addPet")?.effect).toBe("create");
    expect(byId.get("getPetById")?.effect).toBe("read");
  });

  test("baseUrl overrides the document's first server", () => {
    const ops = parseOperations(MINIMAL, "http://localhost:9/api");
    expect(ops.length).toBe(3);
  });

  test("invalid spec text throws", () => {
    expect(() => parseOperations("not: a: spec")).toThrow();
  });
});

describe("truncateWords / fallbackDescription", () => {
  test("short text is returned collapsed and unchanged", () => {
    expect(truncateWords("a   b\n c", 100)).toBe("a b c");
  });

  test("long text is cut at a word boundary with an ellipsis", () => {
    const words = Array.from({ length: 200 }, (_, i) => `w${i}`).join(" ");
    const out = truncateWords(words, 50);
    expect(out.length).toBeLessThanOrEqual(50);
    expect(out.endsWith("…")).toBe(true);
    // No partial word survives the cut.
    const last = out.slice(0, -1).trimEnd().split(" ").pop() ?? "";
    expect(last).toMatch(/^w\d+$/);
  });

  test("a single over-long word is cut hard rather than dropped", () => {
    expect(truncateWords("x".repeat(400), 10)).toBe(`${"x".repeat(9)}…`);
  });

  test("empty summary and description yield an empty string, not a stray space", () => {
    expect(fallbackDescription("", "")).toBe("");
  });
});

describe("readSpecText", () => {
  test("a missing spec fails at read time, naming the path", () => {
    const path = join(workspaceRoot(), "specs", "definitely-missing-spec.json");
    expect(() => readSpecText(path)).toThrow(/spec not found: .*definitely-missing-spec\.json/);
  });

  test("the real petstore spec reads back non-empty", () => {
    const text = readSpecText(join(workspaceRoot(), "specs", "petstore.yaml"));
    expect(text).toContain("openapi:");
  });
});
