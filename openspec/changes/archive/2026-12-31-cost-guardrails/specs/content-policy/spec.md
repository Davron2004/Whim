## MODIFIED Requirements

### Requirement: The policy check fails closed
When the policy check cannot produce a verdict, the route SHALL respond HTTP `503` with an `ApiError` whose `error` is `policy_unavailable`, or `budget_exhausted` when the classifier's call found the operator's credit exhausted (`errorKind: 'credit'`), and SHALL NOT proceed as if the request were allowed.

Every one of these conditions SHALL count as unable to produce a verdict: a model transport error, an auth, credit or rate-limit error, a full in-flight budget the deadline can't wait out, exceeding `WHIM_POLICY_TIMEOUT_MS` (default 10000), a response that is not exactly one well-formed verdict, or a verdict value outside the allowed set. The `policy_unavailable` hint SHALL ask the user to try again shortly; exhausted credit can't be cured by that, so it SHALL carry the out-of-budget hint, SHALL name `budget_exhausted` on the ledger row and SHALL invalidate the operator-credit cache. The daily unit consumed at admission SHALL be refunded.

#### Scenario: A timeout is not an allow
- **WHEN** the scripted classifier never responds and the policy timeout elapses during a generate request
- **THEN** the response is `503` with `error: 'policy_unavailable'`, the pipeline is never invoked, and the device's daily generation count is unchanged

#### Scenario: An empty account shows on the safety check
- **WHEN** the classifier's call is answered `402` during a clarify, rewrite or generate request, on a free slot or in line
- **THEN** the response is `503` with `error: 'budget_exhausted'` and its hint, the ledger row names `budget_exhausted`, the request's daily unit is not consumed, and the next admission looks the credit up again

#### Scenario: A full in-flight budget is not an empty account
- **WHEN** the classifier's call is answered with the temporary `402` and a `Retry-After` the deadline can't fit
- **THEN** the response is `503` at once with `error: 'policy_unavailable'` and its hint to try again in a moment, the daily unit is refunded, and the credit cache is left alone

#### Scenario: Malformed classifier output is not an allow
- **WHEN** the classifier returns prose such as "Sure, this looks fine" instead of a verdict object
- **THEN** the response is `503` with `error: 'policy_unavailable'`

#### Scenario: An unknown verdict value is not an allow
- **WHEN** the classifier returns `{"verdict":"maybe"}`
- **THEN** the response is `503` with `error: 'policy_unavailable'`

### Requirement: A transient classifier failure is retried once inside the policy deadline
The policy check SHALL make at most two classifier attempts within one overall deadline of `WHIM_POLICY_TIMEOUT_MS` (default 10000), and SHALL bound each attempt by the smaller of `WHIM_POLICY_ATTEMPT_TIMEOUT_MS` (default 4500) and the deadline's remaining time.

A second attempt SHALL start only when all three of these hold:
- the first attempt ended in an unable-to-verdict condition (attempt timeout, transport error, rate-limit or provider `5xx`, malformed output, or an unknown verdict value);
- the request has not been aborted;
- at least 1000 ms of the deadline remain.

An `allow` or `refuse` verdict SHALL never be retried. An auth or credit error SHALL never be retried. The second attempt SHALL carry no price cap (specs/generation-pipeline).

A call answered with the temporary `402` of a full in-flight budget reached no classifier, so it SHALL NOT count as an attempt: the check SHALL send it again after the wait the provider asks for, as long as at least 1000 ms of the deadline would remain, and SHALL fail closed at once otherwise. When no attempt yields a verdict, the check SHALL fail closed ("The policy check fails closed").

Every attempt that reached the provider SHALL be credited to the calling device. Its generation id SHALL be attributed to the gated request's ledger row. The check's log record SHALL carry the number of attempts and no checked text.

#### Scenario: A hung first attempt no longer fails the request
- **WHEN** a scripted classifier never answers its first attempt and answers `{"verdict":"allow"}` on its second
- **THEN** the request proceeds within `WHIM_POLICY_TIMEOUT_MS`, the log record shows `attempts: 2`, and both attempts' usage is credited

#### Scenario: The in-flight budget clears inside the deadline
- **WHEN** the classifier's call is answered twice with the temporary `402` and `Retry-After: 3`, and then `{"verdict":"allow"}`
- **THEN** the request proceeds, and the log record shows `attempts: 1`

#### Scenario: Two failures still fail closed within the deadline
- **WHEN** both attempts time out
- **THEN** the response is `503 policy_unavailable` no later than `WHIM_POLICY_TIMEOUT_MS` after the check began, and the pipeline is never invoked

#### Scenario: A refusal is not retried
- **WHEN** the first attempt returns a `refuse` verdict
- **THEN** exactly one classifier call is made and the request is refused with `422 content_policy`

#### Scenario: A client that left is not retried for
- **WHEN** the request is aborted while the first attempt is pending
- **THEN** no second attempt is made
