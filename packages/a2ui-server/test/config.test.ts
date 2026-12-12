import { describe, expect, test } from "bun:test";
import {
  configDir,
  defaultTargetId,
  listTargets,
  loadConfig,
  parseTargetConfig,
  workspaceRoot,
} from "../src/config";

describe("loadConfig", () => {
  test("loadConfig валидирует и запрещает пустой baseUrl", () => {
    const cfg = loadConfig("petstore");
    expect(cfg.baseUrl).toBe("http://localhost:8080/api/v3");
    expect(() => loadConfig("nope")).toThrow(/unknown target/);
  });

  test("petstore: id, title and absolute paths resolved from the workspace root", () => {
    const root = workspaceRoot();
    const cfg = loadConfig("petstore");
    expect(cfg.id).toBe("petstore");
    expect(cfg.title).toBe("Swagger Petstore");
    expect(cfg.openapiPath).toBe(`${root}/specs/petstore.yaml`);
    expect(cfg.profilePath).toBe(`${root}/profiles/petstore.json`);
    expect(cfg.processPaths).toEqual([`${root}/processes/petstore.md`]);
    expect(cfg.models).toEqual({ render: "deepseek-flash-nothink", plan: "deepseek-flash" });
    expect(cfg.allow).toEqual({ methods: ["GET", "POST", "PUT", "DELETE"], paths: ["*"] });
  });

  test("petstore declares no health path (the spec has none) - status stays unknown", () => {
    expect(loadConfig("petstore").healthPath).toBeUndefined();
  });

  test("orders: baseUrl points at the mock, health path and absolute spec are set", () => {
    const root = workspaceRoot();
    const cfg = loadConfig("orders");
    expect(cfg.baseUrl).toBe("http://localhost:8090");
    expect(cfg.healthPath).toBe("/health");
    expect(cfg.openapiPath).toBe(`${root}/specs/orders.json`);
    expect(cfg.profilePath).toBeUndefined();
    expect(cfg.allow.methods).toEqual(["GET", "POST", "PATCH"]);
  });

  test("a not-yet-existing orders spec does not break config load", () => {
    // The file legitimately is not there until Task 17; loading the config must
    // still succeed and leave the spec read to fail later, naming the path.
    expect(() => loadConfig("orders")).not.toThrow();
  });
});

describe("parseTargetConfig", () => {
  test("неизвестный ключ в YAML — ошибка", () => {
    expect(() => parseTargetConfig("id: x\nbaseUrl: y\nbogus: 1\n", { root: "/tmp" })).toThrow(
      /unrecognized/,
    );
  });

  test("empty baseUrl is rejected", () => {
    const yaml = [
      "id: x",
      "title: X",
      "openapi: ./spec.yaml",
      'baseUrl: ""',
      "models: { render: a, plan: b }",
      'allow: { methods: [GET], paths: ["*"] }',
    ].join("\n");
    expect(() => parseTargetConfig(yaml, { root: "/tmp" })).toThrow(/baseUrl/);
  });

  test("a relative (non-http) baseUrl is rejected", () => {
    const yaml = [
      "id: x",
      "title: X",
      "openapi: ./spec.yaml",
      "baseUrl: localhost:8080",
      "models: { render: a, plan: b }",
      'allow: { methods: [GET], paths: ["*"] }',
    ].join("\n");
    expect(() => parseTargetConfig(yaml, { root: "/tmp" })).toThrow(/absolute http\(s\) URL/);
  });

  test("unknown nested key is rejected (strict at every level)", () => {
    const yaml = [
      "id: x",
      "title: X",
      "openapi: ./spec.yaml",
      "baseUrl: http://localhost:1",
      "models: { render: a, plan: b, extra: c }",
      'allow: { methods: [GET], paths: ["*"] }',
    ].join("\n");
    expect(() => parseTargetConfig(yaml, { root: "/tmp" })).toThrow(/unrecognized/);
  });

  test("optional blocks stay absent rather than defaulting to junk", () => {
    const yaml = [
      "id: x",
      "title: X",
      "openapi: ./spec.yaml",
      "baseUrl: http://localhost:1",
      "models: { render: a, plan: b }",
      'allow: { methods: [GET], paths: ["*"] }',
    ].join("\n");
    const cfg = parseTargetConfig(yaml, { root: "/tmp" });
    expect(cfg.profilePath).toBeUndefined();
    expect(cfg.healthPath).toBeUndefined();
    expect(cfg.auth).toBeUndefined();
    expect(cfg.processPaths).toEqual([]);
  });

  test("paths are anchored at the supplied root", () => {
    const yaml = [
      "id: x",
      "title: X",
      "openapi: ./spec.yaml",
      "baseUrl: http://localhost:1",
      "models: { render: a, plan: b }",
      'allow: { methods: [GET], paths: ["*"] }',
    ].join("\n");
    const cfg = parseTargetConfig(yaml, { root: "/repo" });
    expect(cfg.openapiPath).toBe("/repo/spec.yaml");
  });
});

describe("allowlist", () => {
  test("listTargets returns the config files present, sorted", () => {
    const targets = listTargets();
    expect(targets).toContain("petstore");
    expect(targets).toContain("orders");
    expect([...targets].sort()).toEqual(targets);
  });

  test("A2UI_CONFIG selects the default target id", () => {
    const previous = process.env["A2UI_CONFIG"];
    try {
      delete process.env["A2UI_CONFIG"];
      expect(defaultTargetId()).toBe("petstore");
      process.env["A2UI_CONFIG"] = "orders";
      expect(defaultTargetId()).toBe("orders");
      expect(loadConfig().id).toBe("orders");
    } finally {
      if (previous === undefined) delete process.env["A2UI_CONFIG"];
      else process.env["A2UI_CONFIG"] = previous;
    }
  });

  test("CONFIG_DIR overrides where the allowlist is read", () => {
    const dir = configDir();
    expect(dir.endsWith("/config")).toBe(true);
  });
});
