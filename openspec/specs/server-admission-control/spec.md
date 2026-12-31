# server-admission-control Specification

## Purpose
TBD - created by archiving change public-generation-server. Update Purpose after archive.
## Requirements
### Requirement: Request bodies and prompts are size-capped before any work
The server SHALL refuse an over-sized request with HTTP `413` and an `ApiError` body whose `error` is `payload_too_large`, before any JSON parsing of an over-sized body, any model call, or any stream opens.

Two caps apply. A raw body byte cap is enforced per route while the body is read, whether or not the client sent `Content-Length`, so a chunked body is counted as it arrives and never buffered past the cap: `/v1/clarify` and `/v1/rewrite` 64 KiB, `/v1/generate` 1 MiB, `/v1/report` 512 KiB. After the body validates, a UTF-8 byte cap of 16 KiB applies to the `prompt` field of every route that carries one. Both caps SHALL be environment-configurable.

The hint SHALL be a user-facing sentence saying the request was too long. It SHALL NOT name a field, a byte count, or an internal limit name.

#### Scenario: An over-sized body is refused unread
- **WHEN** a client posts a 2 MiB body to `/v1/generate` with a valid device header
- **THEN** the response is `413` with `error: 'payload_too_large'`, no model call is made, and no SSE stream opens

#### Scenario: A chunked body without Content-Length is still capped
- **WHEN** a client streams a chunked body larger than the `/v1/clarify` cap without a `Content-Length` header
- **THEN** the response is `413` and the server stops reading once the cap is exceeded

#### Scenario: A long prompt inside a small body is refused
- **WHEN** a valid `RewriteRequest` whose `prompt` is 20 KiB of UTF-8 is posted
- **THEN** the response is `413` with `error: 'payload_too_large'` and no model call is made

#### Scenario: A request under every cap proceeds
- **WHEN** a valid `ClarifyRequest` with a 2 KiB prompt is posted
- **THEN** no size refusal occurs and the request continues to the next admission check

### Requirement: A device runs at most one generation at a time
The server SHALL refuse `/v1/generate` with HTTP `429` and `error: 'device_busy'` when the calling device already holds a running generation, and the refusal SHALL carry no `Retry-After` header.

The generation slot SHALL be held from admission until the stream ends, and released exactly once on every ending path: a terminal event, a client cancel, a TCP disconnect, a server error, the run's wall-clock budget, or a drain abort. A refused, failed, or policy-rejected admission SHALL release any slot it took before responding.

#### Scenario: A second concurrent generation is refused
- **WHEN** a device has a generation streaming and posts a second `/v1/generate`
- **THEN** the second response is `429` with `error: 'device_busy'` and no `Retry-After` header, and the first stream is unaffected

#### Scenario: A finished generation frees the device
- **WHEN** a device's generation emits its terminal event and the device immediately posts another generation
- **THEN** the new generation is not refused as `device_busy`

#### Scenario: A policy refusal frees the slot
- **WHEN** a device's generation is refused by the content policy
- **THEN** the device's next generation request is not refused as `device_busy`

#### Scenario: A failing store during admission leaves nothing held
- **WHEN** the usage store throws after the admission took a slot and inserted its ledger row
- **THEN** the slot is released, the row is settled with an error outcome, and the client receives `500` with an `ApiError` body that does not carry the internal error message

### Requirement: Global concurrency caps protect the server
The server SHALL refuse admission with HTTP `429` and `error: 'server_busy'` when the number of running generations has reached the configured global generation cap, or the number of in-flight clarify/rewrite requests has reached the configured global unary cap.

These refusals SHALL carry no `Retry-After` header, because no retry time is knowable. A request refused by a cap SHALL consume no daily-limit unit.

#### Scenario: The generation cap is reached
- **WHEN** the global generation cap is 3, three generations from three devices are running, and a fourth device posts `/v1/generate`
- **THEN** the fourth response is `429` with `error: 'server_busy'`, no `Retry-After` header, and the fourth device's daily count is unchanged

#### Scenario: Capacity returns when a generation ends
- **WHEN** one of the three running generations ends and the fourth device retries
- **THEN** the retry is admitted past the concurrency check

### Requirement: Per-device daily limits reset at UTC midnight
The server SHALL count each device's admitted requests per kind (`generate`, `clarify`, `rewrite`, `report`) per UTC calendar day, and SHALL refuse a request whose device has reached that kind's daily limit with HTTP `429`, `error: 'daily_limit'`, and a `Retry-After` header.

`Retry-After` SHALL be the whole number of seconds until the next 00:00 UTC, and at least 1. A unit SHALL be consumed atomically at admission, so two concurrent requests cannot both take the last unit. A consumed unit SHALL be refunded only when the content policy check could not run (`policy_unavailable`). A unit is not refunded on a policy refusal, a pipeline failure, a client cancel, or a disconnect. Counts SHALL be durable and survive a server restart.

#### Scenario: The limit is enforced with a knowable retry time
- **WHEN** a device with a daily generation limit of 15 has 15 admitted generations today and posts another at 22:00:00 UTC
- **THEN** the response is `429` with `error: 'daily_limit'` and `Retry-After: 7200`

#### Scenario: The day rolls over
- **WHEN** the same device posts a generation at 00:00:01 UTC the next day
- **THEN** it is not refused as `daily_limit`

#### Scenario: Counts survive a restart
- **WHEN** a device reaches its daily clarify limit and the server restarts
- **THEN** the device's next clarify request the same UTC day is refused as `daily_limit`

#### Scenario: An unavailable policy check refunds the unit
- **WHEN** a generation is admitted, its policy check returns `policy_unavailable`, and the device retries after the check recovers
- **THEN** the refused attempt did not reduce the device's remaining daily generations

#### Scenario: The last unit cannot be taken twice
- **WHEN** a device with one clarify unit left today sends two clarify requests concurrently
- **THEN** exactly one of the two is admitted and the other is refused as `daily_limit`

### Requirement: Global daily ceilings bound total spend
The server SHALL refuse `/v1/generate` with HTTP `429`, `error: 'server_busy'`, and a `Retry-After` header set to the whole seconds until the next 00:00 UTC, once the configured global number of admitted generations for the current UTC day has been reached. The same rule SHALL apply to `/v1/report` with its own global ceiling.

The global ceiling SHALL be checked in the same atomic admission step as the device limit, so it can never be overshot by concurrent requests. When both the device limit and the global ceiling are exhausted, the device limit's `daily_limit` refusal SHALL win.

#### Scenario: The global ceiling closes the day for everyone
- **WHEN** the global daily generation ceiling is 400 and 400 generations were admitted today across many devices
- **THEN** a device with unused daily allowance receives `429`, `error: 'server_busy'`, and a `Retry-After` equal to the seconds until 00:00 UTC

#### Scenario: Rotating device ids does not bypass the ceiling
- **WHEN** a client sends generations under 500 freshly minted device UUIDs on one UTC day with the ceiling at 400
- **THEN** no more than 400 generations are admitted that day

### Requirement: Clarify and rewrite share one global daily ceiling
The server SHALL refuse `/v1/clarify` and `/v1/rewrite` with HTTP `429`, `error: 'server_busy'`, and a `Retry-After` header set to the whole seconds until the next 00:00 UTC, once the configured global number of admitted unary requests for the current UTC day has been reached.

There SHALL be ONE such ceiling for the two routes together, counted across both kinds, not a ceiling each. Without it the per-device clarify and rewrite limits bound nothing, because a client can mint a fresh device id per request and spend the operator's whole provider credit on unary calls. The ceiling SHALL be checked in the same atomic admission step as the device limit, and when both are exhausted the device limit's `daily_limit` refusal SHALL win.

#### Scenario: Rotating device ids does not bypass the unary ceiling
- **WHEN** a client sends clarify requests under freshly minted device UUIDs on one UTC day, more than the global unary ceiling
- **THEN** admissions stop at the ceiling and the next request is `429` with `error: 'server_busy'` and a `Retry-After` equal to the seconds until 00:00 UTC

#### Scenario: The ceiling counts clarify and rewrite together
- **WHEN** admitted clarify and rewrite requests together reach the ceiling on one UTC day
- **THEN** the next request of either kind is refused `server_busy`, whichever kind consumed the units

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

### Requirement: Admission checks run in a fixed order before any model work
For `/v1/clarify`, `/v1/rewrite`, and `/v1/generate` the server SHALL apply its checks in this order and stop at the first refusal: device identity (`400`), raw body cap (`413`), body validation (`400`), prompt byte cap (`413`), provider breaker (`503 provider_unavailable`), operator credit (`503 budget_exhausted`), drain state (`429 server_busy`), device generation exclusivity (`429 device_busy`, generate only), global concurrency cap (`429 server_busy`), daily units (`429 daily_limit`, then `429 server_busy` for a global ceiling), content policy (`422 content_policy` / `503 policy_unavailable`), then the route's work.

For `/v1/report` the order SHALL be: device identity, raw body cap, body validation, prompt and source byte caps, drain state, daily units, then storage. No check after body validation SHALL be skipped for any route, and no model call or stream SHALL begin before the last check passes.

#### Scenario: Validation failures consume nothing
- **WHEN** a device posts a `GenerateRequest` that fails schema validation
- **THEN** the response is `400`, no daily unit is consumed, and no slot is held

#### Scenario: A busy device is not charged
- **WHEN** a device with a running generation posts another valid generation
- **THEN** the response is `429 device_busy` and the device's daily generation count is unchanged

#### Scenario: No model call precedes admission
- **WHEN** any refusal in the ordered list is returned
- **THEN** the scripted model client records no call for that request, including no policy classification call when the refusal precedes the policy step

#### Scenario: Exhausted credit is checked before concurrency and daily accounting
- **WHEN** the operator's credit is exhausted while the global concurrency cap and every device's daily allowance still have room
- **THEN** the refusal is `budget_exhausted`, not `server_busy` or `daily_limit`, and no slot is acquired

#### Scenario: A policy check that fails upstream answers policy_unavailable
- **WHEN** the breaker is closed and the content-policy model call fails with a `503` that is not cached away
- **THEN** the response is `503 policy_unavailable`, not `provider_unavailable`; the check stays fail-closed, and the failure reaches the breaker only if the policy check runs on the engineer model

#### Scenario: An open breaker is checked before the credit lookup
- **WHEN** the provider breaker is open and the cached operator credit has expired
- **THEN** the refusal is `provider_unavailable`, the credit endpoint is not queried, no daily unit is consumed and no slot is acquired

### Requirement: Every refusal is a structured, user-facing ApiError
Every `413`, `422`, `429`, and `503` body produced by admission control or the content policy SHALL validate as `ApiError`, its `error` SHALL be a member of the contract's `ServiceRefusalCode`, and its `hint` SHALL be one user-facing sentence.

The hint SHALL contain no internal identifiers, limit names, environment variable names, model names, or policy category names. `Retry-After`, when present, SHALL be an integer number of seconds. It SHALL be present exactly on refusals whose retry time is knowable: `daily_limit`, a global-ceiling `server_busy`, and a `provider_unavailable` refused by an open provider breaker, where it is the seconds left in the breaker's cooldown, rounded up.

#### Scenario: Every refusal body validates
- **WHEN** each refusal the admission and policy suites can provoke is parsed with `ApiError` and its `error` with `ServiceRefusalCode`
- **THEN** every body validates and every hint is non-empty and free of internal identifiers

#### Scenario: Retry-After appears only when knowable
- **WHEN** a `device_busy` refusal, a concurrency `server_busy` refusal, and a `daily_limit` refusal are inspected
- **THEN** only the `daily_limit` refusal carries `Retry-After`

#### Scenario: An open-breaker refusal says when to retry
- **WHEN** the breaker opened 20 seconds ago with a 60-second cooldown and a generate request arrives
- **THEN** the `provider_unavailable` refusal carries `Retry-After: 40`, while a mid-call `provider_unavailable` from clarify carries none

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

### Requirement: Unary model calls have a bounded lifetime
The server SHALL abort a clarify or rewrite model call that has not completed within `WHIM_UNARY_MODEL_TIMEOUT_MS`, and SHALL answer it as an upstream failure (`503` + `ApiError` with `error: 'provider_unavailable'`), never with a partial or fabricated result.

A timed-out call SHALL release its global unary slot, and its provider generation id SHALL still reach usage resolution, so its cost is recorded.

#### Scenario: A stalled rewrite times out honestly
- **WHEN** the scripted model client never completes a rewrite stream and the timeout elapses
- **THEN** the response is `503` with an `ApiError` body whose `error` is `provider_unavailable`, the transport observed the abort, and the global unary in-flight count is back to its prior value

### Requirement: The usage store keeps a content-free request ledger with resolved cost
The usage store SHALL record one ledger row per admitted request, holding only: a server-generated request id, the device id, the request kind, the UTC day, start and end timestamps, the outcome, prompt and completion token counts, the resolved cost in USD (or an explicit unresolved state), and a refunded flag.

The ledger SHALL live in the same durable store as the per-device token counter. It SHALL be the only source daily limits are enforced from. An admission that fails after its row was inserted SHALL settle that row with an error outcome rather than leaving it open, so a failure cannot hold a daily unit against a request nothing will ever close. It SHALL NOT hold prompt text, clarification text, source, bundles, manifests, schemas, or any other request or response content.

Cost SHALL be resolved after the request ends, from the provider's generation-stats data for every provider generation id the request recorded. This includes the policy classification call, model calls of a cancelled or timed-out request, every model call of a generation run, and an answer the server gave up on before it sent the same call again. Resolution SHALL use a bounded number of attempts, a per-attempt timeout, and a total time budget. It SHALL mark the row unresolved on exhaustion rather than guessing. It SHALL never block or delay the response.

An unresolved row SHALL NOT be terminal, up to a point: the server SHALL re-run resolution for rows whose cost is still unknown on a bounded background sweep — shortly after boot and periodically thereafter — taking the oldest rows first, at most a fixed number per pass, never overlapping itself, and never while the server is draining. A row whose cost resolves on a sweep SHALL be upgraded from unresolved to resolved; a row that still does not resolve SHALL stay unresolved and be retried no more often than the sweep's period, unless its request ended more than a fixed maximum age ago, in which case it SHALL be left unresolved and SHALL NOT be retried again — otherwise a single permanently unresolvable row would always sort oldest and starve every newer, genuinely resolvable one. The sweep SHALL resolve cost only and SHALL NOT credit tokens, which the in-request resolution already accounted for. Ledger rows older than `WHIM_LEDGER_RETENTION_DAYS` (default 90) SHALL be purged. The cumulative per-device token counter SHALL keep its existing semantics and its `/v1/usage` readback.

#### Scenario: A generation's cost is recorded
- **WHEN** a generation completes whose run made three model calls, and the injected stats transport returns `total_cost` 0.012, 0.030 and 0.004 for their ids
- **THEN** that request's ledger row carries cost 0.046 and outcome `delivered`, and the device's token counter was credited exactly once

#### Scenario: A cancelled generation still gets its cost
- **WHEN** a generation is cancelled after two model calls started and the stats transport resolves both ids
- **THEN** the ledger row's outcome is `aborted`, its cost is the sum of both, and the reconciled tokens are credited once

#### Scenario: Unresolvable cost is explicit
- **WHEN** the stats transport never returns a record within the resolution budget
- **THEN** the row is marked unresolved, no cost is invented, and no client-visible error occurs

#### Scenario: A late provider answer still reaches the ledger
- **WHEN** a row was marked unresolved and the stats transport later returns a record for its generation ids
- **THEN** the next sweep upgrades that row to resolved with the provider's cost, and a row whose ids still do not resolve stays unresolved

#### Scenario: The sweep stands down during a drain
- **WHEN** a sweep pass would run while the server is draining
- **THEN** it takes no work: no ledger row is read and no provider call is made

#### Scenario: The ledger holds no content
- **WHEN** the usage database is inspected after clarify, rewrite, generate and report requests carrying distinctive marker text
- **THEN** no marker appears anywhere in the usage database file

### Requirement: The operator can read cost per generation, per device and per day
The server package SHALL provide an operator command that reads the usage store directly and prints, for a chosen number of recent UTC days: per-day admitted counts and total resolved cost by kind, the top devices by cost, and per-generation cost statistics (count, mean, median, 95th percentile, maximum, and the number of rows with unresolved cost). The output SHALL be available as plain text and as JSON.

The command SHALL run inside the production container while the server is running, without stopping it or corrupting the store. It SHALL print device ids only in the operator's own terminal and never write them to server logs.

#### Scenario: A usage summary over recent days
- **WHEN** the operator runs the usage command for the last 7 days against a store holding generations with resolved and unresolved costs
- **THEN** the output lists daily totals, the top devices by cost, and per-generation cost statistics, and it counts the unresolved rows separately

#### Scenario: Reading while the server writes
- **WHEN** the usage command runs while the server is admitting requests
- **THEN** the command completes and the server's concurrent admissions succeed

### Requirement: A generation that finds every slot busy waits in line on its stream
The server SHALL run the credit check, the daily-limit checks and the content policy before opening the stream, then, when every generation slot is busy, SHALL open the stream and hold the generation in a first-come-first-served line, emitting a `queued` event with its position on entry, on every position change and at least every 5 seconds. It SHALL start the generation when a slot frees, SHALL refuse with `429 server_busy` before opening a stream when the line already holds `WHIM_QUEUE_MAX` generations (default 50), and SHALL end a generation that waited `WHIM_QUEUE_MAX_WAIT_MS` (default 180000) with a terminal `failure` whose reason says Whim is busy. A generation SHALL NOT spend a daily unit until it gets a slot.

#### Scenario: Slot frees while waiting
- **WHEN** all slots are busy, a generation joins the line at position 1, and a slot frees 40 seconds later
- **THEN** the client receives `queued` events during the wait, then the normal stage events

#### Scenario: Order
- **WHEN** two generations wait and one slot frees
- **THEN** the one that joined first starts

#### Scenario: Line full
- **WHEN** the line already holds `WHIM_QUEUE_MAX` generations
- **THEN** a new generation is refused with `429 server_busy` and no stream is opened

#### Scenario: Waited too long
- **WHEN** a generation has waited `WHIM_QUEUE_MAX_WAIT_MS`
- **THEN** its stream ends with one terminal `failure` and no daily unit was spent

#### Scenario: Client leaves the line
- **WHEN** a waiting client disconnects or cancels, or the server starts draining
- **THEN** the generation leaves the line, holds no slot, spends no daily unit, and everyone behind it moves up

### Requirement: The production caps come from a load test of the production machine type
The server's default generation and synthetic-run concurrency caps, which the standard capacity profile runs with (the profile sets no server limit of its own), SHALL be the highest pair a recorded load test on the standard machine type sustained with p95 CPU under 70 % and no failed runs, and the operator runbook SHALL record the measurement.

#### Scenario: Profile applied
- **WHEN** the standard profile is deployed
- **THEN** the server runs with the load-tested caps and `docs/deploy.md` shows the run that justified them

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

#### Scenario: Silence counts once no cap explains it
- **WHEN** a call gets no output under its price cap and none without it (specs/generation-pipeline "A silent provider is given up on")
- **THEN** the breaker counts one failure

#### Scenario: Slow providers under a price cap do not open it
- **WHEN** four calls under a price cap time out, and separately four calls without one do
- **THEN** the first four leave the breaker closed and the second four open it

### Requirement: The provider breaker opens for a cooldown and says so in the log
The breaker SHALL open when `WHIM_PROVIDER_BREAKER_FAILURES` consecutive upstream failures fall within `WHIM_PROVIDER_BREAKER_WINDOW_MS` of the first, and stay open for `WHIM_PROVIDER_BREAKER_COOLDOWN_MS`, on an injectable clock. Opening SHALL log one `provider breaker open` warning with the count, window, cooldown and last `errorKind` and `status`; closing SHALL log one `provider breaker closed` info line with how long it was open; neither SHALL carry content.

#### Scenario: Four upstream failures open it
- **WHEN** four model calls fail with `503` within three minutes and nothing completes in between
- **THEN** the breaker is open and one `provider breaker open` warning is logged, carrying no prompt, message, device id or model output

#### Scenario: Failures spread beyond the window do not open it
- **WHEN** four upstream failures arrive, the fourth more than `WHIM_PROVIDER_BREAKER_WINDOW_MS` after the first
- **THEN** the breaker stays closed

#### Scenario: A zero threshold disables it
- **WHEN** `WHIM_PROVIDER_BREAKER_FAILURES` is `0` and twenty calls fail upstream
- **THEN** the breaker never opens and no request is refused as `provider_unavailable` at admission

### Requirement: An open provider breaker refuses admission
While the provider breaker is open, `/v1/generate`, `/v1/clarify` and `/v1/rewrite` SHALL refuse at the breaker step with `503`, `error: 'provider_unavailable'`, the provider hint and `Retry-After` set to the seconds left in the cooldown, rounded up, consuming no daily unit, acquiring no slot and making no model or credit call.

#### Scenario: An outage is refused at once
- **WHEN** the breaker is open and a device posts a valid generation
- **THEN** the response is an immediate `503 provider_unavailable` with `Retry-After`, the device's daily count is unchanged, no slot is held and the scripted model client records no call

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

