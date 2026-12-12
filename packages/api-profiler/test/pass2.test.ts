import { describe, expect, test } from "bun:test";
import type { Llm } from "../src/llm";
import type { OperationInput } from "../src/parse-spec";
import {
  PASS2_CHUNK_SIZE,
  PASS2_NOT_LIMIT,
  PASS2_WHEN_LIMIT,
  pass2,
  truncateSmart,
} from "../src/pass2-discriminate";

const op = (id: string, method = "GET", path = `/${id}`): OperationInput => ({
  id,
  method,
  path,
  summary: "",
  description: "",
  parameters: [],
});

const partial = {
  SearchAllChannels: { usefulness: "core" as const, effect: "read" as const, adminOnly: false },
  DeleteChannel: { usefulness: "core" as const, effect: "delete" as const, adminOnly: false },
};

const fake: Llm = {
  async completeJson<T>() {
    return {
      ops: [
        { id: "SearchAllChannels", when: "Искать каналы по имени", not: "НЕ удаляет канал; удаление — DeleteChannel" },
        { id: "DeleteChannel", when: "Удалить канал навсегда", not: "НЕ поиск; SearchAllChannels ищет" },
      ],
    } as T;
  },
};

describe("pass2", () => {
  test("pass2 заполняет when и not, покрывая все id", async () => {
    const out = await pass2(
      { SearchAllChannels: partial.SearchAllChannels, DeleteChannel: partial.DeleteChannel },
      fake,
    );
    expect(out.DeleteChannel!.not).toContain("SearchAllChannels");
    expect(Object.keys(out).sort()).toEqual(["DeleteChannel", "SearchAllChannels"]);
    expect(out.SearchAllChannels!.when).toBe("Искать каналы по имени");
  });

  test("переданная спека попадает в промпт: method, path, описание", async () => {
    let userPrompt = "";
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        userPrompt = user;
        return {
          ops: [
            { id: "SearchAllChannels", when: "Искать каналы", not: "" },
            { id: "DeleteChannel", when: "Удалить канал", not: "" },
          ],
        } as T;
      },
    };
    const ops: OperationInput[] = [
      { ...op("SearchAllChannels", "GET", "/channels/search"), summary: "Search", description: "by name" },
      { ...op("DeleteChannel", "DELETE", "/channels/{id}"), summary: "Delete", description: "forever" },
    ];
    await pass2(partial, llm, ops);
    expect(userPrompt).toContain('"method": "DELETE"');
    expect(userPrompt).toContain('"path": "/channels/search"');
    expect(userPrompt).toContain("Search — by name");
  });

  test("66 операций идут двумя чанками по 60 и 6", async () => {
    const ids = Array.from({ length: 66 }, (_, index) => `Op${index}`);
    const many = Object.fromEntries(
      ids.map((id) => [id, { usefulness: "core" as const, effect: "read" as const }]),
    );
    const batchSizes: number[] = [];
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        const received = JSON.parse(user.slice(user.indexOf("["), user.lastIndexOf("]") + 1)) as Array<{
          id: string;
        }>;
        batchSizes.push(received.length);
        return {
          ops: received.map((entry) => ({ id: entry.id, when: `when ${entry.id}`, not: "" })),
        } as T;
      },
    };
    const out = await pass2(many, llm);
    expect(PASS2_CHUNK_SIZE).toBe(60);
    expect(batchSizes).toEqual([60, 6]);
    expect(Object.keys(out)).toHaveLength(66);
  });

  test("пропуск id — один повтор с указанием id, затем успех", async () => {
    let attempt = 0;
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        attempt += 1;
        if (attempt === 2) expect(user).toContain("не покрыт id: DeleteChannel");
        const ids = attempt === 1 ? ["SearchAllChannels"] : ["SearchAllChannels", "DeleteChannel"];
        return { ops: ids.map((id) => ({ id, when: `when ${id}`, not: "" })) } as T;
      },
    };
    const out = await pass2(partial, llm);
    expect(attempt).toBe(2);
    expect(Object.keys(out)).toHaveLength(2);
  });

  test("пропуск после повтора — ошибка со списком missing", async () => {
    let attempt = 0;
    const llm: Llm = {
      async completeJson<T>() {
        attempt += 1;
        return { ops: [{ id: "SearchAllChannels", when: "x", not: "" }] } as T;
      },
    };
    await expect(pass2(partial, llm)).rejects.toThrow(/missing: DeleteChannel/);
    expect(attempt).toBe(2);
  });

  test("выдуманный id отвергается с перечнем invented", async () => {
    const llm: Llm = {
      async completeJson<T>() {
        return {
          ops: [
            { id: "SearchAllChannels", when: "x", not: "" },
            { id: "DeleteChannel", when: "y", not: "" },
            { id: "Ghost", when: "z", not: "" },
          ],
        } as T;
      },
    };
    await expect(pass2(partial, llm)).rejects.toThrow(/invented: Ghost/);
  });

  test("manual/hidden от модели отвергаются, а не проникают в результат", async () => {
    let attempt = 0;
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        attempt += 1;
        if (attempt === 2) expect(user).toContain("manual");
        return {
          ops: [
            { id: "SearchAllChannels", when: "x", not: "", manual: true },
            { id: "DeleteChannel", when: "y", not: "" },
          ],
        } as T;
      },
    };
    await expect(pass2(partial, llm)).rejects.toThrow(/does not match the schema twice/);
    expect(attempt).toBe(2);
  });

  test("лишнее поле в ответе ломает схему и уходит на повтор", async () => {
    let attempt = 0;
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        attempt += 1;
        if (attempt === 2) expect(user).toContain("id");
        return {
          ops: [
            { id: "SearchAllChannels", when: "x", not: "", notes: "extra" },
            { id: "DeleteChannel", when: "y", not: "" },
          ],
        } as T;
      },
    };
    await expect(pass2(partial, llm)).rejects.toThrow(/does not match the schema twice/);
    expect(attempt).toBe(2);
  });

  test("слишком длинный when сокращается вторым вызовом, а не обрезается молча", async () => {
    const calls: string[] = [];
    const long = "очень длинное намерение ".repeat(12).trim();
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        calls.push(user);
        if (calls.length === 1) {
          return {
            ops: [
              { id: "SearchAllChannels", when: long, not: "" },
              { id: "DeleteChannel", when: "Удалить канал", not: "" },
            ],
          } as T;
        }
        return {
          ops: [
            { id: "SearchAllChannels", when: "Искать каналы по имени", not: "" },
            { id: "DeleteChannel", when: "Удалить канал", not: "" },
          ],
        } as T;
      },
    };
    const out = await pass2(partial, llm);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("Сократи");
    expect(out.SearchAllChannels!.when).toBe("Искать каналы по имени");
    expect(out.SearchAllChannels!.when.length).toBeLessThanOrEqual(PASS2_WHEN_LIMIT);
    expect(out.SearchAllChannels!.notes).toBeUndefined();
  });

  test("сокращение не помогло — жёсткая обрезка по границе слова плюс notes", async () => {
    const long = Array.from({ length: 30 }, (_, index) => `слово${index}`).join(" ");
    let calls = 0;
    const llm: Llm = {
      async completeJson<T>() {
        calls += 1;
        return {
          ops: [
            { id: "SearchAllChannels", when: long, not: "a".repeat(200) },
            { id: "DeleteChannel", when: "Удалить канал", not: "" },
          ],
        } as T;
      },
    };
    const out = await pass2(partial, llm);
    expect(calls).toBe(2);
    const entry = out.SearchAllChannels!;
    expect(entry.when.length).toBeLessThanOrEqual(PASS2_WHEN_LIMIT);
    expect(entry.not.length).toBeLessThanOrEqual(PASS2_NOT_LIMIT);
    expect(entry.when.endsWith("…")).toBe(true);
    expect(entry.notes).toContain("when auto-truncated");
    expect(entry.notes).toContain("not auto-truncated");
  });

  test("truncateSmart режет по границе слова, а не посреди слова", () => {
    const text = "раз два три четыре пять шесть семь восемь девять десять";
    const cut = truncateSmart(text, 20);
    expect(cut.length).toBeLessThanOrEqual(20);
    expect(cut.endsWith("…")).toBe(true);
    expect(text.startsWith(cut.slice(0, -1).trimEnd())).toBe(true);
    expect(truncateSmart("коротко", 50)).toBe("коротко");
  });

  test("спек-ids и профиль расходятся — ошибка до вызова модели", async () => {
    let called = false;
    const llm: Llm = {
      async completeJson<T>() {
        called = true;
        return { ops: [] } as T;
      },
    };
    await expect(pass2(partial, llm, [op("SearchAllChannels")])).rejects.toThrow(
      /not in spec: DeleteChannel/,
    );
    expect(called).toBe(false);
  });

  test("пустой профиль — ошибка, а не пустой результат", async () => {
    await expect(pass2({}, fake)).rejects.toThrow(/no operations/);
  });

  test("сокращение только when оставляет not нетронутым", async () => {
    const longWhen = "очень длинное намерение ".repeat(12).trim();
    const calls: string[] = [];
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        calls.push(user);
        if (calls.length === 1) {
          return {
            ops: [
              { id: "SearchAllChannels", when: longWhen, not: "НЕ удаляет; DeleteChannel" },
              { id: "DeleteChannel", when: "Удалить канал", not: "" },
            ],
          } as T;
        }
        return {
          ops: [
            { id: "SearchAllChannels", when: "Искать каналы", not: "" },
            { id: "DeleteChannel", when: "Удалить канал", not: "" },
          ],
        } as T;
      },
    };
    const out = await pass2(partial, llm);
    expect(out.SearchAllChannels!.when).toBe("Искать каналы");
    expect(out.SearchAllChannels!.not).toBe("НЕ удаляет; DeleteChannel");
    expect(out.SearchAllChannels!.notes).toBeUndefined();
  });

  test("сокращение вернуло пустой not — исходный not сохранён, записана заметка", async () => {
    const longNot = "очень длинное пояснение ".repeat(10).trim();
    const calls: string[] = [];
    const llm: Llm = {
      async completeJson<T>(_system: string, user: string) {
        calls.push(user);
        if (calls.length === 1) {
          return {
            ops: [
              { id: "SearchAllChannels", when: "Искать каналы", not: longNot },
              { id: "DeleteChannel", when: "Удалить канал", not: "" },
            ],
          } as T;
        }
        return {
          ops: [
            { id: "SearchAllChannels", when: "Искать каналы", not: "" },
            { id: "DeleteChannel", when: "Удалить канал", not: "" },
          ],
        } as T;
      },
    };
    const out = await pass2(partial, llm);
    const entry = out.SearchAllChannels!;
    expect(entry.not.length).toBeGreaterThan(0);
    expect(entry.not.length).toBeLessThanOrEqual(PASS2_NOT_LIMIT);
    expect(entry.not.startsWith("очень длинное")).toBe(true);
    expect(entry.notes).toContain("not auto-truncated");
  });

  test("пробелы в when/not нормализуются в один пробел", async () => {
    const llm: Llm = {
      async completeJson<T>() {
        return {
          ops: [
            { id: "SearchAllChannels", when: "Искать   каналы\n по имени", not: "" },
            { id: "DeleteChannel", when: "Удалить канал", not: "" },
          ],
        } as T;
      },
    };
    const out = await pass2(partial, llm);
    expect(out.SearchAllChannels!.when).toBe("Искать каналы по имени");
  });
});
