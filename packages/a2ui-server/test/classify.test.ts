import { describe, expect, test } from "bun:test";
import { ApiProfileSchema, type ApiProfile } from "@a2ui/shared-protocol";
import type { AllowRule } from "../src/openapi/classify";
import {
  classifyOperations,
  descriptionFromProfile,
  isAllowed,
  matchesPath,
} from "../src/openapi/classify";
import type { OperationDescriptor } from "../src/openapi/parser";

const ops: OperationDescriptor[] = [
  {
    id: "GetPet",
    method: "GET",
    path: "/pet/{petId}",
    summary: "",
    description: "",
    parameters: [],
    effect: "read",
    adminOnly: false,
    requires: [],
    descriptionForLlm: "",
  },
  {
    id: "Health",
    method: "GET",
    path: "/health",
    summary: "",
    description: "",
    parameters: [],
    effect: "read",
    adminOnly: false,
    requires: [],
    descriptionForLlm: "",
  },
  {
    id: "GetSpec",
    method: "GET",
    path: "/openapi.json",
    summary: "",
    description: "",
    parameters: [],
    effect: "read",
    adminOnly: false,
    requires: [],
    descriptionForLlm: "",
  },
];

test("системные и игнорируемые отделяются от бизнес", () => {
  const { business, system, ignored } = classifyOperations(ops, undefined, {
    methods: ["GET"],
    paths: ["*"],
  });
  expect(business.map((o) => o.id)).toEqual(["GetPet"]);
  expect(system.map((o) => o.id)).toEqual(["Health"]);
  expect(ignored.map((o) => o.id)).toEqual(["GetSpec"]);
});

test("allow.paths фильтрует бизнес-операции", () => {
  const { business } = classifyOperations(ops, undefined, { methods: ["GET"], paths: ["/pet/*"] });
  expect(business.map((o) => o.id)).toEqual(["GetPet"]);
});

function descriptor(overrides: Partial<OperationDescriptor> & { id: string }): OperationDescriptor {
  return {
    method: "GET",
    path: "/thing",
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

const ALLOW_ALL: AllowRule = { methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], paths: ["*"] };

/** A minimal valid profile around the given operation entries. */
function profileWith(operations: Record<string, unknown>): ApiProfile {
  const ids = Object.keys(operations);
  return ApiProfileSchema.parse({
    version: 1,
    targetId: "t",
    specHash: "h",
    promptVersion: "p",
    model: "m",
    generatedAt: "2026-01-01T00:00:00.000Z",
    groups: [{ id: "g", title: "G", purpose: "", operationIds: ids }],
    operations,
  });
}

function entry(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    method: "GET",
    path: `/thing/${id}`,
    usefulness: "core",
    effect: "read",
    adminOnly: false,
    when: `Сделать ${id}`,
    ...overrides,
  };
}

describe("system classification", () => {
  test("a liveness terminal segment at a shallow, parameter-free prefix is system", () => {
    const paths = [
      "/health",
      "/healthz",
      "/status",
      "/version",
      "/docs",
      "/redoc",
      "/api/v3/health",
      "/api/status",
      "/actuator/health",
      "/api/v3/docs",
      "/internals/healthz/",
    ];
    const input = paths.map((path, index) => descriptor({ id: `S${index}`, path }));
    const { system, business } = classifyOperations(input, undefined, ALLOW_ALL);
    expect(system.map((o) => o.path)).toEqual(paths);
    expect(business).toEqual([]);
  });

  test("a resource path ending in a liveness name stays business (parameter prefix)", () => {
    const paths = [
      "/orders/{id}/status",
      "/repos/{owner}/{repo}/commits/{ref}/status",
    ];
    const input = paths.map((path, index) => descriptor({ id: `B${index}`, path }));
    const { business, system } = classifyOperations(input, undefined, ALLOW_ALL);
    expect(system).toEqual([]);
    expect(business.map((o) => o.path)).toEqual(paths);
  });

  test("a business path merely containing 'status' is not system", () => {
    const input = [descriptor({ id: "findPetsByStatus", path: "/pet/findByStatus" })];
    const { business, system } = classifyOperations(input, undefined, ALLOW_ALL);
    expect(system).toEqual([]);
    expect(business.map((o) => o.id)).toEqual(["findPetsByStatus"]);
  });

  test("more than three prefix segments is a nested resource path, not system", () => {
    const input = [
      descriptor({ id: "DeepStatus", path: "/api/v1/orders/items/status" }),
      descriptor({ id: "ShallowStatus", path: "/api/v1/orders/status" }),
    ];
    const { business, system } = classifyOperations(input, undefined, ALLOW_ALL);
    expect(business.map((o) => o.id)).toEqual(["DeepStatus"]);
    expect(system.map((o) => o.id)).toEqual(["ShallowStatus"]);
  });

  test("healthcare/patients is business, not system", () => {
    const input = [descriptor({ id: "Patients", path: "/healthcare/patients" })];
    const { business, system } = classifyOperations(input, undefined, ALLOW_ALL);
    expect(business.map((o) => o.id)).toEqual(["Patients"]);
    expect(system).toEqual([]);
  });

  test("a swallowed order-status op is visible in business, never silently lost", () => {
    const input = [
      descriptor({ id: "OrderStatus", path: "/orders/{id}/status" }),
      descriptor({ id: "Health", path: "/health" }),
    ];
    const { business, system } = classifyOperations(input, undefined, ALLOW_ALL);
    expect(business.map((o) => o.id)).toEqual(["OrderStatus"]);
    expect(system.map((o) => o.id)).toEqual(["Health"]);
  });

  test("system wins over the allowlist and over a profile entry", () => {
    const profile = profileWith({ Health: entry("Health", { path: "/health", usefulness: "noise" }) });
    const input = [descriptor({ id: "Health", path: "/health" })];
    const { system, ignored } = classifyOperations(input, profile, {
      methods: [],
      paths: ["/never"],
    });
    expect(system.map((o) => o.id)).toEqual(["Health"]);
    expect(ignored).toEqual([]);
  });
});

describe("ignored classification", () => {
  test("spec and session endpoints are ignored at any prefix", () => {
    const paths = ["/openapi.json", "/openapi.yaml", "/v3/openapi.json", "/auth/refresh", "/auth/logout"];
    const input = paths.map((path, index) => descriptor({ id: `I${index}`, path }));
    const { ignored, business } = classifyOperations(input, undefined, ALLOW_ALL);
    expect(ignored.map((o) => o.path)).toEqual(paths);
    expect(business).toEqual([]);
  });

  test("profile hidden:true sends a normal operation to ignored", () => {
    const profile = profileWith({ Thing: entry("Thing", { hidden: true }) });
    const input = [descriptor({ id: "Thing", path: "/thing/Thing" })];
    const { business, ignored } = classifyOperations(input, profile, ALLOW_ALL);
    expect(business).toEqual([]);
    expect(ignored.map((o) => o.id)).toEqual(["Thing"]);
  });

  test("profile usefulness:noise is kept in ignored for audit, not offered", () => {
    const profile = profileWith({ Thing: entry("Thing", { usefulness: "noise" }) });
    const input = [descriptor({ id: "Thing", path: "/thing/Thing" })];
    const { business, ignored } = classifyOperations(input, profile, ALLOW_ALL);
    expect(business).toEqual([]);
    expect(ignored.map((o) => o.id)).toEqual(["Thing"]);
  });
});

describe("business classification", () => {
  test("allow.methods is case-insensitive and excludes unlisted methods", () => {
    const input = [
      descriptor({ id: "Get", method: "GET", path: "/pet" }),
      descriptor({ id: "Post", method: "POST", path: "/pet" }),
    ];
    const { business } = classifyOperations(input, undefined, { methods: ["get"], paths: ["*"] });
    expect(business.map((o) => o.id)).toEqual(["Get"]);
  });

  test("an operation excluded by allow is dropped from every bucket", () => {
    const input = [descriptor({ id: "Delete", method: "DELETE", path: "/pet" })];
    const { business, system, ignored } = classifyOperations(input, undefined, {
      methods: ["GET"],
      paths: ["*"],
    });
    expect(business).toEqual([]);
    expect(system).toEqual([]);
    expect(ignored).toEqual([]);
  });

  test("a profile entry supplies effect, adminOnly and the tool description", () => {
    const profile = profileWith({
      Thing: entry("Thing", {
        effect: "update",
        adminOnly: true,
        when: "Обновить вещь",
        not: "НЕ создать",
        notes: "Требует прав администратора",
      }),
    });
    const input = [descriptor({ id: "Thing", path: "/thing/Thing", descriptionForLlm: "spec text" })];
    const { business } = classifyOperations(input, profile, ALLOW_ALL);
    expect(business).toHaveLength(1);
    const [operation] = business;
    expect(operation?.effect).toBe("update");
    expect(operation?.adminOnly).toBe(true);
    expect(operation?.descriptionForLlm).toBe(
      "Обновить вещь\nNOT: НЕ создать\nТребует прав администратора",
    );
  });

  test("an operation with no profile entry keeps its spec-derived values", () => {
    const profile = profileWith({ Other: entry("Other", { path: "/thing/Other" }) });
    const input = [descriptor({ id: "Thing", path: "/thing/Thing", descriptionForLlm: "spec text" })];
    const { business } = classifyOperations(input, profile, ALLOW_ALL);
    expect(business[0]?.descriptionForLlm).toBe("spec text");
    expect(business[0]?.effect).toBe("read");
  });

  test("a profile entry's requires list reaches the descriptor; absent stays empty", () => {
    const profile = profileWith({
      Admin: entry("Admin", { path: "/thing/Admin", requires: ["manage_system"] }),
      Plain: entry("Plain", { path: "/thing/Plain" }),
    });
    const input = [
      descriptor({ id: "Admin", path: "/thing/Admin" }),
      descriptor({ id: "Plain", path: "/thing/Plain" }),
      descriptor({ id: "Unprofiled", path: "/thing/Unprofiled" }),
    ];
    const { business } = classifyOperations(input, profile, ALLOW_ALL);
    const byId = new Map(business.map((operation) => [operation.id, operation]));
    // The 403 message names these, so a silently dropped list would degrade an
    // honest refusal into a generic one.
    expect(byId.get("Admin")?.requires).toEqual(["manage_system"]);
    expect(byId.get("Plain")?.requires).toEqual([]);
    expect(byId.get("Unprofiled")?.requires).toEqual([]);
  });

  test("buckets are disjoint and preserve spec order within a bucket", () => {
    const input = [
      descriptor({ id: "A", path: "/a" }),
      descriptor({ id: "H", path: "/health" }),
      descriptor({ id: "B", path: "/b" }),
      descriptor({ id: "S", path: "/openapi.json" }),
      descriptor({ id: "C", path: "/c" }),
    ];
    const { business, system, ignored } = classifyOperations(input, undefined, ALLOW_ALL);
    expect(business.map((o) => o.id)).toEqual(["A", "B", "C"]);
    expect(system.map((o) => o.id)).toEqual(["H"]);
    expect(ignored.map((o) => o.id)).toEqual(["S"]);
    const all = [...business, ...system, ...ignored].map((o) => o.id);
    expect(new Set(all).size).toBe(input.length);
  });
});

describe("descriptionFromProfile", () => {
  test("omits an empty NOT line and empty notes cleanly", () => {
    const profile = profileWith({ Thing: entry("Thing", { when: "Сделать вещь" }) });
    const operation = profile.operations["Thing"];
    expect(operation).toBeDefined();
    expect(descriptionFromProfile(operation!)).toBe("Сделать вещь");
  });

  test("includes notes when present, after NOT", () => {
    const profile = profileWith({
      Thing: entry("Thing", { when: "W", not: "N", notes: "note" }),
    });
    expect(descriptionFromProfile(profile.operations["Thing"]!)).toBe("W\nNOT: N\nnote");
  });
});

describe("matchesPath / isAllowed", () => {
  test("* matches everything", () => {
    expect(matchesPath("/anything/at/all", "*")).toBe(true);
  });

  test("a prefix wildcard is anchored, not a substring match", () => {
    expect(matchesPath("/pet/{petId}", "/pet/*")).toBe(true);
    expect(matchesPath("/pet/{petId}/uploadImage", "/pet/*")).toBe(true);
    expect(matchesPath("/store/order", "/pet/*")).toBe(false);
    expect(matchesPath("/v2/pet/1", "/pet/*")).toBe(false);
  });

  test("regex metacharacters in a literal path are escaped", () => {
    expect(matchesPath("/a.b", "/a.b")).toBe(true);
    expect(matchesPath("/axb", "/a.b")).toBe(false);
  });

  test("isAllowed requires both method and path to pass", () => {
    expect(isAllowed({ method: "GET", path: "/pet/1" }, { methods: ["GET"], paths: ["/pet/*"] })).toBe(
      true,
    );
    expect(isAllowed({ method: "POST", path: "/pet/1" }, { methods: ["GET"], paths: ["/pet/*"] })).toBe(
      false,
    );
    expect(isAllowed({ method: "GET", path: "/store" }, { methods: ["GET"], paths: ["/pet/*"] })).toBe(
      false,
    );
  });
});
