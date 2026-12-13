import { describe, expect, test } from "bun:test";
import type { ApiProfile, ProcessSpec, ProcessStepState, SessionState } from "@a2ui/shared-protocol";
import { createSession } from "@a2ui/shared-protocol";
import { goalsPart } from "../src/orchestrator/chat";
import {
  activeProcessSteps,
  adoptDefaultGoal,
  assertPredicateShape,
  buildGoalPills,
  markProgress,
} from "../src/process/progress";

/**
 * Progress is derived from tool calls, never from a model judgement (spec §9.4).
 * Every fixture here is a compiled-looking `ProcessSpec`; the functions under
 * test take no clock, no socket and no provider, so a green run is a statement
 * about determinism.
 */

function step(title: string, operationId: string, resultPredicate?: string): ProcessSpec["steps"][number] {
  return {
    title,
    doneWhen: {
      operationId,
      ...(resultPredicate === undefined ? {} : { resultPredicate }),
    },
  };
}

const REFUND: ProcessSpec = {
  id: "refunds",
  title: "Возврат заказа",
  steps: [step("Найти заказ", "GetOrder"), step("Оформить возврат", "CreateRefund")],
  rules: ["Сумма не может превышать стоимость заказа"],
  toolAffinity: ["GetOrder", "CreateRefund"],
  warnings: [],
};

function withPredicate(operationId: string, predicate: string): ProcessSpec {
  return {
    ...REFUND,
    steps: [step("Найти заказ", "GetOrder"), step("Оформить возврат", operationId, predicate)],
  };
}

/** Same spec, but the predicate rides on the first step so a `GetOrder` call hits it. */
function withFirstStepPredicate(predicate: string): ProcessSpec {
  return { ...REFUND, steps: [step("Найти заказ", "GetOrder", predicate), REFUND.steps[1]!] };
}

function doneOf(state: readonly ProcessStepState[]): boolean[] {
  return state.map((entry) => entry.done);
}

const PROFILE: ApiProfile = {
  version: 1,
  targetId: "orders",
  specHash: "spec-hash",
  promptVersion: "v1",
  model: "m",
  generatedAt: "2026-01-01T00:00:00.000Z",
  groups: [
    { id: "store", title: "Store", purpose: "", operationIds: ["GetOrder"] },
    { id: "pets", title: "Pets", purpose: "", operationIds: ["GetOrder"] },
  ],
  operations: {},
};

describe("markProgress", () => {
  test("успешный вызов отмечает ровно свой шаг", () => {
    const after = markProgress(REFUND, [], { operationId: "GetOrder", result: { id: "42" } });

    expect(doneOf(after)).toEqual([true, false]);
    expect(after[0]!.title).toBe("Найти заказ");
    expect(after[0]!.operationId).toBe("GetOrder");
    expect(after[1]!.operationId).toBeUndefined();
  });

  test("несовпавший operationId не отмечает ничего", () => {
    const after = markProgress(REFUND, [], { operationId: "ListOrders", result: [] });
    expect(doneOf(after)).toEqual([false, false]);
  });

  test("resultPredicate false блокирует отметку, true разрешает", () => {
    const spec = withPredicate("CreateRefund", "result.status === 'delivered'");
    const pending = markProgress(spec, [], {
      operationId: "CreateRefund",
      result: { status: "pending" },
    });
    expect(pending[1]!.done).toBe(false);

    const delivered = markProgress(spec, [], {
      operationId: "CreateRefund",
      result: { status: "delivered" },
    });
    expect(delivered[1]!.done).toBe(true);
  });

  test("предикат, который бросает, считается false", () => {
    // `result.a.b` throws on `{}`; the shape is still legal, so evaluation is what
    // must catch it rather than the compile-time gate.
    const spec = withFirstStepPredicate("result.a.b === 1");
    const after = markProgress(spec, [], { operationId: "GetOrder", result: {} });
    expect(after[0]!.done).toBe(false);
  });

  test("предикат вне допустимой формы не исполняется даже если вернул бы true", () => {
    const spec = withFirstStepPredicate("result.status === 'x' || (globalThis.x = 1) === 1");
    const after = markProgress(spec, [], { operationId: "GetOrder", result: { status: "x" } });
    expect(after[0]!.done).toBe(false);
  });

  test("два вызова одной операции отмечают один шаг, а не два", () => {
    const twice: ProcessSpec = {
      ...REFUND,
      steps: [step("Первый список", "ListOrders"), step("Второй список", "ListOrders")],
    };
    const once = markProgress(twice, [], { operationId: "ListOrders", result: [] });
    expect(doneOf(once)).toEqual([true, false]);

    const again = markProgress(twice, once, { operationId: "ListOrders", result: [] });
    expect(doneOf(again)).toEqual([true, true]);

    const third = markProgress(twice, again, { operationId: "ListOrders", result: [] });
    expect(doneOf(third)).toEqual([true, true]);
  });

  test("уже отмеченный шаг не сбрасывается повтором", () => {
    const first = markProgress(REFUND, [], { operationId: "GetOrder", result: { id: "1" } });
    const failingPredicate = markProgress(
      withFirstStepPredicate("result.status === 'delivered'"),
      first,
      { operationId: "GetOrder", result: { status: "pending" } },
    );
    expect(failingPredicate[0]!.done).toBe(true);
  });

  test("состояние короче спецификации выравнивается по шагам", () => {
    const partial: ProcessStepState[] = [{ title: "Найти заказ", done: true, operationId: "GetOrder" }];
    const after = markProgress(REFUND, partial, { operationId: "CreateRefund", result: {} });
    expect(after.map((entry) => entry.title)).toEqual(["Найти заказ", "Оформить возврат"]);
    expect(doneOf(after)).toEqual([true, true]);
  });
});

describe("assertPredicateShape", () => {
  test("принимает сравнение поля результата с литералом", () => {
    expect(assertPredicateShape("result.status === 'delivered'")).toEqual({ ok: true });
    expect(assertPredicateShape("result.price > 0 && result.currency !== 'usd'")).toEqual({
      ok: true,
    });
    expect(assertPredicateShape("result.items[0].id >= 10 || result.ok === true")).toEqual({
      ok: true,
    });
  });

  test("принятый предикат действительно вычисляется", () => {
    const fn = new Function("result", "return (result.status === 'delivered')");
    expect(fn({ status: "delivered" })).toBe(true);
    expect(fn({ status: "pending" })).toBe(false);
  });

  test("отвергает вызов функции", () => {
    const decision = assertPredicateShape("fetch('http://x')");
    expect(decision.ok).toBe(false);
  });

  test("отвергает точку с запятой", () => {
    expect(assertPredicateShape("result.status === 'x'; result.other === 'y'").ok).toBe(false);
  });

  test("отвергает присваивание", () => {
    expect(assertPredicateShape("result.status = 'x'").ok).toBe(false);
  });

  test("отвергает слишком длинный предикат", () => {
    const long = `result.a === ${"1".repeat(220)}`;
    const decision = assertPredicateShape(long);
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toContain("200");
  });

  test("причина отказа называет, что именно не так", () => {
    const decision = assertPredicateShape("process.exit(1)");
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason.length).toBeGreaterThan(0);
  });
});

describe("buildGoalPills", () => {
  test("сначала пилюли процессов, затем групп, каждая по id", () => {
    const processes: ProcessSpec[] = [
      { ...REFUND, id: "refunds", title: "Возврат" },
      { ...REFUND, id: "pets", title: "Питомцы" },
    ];
    const pills = buildGoalPills(PROFILE, processes);

    expect(pills.map((pill) => pill.id)).toEqual(["pets", "refunds", "store"]);
    expect(pills.map((pill) => pill.kind)).toEqual(["process", "process", "group"]);
    expect(pills[0]!.label).toBe("Питомцы");
    expect(pills[2]!.label).toBe("Store");
  });

  test("коллизия id оставляет пилюлю процесса", () => {
    const processes: ProcessSpec[] = [{ ...REFUND, id: "pets", title: "Процесс питомцев" }];
    const pills = buildGoalPills(PROFILE, processes);
    const pets = pills.filter((pill) => pill.id === "pets");

    expect(pets).toHaveLength(1);
    expect(pets[0]!.kind).toBe("process");
    expect(pets[0]!.label).toBe("Процесс питомцев");
  });

  test("без профиля остаются только процессы, без процессов — только группы", () => {
    expect(buildGoalPills(undefined, [REFUND]).map((pill) => pill.id)).toEqual(["refunds"]);
    expect(buildGoalPills(PROFILE, []).map((pill) => pill.id)).toEqual(["pets", "store"]);
    expect(buildGoalPills(undefined, [])).toEqual([]);
  });
});

describe("activeProcessSteps", () => {
  test("активная цель-процесс отдаёт его шаги из прогресса", () => {
    const progress: Record<string, ProcessStepState[]> = {
      refunds: [{ title: "Найти заказ", done: true, operationId: "GetOrder" }],
    };
    const steps = activeProcessSteps([REFUND], progress, "refunds");
    expect(doneOf(steps)).toEqual([true, false]);
    expect(steps[1]!.title).toBe("Оформить возврат");
  });

  test("нет прогресса — все шаги false, а не undefined", () => {
    const steps = activeProcessSteps([REFUND], {}, "refunds");
    expect(steps).toHaveLength(2);
    expect(doneOf(steps)).toEqual([false, false]);
  });

  test("цель не называет процесс — шагов нет", () => {
    expect(activeProcessSteps([REFUND], {}, "pets")).toEqual([]);
    expect(activeProcessSteps([REFUND], {}, null)).toEqual([]);
  });
});

describe("goalsPart", () => {
  function session(activeGoal: string | null, progress: Record<string, ProcessStepState[]>): SessionState {
    const state = createSession("orders");
    state.activeGoal = activeGoal;
    state.processProgress = progress;
    return state;
  }

  test("отдаёт пилюли процессов и групп вместе с шагами активного процесса", () => {
    const part = goalsPart(
      session("refunds", {
        refunds: [{ title: "Найти заказ", done: true, operationId: "GetOrder" }],
      }),
      PROFILE,
      [REFUND],
    );

    expect(part.id).toBe("goals");
    expect(part.data.goals.map((pill) => pill.id)).toEqual(["refunds", "pets", "store"]);
    expect(part.data.activeGoal).toBe("refunds");
    expect(doneOf(part.data.steps)).toEqual([true, false]);
  });

  test("активная цель-группа не подменяет шаги процесса", () => {
    const part = goalsPart(session("store", {}), PROFILE, [REFUND]);
    expect(part.data.steps).toEqual([]);
    expect(part.data.goals.some((pill) => pill.id === "store")).toBe(true);
  });

  test("процесс без прогресса отдаёт все шаги невыполненными", () => {
    const part = goalsPart(session("refunds", {}), PROFILE, [REFUND]);
    expect(doneOf(part.data.steps)).toEqual([false, false]);
  });

describe("adoptDefaultGoal", () => {
  function session(activeGoal: string | null): SessionState {
    const state = createSession("orders");
    state.activeGoal = activeGoal;
    return state;
  }

  test("a target with exactly one process adopts it, so the rail shows steps before any click", () => {
    const state = session(null);
    expect(adoptDefaultGoal(state, [REFUND])).toBe(true);
    expect(state.activeGoal).toBe("refunds");
  });

  test("several processes leave the choice to the user", () => {
    const other = { ...REFUND, id: "inventory" };
    const state = session(null);
    expect(adoptDefaultGoal(state, [REFUND, other])).toBe(false);
    expect(state.activeGoal).toBeNull();
  });

  test("an existing goal is never overwritten", () => {
    const state = session("pets");
    expect(adoptDefaultGoal(state, [REFUND])).toBe(false);
    expect(state.activeGoal).toBe("pets");
  });

  test("no compiled processes leaves the goal null", () => {
    const state = session(null);
    expect(adoptDefaultGoal(state, [])).toBe(false);
    expect(state.activeGoal).toBeNull();
  });
});
});
