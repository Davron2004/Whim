# sandbox-rendering Specification

## Purpose
TBD - created by archiving change webview-sandbox-runtime. Update Purpose after archive.
## Requirements
### Requirement: An SDK-targeting bundle renders UI inside the WebView

A hand-written bundle that imports only the injected SDK SHALL render its UI inside the contained WebView context via the React-to-DOM path (hypothesis R1). The bundle MUST NOT need to know it is inside an iframe, a WebView, or any particular host.

#### Scenario: Button renders from the injected SDK

- **WHEN** the ~20-line hand-written bundle imports `{ Button }` from the injected fake SDK and returns it as its UI
- **THEN** a button is visibly painted inside the WebView

#### Scenario: The SDK is the only import surface

- **WHEN** the bundle attempts to import or reference any module other than the injected SDK
- **THEN** nothing else resolves — there is no ambient module system and no reachable host module

### Requirement: User events round-trip from the bundle to the RN host

A user interaction inside the contained bundle SHALL be deliverable to the React Native host via the one-way, string-only message channel (`window.ReactNativeWebView.postMessage` → host `onMessage`, per spec §5.6 transport).

#### Scenario: A tap reaches the host

- **WHEN** the user taps the rendered button
- **THEN** the bundle posts a string message that the RN host's `onMessage` handler receives and can act on

#### Scenario: The transport is string-only and one-way per pipe

- **WHEN** the bundle sends a message to the host
- **THEN** the payload crosses as a string (JSON), confirming the transport contract that later carries the syscall RPC envelope unchanged

### Requirement: Mount-to-first-paint feels instant for a trivial app

For a trivial app, the elapsed time from bundle injection to first paint SHALL be fast enough to feel instant, with a rough ceiling of ~150 ms, and the measured number MUST be recorded in the spike artifact.

#### Scenario: A trivial app paints quickly on the target

- **WHEN** the hand-written bundle is injected into the contained context on the target Android emulator or device
- **THEN** first paint occurs within roughly 150 ms (eyeballed) and the observed timing is written into the decisions log / DEVLOG

### Requirement: Number inputs render without stray native focus artifacts
The SDK `NumberInput` SHALL render without leaking native browser chrome — no spin-button glyph and no stray focus-indicator dot — when focused inside the WebView. The corrected behavior MUST be achieved purely in the SDK render layer (style reset), never by widening the sandbox or CSP.

#### Scenario: Focusing a NumberInput
- **WHEN** the user focuses a `NumberInput` field in a mini-app
- **THEN** no stray dot or native spin-button artifact appears adjacent to the field
- **AND** the field remains usable for numeric entry

### Requirement: The realm reports a post-paint render failure as fatal
The runtime SHALL mount the mini-app inside a runtime-owned error boundary and, when it catches a render error, SHALL post a nonce-authenticated error frame with `where: 'render'`; generated code SHALL NOT be able to suppress it.

#### Scenario: Render throws after paint
- **WHEN** a component throws during a re-render after the first paint
- **THEN** the realm posts one trusted `render` error frame

### Requirement: Screen content clears the host's bottom chrome
The runtime SHALL keep the host-supplied bottom inset free at the end of whatever a mini-app renders, so its last element can scroll fully above the host's overlay: the SDK's `Screen` and `Modal` add it to their own bottom padding, and the runtime root keeps it for content outside a `Screen`, never both. A `Modal` SHALL scroll to its last element, never cut it off. Generated code SHALL NOT receive the inset value.

#### Scenario: Long screen
- **WHEN** a mini-app's `Screen` content is scrolled to its end
- **THEN** its last element sits entirely above the orb's footprint

#### Scenario: Long list without a Screen
- **WHEN** a mini-app's screen renders a long list with no `Screen` around it, or beside one, and it is scrolled to its end
- **THEN** the last row sits entirely above the orb's footprint

#### Scenario: Long list in a Modal
- **WHEN** a `Modal` holds a list taller than the sheet and is scrolled to its end
- **THEN** the last row is whole and sits above the orb's footprint

#### Scenario: Short screen
- **WHEN** a `Screen`'s content is shorter than the phone
- **THEN** the page does not scroll

#### Scenario: No inset supplied
- **WHEN** the host supplies no inset
- **THEN** `Screen` pads exactly as before

### Requirement: A drag moves the app, never the page around it
The mini-app's own page, or an open `Modal`'s content, SHALL be the only thing an unzoomed drag scrolls, on both platforms: the host's WebView SHALL NOT bounce or stretch past its page, and, where the engine supports `overscroll-behavior` (every supported Android WebView; iOS from 16), the mini-app's page SHALL keep a drag that starts past its own edge, and an open `Modal`'s content a drag past its own. While a `Modal` is open, the page under it SHALL stay where it was scrolled, wherever on the scrim or the sheet a drag begins, whether or not the sheet has anything to scroll, and zoomed in or not. While the page around the app can itself be panned (the person zoomed in, or iOS's keyboard covers its end), a drag past either edge, or on an open `Modal` where there is nothing to scroll, SHALL go on to that page. iOS hands a drag on from the app's page only: there, a drag on the content of a `Modal` that scrolls SHALL scroll it to its own end and no further, and the page pans from outside that content (the scrim, and sideways anywhere).

#### Scenario: An app that fits the phone
- **WHEN** a person drags up or down in an app shorter than the screen
- **THEN** nothing moves

#### Scenario: A drag that turns back
- **WHEN** the engine supports `overscroll-behavior` and a person at the top of a tall app drags down and then, without lifting, up
- **THEN** the app scrolls as soon as the finger turns

#### Scenario: A sheet over a tall app
- **WHEN** a person drags on the scrim of an open `Modal`, or on a sheet with nothing to scroll, and then closes it
- **THEN** the app under it has not moved, and scrolls again from there

#### Scenario: Zoomed in under a sheet
- **WHEN** a person zooms in while a `Modal` is open and keeps dragging up, then down (on iOS, one with nothing to scroll)
- **THEN** they reach the end and then the top of the page, and the app under the sheet has not scrolled

#### Scenario: Zoomed in
- **WHEN** a person zooms a tall app and keeps dragging up, then down
- **THEN** they reach the whole of its end, then the whole of its top

#### Scenario: Under the keyboard
- **WHEN** iOS's keyboard is up and a person drags a tall app to its end
- **THEN** its last element shows above the keyboard

#### Scenario: An open sheet on Android
- **WHEN** a person drags a `Modal` taller than the phone to its end, zoomed in
- **THEN** its last element can be brought into view

#### Scenario: An open sheet on iOS
- **WHEN** a person has dragged a `Modal` taller than the phone to its end, zoomed in or with the keyboard up, and drags up on its content again
- **THEN** nothing moves, and its last element comes into view once the keyboard is closed or the person zooms out

### Requirement: A focused mini-app input stays visible
The runtime SHALL scroll a focused editable element into view when it gains focus and when the viewport resizes while it has focus.

#### Scenario: Input near the bottom
- **WHEN** a user taps a text field near the bottom of a mini-app and the keyboard opens
- **THEN** the field is visible above the keyboard

### Requirement: The runtime page follows the phone's scheme and allows zoom
The runtime page, the iframe and the SDK `Screen` SHALL all paint the theme's `bg` for its scheme, so opening an app never flashes another background. The page SHALL set `color-scheme: light dark` so native pickers and date inputs follow the scheme, and its viewport SHALL NOT set `maximum-scale`, so pinch zoom works. No CSP directive SHALL change.

#### Scenario: Dark app, dark page
- **WHEN** an app opens with `scheme: 'dark'`
- **THEN** the outer page, the iframe and `Screen` all paint the dark `bg`, and a `DateInput` opens a dark native picker

#### Scenario: Zoom is allowed
- **WHEN** the outer page's viewport meta is inspected
- **THEN** it contains no `maximum-scale`

### Requirement: The host can tell which launch a paint belongs to
The outer page SHALL stamp the host generation onto every `paint` frame it forwards to the host, as it does for nav-depth, and the host SHALL take a `paint` as the opening signal for a launch only when that stamp equals the generation of the current bind. `paint` SHALL stay the trusted loader's post-paint frame, posted after the first render's double animation frame; no new frame kind and no bundle-visible field SHALL be added. A forged or stale `paint` SHALL at most release an opening early and SHALL never be treated as another launch's paint.

#### Scenario: A paint from a replaced realm is ignored
- **WHEN** a `paint` stamped with an older generation reaches the host after a new bind
- **THEN** the current launch's opening signal stays unset

#### Scenario: The current launch's paint releases the opening
- **WHEN** the current realm's loader posts `paint`
- **THEN** the host receives it stamped with the current generation and records the opening signal

