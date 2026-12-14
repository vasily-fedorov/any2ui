import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ApiProfileSchema, type ApiProfile } from "@a2ui/shared-protocol";
import { workspaceRoot } from "../src/config";
import { classifyOperations } from "../src/openapi/classify";
import type { OperationDescriptor } from "../src/openapi/parser";
import { parseOperations } from "../src/openapi/parser";
import { readSpecText } from "../src/openapi/spec-file";
import { buildTools, parametersJsonSchemaFor, sanitizeToolName } from "../src/tools/build";

function op(overrides: Partial<OperationDescriptor> & { id: string }): OperationDescriptor {
  return {
    method: "GET",
    path: `/thing/${overrides.id}`,
    summary: "",
    description: "",
    parameters: [],
    effect: "read",
    adminOnly: false,
    requires: [],
    descriptionForLlm: "",
    ...overrides,
  };
}

function profileWith(
  entries: Record<string, Partial<ApiProfile["operations"][string]>>,
): ApiProfile {
  const operations: ApiProfile["operations"] = {};
  for (const [id, entry] of Object.entries(entries)) {
    operations[id] = {
      id,
      method: "GET",
      path: `/thing/${id}`,
      usefulness: "core",
      effect: "read",
      adminOnly: false,
      requires: [],
      when: `Use ${id}`,
      not: "",
      aliases: [],
      intents: [],
      ...entry,
    };
  }
  const ids = Object.keys(operations);
  return ApiProfileSchema.parse({
    version: 1,
    targetId: "test",
    specHash: "hash",
    promptVersion: "v1",
    model: "m",
    generatedAt: "2026-01-01T00:00:00.000Z",
    groups: [{ id: "g", title: "G", purpose: "", operationIds: ids }],
    operations,
  });
}

describe("buildTools names", () => {
  test("имя инструмента санитизировано и уникально", () => {
    const tools = buildTools([op({ id: "Get Pet / by id" }), op({ id: "Get_Pet_by_id" })]);
    const names = Object.keys(tools);
    expect(names.every((n) => /^[a-zA-Z0-9_-]{1,64}$/.test(n))).toBe(true);
    expect(new Set(names).size).toBe(names.length);
  });

  test("санитайзер не меняет уже валидный operationId", () => {
    expect(sanitizeToolName("getPetById")).toBe("getPetById");
    // Каждый нелегальный символ заменяется на `_` (как в общем парсере); уже
    // валидный id проходит без изменений, включая ведущие подчёркивания.
    expect(sanitizeToolName("Get Pet / by id")).toBe("Get_Pet___by_id");
    expect(sanitizeToolName("__x__")).toBe("__x__");
  });

  test("длинное имя обрезается до 64 символов и остаётся валидным", () => {
    const long = "a".repeat(120);
    const name = sanitizeToolName(long);
    expect(name.length).toBe(64);
    expect(/^[a-zA-Z0-9_-]{1,64}$/.test(name)).toBe(true);
  });

  test("коллизия разрешается суффиксом метода и не теряет уникальность", () => {
    // Оба sanitize'ятся в "Get_Pet"; порядок задаёт сортировка по (id, method),
    // поэтому второе имя получает method-суффикс.
    const tools = buildTools([op({ id: "Get/Pet", method: "GET" }), op({ id: "Get Pet", method: "DELETE" })]);
    const names = Object.keys(tools);
    expect(names.length).toBe(2);
    expect(new Set(names).size).toBe(2);
    expect(names).toContain("Get_Pet");
    expect(names.filter((name) => name.startsWith("Get_Pet_"))).toEqual(["Get_Pet_GET"]);
  });

  test("порядок входа не влияет на выданные имена", () => {
    const left = buildTools([op({ id: "A" }), op({ id: "B" }), op({ id: "C" })]);
    const right = buildTools([op({ id: "C" }), op({ id: "B" }), op({ id: "A" })]);
    expect(Object.keys(left)).toEqual(Object.keys(right));
  });
});

describe("buildTools descriptions and filters", () => {
  test("описание берётся из профиля, а не из спеки", () => {
    const profile = profileWith({
      DeleteChannel: {
        method: "DELETE",
        effect: "delete",
        when: "Удалить канал",
        not: "НЕ архив; архив — ArchiveChannel",
        notes: "Требует прав администратора",
      },
    });
    const tools = buildTools([op({ id: "DeleteChannel", descriptionForLlm: "raw spec text" })], profile);
    expect(tools["DeleteChannel"]!.description).toContain("NOT:");
    expect(tools["DeleteChannel"]!.description).not.toContain("raw spec text");
  });

  test("описание фолбэка на спеку сохраняется без профиля", () => {
    const tools = buildTools([op({ id: "GetPet", descriptionForLlm: "Find pet by ID" })]);
    expect(tools["GetPet"]!.description).toBe("Find pet by ID");
  });

  test("noise и hidden не попадают в tools", () => {
    const profile = profileWith({
      A: { usefulness: "core" },
      B: { usefulness: "noise" },
      C: { hidden: true },
    });
    const tools = buildTools([op({ id: "A" }), op({ id: "B" }), op({ id: "C" })], profile);
    expect(Object.keys(tools)).toEqual(["A"]);
  });

  test("write-операция помечена как не-readonly", () => {
    const tools = buildTools([
      op({ id: "AddPet", method: "POST", effect: "create" }),
      op({ id: "GetPet", method: "GET", effect: "read" }),
    ]);
    expect(tools["AddPet"]!.readOnly).toBe(false);
    expect(tools["AddPet"]!.effect).toBe("create");
    expect(tools["GetPet"]!.readOnly).toBe(true);
  });

  test("профиль авторитетен для effect/adminOnly даже на голом дескрипторе", () => {
    const profile = profileWith({
      Del: { method: "DELETE", effect: "delete", adminOnly: true },
    });
    const tools = buildTools([op({ id: "Del", method: "DELETE" })], profile);
    expect(tools["Del"]!.effect).toBe("delete");
    expect(tools["Del"]!.readOnly).toBe(false);
    expect(tools["Del"]!.adminOnly).toBe(true);
  });

  test("id операции __proto__ становится обычным ключом записи", () => {
    const tools = buildTools([op({ id: "__proto__" }), op({ id: "plain" })]);
    expect(Object.keys(tools)).toEqual(["__proto__", "plain"]);
    expect(Object.keys(tools).filter((name) => name === "__proto__").length).toBe(1);
    expect(tools["__proto__"]!.operationId).toBe("__proto__");
    expect(Object.getPrototypeOf(tools)).toBeNull();
  });

  test("унаследованный ключ профиля не подменяет инструмент", () => {
    const profile = profileWith({ Plain: {} });
    const tools = buildTools([op({ id: "toString" })], profile);
    expect(Object.keys(tools)).toEqual(["toString"]);
    expect(tools["toString"]!.description).toBe("GET /thing/toString");
  });
});

describe("parametersJsonSchemaFor", () => {
  test("path/query параметры попадают в params, header — нет", () => {
    const schema = parametersJsonSchemaFor(
      op({
        id: "GetPet",
        parameters: [
          { name: "petId", in: "path", required: true, schema: { type: "integer" } },
          { name: "verbose", in: "query", required: false, schema: { type: "boolean" } },
          { name: "Authorization", in: "header", required: false, schema: { type: "string" } },
        ],
      }),
    );
    const properties = schema["properties"] as Record<string, Record<string, unknown>>;
    const params = properties["params"]!;
    expect(Object.keys(params["properties"] as Record<string, unknown>)).toEqual([
      "petId",
      "verbose",
    ]);
    expect(params["required"]).toEqual(["petId"]);
  });

  test("тело операции становится overrides без required — недостающие поля уходят в FormCard", () => {
    const schema = parametersJsonSchemaFor(
      op({
        id: "AddPet",
        method: "POST",
        effect: "create",
        bodySchema: { required: ["name"], properties: { name: { type: "string" } } },
      }),
    );
    const overrides = (schema["properties"] as Record<string, Record<string, unknown>>)[
      "overrides"
    ]!;
    // Design §6.3: a write call may arrive with required body fields omitted;
    // compose turns those into `userFields` and the UI collects them in a
    // FormCard. Requiring them in the tool schema made the model skip the tool
    // call entirely (live turn t16/4 rendered a FormCard with proposalId "addPet").
    expect(overrides["required"]).toBeUndefined();
    expect(Object.keys(overrides["properties"] as Record<string, unknown>)).toEqual(["name"]);
  });

  test("операция без параметров и тела не несёт пустых required", () => {
    const schema = parametersJsonSchemaFor(op({ id: "Ping" }));
    const properties = schema["properties"] as Record<string, unknown>;
    expect(Object.keys(properties)).toEqual(["from"]);
    expect(schema["required"]).toBeUndefined();
    expect(JSON.stringify(schema)).not.toContain('"required":[]');
  });

  test("контракт ToolArgs объявлен целиком: from/userFields для write, overrides при теле", () => {
    const schema = parametersJsonSchemaFor(
      op({
        id: "AddPet",
        method: "POST",
        effect: "create",
        bodySchema: { required: [], properties: { name: { type: "string" } } },
      }),
    );
    const properties = schema["properties"] as Record<string, unknown>;
    expect(Object.keys(properties).sort()).toEqual(["from", "overrides", "userFields"]);
  });

  test("пустое имя параметра не попадает ни в properties, ни в required", () => {
    const schema = parametersJsonSchemaFor(
      op({
        id: "Broken",
        parameters: [
          { name: "", in: "query", required: true, schema: { type: "string" } },
          { name: "ok", in: "query", required: false, schema: { type: "string" } },
        ],
      }),
    );
    const params = (schema["properties"] as Record<string, Record<string, unknown>>)["params"]!;
    expect(Object.keys(params["properties"] as Record<string, unknown>)).toEqual(["ok"]);
    expect(params["required"]).toBeUndefined();
  });

  test("одно имя в path и query даёт один тип-объединение, path выигрывает", () => {
    const schema = parametersJsonSchemaFor(
      op({
        id: "GetThing",
        parameters: [
          { name: "id", in: "query", required: false, schema: { type: "string" } },
          { name: "id", in: "path", required: true, schema: { type: "integer" } },
        ],
      }),
    );
    const params = (schema["properties"] as Record<string, Record<string, unknown>>)["params"]!;
    expect(Object.keys(params["properties"] as Record<string, unknown>)).toEqual(["id"]);
    expect((params["properties"] as Record<string, Record<string, unknown>>)["id"]).toEqual({
      type: ["integer", "string"],
    });
    expect(params["required"]).toEqual(["id"]);
  });
});

describe("buildTools against the real petstore target", () => {
  const root = workspaceRoot();
  const specText = readSpecText(join(root, "specs", "petstore.yaml"));
  const profileText = readFileSync(join(root, "profiles", "petstore.json"), "utf8");
  const profile = ApiProfileSchema.parse(JSON.parse(profileText));
  const operations = parseOperations(specText);
  const { business } = classifyOperations(operations, profile, { methods: ["GET", "POST", "PUT", "DELETE"], paths: ["*"] });
  const tools = buildTools(business, profile);
  const names = Object.keys(tools);

  test("каждая бизнес-операция получает инструмент", () => {
    expect(names.length).toBe(business.length);
    expect(names.length).toBe(19);
  });

  test("имена валидны, уникальны и не длиннее 64", () => {
    expect(names.every((name) => /^[a-zA-Z0-9_-]{1,64}$/.test(name))).toBe(true);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name.length).toBeLessThanOrEqual(64);
  });

  test("описания пришли из профиля (NOT: присутствует там, где профиль его задал)", () => {
    const withNot = Object.values(tools).filter((tool) => tool.description.includes("NOT:"));
    expect(withNot.length).toBeGreaterThan(0);
    expect(tools["addPet"]!.description).toContain("NOT:");
  });

  test("системные и игнорируемые операции не попали в tools", () => {
    expect(names).not.toContain("healthcheck");
    expect(tools["openapiJson"]).toBeUndefined();
  });

  test("write-операции помечены", () => {
    expect(tools["addPet"]!.readOnly).toBe(false);
    expect(tools["deletePet"]!.effect).toBe("delete");
    expect(tools["findPetsByStatus"]!.readOnly).toBe(true);
  });

  test("buildTools идемпотентен: голые ops с профилем равны классифицированным", () => {
    const fromBare = buildTools(operations, profile);
    expect(Object.keys(fromBare)).toEqual(names);
    for (const name of names) {
      expect(fromBare[name]).toEqual(tools[name]!);
    }
  });
});
