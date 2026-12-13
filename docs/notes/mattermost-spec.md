# Mattermost API v4 — spec assembly, measured

Facts below were measured against the live upstream source, not estimated. They are the input for
`scripts/mm-profile.sh` (Task 18) and for the eval harness (Task 15).

Source: `https://api.github.com/repos/mattermost/mattermost/contents/api/v4/source` on 2026-12-13.

## Shape of the source

The upstream publishes **57 YAML fragments**, not one OpenAPI document, and they are not self-contained:

| fact | measured |
|---|---|
| fragment files | 57 |
| files that carry `paths` under a `paths:` key | 0 |
| fragment format | **top-level keys are the paths themselves** (`/api/v4/users/login: { post: … }`) |
| file holding the schemas | `definitions.yaml`, under `components.schemas` |
| schemas there | 238 |
| `$ref` total across all fragments | 2704 |
| `$ref`s that resolve **inside their own fragment** | 145 |
| `$ref`s that need `definitions.yaml` | 2559 |

So a fragment cannot be parsed on its own: 2559 of 2704 refs point at `#/components/schemas/...`, which only
`definitions.yaml` provides. The merge is not a convenience, it is a requirement.

## Merge recipe (verified end to end)

1. Fetch all 57 fragment files.
2. For each fragment except `definitions.yaml`, move every top-level key that starts with `/` into one shared
   `paths` map. No path collides across fragments.
3. Take `components` from `definitions.yaml` (238 schemas) as the document's `components`.
4. Wrap as `{ openapi: "3.1.0", info: { title, version }, servers: [{ url }], paths, components }`.

Measured result of that recipe:

| fact | measured |
|---|---|
| paths | 481 |
| operations | **603** |
| `$ref`s unresolved after merge | **0** |
| duplicate `operationId` | 1 pair: `SearchFiles` on `POST /api/v4/files/search` and `POST /api/v4/teams/{team_id}/files/search` |
| serialized size | 936 KB |
| merged document accepted by our `parseSpec` | **yes, in 267 ms** |
| operations with a `bodySchema` | 216 |
| parameters total | 803 |
| methods | GET 240, POST 228, PUT 62, DELETE 58, PATCH 11, HEAD 4 |

The 603 figure in the design spec (§ 11.3, § 13.4) is therefore correct, and it is reachable by our own parser
without changes: `parseSpec` resolves every local `$ref`, flattens all 603 operations and returns a stable
`specHash` (`bb715eb77933…`) in a quarter of a second.

## The one duplicate id

`SearchFiles` appears twice. `parseSpec` disambiguates deterministically through `uniqueId` (base, then
`base_METHOD`, then `base_<n>`), so the second becomes `SearchFiles_POST`. Consequence for the profile: the
profiler and `check` must key on the **parser's** ids, never on the raw spec's `operationId`, or one of the two
search endpoints would be silently dropped from the artifact. Worth an assertion in the Task 18 invariant test
rather than a comment: `operations.length === 603` and `new Set(ids).size === 603`.

## What this means for the eval threshold

The design spec sets the Mattermost bar at ≥ 90 % operation-selection accuracy over 30 questions. With 603
operations and 216 write bodies that is a routing problem, not a rendering one, so the eval must assert the
chosen `operationId` (exactly one) rather than the rendered surface. The `adminOnly`/`requires` path
(§ 13.4 item 17) is testable without a live instance: the profile carries `requires`, so a 403 explanation can be
asserted from the profile alone.

## Reproduce

```bash
bun run --cwd packages/api-profiler src/cli.ts profile --spec http://localhost:8090/openapi.json  # mock, sanity
# the real one is the script this note specifies:
bash scripts/mm-profile.sh   # writes specs/mattermost.yaml, then profile → merge → check
```

`specs/mattermost.yaml` is committed so the artifact is reproducible offline; the script regenerates it, and the
invariant test runs against the committed file.
