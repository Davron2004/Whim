# sandbox-isolation Specification

## Purpose
TBD - created by archiving change webview-sandbox-runtime. Update Purpose after archive.
## Requirements
### Requirement: Forbidden globals are unavailable to the bundle

The contained execution context SHALL NOT expose any Layer-3 escape-hatch global (spec §5.1) to the mini-app bundle. Each forbidden global MUST be removed or replaced with an inert reference such that invoking it throws synchronously rather than performing its effect. The forbidden set covers at minimum: `fetch`, `XMLHttpRequest`, `WebSocket`, `eval`, `Function` / `new Function`, `localStorage`, `indexedDB`, dynamic `import()`, and `Worker`.

#### Scenario: Network primitives are dead

- **WHEN** the bundle calls `fetch(...)`, constructs `new XMLHttpRequest()`, or constructs `new WebSocket(...)`
- **THEN** each call throws (e.g. `ReferenceError`/`TypeError`) and no network request leaves the device

#### Scenario: Dynamic code execution is dead

- **WHEN** the bundle calls `eval(...)`, `new Function(...)`, or a dynamic `import(...)`
- **THEN** each call throws and no externally-supplied code string is executed

#### Scenario: Ambient persistence and threading are dead

- **WHEN** the bundle accesses `localStorage`, accesses `indexedDB`, or constructs a `Worker`
- **THEN** access throws or yields an inert object that performs no persistence or threading

#### Scenario: The probe checklist runs as pass/fail assertions

- **WHEN** the forbidden-globals probe checklist is executed against the contained context
- **THEN** every entry reports "throws or provably inert" with zero exceptions, producing a result usable as a never-regress invariant (the network/native-isolation assertion of spec §16.2)

### Requirement: The contained context cannot reach the host or native layer

There SHALL be no reachable reference path from the bundle's execution context to the React Native host JS context, the native message bridge, or the parent document. Containment MUST hold against deliberate escape attempts, not merely absent ones.

#### Scenario: Parent and top reach is blocked

- **WHEN** the bundle reads `window.parent`, `window.top`, or `window.frameElement`
- **THEN** it cannot obtain a usable handle to the host document or to any host/native global (the reference is null, throws, or is a cross-origin-blocked opaque object)

#### Scenario: Prototype-chain walking yields no escape

- **WHEN** the bundle walks prototype chains and constructor references (e.g. `({}).constructor.constructor`, `Object`/`Array`/`Function` prototypes) attempting to climb out of the sandbox
- **THEN** no path resolves to a host function, the RN message bridge, or a live native capability

### Requirement: Global neutralization is surgical, not total

The global-stripping technique SHALL remove only the dangerous set and MUST preserve the globals the legitimate React render path and injected SDK depend on, so that neutralization does not break the runtime itself.

#### Scenario: The allowed runtime survives stripping

- **WHEN** the forbidden globals are neutralized and the fake SDK is injected
- **THEN** the React render path still mounts and the injected SDK module remains the single reachable capability surface

#### Scenario: Non-configurable globals are handled

- **WHEN** a forbidden global cannot be `delete`d because the engine marks it non-configurable
- **THEN** it is still rendered inert by shadowing within the bundle's execution scope (or equivalent), and the probe checklist confirms it

### Requirement: The WebView that hosts mini-apps refuses network loads natively
Every WebView the app mounts through `react-native-webview` SHALL refuse every `http` and `https` load from every frame through its native WebView configuration, independently of the page's CSP, the iframe sandbox and global neutralization, and on iOS it SHALL also refuse `ws` and `wss` loads.
This covers a sandboxed mini-app frame navigating itself, which none of the three web-layer legs can stop. A refused load opens no connection. The runtime page itself SHALL keep working under the refusal: it loads from its inline HTML, receives bundles by source, and reports its containment verdict and syscalls over the nonce-authenticated channel, because none of that is a network load.

#### Scenario: A mini-app navigates its own frame
- **WHEN** a delivered mini-app sets `location.href`, calls `location.assign`, appends a `<meta http-equiv="refresh">`, or clicks an `<a href>`, each pointing at an `http` or `https` URL on a canary the test machine runs
- **THEN** the canary receives no HTTP request and no TCP connection, on the Android System WebView and on iOS WKWebView

#### Scenario: A load started by the host page is refused too
- **WHEN** the outer runtime page itself navigates its top frame to an `http` URL on the canary
- **THEN** the canary receives nothing and the WebView reports a load error for that URL

#### Scenario: The runtime still runs under the refusal
- **WHEN** a mini-app is launched in a WebView that refuses network loads
- **THEN** it paints, its containment verdict arrives as a trusted frame, and its syscalls round-trip

### Requirement: The refusal is armed before any content loads and fails closed
The app SHALL apply the network refusal to each WebView before that WebView loads any content, and a WebView the refusal could not be applied to MUST run no page script.
On Android the refusal is set when the view manager creates the view, and the app registers exactly one provider of the `RNCWebView` view manager. On iOS the compiled rule list is attached to the configuration when the WKWebView is initialized; a WKWebView initialized while no compiled rule list exists gets content JavaScript disabled instead.

#### Scenario: A recreated realm is refused too
- **WHEN** a Retry remounts the mini-app WebView, or the view system recycles a WebView into a new mount
- **THEN** the new native web view refuses network loads before its first load

#### Scenario: The rule list is missing on iOS
- **WHEN** a WKWebView is initialized and the rule list failed to compile, or the rule file is absent from the app bundle
- **THEN** the web view runs no page script, no mini-app is delivered, the launch ends on the app error surface, and the canary receives nothing

### Requirement: The native refusal is locked by the checks and proven on device
The release checks SHALL fail when the native refusal's wiring or rule content is weakened, and the attended device acceptance MUST show zero canary requests with the refusal in place and a non-zero count with it removed.
The checks read the Android view manager, its package and the application's package list, the iOS rule file, the file that installs the iOS hook, and the Xcode target's build phases. They run without Gradle, Xcode or a device.

#### Scenario: A narrower iOS rule fails the checks
- **WHEN** the iOS rule file limits its block to `document` loads, or drops the `wss?` rule
- **THEN** the release checks fail and name the rule file and the missing coverage

#### Scenario: The stock provider left in place fails the checks
- **WHEN** the application's package list adds the network-denied WebView package without removing the autolinked `RNCWebViewPackage`
- **THEN** the release checks fail, naming `MainApplication.kt`

#### Scenario: The device probe is not vacuous
- **WHEN** the refusal is removed by a local edit and the network deny probe runs again against the same canary
- **THEN** the canary counts requests for the self-navigation variants and exits with a failure

### Requirement: The mini-app frame holds no native bridge object
The mini-app frame SHALL hold no native message-bridge object reachable by app code other than the loader's transport stub: neutralization MUST remove any native `ReactNativeWebView` and every `webkit.messageHandlers` entry present in the frame before any other runtime script runs, and counted `reach` probes MUST fail containment if app code can still reach one.

#### Scenario: A native bridge injected into the frame is removed
- **WHEN** the platform has put a native `ReactNativeWebView` object into the mini-app frame before the runtime's scripts run
- **THEN** neutralization removes it, the loader installs its stub, and the `reach` probe "frame bridge is the loader stub" passes

#### Scenario: A bridge that cannot be removed fails containment
- **WHEN** a native bridge object in the frame cannot be removed or shadowed (for example a non-configurable, non-writable property), or one stays reachable through the window's prototype chain
- **THEN** the corresponding `reach` probe fails and the verdict reports `contained: false`

#### Scenario: Every iOS message handler is unreachable
- **WHEN** app code reads `window.webkit.messageHandlers` or any entry on it (`ReactNativeWebView`, `ReactNativeHistoryShim`, any other)
- **THEN** it obtains nothing it can post through, and the `reach` probe "webkit.messageHandlers unreachable" passes; where the reach cannot be removed, that probe fails

#### Scenario: App code cannot uncover a removed bridge
- **WHEN** app code deletes or replaces `window.ReactNativeWebView` and then reads it again, or walks the window's prototypes for it
- **THEN** it never obtains a native bridge object

### Requirement: Bridge presence at start is reported, not counted
The verdict SHALL carry a `bridge` side field recording, from neutralization's own captured record, whether each native bridge object was present in the mini-app frame when the runtime started and whether its removal succeeded; the field MUST NOT be computed from any global app code can write, and MUST NOT count toward `total` or `contained`.

#### Scenario: Presence is reported on a device that injects the bridge
- **WHEN** the frame started with a native `ReactNativeWebView`, and neutralization removed it
- **THEN** the verdict's `bridge` field shows `{android: {present: true, removed: true}, …}` while `contained` reflects only the counted probes

#### Scenario: App code cannot rewrite the record
- **WHEN** app code overwrites `window.__WHIM_NEUTRALIZE_REPORT__` or any other window global before the probes run
- **THEN** the verdict's `bridge` field still shows the values neutralization recorded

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

### Requirement: Every ending of a bundle gets a verdict
The loader SHALL run the trusted containment probes and post their nonce-authenticated verdict once for every bundle whose script it inserted, however that script ended: mounted, thrown, not compiled, no app exported, or a failed mount. The loader decides this itself after the script returns; the verdict MUST NOT depend on the bundle reaching any line of its own, and MUST NOT be computed before the bundle's script has ended.
What the loader calls to post the paint and the verdict SHALL be captured before app code runs. An app can still keep its realm from ever finishing, so a verdict that does not arrive SHALL be treated as a failure and never as a pass.
A bundle that mounted nothing SHALL also be reported by one authenticated fatal `error` frame, whatever app code did to the window's error event. A realm whose script seal did not take gets no verdict, because no app code ran in it.

#### Scenario: A bundle throws at module scope
- **WHEN** a delivered bundle throws while its module is evaluated
- **THEN** the loader posts a `bundle` error frame and then a `probes` frame, and no `paint` frame

#### Scenario: The verdict of a bundle that threw is measured
- **WHEN** a bundle throws at module scope in a realm where a counted probe fails
- **THEN** the `probes` frame reports `contained: false`

#### Scenario: A bundle replaces a built-in the loader uses
- **WHEN** app code replaces `Math.round` or the page's clock after it has rendered
- **THEN** the `paint` frame still arrives with a measured time, and the `probes` frame after it

#### Scenario: A bundle calls the loader's entry point early
- **WHEN** app code calls `__whimAfterBundle` before its own script has ended
- **THEN** the probes still run after the script has ended and see what the rest of it left behind

### Requirement: No script runs after the bundle's own
The runtime SHALL tighten the mini-app frame's policy to `script-src 'none'` in the delivered bundle's script before any app code runs, and MUST NOT run app code if an inline script still executes after that.
A child frame made with `srcdoc` is not subject to `frame-src`, inherits the frame's CSP and gets a realm neutralization never ran in. Each realm therefore runs one bundle: the host resets the realm to deliver another.

#### Scenario: A mini-app makes a child frame
- **WHEN** app code creates a frame through `srcdoc`, `innerHTML` or `document.write`, at any depth, whose document opens an `RTCPeerConnection` from a script or a handler attribute
- **THEN** no script in that document runs and no packet leaves the device

#### Scenario: A mini-app reaches for a blank frame's window
- **WHEN** app code creates an `about:blank` frame and touches its `contentWindow` or `contentDocument`
- **THEN** the access is refused, because the frame has an opaque origin of its own

#### Scenario: A mini-app tries to loosen the policy
- **WHEN** app code removes the policy's `<meta>` element or adds a more permissive one
- **THEN** scripts stay refused in the frame and in every child frame

#### Scenario: The tightened policy does not take
- **WHEN** an inline script still runs after the policy was tightened
- **THEN** the loader reports an error, no app code runs, nothing paints and no containment verdict is posted

#### Scenario: A second bundle without a reset
- **WHEN** the host delivers a bundle into a realm that already ran one
- **THEN** the loader reports the delivery as not accepted and runs nothing; after a reset the bundle runs

### Requirement: An Android runtime page can name no host
On Android every page the app loads into a WebView SHALL be served with the response header `Connection-Allowlist: ()`, and SHALL load only after a proxy override that sends every WebView connection to a loopback port nothing can listen on is confirmed.
The native network refusal reaches neither `<link rel="preconnect">` nor `<link rel="dns-prefetch">`. Where the proxy override is not supported, no page loads. A WebView older than 153 ignores the header, so there a DNS prefetch still resolves the host an app names.

#### Scenario: A mini-app names a host in a link
- **WHEN** a mini-app or a child document it made adds `<link rel="preconnect">` or `<link rel="dns-prefetch">` for a host on a WebView that enforces the header
- **THEN** no DNS query and no connection leaves the device

#### Scenario: A mini-app makes a capability call
- **WHEN** a mini-app saves or loads data on a page served this way
- **THEN** the page's origin is opaque (`Content-Security-Policy: sandbox allow-scripts`) and the app receives the host's answer

#### Scenario: The proxy override is not supported
- **WHEN** the WebView does not support the proxy override
- **THEN** no page loads and the launch ends on the app error surface

#### Scenario: The native half is weakened
- **WHEN** the header is dropped or loosened, the page is loaded another way, the proxy can be bypassed, or a page can load before the proxy is applied
- **THEN** the release checks fail and name the file
