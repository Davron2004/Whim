# Beta-3 release status

Written 2026-12-22. **Built and checked, in neither store yet.**

Both store builds are **1.1.0 (512484)**, built from `26e2f07e` on `main` with Xcode 27.3. New since beta-2 (437758): the sandbox egress fixes
(decisions #91, #92), the WebView bridge token (#89), and React Native 0.88 with the other dependency upgrades.

| | iOS | Android |
|---|---|---|
| Artifact | `~/.cache/whim-upgrade/beta-3/ipa/Whim.ipa` | `~/.cache/whim-upgrade/beta-3/app-release-512484.aab` |
| SHA-256 | `3cc57928399b9f888114a59acdc7c337cc1f91f4a7c1172c363c241bf1f840a0` | `9a062b60d79abad21fdbf59d873577f07317165c2e7fae5c0f198dc1b51a5aac` |
| Checks | archive, distribution signing, privacy audit | release preflight, AAB verification |
| Upgrade check 437758 → 512484 | PASS (`beta-3/upgrade-check/ios`) | PASS (`beta-3/upgrade-check/android`) |
| Source map | `~/.cache/whim-upgrade/beta-3/ios-512484.map`, upload it before the TestFlight upload | in the bucket |

The iOS build came from `xcodebuild` with the lane's own arguments, because `fastlane ios testflight` has no way to stop before the upload.

**Before uploading**
- iOS: the `Team` group gets every build at once; `Public beta` has to be given it, and Apple may review it first.
- Android: wait until Google finishes reviewing the tester-group change sent on 2026-12-21.
- The store's own copies have not been tested on physical phones.
