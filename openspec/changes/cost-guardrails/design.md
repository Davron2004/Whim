## Context

The evidence is the cost study of 2026-12-28: 170 real calls with OpenRouter's own cost, the production ledger, and the code. A new app cost $0.0205 at the median and $0.0235 on average; about 90% of it is the one code-writing call, and 8 of 12 of those went to priority-priced endpoints. Decision #69 set `WHIM_PROVIDER_SORT=throughput`; #76 added the metered queued check.

## Goals / Non-Goals

**Goals:** a day's worst case set by numbers the operator picks; no silent outage when credit runs out; no loss of speed or quality in the apps.

**Non-Goals:** the cheapest possible build. Session pinning, prompt order, thinking effort and example trimming are left alone.

## Decisions

**D1. Two independent readings, each failing open.** `GET /api/v1/credits` answers an ordinary key (checked 2026-12-28). It is looked up beside `GET /api/v1/key`, both cached 60 s and both dropped by any `402`. The $1 floor covers what three builds in flight can spend before the next reading (about $0.18 each with every repair at its output limit). A failed lookup caches nothing and admits, because the daily limits and the provider's `402` still bound spend, while refusing would let one flaky endpoint stop Whim. The readings fail separately, so a healthy key never excuses an empty account or the other way round. *Reusing the last good balance after a failure rejected:* the existing rule for the key is that a stale value never refuses, and one rule for both is easier to reason about. What failing open can hide is a balance that is never readable, so 15 minutes of failures logs its own line and emails the owner.

**D2. The `402` is recognised where it lands.** `PolicyUnavailableError` carries `creditExhausted`; the check stays fail-closed and the routes pick the refusal. The credit-exhausted alert also matches `model call` lines with `errorKind: "credit"`, which every call writes, so it doesn't depend on the path a `402` took.

**D3. Limits by kind of call, in one table.** `CALL_LIMITS` is an exhaustive record keyed by the call's label and applied by the adapter, so no call site can forget it and a new kind of call doesn't compile without deciding. A cut-off answer throws by default: the consumers' existing failure paths then apply, where a flag to check would be one more thing to forget. The safety check and the probe opt out. Plans and rewrites get one more try, because at 10 to 20 times their usual length the model lost its way; a draft that long is more likely just too big.

**D4. Caps as `<input>/<output>` pairs, dropped rather than failed.** The short calls are mostly input, so an output price alone would not bound them. The code cap keeps input at $0.30 because every endpoint up to $1.00 output charges $0.25 or less. When nothing fits, OpenRouter answers `404` before any work; the client resends without the cap and with `sort: price`, so an overshoot is as small as it can be. *A second, higher cap in between rejected:* price order already finds the cheapest. *Applying the low cap to code rejected:* about 100 s of writing instead of 27 s, which the owner hasn't accepted.

**D5. An unchanged repair spends the remaining repairs.** The file is judged once more before the run ends: that costs no model call, and an error that depends on the run rather than the file can still clear. Only repairs of errors count; an unchanged answer to a warnings-only repair must not cost the app its error repairs.

**D6. One pages instance.** It serves 80 requests at once; the second only doubled the worst-case bill.

## Risks / Trade-offs

- A model change can price every provider out of a cap. Calls still work, each with a wasted round trip and a `price cap dropped` line; the runbook says to reset the caps with the model.
- The repair limit assumes `WHIM_REPAIR_REASONING=off`, as in production.
- A busy day can reach 100 builds. That is the point of the limit; the runbook has the launch-day lines.
