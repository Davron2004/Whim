## Why

Decision #91 stopped the mini-app frame from navigating. A device run on the Android 17 emulator (WebView 158, release build) with the native network block on found three ways out that were left: `<link rel="preconnect">` resolves and connects to a host the app names, `<link rel="dns-prefetch">` resolves one, and a child frame made with `srcdoc` runs scripts in a realm neutralization never touched, so it has WebRTC. A host name or a STUN packet is enough to carry what a private mini-app knows off the device.

## What Changes

- **Script seal (every platform).** The delivered bundle's script first tightens the frame's CSP to `script-src 'none'`, checks that it took, and only then runs app code. No later script runs in the frame or in any document made from it. One bundle per realm: a second delivery without a reset is refused.
- **`Connection-Allowlist: ()` (Android).** The WebView gets the runtime page as an intercepted response, so it can carry this header. It is the only thing that stops a DNS prefetch, and it reaches child frames.
- **Dead proxy (Android).** Every WebView connection goes to a loopback port nothing can listen on. No page loads until the platform confirms it, and none loads where it isn't supported.
- `invariants/`: the broken-CSP control and the "asks again" navigation run on a page without the seal, and one new scenario proves #91's policy refuses the navigation alone. Applied with the owner's approval.

## Impact

`src/runtime/web/loader.js`, `build/assemble.mjs`, the Android WebView classes, the new egress suite and its gate line, the release checks, decision #92. The Android page gets the address `http://whim-runtime.invalid/`; a `sandbox` policy on the response keeps its origin opaque. iOS gets the seal only; its host-name paths are unmeasured.
