## ADDED Requirements

### Requirement: Every model call has an output limit, and a cut-off answer is a failed call
Every model call SHALL state a `max_tokens` decided by its kind in one exhaustive table: 64000 for writing code, 24000 for a repair, 8000 for the internal plan, 2000 for clarify, 800 for the summary, 48 for the safety check and 1 for the breaker probe. A rewrite, which states the request twice, SHALL have 2000 plus 1.5 tokens for every UTF-8 byte of the user message, up to 32000, so the longest allowed prompt fits in any script.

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
- **THEN** its `max_tokens` is at least twice the prompt's own tokens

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

When a capped call fails before any text has arrived, the server SHALL send it once more without the cap and sorted by price, with every other preference unchanged, `data_collection: 'deny'` included. That covers every status and every error frame inside a `200`, because OpenRouter reports the last provider's failure either way, except what would be the same without the cap: a `401`, exhausted credit, a full in-flight budget, a `429` that names one of OpenRouter's own limits, and a transport failure. It SHALL log one `price cap dropped` warning with the role, model, price class, `errorKind` and status, and still exactly one `model call` line.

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

### Requirement: A run ends cleanly when the operator's provider credit is exhausted
The pipeline SHALL treat a model call whose `errorKind` is `credit` (a `402`, or a `403` naming a spent key limit or budget) as the operator's credit running out, not as an ordinary model failure. It SHALL make no repair attempt after one and SHALL end the stream with the same single-terminal-event shape as every other ending: exactly one `failure` event whose `reason` says in plain words that Whim has run out of generation budget for now and invites a later retry, with no stage name, provider name, or dollar amount in the text.

The server SHALL treat such a call as authoritative and invalidate its operator-credit cache (specs/server-admission-control "The server refuses admission when the operator's provider credit is exhausted") so that subsequent admissions refuse up front as `budget_exhausted` rather than starting another run that will also fail.

#### Scenario: A mid-run 402 ends in one failure with no repair
- **WHEN** the scripted model client raises a `402` mid-generate
- **THEN** no repair attempt is made, and the stream ends with a single `failure` terminal event whose reason mentions the generation budget running out, not a model error

#### Scenario: A 402 invalidates the cached credit check
- **WHEN** a run ends because of a `402` and the calling device immediately posts another generation
- **THEN** the new request is refused as `budget_exhausted` rather than being admitted and failing again mid-run
