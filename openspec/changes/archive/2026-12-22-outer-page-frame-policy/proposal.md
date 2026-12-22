## Why

On Android a mini-app could navigate its own frame to a `data:` or `blob:` document. Neutralization never ran there, so WebRTC was available, and neither the CSP nor the native network refusal covers WebRTC. A hostile mini-app could send out whatever it held. Confirmed on the Android 17 emulator (WebView 158, release build) on 2026-12-21. iOS already refuses these navigations natively.

## What Changes

- The outer runtime page gets its own CSP with `frame-src 'none'`.
- The exposure probe recognises that refusal and reports `refused`, so it now checks the policy on every device.
- `invariants/` (owner-approved, 2026-12-21): the self-navigation attack must be refused on the shipped page, and must still be caught by the nonce handshake without the policy; the broken-CSP control weakens both CSPs.

## Impact

`build/assemble.mjs`, the isolation, provenance and new frame-policy suites, `scripts/gate-full.sh`, decision #91. The fix ships inside the app, so it reaches phones with the next build.
