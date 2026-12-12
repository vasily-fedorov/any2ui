import { describe, expect, test } from "bun:test";
import { parseSpec } from "../src/parse-spec";

const spec = `
openapi: 3.0.4
info: { title: Petstore, version: "1.0" }
servers: [{ url: "http://localhost:8080/api/v3" }]
paths:
  /pet/{petId}:
    get:
      operationId: GetPet
      summary: Find pet by ID
      parameters:
        - { name: petId, in: path, required: true, schema: { type: integer, format: int64 } }
      responses: { "200": { description: ok } }
  /pet:
    post:
      operationId: CreatePet
      summary: Add a new pet
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [name]
              properties:
                name: { type: string }
                status: { type: string }
      responses: { "200": { description: ok } }
`;

describe("parseSpec", () => {
  test("достаёт операции с параметрами и телом", () => {
    const { operations } = parseSpec(spec);
    expect(operations.map((o) => o.id).sort()).toEqual(["CreatePet", "GetPet"]);

    const get = operations.find((o) => o.id === "GetPet")!;
    expect(get.method).toBe("GET");
    expect(get.path).toBe("/pet/{petId}");
    expect(get.parameters.map((p) => p.name)).toEqual(["petId"]);
    expect(get.parameters[0]!.required).toBe(true);

    const post = operations.find((o) => o.id === "CreatePet")!;
    expect(post.bodySchema?.required).toEqual(["name"]);
    expect(Object.keys(post.bodySchema?.properties ?? {}).sort()).toEqual(["name", "status"]);
  });

  test("хеш стабилен для эквивалентных спек", () => {
    expect(parseSpec(spec).specHash).toBe(parseSpec(spec).specHash);
  });

  test("operationId отсутствует — синтезируется из метода и пути", () => {
    const noId = spec.replace("      operationId: GetPet\n", "");
    const { operations } = parseSpec(noId);
    expect(operations.some((o) => o.id === "get_pet_petid")).toBe(true);
  });
});

describe("parseSpec: тело документа", () => {
  test("читает ключевые поля info и servers", () => {
    const { spec: doc, specHash } = parseSpec(spec);
    expect(doc.info.title).toBe("Petstore");
    expect(doc.openapi).toBe("3.0.4");
    expect(doc.servers[0]?.url).toBe("http://localhost:8080/api/v3");
    expect(specHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("baseUrl переопределяет первый сервер", () => {
    const { spec: doc } = parseSpec(spec, "https://example.test/api");
    expect(doc.servers[0]?.url).toBe("https://example.test/api");
  });

  test("JSON-вход парсится так же, как YAML", () => {
    const json = JSON.stringify({
      openapi: "3.0.4",
      info: { title: "Petstore", version: "1.0" },
      servers: [{ url: "http://localhost:8080/api/v3" }],
      paths: {
        "/pet/{petId}": {
          get: {
            operationId: "GetPet",
            summary: "Find pet by ID",
            parameters: [
              { name: "petId", in: "path", required: true, schema: { type: "integer" } },
            ],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    });
    expect(parseSpec(json).operations.map((o) => o.id)).toEqual(["GetPet"]);
  });

  test("невалидный документ называет проблему", () => {
    expect(() => parseSpec("")).toThrow(/empty/);
    expect(() => parseSpec("{ not json")).toThrow(/not valid JSON/);
    expect(() => parseSpec("info: {title: x}")).toThrow(/openapi/);
  });
});

describe("parseSpec: $ref", () => {
  const withRefs = `
openapi: 3.0.4
info: { title: Refstore, version: "1.0" }
servers: [{ url: "http://localhost:9" }]
components:
  schemas:
    Pet:
      type: object
      required: [name]
      properties:
        name: { type: string }
        owner: { $ref: "#/components/schemas/Owner" }
    Owner:
      type: object
      properties:
        id: { type: integer }
  parameters:
    PetId:
      name: petId
      in: path
      required: true
      schema: { type: integer }
paths:
  /pet/{petId}:
    parameters:
      - $ref: "#/components/parameters/PetId"
    put:
      operationId: ReplacePet
      requestBody:
        content:
          application/json:
            schema: { $ref: "#/components/schemas/Pet" }
      responses: { "200": { description: ok } }
`;

  test("разрешает локальные $ref в параметрах и схеме тела", () => {
    const { operations } = parseSpec(withRefs);
    const op = operations.find((o) => o.id === "ReplacePet")!;
    expect(op.parameters.map((p) => p.name)).toEqual(["petId"]);
    expect(op.parameters[0]!.required).toBe(true);
    expect(op.bodySchema?.required).toEqual(["name"]);
    expect(Object.keys(op.bodySchema?.properties ?? {}).sort()).toEqual(["name", "owner"]);
    // The nested $ref is resolved in place, not left as a pointer.
    const owner = op.bodySchema?.properties["owner"] as { properties?: Record<string, unknown> };
    expect(Object.keys(owner.properties ?? {})).toEqual(["id"]);
  });

  test("рекурсивный $ref не зацикливается", () => {
    const recursive = `
openapi: 3.0.4
info: { title: Rec, version: "1.0" }
servers: [{ url: "http://localhost:9" }]
components:
  schemas:
    Node:
      type: object
      properties:
        child: { $ref: "#/components/schemas/Node" }
paths:
  /node:
    post:
      operationId: MakeNode
      requestBody:
        content:
          application/json:
            schema: { $ref: "#/components/schemas/Node" }
      responses: { "200": { description: ok } }
`;
    const op = parseSpec(recursive).operations[0]!;
    expect(JSON.stringify(op.bodySchema)).toContain("$circularRef");
  });

  test("внешний $ref — ошибка с путём", () => {
    const external = `
openapi: 3.0.4
info: { title: Ext, version: "1.0" }
paths:
  /x:
    get:
      operationId: GetX
      parameters:
        - $ref: "other.yaml#/components/parameters/X"
      responses: { "200": { description: ok } }
`;
    expect(() => parseSpec(external)).toThrow(/external \$ref is not supported: other\.yaml/);
  });
});

describe("parseSpec: идентификаторы", () => {
  const make = (ids: string[]): string => `
openapi: 3.0.4
info: { title: Ids, version: "1.0" }
paths:
${ids
  .map(
    (id, index) => `  /p${index}:
    get:
      operationId: ${JSON.stringify(id)}
      responses: { "200": { description: ok } }`,
  )
  .join("\n")}
`;

  test("недопустимые символы заменяются", () => {
    const { operations } = parseSpec(make(["get pet by id!", "ok_id"]));
    expect(operations.map((o) => o.id)).toEqual(["get_pet_by_id", "ok_id"]);
  });

  test("длинный id обрезается до 64 символов", () => {
    const long = "a".repeat(80);
    const { operations } = parseSpec(make([long]));
    expect(operations[0]!.id.length).toBe(64);
  });

  test("коллизия разрешается суффиксом метода", () => {
    const doc = `
openapi: 3.0.4
info: { title: Dup, version: "1.0" }
paths:
  /a:
    get:
      operationId: Same
      responses: { "200": { description: ok } }
  /b:
    get:
      operationId: Same
      responses: { "200": { description: ok } }
`;
    expect(parseSpec(doc).operations.map((o) => o.id)).toEqual(["Same", "Same_GET"]);
  });
});

describe("parseSpec: описание", () => {
  test("описание обрезается до 300 символов", () => {
    const doc = `
openapi: 3.0.4
info: { title: Desc, version: "1.0" }
paths:
  /d:
    get:
      operationId: GetD
      description: "${"word ".repeat(200)}"
      responses: { "200": { description: ok } }
`;
    const op = parseSpec(doc).operations[0]!;
    expect(op.description.length).toBeLessThanOrEqual(300);
    expect(op.description.endsWith("…")).toBe(true);
  });
});
