/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { ProcessSpecSchema } from "../src/process";
import { createSession, type FormField } from "../src/session";
import type { DataGoalsPart } from "../src/stream";

describe("ProcessSpec", () => {
  test("разбирает шаги с doneWhen и необязательным resultPredicate", () => {
    const parsed = ProcessSpecSchema.parse({
      id: "refunds",
      title: "Возврат заказа",
      steps: [
        { title: "Найти заказ", doneWhen: { operationId: "GetOrder" } },
        {
          title: "Оформить возврат",
          doneWhen: {
            operationId: "CreateRefund",
            resultPredicate: "result.status === 'delivered'",
          },
        },
      ],
      rules: ["Сумма не может превышать стоимость заказа"],
      toolAffinity: ["CreateRefund"],
      warnings: [],
    });

    expect(parsed.steps.map((s) => s.doneWhen.operationId)).toEqual([
      "GetOrder",
      "CreateRefund",
    ]);
    expect(parsed.steps[1]!.doneWhen.resultPredicate).toBe("result.status === 'delivered'");
    expect(parsed.toolAffinity).toContain("CreateRefund");
  });

  test("пустые массивы подставляются по умолчанию, шаг без operationId отвергается", () => {
    const parsed = ProcessSpecSchema.parse({
      id: "x",
      title: "X",
      steps: [],
    });

    expect(parsed.rules).toEqual([]);
    expect(parsed.toolAffinity).toEqual([]);
    expect(parsed.warnings).toEqual([]);

    const invalid = ProcessSpecSchema.safeParse({
      id: "x",
      title: "X",
      steps: [{ title: "Шаг", doneWhen: {} }],
    });
    expect(invalid.success).toBe(false);
  });
});

describe("SessionState", () => {
  test("createSession заводит пустые коллекции и неизвестный health", () => {
    const session = createSession("petstore");

    expect(session.targetId).toBe("petstore");
    expect(session.id).toContain("petstore");
    expect(session.activeGoal).toBeNull();
    expect(session.datasets.size).toBe(0);
    expect(session.proposals.size).toBe(0);
    expect(session.health.status).toBe("unknown");
    expect(Date.parse(session.health.checkedAt)).not.toBeNaN();
    expect(session.screenContext).toEqual({ surfaceId: "main", selectedRef: null });
    expect(session.turns).toBe(0);
  });

  test("FormField принимает select с options и опускает отсутствующие поля", () => {
    const field: FormField = {
      name: "status",
      label: "Статус",
      type: "select",
      required: false,
      options: [
        { value: "available", label: "Доступен" },
        { value: "sold", label: "Продан" },
      ],
    };

    expect(field.options?.map((o) => o.value)).toEqual(["available", "sold"]);
    expect(field.default).toBeUndefined();
    expect(field.help).toBeUndefined();
  });
});

describe("DataGoalsPart", () => {
  test("несёт пилюли, активную цель и шаги с операцией", () => {
    const part: DataGoalsPart = {
      type: "data-goals",
      id: "goals",
      data: {
        goals: [{ id: "refunds", label: "Возврат" }],
        activeGoal: "refunds",
        steps: [{ title: "Найти заказ", done: true, operationId: "GetOrder" }],
      },
    };

    expect(part.data.steps[0]!.done).toBe(true);
    expect(part.data.steps[0]!.operationId).toBe("GetOrder");
  });
});
