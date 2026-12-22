## ADDED Requirements

### Requirement: The outer page refuses every navigation of the mini-app frame
The outer runtime page SHALL carry its own CSP with `frame-src 'none'` and `child-src 'none'`, so a mini-app frame cannot navigate itself to a `data:`, `blob:` or network document. The frame's own CSP governs only its children; its self-navigation is checked against the page that embeds it. A document reached that way is a fresh realm that neutralization never ran in, where WebRTC works, and neither the CSP's `connect-src` nor the native network refusal covers WebRTC.

#### Scenario: A mini-app navigates to a data: or blob: document
- **WHEN** a mini-app sets `location.href`, clicks an `<a href>`, or appends a `<meta http-equiv="refresh">` pointing at a `data:` or `blob:` document that opens an `RTCPeerConnection`
- **THEN** the document never runs and no packet leaves the device

#### Scenario: The mini-app frame still loads
- **WHEN** the outer page creates the `about:srcdoc` mini-app frame under this policy
- **THEN** the app paints and reports `contained: true`

#### Scenario: The policy is weakened
- **WHEN** the outer page's CSP is missing or permits a `data:` or `blob:` frame
- **THEN** the isolation suite and the frame-policy suite fail

## MODIFIED Requirements

### Requirement: iOS refuses sub-frame navigations to anything but the frame's own document
On iOS, native code SHALL refuse every navigation whose target frame is not the main frame unless its URL is `about:srcdoc` or `about:blank`, so a mini-app frame cannot replace itself with a `data:`, `blob:` or `javascript:` document that neutralization never ran in. The main frame's navigations and sub-resource loads (including `data:` images under the CSP's `img-src`) MUST be unaffected, and a static check MUST fail the gate if the refusal or its allowlist is removed.

#### Scenario: A mini-app frame cannot navigate itself to data:
- **WHEN** app code in the mini-app frame on iOS sets its own location to a `data:` URL
- **THEN** the navigation is refused natively and the frame keeps its original realm

#### Scenario: The mini-app frame itself still loads
- **WHEN** the runtime page creates the `about:srcdoc` mini-app frame on iOS under the refusal
- **THEN** the frame loads, the app paints, and `data:` images still render

#### Scenario: Android relies on the outer page
- **WHEN** the same navigation happens on Android
- **THEN** no native refusal applies (Android does not reliably report sub-frame navigations); the outer page's frame policy refuses it, and the token check keeps a navigated document's posts harmless where a WebView does not enforce that policy
