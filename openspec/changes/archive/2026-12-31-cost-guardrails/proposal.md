## Why

The server didn't know what it could still spend. Admission read the API key's limit, not the account's money (#321); no model call but the safety check had an output limit; and nothing capped what a provider may charge, so throughput routing bought the same model for up to $3.65 per million output tokens. If the credit ran out, the first sign would be a safety check saying "try again in a moment".

## What Changes

- **Balance.** Admission also reads the account's balance and refuses new work under $1 with the existing out-of-budget message. Under $5 the owner gets an email. A provider's refusal for lack of credit, a spent key limit included, reads as out of budget everywhere, the safety check included. The one temporary kind of `402` is waited out, and then asks to try again shortly.
- **Limits.** Builds and changes 100 a day for everyone and 10 per phone; clarify and rewrite 500 together and 30 each per phone; queued safety checks 150 and 12. All of them, and the credit amounts, are operator values, so a launch day is a config deploy.
- **Output limits.** Every model call states `max_tokens`. An answer cut off by it is a failed call, never a short app.
- **Price caps.** A low one for the short calls and $1.00 output for writing and repairing code. When no provider under the cap answers, the call goes out once more uncapped, cheapest first.
- **Repairs** stop when one returns the same file.
- **The pages service** runs at most one instance.

## Capabilities

### Modified Capabilities
- `server-admission-control`: the account balance beside the key's limit; new default limits
- `content-policy`: exhausted credit on the safety check is `budget_exhausted`; a temporary refusal is waited out
- `generation-pipeline`: output limits, price caps, no repair after an unchanged file
- `generation-server`: the `output_limit` and `in_flight_budget` error kinds; a spent key limit is `credit`; the sort of a call sent without its cap
- `server-observability`: the credit-low alert; the credit-exhausted alert sees every call that found the credit gone
- `server-deployment`: limits as operator values; one pages instance

## Impact

`server/src` (admission, policy, routes, the pipeline, the OpenRouter client, config), `deploy/` (values, monitoring, the pages service), `docs/deploy.md`, decisions #93 and #94. No app or wire change: the phone already shows both refusals and any failure reason. Out: session pinning, prompt order, thinking effort, trimming examples, and the rule for test-budget overruns (#176).
