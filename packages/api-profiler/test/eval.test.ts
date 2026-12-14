import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertProfileMatchesSpec, barVerdict, evalMenu, loadQuestions, runEval } from "../src/eval";
import { parseSpec as parseSpecForTest } from "@a2ui/shared-protocol/openapi";
import type { EvalTool } from "../src/eval";

/**
 * Small enough to read at a glance: the harness only needs names and
 * descriptions, and the method/path bracket proves the prompt carries them.
 */
const TOOLS: readonly EvalTool[] = [
  {
    name: "findPetsByStatus",
    description: "Найти список питомцев с заданным статусом",
    method: "GET",
    path: "/pet/findByStatus",
  },
  {
    name: "getPetById",
    description: "Получить одного питомца по его id",
    method: "GET",
    path: "/pet/{petId}",
  },
  {
    name: "addPet",
    description: "Добавить нового питомца в магазин",
    method: "POST",
    path: "/pet",
  },
];

const FIXTURE = [
  '{"q":"покажи питомцев со статусом available","expect":"findPetsByStatus"}',
  '{"q":"покажи питомца с id 10","expect":"getPetById"}',
];

function questionsFile(lines: readonly string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "a2ui-eval-"));
  const path = join(dir, "questions.jsonl");
  writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
  return path;
}

function questionsText(lines: readonly string[]): string {
  return `${lines.join("\n")}\n`;
}

const reply = (operation: unknown): string => JSON.stringify({ operation });

describe("runEval", () => {
  test("считает точность и собирает провал с ожидаемым и полученным", async () => {
    const report = await runEval({
      targetId: "petstore",
      questionsPath: questionsFile(FIXTURE),
      tools: TOOLS,
      complete: async () => reply("getPetById"),
    });

    expect(report.total).toBe(2);
    expect(report.correct).toBe(1);
    expect(report.accuracy).toBe(0.5);
    expect(report.skipped).toEqual([]);
    expect(report.failures).toHaveLength(1);
    const failure = report.failures[0];
    expect(failure?.question).toBe("покажи питомцев со статусом available");
    expect(failure?.expected).toBe("findPetsByStatus");
    expect(failure?.got).toBe("getPetById");
  });

  test("верное ожидание для каждого вопроса не бросает", async () => {
    const answers: Record<string, string> = {
      "покажи питомцев со статусом available": "findPetsByStatus",
      "покажи питомца с id 10": "getPetById",
    };
    const report = await runEval({
      targetId: "petstore",
      questionsPath: questionsFile(FIXTURE),
      tools: TOOLS,
      complete: async (prompt) => {
        const question = Object.keys(answers).find((text) => prompt.user.includes(text));
        if (question === undefined) throw new Error("fixture question not in prompt");
        return reply(answers[question]);
      },
    });

    expect(report.total).toBe(2);
    expect(report.correct).toBe(2);
    expect(report.accuracy).toBe(1);
    expect(report.failures).toEqual([]);
  });

  test("ожидание не из меню — жёсткая ошибка, называющая его", async () => {
    const path = questionsFile(['{"q":"покажи питомцев","expect":"GetPetsByStatus"}']);
    let message = "";
    try {
      await runEval({
        targetId: "petstore",
        questionsPath: path,
        tools: TOOLS,
        complete: async () => reply("findPetsByStatus"),
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("GetPetsByStatus");
    expect(message).toContain("not offered");
  });

  test("ответ без JSON — got: null, и прогон идёт дальше", async () => {
    let call = 0;
    const report = await runEval({
      targetId: "petstore",
      questionsPath: questionsFile(FIXTURE),
      tools: TOOLS,
      complete: async () => {
        call += 1;
        return call === 1 ? "Я бы выбрал getPetById." : reply("getPetById");
      },
    });

    expect(report.total).toBe(2);
    expect(report.correct).toBe(1);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]?.got).toBeNull();
    expect(report.failures[0]?.expected).toBe("findPetsByStatus");
    const reason = report.failures[0]?.reason;
    expect(typeof reason).toBe("string");
    expect((reason ?? "").length).toBeGreaterThan(0);
  });

  test("ответ называет существующий, но не ожидаемый инструмент — провал с got", async () => {
    const path = questionsFile(['{"q":"покажи питомцев со статусом available","expect":"findPetsByStatus"}']);
    const report = await runEval({
      targetId: "petstore",
      questionsPath: path,
      tools: TOOLS,
      complete: async () => reply("addPet"),
    });

    expect(report.correct).toBe(0);
    expect(report.accuracy).toBe(0);
    expect(report.failures[0]?.got).toBe("addPet");
  });

  test("два названных инструмента — got это первый, балл не начисляется", async () => {
    const path = questionsFile(['{"q":"покажи питомца с id 10","expect":"getPetById"}']);
    const report = await runEval({
      targetId: "petstore",
      questionsPath: path,
      tools: TOOLS,
      complete: async () => reply(["getPetById", "addPet"]),
    });

    expect(report.correct).toBe(0);
    expect(report.failures[0]?.got).toBe("getPetById");
    expect(report.failures[0]?.expected).toBe("getPetById");
  });

  test("ответ называет инструмент, которого нет в меню, — got: null", async () => {
    const path = questionsFile(['{"q":"покажи питомца с id 10","expect":"getPetById"}']);
    const report = await runEval({
      targetId: "petstore",
      questionsPath: path,
      tools: TOOLS,
      complete: async () => reply("GetPet"),
    });

    expect(report.correct).toBe(0);
    expect(report.failures[0]?.got).toBeNull();
  });

  test("недоступный шлюз пропускает вопросы: accuracy 0, без NaN", async () => {
    const report = await runEval({
      targetId: "petstore",
      questionsPath: questionsFile(FIXTURE),
      tools: TOOLS,
      complete: async () => {
        throw new Error("llm 503: gateway down");
      },
    });

    expect(report.total).toBe(2);
    expect(report.correct).toBe(0);
    expect(report.accuracy).toBe(0);
    expect(Number.isNaN(report.accuracy)).toBe(false);
    expect(report.skipped).toHaveLength(2);
    expect(report.failures).toEqual([]);
    expect(report.skipped[0]?.reason).toContain("503");
  });

  test("пропущенный вопрос не входит в знаменатель точности", async () => {
    const path = questionsFile([
      '{"q":"первый вопрос","expect":"findPetsByStatus"}',
      '{"q":"второй вопрос","expect":"getPetById"}',
      '{"q":"третий вопрос","expect":"getPetById"}',
    ]);
    const report = await runEval({
      targetId: "petstore",
      questionsPath: path,
      tools: TOOLS,
      complete: async (prompt) => {
        if (prompt.user.includes("третий")) throw new Error("llm timeout");
        if (prompt.user.includes("первый")) return reply("findPetsByStatus");
        return reply("addPet");
      },
    });

    expect(report.total).toBe(3);
    expect(report.correct).toBe(1);
    expect(report.skipped).toHaveLength(1);
    expect(report.accuracy).toBe(0.5);
  });

  test("промпт содержит меню целиком, метод и путь, и сам вопрос", async () => {
    let seen: { system: string; user: string } | undefined;
    await runEval({
      targetId: "petstore",
      questionsPath: questionsFile(FIXTURE),
      tools: TOOLS,
      complete: async (prompt) => {
        if (seen === undefined) seen = prompt;
        return reply("getPetById");
      },
    });

    expect(seen).toBeDefined();
    // The menu is the system half on purpose: every question of a suite shares
    // it, so the gateway's prefix cache is paid once instead of per question.
    const { system, user } = seen ?? { system: "", user: "" };
    for (const tool of TOOLS) {
      expect(system).toContain(tool.name);
      expect(system).toContain(tool.description);
      expect(system).toContain(`${tool.method} ${tool.path}`);
    }
    expect(user).toContain("покажи питомцев со статусом available");
    expect(user).not.toContain("deletePet");
    expect(system).toContain("operation");
  });

  test("ответ в markdown-заборе разбирается", async () => {
    const path = questionsFile(['{"q":"покажи питомца с id 10","expect":"getPetById"}']);
    const report = await runEval({
      targetId: "petstore",
      questionsPath: path,
      tools: TOOLS,
      complete: async () => '```json\n{"operation":"getPetById"}\n```',
    });

    expect(report.correct).toBe(1);
    expect(report.accuracy).toBe(1);
  });
});

describe("loadQuestions", () => {
  test("читает q, expect и note, игнорируя пустые строки в конце", () => {
    const questions = loadQuestions(
      questionsText(['{"q":"а","expect":"findPetsByStatus","note":"why"}', '{"q":"б","expect":"addPet"}']),
    );
    expect(questions).toHaveLength(2);
    expect(questions[0]).toEqual({ q: "а", expect: "findPetsByStatus", note: "why" });
    expect(questions[1]).toEqual({ q: "б", expect: "addPet" });
  });

  test("битая строка отвергается с номером строки", () => {
    const text = questionsText([
      '{"q":"а","expect":"findPetsByStatus"}',
      '{"q":"б"}',
    ]);
    expect(() => loadQuestions(text)).toThrow(/line 2/);
  });

  test("невалидный JSON отвергается с номером строки", () => {
    const text = questionsText(['{"q":"а","expect":"findPetsByStatus"}', "{ не json"]);
    expect(() => loadQuestions(text)).toThrow(/line 2/);
  });

  test("опечатка в имени поля не проглатывается", () => {
    expect(() => loadQuestions(questionsText(['{"q":"а","expected":"findPetsByStatus"}']))).toThrow(
      /line 1/,
    );
  });

  test("пустой набор — ошибка, а не молчаливый ноль вопросов", () => {
    expect(() => loadQuestions("\n  \n")).toThrow(/empty/);
  });
});

/**
 * The committed suites are deliverables, so they are checked like data: every
 * expectation must resolve against the profile the target actually ships. A
 * question that names its own operation would also measure copying, not
 * selection, so the id must not appear in the text.
 */
describe("suites on disk", () => {
  const repoRoot = repoRootPath();

  function suite(name: string): { text: string; questions: ReturnType<typeof loadQuestions> } {
    const text = readFileSync(join(repoRoot, "evals", name), "utf8");
    return { text, questions: loadQuestions(text) };
  }

  test("petstore: 12-16 вопросов, каждое ожидание — id из профиля", () => {
    const profile = JSON.parse(
      readFileSync(join(repoRoot, "profiles", "petstore.json"), "utf8"),
    ) as { operations: Record<string, unknown> };
    const ids = Object.keys(profile.operations);
    const { questions } = suite("petstore.jsonl");

    expect(questions.length).toBeGreaterThanOrEqual(12);
    expect(questions.length).toBeLessThanOrEqual(16);
    for (const question of questions) {
      expect(ids).toContain(question.expect);
      for (const id of ids) {
        expect(question.q.toLowerCase()).not.toContain(id.toLowerCase());
      }
    }
  });

  test("orders: 6-8 вопросов только по операциям мока", () => {
    const ordersIds = ["ListOrders", "GetOrder", "UpdateOrder", "CreateRefund", "ListRefunds"];
    const { questions } = suite("orders.jsonl");

    expect(questions.length).toBeGreaterThanOrEqual(6);
    expect(questions.length).toBeLessThanOrEqual(8);
    for (const question of questions) {
      expect(ordersIds).toContain(question.expect);
    }
  });

  test("ни один набор не пиннит выдуманные plan-ом id", () => {
    for (const name of ["petstore.jsonl", "orders.jsonl"]) {
      const { questions } = suite(name);
      for (const question of questions) {
        expect(question.expect).not.toBe("GetPetsByStatus");
        expect(question.expect).not.toBe("GetPet");
        expect(question.expect).not.toBe("AddPet");
      }
    }
  });
});

/**
 * `evalMenu` replicates the server's filtering. Its value is that the harness
 * offers what the server offers, so these tests pin the parts that would
 * silently diverge: a liveness path, a hidden or noise operation, the allow
 * block, the profile description, and the collision refusal.
 */
describe("evalMenu", () => {
  const operation = (
    id: string,
    method: string,
    path: string,
    summary = "",
    description = "",
  ) => ({ id, method, path, summary, description, parameters: [] });

  const openAllow = { methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], paths: ["*"] };

  function profile(
    operations: Record<string, Partial<Record<string, unknown>>>,
  ): NonNullable<Parameters<typeof evalMenu>[0]["profile"]> {
    return {
      version: 1,
      targetId: "t",
      specHash: "h",
      promptVersion: "p",
      model: "m",
      generatedAt: "2026-01-01T00:00:00.000Z",
      groups: [{ id: "g", title: "G", purpose: "", operationIds: Object.keys(operations) }],
      operations: Object.fromEntries(
        Object.entries(operations).map(([id, extra]) => [
          id,
          {
            id,
            method: "GET",
            path: "/x",
            usefulness: "core",
            effect: "read",
            adminOnly: false,
            requires: [],
            when: "Сделать что-то",
            not: "",
            aliases: [],
            intents: [],
            ...extra,
          },
        ]),
      ),
    };
  }

  test("служебный путь отбрасывается: openapi.json и auth-сегмент", () => {
    // The sharpest unpinned rule: without it the model would see `/openapi.json`
    // and `/auth/logout`, a menu richer than production offers.
    const menu = evalMenu({
      operations: [
        operation("OpenApi", "GET", "/openapi.json"),
        operation("Logout", "GET", "/auth/logout"),
        operation("Kept", "GET", "/pet"),
      ],
      allow: openAllow,
    });
    expect(menu.map((tool) => tool.name)).toEqual(["Kept"]);
  });

  test("статус служебный только как последний сегмент, без {param} перед ним и не глубже трёх", () => {
    // Verified against the real `classifyOperations`: `/orders/{id}/status` stays
    // business (a status *of* a record is data), while a bare `/status` is liveness.
    const menu = evalMenu({
      operations: [
        operation("Terminal", "GET", "/orders/{id}/status"),
        operation("Deep", "GET", "/a/b/c/d/status"),
        operation("Bare", "GET", "/status"),
      ],
      allow: openAllow,
    });
    expect(menu.map((tool) => tool.name)).toEqual(["Terminal", "Deep"]);
  });

  test("длинное описание обрезается до 300 символов с многоточием", () => {
    const long = "слово ".repeat(80);
    const menu = evalMenu({
      operations: [operation("Long", "GET", "/long", long, long)],
      allow: openAllow,
    });
    const description = menu[0]?.description ?? "";
    expect(description.length).toBeLessThanOrEqual(300);
    expect(description.endsWith("…")).toBe(true);
  });

  test("liveness-путь не попадает в меню", () => {
    const menu = evalMenu({
      operations: [operation("Health", "GET", "/health"), operation("Ping", "GET", "/api/v3/status")],
      allow: openAllow,
    });
    expect(menu).toEqual([]);
  });

  test("скрытая и шумная операция отбрасывается, а не прячется в меню", () => {
    const menu = evalMenu({
      operations: [
        operation("Hidden", "GET", "/hidden"),
        operation("Noise", "GET", "/noise"),
        operation("Kept", "GET", "/kept"),
      ],
      profile: profile({
        Hidden: { hidden: true },
        Noise: { usefulness: "noise" },
        Kept: {},
      }),
      allow: openAllow,
    });
    expect(menu.map((tool) => tool.name)).toEqual(["Kept"]);
  });

  test("allow сужает меню по методу и пути", () => {
    const menu = evalMenu({
      operations: [operation("Get", "GET", "/a"), operation("Post", "POST", "/a"), operation("Deep", "GET", "/a/b")],
      allow: { methods: ["GET"], paths: ["/a"] },
    });
    expect(menu.map((tool) => tool.name)).toEqual(["Get"]);
  });

  test("профильное описание — when, NOT и notes; без профиля берётся описание спеки", () => {
    const menu = evalMenu({
      operations: [operation("Get", "GET", "/a", "Summary", "Spec text")],
      profile: profile({ Get: { when: "Читает A", not: "НЕ пишет" } }),
      allow: openAllow,
    });
    expect(menu[0]?.description).toBe("Читает A\nNOT: НЕ пишет");

    const fallback = evalMenu({
      operations: [operation("Get", "GET", "/a", "Summary", "Spec text")],
      allow: openAllow,
    });
    expect(fallback[0]?.description).toBe("Summary Spec text");
  });

  test("коллизия имён — ошибка, а не монета вместо замера", () => {
    expect(() =>
      evalMenu({
        operations: [operation("A.B", "GET", "/a"), operation("A_B", "GET", "/b")],
        allow: openAllow,
      }),
    ).toThrow(/both become tool name/);
  });

  test("меню для реальной спеки petstore совпадает с профилем по именам", () => {
    const specText = readFileSync(join(repoRootPath(), "specs", "petstore.yaml"), "utf8");
    const profileValue = JSON.parse(
      readFileSync(join(repoRootPath(), "profiles", "petstore.json"), "utf8"),
    );
    const { operations } = parseSpecForTest(specText);
    const menu = evalMenu({ operations, profile: profileValue, allow: openAllow });
    const profileIds = Object.keys(profileValue?.operations ?? {});
    expect(menu.map((tool) => tool.name).sort()).toEqual([...profileIds].sort());
  });
});

describe("barVerdict", () => {
  const report = (over: { correct: number; total: number; skipped: number }) => ({
    targetId: "t",
    total: over.total,
    correct: over.correct,
    accuracy: over.total - over.skipped === 0 ? 0 : over.correct / (over.total - over.skipped),
    failures: [],
    skipped: Array.from({ length: over.skipped }, (_, index) => ({
      question: `q${index}`,
      reason: "gateway",
    })),
  });

  test("a full run at or above the bar passes", () => {
    expect(barVerdict(report({ correct: 16, total: 16, skipped: 0 }))).toEqual({ kind: "pass" });
  });

  test("a full run below the bar fails", () => {
    expect(barVerdict(report({ correct: 14, total: 16, skipped: 0 }))).toEqual({ kind: "fail" });
  });

  test("a run with any skip is not measured, even at 100% of what answered", () => {
    // 9 of 16 answered, all right: the per-question accuracy is 1.0, and certifying
    // the target's acceptance bar from that is the misreport this guards against.
    expect(barVerdict(report({ correct: 9, total: 16, skipped: 7 }))).toEqual({
      kind: "not-measured",
      skipped: 7,
      total: 16,
    });
  });

  test("all-skipped is not measured rather than a pass on zero questions", () => {
    expect(barVerdict(report({ correct: 0, total: 16, skipped: 16 }))).toEqual({
      kind: "not-measured",
      skipped: 16,
      total: 16,
    });
  });
});

describe("assertProfileMatchesSpec", () => {
  const ops = [{ id: "ListOrders" }, { id: "GetOrder" }];

  const profile = (ids: readonly string[]) => ({
    version: 1 as const,
    targetId: "t",
    specHash: "h",
    promptVersion: "p",
    model: "m",
    generatedAt: "2026-01-01T00:00:00.000Z",
    groups: [{ id: "g", title: "G", purpose: "", operationIds: [...ids] }],
    operations: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          id,
          method: "GET",
          path: `/x/${id}`,
          usefulness: "core" as const,
          effect: "read" as const,
          adminOnly: false,
          requires: [],
          when: "Do it",
          not: "",
          aliases: [],
          intents: [],
        },
      ]),
    ),
  });

  test("a profile that covers the spec is accepted", () => {
    expect(() => assertProfileMatchesSpec(profile(["ListOrders", "GetOrder"]), ops, "p.json")).not.toThrow();
  });

  test("a profile missing an operation is refused, naming it", () => {
    // The server would not start on this, so an eval that accepted it would score a
    // menu production never offers.
    expect(() => assertProfileMatchesSpec(profile(["ListOrders"]), ops, "profiles/x.json")).toThrow(
      /profiles\/x\.json does not match the spec.*GetOrder/,
    );
  });

  test("a profile carrying an operation the spec lacks is refused", () => {
    expect(() =>
      assertProfileMatchesSpec(profile(["ListOrders", "GetOrder", "Ghost"]), ops, "p.json"),
    ).toThrow(/Ghost/);
  });
});

function repoRootPath(): string {
  return join(import.meta.dir, "..", "..", "..");
}
