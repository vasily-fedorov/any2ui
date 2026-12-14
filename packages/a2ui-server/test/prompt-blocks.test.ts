import { describe, expect, test } from "bun:test";
import type { ProcessSpec } from "@a2ui/shared-protocol";
import type { ResultDigest } from "../src/dataset/types";
import {
  API_ANALYSIS_UNAVAILABLE,
  NO_PROCESSES_NOTICE,
  NO_TOOLS_NOTICE,
  buildPrompt,
  groupMapFromProfile,
  renderTurnBlock,
} from "../src/prompt/blocks";
import { stableStringify } from "../src/prompt/serialize";
import type { ToolDefinition } from "../src/tools/build";

function tool(name: string): ToolDefinition {
  return {
    name,
    description: `does ${name}`,
    parametersJsonSchema: { type: "object", properties: {} },
    operationId: name,
    method: "GET",
    path: `/${name}`,
    effect: "read",
    readOnly: true,
    adminOnly: false,
  };
}

const toolA = tool("findPetsByStatus");
const toolB = tool("getPetById");

const process: ProcessSpec = {
  id: "return-pet",
  title: "Return a pet",
  steps: [
    { title: "Find the pet", doneWhen: { operationId: "getPetById" } },
    { title: "Delete it", doneWhen: { operationId: "deletePet", resultPredicate: "status=200" } },
  ],
  rules: ["delete only after confirmation"],
  toolAffinity: ["getPetById", "deletePet"],
  warnings: [],
};

const baseInput = {
  catalogSummary: "Components: Column, Text, DataTable.",
  tools: [toolA],
  groupMap: "- Pets: findPetsByStatus, getPetById",
  processes: [process],
  goal: "find lost pets",
  facts: "user prefers tables",
  digests: [] as ResultDigest[],
  hint: null as string | null,
};

const digest: ResultDigest = {
  ref: "pets:1",
  operationId: "findPetsByStatus",
  count: 5,
  fields: ["id", "name"],
  sample: [{ id: 1, name: "doggie" }],
  truncated: false,
};

describe("stableStringify", () => {
  test("не зависит от порядка ключей", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(
      stableStringify({ a: { c: 3, d: 2 }, b: 1 }),
    );
  });

  test("undefined не сериализуется и не рождает пустых строк", () => {
    expect(stableStringify({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  test("вложенный undefined не оставляет ключ", () => {
    expect(stableStringify({ a: { b: undefined, c: null } })).toBe('{"a":{"c":null}}');
  });

  test("порядок массива сохраняется", () => {
    expect(stableStringify([2, 1])).toBe("[2,1]");
    expect(stableStringify([2, 1])).not.toBe(stableStringify([1, 2]));
  });

  test("undefined внутри массива становится null, не исчезает", () => {
    expect(stableStringify([1, undefined, 3])).toBe("[1,null,3]");
  });

  test("перестановка ключей глубже одного уровня даёт один и тот же текст", () => {
    const left = { z: [{ b: 1, a: 2 }], a: { y: 1, x: 2 } };
    const right = { a: { x: 2, y: 1 }, z: [{ a: 2, b: 1 }] };
    expect(stableStringify(left)).toBe(stableStringify(right));
  });
});

describe("buildPrompt cache stability", () => {
  test("prefixHash не зависит от волатильных данных хода", () => {
    const a = buildPrompt({ ...baseInput, digests: [], hint: null });
    const b = buildPrompt({ ...baseInput, digests: [digest], hint: "каналы" });

    expect(a.prefixHash).toBe(b.prefixHash);
    expect(a.system).toBe(b.system);
    // Волатильное живёт в блоке D, который уходит отдельным user-сообщением.
    expect(b.system).not.toContain("pets:1");
    expect(b.turn).toContain("pets:1");
    expect(b.turn).toContain("каналы");
    // И блок D идёт после A (в котором CATALOG) в собранном промпте.
    const composed = `${b.system}\n\n${b.turn}`;
    expect(composed.indexOf("pets:1")).toBeGreaterThan(composed.indexOf("CATALOG"));
  });

  test("изменение tools меняет prefixHash", () => {
    const a = buildPrompt({ ...baseInput, tools: [toolA] });
    const b = buildPrompt({ ...baseInput, tools: [toolA, toolB] });
    expect(a.prefixHash).not.toBe(b.prefixHash);
  });

  test("изменение goal меняет system, но не prefixHash", () => {
    const a = buildPrompt({ ...baseInput, goal: "one" });
    const b = buildPrompt({ ...baseInput, goal: "two" });
    expect(a.prefixHash).toBe(b.prefixHash);
    expect(a.system).not.toBe(b.system);
  });

  test("те же данные в другом порядке дают тот же prefixHash", () => {
    const a = buildPrompt({
      ...baseInput,
      tools: [toolA, toolB],
      processes: [process],
    });
    const b = buildPrompt({
      ...baseInput,
      tools: [toolB, toolA],
      processes: [process],
    });
    expect(a.prefixHash).toBe(b.prefixHash);
    expect(a.system).toBe(b.system);
  });

  test("система собрана в порядке A → B → C, блок D в неё не входит", () => {
    const { system } = buildPrompt({ ...baseInput, digests: [digest], hint: "h" });
    const a = system.indexOf("BLOCK A");
    const b = system.indexOf("BLOCK B");
    const c = system.indexOf("BLOCK C");
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
    expect(system).not.toContain("BLOCK D");
    // tools и группы — в B, то есть между B и C.
    expect(system.indexOf(toolA.name)).toBeGreaterThan(b);
    expect(system.indexOf(toolA.name)).toBeLessThan(c);
    expect(system.indexOf("findPetsByStatus, getPetById")).toBeLessThan(c);
  });

  test("без карты групп блок B прямо сообщает об отсутствии анализа", () => {
    const { system } = buildPrompt({ ...baseInput, groupMap: "" });
    expect(system).toContain(API_ANALYSIS_UNAVAILABLE);
  });

  test("с картой групп строка unavailable отсутствует", () => {
    const { system } = buildPrompt({ ...baseInput });
    expect(system).not.toContain(API_ANALYSIS_UNAVAILABLE);
  });

  test("profile без групп (не наш случай) не выдумывает анализ", () => {
    expect(groupMapFromProfile(undefined)).toBe("");
  });

  test("порядок групп в профиле не влияет на текст карты", () => {
    const profile = {
      version: 1 as const,
      targetId: "t",
      specHash: "h",
      promptVersion: "v",
      model: "m",
      generatedAt: "now",
      groups: [
        { id: "users", title: "Users", purpose: "", operationIds: ["getUser"] },
        { id: "pets", title: "Pets", purpose: "", operationIds: ["getPet"] },
      ],
      operations: {},
    };
    const reversed = { ...profile, groups: [...profile.groups].reverse() };
    expect(groupMapFromProfile(profile)).toBe(groupMapFromProfile(reversed));
  });

  test("пустой список инструментов и процессов не оставляет пустых секций", () => {
    const { system } = buildPrompt({ ...baseInput, tools: [], processes: [] });
    expect(system).toContain(NO_TOOLS_NOTICE);
    expect(system).toContain(NO_PROCESSES_NOTICE);
    expect(system).not.toMatch(/\n\n\n/);
  });

  test("смена типа параметра меняет prefixHash, system остаётся тем же", () => {
    const integerTool: ToolDefinition = {
      ...toolA,
      parametersJsonSchema: {
        type: "object",
        properties: { params: { type: "object", properties: { petId: { type: "integer" } } } },
      },
    };
    const stringTool: ToolDefinition = {
      ...integerTool,
      parametersJsonSchema: {
        type: "object",
        properties: { params: { type: "object", properties: { petId: { type: "string" } } } },
      },
    };
    const a = buildPrompt({ ...baseInput, tools: [integerTool] });
    const b = buildPrompt({ ...baseInput, tools: [stringTool] });
    expect(a.system).toBe(b.system);
    expect(a.prefixHash).not.toBe(b.prefixHash);
  });

  test("добавление параметра меняет prefixHash при том же system", () => {
    const oneParam: ToolDefinition = {
      ...toolA,
      parametersJsonSchema: {
        type: "object",
        properties: { params: { type: "object", properties: { petId: { type: "integer" } } } },
      },
    };
    const twoParams: ToolDefinition = {
      ...oneParam,
      parametersJsonSchema: {
        type: "object",
        properties: {
          params: {
            type: "object",
            properties: { petId: { type: "integer" }, status: { type: "string" } },
          },
        },
      },
    };
    const a = buildPrompt({ ...baseInput, tools: [oneParam] });
    const b = buildPrompt({ ...baseInput, tools: [twoParams] });
    expect(a.system).toBe(b.system);
    expect(a.prefixHash).not.toBe(b.prefixHash);
  });

  test("a render-tool description change moves prefixHash and leaves system identical", () => {
    const renderTool = {
      name: "render_layout",
      description: "Component reference:\nDataTable(id,component,columns,rows)",
      parametersJsonSchema: { type: "object", properties: { components: { type: "array" } } },
    };
    const reworded = { ...renderTool, description: "Component reference:\nDataTable(rows,columns)" };
    const reschema = {
      ...renderTool,
      parametersJsonSchema: { type: "object", properties: { components: { type: "object" } } },
    };

    const before = buildPrompt({ ...baseInput, additionalTools: [renderTool] });
    const afterText = buildPrompt({ ...baseInput, additionalTools: [reworded] });
    const afterSchema = buildPrompt({ ...baseInput, additionalTools: [reschema] });

    // The reference lives in the tool block, never in `system`: block A/B bytes
    // must be identical or every turn would miss the provider cache.
    expect(before.system).toBe(afterText.system);
    expect(before.system).toBe(afterSchema.system);
    expect(before.prefixHash).not.toBe(afterText.prefixHash);
    expect(before.prefixHash).not.toBe(afterSchema.prefixHash);
  });

  test("the extra tools are order-independent", () => {
    const one = { name: "render_layout", description: "a", parametersJsonSchema: { type: "object" } };
    const two = { name: "render_view", description: "b", parametersJsonSchema: { type: "object" } };
    const ordered = buildPrompt({ ...baseInput, additionalTools: [one, two] });
    const reversed = buildPrompt({ ...baseInput, additionalTools: [two, one] });
    expect(ordered.prefixHash).toBe(reversed.prefixHash);
  });

  test("смена when в описании и удаление инструмента меняют prefixHash", () => {
    const before = buildPrompt({ ...baseInput, tools: [toolA, toolB] });
    const reworded = buildPrompt({
      ...baseInput,
      tools: [{ ...toolA, description: "different prose" }, toolB],
    });
    const removed = buildPrompt({ ...baseInput, tools: [toolA] });
    expect(before.prefixHash).not.toBe(reworded.prefixHash);
    expect(before.prefixHash).not.toBe(removed.prefixHash);
  });
});

describe("renderTurnBlock", () => {
  test("дайджесты сортируются по ref", () => {
    const first: ResultDigest = { ...digest, ref: "b:2" };
    const second: ResultDigest = { ...digest, ref: "a:1" };
    const text = renderTurnBlock([first, second], null);
    expect(text.indexOf("a:1")).toBeLessThan(text.indexOf("b:2"));
  });

  test("отсутствие подсказки и дайджестов не рождает пустых значений", () => {
    const text = renderTurnBlock([], null);
    expect(text).toContain("none");
    expect(text).not.toMatch(/\n\n\n/);
  });

  test("строка дайджеста содержит ref, operationId и count", () => {
    const text = renderTurnBlock([digest], null);
    expect(text).toContain(digest.ref);
    expect(text).toContain(digest.operationId);
    expect(text).toContain(`count ${digest.count}`);
    expect(text).toContain(digest.fields.join(", "));
  });

  test("дайджест несёт примеры строк, чтобы модель видела значения, а не только имена полей", () => {
    const text = renderTurnBlock([digest], null);
    expect(text).toContain("sample:");
    expect(text).toContain(JSON.stringify(digest.sample[0]));
  });

  test("пустой sample не добавляет ложной строки sample", () => {
    const text = renderTurnBlock([{ ...digest, sample: [] }], null);
    expect(text).not.toContain("sample:");
  });
});
