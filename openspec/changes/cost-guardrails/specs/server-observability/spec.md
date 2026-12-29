## ADDED Requirements

### Requirement: The owner hears about low credit before it runs out
The deploy SHALL apply a log-based alert, `deploy/monitoring/policy-credit-low.json`, that emails the owner at most once a day when the server logs `account balance low` or `account balance unreadable`.

The "credit exhausted" alert SHALL match every way the credit can run out: a `budget_exhausted` refusal, a run it ended, and any `model call` line with `errorKind: 'credit'`, so exhausted credit on the safety check or the summary reaches it too, and so does a spent key limit's `403`. It SHALL NOT match `errorKind: 'in_flight_budget'`, which clears on its own.

#### Scenario: The account is running low
- **WHEN** a balance lookup finds $3 with the alert threshold at $5
- **THEN** the credit-low alert's filter matches the logged line, and requests are still admitted

#### Scenario: A healthy balance and a single failed lookup stay quiet
- **WHEN** one lookup finds a healthy balance and the next one fails
- **THEN** the credit-low alert's filter matches neither

#### Scenario: A full in-flight budget stays quiet
- **WHEN** a model call fails with the temporary `402` of a full in-flight budget
- **THEN** the credit-exhausted alert's filter matches none of its lines

#### Scenario: The safety check is the first to hear the 402
- **WHEN** a generation's classifier call is answered `402`
- **THEN** the credit-exhausted alert's filter matches both that call's line and the request's `budget_exhausted` line
