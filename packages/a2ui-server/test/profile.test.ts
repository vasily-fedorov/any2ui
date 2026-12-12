import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadProfile } from "../src/profile/load";
import { workspaceRoot } from "../src/config";

const root = workspaceRoot();
const realProfilePath = join(root, "profiles", "petstore.json");

describe("loadProfile", () => {
  test("a missing path returns undefined and logs the fallback line", () => {
    const messages: string[] = [];
    const result = loadProfile(undefined, { log: (message) => messages.push(message) });
    expect(result).toBeUndefined();
    expect(messages).toEqual(["profile: fallback"]);
  });

  test("an absent file returns undefined (missing is not an error)", () => {
    const messages: string[] = [];
    const result = loadProfile("/no/such/profile.json", {
      readText: () => undefined,
      log: (message) => messages.push(message),
    });
    expect(result).toBeUndefined();
    expect(messages).toEqual(["profile: fallback"]);
  });

  test("a present, valid profile is returned", () => {
    const profile = loadProfile(realProfilePath);
    expect(profile?.targetId).toBe("petstore");
    expect(Object.keys(profile?.operations ?? {})).toHaveLength(19);
  });

  test("malformed JSON throws, naming the path", () => {
    expect(() =>
      loadProfile("/p/x.json", { readText: () => "{not json", log: () => {} }),
    ).toThrow(/x\.json: profile is not valid JSON/);
  });

  test("a schema-invalid profile throws", () => {
    expect(() =>
      loadProfile("/p/x.json", { readText: () => '{"version":1}', log: () => {} }),
    ).toThrow(/invalid profile/);
  });

  test("a profile that does not match the spec ids throws loudly", () => {
    expect(() =>
      loadProfile(realProfilePath, { specOperationIds: ["getPetById", "not-a-real-op"] }),
    ).toThrow(/does not match the spec/);
  });

  test("a matching spec id set passes the invariant gate", () => {
    const specIds = ["addPet", "getPetById", "deletePet", "findPetsByStatus", "findPetsByTags",
      "updatePet", "updatePetWithForm", "uploadFile", "getInventory", "placeOrder",
      "getOrderById", "deleteOrder", "createUser", "createUsersWithListInput", "loginUser",
      "logoutUser", "getUserByName", "updateUser", "deleteUser"];
    const profile = loadProfile(realProfilePath, { specOperationIds: specIds });
    expect(profile?.specHash.length).toBeGreaterThan(0);
  });

  test("loads the real profile from disk without a readText override", () => {
    const text = readFileSync(realProfilePath, "utf8");
    expect(text.length).toBeGreaterThan(0);
    expect(loadProfile(realProfilePath)).toBeDefined();
  });
});
