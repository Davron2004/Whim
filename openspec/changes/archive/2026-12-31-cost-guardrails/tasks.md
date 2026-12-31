## 1. Credit

- [x] 1.1 Read the account balance at admission, beside the key's limit; refuse under the floor
- [x] 1.2 Log a low balance and an unreadable one; the credit-low alert
- [x] 1.3 A `402` on the safety check, on a free slot and in line, is `budget_exhausted`; the exhausted alert matches any `402`

## 2. Limits

- [x] 2.1 New defaults
- [x] 2.2 Limits, credit amounts and price caps pass from `deploy.env` to Cloud Run
- [x] 2.3 `max_tokens` on every call; a cut-off answer is a failed call in every consumer

## 3. Price and repairs

- [x] 3.1 Two price caps, dropped with a warning when no provider fits
- [x] 3.2 Providers proven under both caps with `data_collection: 'deny'` by real calls
- [x] 3.3 No further repair after an unchanged file

- [x] 3.4 Whatever the providers under a cap answer, the cap fails no request and opens no breaker
- [x] 3.5 The temporary `402` is waited out and is not exhausted credit; a spent key limit's `403` is

## 4. Deploy and record

- [x] 4.1 The pages service at one instance
- [x] 4.2 Runbook, decisions #93 and #94, capability index
- [x] 4.3 Full gate, then deploy; confirm Cloud Monitoring accepts the new alert policy (2026-12-30)
