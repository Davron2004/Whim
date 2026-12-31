# flow-benchmark Specification

## Purpose
TBD - created by archiving change faster-generation. Update Purpose after archive.
## Requirements
### Requirement: The flow benchmark drives the device's flow end to end

`server/flowbench.mjs` SHALL, for each selected case of an eval-set manifest, post `/v1/clarify` with the
case prompt, answer every returned question with its first option, post `/v1/rewrite` with the prompt and
those answers, and post `/v1/generate` with the rewritten prompt, the same answers and the name the rewrite proposed, if any — the request shapes
the device sends — against the server URL given on the command line, under a fresh device id per case. It
SHALL reach the server over HTTP only and SHALL import nothing from the server besides contract types.
Cases SHALL come from `--eval-set <dir>` (a directory holding a `manifest.json`) filtered by `--cases`, and
`--parallel <n>` SHALL bound how many cases run at once. It SHALL exit `0` when every case delivered a
`result`, `1` when any case did not, and `2` on invalid arguments or an unreadable eval set.

#### Scenario: The flow reaches generate with the device's shapes

- **WHEN** the benchmark runs one case against a server whose clarify returns two questions and whose
  rewrite returns a rewritten prompt
- **THEN** the rewrite request carries the case prompt and both questions answered with their first
  options, the generate request carries the rewritten prompt, the same two answers and the proposed name, and all three
  requests carry the same syntactically valid device id

#### Scenario: Bad arguments are refused

- **WHEN** the benchmark is started without a server URL or with an eval-set path holding no manifest
- **THEN** it exits `2` without sending any request

### Requirement: The report times every phase and stage

For each case the report SHALL record every phase's HTTP status and wall-clock duration, and for generate:
the time to the stream's first event, each stage's duration from its `start` to its `done` event (attempt
qualified for repairs), the repair count, the time from the last stage's `done` to the terminal event, and
the terminal outcome — for a failure, its reason and attempt count. It SHALL print one table row per case,
print per-phase median and maximum durations across the run, and write the whole report as JSON to the
path given by `--json`.

#### Scenario: Stage durations come from the stage events

- **WHEN** a generate stream emits plan, generate, check and run stage events with `start` and `done`,
  then a `result`
- **THEN** the report holds a non-negative duration for each of those stages and for the stretch between
  the last `done` and the `result`, and their order matches the events

#### Scenario: A failed generation is reported with its reason

- **WHEN** the generate stream ends with a `failure` event
- **THEN** the case's outcome is `failure` with that event's reason and attempt count, and the run exits
  `1`

### Requirement: Delivered sources feed the corpus-eval scorer

With `--save-sources <dir>`, the benchmark SHALL write each delivered app's source to `<dir>/<caseId>.ts`,
so `evals/cli.mjs run --eval-set <set> --source-dir <dir>` scores exactly the benchmarked output. A case
without a delivered app SHALL write no file. A delivered change SHALL be written beside it, to
`<dir>/<caseId>.change.ts`. The report SHALL carry the summary line each `result` came with.

#### Scenario: A delivered source is saved byte for byte

- **WHEN** the benchmark runs two cases with `--save-sources` and one ends in `result`, the other in
  `failure`
- **THEN** the first case's file holds the `result` event's `app.source` byte for byte and no file exists
  for the second

#### Scenario: A change can be compared with what it started from

- **WHEN** a case with a `change` delivers both times, and the second `result` carries a summary
- **THEN** the two sources are in `<caseId>.ts` and `<caseId>.change.ts`, and the report's change holds the summary's text

### Requirement: Recorded inputs can be replayed

The report SHALL record each run's rewritten prompt and proposed name beside its clarify answers. With `--inputs <report.json>`, the benchmark SHALL send no
clarify or rewrite and SHALL post `/v1/generate` with the answers, rewritten prompt and name the report holds for the case, its first recorded run
serving every run, so configurations compared with one report build from the same inputs. When the report holds none for a selected case, or
holds them for a differently worded prompt, the benchmark SHALL exit `2` naming the case, before sending any request. `--inputs` with
`--stop-after` SHALL be refused.

#### Scenario: Two rosters build from the same inputs

- **WHEN** a second run is given the first run's report
- **THEN** the server sees only `/v1/generate` posts, with bodies equal to the first run's

#### Scenario: A case the report can't serve

- **WHEN** a selected case ended at a `limit` in the recorded run
- **THEN** the benchmark exits `2` naming it, and nothing is sent

### Requirement: Retries of a temporary refusal are opt-in, wait as asked and are counted

With `--retries <n>`, a phase refused with `policy_unavailable`, `provider_unavailable` or `server_busy` SHALL be re-posted up to
`n` times, each time after the response's `Retry-After`, or without one at once for `policy_unavailable` and after 5 seconds for the
other two. A `Retry-After` over 5 minutes SHALL NOT be waited for. The report SHALL record how many retries each phase used, and the
phase's duration SHALL cover every attempt and no wait. Without the flag, the first refusal SHALL be reported as that phase's outcome.

#### Scenario: A transient refusal is retried when asked

- **WHEN** the server answers the first clarify post with `503 policy_unavailable` and the second with
  `200`, and the benchmark runs with `--retries 1`
- **THEN** the clarify phase reports status `200`, one retry, and a duration covering both posts

#### Scenario: An outage is waited out

- **WHEN** clarify is answered `503 provider_unavailable` with `Retry-After: 42` and then `200`, with `--retries 1`
- **THEN** the second post goes out 42 seconds later, and the wait is not part of the phase's duration

#### Scenario: Without retries the refusal is the result

- **WHEN** the server answers clarify with `503 policy_unavailable` and the benchmark runs without
  `--retries`
- **THEN** the clarify phase reports status `503` with the `policy_unavailable` error and zero retries

### Requirement: What the provider stops is counted apart from failures

The report SHALL mark a case ended by a `provider_unavailable` refusal, or by a `failure` event with `cause: 'provider_unavailable'`, as stopped by the
provider, and its summary SHALL count such cases apart from failures. The benchmark SHALL still exit `1` when there is one.

#### Scenario: An outage during a comparison

- **WHEN** one case's build ends in a `failure` event carrying that cause and another's in one without it
- **THEN** the summary holds one case stopped by the provider and one failure

