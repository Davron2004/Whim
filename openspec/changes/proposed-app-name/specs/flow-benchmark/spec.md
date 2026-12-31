## MODIFIED Requirements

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
