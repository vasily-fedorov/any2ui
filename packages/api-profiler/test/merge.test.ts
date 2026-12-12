import { describe, expect, test } from "bun:test";
import { ApiProfileSchema } from "@a2ui/shared-protocol";
import type { ApiProfile } from "@a2ui/shared-protocol";
import { assertRunnable, profileViolations } from "../src/invariants";
import { mergeProfile } from "../src/merge";
import type { MergeBase } from "../src/merge";
import type { GeneratedProfile } from "../src/generated-profile";
import type { OperationInput } from "../src/parse-spec";

const ops: OperationInput[] = [
  { id: "DeleteChannel", method: "DELETE", path: "/channels/{id}", summary: "", description: "", parameters: [] },
  { id: "GetAllChannels", method: "GET", path: "/channels", summary: "", description: "", parameters: [] },
  { id: "GetChannel", method: "GET", path: "/channels/{id}", summary: "", description: "", parameters: [] },
];

const generated: GeneratedProfile = {
  version: 1,
  targetId: "mm",
  specHash: "hash",
  promptVersion: "pass1-v2",
  model: "deepseek-flash",
  generatedAt: "2026-12-12T00:00:00.000Z",
  openapi: { title: "MM", version: "4", serverUrl: "http://x" },
  groups: [
    { id: "channels", title: "Каналы", purpose: "", operationIds: ["DeleteChannel", "GetAllChannels", "GetChannel"] },
  ],
  operations: {
    DeleteChannel: {
      usefulness: "core",
      effect: "delete",
      adminOnly: true,
      requires: ["manage_system"],
      aliases: ["удалить"],
      intents: ["удали канал"],
    },
    GetAllChannels: { usefulness: "noise", effect: "read", adminOnly: true, requires: [], aliases: [], intents: [] },
    GetChannel: { usefulness: "common", effect: "read", adminOnly: false, requires: [], aliases: [], intents: [] },
  },
};

const discriminated = {
  DeleteChannel: { when: "Удалить канал навсегда", not: "НЕ поиск; GetAllChannels ищет" },
  GetAllChannels: { when: "Список всех каналов", not: "НЕ один канал; GetChannel по id" },
  GetChannel: { when: "Получить канал по id", not: "НЕ список; GetAllChannels" },
};

const base: MergeBase = { generated, discriminated, operations: ops };

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("mergeProfile", () => {
  test("собирает ApiProfile: when/not из прохода 2, method/path из спеки", () => {
    const merged = mergeProfile(base);
    expect(ApiProfileSchema.parse(merged)).toEqual(merged);
    expect(merged.operations.DeleteChannel!.method).toBe("DELETE");
    expect(merged.operations.DeleteChannel!.path).toBe("/channels/{id}");
    expect(merged.operations.GetChannel!.when).toBe("Получить канал по id");
    expect(merged.operations.GetChannel!.requires).toEqual([]);
    expect(merged.groups).toHaveLength(1);
    expect(merged.operations.DeleteChannel).not.toHaveProperty("manual");
    expect(merged.operations.DeleteChannel).not.toHaveProperty("hidden");
  });

  test("overrides побеждают и помечаются manual", () => {
    const merged = mergeProfile(base, {
      operations: { DeleteChannel: { when: "Удалить канал (ручная правка)" } },
      hidden: ["GetAllChannels"],
    });
    expect(merged.operations.DeleteChannel!.when).toBe("Удалить канал (ручная правка)");
    expect(merged.operations.DeleteChannel!.manual).toBe(true);
    expect(merged.operations.GetAllChannels!.hidden).toBe(true);
    // Untouched fields keep pass-2/pass-1 values.
    expect(merged.operations.DeleteChannel!.not).toContain("GetAllChannels");
    expect(merged.operations.DeleteChannel!.effect).toBe("delete");
  });

  test("оверрайд не трогает not, не задавая его явно", () => {
    const merged = mergeProfile(base, {
      operations: { GetChannel: { usefulness: "core" } },
    });
    expect(merged.operations.GetChannel!.not).toBe("НЕ список; GetAllChannels");
    expect(merged.operations.GetChannel!.usefulness).toBe("core");
  });

  test("mergedInto скрывает операцию и объясняет, куда она ушла", () => {
    const merged = mergeProfile(base, { mergedInto: { GetChannel: "GetAllChannels" } });
    expect(merged.operations.GetChannel!.hidden).toBe(true);
    expect(merged.operations.GetChannel!.notes).toContain("merged into GetAllChannels");
    // Coverage stays complete: the operation is still grouped once.
    expect(profileViolations(merged, ops.map((op) => op.id))).toEqual([]);
  });

  test("заметка про усечение из прохода 2 попадает в notes", () => {
    const merged = mergeProfile({
      generated,
      discriminated: {
        ...discriminated,
        GetChannel: { ...discriminated.GetChannel, notes: "when auto-truncated" },
      },
      operations: ops,
    });
    expect(merged.operations.GetChannel!.notes).toBe("when auto-truncated");
  });

  test("заметка прохода 1 сохраняется и дополняется, а не перезаписывается", () => {
    const withNote: GeneratedProfile = {
      ...generated,
      operations: { ...generated.operations, GetChannel: { ...generated.operations.GetChannel!, notes: "from pass1" } },
    };
    const merged = mergeProfile(
      {
        generated: withNote,
        discriminated: {
          ...discriminated,
          GetChannel: { ...discriminated.GetChannel, notes: "from pass2" },
        },
        operations: ops,
      },
    );
    expect(merged.operations.GetChannel!.notes).toBe("from pass1; from pass2");
  });

  test("длинная заметка прохода 1 не съедает добавленный маркер", () => {
    const longNote = "старая заметка ".repeat(11).trim();
    expect(longNote.length).toBeLessThan(200);
    const withNote: GeneratedProfile = {
      ...generated,
      operations: {
        ...generated.operations,
        GetChannel: { ...generated.operations.GetChannel!, notes: longNote },
      },
    };
    const merged = mergeProfile(
      { generated: withNote, discriminated, operations: ops },
      { mergedInto: { GetChannel: "GetAllChannels" } },
    );
    const notes = merged.operations.GetChannel!.notes!;
    expect(notes.endsWith("merged into GetAllChannels")).toBe(true);
    expect(notes.length).toBeLessThanOrEqual(200);
  });

  test("заметка прохода 1 и прохода 2 обе выживают в пределах лимита", () => {
    const longNote = "проход1 ".repeat(20).trim();
    expect(longNote.length).toBeLessThan(200);
    const withNote: GeneratedProfile = {
      ...generated,
      operations: {
        ...generated.operations,
        GetChannel: { ...generated.operations.GetChannel!, notes: longNote },
      },
    };
    const merged = mergeProfile({
      generated: withNote,
      discriminated: {
        ...discriminated,
        GetChannel: { ...discriminated.GetChannel, notes: "not auto-truncated" },
      },
      operations: ops,
    });
    const notes = merged.operations.GetChannel!.notes!;
    expect(notes.endsWith("not auto-truncated")).toBe(true);
    expect(notes.length).toBeLessThanOrEqual(200);
  });

  test("неизвестный id в overrides — ошибка, а не молчаливый no-op", () => {
    expect(() => mergeProfile(base, { hidden: ["GhostChannel"] })).toThrow(
      /overrides reference unknown operations: GhostChannel/,
    );
    expect(() => mergeProfile(base, { operations: { Ghost: { when: "x" } } })).toThrow(
      /unknown operations: Ghost/,
    );
    expect(() => mergeProfile(base, { mergedInto: { GetChannel: "Ghost" } })).toThrow(
      /unknown operations: Ghost/,
    );
  });

  test("override на id/method/path/manual отвергается", () => {
    for (const key of ["id", "method", "path", "manual"] as const) {
      expect(() =>
        mergeProfile(base, {
          operations: { GetChannel: { [key]: "x" } as never },
        }),
      ).toThrow(new RegExp(`override for GetChannel sets ${key}`));
    }
  });

  test("generated и спека расходятся — ошибка с перечнем", () => {
    expect(() =>
      mergeProfile({ generated, discriminated, operations: ops.filter((op) => op.id !== "GetChannel") }),
    ).toThrow(/not in spec: GetChannel/);
  });

  test("проход 2 не покрыл id — ошибка с перечнем missing", () => {
    expect(() =>
      mergeProfile({
        generated,
        discriminated: { DeleteChannel: discriminated.DeleteChannel, GetAllChannels: discriminated.GetAllChannels },
        operations: ops,
      }),
    ).toThrow(/pass-2 output does not match the generated profile; missing: GetChannel/);
  });

  test("результат не разделяет объекты с входом: мутация merged не трогает generated", () => {
    const snapshot = copy(generated);
    const merged = mergeProfile(base);
    merged.operations.DeleteChannel!.requires.push("x");
    merged.groups[0]!.operationIds.push("Ghost");
    expect(generated).toEqual(snapshot);
  });

  test("overrides не мутируют переданный объект", () => {
    const overrides = { operations: { GetChannel: { when: "правка" } }, hidden: [] };
    const snapshot = copy(overrides);
    mergeProfile(base, overrides);
    expect(overrides).toEqual(snapshot);
  });
});

describe("assertRunnable", () => {
  const brokenProfile = (mutate: (profile: ApiProfile) => void): ApiProfile => {
    const profile = mergeProfile(base);
    mutate(profile);
    return profile;
  };

  test("чистый профиль не бросает", () => {
    expect(() => assertRunnable(mergeProfile(base), ops.map((op) => op.id))).not.toThrow();
  });

  test("assertRunnable бросает с сиротами", () => {
    const merged = mergeProfile(base);
    const renamed = { ...merged, operations: { ...merged.operations } };
    delete (renamed.operations as Record<string, unknown>)["GetChannel"];
    (renamed.operations as Record<string, unknown>)["GhostPet"] = {
      ...merged.operations.GetChannel!,
      id: "GhostPet",
    };
    expect(() => assertRunnable(renamed, ["GetChannel", "GetPet"])).toThrow(
      /operation not in spec: GhostPet/,
    );
  });

  test("бросает со всеми нарушениями сразу, а не с первым", () => {
    const merged = brokenProfile((profile) => {
      profile.groups.push({ id: "channels", title: "Дубль", purpose: "", operationIds: ["GetChannel"] });
    });
    expect(() => assertRunnable(merged, ops.map((op) => op.id))).toThrow(
      /duplicate group id channels[\s\S]*grouped 2 times: GetChannel|grouped 2 times: GetChannel[\s\S]*duplicate group id channels/,
    );
  });

  test("пустой when — нарушение сборки", () => {
    const merged = brokenProfile((profile) => {
      profile.operations.GetChannel!.when = "   ";
    });
    expect(() => assertRunnable(merged, ops.map((op) => op.id))).toThrow(
      /operation has blank when: GetChannel/,
    );
  });

  test("слишком длинный when/not — нарушение сборки", () => {
    const merged = brokenProfile((profile) => {
      profile.operations.GetChannel!.when = "x".repeat(111);
      profile.operations.GetChannel!.not = "y".repeat(81);
    });
    const violations = profileViolations(merged, ops.map((op) => op.id));
    expect(violations).toContain("operation when is too long: GetChannel");
    expect(violations).toContain("operation not is too long: GetChannel");
  });

  test("операция вне групп ловится как сирота", () => {
    const merged = brokenProfile((profile) => {
      profile.groups[0]!.operationIds = ["DeleteChannel", "GetAllChannels"];
    });
    expect(() => assertRunnable(merged, ops.map((op) => op.id))).toThrow(
      /operation not grouped: GetChannel/,
    );
  });
});
