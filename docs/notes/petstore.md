# petstore target — acceptance (scenarios 1–5)

The demo target is the public Swagger Petstore running locally in Docker. This
note records the launcher, the five acceptance scenarios from spec §13.1 with the
actual metric lines, and the server defects the live run exposed and fixed.

## Run

```bash
bash scripts/petstore-up.sh          # start container, wait for /pet/findByStatus
bash scripts/petstore-up.sh --down   # stop and remove it
```

The launcher pins `swaggerapi/petstore3:unstable` by digest
(`PINNED_IMAGE=swaggerapi/petstore3@sha256:7013040e865d642be5ddafd113116710acdb16addb0c4c59d29f0a6d68d2aa93` in
`scripts/petstore-up.sh`, tag `swaggerapi/petstore3:unstable`). It binds `127.0.0.1:${PETSTORE_PORT}:8080`
because this host already has a listener on `10.128.0.31:8080`, waits up to 60 s
for `GET /api/v3/pet/findByStatus?status=available`, and exits non-zero if the
container never answers.

Server and client:

```bash
cp .env.example .env                 # fill OPENAI_API_KEY
A2UI_CONFIG=petstore bun run dev:server   # :4096
bun run dev:client                        # :3000
```

Environment for the recorded run: gateway `http://localhost:4000/v1`, render model
`deepseek-flash-nothink`, plan model `deepseek-flash`, container re-seeded by
`bash scripts/petstore-up.sh --down && bash scripts/petstore-up.sh`. Session
`t16-final`, requests replayed through `/api/chat`, `/api/action` and
`/api/execute` with curl-equivalent `fetch` calls; `var/metrics.jsonl` grew from
198 to 203 lines across the five turns (lines 199–203).

## Scenario 1 — boot + health

The vendored petstore spec has no health endpoint, so `config/petstore.yaml`
declares no `health` block and the first turn of a fresh session emits:

```json
{"status":"unknown","version":null,"latencyMs":128,"httpStatus":404,
 "message":"The specification declares no health endpoint; only the base URL was probed."}
```

`GET /api/health` (the server's own liveness) answers
`{"status":"ok","service":"a2ui-server","time":"…"}` throughout.

## Scenario 2 — «покажи доступных питомцев» → DataTable + cache hit

Typed: `покажи доступных питомцев`, then `покажи проданных питомцев` in the same
session.

Turn 1 surface: `Column` → `Text` + `DataTable` with
`rows: {"@path":"/datasets/result:findPetsByStatus:90d3de53/rows"}`, columns
`name, status, id`; the data model holds 7 rows for `status=available`.

Turn 2 surface: `Column` → `Tabs` with `availTable` (`…:90d3de53`, 7 rows) and
`soldTable` (`…:ff4a99fc`, 1 row).

Metric lines, quoted verbatim:

```json
{"ts":"2026-12-14T12:12:35.348Z","sessionId":"t16-final","turn":1,"targetId":"petstore","model":"deepseek-flash-nothink","prefixHash":"50a2ea7f72a59b9482e4b409097ad9cf69a5dcc1694dd4966165ef6038232397","profileHash":"6a1994334a7899c004782947254040d16fa9b61e9c466f00c5ea3ff1b018b5bd","processHash":"f69f118ba4eb967dfcbc3248807b7c1c99b0165c21987851bacbffd5cbbdb9f6","promptTokens":21407,"cacheHitTokens":20864,"cacheMissTokens":543,"completionTokens":436,"ttftMs":0,"totalMs":12732,"toolCalls":["findPetsByStatus"],"renderMode":"layout","validationRetries":1,"fallback":false,"failed":false}
{"ts":"2026-12-14T12:12:44.420Z","sessionId":"t16-final","turn":2,"targetId":"petstore","model":"deepseek-flash-nothink","prefixHash":"50a2ea7f72a59b9482e4b409097ad9cf69a5dcc1694dd4966165ef6038232397","profileHash":"6a1994334a7899c004782947254040d16fa9b61e9c466f00c5ea3ff1b018b5bd","processHash":"f69f118ba4eb967dfcbc3248807b7c1c99b0165c21987851bacbffd5cbbdb9f6","promptTokens":14268,"cacheHitTokens":13696,"cacheMissTokens":572,"completionTokens":413,"ttftMs":4964,"totalMs":8993,"toolCalls":["findPetsByStatus","findPetsByStatus"],"renderMode":"layout","validationRetries":0,"fallback":false,"failed":false}
```

Both turns have `prefixHash 50a2ea7f72a59b9482e4b409097ad9cf69a5dcc1694dd4966165ef6038232397` (same prompt prefix), and
the second turn's `cacheHitTokens` is 13696/14268 = 96.0 %. The active goal is
`petstore` with steps `[true, false]` from turn 1.

## Scenario 3 — row click → RecordCard + screenContext

`POST /api/action` with `select_row`, `sourceComponentId: "table"`, `context: {id: 7, entityType: "pet"}`
answered 200 and returned `Column` → `RecordCard` (`Питомец`) plus an actions row
(`Row` → `Button`/`Text`). `GET /api/session?sessionId=t16-final` reported
`selectedRef: "entity:pet:7"`.

Metric line (turn 3):

```json
{"ts":"2026-12-14T12:12:59.336Z","sessionId":"t16-final","turn":3,"targetId":"petstore","model":"deepseek-flash-nothink","prefixHash":"50a2ea7f72a59b9482e4b409097ad9cf69a5dcc1694dd4966165ef6038232397","profileHash":"6a1994334a7899c004782947254040d16fa9b61e9c466f00c5ea3ff1b018b5bd","processHash":"f69f118ba4eb967dfcbc3248807b7c1c99b0165c21987851bacbffd5cbbdb9f6","promptTokens":22062,"cacheHitTokens":21248,"cacheMissTokens":814,"completionTokens":731,"ttftMs":0,"totalMs":14862,"toolCalls":["getPetById"],"renderMode":"layout","validationRetries":1,"fallback":false,"failed":false}
```

## Scenario 4 — «добавь питомца» → FormCard → real `POST /pet` → refreshed table

Typed: `добавь питомца`. The model called `addPet` (compose only, no HTTP),
received `proposalId: p-addPet-mxn8h4ks`, and rendered a `FormCard` whose
`submitAction` is `{"event":"confirm","proposalId":"p-addPet-mxn8h4ks"}` with the
missing fields only:

`id:number!`, `name:text!`, `photoUrls:text!`, `category:text`, `tags:text`,
`status:select` (options `available`/`pending`/`sold`).

Submitting `POST /api/execute` with
`values: {id: 5151, name: "FinalRex", photoUrls: "https://example.test/final-rex.jpg", status: "available"}`
answered 200:

```json
{"ok":true,"result":{"id":5151,"name":"FinalRex","photoUrls":["https://example.test/final-rex.jpg"],"tags":[],"status":"available"},"undoAvailable":true}
```

Truth against the container: `GET http://127.0.0.1:8080/api/v3/pet/5151` answered
200 with the same object. The successful execute invalidated the stale
`result:findPetsByStatus:90d3de53` dataset; the next turn (`покажи доступных
питомцев`) re-read `findPetsByStatus` and its data model holds 8 rows with
`FinalRex` present (the sold dataset stayed at 1 row, without it).

Metric lines for the compose turn (turn 4) and the refresh turn (turn 5):

```json
{"ts":"2026-12-14T12:13:12.478Z","sessionId":"t16-final","turn":4,"targetId":"petstore","model":"deepseek-flash-nothink","prefixHash":"50a2ea7f72a59b9482e4b409097ad9cf69a5dcc1694dd4966165ef6038232397","profileHash":"6a1994334a7899c004782947254040d16fa9b61e9c466f00c5ea3ff1b018b5bd","processHash":"f69f118ba4eb967dfcbc3248807b7c1c99b0165c21987851bacbffd5cbbdb9f6","promptTokens":21896,"cacheHitTokens":21248,"cacheMissTokens":648,"completionTokens":829,"ttftMs":2531,"totalMs":12891,"toolCalls":["findPetsByStatus","findPetsByStatus","addPet"],"renderMode":"layout","validationRetries":0,"fallback":false,"failed":false}
{"ts":"2026-12-14T12:13:33.673Z","sessionId":"t16-final","turn":5,"targetId":"petstore","model":"deepseek-flash-nothink","prefixHash":"50a2ea7f72a59b9482e4b409097ad9cf69a5dcc1694dd4966165ef6038232397","profileHash":"6a1994334a7899c004782947254040d16fa9b61e9c466f00c5ea3ff1b018b5bd","processHash":"f69f118ba4eb967dfcbc3248807b7c1c99b0165c21987851bacbffd5cbbdb9f6","promptTokens":30682,"cacheHitTokens":29696,"cacheMissTokens":986,"completionTokens":1626,"ttftMs":3078,"totalMs":20975,"toolCalls":["findPetsByStatus","findPetsByStatus","addPet"],"renderMode":"layout","validationRetries":1,"fallback":false,"failed":false}
```

## Scenario 5 — model routing

`config/petstore.yaml` sets `models.render: deepseek-flash-nothink` and
`models.plan: deepseek-flash`. Every metric line above (turns 1–5) carries
`"model":"deepseek-flash-nothink"` for the render turns, and the committed
compiled process `processes/petstore.compiled.json` carries
`"model":"deepseek-flash"` (produced by the plan model via
`bun run processes:compile`).

## Defects found live and fixed

The first live pass (session `t16`) exposed four defects; each fix has a test.

1. **Write tool schema made `FormCard` unreachable.** `parametersJsonSchemaFor`
   put `body.required` on `overrides`, so a model could not call `addPet` while
   omitting required fields for the human; the model skipped the tool and
   rendered a `FormCard` with `proposalId: "addPet"` (the operation id). Fixed by
   removing `required` from `overrides` in `src/tools/build.ts`; the pinned test
   `тело операции становится overrides без required` now asserts its absence.
2. **`Bun.serve` cut long turns at 10 s.** `src/main.ts` had no `idleTimeout`, so
   a streaming turn timed out mid-stream (`[Bun.serve]: request timed out after
   10 seconds`). Fixed in `src/serve.ts` + `src/main.ts` with
   `BUN_IDLE_TIMEOUT_SECONDS = 255` (Bun's maximum finite value); test
   `test/serve-options.test.ts`.
3. **Array/number form values failed validation.** A textarea submits
   `photoUrls` as a string, and Ajv answered `photoUrls: must be array`. Fixed
   in `src/write/execute.ts`: `coerceFormValue` splits a string into an array
   (newline or comma separator, trimming blanks) when the schema says `array`,
   parses numeric strings for `number`/`integer`, and `"true"`/`"false"` for
   `boolean`; tests `executeProposal: FormCard values match the schema`.
4. **Nothing rejected an invented `proposalId`.** A card referencing a
   nonexistent proposal is only discoverable at `/api/execute`. Fixed in
   `src/render/layout.ts` with `proposalIds` in `LayoutValidationOptions`
   (wired in `src/orchestrator/chat.ts` from `session.proposals.keys()`), and
   block A now states the write-then-render contract; tests in
   `test/layout-validate.test.ts` and `test/orchestrator-read.test.ts`
   (`write cards must cite a composed proposal`).

Found during Task 17 (orders) and fixed in commit `d3e9815`: block D of the
prompt (`renderTurnBlock` in `src/prompt/blocks.ts`) listed digest field names
but not `digest.sample` rows (design §1.6/§6.4), so the model could not see
real values. Scenario 3 above is affected: the `RecordCard` structure,
`selectedRef` and metric line are accurate, but the card's field values showed
the petstore spec example (`doggie`) rather than pet 7's real name (`Lion 1`).
The fix prints up to five sample rows per digest; tests in
`test/prompt-blocks.test.ts` and `test/orchestrator-read.test.ts`.

One target quirk is recorded in the profile rather than in code: the pinned
`swaggerapi/petstore3:unstable` returns 500 on `POST /pet` when the body has no
numeric `id`, even though the vendored spec marks `id` optional (the container's
`PetData.addPet` unboxes `pet.getId()`). `profiles/petstore.overrides.json` adds
a `notes` line to `addPet` telling the model to include `id` in `userFields`;
`merge` applied it (`manual: 1`) and committed `profiles/petstore.json`. With it
the model's FormCard includes `id` and the create succeeds.

## Regress (spec §13.5)

- `bun test` — **811 pass / 0 fail** across 42 files (run after the server fixes and the profile merge).
- `bun run build` — `@a2ui/web-client` compiled successfully, exit 0; the other
  packages have no build script and are covered by `typecheck`.
- `bun run typecheck` — `check:guards: ok (5 package src trees, 0 directives)`,
  all five packages `Exited with code 0`.
- `A2UI_CONFIG=petstore bun run dev:server` + `GET /api/health` —
  `{"status":"ok","service":"a2ui-server","time":"…"}`.
- Profile fallback (§13.5 item 20): `packages/a2ui-server/test/profile.test.ts`
  lines 15 and 25 pin `profile: fallback` for an absent profile, and
  `packages/a2ui-server/test/orchestrator-read.test.ts` lines 562–565 pin
  `API analysis: unavailable` in the prompt and `profileHash: null` in the
  metric for a target without a profile.

Services were stopped after the run (`kill` on the server, `bash
scripts/petstore-up.sh --down`).
