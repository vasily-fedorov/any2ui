import type { OperationProfile } from "@a2ui/shared-protocol";
import { DESCRIPTION_CHAR_LIMIT } from "@a2ui/shared-protocol/openapi";
import { z } from "zod";
import { chunk } from "./chunk";
import type { Llm } from "./llm";
import type { OperationInput } from "./parse-spec";

/** Bumped whenever the pass-2 prompt text changes; part of the reuse key. */
export const PASS2_PROMPT_VERSION = "pass2-v1";

export const PASS2_CHUNK_SIZE = 60;
export const PASS2_MAX_TOKENS = 24000;

/** Hard limits from the design, section 5.3. */
export const PASS2_WHEN_LIMIT = 110;
export const PASS2_NOT_LIMIT = 80;

/** Longest value the response schema tolerates before repair kicks in. */
const PASS2_RAW_LIMIT = 400;

export interface Pass2Entry {
  when: string;
  not: string;
  /**
   * Set only when a limit was still exceeded after one repair attempt and the
   * text had to be cut. The merge folds it into the operation's `notes` so the
   * truncation is visible in the artifact instead of silently hidden.
   */
  notes?: string | undefined;
}

export type Pass2Result = Record<string, Pass2Entry>;

/**
 * The model may return nothing but `id`, `when` and `not`. `strict()` at both
 * levels means an invented field (`manual`, `hidden`, `notes`, a stray key)
 * fails the schema and triggers the retry rather than being stripped silently —
 * the same discipline pass 1 applies to its response.
 *
 * The `max()` here only guards against runaway output; it is not the design's
 * limit. The real limits (`PASS2_WHEN_LIMIT`/`PASS2_NOT_LIMIT`) are enforced
 * after the call by the per-field repair and, as a last resort, by smart
 * truncation with a recorded note.
 */
const Pass2OperationSchema = z
  .object({
    id: z.string().min(1),
    when: z.string().min(1).max(PASS2_RAW_LIMIT),
    not: z.string().max(PASS2_RAW_LIMIT),
  })
  .strict();

const Pass2ResponseSchema = z.object({ ops: z.array(Pass2OperationSchema) }).strict();

type Pass2Response = z.infer<typeof Pass2ResponseSchema>;

export const PASS2_SYSTEM_PROMPT = `Ты — дискриминатор HTTP API. На вход получаешь операции OpenAPI-спеки.
Для каждой операции сформулируй, какое намерение пользователя она обслуживает и чем
отличается от ближайшей похожей операции. Это описание потом читает модель, выбирающая
инструмент, поэтому оно должно различать, а не пересказывать.

Требования, обязательные к исполнению:
1. Покрой КАЖДЫЙ id из входа ровно один раз: ни один не пропущен, ни один не повторён.
2. when — не длиннее 110 символов. Одно предложение: действие и объект, намерение
   пользователя ("Отменить заказ по id", а не "DELETE /orders/{id}").
3. not — не длиннее 80 символов. Назови ближайшего двойника и конкретный различитель:
   параметр, эффект или область действия. Пример: "НЕ удаляет; DeletePet удаляет навсегда".
   Двойника нет — пустая строка "".
4. Различитель должен быть проверяемым по входу: обязательный параметр, другой эффект
   (read/create/update/delete), другой объект. Не пиши общих слов ("другая операция").
5. Не выдумывай операции, которых нет во входе, и не переименовывай id.
6. Поля manual и hidden не передавай. Никаких других полей, кроме id, when, not.

Формат ответа — только JSON-объект, без markdown:
{"ops":[{"id":"getPetById","when":"Получить питомца по id","not":"НЕ поиск по статусу; findPetsByStatus ищет список"}]}`;

interface PromptOperation {
  id: string;
  method?: string;
  path?: string;
  description?: string;
  effect?: string;
  usefulness?: string;
}

function promptRow(
  id: string,
  partial: Record<string, Partial<OperationProfile>>,
  opsById: ReadonlyMap<string, OperationInput>,
): PromptOperation {
  const op = opsById.get(id);
  const profile = partial[id];
  const row: PromptOperation = { id };
  // `ops` is optional so the two-argument call from the plan still works; when
  // the caller has the parsed spec, the prompt carries what pass 2 actually
  // needs (design 5.3: id, method, path, description).
  if (op !== undefined) {
    row.method = op.method;
    row.path = op.path;
    row.description = [op.summary, op.description].filter((part) => part.length > 0).join(" — ");
  }
  if (profile?.effect !== undefined) row.effect = profile.effect;
  if (profile?.usefulness !== undefined) row.usefulness = profile.usefulness;
  return row;
}

interface RepairHint {
  missing: string[];
  invented: string[];
  duplicated: string[];
  structural: string[];
}

function buildUserPrompt(
  rows: PromptOperation[],
  total: number,
  repair?: RepairHint,
): string {
  const header = `Сформулируй when и not для ${total} операций ниже.`;
  const repairs =
    repair === undefined
      ? []
      : [
          "Предыдущий ответ отвергнут:",
          ...repair.missing.map((id) => `- не покрыт id: ${id}`),
          ...repair.invented.map((id) => `- выдуман id, которого нет во входе: ${id}`),
          ...repair.duplicated.map((id) => `- операция повторена: ${id}`),
          ...repair.structural.map((problem) => `- структура ответа: ${problem}`),
          "Верни ПОЛНЫЙ ответ заново: все id из входа, ровно по одному разу.",
        ];
  return [header, ...repairs, "", "Операции:", JSON.stringify(rows, null, 1)].join("\n");
}

function buildShortenPrompt(
  rows: Array<{ row: PromptOperation; when: string; not: string }>,
): string {
  return [
    "Сократи значения when и not для этих операций, сохранив смысл.",
    `when — не длиннее ${PASS2_WHEN_LIMIT} символов, not — не длиннее ${PASS2_NOT_LIMIT} символов.`,
    "Если not пустой — оставь пустую строку. Не меняй id и не добавляй новых полей.",
    "",
    "Операции и текущие значения:",
    JSON.stringify(
      rows.map(({ row, when, not }) => ({ ...row, when, not })),
      null,
      1,
    ),
  ].join("\n");
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

/** Collapses whitespace so two runs of the same content produce the same bytes. */
function normalize(input: string): string {
  return input.replace(/\s+/g, " ").trim();
}

/**
 * Cuts at a word boundary when one exists past halfway, otherwise at the limit.
 * The design forbids blind character slicing: a cut mid-word still needs to read
 * as a sentence fragment, and it is never silent — the caller records a note.
 */
export function truncateSmart(input: string, limit: number = DESCRIPTION_CHAR_LIMIT): string {
  const text = normalize(input);
  if (text.length <= limit) return text;
  const room = limit - 1;
  const window = text.slice(0, room);
  const space = window.lastIndexOf(" ");
  const cut = space >= Math.floor(room * 0.6) ? window.slice(0, space) : window;
  return `${cut.trimEnd()}…`;
}

interface ChunkCheck {
  response: Pass2Response;
  missing: string[];
  invented: string[];
  duplicated: string[];
}

function checkChunk(ids: string[], response: Pass2Response): ChunkCheck {
  const expected = new Set(ids);
  const returned = response.ops.map((entry) => entry.id);
  const counts = new Map<string, number>();
  for (const id of returned) counts.set(id, (counts.get(id) ?? 0) + 1);

  return {
    response,
    missing: uniqueSorted([...expected].filter((id) => !counts.has(id))),
    invented: uniqueSorted(returned.filter((id) => !expected.has(id))),
    duplicated: uniqueSorted([...counts].filter(([, count]) => count > 1).map(([id]) => id)),
  };
}

function failures(check: ChunkCheck): RepairHint {
  return {
    missing: check.missing,
    invented: check.invented,
    duplicated: check.duplicated,
    structural: [],
  };
}

function hintSize(hint: RepairHint): number {
  return hint.missing.length + hint.invented.length + hint.duplicated.length + hint.structural.length;
}

function overlong(value: string, limit: number): boolean {
  return normalize(value).length > limit;
}

/**
 * Pass 2 over every operation, in chunks. `partial` is pass 1's output and
 * defines the id universe; `ops` is the parsed spec and is optional so the
 * two-argument form from the plan works, but the CLI always passes it so the
 * prompt carries method, path and the spec description.
 *
 * Coverage discipline mirrors pass 1: a chunk that does not cover its input
 * exactly once is retried once with the failures named, and a second failure
 * throws with the precise id lists.
 *
 * Length discipline: an over-long `when`/`not` is real content, so one shorten
 * call is made for the offending ids; only if it still exceeds the limit is the
 * text cut and a `notes` marker recorded.
 */
export async function pass2(
  partial: Record<string, Partial<OperationProfile>>,
  llm: Llm,
  ops?: readonly OperationInput[],
): Promise<Pass2Result> {
  const ids = uniqueSorted(Object.keys(partial));
  if (ids.length === 0) throw new Error("pass2: no operations to discriminate");

  const opsById = new Map<string, OperationInput>();
  if (ops !== undefined) {
    for (const op of ops) opsById.set(op.id, op);
    const specIds = uniqueSorted(ops.map((op) => op.id));
    const onlyInSpec = specIds.filter((id) => !(id in partial));
    const onlyInPartial = ids.filter((id) => !opsById.has(id));
    if (onlyInSpec.length > 0 || onlyInPartial.length > 0) {
      throw new Error(
        [
          "pass2: operations and profile disagree",
          onlyInSpec.length > 0 ? `missing from profile: ${onlyInSpec.join(", ")}` : "",
          onlyInPartial.length > 0 ? `not in spec: ${onlyInPartial.join(", ")}` : "",
        ]
          .filter((line) => line.length > 0)
          .join("; "),
      );
    }
  }

  const collected = new Map<string, { when: string; not: string }>();

  for (const [chunkIndex, batch] of chunk(ids, PASS2_CHUNK_SIZE).entries()) {
    const rows = batch.map((id) => promptRow(id, partial, opsById));
    let check: ChunkCheck | undefined;
    let lastFailure: RepairHint | undefined;
    let repair: RepairHint | undefined;
    let schemaFailure = false;

    for (let tries = 0; tries < 2; tries++) {
      const raw = await llm.completeJson<unknown>(
        PASS2_SYSTEM_PROMPT,
        buildUserPrompt(rows, batch.length, repair),
        { maxTokens: PASS2_MAX_TOKENS },
      );

      const parsed = Pass2ResponseSchema.safeParse(raw);
      if (!parsed.success) {
        schemaFailure = true;
        check = undefined;
        repair = {
          missing: batch,
          invented: [],
          duplicated: [],
          structural: parsed.error.issues
            .slice(0, 5)
            .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`),
        };
        lastFailure = repair;
        continue;
      }
      schemaFailure = false;

      check = checkChunk(batch, parsed.data);
      repair = failures(check);
      lastFailure = repair;
      if (hintSize(repair) === 0) break;
    }

    if (check === undefined) {
      const detail = lastFailure === undefined ? "" : `; ${lastFailure.structural.join("; ")}`;
      throw new Error(
        `pass2: chunk ${chunkIndex} returned a payload that does not match the schema twice` +
          (schemaFailure ? detail : ""),
      );
    }

    const unresolved = failures(check);
    if (hintSize(unresolved) > 0) {
      throw new Error(
        [
          `pass2: chunk ${chunkIndex} failed coverage after retry`,
          unresolved.missing.length > 0 ? `missing: ${unresolved.missing.join(", ")}` : "",
          unresolved.invented.length > 0 ? `invented: ${unresolved.invented.join(", ")}` : "",
          unresolved.duplicated.length > 0
            ? `duplicated: ${unresolved.duplicated.join(", ")}`
            : "",
        ]
          .filter((line) => line.length > 0)
          .join("; "),
      );
    }

    for (const entry of check.response.ops) {
      collected.set(entry.id, { when: normalize(entry.when), not: normalize(entry.not) });
    }
  }

  const expected = new Set(ids);
  const got = new Set(collected.keys());
  const missing = uniqueSorted([...expected].filter((id) => !got.has(id)));
  const extra = uniqueSorted([...got].filter((id) => !expected.has(id)));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      [
        "pass2: combined result does not match the input",
        missing.length > 0 ? `missing: ${missing.join(", ")}` : "",
        extra.length > 0 ? `unexpected: ${extra.join(", ")}` : "",
      ]
        .filter((line) => line.length > 0)
        .join("; "),
    );
  }

  await shortenOverlong(collected, partial, opsById, llm);

  const result: Pass2Result = {};
  for (const id of ids) {
    const entry = collected.get(id);
    // Every id is present: the coverage gates above guarantee it.
    if (entry === undefined) throw new Error(`pass2: internal gap for ${id}`);
    const notes: string[] = [];
    let when = entry.when;
    let not = entry.not;
    if (when.length > PASS2_WHEN_LIMIT) {
      when = truncateSmart(when, PASS2_WHEN_LIMIT);
      notes.push("when auto-truncated");
    }
    if (not.length > PASS2_NOT_LIMIT) {
      not = truncateSmart(not, PASS2_NOT_LIMIT);
      notes.push("not auto-truncated");
    }
    result[id] = notes.length > 0 ? { when, not, notes: notes.join("; ") } : { when, not };
  }
  return result;
}

/**
 * One shorten call per chunk of over-long entries, applied **per field**: a
 * repaired value replaces the original only when it is non-empty and within
 * that field's limit. A repair that empties `when` or `not`, or comes back just
 * as long, is a repair failure for that field — the original is kept and the
 * caller's smart truncation handles it with a note. Replacing the whole entry
 * would let a bad repair erase a good neighbouring field with no trace.
 *
 * `when` is allowed to be empty by the shorten schema (unlike the generation
 * schema) so one empty field cannot discard the whole batch's repairs; the
 * per-field check below is what rejects it.
 */
const ShortenOperationSchema = z
  .object({
    id: z.string().min(1),
    when: z.string().max(PASS2_RAW_LIMIT),
    not: z.string().max(PASS2_RAW_LIMIT),
  })
  .strict();

const ShortenResponseSchema = z.object({ ops: z.array(ShortenOperationSchema) }).strict();

interface OverlongFields {
  when: boolean;
  not: boolean;
}

function acceptedRepair(value: string, limit: number): boolean {
  const text = normalize(value);
  return text.length > 0 && text.length <= limit;
}

async function shortenOverlong(
  collected: Map<string, { when: string; not: string }>,
  partial: Record<string, Partial<OperationProfile>>,
  opsById: ReadonlyMap<string, OperationInput>,
  llm: Llm,
): Promise<void> {
  const overlongFields = new Map<string, OverlongFields>();
  for (const [id, entry] of collected) {
    const fields = {
      when: overlong(entry.when, PASS2_WHEN_LIMIT),
      not: overlong(entry.not, PASS2_NOT_LIMIT),
    };
    if (fields.when || fields.not) overlongFields.set(id, fields);
  }
  const offending = uniqueSorted(overlongFields.keys());
  if (offending.length === 0) return;

  for (const batch of chunk(offending, PASS2_CHUNK_SIZE)) {
    const rows = batch.map((id) => {
      const entry = collected.get(id);
      return {
        row: promptRow(id, partial, opsById),
        when: entry?.when ?? "",
        not: entry?.not ?? "",
      };
    });
    let repairs: Map<string, { when: string; not: string }>;
    try {
      const raw = await llm.completeJson<unknown>(PASS2_SYSTEM_PROMPT, buildShortenPrompt(rows), {
        maxTokens: PASS2_MAX_TOKENS,
      });
      const parsed = ShortenResponseSchema.safeParse(raw);
      if (!parsed.success) continue;
      repairs = new Map(parsed.data.ops.map((entry) => [entry.id, entry]));
    } catch {
      continue;
    }
    for (const id of batch) {
      const original = collected.get(id);
      const fields = overlongFields.get(id);
      const repair = repairs.get(id);
      if (original === undefined || fields === undefined || repair === undefined) continue;
      let when = original.when;
      let not = original.not;
      if (fields.when && acceptedRepair(repair.when, PASS2_WHEN_LIMIT)) {
        when = normalize(repair.when);
      }
      if (fields.not && acceptedRepair(repair.not, PASS2_NOT_LIMIT)) {
        not = normalize(repair.not);
      }
      collected.set(id, { when, not });
    }
  }
}
