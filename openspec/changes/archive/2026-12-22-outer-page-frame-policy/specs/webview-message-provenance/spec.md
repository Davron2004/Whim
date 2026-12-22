## MODIFIED Requirements

### Requirement: The outer page measures what a navigated frame can reach
After accepting a token, the outer page SHALL run one exposure probe per page load and send RN a signed `bridge-exposure` report whose outcome is exactly one of `refused`, `navigated` or `timedOut`; the result MUST NOT change any containment verdict.

#### Scenario: The probe frame matches the mini-app frame
- **WHEN** the probe runs
- **THEN** a throwaway iframe with the mini-app frame's sandbox attributes and CSP tries to navigate itself to a `data:` document, which reports what bridge objects it can see and posts a fixed canary straight to the native bridge, and the outer page removes the frame afterwards

#### Scenario: The report is recorded per WebView
- **WHEN** the exposure probe finishes, or does not report within its time limit
- **THEN** RN records `{outcome, visible: {android, ios}, canaryReachedNative, webview}` for that WebView, logs it on the host's diagnostics channel, shows it on the dev probe screen, and hands it to the diagnostics upload (`device-diagnostics`); no verdict's `contained` changes

#### Scenario: A refused navigation is told apart from a timeout
- **WHEN** the platform refuses the probe frame's navigation (as iOS does under the native subframe refusal)
- **THEN** the probe frame's original realm is still alive after the navigation attempt and reports so, and the outcome is `refused`, not `timedOut`

#### Scenario: The shipped page refuses its own probe
- **WHEN** the probe frame tries to navigate on the shipped page, whose frame policy forbids it
- **THEN** the outer page sees its own policy violation and the outcome is `refused`; a `navigated` outcome therefore means the policy is not enforced on that WebView

#### Scenario: The canary is recognized without being parsed
- **WHEN** RN receives the canary string on the bridge
- **THEN** RN recognizes it by exact string equality before the token check, marks `canaryReachedNative` for that WebView, and drops it

#### Scenario: Only the probe frame can report exposure
- **WHEN** the mini-app iframe, or any frame other than the current throwaway probe frame, posts an exposure-shaped message to the outer page
- **THEN** the outer page ignores it and sends no `bridge-exposure` report

#### Scenario: Hosts without a token run no exposure probe
- **WHEN** the runtime page runs in a host that delivers no token
- **THEN** no throwaway frame is created
