## ADDED Requirements

### Requirement: Every model call has an output limit, and a cut-off answer is a failed call
Every model call SHALL state a `max_tokens` decided by its kind in one exhaustive table: 64000 for writing code, 24000 for a repair, 8000 for the internal plan, 2000 for a rewrite, 1000 for clarify, 400 for the summary, 48 for the safety check and 1 for the breaker probe.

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
The server SHALL send `provider.max_price` with every model call: `WHIM_MAX_PRICE_CODE` (default `0.30/1.00`) for writing and repairing code, and `WHIM_MAX_PRICE_SHORT` (default `0.10/0.30`) for every other kind. Each value SHALL be `<input>/<output>` in USD per million tokens, both above zero, or `off` for no cap; anything else SHALL fail startup naming the variable, and an empty value SHALL mean the default.

When the provider answers a capped call with `404` or `503`, its answers when no provider meets the routing preferences, the server SHALL send the call once more without the cap and sorted by price, with every other preference unchanged, `data_collection: 'deny'` included. It SHALL log one `price cap dropped` warning with the role, model, price class and status, and still exactly one `model call` line. Any other failure SHALL keep the cap.

#### Scenario: Code and short calls carry their own cap
- **WHEN** a draft and a clarify call go out with the default configuration
- **THEN** the draft's `provider.max_price` is `{ prompt: 0.3, completion: 1 }` and the clarify call's is `{ prompt: 0.1, completion: 0.3 }`

#### Scenario: No provider fits the cap
- **WHEN** OpenRouter answers a capped call `404` with "No endpoints found that satisfy the max price for this request"
- **THEN** the same call is sent without `max_price` and with `sort: 'price'`, its answer is used, and one `price cap dropped` line is logged

#### Scenario: The provider is down, not dear
- **WHEN** a capped call is answered `402`, `429` or `500`
- **THEN** it is not sent again without the cap

## MODIFIED Requirements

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
