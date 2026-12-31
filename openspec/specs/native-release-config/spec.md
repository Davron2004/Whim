# native-release-config Specification

## Purpose
TBD - created by archiving change platform-release-readiness. Update Purpose after archive.

## Requirements

### Requirement: One native release file declares identity, version and domain
The iOS project and the Android build SHALL read the app id, the Apple team id, the marketing version, the development build number and the release domain from one file, `release/whim-release.xcconfig`, under the keys `WHIM_APP_ID`, `WHIM_APPLE_TEAM_ID`, `WHIM_MARKETING_VERSION`, `WHIM_BUILD_NUMBER` and `WHIM_DOMAIN`.
No tracked text file under `ios/` or `android/` SHALL contain a literal of the app id, the team id or the release domain. `project.pbxproj`, `Info.plist` and `android/app/build.gradle` SHALL NOT contain a literal of the marketing version. The file SHALL hold only `KEY = VALUE` lines, `//` comment lines and blank lines, with no includes and no `$(...)` references, and the release checks SHALL reject any other line, naming its line number. The associated-domain host and the app-link filter host SHALL both be `whim.` followed by `WHIM_DOMAIN`.

#### Scenario: Changing the domain moves both native hosts
- **WHEN** `WHIM_DOMAIN` changes from `example.com` to `anycognition.dev` and no other file is edited
- **THEN** the iOS entitlement resolves to `applinks:whim.anycognition.dev` and the merged Android manifest's app-link filter host is `whim.anycognition.dev`

#### Scenario: A stray literal fails the checks
- **WHEN** `ios/Whim.xcodeproj/project.pbxproj` contains `com.anycognition.whim` as a literal
- **THEN** the release checks fail, naming that file and the literal

#### Scenario: A malformed line is rejected
- **WHEN** the native release file contains `#include "other.xcconfig"`
- **THEN** the release checks fail, naming the line number

### Requirement: The native release domain matches the launcher's release domain
The release checks SHALL fail when `WHIM_DOMAIN` in the native release file differs from the `WHIM_DOMAIN` constant in the launcher's release-configuration module, naming both values.

#### Scenario: Domains drift apart
- **WHEN** the launcher constant is `anycognition.dev` and the native release file still says `example.com`
- **THEN** the release checks fail and the message shows both values

### Requirement: Both apps ship under one identity
Every iOS build configuration and every Android build type SHALL use `WHIM_APP_ID` as the bundle id or application id, with the home-screen name `Whim`.
iOS SHALL sign automatically under `WHIM_APPLE_TEAM_ID`. The Android Kotlin namespace SHALL stay `com.whim`.

#### Scenario: Store artifacts carry the identity
- **WHEN** the iOS Release archive and the Android release AAB are built with `WHIM_APP_ID = com.anycognition.whim` and `WHIM_APPLE_TEAM_ID = 2B7K4YLS34`
- **THEN** the archive's bundle id is `com.anycognition.whim` with team `2B7K4YLS34`, and the AAB's package name is `com.anycognition.whim`

### Requirement: Version numbers come from the release file and the build invocation
Both platforms SHALL take the marketing version from `WHIM_MARKETING_VERSION` and the build number from a value supplied when the build is invoked, falling back to `WHIM_BUILD_NUMBER` when none is supplied.
On iOS the supplied value is the `WHIM_BUILD_NUMBER` build setting on the `xcodebuild` command line. On Android it is the Gradle property `whimBuildNumber`. The marketing version SHALL have the form `MAJOR.MINOR.PATCH`.

#### Scenario: A release run stamps both builds
- **WHEN** a release run builds with build number `369360` and `WHIM_MARKETING_VERSION = 1.0.0`
- **THEN** the iOS build has `CFBundleShortVersionString` `1.0.0` and `CFBundleVersion` `369360`, and the Android build has `versionName` `1.0.0` and `versionCode` `369360`

#### Scenario: A local build uses the development number
- **WHEN** a developer builds either app without supplying a build number
- **THEN** the build number is the file's `WHIM_BUILD_NUMBER`

### Requirement: The Android store build is upload-signed and not debuggable
The Android `release` build type SHALL sign with the upload key described by the `WHIM_UPLOAD_STORE_FILE`, `WHIM_UPLOAD_STORE_PASSWORD`, `WHIM_UPLOAD_KEY_ALIAS` and `WHIM_UPLOAD_KEY_PASSWORD` Gradle properties (or environment variables of the same names), and SHALL NOT be debuggable.
When any of the four is missing, every task that packages the `release` variant SHALL fail with a message naming each missing property and pointing to the mobile release runbook. Configuring or building any other variant SHALL still succeed. The store artifact SHALL be an Android App Bundle.

#### Scenario: No upload key configured
- **WHEN** none of the `WHIM_UPLOAD_*` properties is set and the developer runs `bundleRelease`
- **THEN** the build fails, naming all four properties, and `assembleDebug` and `assembleOffline` still succeed on the same machine

#### Scenario: A configured store build
- **WHEN** the four properties point at the upload keystore and `bundleRelease` runs
- **THEN** the AAB is signed by the upload certificate and its manifest doesn't declare the app debuggable

### Requirement: Android libraries build for the new architecture
The release checks SHALL fail unless `android/gradle.properties` sets `newArchEnabled` to `true`. React Native ignores the flag, but native libraries the app links read it in their own Gradle files and build their old-architecture sources when it is false or missing.

#### Scenario: The flag is turned off or removed
- **WHEN** `newArchEnabled` is `false`, commented out or missing
- **THEN** the release checks fail and name the file and the flag

### Requirement: An offline build type serves the Android dev loop
The Android build SHALL provide an `offline` build type that embeds the release JS bundle, signs with the debug key, is debuggable, and allows the dev cleartext hosts. `npm run android:release` SHALL build it and install it on exactly one device, the one named by `--device <serial>` or by `ANDROID_SERIAL`, and SHALL refuse before building or installing anything when neither is set or the named device is not attached. It SHALL never install on any other attached device or emulator.
The store upload SHALL never accept an `offline` artifact.

#### Scenario: The emulator reaches a LAN dev server
- **WHEN** `npm run android:release -- --device emulator-5560` installs the app on that emulator and the Settings server address is `http://10.0.2.2:8787`
- **THEN** requests to that server succeed without Metro

#### Scenario: No device named
- **WHEN** `npm run android:release` runs with no `--device` and no `ANDROID_SERIAL`
- **THEN** it exits non-zero naming both ways to pick a device, and nothing is built or installed

#### Scenario: Other attached devices are left alone
- **WHEN** two devices are attached and `npm run android:release -- --device <first>` runs
- **THEN** the app is installed on the first device only, and the second device's installed packages are unchanged

### Requirement: The iOS app declares its export, device and permission surface
The iOS app SHALL declare `ITSAppUsesNonExemptEncryption` as false, SHALL target iPhone only (`TARGETED_DEVICE_FAMILY = 1`), SHALL support portrait only, and SHALL carry no usage-description key with an empty string.
The Android main activity SHALL also be portrait.

#### Scenario: An empty usage string fails the checks
- **WHEN** `Info.plist` contains `NSLocationWhenInUseUsageDescription` with an empty value
- **THEN** the release checks fail, naming the key

#### Scenario: Upload skips the export question
- **WHEN** a build is uploaded to App Store Connect
- **THEN** App Store Connect doesn't ask the export-compliance question for it

### Requirement: The library methods iOS code replaces exist in the installed libraries
The checks SHALL resolve every class and selector that Whim's iOS code replaces on a React Native or react-native-webview class in the installed library sources, and SHALL fail naming the one that is missing. The list SHALL be read from Whim's own Swift and Objective-C, never kept a second time, and a replacement the check can't read SHALL fail too. At run time a missing one is only logged in a release build.

#### Scenario: An upgrade renames a replaced method
- **WHEN** the installed `RCTStatusBarManager` no longer defines `setStyle:animated:`
- **THEN** the checks fail and name that class, that selector and the file that replaces it

#### Scenario: A new replacement is added
- **WHEN** iOS code starts replacing a method of another library class
- **THEN** that class and selector are checked without editing the check

### Requirement: The iOS privacy manifest covers linked native code and collected data
The app-level `PrivacyInfo.xcprivacy` SHALL declare an approved reason for every required-reason API category referenced by native code linked into the app that isn't already declared by a privacy manifest bundled with its pod.
It SHALL declare as collected exactly the data types the App Privacy answers list, each not linked to the user's identity, not used for tracking, and for app functionality. `NSPrivacyTracking` SHALL be false.

#### Scenario: SQLite's disk-space calls are declared
- **WHEN** the app links op-sqlite, whose bundled SQLite references `statfs`-family calls, and op-sqlite ships no privacy manifest
- **THEN** the app-level manifest declares the disk-space category with reason `E174.1`

#### Scenario: Manifest and App Privacy answers agree
- **WHEN** the App Privacy answers list other user content and device ID as collected
- **THEN** the manifest's collected data types are exactly other user content and device ID, and the release checks pass

### Requirement: iOS startup uses the scene lifecycle
The iOS app SHALL declare a single-window scene configuration and create its
window from the connected `UIWindowScene`. It SHALL retain the React Native
factory and delegate, preserve the launch background, and avoid starting a
second React Native runtime when the scene reconnects. Scene-based startup
SHALL preserve cold and warm app-link delivery.

#### Scenario: Launch with the iOS 27 SDK
- **WHEN** a normal Release build produced with the iOS 27 SDK starts on iOS 27
- **THEN** the launcher renders without the missing-scene-lifecycle termination

#### Scenario: Scene configuration is absent
- **WHEN** the scene manifest or the scene delegate's target source membership is removed
- **THEN** the portable release checks fail and identify the missing declaration

### Requirement: Android keeps apps and saved data out of phone backups and transfers
The Android app SHALL let no app data into a cloud backup or a transfer to a new phone, and SHALL say so in every form Android reads: `allowBackup="false"`, `fullBackupContent="false"`, and `dataExtractionRules` that exclude every data domain for both `cloud-backup` and `device-transfer`.

From Android 12 a phone maker's transfer may ignore `allowBackup`, and the rules carry whatever they don't exclude, so each is stated. iOS keeps the default: an iPhone's own backup can include Whim's data.

#### Scenario: A backup carries nothing
- **WHEN** an Android phone with apps and saved values is backed up, and Whim is installed again and restored
- **THEN** Whim starts empty, as on a first install

#### Scenario: One place is left out of the rules
- **WHEN** the rules stop excluding one data domain, from either section, or include anything
- **THEN** the portable release checks fail and name it

### Requirement: Store builds permit cleartext only for a user-chosen local server
The Android `release` build type SHALL permit cleartext traffic only so that a user-chosen local server is reachable, with the launcher's address rule (see `app-launcher`) as the guard: it accepts `http://` only for a loopback or private-range IP literal, `localhost`, a `.local` name or a non-numeric single-label host, and nothing in the launcher sends a request to any other `http://` address.
The iOS app SHALL keep App Transport Security's arbitrary loads disabled, with local networking as its only exception, and SHALL declare a non-empty local-network usage description. Mini-app bundles SHALL stay off the network in every build through the sandbox's content security policy, whatever the platform's cleartext setting.

#### Scenario: A release build reaches a LAN server
- **WHEN** a release build of the Android app has an acknowledged override of `http://10.0.2.2:8787`
- **THEN** requests to that server succeed

#### Scenario: A release build never sends http to a public host
- **WHEN** the user enters `http://api.example.com` or `http://8.8.8.8` as the server address
- **THEN** the launcher refuses to save it, and no request is sent to it

### Requirement: The Android dev loop script installs on one named device and never opens a packager window
The `npm run android` script SHALL install the debug build on exactly one device, the one named by `--device <serial>` or by `ANDROID_SERIAL`, and SHALL refuse with exit code 2 before building anything when neither is set or the named device is not attached. It SHALL never open a Metro terminal window and SHALL launch the app by its real application id.

#### Scenario: The dev script targets one device and launches the real app
- **WHEN** two devices are attached and `npm run android -- --device <first>` runs
- **THEN** the app is installed on the first device only, launched by its real application id, and no Metro terminal window opens

#### Scenario: The dev script with no device named
- **WHEN** `npm run android` runs with no `--device` and no `ANDROID_SERIAL`
- **THEN** it exits with code 2 naming both ways to pick a device and saying to start Metro first, and nothing is built

### Requirement: The release check refuses scripts that bypass the Android wrappers
The release check SHALL fail on any `package.json` script that runs `react-native run-android` or `run-ios` directly, and on an Android wrapper whose command lacks the no-packager flag or the application id.

#### Scenario: A script that bypasses the wrappers is refused
- **WHEN** `package.json` has a script such as `react-native run-ios` or a bare `react-native run-android`
- **THEN** the release check reports a finding naming that script
