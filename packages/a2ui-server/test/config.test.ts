import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configDir,
  defaultTargetId,
  listTargets,
  loadConfig,
  parseTargetConfig,
  targetFiles,
  workspaceRoot,
} from "../src/config";

/** A valid one-target YAML body, so a fixture cannot fail for an unrelated reason. */
function targetYaml(id: string, title = id): string {
  return [
    `id: ${id}`,
    `title: ${title}`,
    `openapi: ./specs/${id}.yaml`,
    "baseUrl: http://localhost:1",
    "models: { render: a, plan: b }",
    'allow: { methods: [GET], paths: ["*"] }',
  ].join("\n");
}

/** A throwaway config directory; the callback owns its lifetime. */
function withConfigDir(files: Record<string, string>, run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "a2ui-config-"));
  const previous = process.env["CONFIG_DIR"];
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    process.env["CONFIG_DIR"] = dir;
    run(dir);
  } finally {
    if (previous === undefined) delete process.env["CONFIG_DIR"];
    else process.env["CONFIG_DIR"] = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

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
    expect(cfg.profilePath).toBe(`${root}/profiles/orders.json`);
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
    withConfigDir({ "alpha.yaml": targetYaml("alpha") }, (dir) => {
      expect(configDir()).toBe(dir);
      expect(listTargets()).toEqual(["alpha"]);
      expect(loadConfig("alpha").id).toBe("alpha");
    });
  });

  test("a relative CONFIG_DIR anchors at the workspace root, not the cwd", () => {
    const previous = process.env["CONFIG_DIR"];
    try {
      process.env["CONFIG_DIR"] = "config";
      expect(configDir()).toBe(join(workspaceRoot(), "config"));
    } finally {
      if (previous === undefined) delete process.env["CONFIG_DIR"];
      else process.env["CONFIG_DIR"] = previous;
    }
  });

  test("an absolute CONFIG_DIR stays absolute", () => {
    const previous = process.env["CONFIG_DIR"];
    try {
      process.env["CONFIG_DIR"] = "/opt/a2ui/config";
      expect(configDir("/some/root")).toBe("/opt/a2ui/config");
    } finally {
      if (previous === undefined) delete process.env["CONFIG_DIR"];
      else process.env["CONFIG_DIR"] = previous;
    }
  });
});

describe("target files", () => {
  test("a .yml-only target is advertised and loadable", () => {
    withConfigDir({ "alpha.yml": targetYaml("alpha") }, (dir) => {
      expect(listTargets()).toEqual(["alpha"]);
      expect(targetFiles().get("alpha")).toBe(join(dir, "alpha.yml"));
      expect(loadConfig("alpha").id).toBe("alpha");
    });
  });

  test("a directory with both extensions emits the id once, preferring .yaml", () => {
    withConfigDir(
      { "dup.yml": targetYaml("dup", "From yml"), "dup.yaml": targetYaml("dup", "From yaml") },
      (dir) => {
        expect(listTargets()).toEqual(["dup"]);
        expect(targetFiles().get("dup")).toBe(join(dir, "dup.yaml"));
        expect(loadConfig("dup").title).toBe("From yaml");
      },
    );
  });

  test("mixed extensions list every id exactly once, sorted", () => {
    withConfigDir(
      { "beta.yaml": targetYaml("beta"), "alpha.yml": targetYaml("alpha") },
      () => {
        expect(listTargets()).toEqual(["alpha", "beta"]);
      },
    );
  });
});
