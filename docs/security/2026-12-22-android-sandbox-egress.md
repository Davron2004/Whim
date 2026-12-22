# Data could leave a mini-app on Android (2026-12-22)

## Summary

Whim promises that a private mini-app can't send anything off the phone. On Android a hostile mini-app could, in four ways. The largest is
fixed in PR #319 (decision #91). The other three were found by testing that fix, and are fixed by decision #92.

| # | Way out | What it could carry | Status |
|---|---|---|---|
| 1 | The app's frame navigates to a `data:` or `blob:` page and uses WebRTC there | anything, in both directions | fixed in #91, not yet in a store build |
| 2 | The app creates a child frame with `srcdoc` and uses WebRTC there | anything, in both directions | fixed in #92, not yet in a store build |
| 3 | `<link rel="preconnect">` to a host the app names | about 250 characters a time in the host name, repeatable; also the phone's IP address | fixed in #92, not yet in a store build |
| 4 | `<link rel="dns-prefetch">` for a host the app names | the same amount, through the name lookup only | fixed in #92 for WebView 153 and later, not yet in a store build; still open on 151 and older (152 untested) |

**What was at risk:** what the person typed or saved in that one mini-app. Not other mini-apps, files, contacts, or Whim's own data.

**How likely:** low today. It takes a deliberately hostile mini-app, and people only run apps they made themselves. The checker refuses generated
code that names `location` or the network globals, but code can be disguised. It must be closed before apps can be shared.

**Affected:** very likely every Android build so far, including beta-2 (1.1.0, 437758); only builds of the current `main` were tested. No tester had opted in on Google Play when this was found. Nobody is
known to have used it.

**iPhone:** hole 2 was open there too, and #92 closes it. Measured on the iOS 27.0 simulator on 2026-12-22: silent as shipped, WebRTC packets with the new
script lock removed. Holes 3 and 4 were already stopped by the iOS rule list (#74), and hole 1 by the frame refusal (#89).

## Why the layers missed it

| Layer | Why it didn't stop these |
|---|---|
| Removing dangerous globals (#35) | It runs in the mini-app's own page. A new page or child frame starts with everything back. |
| The page's CSP (#35, #91) | It has no rule for WebRTC, preconnect or DNS lookups. `frame-src` doesn't apply to `srcdoc` frames, which is how the mini-app itself is loaded. |
| Android's network block (`blockNetworkLoads`, #74) | It stops page and resource loads. It doesn't cover WebRTC, early connections or name lookups. |
| The containment verdict | It checks the mini-app's own page, so it still reported `contained: true`. |

Decision #74 already recorded that WebRTC relied on removing globals alone, and #89 that Android doesn't refuse frame navigations. Each was
acceptable alone. Nobody tested them together.

## How it was found

1. 2026-12-21: a review of the shared-apps design attacked the runtime page in a desktop browser and found hole 1. #74 and #89 suggested
   Android had it too.
2. 2026-12-21: confirmed on the Android 17 emulator (System WebView 158, offline release build). `location.href`, a link and a meta refresh, each
   to `data:` and `blob:`, all sent WebRTC packets to a listener on the development Mac.
3. 2026-12-22: with #91 all of them were silent on the same emulator, and a normal mini-app still ran.
4. 2026-12-22: the shared-apps prototype showed that desktop Chromium contacts a site before refusing to open it. The Android test for that, which
   logged every connection and name lookup, found holes 2 to 4.
5. 2026-12-22: with #92 all 83 variants tried were silent on the same emulator, and normal mini-apps still ran.

Blocked on Android in that test, with the network block and #91 on: navigations, form submits, child frames with an address, images,
stylesheets, fonts, `fetch`, WebSocket, prefetch, prerender and module preload. A page without protections leaked on every variant, so the
silence means something.

## Not tested

- Physical iPhones, and on the iOS simulator the four variants that need a finger tap.
- Physical Android phones. WebViews other than 158 for the full set of variants.
- How much data WebRTC could carry in practice.

## What to do differently

- Test containment by listening for **any** traffic leaving the device: connections, UDP and name lookups. Checking for page requests alone missed three
  of the four.
- When a decision leaves one layer covering something alone, list what else can reach a page without that layer.
- Playwright's default headless browser lacks some of these features, so a pass there proves little. Measure on the device.

Evidence and test tools (local): `~/.cache/whim-security/2026-12-22-android-egress/`.
