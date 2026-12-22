## ADDED Requirements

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
- **THEN** the loader reports an error, no app code runs and nothing paints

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
