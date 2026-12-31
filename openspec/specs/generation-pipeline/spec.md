# generation-pipeline Specification

## Purpose
The real, bounded generation state machine behind the unchanged `Pipeline` seam: plan → generate →
check → run with a budgeted repair loop, the OpenRouter-backed model seam, one-extraction
app-record assembly, and post-abort usage reconciliation, replacing the stub for both
`/v1/generate` and `/v1/rewrite`. Covers stage narration over the existing `GenerationEvent`
contract, the model-client and API-key seams, prompt assembly's single sources of truth, plan
validation, the check/run gates (including the burned-ID allocation floor), the repair loop's
diagnostics-in-context contract, harness-only app-record assembly, honest no-source regeneration,
and cancellation semantics at every boundary.
## Requirements
### Requirement: The pipeline is a bounded state machine

The generation pipeline SHALL be a state machine over the stages `plan → generate → check → run`, with a
`repair` loop that re-enters `generate`'s successor states. It SHALL enforce two independent bounds: at
most **2 plan attempts** (an initial plan plus one re-ask after a validation failure) and at most **3
repair attempts** (so at most 4 candidate sources are produced in one run). Both bounds SHALL be
constructor-injectable parameters with those defaults, so tests can drive exhaustion cheaply. A run SHALL
leave the machine in exactly one of three outcomes — delivered, failed, or aborted — and SHALL NOT be able
to loop indefinitely for any model output, including a model that returns identical text every attempt.
Both the initial generate turn's candidate source and each repair round's candidate source SHALL have an
optional leading markdown fence unwrapped before entering the check stage, since some engineer models wrap
a reply in a fence despite being told to reply with source only, and a fence left in place would otherwise
fail the check and spend a repair round on the fence itself.

#### Scenario: Repair cap is honoured

- **WHEN** a scripted model returns a different candidate on every attempt, and each fails the check stage
- **THEN** the run emits exactly 3 `repair` stage pairs, produces 4 candidates in total, and ends with a
  single `failure` terminal event whose `attempts` equals 4

#### Scenario: Successful repair stops the loop

- **WHEN** the first candidate fails the check stage and the first repair produces a clean candidate that
  also passes the run stage
- **THEN** exactly one `repair` stage pair is emitted, no further repair is attempted, and the run ends
  with a `result` terminal event

#### Scenario: Plan re-ask is bounded

- **WHEN** the model returns a plan that fails validation twice in a row
- **THEN** exactly two `plan` stage pairs are emitted, no `generate` stage begins, and the run ends with a
  single `failure` terminal event

#### Scenario: A fenced engineer reply costs no repair round

- **WHEN** the generate turn's reply is wrapped in a ```typescript fence
- **THEN** the source is unwrapped before the check stage runs, and the run delivers its result with no
  `repair` stage ever beginning

### Requirement: Stage events narrate the machine over the existing contract

Every state transition SHALL be reported with the contract's existing vocabulary and no additions: a
`stage` event with `status: 'start'` before the stage's work and `status: 'done'` after it, for
`stage ∈ plan|generate|check|run|repair`. On repair round *n* (1-based) the `repair` event and every
subsequent `check` and `run` event of that round SHALL carry `attempt: n`; events of the initial round
SHALL omit `attempt`. Model text produced during `generate` and during a repair SHALL stream as `token`
events. Every diagnostic the pipeline observes SHALL be forwarded as a `diagnostic` event as it is
observed, so no finding reaches the client only inside the terminal event. Exactly one `usage` event SHALL
be emitted immediately before the terminal event, carrying the run's accumulated token totals across all
model calls. The rewrite stage SHALL NOT appear in this stream — it stays a separate unary endpoint, and
the `GenerationEvent.stage` enum SHALL NOT be widened.

#### Scenario: Attempt numbering is visible

- **WHEN** a run needs two repair attempts before succeeding
- **THEN** the stream contains `repair` start/done with `attempt: 1`, then `check`/`run` events with
  `attempt: 1`, then the same with `attempt: 2`, and the initial round's `check`/`run` events carry no
  `attempt`

#### Scenario: One usage event, before the terminal

- **WHEN** any run completes, whether delivered or failed
- **THEN** the stream contains exactly one `usage` event, it is the second-to-last event, and its totals
  equal the sum of every model call the run made

#### Scenario: Diagnostics stream as they are found

- **WHEN** the check stage produces three diagnostics on the first candidate
- **THEN** three `diagnostic` events appear before the `check` stage's `done` event, and the same
  diagnostics also appear in the terminal `failure` event's accumulated list if the run ultimately fails

### Requirement: Exactly one terminal event per completed run

A run that completes SHALL emit exactly one terminal event as its last event: `result` carrying the
harness-validated `WireAppRecord` and, when the summariser produced one, the run's summary; or `failure` carrying user-facing prose, the attempt count,
and the accumulated diagnostics on any failure. `failure.reason` SHALL be product prose the device can
render directly; it SHALL NOT contain diagnostic `kind` strings, model output, stack traces, provider
names, or internal state names. A run aborted by the client SHALL emit no terminal event.

A summary SHALL never be delivered as its own event, before the terminal event, or on a run that produced no
record — it exists only as a field on `result`, so a truncated stream can never deliver a description of an
app that was not delivered.

In a failure that is staying broken, the prose SHALL contain zero whim-words: the sentence gets shorter, not
warmer.

#### Scenario: Failure prose is user-facing

- **WHEN** a run exhausts its repair budget
- **THEN** the `failure` event's `reason` is plain product prose, and every technical detail the client may
  choose to surface is carried in `diagnostics[].hint` instead

#### Scenario: An internal error is still one terminal event

- **WHEN** a stage throws an unexpected exception (a model transport error, a builder crash)
- **THEN** the run still ends with exactly one `failure` terminal event rather than an unhandled rejection
  or a truncated stream, and the exception's text does not appear in `reason`

#### Scenario: The summary never arrives on its own

- **WHEN** the full event sequence of a summarised run is inspected
- **THEN** the summary appears only inside the single terminal `result` event, and no separate summary event exists

#### Scenario: A staying-broken failure is plain

- **WHEN** a run ends without a working app and its `reason` is inspected
- **THEN** the prose is short, acknowledges the outcome once, and carries no playful word

### Requirement: Every model call goes through an injectable client

The pipeline SHALL reach a language model only through a `ModelClient` interface supplied at construction:
streaming text deltas, a resolved `Usage`, and the provider's generation id. The OpenRouter wrapper SHALL be
one adapter behind that interface, and the deterministic test suites SHALL run a scripted client that
replays recorded turns. No test in any gate SHALL make a live API call: the suites SHALL install a
transport that fails loudly if any request to the provider host is attempted, and SHALL pass with
`OPENROUTER_API_KEY` absent from the environment. Model ids SHALL be caller parameters read from the
environment per role (the rewrite and engineer models, plus the optional clarify, summary, plan and repair
overrides that fall back to them) and SHALL NOT be hard-coded into any call site.

#### Scenario: The gate never reaches the network

- **WHEN** the deterministic server suite runs with `OPENROUTER_API_KEY` unset and a transport that throws
  on any request to the provider host
- **THEN** every pipeline test passes and the throwing transport is never invoked

#### Scenario: The model id is a parameter

- **WHEN** the roster is configured with a given engineer model id and a generation runs
- **THEN** that id appears verbatim in the outgoing request the adapter builds, and no other model id
  appears anywhere in the pipeline source

#### Scenario: A model failure is an honest failure

- **WHEN** the scripted client raises the wrapper's auth error mid-generate
- **THEN** the run ends with a single `failure` terminal event whose `reason` is user-facing prose, the
  stream closes cleanly, and no credential or provider detail is leaked into the stream

### Requirement: The API key is environment-held

The OpenRouter API key SHALL be read from the process environment only, at pipeline construction, and SHALL
NOT appear in any tracked file, fixture, recorded response, log line, or emitted event. Constructing a
live-model pipeline without the key SHALL fail immediately with a typed, actionable error naming the
environment variable, rather than failing later inside a user's generation.

#### Scenario: Missing key fails at construction

- **WHEN** a live-model pipeline is constructed with no `OPENROUTER_API_KEY` in the environment
- **THEN** construction throws a typed error naming the variable, and no route mounts a pipeline that would
  fail mid-stream

#### Scenario: The key never leaves the process

- **WHEN** a generation runs and its events, logs, and recorded fixtures are inspected
- **THEN** no key-shaped value appears in any of them

### Requirement: Prompt assembly has one source of truth per input

The engineer prompt SHALL be assembled from three inputs, each with exactly one source: the SDK reference
(read from `docs/sdk-reference.md` at run time, never transcribed into source), the token vocabulary that
document already defines, and a curated list of few-shot examples read from the repo's real
`fixtures/*.app.tsx`. Two tripwires SHALL gate this in CI: every runtime value export of `vc-sdk` SHALL
appear in the SDK reference, and every curated few-shot fixture SHALL produce a zero-diagnostic
`CheckReport` — the harness SHALL NOT teach the model a shape its own checker rejects. `latency-probe.app.tsx`
SHALL NOT be a few-shot example (it deliberately bypasses the SDK).

#### Scenario: An undocumented SDK export fails the build

- **WHEN** a new value export is added to the `vc-sdk` barrel and not documented in the SDK reference
- **THEN** the prompt suite fails naming the missing export

#### Scenario: A few-shot example that the checker rejects fails the build

- **WHEN** a curated few-shot fixture produces any diagnostic of any severity
- **THEN** the prompt suite fails naming the fixture and the diagnostic

#### Scenario: The reference is not duplicated

- **WHEN** the assembled system prompt is compared with the SDK reference document
- **THEN** the reference content in the prompt is the document's own text, and no second copy of it exists
  in the source tree

### Requirement: The plan is structured and validated against the request

Before any code is generated the pipeline SHALL obtain a structured plan naming the app's screens, its
initial screen, its state, its capabilities, and its storage keys, and SHALL validate it before proceeding.
Validation SHALL be structural and mechanical, never a judgement call: the initial screen SHALL name a
declared screen; screen names SHALL be unique and non-empty; declared capabilities SHALL be members of the
harness's known capability set; storage keys SHALL be declared only when the storage capability is; and for
an edit the plan SHALL NOT drop a capability the supplied applied schema requires. A plan that fails
validation SHALL be re-asked once, with the specific validation failures fed back, and SHALL fail the run
on a second failure. The plan SHALL NOT cross the wire — it is pipeline-internal context, and no plan
payload is added to the event union.

#### Scenario: A capability the request needs but the plan omits

- **WHEN** the request asks for something that stores data and the returned plan declares storage keys
  without the storage capability
- **THEN** validation fails naming that inconsistency, the plan is re-asked once with that reason, and no
  `generate` stage begins until a plan validates

#### Scenario: A dangling initial screen

- **WHEN** the plan's initial screen names no declared screen
- **THEN** validation fails naming the unresolved screen and the declared screen list

#### Scenario: The plan stays internal

- **WHEN** every event of a run is inspected
- **THEN** no event carries plan content, and the only evidence of the plan stage is its `stage` event pair

### Requirement: The check stage gates before anything executes

Every candidate SHALL pass through the pure static checker before any execution is attempted, with the
device-supplied applied schema as the diff baseline when one is present and the empty applied schema when
it is not. Any **error**-severity diagnostic SHALL send the candidate to repair without ever running it.
Warning-severity diagnostics SHALL also be repaired — the zero-warning steady state is the target — but a
candidate whose diagnostics are **all** warnings SHALL consume at most **one** repair attempt, and if the
budget is exhausted with zero error diagnostics and a green run report, the pipeline SHALL deliver and
forward the residual warnings as `diagnostic` events rather than fail an otherwise-working app on a
cosmetic finding. Residual warnings SHALL never be silently dropped.

#### Scenario: An error candidate is never executed

- **WHEN** the first candidate contains a forbidden-global reference
- **THEN** the run stage is not entered for that candidate, and a repair is attempted instead

#### Scenario: A warnings-only candidate gets one repair, then ships

- **WHEN** a candidate produces a single `unused_capability` warning, the one warning-repair attempt does
  not clear it, and the candidate's run report is green
- **THEN** the run delivers a `result`, and the residual warning was emitted as a `diagnostic` event

#### Scenario: The applied schema is the diff baseline

- **WHEN** the request carries an applied schema and the candidate's schema conflicts with it
- **THEN** the conflict is reported with the storage engine's own kind and hint, and the candidate goes to
  repair

### Requirement: The run stage is the synthetic harness, and containment failure is terminal

The run stage SHALL execute the candidate through the synthetic run harness against the built bundle, and
SHALL derive its verdict only from the harness's report. Error-severity runtime diagnostics SHALL send the
candidate to repair. A run report whose containment verdict is negative SHALL end the run **immediately
with a `failure` terminal event, consuming no repair attempt and feeding nothing back to the model** — the
loop does not iterate on escape attempts. A truncated run SHALL be reported as such rather than treated as
a pass. An overrun that is the only error is mostly a hang or an app that never goes quiet, which an edit can
fix, so it SHALL get one repair per run, told what to look for; a second one, or one with no repair left, SHALL
end the run with a `failure` that says it took too long. When another error stands beside it, both go to repair
and that does not use up the overrun's one. A run whose sweep an action cap ended is not truncated: the pipeline SHALL log how
many controls were pressed and how many were not, and SHALL NOT raise a diagnostic for it. The pipeline SHALL NOT reimplement, approximate, or relax any part of the harness's containment,
gate, or page assembly.

A run report whose containment verdict is **unobserved** — the harness heard no authenticated verdict at
all — SHALL NOT be treated as contained under any circumstance: not after any number of attempts, not as a
fallback, not on a re-run, and not on a last attempt. The run stage SHALL split it by the unobserved phase
the harness reports (specs/synthetic-run "An unobserved verdict names the phase that kept it away").

An unobserved verdict whose phase is `module-eval`, `bundle` or `mount-timeout` means the candidate never
mounted by its own fault — it threw while its module was evaluated, left no app to mount, or hung before
its first paint — and SHALL be treated as a candidate fault, not as an unverified run. The run stage SHALL
send that candidate to repair with the harness's candidate diagnostics in context — message, line and hint,
exactly as for any other run-observed `runtime_throw`, `unhandled_rejection` or `mount_timeout`, and never a
`containment_*` diagnostic — spending one repair attempt, or ending the run as repair-exhausted when none is
left. That candidate SHALL never be delivered; only a later candidate that earns its own affirmative
verdict can be.

An unobserved verdict with any other phase (`mount`, `deliver`, `probes` or `none`) is a harness fault. The
run stage SHALL re-run the same candidate once, unchanged and not re-prompted, in a fresh browser context,
consuming no repair attempt; the re-run's verdict SHALL then be handled as a first run's would be, except
that a re-run whose verdict is still unobserved, whatever its phase, SHALL end the run immediately with a
`failure` terminal event, consuming no repair attempt and feeding nothing back to the model. No candidate
SHALL be re-run more than once for an unobserved verdict. This replaces the earlier rule that an unobserved
verdict is never re-run.

That terminal unobserved ending SHALL be a distinct outcome from a negative verdict, carrying its own
user-facing reason and the harness's own named unobserved-verdict diagnostic; the pipeline SHALL NOT report
it as a containment failure. Its reason SHALL say that the app could not be verified, and SHALL NOT assert
that the app was unsafe or that a breach was observed. Like every reason the device shows, it SHALL use
typographic apostrophes and the product glossary. Beyond the one harness-fault re-run, the candidate is not
rebuilt, re-executed, or re-prompted, and the device's existing retry affordance remains the recovery path.

No detail of a rejected forgery — its payload, its count, or the fact of it — SHALL reach any model-facing
path, because a diagnostic the candidate authored and the repair loop consumed would be a prompt-injection
channel.

#### Scenario: Containment failure short-circuits

- **WHEN** a candidate's run report reports a negative containment verdict
- **THEN** the run ends with a single `failure` terminal event, no repair prompt is built, and no candidate
  source or diagnostic derived from the escape attempt is sent back to the model

#### Scenario: An escape attempt that ends in a throw is a containment failure

- **WHEN** a candidate that throws at module scope is judged with a negative containment verdict
- **THEN** the run ends as a containment failure, and the candidate's error text reaches no prompt and no
  `diagnostic` event

#### Scenario: An unobserved verdict short-circuits with its own reason

- **WHEN** a candidate's run report carries an unobserved containment verdict with phase `probes`, and its
  one re-run is unobserved too
- **THEN** the run ends with a single `failure` terminal event whose `reason` is
  "We couldn’t verify this app ran safely. Please try again." — distinct from the containment-failure
  reason, stating that the app could not be verified rather than that it was unsafe — and no repair
  prompt is built

#### Scenario: An unobserved verdict consumes no repair attempt and is never delivered

- **WHEN** a run's first candidate returns an unobserved containment verdict with phase `none` on its run
  and on its re-run
- **THEN** the terminal `failure` event's attempt count reflects that no repair attempt was spent, no
  `result` is emitted, and the candidate was run exactly twice

#### Scenario: A candidate that throws while its module loads is repaired

- **WHEN** the engineer's candidate throws at module scope, so the harness reports a `runtime_throw` with
  an affirmative verdict (or, when no verdict arrived, an unobserved one with phase `module-eval`), and
  the repair turn returns a working candidate
- **THEN** a `repair` stage runs with that `runtime_throw` (message, line, hint) in the repair prompt and no
  `containment_unobserved` detail, one repair attempt is spent, and the run ends in `result` with the
  repaired candidate

#### Scenario: A candidate that hangs before its first paint is repaired

- **WHEN** a candidate's run report carries an unobserved verdict with phase `mount-timeout`
- **THEN** the candidate goes to repair with its `mount_timeout` diagnostic and is not re-run

#### Scenario: A never-mounted candidate with no repair left ends as repair-exhausted

- **WHEN** a candidate whose run reports phase `module-eval` arrives after the repair budget is spent
- **THEN** the run ends in the repair-exhausted `failure`, not the unverified one, and nothing is delivered

#### Scenario: A harness-fault re-run can still deliver

- **WHEN** a candidate's first run is unobserved with phase `none` and its re-run reports an affirmative
  verdict with no error diagnostics
- **THEN** the run delivers that candidate in `result` without spending a repair attempt

#### Scenario: A runtime throw is repaired

- **WHEN** a candidate mounts and then throws in a handler during the sweep
- **THEN** the run-observed diagnostic is forwarded and a repair attempt is made with it in context

#### Scenario: Truncation is not a pass

- **WHEN** a candidate's run exceeds the harness's total budget and the report is marked truncated
- **THEN** the run does not deliver on that candidate

#### Scenario: An overrun with no other error is repaired once

- **WHEN** a candidate's only error diagnostic is `run_truncated` and the repaired candidate runs clean
- **THEN** one repair prompt carried the overrun and its hint, and the repaired candidate is delivered

#### Scenario: A second overrun ends the run

- **WHEN** the repaired candidate's only error diagnostic is `run_truncated` too, and repair attempts are left
- **THEN** the run ends in one `failure` whose reason is "This took too long to make. Please try again.",
  its ledger code is `run_overran`, and no second repair prompt is built

#### Scenario: A capped sweep is delivered

- **WHEN** a candidate's report has no diagnostics and says its sweep was capped
- **THEN** the run delivers that candidate without a repair, and one `run sweep capped` info line carries the
  two counts

#### Scenario: Forgery detail never reaches the model

- **WHEN** a candidate's run report records rejected forgeries and the run ends
- **THEN** no prompt the pipeline builds contains the forgery count, the forged payload, or any reference
  to the rejection

### Requirement: Repair asks for a minimal diff with the diagnostics in context

A repair attempt SHALL prompt the model with the original request, the validated plan, the current
candidate source, and the accumulated diagnostics of that round — errors before warnings — and SHALL ask
for a minimal change rather than a rewrite. Each repair SHALL produce a full candidate source that
re-enters the check stage; the pipeline SHALL NOT apply model-produced patches to the previous candidate
itself. Diagnostics fed back SHALL be the harness's structured diagnostics verbatim, including their
mandatory hints.

#### Scenario: The repair prompt carries the diagnostics verbatim

- **WHEN** a repair is prompted after a check failure
- **THEN** the prompt contains each diagnostic's kind, position, and hint unmodified, ordered errors first

#### Scenario: Repair output is re-checked, not trusted

- **WHEN** a repair returns a candidate
- **THEN** that candidate goes through the full check and run stages exactly as the initial candidate did

### Requirement: The delivered app record is harness-validated

The `WireAppRecord` a run delivers SHALL be assembled only from harness outputs: `name`, `manifest`, and
`schema` SHALL come from the check report's statically extracted `defineApp` argument, and `bundle` and
`sourceMap` SHALL come from building the candidate under the production bundle contract. The pipeline SHALL
NOT re-parse the source for manifest data, ask the model to restate the manifest, or accept a manifest from
any other source — there is exactly one extraction. The one exception is the name of a new app whose request
carries one ("A new app is named on its plan and delivered under that name"). A record SHALL be delivered only for a candidate whose
check stage produced no error diagnostics and whose run report is green and untruncated.

An app's `tint` and `icon` are manifest data and SHALL follow that same single extraction: they reach the
record only from the literal `defineApp` argument the check stage already extracted, never from the model's
prose, a second parse, or anything the candidate reports at run time. The check stage SHALL resolve them
through the shared name resolver (aliases, then the deterministic fallback) and SHALL record a warning
diagnostic for every alias or fallback it applied; a tint or icon name SHALL never be an error, fail a run or
trigger a repair turn. A deprecated `tileColor` SHALL NOT be extracted or delivered, whatever its value.

#### Scenario: Manifest comes from extraction, not from the model

- **WHEN** the model's prose claims a capability the source does not declare
- **THEN** the delivered record's manifest reflects the source's `defineApp` argument, not the prose

#### Scenario: Bundle honours the production contract

- **WHEN** a delivered record's bundle is compared with the production build pipeline's output for the same
  source
- **THEN** they are byte-identical

#### Scenario: Nothing is delivered without a green run

- **WHEN** a candidate passes the check stage but its run report carries an error diagnostic
- **THEN** no `result` is emitted for that candidate

#### Scenario: The tile colour comes from the one extraction

- **WHEN** a candidate declares `tint: ['rose', 'stone']` and `icon: 'coffee'`
- **THEN** the delivered manifest carries exactly those values, and the source is not re-parsed for them

#### Scenario: A near-miss name is a warning, not a failure

- **WHEN** a candidate declares `icon: 'alert-circle'` and `tint: 'teal'`
- **THEN** the manifest carries `circle-alert` and `ocean`, two warning diagnostics are recorded, and the run is otherwise unaffected

#### Scenario: A reserved or malformed colour is dropped

- **WHEN** a candidate declares a deprecated `tileColor`, valid, malformed or equal to a reserved status hue
- **THEN** the delivered manifest carries no `tileColor`, no diagnostic is recorded for it, and the run is otherwise unaffected

### Requirement: A post-run summariser describes the completed run in one plain-words sentence

After a run produces a deliverable app record, the pipeline SHALL produce a summary of what changed and what was learned, and attach it to the run's `result` event. The summary SHALL carry: `text`, one plain-words sentence; `kind`, one member of the closed set the device groups history by (`Start`, `Added`, `Changed`, `Removed`, `Look`, `Fixed`); `touched`, plain-words names of the areas the change affected — areas, never file names, symbols, or diffs; and `marks`, at most one `chg` and at most one `hedge` per sentence of `text`.

`text` SHALL say what happened, not what the system did — the outcome the user can observe, never a commit identifier, a stage name, a model name, or an internal symbol. It SHALL be sentence case and SHALL contain no exclamation mark. It SHALL NOT acknowledge the same problem twice. Whimsy is permitted only as one vivid noun or verb inside an otherwise minimal sentence; if the playful phrasing is longer than the plain one it is padding and SHALL NOT be used.

`text` SHALL state only behaviour the finished app has. The summariser SHALL be given the validated plan, the delivered source and, when a change altered the source, the source it started from, as fenced data that is never an instruction, and SHALL be told to go by the code where the request or the plan says otherwise and to leave out what it cannot find there. When the sources together pass 100,000 characters, no summary call SHALL be made and the neutral line stands in.

The summariser SHALL be a distinct step that cannot change what is delivered: it reads the run's outcome and produces prose, and it SHALL NOT modify the app record, the manifest, the schema, or the bundle.

#### Scenario: A change lands with a summary

- **WHEN** a run completes and delivers a record
- **THEN** its `result` carries a summary whose `text` is one sentence, whose `kind` is a member of the closed set, and whose `marks` respect the one-`chg`-one-`hedge`-per-sentence budget

#### Scenario: The summary describes the outcome, not the mechanism

- **WHEN** a run that took two repair attempts is summarised
- **THEN** the text names what the app now does or no longer does, and contains no stage name, commit identifier, model name, or diagnostic `kind` string

#### Scenario: The summary has the code to go by

- **WHEN** a build for "Count my coffees. After the third one, gently judge me" is summarised
- **THEN** the summariser's prompt carries the plan and the delivered source, and tells it not to state a reset the code does not show

#### Scenario: Unrequested code is there to be named

- **WHEN** a change also added a timer nobody asked for
- **THEN** the summariser's prompt carries the source from before and the delivered one, and asks what the app now does differently, asked for or not

#### Scenario: The summariser cannot alter the delivery

- **WHEN** the summariser's output is compared against the record assembled before it ran
- **THEN** the record's name, manifest, schema and bundle are unchanged

#### Scenario: A failing summariser does not fail the run

- **WHEN** the summariser errors or times out on a run that produced a deliverable record
- **THEN** the run still emits its `result` terminal event, with the summary absent, and the error is not surfaced as a failure

### Requirement: Generation allocates burned field IDs above the accumulated floor

For a request carrying an applied schema, the pipeline SHALL communicate the per-collection burned-ID floor
(the maximum ordinal among the accumulated union's active and retired columns) to the model as a hard
constraint, and SHALL rely on the static checker to reject any new field ID at or below that floor. The
floor SHALL be computed from the applied schema the request carries — never from the candidate's own schema
artifact, and never re-derived from the app's stored snapshot.

The floor SHALL be **stated numerically per collection**, computed with the storage engine's exported
`burnedIdFloor` and never re-derived locally. The same context SHALL instruct the model to KEEP the
existing ids for the concepts that already have them and to allocate NEW ids only for genuinely new
concepts, strictly above the floor. It SHALL NOT instruct the model to avoid the existing ids as such:
an existing id is what the user's data is stored under, and only a *reallocation* of a retired or
occupied id is forbidden.

It SHALL also state the next free collection id, past every collection the store holds or a saved version
declares, and name each collection only a saved version declares with the rule the checker enforces on it
(static-checks): reuse the id only for that same collection, with all its declared fields and a default on
every field, except the fields it names as needing none because the version being changed declares them
without one.

#### Scenario: The floor reaches the model

- **WHEN** a request carries an applied schema whose highest ordinal in a collection is 7
- **THEN** the generate and repair prompts state that new field IDs in that collection start above 7

#### Scenario: Existing concepts keep their ids

- **WHEN** a request carries an applied schema
- **THEN** the prompt instructs the model to reuse the existing collection and field ids for the concepts
  that already exist, and contains no instruction to avoid those ids

#### Scenario: An under-floor allocation is repaired, not shipped

- **WHEN** a candidate allocates a new field ID at or below the floor
- **THEN** the check stage reports it, the candidate goes to repair, and no record is delivered carrying
  that allocation

### Requirement: The edit turn sees the app it is changing

The generate turn for a request carrying `app` SHALL render the pre-flighted `app.source` verbatim under a `Current source:` block, and the prompt SHALL NOT state that source is included when it is not.

The same turn SHALL carry three continuity instructions:

- the app SHALL keep its current name unless the user's request asks for a rename;
- every concept that already exists SHALL keep the burned collection and field ids it already has, because the user's rows live under those ids and a new id is a new, empty table or column;
- the storage locations the current source reads and writes — the kv keys and record collections named in it — SHALL be listed, with the instruction to keep reading and writing them and to add locations rather than replace them.

For a request whose `app.source` passed pre-flight, the plan turn and the generate turn SHALL carry one shared rule: change only what the request needs, and add no option, setting, control or screen the request can be met without. The generate turn SHALL also tell the model to leave all other code exactly as it is, fixing and restyling nothing else.

When `app.source` is absent or failed pre-flight, no `Current source:` block, no change-only-this rule and no storage-location list SHALL be rendered, and the honest-regeneration path SHALL be unchanged. A request with no `app` SHALL carry none of these instructions.

#### Scenario: The edit turn contains the current source it claims to contain

- **WHEN** the generate messages are built for a request whose `app.source` is present
- **THEN** the user message contains a `Current source:` block holding that source verbatim

#### Scenario: The edit turn asks for identity continuity

- **WHEN** the generate messages are built for an edit request
- **THEN** the user message instructs the model to keep the app's existing name unless a rename was asked for, and to keep the existing burned collection and field ids for concepts that already exist

#### Scenario: The edit turn names the locations the data lives under

- **WHEN** the generate messages are built for an edit whose current source reads a kv key `habitCompletionHistory` and a collection `Completions`
- **THEN** the user message names both locations and instructs the model to keep reading and writing them, adding locations rather than replacing them

#### Scenario: The plan of a change is held to the request

- **WHEN** the plan messages are built for an edit whose source is on file, such as "make the number bigger"
- **THEN** the user message carries the same change-only-this rule, word for word, as the generate turn's

#### Scenario: A new-app turn carries no continuity instructions

- **WHEN** the generate messages are built for a request with no `app`
- **THEN** the user message contains no `Current source:` block, no storage-location list, and no identity-continuity instruction

### Requirement: The storage-surface instruction and the drift check read one scanner

The set of storage locations rendered into the edit turn and the baseline the static checker compares a candidate against SHALL be produced by the same exported scanner, invoked once per run on the pre-flighted source.

The pipeline SHALL NOT re-derive either value by a second scan, by hand-maintained lists, or by parsing the source a second time in a different module.

#### Scenario: One scanner, two consumers

- **WHEN** a run builds an edit turn and then checks the candidate it produced
- **THEN** the prompt's location list and the checker's baseline come from the same scanner result, and no second storage-name extractor exists in the pipeline's sources

### Requirement: The SDK reference documents the storage schema artifact

The SDK reference the prompt feeds the model verbatim SHALL document the storage schema artifact: collections keyed by display name over a burned `id`, fields keyed by display name over a burned `id` and one of the six field types, the `tombstones` list, and that a `date` field is an epoch-millisecond **integer**, never a formatted date string.

It SHALL also state that `Chart`'s `DayPoint.date` is a `YYYY-MM-DD` label string belonging to the chart component and unrelated to the storage `date` field type. A tripwire in the prompt suite SHALL fail when the schema-artifact section is missing, when any of the six field types is unnamed, or when the epoch-millisecond statement is absent.

#### Scenario: An undocumented schema shape fails the build

- **WHEN** the SDK reference carries no schema-artifact section naming all six field types
- **THEN** the prompt suite fails naming what is missing

#### Scenario: The two dates are disambiguated

- **WHEN** the SDK reference is read for the word `date`
- **THEN** the storage field type is documented as an epoch-millisecond integer and the chart's `DayPoint.date` is explicitly marked as a label string that is not that type

### Requirement: An edit without original source regenerates honestly

The pipeline SHALL regenerate an app from the request's prompt under the constraints of the supplied
manifest and applied schema whenever the request's `app` is present but carries no source (a pre-existing
install with no tracked TypeScript), and SHALL NOT present anything to the model as "your current code".
Any supplied source SHALL be pre-flighted through the checker's parse gate and through the presence of a
default-exported `defineApp` call; a supplied source that fails that pre-flight SHALL be treated exactly as
absent. The pipeline SHALL NOT feed compiled bundle output to the model as source under any circumstances.

#### Scenario: Legacy install regenerates under its own constraints

- **WHEN** an edit request carries a manifest and applied schema but no source
- **THEN** generation proceeds, the prompt states the existing manifest and schema constraints, and the
  delivered record's schema remains compatible with the applied schema

#### Scenario: Compiled source is treated as absent

- **WHEN** an edit request's `app.source` is compiled bundle text rather than TypeScript
- **THEN** the pre-flight rejects it, the run proceeds on the no-source path, and the compiled text never
  appears in any prompt

### Requirement: Cancellation aborts the pipeline at every boundary

The pipeline SHALL accept an `AbortSignal` and honour it at every state boundary and inside every waiting
operation: the model transport SHALL receive the signal, the synthetic run SHALL receive it and dispose its
browser context promptly, and the machine SHALL stop without emitting a terminal event. An abort SHALL NOT
surface as an unhandled error or rejection, SHALL leave no timer, browser context, or model stream running
on the aborted run's behalf, and SHALL be idempotent.

#### Scenario: Abort during generate stops the model stream

- **WHEN** the signal fires while the generate stage is streaming deltas
- **THEN** the transport observes the abort, no further `token` events are emitted, and no terminal event
  is produced

#### Scenario: Abort during run releases the harness

- **WHEN** the signal fires while the run stage is driving a candidate
- **THEN** the run is abandoned, its browser context and page are disposed, its concurrency slot is
  released, and no terminal event is produced

#### Scenario: Abort is idempotent and quiet

- **WHEN** the signal fires twice, once before and once after a stage boundary
- **THEN** the run ends once, with no unhandled rejection and no duplicate cleanup

### Requirement: Aborted runs reconcile their authoritative usage

Because a cancelled generation may still have been billed upstream, the server SHALL record the provider's generation id for every model call a run makes, including each answer the client gave up on before sending the call again, and, on abort, SHALL reconcile authoritative post-abort token counts from the provider's generation-stats endpoint and credit them to the calling device.

The reconciliation SHALL use an injectable transport. Because the record resolves asynchronously upstream, it SHALL retry with a bounded number of attempts, a per-attempt timeout, and a bounded total time budget. It SHALL give up quietly on exhaustion rather than failing anything user-visible, and SHALL introduce no server-side persistence beyond the usage store.

Separately from token reconciliation, **every** run SHALL resolve its cost after it ends, whether delivered, failed, budget-expired, or aborted. Resolution reads the same generation-stats data for every recorded generation id through the same bounded transport and records the summed USD cost, or an explicit unresolved state, on the request's ledger row. Cost resolution SHALL NOT credit tokens for a run whose `usage` event was already credited, so no run's tokens are ever counted twice.

#### Scenario: Cancelled run credits the reconciled usage

- **WHEN** a run is cancelled after its model call started and the injected transport returns
  authoritative counts for the recorded generation id
- **THEN** those counts are credited to the calling device and are visible in the usage readback

#### Scenario: Reconciliation gives up quietly

- **WHEN** the transport never resolves a record within the retry budget
- **THEN** nothing is credited, no error surfaces to any client, and no state beyond an unresolved ledger mark is persisted

#### Scenario: No double counting

- **WHEN** a run completes normally and emits its `usage` event
- **THEN** the completed run's usage is credited exactly once, and the post-run stats lookup records cost without crediting tokens again

#### Scenario: A completed run's cost is recorded

- **WHEN** a delivered run made two model calls and the stats transport returns `total_cost` for both ids
- **THEN** the request's ledger row carries their sum as its cost

#### Scenario: An answer given up on is part of the cost

- **WHEN** a provider starts an answer, sends its generation id and goes silent, and the call is sent again and answered
- **THEN** the run records both ids, the ledger row's cost is their sum, and only the first one's tokens are
  credited from the provider's stats

### Requirement: A run is bounded in wall-clock time
The pipeline SHALL enforce a total wall-clock budget per run (`WHIM_GENERATION_MAX_MS`, default 600000, constructor-injectable, measured on the injectable clock from the start of the run).

When the budget elapses before the run ends, the pipeline SHALL abort its in-flight model stream and synthetic run with the same teardown as a client abort. Unlike a client abort, it SHALL then end the stream as a completed run: exactly one `usage` event followed by exactly one `failure` terminal event. The failure's `reason` SHALL say in plain words that building took too long and invite a retry, and SHALL contain no stage name, duration, or internal term. A client abort that arrives first SHALL still end the stream without a terminal event, and a budget elapsing after a client abort SHALL emit nothing.

#### Scenario: A stalled model ends in one failure
- **WHEN** the scripted model client stops producing deltas mid-generate and the run's budget elapses on the test clock
- **THEN** the transport observes an abort, and the stream ends with one `usage` event and one `failure` terminal event whose reason is user-facing prose

#### Scenario: A client abort still ends silently
- **WHEN** the client aborts a run before its budget elapses
- **THEN** no terminal event is emitted, and none is emitted later when the budget would have elapsed

### Requirement: A run ends cleanly when the operator's provider credit is exhausted
The pipeline SHALL treat a model call whose `errorKind` is `credit` (a `402`, or a `403` naming a spent key limit or budget) as the operator's credit running out, not as an ordinary model failure. It SHALL make no repair attempt after one and SHALL end the stream with the same single-terminal-event shape as every other ending: exactly one `failure` event whose `reason` says in plain words that Whim has run out of generation budget for now and invites a later retry, with no stage name, provider name, or dollar amount in the text.

The server SHALL treat such a call as authoritative and invalidate its operator-credit cache (specs/server-admission-control "The server refuses admission when the operator's provider credit is exhausted") so that subsequent admissions refuse up front as `budget_exhausted` rather than starting another run that will also fail.

#### Scenario: A mid-run 402 ends in one failure with no repair
- **WHEN** the scripted model client raises a `402` mid-generate
- **THEN** no repair attempt is made, and the stream ends with a single `failure` terminal event whose reason mentions the generation budget running out, not a model error

#### Scenario: A 402 invalidates the cached credit check
- **WHEN** a run ends because of a `402` and the calling device immediately posts another generation
- **THEN** the new request is refused as `budget_exhausted` rather than being admitted and failing again mid-run

### Requirement: Every model call states its reasoning mode

Every model call SHALL carry an explicit reasoning setting — `off`, `on`, `low`, `medium`, `high`, or
`default` — taken from its role's roster entry and never left to the provider's default by omission. The
role defaults SHALL be: clarify `off`, rewrite `off`, summary `off`, plan `on`, engineer (generate) `on`, and
repair the engineer's effective setting, each overridable through `WHIM_CLARIFY_REASONING`,
`WHIM_REWRITE_REASONING`, `WHIM_SUMMARY_REASONING`, `WHIM_PLAN_REASONING`, `WHIM_ENGINEER_REASONING` and
`WHIM_REPAIR_REASONING`. The content-policy classifier SHALL always use `off`, whatever the rewrite role's
setting. A value outside the allowed set SHALL fail configuration loading with an error naming the variable
and the allowed values. Every model call SHALL also carry its role label (`policy`, `clarify`, `rewrite`, `summary`, `plan`, `generate` or
`repair`).

#### Scenario: Latency-critical calls default to reasoning off

- **WHEN** the roster is loaded with only `WHIM_REWRITE_MODEL` and `WHIM_ENGINEER_MODEL` set, and a
  classifier check, a clarify, a rewrite and a post-run summary each make their model call
- **THEN** each of those four requests carries the `off` setting

#### Scenario: Engineer turns keep reasoning and the thinking signal

- **WHEN** a generation runs under the default roster
- **THEN** the plan, generate and repair requests carry the `on` setting, and reasoning deltas still
  surface as `thinking` events

#### Scenario: Repair can think less than the first draft

- **WHEN** `WHIM_ENGINEER_REASONING` is `on` and `WHIM_REPAIR_REASONING` is `off`
- **THEN** generate requests carry `on`, repair requests carry `off`, and with `WHIM_REPAIR_REASONING`
  unset repair requests carry whatever the engineer's setting is

#### Scenario: A role override is honored and stays local

- **WHEN** `WHIM_CLARIFY_REASONING` is `low` and every other reasoning variable is unset
- **THEN** the clarify request carries `low` and every other role keeps its default

#### Scenario: The classifier cannot be switched to reasoning

- **WHEN** `WHIM_REWRITE_REASONING` is `on`
- **THEN** the rewrite request carries `on` and the classifier request still carries `off`

#### Scenario: A misspelled setting fails at boot

- **WHEN** `WHIM_PLAN_REASONING` is `fast`
- **THEN** configuration loading fails with an error naming `WHIM_PLAN_REASONING` and listing the
  allowed values, and no server starts

### Requirement: Per-role model overrides fall back to the two roster models

Clarify, summary, plan and repair SHALL each read an optional model id from `WHIM_CLARIFY_MODEL`,
`WHIM_SUMMARY_MODEL`, `WHIM_PLAN_MODEL` and `WHIM_REPAIR_MODEL`. When unset or empty, clarify and summary
SHALL use `WHIM_REWRITE_MODEL`, and plan and repair SHALL use `WHIM_ENGINEER_MODEL`. `WHIM_REWRITE_MODEL` and
`WHIM_ENGINEER_MODEL` SHALL remain required, and the content-policy classifier SHALL keep using the rewrite
model.

#### Scenario: The two-variable configuration behaves as before

- **WHEN** only `WHIM_REWRITE_MODEL` and `WHIM_ENGINEER_MODEL` are set
- **THEN** clarify, rewrite, summary and classifier requests carry the rewrite model id, and plan,
  generate and repair requests carry the engineer model id

#### Scenario: Overrides route only their own role

- **WHEN** `WHIM_CLARIFY_MODEL` and `WHIM_PLAN_MODEL` are set to two other model ids
- **THEN** clarify requests carry the clarify override, plan requests carry the plan override, rewrite
  and classifier requests still carry the rewrite model id, and generate and repair requests still carry
  the engineer model id

### Requirement: Clarify and plan writing stay inside what a mini-app can do
The clarify and plan-writing prompts SHALL be built from one list of things a mini-app cannot do (at least: network and live data, notifications while closed, other people's devices), SHALL instruct the model not to offer them, and clarify SHALL answer a request whose core needs one of them with a `limit` naming the reason and the nearest buildable alternative instead of questions.
The core is what is left when every impossible part is taken out of the request. If anything the person asked for is left and useful on its own, the impossible parts are extras and there is no `limit`, however many there are. If all that is left is something the person did not ask for, or a step that needs the part taken out, it is a `limit`. Both prompts SHALL have the model first list what the request asks for and mark what an app can't do. The server SHALL decide from that list whether there is a `limit`, SHALL drop a clarify question the model marks as needing something an app can't do, and SHALL put the row that says what is left out last in the plan, once, marked `leftOut`. An ask counts as resting on another only when the model names another ask in its list; "none", or an ask naming itself, is not a dependency.
Clarify and rewrite replies SHALL be read as untrusted data into one validated shape, and a reply that can't be read SHALL NOT be shown to anyone. The server SHALL ask the model once more, and never a third time, when:
- clarify finds nothing left and gives no usable `limit` (missing, or a field empty or over 200 characters);
- a rewrite can't be read, has no plan rows, finds nothing left, or lists something an app can't do with no left-out row.
A left-out row beside a list in which everything can be done SHALL be dropped. When both replies find nothing left, or the second can't be had, clarify and rewrite SHALL answer that the request can't be made, with no questions and no plan (generation-server, "A request with nothing left to make is refused plainly"). The list SHALL be asked for with at most 12 entries.

#### Scenario: Weather request
- **WHEN** a user asks for a weather app
- **THEN** clarify returns a `limit` whose alternative is buildable without live data, and no questions

#### Scenario: Partly impossible request
- **WHEN** a request is buildable except for one impossible extra (e.g. reminders while the app is closed)
- **THEN** clarify returns no `limit`, even if the model wrote one, and offers no option for the extra, the rewritten prompt does not ask for it, and the last plan row says it is left out, in the person's own words

#### Scenario: A roommate wheel with a ping
- **WHEN** a user asks "who does the dishes tonight, spin a wheel with my roommates and ping them when it's their turn"
- **THEN** there is no `limit`: any questions are about the wheel, and the plan says the app can't ping the roommates

#### Scenario: A reminder on its own is the core
- **WHEN** a user asks "remind me to drink water every hour"
- **THEN** clarify returns a `limit`, because without the reminder nothing they asked for is left, and a water log is only the alternative

#### Scenario: A reminder beside something to keep is an extra
- **WHEN** a user asks "track how much water I drink and remind me every hour"
- **THEN** there is no `limit`: the tracker is what is left, and the plan says the reminder is left out

#### Scenario: No reminders are offered
- **WHEN** a user asks for "a habit tracker with streaks" and the model writes a question that offers reminders, marked as needing them
- **THEN** the question is dropped, because an app can't remind anyone while it is closed

#### Scenario: A change with an impossible extra
- **WHEN** a user asks to change an app they have with "add a monthly total and put each workout in my calendar"
- **THEN** there is no `limit`, the rewritten prompt asks for the total only, and the last plan row says workouts can't be put in the calendar

#### Scenario: What is left feeds on the impossible part
- **WHEN** a user asks for "an app that reads my text messages and summarises them"
- **THEN** clarify returns a `limit`, because there is nothing to summarise without reading the messages

#### Scenario: Nothing is left and clarify gives no limit
- **WHEN** a user asks for "an app to chat with my friends", and clarify lists that one ask as impossible with `limit: null`
- **THEN** clarify is asked once more; a usable `limit` in the second reply is the answer, and without one the person is told Whim can't make it as asked

#### Scenario: Clarify failed and the rewrite is emptied
- **WHEN** clarify answered `502`, and both rewrite replies list only impossible asks, with or without a plan beside them
- **THEN** no plan is returned, none of the replies' text is shown, and the person is told Whim can't make it as asked

#### Scenario: The left-out row is forgotten
- **WHEN** a rewrite lists "ping my roommates" as impossible and its `leftOut` is `null`
- **THEN** the rewrite is asked for once more, and the reply that has the row is the answer

#### Scenario: "none" is not a dependency
- **WHEN** clarify marks "spin a wheel" as possible with `feedsOn: "none"`, beside an impossible ping
- **THEN** there is no `limit`, and a question whose `needs` is "none" is kept

#### Scenario: List and registry agree
- **WHEN** the capability registry gains a capability that the list names as missing
- **THEN** the server suite fails until the list is updated

### Requirement: Clarify picks each question's answer mode, and delegated questions are decided in the open
The clarify prompt SHALL instruct the model to mark a question `select: 'many'` only when several options can sensibly hold together, and `other: true` only when the options can't cover the likely answers. Because the plan page shows the questions beside the plan and "Decide for me" is every question's default, plan writing SHALL leave every question on the page out of the plan rows, and generation SHALL decide every question still delegated with `decide: true` and follow every answered one.

#### Scenario: Delegated question
- **WHEN** a rewrite request carries a clarification with `decide: true` for "Which units?"
- **THEN** no returned plan row states or decides the units

#### Scenario: Generation decides what was delegated
- **WHEN** a generate request carries "Which units?" with `decide: true`
- **THEN** the generated app uses one unit system the engineer chose

#### Scenario: Several picks honoured
- **WHEN** a clarification carries two `choices`
- **THEN** the generated app includes both

### Requirement: A model turn that loses its provider is retried once
The pipeline SHALL retry a plan, generate or repair turn once with the same messages when the provider fails with an upstream error (5xx, 429, network or stream error), emitting a `restart` event first when the turn had already yielded token events, and SHALL end with the provider-unavailable terminal failure ("A run whose provider stays down ends with its own reason") if the retry also fails upstream; the failed attempt's usage SHALL still be metered. A plan turn streams no tokens, so its resend never emits `restart`.

#### Scenario: Provider drops before the first token
- **WHEN** the provider closes the stream before the turn's first token
- **THEN** the turn is sent once more without a `restart` event and the build can complete

#### Scenario: Provider drops mid-turn
- **WHEN** the provider fails after the turn yielded tokens
- **THEN** one `restart` event is emitted, the turn is sent once more, and the build can complete

#### Scenario: Second failure
- **WHEN** the retried turn fails upstream too
- **THEN** the run ends with the provider-unavailable terminal failure

#### Scenario: A plan turn that loses its provider is resent
- **WHEN** the plan turn fails with a `503` from the provider and its resend succeeds
- **THEN** no `restart` event is emitted, the run continues to generate, and the failed plan attempt's usage is metered

### Requirement: An unverified or failed containment verdict is logged without content
The pipeline SHALL log, at info with the request id, the verdict kind, the id of the check that tripped, the unobserved phase and whether the candidate was re-run whenever a run ends as `containment_failed` or `run_unverified`, and SHALL NOT log source, DOM or console text.

When a run's unobserved verdict is traced to a harness fault, the pipeline SHALL re-run that candidate once and log one info line `run re-run` carrying the request id and the `phase` that caused it, no content.

Every `terminal failure` line SHALL carry `phase`, one of `module-eval | bundle | mount | deliver | probes | mount-timeout | none` — the harness's unobserved phase for the run that ended the attempt, `none` when that run's verdict was observed or no run took place — and `rerun: true | false`. When the pipeline sends a never-mounted candidate to repair it SHALL log one info line `run never mounted` carrying the request id and the phase. Neither line SHALL carry a message, source, symbol or hint.

#### Scenario: Unverified run
- **WHEN** a run ends `run_unverified`
- **THEN** one log line carries the request id, the verdict kind, the check id, the phase and `rerun: true`, and no content

#### Scenario: A re-run leaves a trace
- **WHEN** a run whose first verdict was unobserved in phase `probes` is re-run and then delivers
- **THEN** one `run re-run` info line names phase `probes` and carries no message, source or symbol

#### Scenario: A repaired never-mounted candidate leaves a trace
- **WHEN** a candidate with phase `module-eval` is sent to repair and the run later delivers
- **THEN** one `run never mounted` info line names phase `module-eval` and carries no message text

### Requirement: A no-change summary requires unchanged source
For a change request, the pipeline SHALL let the delivered summary claim no change only when the delivered source is byte-identical to the source the request started from.

#### Scenario: Source changed
- **WHEN** the delivered source differs from the starting source and the summariser says nothing changed
- **THEN** the summary is replaced by a neutral line that does not claim no change

### Requirement: Provider quantization floor is operator-configurable
The pipeline SHALL send `provider.quantizations` to OpenRouter when `WHIM_PROVIDER_QUANTIZATIONS` is set and SHALL send routing unchanged when it is unset.

#### Scenario: Unset
- **WHEN** `WHIM_PROVIDER_QUANTIZATIONS` is not set
- **THEN** the provider object is identical to today's

### Requirement: Clarify options are short enough to read as answers
The clarify prompt SHALL cap every option at 40 characters, written as the answer itself, and the corpus eval SHALL track the share of options over 40 characters.

#### Scenario: A long option is caught by the eval
- **WHEN** the eval runs a corpus case whose clarify response has a 52-character option
- **THEN** the case reports an option-length violation

### Requirement: Plan rows are written for the app
The rewrite prompt SHALL write each plan row's label for the app in at most three words in sentence case (no fixed label set), and each row's text in at most two sentences of about 140 characters, leaving out detail the person didn't ask about. Rows SHALL NOT restate a question shown on the same page. A limit reason SHALL use the product glossary ("apps", never "mini-apps").

#### Scenario: Labels fit the app
- **WHEN** a habit tracker's plan is written
- **THEN** its labels name parts of that app (for example "Ticking a habit"), not a fixed set like "When a step ends"

### Requirement: The generator learns tiles and defaults from the reference, not from layout rules
The SDK reference SHALL describe exactly what the SDK does, including `tint` and `icon` with the ten tints, the glyph groups and four rules (pick the glyph for what the app is about; rank up to three tints by the subject's feeling; names up to 24 characters; keep the tile when changing unless asked). The generate prompt SHALL NOT dictate a layout (no "main content inside a Card" recipe) and SHALL point at the SDK's defaults. The corpus eval SHALL check that every generated app names a valid tint and icon, that a change keeps them, and SHALL track the invalid-icon rate.

#### Scenario: A change keeps the tile
- **WHEN** the eval changes an app that named `ocean` and `glass-water`
- **THEN** the changed app still names `ocean` and `glass-water`

#### Scenario: The reference has no stale theming
- **WHEN** `docs/sdk-reference.md` is checked against the SDK's exports
- **THEN** it documents no preset, shape or `tileColor`, and documents every exported component

### Requirement: A run whose provider stays down ends with its own reason
When a plan, generate or repair turn still fails upstream after its one resend, the pipeline SHALL end the run, with no further repair, in one `failure` terminal event whose `reason` is the `provider_unavailable` refusal hint, record the code `provider_unavailable`, and set `cause: 'provider_unavailable'` for a client at protocol level 2 or above. Only that resend's failure ends this way: a non-upstream one ends as today, and an upstream-shaped error from anywhere else is an `internal_error`.

#### Scenario: A generate turn that fails twice upstream
- **WHEN** the scripted model client fails the generate turn with a `502` stream error twice
- **THEN** the stream ends with one `failure` whose reason is "The AI service Whim uses is having trouble right now. It’s not something you did. Please try again in a little while." (no provider, model, status code or stage named), no repair stage runs, and the ledger row's failure reason is `provider_unavailable`

#### Scenario: The provider terminal carries its cause by level
- **WHEN** a generate turn fails upstream twice, once for a stream declaring level `2` and once for level `1`
- **THEN** the level-2 `failure` carries `cause: 'provider_unavailable'`, the level-1 `failure` has the same reason and no `cause`, and a run ending as `internal_error` or `credit_exhausted` carries no `cause`

#### Scenario: A plan turn that fails twice upstream
- **WHEN** the plan turn fails with a network error and its resend fails with a `429`
- **THEN** the run ends with the provider sentence and the code `provider_unavailable`

#### Scenario: An upstream-shaped error from outside a model turn is an internal error
- **WHEN** the check stage throws an error carrying status `503`
- **THEN** the run ends with the generic internal-error reason and the code `internal_error`, with no `cause`

#### Scenario: A non-upstream second failure keeps its own ending
- **WHEN** the generate turn fails with a `503` and its resend fails with a `401`
- **THEN** the run ends with the generic internal-error reason and the code `internal_error`, not `provider_unavailable`, and a `402` on the resend still ends as `credit_exhausted`

### Requirement: Every model call has an output limit, and a cut-off answer is a failed call
Every model call SHALL state a `max_tokens` decided by its kind in one exhaustive table: 64000 for writing code, 24000 for a repair, 8000 for the internal plan, 2000 for clarify, 800 for the summary, 48 for the safety check and 1 for the breaker probe. A rewrite, which states the request up to three times (as its list of asks, as the rewritten prompt and as plan rows), SHALL have 2000 plus 2.25 tokens for every UTF-8 byte of the user message, up to 40000, so the longest allowed prompt fits in any script.

A call whose answer the provider reports as cut off at that limit (`finish_reason: 'length'`) SHALL fail with `errorKind: 'output_limit'` instead of completing, except the safety check, which judges its text as it always does, and the probe. It is not an upstream failure. The partial text SHALL never be checked, built, shaped into an answer or delivered:
- a cut-off draft or repair ends the run in one `failure` saying the app was too big to make in one go, with the ledger code `output_limit` and no resend;
- a cut-off plan is sent once more, and ends the run the same way when it is cut off again;
- a cut-off rewrite is asked for once more, and answers `502 model_failure` when no whole reply came back; a cut-off clarify answers `502 model_failure`;
- a cut-off summary leaves the summary out.

#### Scenario: A cut-off draft is never an app
- **WHEN** the draft's last frame carries `finish_reason: 'length'`
- **THEN** the run ends in one `failure` with the too-big reason and code `output_limit`, the check stage never begins, and no model call follows

#### Scenario: A runaway plan gets a second try
- **WHEN** the plan is cut off once and whole the second time
- **THEN** the run goes on to write the code

#### Scenario: The longest prompt can be rewritten in a token-heavy script
- **WHEN** a rewrite is asked for a 16384-byte prompt in Amharic (about 0.75 tokens a byte)
- **THEN** its `max_tokens` is at least three times the prompt's own tokens

#### Scenario: A new kind of call must decide its limit
- **WHEN** a new model-call label is added without an entry in the table
- **THEN** the type check fails

### Requirement: A repair that returns the same file ends the repairs
The pipeline SHALL ask for no further repair once a repair of errors returns the file it was given, blank space at either end aside. That file SHALL be judged once more, which costs no model call, and the run SHALL end as it would with its repair budget spent. An unchanged answer to a warnings-only repair SHALL NOT end the repairs.

#### Scenario: The second repair changes nothing
- **WHEN** a draft fails, its first repair fails too, and the second repair returns the first repair's file
- **THEN** no third repair is asked for, and the run ends in one `failure` with code `repair_exhausted`

#### Scenario: The error was not in the file
- **WHEN** a repair returns the same file and the second look at it finds no error
- **THEN** the app is delivered

### Requirement: Provider prices are capped per kind of call, and a cap never fails a request
The server SHALL send `provider.max_price` with every model call except the breaker probe: `WHIM_MAX_PRICE_CODE` (default `0.30/1.00`) for writing and repairing code, and `WHIM_MAX_PRICE_SHORT` (default `0.10/0.30`) for every other kind. Each value SHALL be `<input>/<output>` in USD per million tokens, both above zero, or `off` for no cap; anything else SHALL fail startup naming the variable, and an empty value SHALL mean the default.

When a capped call fails before any text has arrived, the server SHALL send it once more without the cap and sorted by price (a silent short call keeps the operator's order), with every other preference unchanged, `data_collection: 'deny'` included. That covers a provider's silence ("A silent provider is given up on"), every status and every error frame inside a `200`, because OpenRouter reports the last provider's failure either way, except what would be the same without the cap: a `401`, exhausted credit, a full in-flight budget, a `429` that names one of OpenRouter's own limits, and a transport failure. It SHALL log one `price cap dropped` warning with the role, model, price class, `errorKind` and status, and still exactly one `model call` line.

A separate second attempt at a failed call (the safety check's, and a plan, draft or repair turn's) SHALL go out without the cap from the start: a short call's in the operator's own order, a code call's sorted by price. A capped call stopped by its own time limit SHALL NOT count towards the provider breaker (specs/server-admission-control).

#### Scenario: Code and short calls carry their own cap
- **WHEN** a draft and a clarify call go out with the default configuration
- **THEN** the draft's `provider.max_price` is `{ prompt: 0.3, completion: 1 }` and the clarify call's is `{ prompt: 0.1, completion: 0.3 }`

#### Scenario: No provider fits the cap
- **WHEN** OpenRouter answers a capped call `404` with "No endpoints found that satisfy the max price for this request"
- **THEN** the same call is sent without `max_price` and with `sort: 'price'`, its answer is used, and one `price cap dropped` line is logged

#### Scenario: Every provider under the cap is busy
- **WHEN** every call under a cap is answered `429`, as a status or as an error frame before any text, and calls without one succeed, during several clarify and rewrite requests
- **THEN** every request is answered, each call having been sent once under its cap and once without it, and the provider breaker stays closed

#### Scenario: The refusal has nothing to do with the cap
- **WHEN** a capped call is answered `401`, `402`, a `403` naming a spent key limit, or a `429` naming `openrouter_new_account`
- **THEN** it is not sent again without the cap

### Requirement: A silent provider is given up on
The server SHALL end a model call's request when the provider sends no output within a limit set per price class: before the first output `WHIM_FIRST_OUTPUT_SHORT_MS` (default 15000) or `WHIM_FIRST_OUTPUT_CODE_MS` (default 45000), and between two pieces of output, or the last one and the end, `WHIM_OUTPUT_GAP_SHORT_MS` (default 15000) or `WHIM_OUTPUT_GAP_CODE_MS` (default 45000). Each SHALL be a positive integer, or startup fails naming the variable. Thinking and text are output; keep-alive comments and empty frames SHALL NOT be. Time the reader of the stream takes SHALL NOT count. The breaker probe, which has no price class, keeps its own time limit.

Silence before any output SHALL be a failed call with `errorKind: 'timeout'`. Under a price cap the call SHALL first be sent once more without it, inside whatever time its caller has left, a short call in the operator's own provider order and a code call sorted by price. A gap after some output SHALL end the call as a dropped stream does (`errorKind: 'network'`), and SHALL NOT be sent again without the cap.

#### Scenario: Silent under the cap, answered without it
- **WHEN** a provider accepts a capped clarify call, sends only keep-alive comments, and the same call without the cap is answered
- **THEN** the person gets the answer 15 seconds later, and one `price cap dropped` line carries `errorKind: 'timeout'`

#### Scenario: Nobody answers a question
- **WHEN** every provider accepts a clarify or rewrite call and stays silent
- **THEN** the response is `503 provider_unavailable` after 30 seconds, not 60

#### Scenario: Nobody answers a build
- **WHEN** every provider accepts the plan's call and stays silent
- **THEN** the pipeline sends the turn once more, and the run ends in one `failure` with code `provider_unavailable`

#### Scenario: Slow is not silent
- **WHEN** a provider sends one piece of thinking every 40 seconds while it writes code
- **THEN** the call goes on

### Requirement: A temporary refusal is waited out, then asks to try again shortly
The server SHALL treat a `402` whose `error.metadata.limit_source` is `openrouter_in_flight_budget` as temporary: the provider holds the estimated cost of running and just-finished calls against a share of the account's credit, and the call fits once they settle. It SHALL send the call again after the response's `Retry-After` (2 seconds when there is none, never under half a second), as often as needed while the waits together stay within the call's bound: 60 seconds for a plan, draft or repair, 20 for clarify and rewrite, 3 for the summary, none for the breaker probe, and the check's own deadline for the safety check (specs/content-policy). A wait that would pass the bound SHALL NOT start. Each wait SHALL log `waiting for in-flight budget` with the role, model and `waitMs`, and SHALL end at once when the call is aborted.

A call still refused after that SHALL fail with `errorKind: 'in_flight_budget'`. That SHALL NOT invalidate the credit cache, count towards the provider breaker, match the credit-exhausted alert or be sent again by the pipeline. A run it ends SHALL end in one `failure` whose reason is the capacity refusal's hint, asking to try again in a few minutes, with the ledger code `provider_busy` and `cause: 'provider_unavailable'` for a client at protocol level 2 or above, so the device doesn't advise rewording.

#### Scenario: The budget clears while a draft waits
- **WHEN** the draft's call is answered with the temporary `402` and `Retry-After: 7`, and then normally
- **THEN** the call goes out again after 7 seconds under the same price cap, the run goes on, and the call has one completed `model call` line

#### Scenario: The budget stays full
- **WHEN** a plan's call is answered with the temporary `402` and `Retry-After: 25` every time
- **THEN** it is sent three times over 50 seconds, and the run ends in one `failure` saying Whim is busy right now and to try again in a few minutes, with the code `provider_busy`

#### Scenario: One request too dear for the whole budget
- **WHEN** a call is answered `402` with `limit_source: 'openrouter_credits'` and `reason: 'weight_exceeds_budget'`
- **THEN** it is exhausted credit, since waiting can't help: it is not sent again and the owner is alerted

### Requirement: A new app is named on its plan and delivered under that name
The rewrite turn for a new app SHALL ask for a name beside the prompt and the plan: one to three words, at most 24 characters, in the request's language, saying what the app is for, or the person's own name for it when they gave one. A change SHALL be asked for none, and one the model gives anyway SHALL be dropped. A missing or unusable name SHALL cost no second model call. When a generate request for a new app carries a name, the generate turn SHALL be told to declare exactly that name, quoted as data, and the delivered record and its summary SHALL carry it whatever the source declares, at the cost of no repair turn. The stub server SHALL propose a name and deliver its app under the name it is asked for.

#### Scenario: The generator picked another name
- **WHEN** a request named "Pour Timer" gets a source that declares "Coffee Countdown"
- **THEN** the delivered record is named "Pour Timer", and no repair turn runs

#### Scenario: A change is not renamed
- **WHEN** a request with `app` also carries a `name`
- **THEN** the prompt doesn't mention it, and the record has the name its source declares

#### Scenario: The model gives no usable name
- **WHEN** the rewrite reply has its plan and a 30-character name
- **THEN** the response carries the plan and no `name`, after one model call

