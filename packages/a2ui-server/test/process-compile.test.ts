import { beforeEach, describe, expect, test } from "bun:test";
import type { ProcessSpec } from "@a2ui/shared-protocol";
import {
  COMPILE_PROMPT_VERSION,
  clearCompileCache,
  compileProcess,
} from "../src/process/compile";
import type { CompileInput, CompileOperation } from "../src/process/compile";

// The cache is module-level and keyed by inputs, so two tests that use the same
// prose/model with different fake answers would otherwise see the first answer.
beforeEach(() => clearCompileCache());

/**
 * The compiler is offline by definition (spec §1.7): the completion is injected,
 * so every test here is a statement about prompt, validation and cache decisions
 * rather than about a provider.
 */

const OPERATIONS: CompileOperation[] = [
  { id: "GetOrder", method: "GET", path: "/orders/{id}", summary: "Get one order" },
  { id: "CreateRefund", method: "POST", path: "/refunds", summary: "Create a refund" },
  { id: "ListOrders", method: "GET", path: "/orders", summary: "List orders" },
];

const REFUND_PROSE = [
  "# Возврат заказа",
  "",
  "Сначала найди заказ по его номеру и покажи кратко статус и сумму.",
  "Возврат возможен только для доставленных заказов.",
  "Сумма не может превышать стоимость заказа.",
  "Перед созданием покажи пользователю, что изменится.",
].join("\n");

interface CompiledAnswer {
  id?: unknown;
  title?: unknown;
  steps?: unknown;
  rules?: unknown;
  toolAffinity?: unknown;
  warnings?: unknown;
}

/** A full, well-formed model answer for the refund prose. */
function refundAnswer(overrides: CompiledAnswer = {}): CompiledAnswer {
  return {
    id: "refunds",
    title: "Возврат заказа",
    steps: [
      { title: "Найти заказ", doneWhen: { operationId: "GetOrder" } },
      {
        title: "Оформить возврат",
        doneWhen: { operationId: "CreateRefund", resultPredicate: "result.status === 'created'" },
      },
    ],
    rules: [
      "Возврат возможен только для доставленных заказов",
      "Сумма не может превышать стоимость заказа",
    ],
    toolAffinity: ["GetOrder", "CreateRefund"],
    warnings: [],
    ...overrides,
  };
}

interface Fake {
  complete: CompileInput["complete"];
  calls: Array<{ system: string; user: string }>;
}

function fakeComplete(answer: unknown, options: { raw?: boolean } = {}): Fake {
  const calls: Array<{ system: string; user: string }> = [];
  return {
    calls,
    complete: async (request) => {
      calls.push(request);
      if (options.raw === true) return String(answer);
      return JSON.stringify(answer);
    },
  };
}

function input(fake: Fake, overrides: Partial<CompileInput> = {}): CompileInput {
  return {
    id: "refunds",
    prose: REFUND_PROSE,
    operations: OPERATIONS,
    complete: fake.complete,
    model: "deepseek-flash",
    ...overrides,
  };
}

function stepOperations(spec: ProcessSpec): string[] {
  return spec.steps.map((step) => step.doneWhen.operationId);
}

describe("prompt", () => {
  test("перечисляет разрешённые операции с method, path и summary", async () => {
    const fake = fakeComplete(refundAnswer());
    await compileProcess(input(fake));

    const system = fake.calls[0]!.system;
    for (const operation of OPERATIONS) {
      const line = new RegExp(
        `${operation.id}[^\\n]*${operation.method}[^\\n]*${operation.path}[^\\n]*${operation.summary}`,
      );
      expect(system).toMatch(line);
    }
  });

  test("требует один JSON-объект формы ProcessSpec и отвод для неясностей в warnings", async () => {
    const fake = fakeComplete(refundAnswer());
    await compileProcess(input(fake));

    const system = fake.calls[0]!.system;
    expect(system).toContain("JSON");
    expect(system).toContain("ProcessSpec");
    expect(system).toContain("warnings");
    expect(system).toContain("operationId");
    expect(fake.calls[0]!.user).toContain("Сумма не может превышать стоимость заказа");
  });

  test("версия промпта вынесена константой", () => {
    expect(COMPILE_PROMPT_VERSION).toBe("process-compile/v3");
  });
});

describe("compileProcess", () => {
  test("проза превращается в шаги, правила и affinity", async () => {
    const fake = fakeComplete(refundAnswer());
    const spec = await compileProcess(input(fake));

    expect(stepOperations(spec)).toEqual(["GetOrder", "CreateRefund"]);
    expect(spec.rules.join(" ")).toContain("Сумма не может превышать стоимость заказа");
    expect(spec.toolAffinity).toContain("CreateRefund");
    expect(spec.warnings).toEqual([]);
    expect(spec.id).toBe("refunds");
    expect(spec.title).toBe("Возврат заказа");
  });

  test("неясный ответ даёт warnings и не бросает", async () => {
    const fake = fakeComplete({ title: "Что-то", steps: [] });
    const spec = await compileProcess(input(fake));

    expect(spec.warnings.length).toBeGreaterThan(0);
    expect(spec.steps).toEqual([]);
    expect(spec.id).toBe("refunds");
  });

  test("пустой объект не бросает и подставляет заголовок из прозы", async () => {
    const fake = fakeComplete({});
    const spec = await compileProcess(input(fake));

    expect(spec.title).toBe("Возврат заказа");
    expect(spec.steps).toEqual([]);
    expect(spec.warnings.length).toBeGreaterThan(0);
  });

  test("шаг с неизвестной операцией выпадает и называется в warnings", async () => {
    const fake = fakeComplete(
      refundAnswer({
        steps: [
          { title: "Найти заказ", doneWhen: { operationId: "GetOrder" } },
          { title: "Удалить заказ", doneWhen: { operationId: "DeleteOrder" } },
        ],
      }),
    );
    const spec = await compileProcess(input(fake));

    expect(stepOperations(spec)).toEqual(["GetOrder"]);
    expect(spec.warnings.some((warning) => warning.includes("DeleteOrder"))).toBe(true);
  });

  test("недопустимый предикат выпадает в warnings, шаг остаётся", async () => {
    const fake = fakeComplete(
      refundAnswer({
        steps: [
          {
            title: "Оформить возврат",
            doneWhen: {
              operationId: "CreateRefund",
              resultPredicate: "fetch('http://evil.test') && result.ok === true",
            },
          },
        ],
      }),
    );
    const spec = await compileProcess(input(fake));

    expect(stepOperations(spec)).toEqual(["CreateRefund"]);
    expect(spec.steps[0]!.doneWhen.resultPredicate).toBeUndefined();
    expect(spec.warnings.some((warning) => warning.includes("resultPredicate"))).toBe(true);
  });

  test("допустимый предикат сохраняется при шаге", async () => {
    const fake = fakeComplete(refundAnswer());
    const spec = await compileProcess(input(fake));

    expect(spec.steps[1]!.doneWhen.resultPredicate).toBe("result.status === 'created'");
    expect(spec.warnings).toEqual([]);
  });

  test("не-JSON от модели даёт пустые шаги, warning и не бросает", async () => {
    const fake = fakeComplete("Извините, не могу разобрать этот регламент.", { raw: true });
    const spec = await compileProcess(input(fake));

    expect(spec.steps).toEqual([]);
    expect(spec.warnings.length).toBeGreaterThan(0);
    expect(spec.id).toBe("refunds");
    expect(spec.title).toBe("Возврат заказа");
  });

  test("ответ в markdown-ограде всё равно разбирается", async () => {
    const fake = fakeComplete("```json\n" + JSON.stringify(refundAnswer()) + "\n```", { raw: true });
    const spec = await compileProcess(input(fake));

    expect(stepOperations(spec)).toEqual(["GetOrder", "CreateRefund"]);
  });

  test("warnings модели сохраняются рядом с предупреждениями компилятора", async () => {
    const fake = fakeComplete(
      refundAnswer({
        warnings: ["Сумма возврата не названа"],
        steps: [{ title: "Шаг", doneWhen: { operationId: "Nope" } }],
      }),
    );
    const spec = await compileProcess(input(fake));

    expect(spec.warnings).toContain("Сумма возврата не названа");
    expect(spec.warnings.some((warning) => warning.includes("Nope"))).toBe(true);
  });

  test("неизвестная affinity отбрасывается и называется в warnings", async () => {
    const fake = fakeComplete(
      refundAnswer({ toolAffinity: ["GetOrder", "CreateRefund", "DeleteOrder", "GetOrder"] }),
    );
    const spec = await compileProcess(input(fake));

    expect(spec.toolAffinity).toEqual(["CreateRefund", "GetOrder"]);
    expect(spec.warnings.some((warning) => warning.includes("DeleteOrder"))).toBe(true);
  });

  test("id модели не перетирает id цели и не засоряет warnings", async () => {
    const fake = fakeComplete(refundAnswer({ id: "something-else" }));
    const spec = await compileProcess(input(fake));

    expect(spec.id).toBe("refunds");
    expect(spec.warnings).toEqual([]);
  });
});

describe("cache", () => {
  test("два одинаковых вызова обращаются к complete один раз", async () => {
    clearCompileCache();
    const fake = fakeComplete(refundAnswer());
    await compileProcess(input(fake));
    await compileProcess(input(fake));

    expect(fake.calls).toHaveLength(1);
  });

  test("кэш отдаёт независимую копию, а не общий объект", async () => {
    clearCompileCache();
    const fake = fakeComplete(refundAnswer());
    const first = await compileProcess(input(fake));
    first.rules.push("мутация");
    first.steps.pop();

    const second = await compileProcess(input(fake));
    expect(fake.calls).toHaveLength(1);
    expect(second.rules).not.toContain("мутация");
    expect(second.steps).toHaveLength(2);
  });

  test("смена модели вызывает complete заново", async () => {
    clearCompileCache();
    const fake = fakeComplete(refundAnswer());
    await compileProcess(input(fake));
    await compileProcess(input(fake, { model: "another-model" }));

    expect(fake.calls).toHaveLength(2);
  });

  test("смена списка операций вызывает complete заново", async () => {
    clearCompileCache();
    const fake = fakeComplete(refundAnswer());
    await compileProcess(input(fake));
    await compileProcess(input(fake, { operations: OPERATIONS.slice(0, 2) }));

    expect(fake.calls).toHaveLength(2);
  });

  test("смена прозы и clearCompileCache тоже вызывают complete заново", async () => {
    clearCompileCache();
    const fake = fakeComplete(refundAnswer());
    await compileProcess(input(fake));
    await compileProcess(input(fake, { prose: `${REFUND_PROSE}\n\nДополнительное правило.` }));
    clearCompileCache();
    await compileProcess(input(fake));

    expect(fake.calls).toHaveLength(3);
  });

  test("порядок операций не меняет ключ", async () => {
    clearCompileCache();
    const fake = fakeComplete(refundAnswer());
    await compileProcess(input(fake));
    await compileProcess(input(fake, { operations: [...OPERATIONS].reverse() }));

    expect(fake.calls).toHaveLength(1);
  });

describe("compileProcess: a refresh step cannot tick before its cause", () => {
  test("a plain repeat separated from its first use by another operation is dropped with a warning", async () => {
    const fake = fakeComplete(
      refundAnswer({
        steps: [
          { title: "Найти заказ", doneWhen: { operationId: "GetOrder" } },
          {
            title: "Оформить возврат",
            doneWhen: { operationId: "CreateRefund", resultPredicate: "result.status === 'created'" },
          },
          // The refresh-after-write shape: its call arrives after the write, so a
          // plain step here would tick on the earlier GetOrder call instead.
          { title: "Обновить карточку заказа", doneWhen: { operationId: "GetOrder" } },
        ],
      }),
    );

    const spec = await compileProcess(input(fake));

    expect(spec.steps.map((step) => step.doneWhen.operationId)).toEqual(["GetOrder", "CreateRefund"]);
    expect(spec.warnings.join(" ")).toContain("repeats operation \"GetOrder\"");
  });

  test("two adjacent plain steps on one read are two legitimate checkpoints", async () => {
    const fake = fakeComplete(
      refundAnswer({
        steps: [
          { title: "Показать доступные заказы", doneWhen: { operationId: "ListOrders" } },
          { title: "Показать ещё страницу", doneWhen: { operationId: "ListOrders" } },
        ],
      }),
    );

    const spec = await compileProcess(input(fake));

    expect(spec.steps).toHaveLength(2);
    expect(spec.warnings.join(" ")).not.toContain("repeats operation");
  });

  test("a repeat that carries a predicate is kept: it can be told apart from the earlier call", async () => {
    const fake = fakeComplete(
      refundAnswer({
        steps: [
          { title: "Найти заказ", doneWhen: { operationId: "GetOrder" } },
          {
            title: "Проверить, что заказ доставлен",
            doneWhen: { operationId: "GetOrder", resultPredicate: "result.status === 'delivered'" },
          },
        ],
      }),
    );

    const spec = await compileProcess(input(fake));

    expect(spec.steps).toHaveLength(2);
    expect(spec.steps[1]?.doneWhen.resultPredicate).toBe("result.status === 'delivered'");
  });

  test("the prompt numbers its rules without gaps", async () => {
    const fake = fakeComplete(refundAnswer());
    await compileProcess(input(fake));

    const system = fake.calls[0]!.system;
    const numbers = [...system.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]));
    expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});
});
