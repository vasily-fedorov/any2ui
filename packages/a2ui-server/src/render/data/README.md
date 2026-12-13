# Vendored A2UI schema data

Two JSON documents are vendored here, byte-identical to their upstream sources.
Do not edit, reformat, or minify them: a re-copy after a `web_core` upgrade is
meant to be a byte-for-byte drop-in.

## Provenance

Source package: `@a2ui/web_core@0.18.0`

| File here | Upstream path (from the repo root) | Bytes | sha256 |
| --- | --- | --- | --- |
| `basic-catalog.json` | `spikes/a2ui-react/node_modules/@a2ui/web_core/src/v1_0/schemas/catalogs/basic/catalog.json` | 54335 | `6db6dcb0e21403c996db708023960d14c5c114c82763c3a1dcedc16adb79269e` |
| `common-types.json` | `spikes/a2ui-react/node_modules/@a2ui/web_core/src/v1_0/schemas/common_types.json` | 16439 | `f6af09717926133df99d7c5f42e1bfa309bc648617f6655984eb284640788712` |

The `basic-catalog.json` document declares 18 components and 14 functions.

## Why vendored rather than imported

`@a2ui/web_core` is not a workspace dependency of this repo — it exists only
inside the `spikes/a2ui-react` spike's `node_modules`. Its package `exports` map
exposes catalog *code* (`./catalogs/basic/v1`), not the schema JSON, so the
documents cannot be imported as data. Re-deriving them from the runtime catalog
objects would drift from the spec without anyone noticing, so the files are
copied and their hashes are recorded above.

## Re-identifying on load

`src/render/catalog.ts` does not use either file's declared `$id` verbatim. The
catalog's `$id` is rewritten to our published `catalogId`, and `common_types`
is re-identified into that same URL space, because the files' relative refs
(`common_types.json#/$defs/...` from the catalog, `catalog.json#/$defs/anyFunction`
from `common_types`) resolve against whichever `$id` each document carries.
Registering the documents under their declared ids yields 17 compile failures
and then 12 more; see the comment on `commonTypesSchema` for the measured
sequence, and the `all 18 basic components compile` test for the guard.

## Upgrading `web_core`

Re-copy both files from the new package, recompute the two sha256 values above
and update this table, then run `bun test packages/a2ui-server`. The compile test
and the trap tests will fail loudly if the new schemas move a ref.
