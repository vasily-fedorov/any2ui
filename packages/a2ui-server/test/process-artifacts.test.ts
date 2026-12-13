import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompiledProcessArtifact, ProcessSpec } from "@a2ui/shared-protocol";
import {
  artifactPath,
  canReuseCompiled,
  hashProse,
  loadCompiledProcesses,
  readCompiled,
  serializeArtifact,
} from "../src/process/artifacts";
import { COMPILE_PROMPT_VERSION } from "../src/process/compile";
import { createServer, defaultDeps, loadTarget } from "../src/server";
import { createSessionStore } from "../src/session/store";
import { workspaceRoot } from "../src/config";
import { main, parseArgs } from "../src/process/cli";
import { listTargets } from "../src/config";

/**
 * The artefact is the only thing a request path reads (spec §1.7), so its
 * decision function and its failure modes are tested directly: a stale file must
 * be a warning the author sees, and a corrupt one must not make the target
 * unloadable.
 */

const PROSE = "# Возврат заказа\n\nСумма не может превышать стоимость заказа.\n";

const SPEC: ProcessSpec = {
  id: "orders",
  title: "Возврат заказа",
  steps: [
    { title: "Найти заказ", doneWhen: { operationId: "GetOrder" } },
    {
      title: "Оформить возврат",
      doneWhen: { operationId: "CreateRefund", resultPredicate: "result.status === 'created'" },
    },
  ],
  rules: ["Сумма не может превышать стоимость заказа"],
  toolAffinity: ["GetOrder", "CreateRefund"],
  warnings: [],
};

const ARTIFACT: CompiledProcessArtifact = {
  version: 1,
  processId: "orders",
  prosePath: "processes/orders.md",
  proseHash: hashProse(PROSE),
  promptVersion: COMPILE_PROMPT_VERSION,
  model: "deepseek-flash",
  compiledAt: "2026-01-01T00:00:00.000Z",
  spec: SPEC,
};

const WANTED = {
  proseHash: ARTIFACT.proseHash,
  model: ARTIFACT.model,
  promptVersion: ARTIFACT.promptVersion,
};

const OPERATION_IDS = ["GetOrder", "CreateRefund", "ListOrders"];

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "a2ui-process-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Async variant: the sync one would delete the directory before an awaited body ran. */
async function withTempDirAsync(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "a2ui-process-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function reader(files: Record<string, string>): (path: string) => string | undefined {
  return (path) => files[path];
}

describe("artifactPath", () => {
  test("кладёт артефакт рядом с прозой и называет его по цели", () => {
    expect(artifactPath("/repo/processes", "orders")).toBe("/repo/processes/orders.compiled.json");
    expect(artifactPath("/repo/processes", "petstore")).toBe(
      "/repo/processes/petstore.compiled.json",
    );
  });
});

describe("readCompiled", () => {
  test("нет файла — missing, а не invalid", () => {
    expect(readCompiled("/nowhere/orders.compiled.json", () => undefined)).toEqual({ missing: true });
  });

  test("битый JSON — invalid с путём и причиной", () => {
    const path = "/repo/processes/orders.compiled.json";
    const result = readCompiled(path, reader({ [path]: "{ not json" }));

    expect("invalid" in result).toBe(true);
    if ("invalid" in result) {
      expect(result.invalid).toContain(path);
      expect(result.invalid).toContain("JSON");
    }
  });

  test("JSON не той формы — invalid, называющий поле", () => {
    const path = "/repo/processes/orders.compiled.json";
    const result = readCompiled(
      path,
      reader({ [path]: JSON.stringify({ ...ARTIFACT, version: 2 }) }),
    );

    expect("invalid" in result).toBe(true);
    if ("invalid" in result) expect(result.invalid).toContain("version");
  });

  test("валидный артефакт читается как есть", () => {
    const path = "/repo/processes/orders.compiled.json";
    const result = readCompiled(path, reader({ [path]: serializeArtifact(ARTIFACT) }));

    expect("artifact" in result).toBe(true);
    if ("artifact" in result) expect(result.artifact.spec).toEqual(SPEC);
  });
});

describe("canReuseCompiled", () => {
  test("точное совпадение — reuse", () => {
    expect(canReuseCompiled(ARTIFACT, WANTED)).toEqual({ reuse: true });
  });

  test("другая проза называет proseHash", () => {
    const decision = canReuseCompiled(ARTIFACT, { ...WANTED, proseHash: hashProse("другая проза") });
    expect(decision.reuse).toBe(false);
    if (!decision.reuse) {
      expect(decision.reason).toContain("proseHash");
      expect(decision.reason).toContain(hashProse("другая проза").slice(0, 8));
    }
  });

  test("другая модель называет model", () => {
    const decision = canReuseCompiled(ARTIFACT, { ...WANTED, model: "deepseek-flash-nothink" });
    expect(decision.reuse).toBe(false);
    if (!decision.reuse) {
      expect(decision.reason).toContain("model");
      expect(decision.reason).toContain("deepseek-flash-nothink");
    }
  });

  test("другая версия промпта называет promptVersion", () => {
    const decision = canReuseCompiled(ARTIFACT, { ...WANTED, promptVersion: "process-compile/v99" });
    expect(decision.reuse).toBe(false);
    if (!decision.reuse) expect(decision.reason).toContain("promptVersion");
  });

  test("несколько расхождений перечисляются вместе", () => {
    const decision = canReuseCompiled(ARTIFACT, {
      proseHash: "other",
      model: "other",
      promptVersion: "other",
    });
    expect(decision.reuse).toBe(false);
    if (!decision.reuse) {
      expect(decision.reason).toContain("proseHash");
      expect(decision.reason).toContain("model");
      expect(decision.reason).toContain("promptVersion");
    }
  });
});

describe("serializeArtifact", () => {
  test("стабильный порядок ключей, 2 пробела и завершающий перевод строки", () => {
    const text = serializeArtifact(ARTIFACT);
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.split("\n")[1]).toBe('  "version": 1,');
    expect(text.indexOf('"processId"')).toBeLessThan(text.indexOf('"prosePath"'));
    expect(JSON.parse(text)).toEqual(ARTIFACT);
  });
});

describe("loadCompiledProcesses", () => {
  test("нет артефакта — пустой список и одно предупреждение с путём", () => {
    const result = loadCompiledProcesses({
      targetId: "orders",
      processesDir: "/repo/processes",
      prosePaths: ["/repo/processes/orders.md"],
      operationIds: OPERATION_IDS,
      model: "deepseek-flash",
      readText: () => undefined,
    });

    expect(result.processes).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("/repo/processes/orders.compiled.json");
  });

  test("свежий артефакт загружается без предупреждений", () => {
    const artefactPath = "/repo/processes/orders.compiled.json";
    const prosePath = "/repo/processes/orders.md";
    const result = loadCompiledProcesses({
      targetId: "orders",
      processesDir: "/repo/processes",
      prosePaths: [prosePath],
      operationIds: OPERATION_IDS,
      model: "deepseek-flash",
      readText: reader({ [artefactPath]: serializeArtifact(ARTIFACT), [prosePath]: PROSE }),
    });

    expect(result.warnings).toEqual([]);
    expect(result.processes).toHaveLength(1);
    expect(result.processes[0]!.id).toBe("orders");
  });

  test("устаревшая проза остаётся в списке, но её warning называет устаревание", () => {
    const artefactPath = "/repo/processes/orders.compiled.json";
    const prosePath = "/repo/processes/orders.md";
    const changed = `${PROSE}\nНовое правило.\n`;
    const result = loadCompiledProcesses({
      targetId: "orders",
      processesDir: "/repo/processes",
      prosePaths: [prosePath],
      operationIds: OPERATION_IDS,
      model: "deepseek-flash",
      readText: reader({ [artefactPath]: serializeArtifact(ARTIFACT), [prosePath]: changed }),
    });

    expect(result.processes).toHaveLength(1);
    const warnings = result.processes[0]!.warnings.join(" ");
    expect(warnings).toContain("stale");
    expect(warnings).toContain("proseHash");
  });

  test("смена модели в конфиге делает артефакт устаревшим", () => {
    const artefactPath = "/repo/processes/orders.compiled.json";
    const prosePath = "/repo/processes/orders.md";
    const result = loadCompiledProcesses({
      targetId: "orders",
      processesDir: "/repo/processes",
      prosePaths: [prosePath],
      operationIds: OPERATION_IDS,
      model: "another-plan-model",
      readText: reader({ [artefactPath]: serializeArtifact(ARTIFACT), [prosePath]: PROSE }),
    });

    expect(result.processes[0]!.warnings.join(" ")).toContain("model");
  });

  test("битый артефакт назван по имени, цель всё равно загружается", () => {
    const artefactPath = "/repo/processes/orders.compiled.json";
    const result = loadCompiledProcesses({
      targetId: "orders",
      processesDir: "/repo/processes",
      prosePaths: ["/repo/processes/orders.md"],
      operationIds: OPERATION_IDS,
      model: "deepseek-flash",
      readText: reader({ [artefactPath]: "{\"version\": 1," }),
    });

    expect(result.processes).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(artefactPath);
    expect(result.warnings[0]).toContain("invalid");
  });

  test("шаг, называющий операцию вне профиля, остаётся, но помечается", () => {
    const artefactPath = "/repo/processes/orders.compiled.json";
    const prosePath = "/repo/processes/orders.md";
    const result = loadCompiledProcesses({
      targetId: "orders",
      processesDir: "/repo/processes",
      prosePaths: [prosePath],
      operationIds: ["GetOrder"],
      model: "deepseek-flash",
      readText: reader({ [artefactPath]: serializeArtifact(ARTIFACT), [prosePath]: PROSE }),
    });

    expect(result.processes[0]!.steps).toHaveLength(2);
    expect(result.processes[0]!.warnings.join(" ")).toContain("CreateRefund");
  });

  test("проза, изменившаяся до неузнаваемости, не подменяется молча", () => {
    const artefactPath = "/repo/processes/orders.compiled.json";
    const prosePath = "/repo/processes/orders.md";
    const result = loadCompiledProcesses({
      targetId: "orders",
      processesDir: "/repo/processes",
      prosePaths: [prosePath],
      operationIds: OPERATION_IDS,
      model: "deepseek-flash",
      readText: reader({ [artefactPath]: serializeArtifact(ARTIFACT), [prosePath]: "# Другое" }),
    });

    expect(result.processes[0]!.steps).toEqual(ARTIFACT.spec.steps);
    expect(result.processes[0]!.warnings.join(" ")).toContain("stale");
  });

  test("отсутствующая проза — предупреждение, а не исключение", () => {
    const artefactPath = "/repo/processes/orders.compiled.json";
    const result = loadCompiledProcesses({
      targetId: "orders",
      processesDir: "/repo/processes",
      prosePaths: ["/repo/processes/orders.md"],
      operationIds: OPERATION_IDS,
      model: "deepseek-flash",
      readText: reader({ [artefactPath]: serializeArtifact(ARTIFACT) }),
    });

    expect(result.processes).toHaveLength(1);
    expect(result.warnings.join(" ")).toContain("orders.md");
  });

  test("цель без processPaths не даёт ни процессов, ни предупреждений", () => {
    const result = loadCompiledProcesses({
      targetId: "empty",
      processesDir: "/repo/processes",
      prosePaths: [],
      operationIds: OPERATION_IDS,
      model: "deepseek-flash",
      readText: () => {
        throw new Error("must not read anything");
      },
    });

    expect(result).toEqual({ processes: [], warnings: [] });
  });

  test("реальная директория: битый файл на диске не бросает", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "orders.compiled.json"), "not json at all", "utf8");
      const result = loadCompiledProcesses({
        targetId: "orders",
        processesDir: dir,
        prosePaths: [join(dir, "orders.md")],
        operationIds: OPERATION_IDS,
        model: "deepseek-flash",
      });

      expect(result.processes).toEqual([]);
      expect(result.warnings[0]).toContain(join(dir, "orders.compiled.json"));
    });
  });
});

describe("loadTarget with committed artefacts", () => {
  test("petstore загружается, артефакт даёт шаги по реальным операциям", () => {
    const bundle = loadTarget("petstore", { log: () => undefined });

    expect(bundle.processes).toHaveLength(1);
    const process = bundle.processes[0]!;
    expect(process.id).toBe("petstore");
    const operations = new Set(bundle.operations.map((operation) => operation.id));
    for (const step of process.steps) {
      expect(operations.has(step.doneWhen.operationId)).toBe(true);
    }
    expect(process.warnings.filter((warning) => warning.includes("not a classified operation"))).toEqual(
      [],
    );
  });

  test("битый артефакт не мешает цели загрузиться: listTargets всё ещё отвечает", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "petstore.compiled.json"), "{ definitely not json", "utf8");
      const bundle = loadTarget("petstore", { processesDir: dir, log: () => undefined });

      expect(bundle.config.id).toBe("petstore");
      expect(bundle.operations.length).toBeGreaterThan(0);
      expect(bundle.processes).toEqual([]);
      expect((bundle.processWarnings ?? []).join(" ")).toContain(
        join(dir, "petstore.compiled.json"),
      );
      expect(listTargets()).toContain("petstore");
    });
  });
});

describe("cli", () => {
  const answer = JSON.stringify({
    id: "orders",
    title: "Возврат заказа",
    steps: [{ title: "Найти заказ", doneWhen: { operationId: "GetOrder" } }],
    rules: ["Возврат возможен только для доставленных заказов"],
    toolAffinity: ["GetOrder"],
    warnings: [],
  });

  test("пишет артефакт со стабильной формой и называет его в логе", async () => {
    await withTempDirAsync(async (dir) => {
      // The config comes from the real workspace; only the write is redirected, so
      // a test can never leave a stub artefact in the committed `processes/` dir.
      const log: string[] = [];
      await main(["compile", "--target", "petstore"], {
        log: (line) => log.push(line),
        processesDir: dir,
        complete: async () => answer,
      });

      const path = join(dir, "petstore.compiled.json");
      const text = readFileSync(path, "utf8");
      const artifact = JSON.parse(text) as CompiledProcessArtifact;
      expect(artifact.spec.id).toBe("petstore");
      expect(artifact.prosePath).toBe("processes/petstore.md");
      expect(artifact.proseHash).toBe(
        hashProse(readFileSync(join(workspaceRoot(), "processes", "petstore.md"), "utf8")),
      );
      expect(text.endsWith("\n")).toBe(true);
      expect(log.join("\n")).toContain(path);
    });
  });

  test("неизвестная цель — ошибка, называющая известные", async () => {
    await expect(main(["compile", "--target", "nope"], { complete: async () => answer })).rejects.toThrow(
      /unknown target: nope \(known: /,
    );
  });

  test("неизвестный флаг — ошибка с usage", () => {
    expect(() => parseArgs(["compile", "--wat", "x"])).toThrow(/unknown flag --wat/);
    expect(() => parseArgs(["merge"])).toThrow(/usage: processes:compile/);
  });

  test("цель без процессов — ошибка, а не пустой артефакт", async () => {
    await withTempDirAsync(async (dir) => {
      mkdirSync(join(dir, "config"), { recursive: true });
      writeFileSync(
        join(dir, "config", "empty.yaml"),
        [
          "id: empty",
          "title: Empty",
          "baseUrl: http://localhost:1",
          "openapi: ./specs/petstore.yaml",
          "models: { render: r, plan: p }",
          "allow: { methods: [GET], paths: [\"*\"] }",
        ].join("\n"),
        "utf8",
      );
      await expect(
        main(["compile", "--target", "empty"], { root: dir, complete: async () => answer }),
      ).rejects.toThrow(/declares no processes/);
    });
  });
});

describe("a broken artefact never takes the API down", () => {
  test("/api/session still answers for a target whose compiled artefact is corrupt", async () => {
    await withTempDirAsync(async (dir) => {
      writeFileSync(join(dir, "petstore.compiled.json"), "}{", "utf8");
      const sessions = createSessionStore();
      sessions.getOrCreate("broken-1", "petstore");
      const app = createServer(
        defaultDeps({
          target: (id) => loadTarget(id, { processesDir: dir, log: () => undefined }),
          sessions,
          now: () => 0,
        }),
      );

      const session = await app.request("/api/session?sessionId=broken-1");
      expect(session.status).toBe(200);
      const body = (await session.json()) as Record<string, unknown>;
      expect(body["targetId"]).toBe("petstore");
      expect(body["title"]).toBe("Swagger Petstore");
      expect(listTargets()).toContain("petstore");
    });
  });

describe("an unreadable artefact degrades like a corrupt one", () => {
  test("a path that exists but cannot be read is a warning, never a throw", () => {
    const dir = mkdtempSync(join(tmpdir(), "a2ui-art-"));
    try {
      // A directory where the artefact should be: existsSync is true and
      // readFileSync throws EISDIR, which used to escape loadTarget and 404
      // /api/session and /api/chat.
      mkdirSync(join(dir, artifactPath("", "petstore").replace(/^\/+/, "")));
      const loaded = loadCompiledProcesses({
        targetId: "petstore",
        processesDir: dir,
        prosePaths: [join(workspaceRoot(), "processes/petstore.md")],
        operationIds: SPEC.steps.map((step) => step.doneWhen.operationId),
        model: "deepseek-flash",
      });
      expect(loaded.processes).toHaveLength(0);
      expect(loaded.warnings).toHaveLength(1);
      expect(loaded.warnings[0]).toContain("unreadable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an unreadable prose file leaves the artefact loaded and warns about staleness", () => {
    const dir = mkdtempSync(join(tmpdir(), "a2ui-art-"));
    try {
      writeFileSync(join(dir, "petstore.compiled.json"), serializeArtifact(ARTIFACT), "utf8");
      mkdirSync(join(dir, "prose.md"));
      const loaded = loadCompiledProcesses({
        targetId: "petstore",
        processesDir: dir,
        prosePaths: [join(dir, "prose.md")],
        operationIds: SPEC.steps.map((step) => step.doneWhen.operationId),
        model: WANTED.model,
      });
      expect(loaded.processes).toHaveLength(1);
      expect(loaded.warnings.join(" ")).toContain("no readable prose");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
});
