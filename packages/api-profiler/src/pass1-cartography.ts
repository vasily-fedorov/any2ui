import { GroupSchema, OperationProfileSchema } from "@a2ui/shared-protocol";
import type { ApiGroup, OperationProfile } from "@a2ui/shared-protocol";
import { z } from "zod";
import { chunk } from "./chunk";
import type { Llm } from "./llm";
import type { OperationInput } from "./parse-spec";

/** Bumped whenever the prompt text changes; part of the profile cache key. */
export const PASS1_PROMPT_VERSION = "pass1-v2";

export const PASS1_CHUNK_SIZE = 60;
export const PASS1_MAX_TOKENS = 24000;

/** Longest `notes` pass 1 accepts; anything longer is truncated, not rejected. */
export const PASS1_NOTES_LIMIT = 120;

export type Pass1Operations = Record<string, Partial<OperationProfile>>;

export interface Pass1Result {
  groups: ApiGroup[];
  operations: Pass1Operations;
}

/**
 * Pass 1 asks for everything except `when`/`not` (those are pass 2's job), so
 * the response type is *derived* from the shared contract rather than copied:
 * a field added to `OperationProfileSchema` flows through automatically.
 *
 * Deliberately excluded:
 * - `when`/`not` — pass 2's output; emitting them here would be fabricated.
 * - `method`/`path` — spec-derived; the model never sees or returns them.
 * - `manual`/`hidden` — reserved for human overrides in
 *   `profiles/<target>.overrides.json`. They are re-declared as `z.never()`
 *   rather than merely omitted, so a model that invents them is *rejected*
 *   (triggering the existing retry) instead of having the fields stripped
 *   silently — an inventing model is a signal, not noise to hide.
 *
 * The three arrays are re-declared via `removeDefault()`: the shared contract
 * defaults them to `[]`, but in a model response a missing array means the
 * model skipped required work and must fail the schema and retry.
 *
 * `notes` stays tolerant of `null` and overlong text because models express
 * "no note" that way and padding a sentence is not worth a retry; `pass1`
 * normalizes `null` to absent and truncates the rest.
 */
const Pass1OperationSchema = OperationProfileSchema.omit({
  method: true,
  path: true,
  when: true,
  not: true,
  manual: true,
  hidden: true,
}).extend({
  requires: OperationProfileSchema.shape.requires.removeDefault(),
  aliases: OperationProfileSchema.shape.aliases.removeDefault(),
  intents: OperationProfileSchema.shape.intents.removeDefault(),
  notes: z.string().nullish(),
  manual: z.never({
    message: "manual is a human override; do not emit it",
  }).optional(),
  hidden: z.never({
    message: "hidden is a human override; do not emit it",
  }).optional(),
});

const Pass1ResponseSchema = z.object({
  groups: z.array(GroupSchema),
  operations: z.array(Pass1OperationSchema),
});

type Pass1Response = z.infer<typeof Pass1ResponseSchema>;

export const PASS1_SYSTEM_PROMPT = `Ты — картограф HTTP API. На вход получаешь операции OpenAPI-спеки.
Твоя задача — разложить их по группам и разметить каждую операцию.

Требования, обязательные к исполнению:
1. Покрой КАЖДУЮ операцию из входа ровно один раз: ни одна не пропущена, ни одна не повторена.
2. Каждая операция входит ровно в одну группу; группы должны покрывать все операции.
   У каждой группы ОБЯЗАТЕЛЬНО есть непустой массив operationIds — без него группа бессмысленна.
3. Группа — это домен (сущность), а не CRUD-глагол: "pets", "store", "users".
4. usefulness: core — основной сценарий пользователя; common — нужен часто; rare — нужен редко;
   noise — внутреннее/служебное/health/metrics/служебная авторизация, до которого пользователю нет дела.
5. effect: read — чтение, create — создание, update — изменение, delete — удаление.
6. adminOnly: true только если в описании явно есть админ-права или служебный контур.
7. requires: права/скоупы, названные в описании. Нет упоминаний — пустой массив.
8. aliases: 3–5 коротких ключей на русском и английском (по которым пользователь может искать).
9. intents: 1–3 фразы, как пользователь скажет вслух.
10. notes: только неочевидное, ≤120 символов, одна строка. Нечего сказать — не передавай поле.
11. Поля when и not НЕ заполняй — это следующий проход. Никаких when/not в ответе.
12. Не выдумывай операции, которых нет во входе, и не переименовывай id.
13. Поле body: null означает, что у операции нет JSON-тела (или тело не JSON). Не придумывай поля тела.

Формат ответа — только JSON-объект, без markdown:
{"groups":[{"id":"pets","title":"Питомцы","purpose":"...","operationIds":["..."]}],
 "operations":[{"id":"...","usefulness":"core","effect":"read","adminOnly":false,
                "requires":[],"aliases":["..."],"intents":["..."],"notes":"..."}]}`;

interface PromptOperation {
  id: string;
  method: string;
  path: string;
  summary: string;
  description: string;
  parameters: string[];
  body: { required: string[]; properties: string[] } | null;
}

function toPromptOperation(op: OperationInput): PromptOperation {
  return {
    id: op.id,
    method: op.method,
    path: op.path,
    summary: op.summary,
    description: op.description,
    parameters: op.parameters.map((parameter) =>
      parameter.required ? `${parameter.name}*` : parameter.name,
    ),
    body:
      op.bodySchema === undefined
        ? null
        : {
            required: op.bodySchema.required,
            properties: Object.keys(op.bodySchema.properties).sort(),
          },
  };
}

interface RepairHint {
  missing: string[];
  invented: string[];
  structural: string[];
}

function buildUserPrompt(operations: OperationInput[], repair?: RepairHint): string {
  const header = `Разложи по группам и разметь ${operations.length} операций ниже.`;
  const repairs =
    repair === undefined
      ? []
      : [
          "Предыдущий ответ отвергнут:",
          ...repair.missing.map((id) => `- не покрыт id: ${id}`),
          ...repair.invented.map((id) => `- выдуман id, которого нет во входе: ${id}`),
          ...repair.structural.map((problem) => `- структура ответа: ${problem}`),
          "Верни ПОЛНЫЙ ответ заново: все группы с непустым operationIds, все операции из входа.",
        ];
  return [header, ...repairs, "", "Операции:", JSON.stringify(operations.map(toPromptOperation), null, 1)].join(
    "\n",
  );
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

interface ChunkCheck {
  response: Pass1Response;
  missing: string[];
  invented: string[];
  duplicated: string[];
  ungrouped: string[];
  multiplyGrouped: string[];
}

function checkChunk(ops: OperationInput[], response: Pass1Response): ChunkCheck {
  const expected = new Set(ops.map((op) => op.id));
  const returned = response.operations.map((operation) => operation.id);
  const counts = new Map<string, number>();
  for (const id of returned) counts.set(id, (counts.get(id) ?? 0) + 1);

  const grouped = new Map<string, number>();
  const unknownInGroups: string[] = [];
  for (const group of response.groups) {
    for (const id of group.operationIds) {
      grouped.set(id, (grouped.get(id) ?? 0) + 1);
      if (!expected.has(id)) unknownInGroups.push(id);
    }
  }

  return {
    response,
    missing: uniqueSorted([...expected].filter((id) => !counts.has(id))),
    invented: uniqueSorted([
      ...returned.filter((id) => !expected.has(id)),
      ...unknownInGroups,
    ]),
    duplicated: uniqueSorted([...counts].filter(([, n]) => n > 1).map(([id]) => id)),
    ungrouped: uniqueSorted([...expected].filter((id) => !grouped.has(id))),
    multiplyGrouped: uniqueSorted([...grouped].filter(([, n]) => n > 1).map(([id]) => id)),
  };
}

function failures(check: ChunkCheck): RepairHint {
  return {
    missing: uniqueSorted([...check.missing, ...check.ungrouped]),
    invented: check.invented,
    structural: [
      ...check.duplicated.map((id) => `операция повторена: ${id}`),
      ...check.multiplyGrouped.map((id) => `операция более чем в одной группе: ${id}`),
    ],
  };
}

function hintSize(hint: RepairHint): number {
  return hint.missing.length + hint.invented.length + hint.structural.length;
}

/**
 * Runs pass 1 over every operation, in chunks. A chunk whose response does not
 * cover its input exactly once is retried once with the failures named; a
 * second failure aborts with the precise id lists. Operations are never
 * silently dropped or invented — that is the whole point of the coverage gate.
 */
export async function pass1(ops: OperationInput[], llm: Llm): Promise<Pass1Result> {
  if (ops.length === 0) throw new Error("pass1: no operations to profile");

  const groups: ApiGroup[] = [];
  const operations: Pass1Operations = {};
  const groupIds = new Set<string>();

  for (const [chunkIndex, batch] of chunk(ops, PASS1_CHUNK_SIZE).entries()) {
    const chunkIds = uniqueSorted(batch.map((op) => op.id));
    let check: ChunkCheck | undefined;
    let lastFailure: RepairHint | undefined;
    let repair: RepairHint | undefined;

    for (let tries = 0; tries < 2; tries++) {
      const raw = await llm.completeJson<unknown>(
        PASS1_SYSTEM_PROMPT,
        buildUserPrompt(batch, repair),
        { maxTokens: PASS1_MAX_TOKENS },
      );

      const parsed = Pass1ResponseSchema.safeParse(raw);
      if (!parsed.success) {
        check = undefined;
        repair = {
          missing: chunkIds,
          invented: [],
          structural: parsed.error.issues
            .slice(0, 5)
            .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`),
        };
        lastFailure = repair;
        continue;
      }

      check = checkChunk(batch, parsed.data);
      repair = failures(check);
      lastFailure = repair;
      if (hintSize(repair) === 0) break;
    }

    if (check === undefined) {
      const detail =
        lastFailure === undefined ? "" : `; ${lastFailure.structural.join("; ")}`;
      throw new Error(
        `pass1: chunk ${chunkIndex} returned a payload that does not match the schema twice${detail}`,
      );
    }

    const unresolved = failures(check);
    if (hintSize(unresolved) > 0) {
      throw new Error(
        [
          `pass1: chunk ${chunkIndex} failed coverage after retry`,
          unresolved.missing.length > 0 ? `missing: ${unresolved.missing.join(", ")}` : "",
          unresolved.invented.length > 0 ? `invented: ${unresolved.invented.join(", ")}` : "",
          unresolved.structural.length > 0 ? `invalid: ${unresolved.structural.join("; ")}` : "",
        ]
          .filter((line) => line.length > 0)
          .join("; "),
      );
    }

    for (const operation of check.response.operations) {
      const { id, notes, ...rest } = operation;
      if (notes === null || notes === undefined) {
        operations[id] = rest;
      } else {
        operations[id] = {
          ...rest,
          notes: notes.length <= PASS1_NOTES_LIMIT ? notes : `${notes.slice(0, PASS1_NOTES_LIMIT - 1)}…`,
        };
      }
    }

    for (const group of check.response.groups) {
      // Group ids can repeat across chunks ("pets" in chunk 1 and 2); merge them.
      const existing = groups.find((candidate) => candidate.id === group.id);
      if (existing !== undefined) {
        existing.operationIds = uniqueSorted([...existing.operationIds, ...group.operationIds]);
        continue;
      }
      const baseId = group.id;
      let id = baseId;
      for (let suffix = 2; groupIds.has(id); suffix++) id = `${baseId}_${suffix}`;
      groupIds.add(id);
      groups.push({ ...group, id, operationIds: uniqueSorted(group.operationIds) });
    }
  }

  const expected = new Set(ops.map((op) => op.id));
  const collected = new Set(Object.keys(operations));
  const missing = uniqueSorted([...expected].filter((id) => !collected.has(id)));
  const extra = uniqueSorted([...collected].filter((id) => !expected.has(id)));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      [
        "pass1: combined result does not match the input",
        missing.length > 0 ? `missing: ${missing.join(", ")}` : "",
        extra.length > 0 ? `unexpected: ${extra.join(", ")}` : "",
      ]
        .filter((line) => line.length > 0)
        .join("; "),
    );
  }

  const grouped = new Map<string, number>();
  for (const group of groups) {
    for (const id of group.operationIds) grouped.set(id, (grouped.get(id) ?? 0) + 1);
  }
  const ungrouped = uniqueSorted([...expected].filter((id) => !grouped.has(id)));
  const multiplyGrouped = uniqueSorted(
    [...grouped].filter(([, count]) => count > 1).map(([id]) => id),
  );
  if (ungrouped.length > 0 || multiplyGrouped.length > 0) {
    throw new Error(
      [
        "pass1: group coverage is not exactly one group per operation",
        ungrouped.length > 0 ? `ungrouped: ${ungrouped.join(", ")}` : "",
        multiplyGrouped.length > 0 ? `grouped more than once: ${multiplyGrouped.join(", ")}` : "",
      ]
        .filter((line) => line.length > 0)
        .join("; "),
    );
  }

  return { groups, operations };
}
