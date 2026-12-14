# Tool-selection evals

`packages/api-profiler/src/eval.ts` asks the model, one question at a time, which
operation a user's request needs, and scores the answer against a JSONL suite.
It measures *selection* only — nothing is executed against a target, so a run
needs the gateway and the target's spec/profile, not its container.

The model is offered the same menu the server offers: tool name, method, path
and the profile's description (`when`, a `NOT:` line, notes). The harness builds
that menu from the parsed spec plus the committed profile, reproducing
`buildTools`/`classifyOperations` from `packages/a2ui-server` rather than
importing them, because the server consumes profiler artifacts and the reverse
dependency would be a cycle. The menu for petstore is the profile's 19
operations, unchanged.

`correct` requires the reply to name the expected operation exactly once. A
reply naming two tools is wrong even when one is right, because the server would
have executed one arbitrary call. A reply with no JSON, or naming a tool outside
the menu, is `got: null`.

`skipped` holds questions a gateway fault prevented from being answered at all —
an HTTP failure, a refused connection, a timeout. A model that answers in prose is
*not* skipped: that is a wrong answer and is scored as one.

`accuracy = correct / (total - skipped.length)`, and an all-skipped run reports
`0`, never `NaN`. That number is a per-question rate, so the CLI does **not**
compare it against the bar when anything was skipped: `bar -> not measured (N of
M questions skipped)`, and the process exits non-zero. The alternative is the
misreport this rule exists to prevent — "9 of 16 answered, all right" computes to
`accuracy 1.000`, which would certify a 90 % acceptance bar that nobody measured.

Every expectation is validated against the menu before the first request. An
unknown expectation is a hard error naming it: a typo in a suite is not a
product failure, and scoring it as one is how a suite rots.

The profile is cross-checked against the spec with the same
`checkProfileInvariants` the server uses at startup, so an eval cannot score a menu
the product would refuse to load. A target with no profile is unaffected: the menu
then falls back to the spec's own descriptions, which is the server's `fallback`
mode too.

## petstore

Run:

```bash
bun run --cwd packages/api-profiler src/eval.ts --target petstore
```

Environment: gateway at `http://localhost:4000/v1`, model `deepseek-flash`,
`temperature: 0` (set by `createOpenAiLlm`), suite `evals/petstore.jsonl`
(16 questions over read, create, update and delete). The petstore container on
`127.0.0.1:8080` was **not** started: selection is scored from the menu, no
request reaches the target.

```text
target: petstore
model: deepseek-flash at http://localhost:4000/v1, temperature 0
questions: 16
answered: 16
correct: 16
accuracy: 1.000 (100.0% of the answered questions)
bar: 90% -> pass
skipped: 0
failures: 0
```

The exit code is `0` only on `bar -> pass`. `not measured` and `fail` both exit
non-zero, so a CI gate reads the verdict instead of parsing prose.

`total 16 / correct 16 / accuracy 1.000`. No failures, so there is no failure
list to record. A second run of the same command reproduced 16/16, and neither
run appended to `var/metrics.jsonl` (186 lines before and after).

A perfect score deserves suspicion, so it was checked with a control: the same
live model and menu against a scratch suite whose expectations were deliberately
mislabelled in two of three questions. It scored 1/3 and reported both failures
as expected — `findPetsByStatus` expected, `findPetsByTags` chosen for the tags
question, and `getInventory` chosen for the per-status count. The model
discriminates; the suite is not passing by accident. `--dump-prompt` prints the
exact prompt for the first question (a 72-line dump: the 19-tool menu plus the
one-line question) when a surprising score needs diagnosing.

## orders

Run:

```bash
bun run --cwd packages/api-profiler src/eval.ts --target orders
```

Environment: gateway at `http://localhost:4000/v1`, model `deepseek-flash`,
`temperature: 0`, suite `evals/orders.jsonl` (8 questions over `ListOrders`,
`GetOrder`, `UpdateOrder`, `CreateRefund` and `ListRefunds`), with
`specs/orders.json` and `profiles/orders.json` in place. The orders mock on
`127.0.0.1:8090` was running during the run but selection makes no request to
it.

```text
target: orders
model: deepseek-flash at http://localhost:4000/v1, temperature 0
questions: 8
answered: 8
correct: 8
accuracy: 1.000 (100.0% of the answered questions)
bar: 90% -> pass
skipped: 0
failures: 0
```

Exit code `0` (`bar -> pass`). `total 8 / correct 8 / accuracy 1.000`, no
failures and no skips. The run did not append to `var/metrics.jsonl` (210 lines
before and after).

## mattermost

Not run, and no suite exists here. `evals/mattermost.jsonl` belongs to Task 18,
which owns the Mattermost profile it must be checked against; authoring
expectations against 603 unprofiled operations would pin ids nobody has produced
yet. The task's 90 % bar is therefore not measured by this note.
