## ADDED Requirements

### Requirement: Admission reads the account's real balance beside the key's limit
Admission on `/v1/clarify`, `/v1/rewrite` and `/v1/generate` SHALL read the operator account's balance, `data.total_credits - data.total_usage` from `GET https://openrouter.ai/api/v1/credits` with the server's own key, in the same step as the key's limit, and SHALL refuse with the same `503 budget_exhausted` when it is below `WHIM_MIN_BALANCE_USD` (default 1).

The reading SHALL be cached for `WHIM_CREDIT_CACHE_TTL_MS`, shared by concurrent admissions, and dropped by any model call that finds the credit exhausted. A lookup that fails (transport error, non-2xx status, malformed body) SHALL cache nothing and SHALL admit the request as far as the balance goes, with a warning naming the failure: the key's limit, the daily limits and the provider's own `402` still apply. The two readings SHALL fail independently, so a failed one never opens admission that the other refuses.

The server SHALL log one `account balance low` warning per lookup that finds less than `WHIM_LOW_BALANCE_ALERT_USD` (default 5), and one `account balance unreadable` warning per failed lookup once lookups have failed for 15 minutes without a success. Neither line SHALL carry the key.

#### Scenario: An empty account behind a key with plenty of limit
- **WHEN** the key reports `limit_remaining: 40`, the account's balance is $0.90, and a device posts a valid `GenerateRequest`
- **THEN** the response is `503` with `error: 'budget_exhausted'`, and no daily unit is consumed and no model or policy call made

#### Scenario: One failed balance lookup doesn't take the service down
- **WHEN** the credits request times out and the key's limit is healthy
- **THEN** the request is admitted, a warning names the failed balance lookup, and the next admission looks it up again

#### Scenario: A failed balance lookup doesn't open the gate for an exhausted key
- **WHEN** the credits request fails and `limit_remaining` is below `WHIM_MIN_CREDIT_USD`
- **THEN** the request is refused as `budget_exhausted`

#### Scenario: A low balance warns before it refuses
- **WHEN** the account's balance is $4.99 and two requests arrive inside the cache TTL
- **THEN** both are admitted and exactly one `account balance low` line is logged

## MODIFIED Requirements

### Requirement: The server refuses admission when the operator's provider credit is exhausted
The server SHALL check the operator's OpenRouter key credit before any model work on `/v1/clarify`, `/v1/rewrite`, and `/v1/generate`, placed immediately after the provider breaker check (which itself follows the size and device-identity checks) and before drain state, concurrency, and daily-unit accounting. It SHALL query `GET https://openrouter.ai/api/v1/key` and read `data.limit_remaining` (`null` meaning the key carries no limit), caching the result in memory for a configurable TTL (`WHIM_CREDIT_CACHE_TTL_MS`, default 60000) so the lookup is not made on every request.

When the cached remaining credit is a number below a configurable floor (`WHIM_MIN_CREDIT_USD`, default 0.50), the server SHALL refuse with HTTP `503`, `error: 'budget_exhausted'`, and no `Retry-After` header, because the refill time is unknowable. A `budget_exhausted` refusal SHALL consume no daily-limit unit.

When the credit lookup itself fails — a transport error, a non-2xx response, or a malformed body — the server SHALL admit the request and log a warning, deliberately failing open. This is a departure from the content-policy check's fail-closed default (specs/content-policy): the provider's own `402` on the model call is the real backstop, so failing closed on an unreachable credit lookup would cost availability and save little. The account's balance is checked beside the key's limit ("Admission reads the account's real balance beside the key's limit").

#### Scenario: Exhausted credit refuses before any model work
- **WHEN** the cached `limit_remaining` is `0.10` and `WHIM_MIN_CREDIT_USD` is `0.50`, and a device posts a valid `GenerateRequest`
- **THEN** the response is `503` with `error: 'budget_exhausted'`, no `Retry-After` header, no daily unit consumed, and no model or policy call made

#### Scenario: A key with no limit never refuses on budget
- **WHEN** the key lookup returns `data.limit_remaining: null` and the account's balance is above its floor
- **THEN** no request is refused as `budget_exhausted`

#### Scenario: A lookup within the cache TTL is not repeated
- **WHEN** two admissions occur for different devices inside `WHIM_CREDIT_CACHE_TTL_MS` of each other
- **THEN** the key endpoint is queried once and both admissions use the cached value

#### Scenario: A failed lookup fails open with a warning
- **WHEN** the key endpoint call errors or returns an unparseable body
- **THEN** the request is admitted, a warning is logged, and no `budget_exhausted` refusal occurs for that request

### Requirement: Admission limits are environment-configurable with public-beta defaults
Every admission limit SHALL be read once at startup from the environment through one typed configuration module, SHALL default to the public-beta value below when unset, and SHALL fail startup with an error naming the variable when set to anything other than a positive integer, except `WHIM_MIN_CREDIT_USD`, `WHIM_MIN_BALANCE_USD` and `WHIM_LOW_BALANCE_ALERT_USD`, which SHALL be non-negative decimal USD amounts (a blank value is not one, so it can't turn a guard off), and `WHIM_PROVIDER_BREAKER_FAILURES`, which SHALL be a non-negative integer where `0` disables the provider breaker.

| Variable | Default |
|---|---|
| `WHIM_LIMIT_GENERATIONS_PER_DEVICE_DAY` | 10 |
| `WHIM_LIMIT_GENERATIONS_PER_DAY` | 100 |
| `WHIM_MAX_CONCURRENT_GENERATIONS` | 3 |
| `WHIM_SYNTHRUN_CONCURRENCY` | 2 |
| `WHIM_LIMIT_CLARIFY_PER_DEVICE_DAY` | 30 |
| `WHIM_LIMIT_REWRITE_PER_DEVICE_DAY` | 30 |
| `WHIM_LIMIT_UNARY_PER_DAY` | 500 |
| `WHIM_LIMIT_POLICY_CHECKS_PER_DEVICE_DAY` | 12 |
| `WHIM_LIMIT_POLICY_CHECKS_PER_DAY` | 150 |
| `WHIM_MAX_CONCURRENT_UNARY` | 16 |
| `WHIM_LIMIT_PROBE_CONCURRENCY` | 2 |
| `WHIM_LIMIT_REPORTS_PER_DEVICE_DAY` | 10 |
| `WHIM_LIMIT_REPORTS_PER_DAY` | 300 |
| `WHIM_MAX_BODY_BYTES_UNARY` | 65536 |
| `WHIM_MAX_BODY_BYTES_GENERATE` | 1048576 |
| `WHIM_MAX_BODY_BYTES_REPORT` | 524288 |
| `WHIM_MAX_PROMPT_BYTES` | 16384 |
| `WHIM_MAX_REPORT_SOURCE_BYTES` | 262144 |
| `WHIM_UNARY_MODEL_TIMEOUT_MS` | 60000 |
| `WHIM_GENERATION_MAX_MS` | 600000 |
| `WHIM_MIN_CREDIT_USD` | 0.50 |
| `WHIM_MIN_BALANCE_USD` | 1 |
| `WHIM_LOW_BALANCE_ALERT_USD` | 5 |
| `WHIM_CREDIT_CACHE_TTL_MS` | 60000 |
| `WHIM_PROVIDER_BREAKER_FAILURES` | 4 |
| `WHIM_PROVIDER_BREAKER_WINDOW_MS` | 180000 |
| `WHIM_PROVIDER_BREAKER_COOLDOWN_MS` | 60000 |

The time source used for UTC-day arithmetic SHALL be injectable, so tests can cross midnight without waiting.

#### Scenario: Defaults apply when unset
- **WHEN** the configuration module loads an environment that sets none of the variables
- **THEN** every limit equals its default in the table

#### Scenario: A bad value fails startup by name
- **WHEN** `WHIM_LIMIT_GENERATIONS_PER_DAY` is set to `lots`
- **THEN** configuration loading throws an error naming `WHIM_LIMIT_GENERATIONS_PER_DAY`, and no server starts

#### Scenario: A blank credit amount fails startup
- **WHEN** `WHIM_MIN_BALANCE_USD` is set to a space
- **THEN** configuration loading throws an error naming `WHIM_MIN_BALANCE_USD`, instead of loading a floor of 0

#### Scenario: Zero disables the breaker, a negative count fails
- **WHEN** `WHIM_PROVIDER_BREAKER_FAILURES` is `0`, and separately `-1`
- **THEN** the first loads with the breaker disabled, and the second throws an error naming `WHIM_PROVIDER_BREAKER_FAILURES`

### Requirement: A policy check for a generation waiting in line is ledgered and daily-limited
When a generation finds every slot busy, the server SHALL admit a ledger row of kind `policy-check` before the content-policy check runs. The row is admitted against `WHIM_LIMIT_POLICY_CHECKS_PER_DEVICE_DAY` (default 12) and `WHIM_LIMIT_POLICY_CHECKS_PER_DAY` (default 150), and it uses the same atomic admission, UTC-midnight reset and `429 daily_limit` refusal as every other kind.

The row's id SHALL be the request's id followed by `:policy-check`, so it never collides with the generation's own row. The server SHALL settle the row with the check's result:
- `ok` for an allow (cached or not);
- `refused` with failure reason `content_policy` for a refusal;
- `unavailable` when no verdict was produced, with failure reason `budget_exhausted` when the classifier's call found the operator's credit exhausted and `policy_unavailable` otherwise.

The row SHALL carry the check's tokens, generation ids and resolved cost. The server SHALL NOT refund a `policy-check` unit.

Admitting, settling or limiting this row SHALL NOT spend or refund a `generate` unit. The generation's own `generate` row is admitted only when it takes a slot, or when the content policy refuses it while it waits in line. In that refusal case the server SHALL admit the `generate` row and settle it `refused` with failure reason `content_policy` and cost 0, and SHALL NOT refund it, the same generation-unit cost as a refusal on a free slot (product-owner ruling 3). A check that allows or gives no verdict in line writes no `generate` row before a slot. A generation that takes a free slot without waiting SHALL NOT write a `policy-check` row: its check stays attributed to its `generate` row.

#### Scenario: A join-and-abort loop is bounded
- **WHEN** every slot is busy and one device repeatedly starts a generation and aborts it while it waits
- **THEN** after `WHIM_LIMIT_POLICY_CHECKS_PER_DEVICE_DAY` attempts that day the next one is refused with `429 daily_limit` before any classifier call, and the device's `generate` count is unchanged

#### Scenario: Fresh device ids are bounded globally
- **WHEN** `WHIM_LIMIT_POLICY_CHECKS_PER_DAY` `policy-check` rows have been admitted today across all devices
- **THEN** the next generation that finds every slot busy is refused with `429 daily_limit` before any classifier call

#### Scenario: An unavailable check in line leaves a row with its cost
- **WHEN** a generation waiting in line gets no verdict from the classifier
- **THEN** the response is `503 policy_unavailable`, a `policy-check` row with outcome `unavailable` and reason `policy_unavailable` carries the classifier's tokens, and no `generate` row exists for the request

#### Scenario: A refusal in line spends a check unit and a generation unit
- **WHEN** a generation waiting in line is refused by the content policy
- **THEN** its `policy-check` row has outcome `refused` with the check's tokens and cost, and a `generate` row is settled `refused` / `content_policy` with cost 0 and is not refunded — the same generation-unit cost as a refusal on a free slot (product-owner ruling 3)

#### Scenario: The free-slot path is unchanged
- **WHEN** a generation takes a free slot at once and its policy check allows it
- **THEN** no `policy-check` row exists, and the check's tokens are attributed to the `generate` row

### Requirement: The provider breaker counts consecutive upstream failures
The server SHALL keep one in-memory provider breaker per process, fed with the outcome of every call to the roster's engineer model, the model its probe checks. A completed call SHALL reset the consecutive-failure count and close an open breaker; an upstream failure (specs/generation-server "An upstream failure is exactly a server, rate-limit, network or timeout failure") SHALL add one, except a call that its own time limit stopped while a price cap still limited who could answer it, which says nothing about the providers over the cap; any other outcome, and every call to another model, SHALL change nothing.

#### Scenario: A success in between resets the count
- **WHEN** three calls fail upstream, one completes, and three more fail upstream
- **THEN** the breaker stays closed

#### Scenario: Failures that are not upstream do not count
- **WHEN** four calls fail with `401`, `402` (exhausted credit or a full in-flight budget), a client cancel and a `400`
- **THEN** the breaker stays closed

#### Scenario: An engineer-model outage opens it between completed calls to other models
- **WHEN** four engineer-model calls fail upstream, each one after a completed policy or clarify call on another model
- **THEN** the breaker opens on the fourth failure

#### Scenario: Another model's failures do not count
- **WHEN** six calls to the clarify model fail with `503`, and separately a call to it completes while the breaker is open
- **THEN** the first leaves the breaker closed and the second leaves it open, because only engineer-model calls count and reset it

#### Scenario: Slow providers under a price cap do not open it
- **WHEN** four calls under a price cap time out, and separately four calls without one do
- **THEN** the first four leave the breaker closed and the second four open it

### Requirement: A lazy probe decides when the provider breaker closes
After the cooldown, the next admission SHALL start one probe (a one-token engineer-model call, reasoning off, no price cap, 10 s timeout, credited to no device) that concurrent admissions await. A probe that completes or fails for a non-upstream reason SHALL close the breaker and let them reach the credit check; one that fails upstream SHALL re-open it, log `provider breaker open` again and refuse them. A failed probe SHALL log `provider probe failed` (`errorKind`, `status`).

#### Scenario: A successful probe closes the breaker
- **WHEN** the cooldown has passed, a clarify request arrives, and the probe completes
- **THEN** one probe call is made to the engineer model with one output token and reasoning off, `provider breaker closed` is logged, and the clarify request is answered normally

#### Scenario: A failed probe re-opens the breaker
- **WHEN** the cooldown has passed and the probe fails with a `502`
- **THEN** the request is refused with `provider_unavailable` and a `Retry-After` equal to the full cooldown, and `provider probe failed` and a second `provider breaker open` (marked `reopened: true`, with `errorKind` and `status`) are logged

#### Scenario: A probe the provider answers with a 402 closes the breaker
- **WHEN** the cooldown has passed and the probe fails with a `402`
- **THEN** the breaker closes, `provider breaker closed` is logged with `errorKind: credit` and `status: 402`, and the request continues to the credit check, where it can be refused `budget_exhausted`

#### Scenario: Concurrent admissions share one probe
- **WHEN** three admissions arrive after the cooldown while the probe is still in flight
- **THEN** exactly one probe call is made and all three admissions follow its result
