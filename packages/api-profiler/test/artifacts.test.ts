import { describe, expect, test } from "bun:test";
import {
  DiscriminatedProfileSchema,
  ProfileOverridesSchema,
  canReuse,
  canReusePass2,
  discriminatedPathFor,
  hashOperations,
  pass2ProvenanceGaps,
} from "../src/artifacts";
import { GeneratedProfileSchema } from "../src/generated-profile";
import { PASS2_PROMPT_VERSION } from "../src/pass2-discriminate";

const key = {
  targetId: "petstore",
  specHash: "251d77a85c3e",
  model: "deepseek-flash",
  promptVersion: PASS2_PROMPT_VERSION,
};

describe("canReuse", () => {
  test("совпадение всех полей ключа — переиспользуем", () => {
    expect(canReuse({ ...key }, key, "artifact")).toEqual({ reuse: true });
  });

  test("нет артефакта — не переиспользуем, причина названа", () => {
    expect(canReuse(undefined, key, "generated profile")).toEqual({
      reuse: false,
      reason: "no usable generated profile on disk",
    });
  });

  test("изменение любого поля ключа ломает переиспользование и называется по имени", () => {
    for (const field of ["targetId", "specHash", "model", "promptVersion"] as const) {
      const decision = canReuse({ ...key, [field]: "other" }, key, "artifact");
      expect(decision.reuse).toBe(false);
      expect(decision.reuse === false && decision.reason).toContain(field);
    }
  });

  test("несколько расхождений перечислены все", () => {
    const decision = canReuse({ ...key, model: "m2", specHash: "h2" }, key, "artifact");
    expect(decision.reuse === false && decision.reason).toContain("specHash");
    expect(decision.reuse === false && decision.reason).toContain("model");
  });
});

describe("discriminatedPathFor", () => {
  test("заменяет суффикс generated на discriminated", () => {
    expect(discriminatedPathFor("profiles/petstore.generated.json")).toBe(
      "profiles/petstore.discriminated.json",
    );
  });

  test("произвольный --out сохраняет стебель и не затирает generated", () => {
    expect(discriminatedPathFor("/tmp/petstore.json")).toBe("/tmp/petstore.discriminated.json");
    expect(discriminatedPathFor("/tmp/petstore")).toBe("/tmp/petstore.discriminated.json");
  });
});

describe("схемы артефактов", () => {
  const discriminated = {
    version: 1,
    targetId: "petstore",
    specHash: "hash",
    promptVersion: PASS2_PROMPT_VERSION,
    model: "deepseek-flash",
    generatedAt: "2026-12-12T00:00:00.000Z",
    operations: { getPetById: { when: "Получить питомца", not: "" } },
  };

  test("валидный артефакт проходит", () => {
    const parsed = DiscriminatedProfileSchema.parse(discriminated);
    expect(parsed.operations["getPetById"]).toEqual({ when: "Получить питомца", not: "" });
    expect(parsed.promptVersion).toBe(PASS2_PROMPT_VERSION);
  });

  test("when длиннее лимита отвергается схемой", () => {
    const bad = { ...discriminated, operations: { getPetById: { when: "x".repeat(111), not: "" } } };
    expect(DiscriminatedProfileSchema.safeParse(bad).success).toBe(false);
  });

  test("not длиннее лимита отвергается схемой", () => {
    const bad = { ...discriminated, operations: { getPetById: { when: "ok", not: "y".repeat(81) } } };
    expect(DiscriminatedProfileSchema.safeParse(bad).success).toBe(false);
  });

  test("чужой ключ в операции отвергается strict-схемой", () => {
    const bad = {
      ...discriminated,
      operations: { getPetById: { when: "ok", not: "", manual: true } },
    };
    expect(DiscriminatedProfileSchema.safeParse(bad).success).toBe(false);
  });

  const generated = {
    version: 1,
    targetId: "petstore",
    specHash: "hash",
    promptVersion: "pass1-v2",
    model: "deepseek-flash",
    generatedAt: "2026-12-12T00:00:00.000Z",
    openapi: { title: "Petstore", version: "1.0.0", serverUrl: null },
    groups: [{ id: "pets", title: "Питомцы", purpose: "", operationIds: ["getPetById"] }],
    operations: {
      getPetById: {
        usefulness: "core",
        effect: "read",
        adminOnly: false,
        requires: [],
        aliases: [],
        intents: [],
      },
    },
  };

  test("generated артефакт валиден и не несёт when/not/manual/hidden", () => {
    const parsed = GeneratedProfileSchema.parse(generated);
    expect(parsed.operations["getPetById"]).not.toHaveProperty("when");
    expect(parsed.operations["getPetById"]).not.toHaveProperty("manual");
  });

  test("generated без requires отвергается, а не добивается дефолтом", () => {
    const bad = {
      ...generated,
      operations: {
        getPetById: { usefulness: "core", effect: "read", adminOnly: false, aliases: [], intents: [] },
      },
    };
    expect(GeneratedProfileSchema.safeParse(bad).success).toBe(false);
  });

  test("generated с manual отвергается", () => {
    const bad = {
      ...generated,
      operations: { getPetById: { ...generated.operations["getPetById"], manual: true } },
    };
    expect(GeneratedProfileSchema.safeParse(bad).success).toBe(false);
  });

  test("overrides: частичный патч не подставляет default-пустые массивы", () => {
    const parsed = ProfileOverridesSchema.parse({
      operations: { getPetById: { when: "Правка" } },
      hidden: ["deletePet"],
      mergedInto: { getPetById: "findPetsByStatus" },
    });
    expect(parsed.operations?.["getPetById"]).toEqual({ when: "Правка" });
    expect(parsed.operations?.["getPetById"]).not.toHaveProperty("not");
  });

  test("overrides: неизвестный ключ верхнего уровня отвергается", () => {
    expect(ProfileOverridesSchema.safeParse({ bogus: true }).success).toBe(false);
  });

  test("overrides: опечатка в ключе операции отвергается, а не превращается в пустой патч", () => {
    const result = ProfileOverridesSchema.safeParse({
      operations: { getPetById: { wheen: "typo" } },
    });
    expect(result.success).toBe(false);
  });

  test("overrides: id/method/path/manual/hidden отвергаются схемой, а не падают в no-op", () => {
    for (const key of ["id", "method", "path", "manual", "hidden"] as const) {
      expect(
        ProfileOverridesSchema.safeParse({ operations: { getPetById: { [key]: "x" } } }).success,
      ).toBe(false);
    }
  });
});


describe("pass2 provenance", () => {
  const generated = GeneratedProfileSchema.parse({
    version: 1,
    targetId: "petstore",
    specHash: "spec-hash",
    promptVersion: "pass1-v3",
    model: "deepseek-flash",
    generatedAt: "2026-12-12T00:00:00.000Z",
    openapi: { title: "Petstore", version: "1", serverUrl: null },
    groups: [{ id: "pets", title: "Pets", purpose: "", operationIds: ["getPetById"] }],
    operations: {
      getPetById: {
        usefulness: "core",
        effect: "read",
        adminOnly: false,
        requires: [],
        aliases: [],
        intents: [],
      },
    },
  });

  const discriminated = (overrides: Record<string, unknown> = {}) => ({
    version: 1,
    targetId: "petstore",
    specHash: "spec-hash",
    promptVersion: PASS2_PROMPT_VERSION,
    model: "deepseek-flash",
    generatedAt: "2026-12-12T00:00:01.000Z",
    pass1PromptVersion: generated.promptVersion,
    pass1SpecHash: generated.specHash,
    pass1OperationsHash: hashOperations(generated.operations),
    operations: { getPetById: { when: "Получить питомца", not: "" } },
    ...overrides,
  });

  test("точное совпадение провенанса — переиспользуем", () => {
    const parsed = DiscriminatedProfileSchema.parse(discriminated());
    const key = {
      targetId: "petstore",
      specHash: "spec-hash",
      model: "deepseek-flash",
      promptVersion: PASS2_PROMPT_VERSION,
      pass1PromptVersion: generated.promptVersion,
      pass1SpecHash: generated.specHash,
      pass1OperationsHash: hashOperations(generated.operations),
    };
    expect(canReusePass2(parsed, key, "discriminated profile")).toEqual({ reuse: true });
    expect(pass2ProvenanceGaps(generated, parsed)).toEqual([]);
  });

  test("bump pass-2 promptVersion делает артефакт переиспользуемым=false, а не невалидным", () => {
    const parsed = DiscriminatedProfileSchema.parse(discriminated());
    const key = {
      targetId: "petstore",
      specHash: "spec-hash",
      model: "deepseek-flash",
      promptVersion: "pass2-v2",
      pass1PromptVersion: generated.promptVersion,
      pass1SpecHash: generated.specHash,
      pass1OperationsHash: hashOperations(generated.operations),
    };
    const decision = canReusePass2(parsed, key, "discriminated profile");
    expect(decision.reuse).toBe(false);
    expect(decision.reuse === false && decision.reason).toContain("promptVersion");
  });

  test("старый артефакт без провенанса разбирается и называется как stale", () => {
    const legacy = discriminated();
    delete (legacy as Record<string, unknown>)["pass1PromptVersion"];
    delete (legacy as Record<string, unknown>)["pass1SpecHash"];
    delete (legacy as Record<string, unknown>)["pass1OperationsHash"];
    const parsed = DiscriminatedProfileSchema.parse(legacy);
    const key = {
      targetId: "petstore",
      specHash: "spec-hash",
      model: "deepseek-flash",
      promptVersion: PASS2_PROMPT_VERSION,
      pass1PromptVersion: generated.promptVersion,
      pass1SpecHash: generated.specHash,
      pass1OperationsHash: hashOperations(generated.operations),
    };
    const decision = canReusePass2(parsed, key, "discriminated profile");
    expect(decision.reuse).toBe(false);
    expect(decision.reuse === false && decision.reason).toContain("pass1PromptVersion");
  });

  test("расхождение model и провенанса названо по полю", () => {
    const parsed = DiscriminatedProfileSchema.parse(
      discriminated({ model: "model-A", pass1PromptVersion: "pass1-v2" }),
    );
    const gaps = pass2ProvenanceGaps(generated, parsed);
    expect(gaps.some((gap) => gap.startsWith("model "))).toBe(true);
    expect(gaps.some((gap) => gap.startsWith("pass1PromptVersion "))).toBe(true);
  });
});
