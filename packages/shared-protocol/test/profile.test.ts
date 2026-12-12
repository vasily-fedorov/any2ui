/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import {
  ApiProfileSchema,
  checkProfileInvariants,
  type ApiGroup,
  type ApiProfile,
  type OperationProfile,
} from "../src/api-profile";

const specIds = ["GetPet", "CreatePet"];

const getPet: OperationProfile = {
  id: "GetPet",
  method: "GET",
  path: "/pet/{petId}",
  usefulness: "core",
  effect: "read",
  adminOnly: false,
  requires: [],
  when: "Показать питомца по id",
  not: "Не поиск по статусу",
  aliases: ["питомец"],
  intents: ["покажи питомца"],
};

const createPet: OperationProfile = {
  id: "CreatePet",
  method: "POST",
  path: "/pet",
  usefulness: "core",
  effect: "create",
  adminOnly: false,
  requires: [],
  when: "Добавить питомца",
  not: "Не обновление",
  aliases: ["добавить питомца"],
  intents: ["добавь питомца"],
};

const petsGroup: ApiGroup = {
  id: "pets",
  title: "Питомцы",
  purpose: "CRUD",
  operationIds: ["GetPet", "CreatePet"],
};

const base: ApiProfile = {
  version: 1,
  targetId: "petstore",
  specHash: "sha256:abc",
  promptVersion: "cartographer@1",
  model: "deepseek-flash",
  generatedAt: "2026-12-12T00:00:00Z",
  groups: [petsGroup],
  operations: { GetPet: getPet, CreatePet: createPet },
};

describe("ApiProfile", () => {
  test("валидный профиль проходит схему и инварианты", () => {
    expect(ApiProfileSchema.safeParse(base).success).toBe(true);
    expect(checkProfileInvariants(base, specIds)).toEqual([]);
  });

  test("сирота в операциях ломает инварианты", () => {
    const broken: ApiProfile = {
      ...base,
      operations: { ...base.operations, GhostPet: { ...getPet, id: "GhostPet" } },
    };
    expect(checkProfileInvariants(broken, specIds)).toContain(
      "operation not in spec: GhostPet",
    );
  });

  test("операция вне групп ломается", () => {
    const broken: ApiProfile = {
      ...base,
      groups: [{ ...petsGroup, operationIds: ["GetPet"] }],
    };
    expect(checkProfileInvariants(broken, specIds)).toContain(
      "operation not grouped: CreatePet",
    );
  });
});

describe("checkProfileInvariants detail", () => {
  test("отсутствующая в профиле операция и дубль группы репортятся и сортируются", () => {
    const broken: ApiProfile = {
      ...base,
      groups: [{ ...petsGroup, operationIds: ["GetPet", "GetPet"] }],
      operations: { GetPet: getPet },
    };

    expect(checkProfileInvariants(broken, specIds)).toEqual([
      "operation grouped 2 times: GetPet",
      "operation missing from profile: CreatePet",
    ]);
  });

  test("ссылка группы на неизвестную операцию репортится", () => {
    const broken: ApiProfile = {
      ...base,
      groups: [{ ...petsGroup, operationIds: ["GetPet", "CreatePet", "Nope"] }],
    };

    expect(checkProfileInvariants(broken, specIds)).toEqual([
      "group pets references unknown operation: Nope",
    ]);
  });
});
