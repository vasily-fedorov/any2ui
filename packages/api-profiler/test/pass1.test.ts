import { describe, expect, test } from "bun:test";
import { chunk } from "../src/chunk";
import type { Llm } from "../src/llm";
import type { OperationInput } from "../src/parse-spec";
import {
  PASS1_CHUNK_SIZE,
  PASS1_NOTES_LIMIT,
  PASS1_SYSTEM_PROMPT,
  pass1,
} from "../src/pass1-cartography";

const op = (id: string, method = "GET"): OperationInput => ({
  id,
  method,
  path: `/${id}`,
  summary: "",
  description: "",
  parameters: [],
});

const ops: OperationInput[] = [op("GetPet"), op("CreatePet", "POST")];

const fakeLlm: Llm = {
  async completeJson<T>() {
    return {
      groups: [{ id: "pets", title: "Питомцы", purpose: "CRUD", operationIds: ["GetPet", "CreatePet"] }],
      operations: [
        {
          id: "GetPet",
          usefulness: "core",
          effect: "read",
          adminOnly: false,
          requires: [],
          aliases: ["питомец"],
          intents: ["покажи питомца"],
          notes: "",
        },
        {
          id: "CreatePet",
          usefulness: "core",
          effect: "create",
          adminOnly: false,
          requires: [],
          aliases: ["добавить"],
          intents: ["добавь питомца"],
          notes: "",
        },
      ],
    } as T;
  },
};

describe("pass1", () => {
  test("pass1 собирает покрытие 100%", async () => {
    const res = await pass1(ops, fakeLlm);
    expect(Object.keys(res.operations).sort()).toEqual(["CreatePet", "GetPet"]);
    expect(res.groups[0]!.operationIds.length).toBe(2);
  });

  test("результат валидируется схемой: usefulness/effect проверены", async () => {
    const res = await pass1(ops, fakeLlm);
    expect(res.operations["GetPet"]!.usefulness).toBe("core");
    expect(res.operations["CreatePet"]!.effect).toBe("create");
    expect(res.operations["GetPet"]!.adminOnly).toBe(false);
    expect(res.operations["CreatePet"]!.intents).toEqual(["добавь питомца"]);
  });

  test("pass1 не выставляет when/not — это проход 2", async () => {
    const res = await pass1(ops, fakeLlm);
    for (const operation of Object.values(res.operations)) {
      expect(operation).not.toHaveProperty("when");
      expect(operation).not.toHaveProperty("not");
    }
  });

  test("промпт требует покрытия и запрещает when/not", () => {
    expect(PASS1_SYSTEM_PROMPT).toContain("ровно один раз");
    expect(PASS1_SYSTEM_PROMPT).toContain("when и not НЕ заполняй");
    expect(PASS1_SYSTEM_PROMPT).toContain("noise");
  });
});

describe("pass1: чанки и пост-обработка", () => {
  test("чанк 60: 61 операция идёт двумя вызовами и собирается без потерь", async () => {
    const many = Array.from({ length: 61 }, (_, index) => op(`Op${index}`));
    const calls: string[][] = [];
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        const received = JSON.parse(user.slice(user.indexOf("["), user.lastIndexOf("]") + 1)) as Array<{
          id: string;
        }>;
        calls.push(received.map((entry) => entry.id));
        return {
          groups: [
            { id: "all", title: "Все", purpose: "", operationIds: received.map((e) => e.id) },
          ],
          operations: received.map((entry, index) => ({
            id: entry.id,
            usefulness: index === 0 ? "core" : "rare",
            effect: "read",
            adminOnly: false,
            requires: [],
            aliases: [],
            intents: [],
          })),
        } as T;
      },
    };

    const res = await pass1(many, llm);
    expect(PASS1_CHUNK_SIZE).toBe(60);
    expect(calls.map((batch) => batch.length)).toEqual([60, 1]);
    expect(Object.keys(res.operations)).toHaveLength(61);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0]!.operationIds).toHaveLength(61);
  });

  test("одинаковый group id в разных чанках сливается, а не дублируется", async () => {
    const many = Array.from({ length: 61 }, (_, index) => op(`Op${index}`));
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        const received = JSON.parse(user.slice(user.indexOf("["), user.lastIndexOf("]") + 1)) as Array<{
          id: string;
        }>;
        return {
          groups: [
            { id: "pets", title: "Питомцы", purpose: "", operationIds: received.map((e) => e.id) },
          ],
          operations: received.map((entry) => ({
            id: entry.id,
            usefulness: "core",
            effect: "read",
            adminOnly: false,
            requires: [],
            aliases: [],
            intents: [],
          })),
        } as T;
      },
    };

    const res = await pass1(many, llm);
    expect(res.groups.map((group) => group.id)).toEqual(["pets"]);
    expect(res.groups[0]!.operationIds).toHaveLength(61);
  });

  test("пропуск операции — один повтор чанка, затем успех", async () => {
    let attempt = 0;
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        attempt += 1;
        const repaired = user.includes("не покрыт id: CreatePet");
        const ids = repaired ? ["GetPet", "CreatePet"] : ["GetPet"];
        if (repaired) expect(user).toContain("CreatePet");
        return {
          groups: [{ id: "pets", title: "Питомцы", purpose: "", operationIds: ids }],
          operations: ids.map((id) => ({
            id,
            usefulness: "core",
            effect: "read",
            adminOnly: false,
            requires: [],
            aliases: [],
            intents: [],
          })),
        } as T;
      },
    };

    const res = await pass1(ops, llm);
    expect(attempt).toBe(2);
    expect(Object.keys(res.operations).sort()).toEqual(["CreatePet", "GetPet"]);
  });

  test("пропуск после повтора — ошибка со списком id", async () => {
    let attempt = 0;
    const llm: Llm = {
      async completeJson<T>() {
        attempt += 1;
        return {
          groups: [{ id: "pets", title: "Питомцы", purpose: "", operationIds: ["GetPet"] }],
          operations: [
            {
              id: "GetPet",
              usefulness: "core",
              effect: "read",
              adminOnly: false,
              requires: [],
              aliases: [],
              intents: [],
            },
          ],
        } as T;
      },
    };

    await expect(pass1(ops, llm)).rejects.toThrow(/missing: CreatePet/);
    expect(attempt).toBe(2);
  });

  test("выдуманный id отвергается, а не попадает в результат", async () => {
    const llm: Llm = {
      async completeJson<T>() {
        return {
          groups: [
            { id: "pets", title: "Питомцы", purpose: "", operationIds: ["GetPet", "CreatePet", "Ghost"] },
          ],
          operations: ["GetPet", "CreatePet", "Ghost"].map((id) => ({
            id,
            usefulness: "core",
            effect: "read",
            adminOnly: false,
            requires: [],
            aliases: [],
            intents: [],
          })),
        } as T;
      },
    };

    await expect(pass1(ops, llm)).rejects.toThrow(/invented: Ghost/);
  });

  test("невалидный payload (плохой effect) — повтор, затем ошибка схемы", async () => {
    let attempt = 0;
    const llm: Llm = {
      async completeJson<T>() {
        attempt += 1;
        return {
          groups: [{ id: "pets", title: "Питомцы", purpose: "", operationIds: ["GetPet", "CreatePet"] }],
          operations: ["GetPet", "CreatePet"].map((id) => ({
            id,
            usefulness: "core",
            effect: "read-write",
            adminOnly: false,
            requires: [],
            aliases: [],
            intents: [],
          })),
        } as T;
      },
    };

    await expect(pass1(ops, llm)).rejects.toThrow(/does not match the schema twice/);
    expect(attempt).toBe(2);
  });

  test("операция в двух группах — ошибка покрытия", async () => {
    const llm: Llm = {
      async completeJson<T>() {
        return {
          groups: [
            { id: "a", title: "A", purpose: "", operationIds: ["GetPet", "CreatePet"] },
            { id: "b", title: "B", purpose: "", operationIds: ["GetPet"] },
          ],
          operations: ["GetPet", "CreatePet"].map((id) => ({
            id,
            usefulness: "core",
            effect: "read",
            adminOnly: false,
            requires: [],
            aliases: [],
            intents: [],
          })),
        } as T;
      },
    };

    await expect(pass1(ops, llm)).rejects.toThrow(/более чем в одной группе: GetPet/);
  });

  test("notes: null нормализуется в отсутствие поля, а не в ошибку", async () => {
    const llm: Llm = {
      async completeJson<T>() {
        return {
          groups: [{ id: "pets", title: "Питомцы", purpose: "", operationIds: ["GetPet", "CreatePet"] }],
          operations: [
            {
              id: "GetPet",
              usefulness: "core",
              effect: "read",
              adminOnly: false,
              requires: [],
              aliases: [],
              intents: [],
              notes: null,
            },
            {
              id: "CreatePet",
              usefulness: "core",
              effect: "create",
              adminOnly: false,
              requires: [],
              aliases: [],
              intents: [],
              notes: "Требует name",
            },
          ],
        } as T;
      },
    };

    const res = await pass1(ops, llm);
    expect(res.operations["GetPet"]).not.toHaveProperty("notes");
    expect(res.operations["CreatePet"]!.notes).toBe("Требует name");
  });

  test("группа без operationIds — повтор с указанием структуры", async () => {
    let attempt = 0;
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        attempt += 1;
        const groups =
          attempt === 1
            ? [{ id: "pets", title: "Питомцы", purpose: "" }]
            : [{ id: "pets", title: "Питомцы", purpose: "", operationIds: ["GetPet", "CreatePet"] }];
        if (attempt === 2) expect(user).toContain("groups.0.operationIds");
        return {
          groups,
          operations: ["GetPet", "CreatePet"].map((id) => ({
            id,
            usefulness: "core",
            effect: "read",
            adminOnly: false,
            requires: [],
            aliases: [],
            intents: [],
          })),
        } as T;
      },
    };

    const res = await pass1(ops, llm);
    expect(attempt).toBe(2);
    expect(res.groups[0]!.operationIds).toHaveLength(2);
  });

  test("manual/hidden от модели отвергаются, а не проникают в operations", async () => {
    let attempt = 0;
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        attempt += 1;
        if (attempt === 2) expect(user).toContain("manual");
        return {
          groups: [{ id: "pets", title: "Питомцы", purpose: "", operationIds: ["GetPet", "CreatePet"] }],
          operations: ["GetPet", "CreatePet"].map((id) => ({
            id,
            usefulness: "core",
            effect: "read",
            adminOnly: false,
            requires: [],
            aliases: [],
            intents: [],
            manual: true,
            hidden: true,
          })),
        } as T;
      },
    };

    await expect(pass1(ops, llm)).rejects.toThrow(/does not match the schema twice/);
    expect(attempt).toBe(2);
  });

  test("payload без aliases падает по схеме и идёт на повтор", async () => {
    let attempt = 0;
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        attempt += 1;
        if (attempt === 2) expect(user).toContain("aliases");
        return {
          groups: [{ id: "pets", title: "Питомцы", purpose: "", operationIds: ["GetPet", "CreatePet"] }],
          operations: ["GetPet", "CreatePet"].map((id) => ({
            id,
            usefulness: "core",
            effect: "read",
            adminOnly: false,
            requires: [],
            intents: [],
          })),
        } as T;
      },
    };

    await expect(pass1(ops, llm)).rejects.toThrow(/does not match the schema twice/);
    expect(attempt).toBe(2);
  });

  test("валидный payload проходит и не несёт ключей manual/hidden", async () => {
    const res = await pass1(ops, fakeLlm);
    for (const operation of Object.values(res.operations)) {
      expect(operation).not.toHaveProperty("manual");
      expect(operation).not.toHaveProperty("hidden");
    }
  });

  test("notes длиннее 120 символов обрезается, а не принимается молча", async () => {    const long = "x".repeat(300);
    const llm: Llm = {
      async completeJson<T>() {
        return {
          groups: [{ id: "pets", title: "Питомцы", purpose: "", operationIds: ["GetPet", "CreatePet"] }],
          operations: ["GetPet", "CreatePet"].map((id) => ({
            id,
            usefulness: "core",
            effect: "read",
            adminOnly: false,
            requires: [],
            aliases: [],
            intents: [],
            notes: long,
          })),
        } as T;
      },
    };

    const res = await pass1(ops, llm);
    for (const operation of Object.values(res.operations)) {
      expect(operation.notes!.length).toBeLessThanOrEqual(120);
      expect(operation.notes!.endsWith("…")).toBe(true);
    }
  });

  test("промпт и схема согласны про лимит notes (120)", () => {
    expect(PASS1_SYSTEM_PROMPT).toContain("≤120");
    expect(PASS1_NOTES_LIMIT).toBe(120);
  });

  test("body: null в промпте означает отсутствие JSON-тела", () => {
    expect(PASS1_SYSTEM_PROMPT).toContain("body: null");
  });

  test("пустой вход — явная ошибка", async () => {
    await expect(pass1([], fakeLlm)).rejects.toThrow(/no operations/);
  });
});

describe("chunk", () => {
  test("режет по размеру и не теряет хвост", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 3)).toEqual([]);
    expect(chunk([1], 3)).toEqual([[1]]);
  });

  test("некорректный размер — ошибка", () => {
    expect(() => chunk([1], 0)).toThrow(/positive integer/);
    expect(() => chunk([1], 1.5)).toThrow(/positive integer/);
  });
});
