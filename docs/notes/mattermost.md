# mattermost target — profile, invariants, 30-question eval, `adminOnly`

The third target is the real Mattermost API v4, assembled from upstream's 57
YAML fragments into one committed OpenAPI document (`specs/mattermost.yaml`),
profiled by the LLM through the gateway into `profiles/mattermost.json`, and
checked with a 30-question operation-selection eval. This note records the merge
recipe, the measured shape, profile cost, invariant results, the eval table and
its one failure, and the `adminOnly` evidence. **No live Mattermost instance was
required** (spec §11.3): what is verified is operation selection and the
permissions-messaging path; no real Mattermost data was read or written.

## Spec assembly

Upstream `https://api.github.com/repos/mattermost/mattermost/contents/api/v4/source`
publishes 57 YAML fragments, not one OpenAPI document; fragments carry paths as
top-level keys (no `paths:` wrapper), and 2559 of 2704 `$ref`s point at
`#/components/schemas/...`, which only `definitions.yaml` provides. The merge
recipe implemented by `scripts/mm-profile.sh`:

1. List the directory once through the GitHub contents API (one request; the
   unauthenticated API allows 60/hour), require exactly 57 `.yaml` names
   including `definitions.yaml`, and fetch each body from
   `raw.githubusercontent.com` (using the listing's `download_url` when present,
   retrying a failed fetch twice and failing the script naming the file).
2. For every fragment except `definitions.yaml`, move each top-level key
   starting with `/` into one shared `paths` map (sorted keys, duplicate check).
3. Take `components` from `definitions.yaml` (238 schemas, plus
   `securitySchemes` and `responses`).
4. Wrap as `{openapi: "3.1.0", info: {title: "Mattermost API v4", version:
   "4.0.0"}, servers: [{url: "http://localhost:8065"}], paths, components}` and
   serialize with `yaml` (`lineWidth: 0`), writing `specs/mattermost.yaml`.

`scripts/mm-profile.sh` then runs
`profile --spec "$REPO_ROOT/specs/mattermost.yaml" --target mattermost`,
`merge --target mattermost`, and `check --target mattermost`; any non-zero exit
stops with the failing command named. It prints the shape before the LLM call so
the cost is visible, and hashes the existing spec before/after: a re-run against
unchanged upstream is byte-identical (`sha256
7c7292b4033e0faa98caaac95f17a77eed0d315d953ed6ba572a0fd72109634a`, "spec bytes unchanged").
If upstream moves, the new hash is printed and the profile cache key misses on
purpose.

`specs/mattermost.yaml` is committed (1,142,179 bytes, 1.09 MiB) so the target is
reproducible offline and the invariant test reads the committed file; it does
not download 57 files to run a test.

## Measured shape

Printed by `scripts/mm-profile.sh` after the merge:

```text
  fragments: 57
  paths: 481
  operations: 603 (distinct operation ids: 603; duplicate ids after parser disambiguation: 0)
  raw duplicate operationIds: SearchFiles x2
  unresolved refs: 0 (of 2704 refs)
  methods: DELETE 58, GET 240, HEAD 4, PATCH 11, POST 228, PUT 62
  operations with body: 216; parameters: 803
  specHash: bb715eb77933…
  spec bytes: 1142179 (1.09 MiB)
```

That matches `docs/notes/mattermost-spec.md`: 481 paths, **603 operations**
(240 GET, 228 POST, 62 PUT, 58 DELETE, 11 PATCH, 4 HEAD), 238 schemas, 2704
refs all resolved, 216 operations with a JSON body, 803 parameters. The one raw
duplicate operationId is `SearchFiles`, on `POST /api/v4/teams/{team_id}/files/search`
and `POST /api/v4/files/search`; `parseSpec`'s `uniqueId` disambiguates
deterministically to `SearchFiles` and `SearchFiles_POST` (spec method order:
the team endpoint comes first in the merged document, the files endpoint gets
the `_POST` suffix). The parser's ids are the keys the profile, groups and eval
use.

## Profile cost and chunks

`PASS1_CHUNK_SIZE = 60`, so 603 operations are **11 pass-1 chunks** (10 × 60 +
1 × 3) plus one pass-2 pass. The recorded run through the gateway
`http://localhost:4000/v1` (`deepseek-flash`, temperature 0) took **706.60s
(11m 47s)** across **22 requests** (11 pass-1 + 11 pass-2 chunks; no retries
were needed) and reported:

```text
tokens: input=158290 output=202380 total=360670 requests=22
```

`profiles/mattermost.generated.json` is the pass-1 artifact, the
`...discriminated.json` is pass-2, and `merge` writes the final
`profiles/mattermost.json` (603 operations, 76 groups). One hand edit is recorded
in `profiles/mattermost.overrides.json`: `ListCPAValues.requires` is normalised
from the prose-shaped `"view members"` (copied from the upstream description) to
the real Mattermost permission id `["view_members"]`, so `merge` stamps
`manual: 1` and `check` reports:

```text
wrote /home/fvv/workspace/a2ui/profiles/mattermost.json
operations: 603 (spec 603)
groups: 76
usefulness: core=25 common=207 rare=333 noise=38
adminOnly: 224, hidden: 0, manual: 1
invariants: ok
overrides: applied from /home/fvv/workspace/a2ui/profiles/mattermost.overrides.json
```

`check --target mattermost` confirms:

```text
checked /home/fvv/workspace/a2ui/profiles/mattermost.json
operations: 603 (spec 603)
groups: 76
usefulness: core=25 common=207 rare=333 noise=38
adminOnly: 224, hidden: 0, manual: 1
invariants: ok
```

A second `scripts/mm-profile.sh` run reused both artifacts (`pass1`/`pass2
reused`, `requests=0`, 0.97s) and left the spec hash unchanged.

## Target config

`config/mattermost.yaml`: `id: mattermost`, `title: Mattermost API v4`,
`openapi: ./specs/mattermost.yaml`, `baseUrl: http://localhost:8065`,
`profile: profiles/mattermost.json`, `processes: []` (deliberate: no process
prose for Mattermost in this MVP, kept explicitly with a comment), models as the
other targets, `allow.methods: [GET, POST, PUT, PATCH, DELETE]`, `allow.paths:
["*"]`, and no `auth` block (no live instance, and a token env var nobody sets
would fail config load). The 4 HEAD operations are outside `allow.methods`;
`evalMenu` applies `allow`, so the eval menu has 561 tools and every eval
expectation is non-HEAD.

## Invariants

`packages/api-profiler/test/mm-invariants.test.ts` reads the committed spec with
`Bun.file` and asserts:

- the merged spec yields 603 operations and 603 distinct ids (not `> 550`);
- the committed profile passes `checkProfileInvariants === []`: every spec
  operation covered, no orphan profile entries, every operation in exactly one
  group, no empty group;
- `SearchFiles` survives disambiguation: both `SearchFiles` and
  `SearchFiles_POST` exist in the spec and profile, both POST, paths
  `/api/v4/teams/{team_id}/files/search` and `/api/v4/files/search`;
- every `requires` entry is a plausible scope string: non-empty, trimmed, and
  snake_case matching `/^[a-z][a-z0-9_]*$/` (no whitespace or prose). All 460
  `requires` entries across the profile pass; the one upstream prose value
  (`ListCPAValues` → `"view members"`, from ``Must have `view members`
  permission.``) is normalised to `"view_members"` by
  `profiles/mattermost.overrides.json` so the invariant has no allowlist;
- at least one profile operation has `requires` naming `manage_system`
  (139 do; 128 of those are also `adminOnly: true`), and `adminOnly` is boolean
  on all of them;
- `evals/mattermost.jsonl` has exactly 30 questions, every `expect` is in the
  profile, is allowed by `config/mattermost.yaml`'s `allow.methods`, is not
  HEAD, is offered by `evalMenu`, and no question text contains its own expected
  id. The expected operations cover channels (`/channels`), users (`/users`),
  teams (`/teams`), posts (`/posts`), files (`/files`) and permissions
  (`CreateScheme`, `GetAllRoles`, both `requires: ["manage_system"]`).

`bun test packages/api-profiler/test/mm-invariants.test.ts` — 7 pass, 0 fail,
3433 `expect()` calls. The initial red run (before the spec/profile/eval existed)
failed all 7 with `ENOENT` on `specs/mattermost.yaml` / `profiles/mattermost.json`;
the tightened `requires` assertion was also observed red on `"view members"`
before the override was added, then green.

## Eval — 30 questions, 29/30

```bash
bun run --cwd packages/api-profiler src/eval.ts --target mattermost
```

Environment: gateway `http://localhost:4000/v1`, model `deepseek-flash`,
temperature 0; menu 561 tools; exit code 0. Verbatim output:

```text
target: mattermost
model: deepseek-flash at http://localhost:4000/v1, temperature 0
questions: 30
answered: 30
correct: 29
accuracy: 0.967 (96.7% of the answered questions)
bar: 90% -> pass
skipped: 0
failures: 1
- question: измени описание команды team-1
  expected: UpdateTeam
  got: PatchTeam
```

Total 30 / correct 29 / accuracy 0.967, no skips, exit 0. The bar is ≥90 % and is
met; `profiles/mattermost.overrides.json` holds only the `ListCPAValues.requires`
normalisation (no description edits). The same 29/30 result was reproduced after
the override merge.

Question coverage: channels (`GetChannelsForTeamForUser`, `GetChannel`,
`GetChannelByName`, `CreateChannel`, `DeleteChannel`, `GetChannelMembers`,
`AddChannelMember`, `CreateDirectChannel`, `GetPostsForChannel`), users
(`GetUser`, `GetUserByUsername`, `GetUserByEmail`, `CreateUser`, `PatchUser`,
`SearchUsers`), teams (`CreateTeam`, `GetTeamByName`, `UpdateTeam`,
`AddTeamMember`, `GetTeamMembers`, `UpdateTeamMemberRoles`), posts (`CreatePost`,
`DeletePost`, `PatchPost`), files (`GetFileInfo`, `GetFile`, `UploadFile`,
`GetFileLink`), permissions (`CreateScheme`, `GetAllRoles`).

Failure classification:

| # | question | expected | got | classification |
|---|---|---|---|---|
| 1 | измени описание команды team-1 | `UpdateTeam` | `PatchTeam` | **description defect** (near-synonym pair) |

`UpdateTeam` is `PUT /api/v4/teams/{team_id}` ("Изменить команду по team_id",
NOT: "НЕ приватность; UpdateTeamPrivacy меняет только public/private"; note:
"Нужно передавать полный объект команды, а не только изменённые поля") and
`PatchTeam` is `PUT /api/v4/teams/{team_id}/patch` ("Частично обновить команду
по team_id", NOT: "НЕ PatchChannel; объект — team, а не канал"; note: "Меняет
лишь переданные поля, в отличие от UpdateTeam"). The question asks to change the
team description without saying "частично" ("partially") or "целиком"; both
descriptions are individually accurate, but `UpdateTeam`'s `when` does not name
the full-object semantics that separate it from `PatchTeam`, and its `not` names
`UpdateTeamPrivacy` rather than its actual near twin `PatchTeam`. This is a
description gap in the profile, not a wrong expectation or a missing parameter:
sent as-is it does not lower the measured bar below 90 % (29/30 = 96.7 %), and
the brief forbids rewording questions to hide a description gap. A follow-up
override would sharpen `UpdateTeam`: `when`: "Заменить команду целиком по team_id
(полный объект)" and `not`: "НЕ частично; PatchTeam меняет только переданные
поля" (and leave the question untouched).

## `adminOnly` end to end

From the generated profile, `GetAllChannels` (`GET /api/v4/channels`) is
`adminOnly: true`, `requires: ["manage_system"]`, `when: "Получить полный список
каналов системы"`. 139 profile operations carry `requires: ["manage_system"]`
(e.g. `GetAllChannels`, `CreateScheme`, `DeleteScheme`), 128 of them also
`adminOnly: true`; 224 operations in total are `adminOnly: true`.

No live instance, no token, and no new server test were needed (out of scope);
the 403 path is already pinned in the server suite and is cited here:

- `packages/a2ui-server/test/execute.test.ts:419` — `a 403 names the operation's
  scopes`: a proposal whose operation has `requires: ["manage_system"]` against a
  fake fetch returning 403 yields a message containing `manage_system`, not the
  raw 403;
- `packages/a2ui-server/test/execute.test.ts:452` — `a 403 without declared
  scopes gives the generic sentence`: an operation with no `requires` (and not
  adminOnly) still gets exactly `"the target rejected the request (403)"`;
- `packages/a2ui-server/test/execute.test.ts:1213` — `adminOnly with no requires
  is not answered with the generic sentence`: `adminOnly: true` without requires
  gets `"insufficient permissions"`, not the generic sentence.

The implementation those tests cover is `packages/a2ui-server/src/write/execute.ts`
lines 313–321: `403` with non-empty `proposal.requires` formats
`insufficient permissions: this operation requires "manage_system"`, else
`adminOnly` gives `insufficient permissions: this operation is admin-only`, else
the generic sentence. Task 11's `proposal.requires` plumbing carries
`op.requires` into the proposal. For the privileged marker: `buildTools`
(`packages/a2ui-server/src/tools/build.ts:291`) keeps `adminOnly` from the profile
and `prompt/blocks.ts::tagFor` emits the `admin` tag; the generated profile marks
`GetAllChannels` and `CreateScheme` as `adminOnly: true` with
`requires: ["manage_system"]`, so the profile carries the same flag into tools
and the prompt.

## Regress

Run after all artifacts were in place:

- `bun test packages/api-profiler` — **154 pass / 0 fail**, 4180 `expect()` calls,
  10 files (was 147 pass / 9 files before this task).
- `bun run --cwd packages/api-profiler typecheck` — exit 0.
- `bun test` — **821 pass / 0 fail**, 6280 `expect()` calls, 43 files.
- `bun run typecheck` — `check:guards: ok (5 package src trees, 0 directives)`,
  all five packages `Exited with code 0`.
- `bun run --cwd packages/api-profiler src/cli.ts check --target mattermost` —
  `invariants: ok` (output quoted above), exit 0.

`var/metrics.jsonl` stayed at **278 lines** before and after every suite, the
check, and the eval run (the eval does not append; no live turns were made). No
services were started; no live Mattermost instance or other container was
required.
