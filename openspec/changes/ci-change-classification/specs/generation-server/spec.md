## MODIFIED Requirements

### Requirement: Blocking server suite in CI
The deterministic server suite (`npm run server:test`) SHALL run the contract round-trip, middleware, metering, admission, content-policy, report, SSE-framing, pipeline-machine, stage, prompt-assembly, wrapper, production-build, and deploy-config tests. It SHALL use no external network and no browser; loopback sockets to a server the suite itself started are permitted. It SHALL include `tsc --noEmit` over `contract/` and `server/`, and SHALL be a blocking CI gate on every change that `ci-change-classification` classifies `code` and on every push to `main`, alongside the `build` + `invariants` gates. It SHALL pass with `OPENROUTER_API_KEY` unset.

A second, **browser-backed** suite SHALL exercise the pipeline end to end against the real static checker, the real bundle build, and the real synthetic run harness, with a scripted model client. It SHALL also cover the production boot self-test and browser-context teardown on a real TCP disconnect. Because it needs Chromium it SHALL run in the full gate, never in the fast gate, and SHALL likewise make no live model call.

#### Scenario: Suite gates CI
- **WHEN** any server/contract test or type-check fails on a PR whose change is classified `code`
- **THEN** CI fails, and the `build` + `invariants` gates still run on that change

#### Scenario: The fast suite launches no browser
- **WHEN** the deterministic server suite runs
- **THEN** no browser is launched, no connection leaves the loopback interface, and the suite completes without the Chromium dependency being present

#### Scenario: The browser-backed suite proves the real path
- **WHEN** the full gate runs the browser-backed suite
- **THEN** an honest corpus-shaped candidate reaches a `result` through the real check, build, and run stages, and a candidate that attempts an escape ends in a containment `failure`
