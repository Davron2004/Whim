# Beta-3 release status

Written 2026-12-22, updated 2026-12-28. **With testers on both stores since 2026-12-28.**

Both store builds are **1.1.0 (512484)**, built from `26e2f07e` on `main` with Xcode 27.3. New since beta-2 (437758): the sandbox egress fixes
(decisions #91, #92), the WebView bridge token (#89), and React Native 0.88 with the other dependency upgrades.

| | iOS | Android |
|---|---|---|
| Artifact | `~/.cache/whim-upgrade/beta-3/ipa/Whim.ipa` | `~/.cache/whim-upgrade/beta-3/app-release-512484.aab` |
| SHA-256 | `3cc57928399b9f888114a59acdc7c337cc1f91f4a7c1172c363c241bf1f840a0` | `9a062b60d79abad21fdbf59d873577f07317165c2e7fae5c0f198dc1b51a5aac` |
| Checks | archive, distribution signing, privacy audit | release preflight, AAB verification |
| Upgrade check 437758 → 512484 | PASS (`beta-3/upgrade-check/ios`) | PASS (`beta-3/upgrade-check/android`) |
| Source map | in the bucket | in the bucket |
| Where | TestFlight groups `Team` and `Public beta`, Beta App Review approved | track "Closed testing - Alpha": 512484 only, status completed |
| Expires | 2027-03-28 (TestFlight allows 90 days) | no expiry |

The iOS build came from `xcodebuild` with the lane's own arguments, because `fastlane ios testflight` has no way to stop before the upload.

**The upload (2026-12-28).** Both stores took the exact files above, checksums compared first.
- iOS: `upload_to_testflight` with `distribute_external: true` and the group `Public beta`. Processing took about 7 minutes and the build was
  approved at once.
- Android: `upload_to_play_store` to `alpha` with `release_status: completed`, one en-US changelog, metadata and images skipped. The track read back `[512484]`.

**Still open**
- The store's own copies have not been tested on physical phones.
- The previous TestFlight build, 437758, stops opening on 2027-01-29.
