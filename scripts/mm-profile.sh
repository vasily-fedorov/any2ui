#!/usr/bin/env bash
#
# Build the Mattermost target: download the 57 upstream YAML fragments, merge
# them into specs/mattermost.yaml, then run profile -> merge -> check.
#
# The upstream publishes the API as 57 fragment files whose top-level keys are
# paths (no `paths:` wrapper); 2559 of 2704 `$ref`s only resolve against
# definitions.yaml, so the merge is mandatory. See docs/notes/mattermost-spec.md
# for the measured facts and the recipe this script implements.
set -Eeuo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LISTING_URL="https://api.github.com/repos/mattermost/mattermost/contents/api/v4/source"
RAW_BASE="https://raw.githubusercontent.com/mattermost/mattermost/master/api/v4/source"
SPEC_PATH="$REPO_ROOT/specs/mattermost.yaml"
EXPECTED_FRAGMENTS=57

on_err() {
  local status=$?
  echo "mm-profile: command failed (exit ${status}): ${BASH_COMMAND}" >&2
  exit "$status"
}
trap on_err ERR

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mm-profile.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
usage: mm-profile.sh

Downloads the Mattermost API v4 fragments, merges them into
specs/mattermost.yaml (idempotent bytes), then runs:

  api-profiler profile --spec specs/mattermost.yaml --target mattermost
  api-profiler merge --target mattermost
  api-profiler check --target mattermost

Needs network access to api.github.com and raw.githubusercontent.com, and
OPENAI_API_KEY for the LLM gateway (http://localhost:4000/v1 by default).
EOF
}

case "${1:-}" in
  -h | --help)
    usage
    exit 0
    ;;
  "")
    ;;
  *)
    echo "mm-profile: unknown argument $1" >&2
    usage >&2
    exit 2
    ;;
esac

command -v curl >/dev/null 2>&1 || { echo "mm-profile: curl is required" >&2; exit 1; }
command -v bun >/dev/null 2>&1 || { echo "mm-profile: bun is required" >&2; exit 1; }

mkdir -p "$TMP_DIR/fragments"

# One contents API call for the directory listing; bodies come from
# raw.githubusercontent.com (A2: the unauthenticated contents API is limited to
# 60 requests/hour).
listing_status=0
curl -fsS --max-time 30 -H "Accept: application/vnd.github+json" \
  -o "$TMP_DIR/listing.json" "$LISTING_URL" || listing_status=$?
if [ "$listing_status" -ne 0 ]; then
  echo "mm-profile: failed to fetch fragment listing from $LISTING_URL (curl exit ${listing_status})" >&2
  exit "$listing_status"
fi

# Parse the listing with bun: require a JSON array of exactly 57 .yaml entries
# including definitions.yaml. Emit name<TAB>download_url lines.
bun - "$TMP_DIR/listing.json" "$TMP_DIR/files.tsv" "$RAW_BASE" "$EXPECTED_FRAGMENTS" <<'BUN'
import { readFileSync, writeFileSync } from "node:fs";

const [listingPath, outPath, rawBase, expectedText] = process.argv.slice(2);
if (listingPath === undefined || outPath === undefined || rawBase === undefined || expectedText === undefined) {
  console.error("mm-profile: internal error: missing listing arguments");
  process.exit(1);
}
const expected = Number(expectedText);

let parsed: unknown;
try {
  parsed = JSON.parse(readFileSync(listingPath, "utf8"));
} catch (error) {
  console.error(`mm-profile: listing is not valid JSON: ${(error as Error).message}`);
  process.exit(1);
}
if (!Array.isArray(parsed)) {
  console.error("mm-profile: listing response is not an array");
  process.exit(1);
}

const entries = parsed.filter(
  (entry): entry is { name: string; download_url?: string | null } =>
    typeof entry === "object" &&
    entry !== null &&
    typeof (entry as { name?: unknown }).name === "string" &&
    (entry as { name: string }).name.endsWith(".yaml"),
);
const names = entries.map((entry) => entry.name).sort();
if (names.length !== expected) {
  console.error(
    `mm-profile: expected exactly ${expected} .yaml fragments, got ${names.length}`,
  );
  process.exit(1);
}
if (!names.includes("definitions.yaml")) {
  console.error("mm-profile: listing has no definitions.yaml; cannot supply components.schemas");
  process.exit(1);
}
const duplicates = names.filter((name, index) => index > 0 && names[index - 1] === name);
if (duplicates.length > 0) {
  console.error(`mm-profile: duplicate fragment names in listing: ${[...new Set(duplicates)].join(", ")}`);
  process.exit(1);
}

const lines = entries
  .slice()
  .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  .map((entry) => {
    const url =
      typeof entry.download_url === "string" && entry.download_url.startsWith("https://")
        ? entry.download_url
        : `${rawBase}/${entry.name}`;
    return `${entry.name}\t${url}`;
  });
writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
console.log(`mm-profile: listing ok: ${names.length} .yaml fragments (including definitions.yaml)`);
BUN

# Fetch every body from raw.githubusercontent.com in parallel; retry each failed
# fetch twice (three attempts total) and fail naming the file.
pids=()
names=()
while IFS=$'\t' read -r name url; do
  [ -n "$name" ] || continue
  names+=("$name")
  (
    attempt=1
    while [ "$attempt" -le 3 ]; do
      if curl -fsS --max-time 60 -o "$TMP_DIR/fragments/$name" "$url"; then
        exit 0
      fi
      if [ "$attempt" -lt 3 ]; then
        sleep 1
      fi
      attempt=$((attempt + 1))
    done
    echo "mm-profile: failed to fetch ${name} from ${url} after 2 retries" >&2
    exit 1
  ) &
  pids+=("$!")
done < "$TMP_DIR/files.tsv"

failed=0
for pid in "${pids[@]}"; do
  if ! wait "$pid"; then
    failed=1
  fi
done
if [ "$failed" -ne 0 ]; then
  echo "mm-profile: one or more fragment downloads failed" >&2
  exit 1
fi

downloaded=0
for name in "${names[@]}"; do
  [ -s "$TMP_DIR/fragments/$name" ] || {
    echo "mm-profile: fragment ${name} is missing or empty after download" >&2
    exit 1
  }
  downloaded=$((downloaded + 1))
done
if [ "$downloaded" -ne "$EXPECTED_FRAGMENTS" ]; then
  echo "mm-profile: expected ${EXPECTED_FRAGMENTS} fragments, downloaded ${downloaded}" >&2
  exit 1
fi
if [ ! -s "$TMP_DIR/fragments/definitions.yaml" ]; then
  echo "mm-profile: definitions.yaml is missing or empty" >&2
  exit 1
fi
echo "mm-profile: downloaded ${downloaded} fragments"

# Structural merge: paths from every fragment except definitions.yaml (top-level
# keys starting with /), components from definitions.yaml, wrapped with
# openapi/info/servers. Deterministic key order keeps the bytes idempotent.
MM_FRAG_DIR="$TMP_DIR/fragments" MM_OUT="$TMP_DIR/mattermost.yaml" MM_STATS="$TMP_DIR/stats.json" \
  bun --cwd "$REPO_ROOT/packages/api-profiler" - <<'BUN'
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { parseSpec } from "@a2ui/shared-protocol/openapi";

const fragDir = process.env["MM_FRAG_DIR"];
const outPath = process.env["MM_OUT"];
const statsPath = process.env["MM_STATS"];
if (fragDir === undefined || outPath === undefined || statsPath === undefined) {
  console.error("mm-profile: internal error: missing merge paths");
  process.exit(1);
}

const files = readdirSync(fragDir)
  .filter((name) => name.endsWith(".yaml"))
  .sort();
if (files.length !== 57) {
  console.error(`mm-profile: expected 57 fragment files in ${fragDir}, found ${files.length}`);
  process.exit(1);
}

const paths: Record<string, unknown> = {};
let components: Record<string, unknown> | undefined;
let pathCollisions = 0;
for (const file of files) {
  const parsed = parseYaml(readFileSync(`${fragDir}/${file}`, "utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    console.error(`mm-profile: fragment ${file} is not a YAML mapping`);
    process.exit(1);
  }
  const doc = parsed as Record<string, unknown>;
  if (file === "definitions.yaml") {
    const candidate = doc["components"];
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
      console.error("mm-profile: definitions.yaml has no components mapping");
      process.exit(1);
    }
    components = candidate as Record<string, unknown>;
    continue;
  }
  for (const [key, value] of Object.entries(doc)) {
    if (!key.startsWith("/")) continue;
    if (Object.hasOwn(paths, key)) {
      console.error(`mm-profile: path ${key} appears in ${file} and another fragment`);
      pathCollisions += 1;
      continue;
    }
    paths[key] = value;
  }
}
if (pathCollisions > 0) process.exit(1);
if (components === undefined) {
  console.error("mm-profile: definitions.yaml did not supply components");
  process.exit(1);
}

const sortedPaths: Record<string, unknown> = {};
for (const key of Object.keys(paths).sort()) sortedPaths[key] = paths[key];

const merged = {
  openapi: "3.1.0",
  info: { title: "Mattermost API v4", version: "4.0.0" },
  servers: [{ url: "http://localhost:8065" }],
  paths: sortedPaths,
  components,
};

// Count every local $ref and whether its JSON-pointer target exists in the merged doc.
let refsTotal = 0;
const unresolved: string[] = [];
function resolvePointer(ref: string): boolean {
  if (!ref.startsWith("#/")) return false;
  let target: unknown = merged;
  for (const rawSegment of ref.slice(2).split("/")) {
    const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (typeof target !== "object" || target === null || !(segment in (target as Record<string, unknown>))) {
      return false;
    }
    target = (target as Record<string, unknown>)[segment];
  }
  return true;
}
function walkRefs(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) walkRefs(item);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const record = node as Record<string, unknown>;
  const ref = record["$ref"];
  if (typeof ref === "string") {
    refsTotal += 1;
    if (!resolvePointer(ref)) unresolved.push(ref);
  }
  for (const [key, value] of Object.entries(record)) {
    if (key !== "$ref") walkRefs(value);
  }
}
walkRefs(merged);

const yamlText = stringifyYaml(merged, { lineWidth: 0 });
writeFileSync(outPath, yamlText, "utf8");

const parsedSpec = parseSpec(yamlText, undefined);
const ids = parsedSpec.operations.map((operation) => operation.id);
const methods: Record<string, number> = {};
for (const operation of parsedSpec.operations) {
  methods[operation.method] = (methods[operation.method] ?? 0) + 1;
}
const rawIds = new Map<string, number>();
function walkOperationIds(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) walkOperationIds(item);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const record = node as Record<string, unknown>;
  if (typeof record["operationId"] === "string") {
    rawIds.set(record["operationId"], (rawIds.get(record["operationId"]) ?? 0) + 1);
  }
  for (const value of Object.values(record)) walkOperationIds(value);
}
walkOperationIds(sortedPaths);
const duplicateRawIds = [...rawIds].filter(([, count]) => count > 1).map(([id, count]) => `${id} x${count}`);

const stats = {
  fragments: files.length,
  schemas: Object.keys((components["schemas"] ?? {}) as Record<string, unknown>).length,
  paths: Object.keys(sortedPaths).length,
  operations: parsedSpec.operations.length,
  distinctOperationIds: new Set(ids).size,
  duplicateIdsAfterParser: parsedSpec.operations.length - new Set(ids).size,
  duplicateRawIds,
  refsTotal,
  unresolvedRefs: unresolved.length,
  unresolvedExamples: unresolved.slice(0, 10),
  methods,
  operationsWithBody: parsedSpec.operations.filter((operation) => operation.bodySchema !== undefined).length,
  parameters: parsedSpec.operations.reduce((sum, operation) => sum + operation.parameters.length, 0),
  specHash: parsedSpec.specHash,
  bytes: Buffer.byteLength(yamlText),
};
writeFileSync(statsPath, JSON.stringify(stats, null, 2), "utf8");

if (stats.unresolvedRefs !== 0) {
  console.error(`mm-profile: unresolved $ref count = ${stats.unresolvedRefs}: ${unresolved.slice(0, 5).join(", ")}`);
  process.exit(1);
}
if (stats.duplicateIdsAfterParser !== 0) {
  console.error(`mm-profile: duplicate operation ids after parser disambiguation = ${stats.duplicateIdsAfterParser}`);
  process.exit(1);
}
console.log(
  `mm-profile: merged ${stats.fragments} fragments -> ${stats.paths} paths, ` +
    `${stats.operations} operations, ${stats.schemas} schemas, ` +
    `refs ${stats.refsTotal} (unresolved ${stats.unresolvedRefs}), ` +
    `duplicate ids after parser disambiguation ${stats.duplicateIdsAfterParser}`,
);
BUN

# Idempotence: compare the freshly merged bytes with the committed spec.
before_hash=""
if [ -f "$SPEC_PATH" ]; then
  before_hash="$(sha256sum "$SPEC_PATH" | awk '{print $1}')"
fi
after_hash="$(sha256sum "$TMP_DIR/mattermost.yaml" | awk '{print $1}')"
if [ -n "$before_hash" ] && [ "$before_hash" = "$after_hash" ]; then
  echo "mm-profile: spec bytes unchanged (sha256 ${after_hash}, byte-identical to existing specs/mattermost.yaml)"
else
  if [ -n "$before_hash" ]; then
    echo "mm-profile: spec changed: old sha256 ${before_hash} -> new sha256 ${after_hash} (upstream moved; profile cache key will miss, which is correct)"
  else
    echo "mm-profile: spec created: sha256 ${after_hash}"
  fi
fi
mv "$TMP_DIR/mattermost.yaml" "$SPEC_PATH"
chmod 644 "$SPEC_PATH"

# Print the measured shape before the LLM run so nobody starts it expecting a
# 30-second job.
read -r fragment_count path_count operation_count duplicate_count unresolved_count <<EOF
$(bun -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log([s.fragments,s.paths,s.operations,s.duplicateIdsAfterParser,s.unresolvedRefs].join(" "))' "$TMP_DIR/stats.json")
EOF
pass1_chunks=$(( (operation_count + 59) / 60 ))
echo "mm-profile: spec shape: fragments=${fragment_count} paths=${path_count} operations=${operation_count} unresolved_refs=${unresolved_count} duplicate_ids_after_parser=${duplicate_count}"
echo "mm-profile: about to profile ${operation_count} operations: ${pass1_chunks} pass-1 chunks of 60 operations + pass 2 (each chunk is one LLM call; expect ~8-10 minutes and ~\$0.2-0.3 at the gateway http://localhost:4000/v1)"
if [ "$duplicate_count" -ne 0 ] || [ "$unresolved_count" -ne 0 ]; then
  echo "mm-profile: spec is not fully resolvable by the parser (duplicates=${duplicate_count}, unresolved=${unresolved_count}); exiting 1" >&2
  exit 1
fi

run_step() {
  local label="$1"
  shift
  echo "mm-profile: running ${label}: $*"
  if "$@"; then
    return 0
  fi
  local status=$?
  echo "mm-profile: FAILED at ${label}: $* (exit ${status})" >&2
  exit "$status"
}

run_step "profile" bun run --cwd "$REPO_ROOT/packages/api-profiler" src/cli.ts profile \
  --spec "$SPEC_PATH" --target mattermost
run_step "merge" bun run --cwd "$REPO_ROOT/packages/api-profiler" src/cli.ts merge --target mattermost
run_step "check" bun run --cwd "$REPO_ROOT/packages/api-profiler" src/cli.ts check --target mattermost

bun - "$TMP_DIR/stats.json" "$SPEC_PATH" <<'BUN'
import { readFileSync, statSync } from "node:fs";

const statsPath = process.argv[2];
const specPath = process.argv[3];
if (statsPath === undefined || specPath === undefined) process.exit(1);
const stats = JSON.parse(readFileSync(statsPath, "utf8")) as {
  fragments: number;
  paths: number;
  operations: number;
  distinctOperationIds: number;
  duplicateIdsAfterParser: number;
  duplicateRawIds: string[];
  refsTotal: number;
  unresolvedRefs: number;
  methods: Record<string, number>;
  operationsWithBody: number;
  parameters: number;
  specHash: string;
  bytes: number;
};
const sizes = statSync(specPath).size;
console.log("mm-profile: measured shape:");
console.log(`  fragments: ${stats.fragments}`);
console.log(`  paths: ${stats.paths}`);
console.log(`  operations: ${stats.operations} (distinct operation ids: ${stats.operations - stats.duplicateIdsAfterParser}; duplicate ids after parser disambiguation: ${stats.duplicateIdsAfterParser})`);
console.log(`  raw duplicate operationIds: ${stats.duplicateRawIds.length === 0 ? "none" : stats.duplicateRawIds.join(", ")}`);
console.log(`  unresolved refs: ${stats.unresolvedRefs} (of ${stats.refsTotal} refs)`);
console.log(
  `  methods: ${Object.entries(stats.methods)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([method, count]) => `${method} ${count}`)
    .join(", ")}`,
);
console.log(`  operations with body: ${stats.operationsWithBody}; parameters: ${stats.parameters}`);
console.log(`  specHash: ${stats.specHash}`);
console.log(`  spec bytes: ${sizes} (${(sizes / 1024 / 1024).toFixed(2)} MiB)`);
BUN

echo "mm-profile: done"
