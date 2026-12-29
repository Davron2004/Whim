## MODIFIED Requirements

### Requirement: A failed model call is classified and logged with its status and error kind
The server SHALL give every model call that does not complete one closed `errorKind`: `server` (HTTP 5xx), `rate_limit` (429), `network` (transport or stream failure without status), `timeout` (signal aborted with a `TimeoutError` reason), `auth` (401), `credit` (402), `client` (other 4xx), `output_limit` (the answer was cut off at the call's `max_tokens`), `cancelled` (signal aborted otherwise) or `other`. Its `model call` line SHALL carry `errorKind` and the HTTP `status` when there was one, and still no message content.

#### Scenario: A mid-stream 503 frame
- **WHEN** a fake transport streams a few deltas and then a `data: {"error":{"code":503}}` frame
- **THEN** the `model call` line has outcome failed, `errorKind: 'server'` and `status: 503`

#### Scenario: Auth and credit failures carry their status
- **WHEN** the transport answers `401`, and separately `402`
- **THEN** the lines carry `errorKind: 'auth'` with `status: 401` and `errorKind: 'credit'` with `status: 402`

### Requirement: An upstream failure is exactly a server, rate-limit, network or timeout failure
A model call SHALL count as an upstream failure exactly when its `errorKind` is `server`, `rate_limit`, `network` or `timeout`: a client disconnect, the run-wide deadline (`cancelled`), `auth`, `credit`, `client`, `output_limit` and `other` SHALL NOT. One shared function SHALL make this decision for the `model call` line, the pipeline's resend rule, the clarify and rewrite routes and the provider breaker, so they can never disagree.

#### Scenario: A client disconnect is not upstream
- **WHEN** a completion is aborted by its caller's signal with no timeout reason
- **THEN** the line has outcome aborted and `errorKind: 'cancelled'`, and the call is not upstream

#### Scenario: A per-call timeout is upstream
- **WHEN** a completion's signal is an `AbortSignal.timeout` that fires mid-stream
- **THEN** the line carries `errorKind: 'timeout'` and the call is upstream

#### Scenario: Auth and credit failures are not upstream
- **WHEN** a call fails with `401`, and another with `402`
- **THEN** neither is upstream, and a `503` and a `429` both are
