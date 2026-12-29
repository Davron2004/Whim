## MODIFIED Requirements

### Requirement: A failed model call is classified and logged with its status and error kind
The server SHALL give every model call that does not complete one closed `errorKind`: `server` (HTTP 5xx), `rate_limit` (429), `network` (transport or stream failure without status), `timeout` (signal aborted with a `TimeoutError` reason), `auth` (401), `credit` (a 402, or a 403 whose `error.metadata.limit_source` is `openrouter_key_limit`, `openrouter_guardrail_budget` or `openrouter_workspace_budget`), `in_flight_budget` (a 402 whose `limit_source` is `openrouter_in_flight_budget`), `client` (other 4xx), `output_limit` (the answer was cut off at the call's `max_tokens`), `cancelled` (signal aborted otherwise) or `other`. Its `model call` line SHALL carry `errorKind` and the HTTP `status` when there was one, and still no message content.

#### Scenario: A mid-stream 503 frame
- **WHEN** a fake transport streams a few deltas and then a `data: {"error":{"code":503}}` frame
- **THEN** the `model call` line has outcome failed, `errorKind: 'server'` and `status: 503`

#### Scenario: Auth and credit failures carry their status
- **WHEN** the transport answers `401`, and separately `402`
- **THEN** the lines carry `errorKind: 'auth'` with `status: 401` and `errorKind: 'credit'` with `status: 402`

#### Scenario: A spent key limit is credit, a full in-flight budget is not
- **WHEN** the transport answers `403` naming `openrouter_key_limit`, `403` naming no limit, and `402` naming `openrouter_in_flight_budget`
- **THEN** the lines carry `errorKind: 'credit'` with `status: 403`, `errorKind: 'client'` with `status: 403`, and `errorKind: 'in_flight_budget'` with `status: 402`

### Requirement: An upstream failure is exactly a server, rate-limit, network or timeout failure
A model call SHALL count as an upstream failure exactly when its `errorKind` is `server`, `rate_limit`, `network` or `timeout`: a client disconnect, the run-wide deadline (`cancelled`), `auth`, `credit`, `in_flight_budget`, `client`, `output_limit` and `other` SHALL NOT. One shared function SHALL make this decision for the `model call` line, the pipeline's resend rule, the clarify and rewrite routes and the provider breaker, so they can never disagree.

#### Scenario: A client disconnect is not upstream
- **WHEN** a completion is aborted by its caller's signal with no timeout reason
- **THEN** the line has outcome aborted and `errorKind: 'cancelled'`, and the call is not upstream

#### Scenario: A per-call timeout is upstream
- **WHEN** a completion's signal is an `AbortSignal.timeout` that fires mid-stream
- **THEN** the line carries `errorKind: 'timeout'` and the call is upstream

#### Scenario: Auth and credit failures are not upstream
- **WHEN** a call fails with `401`, and another with `402`
- **THEN** neither is upstream, and a `503` and a `429` both are

### Requirement: Clarify endpoint
`POST /v1/clarify` SHALL validate its body as `ClarifyRequest` (`400` + an `ApiError` body on failure) and respond with a `ClarifyResponse` JSON body carrying at most three questions, each with its answer options. It SHALL be unary — no SSE, no stream, no terminal-event semantics — and SHALL sit behind the same device-identity middleware as every other `/v1` route.

Returning zero questions SHALL be a first-class successful answer, not an error and not a degraded mode: a prompt that needs nothing clarified is the common case. When the endpoint is model-backed its usage SHALL be credited to the calling device through the same `UsageStore` as generation and rewrite. The stub selector SHALL make it deterministic, so the device flow can be exercised without spending tokens.

No `clarify` member SHALL be added to the `GenerationEvent` stage vocabulary, and the endpoint SHALL hold no per-device state between calls — the device carries the answers forward by value.

When the clarify model call finds the operator's credit exhausted (`errorKind: 'credit'`: a `402`, or a `403` naming a spent key limit or budget), the server SHALL answer `503` with `error: 'budget_exhausted'` instead of a generic model-failure response, and SHALL invalidate the operator-credit cache (specs/server-admission-control "The server refuses admission when the operator's provider credit is exhausted") so the next request refuses up front. A temporary `402` (the provider account's in-flight budget is full, `errorKind: 'in_flight_budget'`) SHALL instead be waited out for up to 20 seconds (specs/generation-pipeline "A temporary refusal is waited out"), and after that SHALL yield `429` with `error: 'server_busy'` and no `Retry-After`, record `server_busy` on the ledger row, and leave the credit cache alone.

An upstream failure of the clarify model call ("An upstream failure is exactly a server, rate-limit, network or timeout failure"), the server's own per-call timeout included, SHALL yield `503` with `error: 'provider_unavailable'` and no `Retry-After` instead of a generic model-failure response, and the ledger row SHALL record `provider_unavailable`.

#### Scenario: Questions come back bounded
- **WHEN** a valid `ClarifyRequest` is posted with a device header
- **THEN** the response validates as `ClarifyResponse` and carries at most three questions

#### Scenario: Nothing to ask is a success
- **WHEN** the configured clarifier has nothing to ask about a prompt
- **THEN** the response is `200` with an empty `questions` list, not an error status

#### Scenario: Invalid body is rejected structurally
- **WHEN** the posted body fails `ClarifyRequest` validation
- **THEN** the server responds `400` with an `ApiError` JSON body

#### Scenario: The stub is deterministic
- **WHEN** the dev server is started with the stub selector set and the same prompt is posted twice
- **THEN** both responses are identical and no model call is made

#### Scenario: Exhausted provider credit is a distinct refusal
- **WHEN** the model client raises a `402` during a clarify call
- **THEN** the response is `503` with `error: 'budget_exhausted'`, and a following clarify request from any device is refused before any model call

#### Scenario: An upstream clarify failure is a provider-unavailable refusal
- **WHEN** the model client raises a `503` stream error during a clarify call
- **THEN** the response is `503` with `error: 'provider_unavailable'` and the provider hint, not `502 model_failure`

#### Scenario: A full in-flight budget is not exhausted credit
- **WHEN** the clarify call keeps being answered with the temporary `402` for longer than it may wait
- **THEN** the response is `429` with `error: 'server_busy'` and the hint to try again in a few minutes, and the next request is admitted on the cached credit reading

### Requirement: Rewrite endpoint over the real rewrite model
`POST /v1/rewrite` SHALL validate `RewriteRequest` and respond with a `RewriteResponse` JSON body whose
`rewrittenPrompt` is produced by a real call to the configured **rewrite model** through the injectable
model client — a small, fast model distinct from the engineer model, its id a caller parameter read from
the environment. The rewrite SHALL turn a casual prompt into a detailed one in the user's own terms; SDK or
engineering internals SHALL NOT appear in the returned text. Its token usage SHALL be credited to the
calling device through the same `UsageStore` as generation. A model failure that is not upstream SHALL yield a `502` with an
`ApiError` body — the endpoint SHALL NOT return the original prompt disguised as a rewrite. The endpoint
stays unary: no SSE, and no `rewrite` member is added to the `GenerationEvent` stage vocabulary.

When the request carries `clarifications`, the rewrite SHALL reflect those answers. The response MAY carry
`plan` rows — the labelled breakdown the device renders as its approval gate — and a response with no rows
SHALL remain conforming, because the device falls back to rendering `rewrittenPrompt` as a single row.

When the rewrite model call finds the operator's credit exhausted (`errorKind: 'credit'`: a `402`, or a `403` naming a spent key limit or budget), the server SHALL answer `503` with `error: 'budget_exhausted'` in place of the generic `502`, and SHALL invalidate the operator-credit cache (specs/server-admission-control "The server refuses admission when the operator's provider credit is exhausted") so the next request refuses up front. A temporary `402` (the provider account's in-flight budget is full, `errorKind: 'in_flight_budget'`) SHALL instead be waited out for up to 20 seconds (specs/generation-pipeline "A temporary refusal is waited out"), and after that SHALL yield `429` with `error: 'server_busy'` and no `Retry-After`, record `server_busy` on the ledger row, and leave the credit cache alone.

An upstream failure of the rewrite model call that remains after the endpoint's existing retries ("An upstream failure is exactly a server, rate-limit, network or timeout failure"), the server's own per-call timeout included, SHALL yield `503` with `error: 'provider_unavailable'` and no `Retry-After` in place of the generic `502`, and the ledger row SHALL record `provider_unavailable`.

#### Scenario: Rewrite calls the configured small model
- **WHEN** a valid `RewriteRequest` is posted with a device header against a scripted model client
- **THEN** the response validates as `RewriteResponse`, the outgoing request carries the configured rewrite
  model id verbatim, and the engineer model is never invoked

#### Scenario: Rewrite is metered
- **WHEN** a device rewrites a prompt and then reads back its usage
- **THEN** the rewrite call's tokens are included in the device's totals

#### Scenario: A rewrite model failure is honest
- **WHEN** the model client raises an auth failure (`401`) during a rewrite
- **THEN** the response is `502` with an `ApiError` body, and no `RewriteResponse` containing the unmodified
  input prompt is returned

#### Scenario: Clarify answers reach the rewrite
- **WHEN** a `RewriteRequest` carrying clarification answers is posted against a scripted model client
- **THEN** the answers appear in the outgoing model request, and the response validates as `RewriteResponse`

#### Scenario: Exhausted provider credit is a distinct refusal
- **WHEN** the model client raises a `402` during a rewrite call
- **THEN** the response is `503` with `error: 'budget_exhausted'`, not `502`, and a following rewrite request from any device is refused before any model call

#### Scenario: An upstream rewrite failure is a provider-unavailable refusal
- **WHEN** every rewrite attempt fails with a transport (network) failure
- **THEN** the response is `503` with `error: 'provider_unavailable'`, not `502`, and no `RewriteResponse` is returned

#### Scenario: A full in-flight budget clears while the rewrite waits
- **WHEN** the rewrite call is answered with the temporary `402` and `Retry-After: 6`, and then normally
- **THEN** the call goes out again after 6 seconds and the response is the rewrite

### Requirement: OpenRouter client wrapper
The server SHALL include a model-agnostic OpenRouter client (OpenAI-compatible chat-completions over SSE):
the model id is always a caller parameter (never embedded — #42 strong-first/downgrade-by-eval), responses
stream as an async iterable of text deltas, the final usage chunk is captured as a contract `Usage`, and
auth/rate-limit/network failures normalize to typed errors. The wrapper SHALL accept an optional
`AbortSignal` forwarded to the injected transport, so a caller can abort a live completion mid-stream, and
SHALL capture the generation `id` from the first SSE chunk and expose it on the stream result — the handle
for post-abort usage reconciliation against OpenRouter's generation-stats endpoint. The transport (`fetch`)
SHALL be injectable; tests run against a fake transport replaying recorded SSE frames.

The wrapper SHALL send the caller's reasoning setting explicitly: `off` as `reasoning: { enabled: false }`,
`on` as `reasoning: { enabled: true }`, `low`, `medium` or `high` as `reasoning: { effort: <level> }`, and it
SHALL omit the `reasoning` field only for `default`. When the operator sets `WHIM_PROVIDER_SORT` to `price`,
`throughput` or `latency`, every request SHALL carry `provider.sort` with that
value beside `provider.data_collection: 'deny'`, which every request carries; when it is unset no `sort` SHALL be
sent, and any other value SHALL fail configuration loading. The exception is a request sent without its price
cap because the cap may be why the call failed (specs/generation-pipeline "Provider prices are capped per kind
of call, and a cap never fails a request"): it SHALL carry `sort: 'price'` whatever the operator set, unset
included, except a short call's separate second attempt, which keeps the operator's sort.

Every completion SHALL emit exactly one structured `model call` log line when its stream settles —
completed, failed or aborted — carrying the call's role, the model id, the upstream provider when the stream
reports one, the time to the first delta, the total duration, the prompt and completion token counts, the
reasoning and cached token counts when the usage reports them, the generation id, and the outcome. The line
SHALL carry no message content.

The wrapper SHALL be reached by the pipeline only through the model-client interface it adapts, so no
pipeline stage depends on the provider directly. `OPENROUTER_API_KEY` is read from the environment only
(gitignored `.env`); the deterministic suites SHALL NOT require it and SHALL make no live network call.

#### Scenario: Streaming completion against a fake transport
- **WHEN** the wrapper runs a streaming completion against recorded SSE frames
- **THEN** deltas arrive in order, the captured usage validates as `Usage`, and the requested model id
  appears verbatim in the outgoing request

#### Scenario: Failures are typed
- **WHEN** the fake transport replays a 401 and a 429
- **THEN** the wrapper raises distinct typed errors (auth vs rate-limit), not generic throws

#### Scenario: Abort reaches the transport and the generation id is captured
- **WHEN** a streaming completion runs against a fake transport and the caller aborts mid-stream
- **THEN** the abort signal is observed by the transport (the fetch request-init carries it and iteration
  stops promptly), and the generation `id` parsed from the first chunk is available on the stream result

#### Scenario: The provider is reachable only behind the model-client seam
- **WHEN** the pipeline sources are inspected for imports of the OpenRouter wrapper
- **THEN** only the adapter module imports it, and every stage depends on the model-client interface instead

#### Scenario: The reasoning setting is explicit on the wire
- **WHEN** the wrapper runs completions with the settings `off`, `on`, `low` and `default` against a fake
  transport
- **THEN** the request bodies carry `reasoning: { enabled: false }`, `reasoning: { enabled: true }`,
  `reasoning: { effort: 'low' }`, and no `reasoning` field, respectively

#### Scenario: The provider preference follows the operator setting
- **WHEN** `WHIM_PROVIDER_SORT` is `throughput`
- **THEN** every request body carries `provider.sort: 'throughput'`, and with the variable unset no request
  body carries a `sort`

#### Scenario: One timing line per call, whatever its outcome
- **WHEN** one completion streams recorded frames that report an upstream provider and reasoning tokens,
  and a second completion is aborted mid-stream
- **THEN** exactly one `model call` line is logged per completion: the first with its role, model,
  provider, time to first delta, duration, reasoning token count, generation id and a completed outcome,
  the second with an aborted outcome, and no message text from either request or reply appears in the log

#### Scenario: The resend without a price cap is cheapest first
- **WHEN** no provider under the price cap answers a call, with `WHIM_PROVIDER_SORT` at `throughput` and separately unset
- **THEN** the call's second request carries `provider.sort: 'price'`, no `max_price` and `data_collection: 'deny'` both times
