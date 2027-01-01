# Beta-4 release status

Written 2026-12-31. Both store builds are **1.1.0 (525200)**, built with Xcode 27.3 from `97c8b5c7`, the tip of #337.
`main` at `f8b25188` has exactly that tree, and that is the commit the release tag names. New since beta-3 (512484):
every app-side fix of #324, #328, #329, #330, #334, #336 and #338 (decisions #95 to #108).

| | iOS | Android |
|---|---|---|
| Artifact | `~/.cache/whim-upgrade/beta-4/ipa/Whim.ipa` | `~/.cache/whim-upgrade/beta-4/app-release-525200.aab` |
| SHA-256 | `d119b7d164f09492f471f0a0a58b26d377ddc24a4cd2fbef3337c78192089c95` | `bf3a6eb4d94919288de7bea321d01926ff20625a995e9a11b17bf4b71f65cd8a` |
| Checks | release preflight, archive, distribution signing, privacy audit | release preflight, AAB verification |
| Upgrade check 512484 → 525200 | PASS (`beta-4/upgrade-check/ios`) | PASS (`beta-4/upgrade-check/android`), second run |
| Source map | in the bucket | in the bucket |
| Where | TestFlight groups `Team` and `Public beta`, Beta App Review approved on 2026-12-31 | track "Closed testing - Alpha": 525200 only, available to the testers since 2026-12-31 13:37 |
| Expires | 2027-03-31 (TestFlight allows 90 days) | no expiry |

The build scripts, the one-step lanes used for the uploads and the release notes are in `~/.cache/whim-upgrade/beta-4/`
(`build-ios.sh`, `build-android.sh`, `lanes/fastlane/Fastfile`, `notes/en-US.txt`).

**Store pictures (2026-12-31).** Only the pictures went up that day; the texts, age rating and review contact were left alone.
- App Store Connect: five 6.9-inch pictures on version 1.0 (Prepare for Submission), all processed.
- Google Play: the same story in five pictures, put in the listing through Play Console because the service account
  may not edit it (`docs/release/mobile.md`), "Don't label assets" chosen for the AI declaration (they are plain captures
  of the app). Published the same day.

**Google Play texts (2027-01-01).** The short and full descriptions from `release/store/play/en-US/` replaced the ones of
2026-09-22, through Play Console, and went to Google's review. The title was already the same. The App Store texts were not sent.

The first Android upgrade run stopped while seeding the *old* build: Maestro timed out typing the server address, with Xcode still
compiling on the same Mac (load above 100). The rerun without a compile beside it passed.

**Still open**
- The store's own copies have not been tested on physical phones: #332 is the list.
- Google's review of the new Play texts.
