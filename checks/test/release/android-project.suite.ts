/**
 * Acceptance for `scripts/release/lib/android-project.ts` (chain-4, platform-release-readiness).
 * specs/app-links/spec.md "The Android app verifies and delivers app links";
 * specs/native-release-config/spec.md "Store builds carry no cleartext exception" as beta-1 D20
 * amends it (cleartext at the base, no per-host rules), "Android keeps apps and saved data out of phone
 * backups and transfers"; task 5.6.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, assert } from '../harness';
import {
  checkAndroidProject,
  ANDROID_DATA_EXTRACTION_RULES_PATH,
  ANDROID_MANIFEST_PATH,
  ANDROID_MAIN_NETWORK_CONFIG_PATH,
  ANDROID_MAIN_ACTIVITY_PATH,
  ANDROID_GRADLE_PROPERTIES_PATH,
} from '../../../scripts/release/lib/android-project';

const REPO_ROOT = process.cwd();

function writeFile(root: string, relPath: string, content: string): void {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'whim-android-project-'));
}

/** The real manifest's `MainActivity` configChanges, so the fixture starts from what ships. */
const REAL_CONFIG_CHANGES = (() => {
  const text = fs.readFileSync(path.join(REPO_ROOT, ANDROID_MANIFEST_PATH), 'utf8');
  const found = /android:configChanges="([^"]*)"/.exec(text);
  if (found === null) throw new Error(`no android:configChanges in ${ANDROID_MANIFEST_PATH}`);
  return found[1];
})();

/** `REAL_CONFIG_CHANGES` without `change`, so a case drops exactly one flag. */
function configChangesWithout(change: string): string {
  return REAL_CONFIG_CHANGES.split('|').filter((c) => c !== change).join('|');
}

const NO_BACKUP = 'android:allowBackup="false" android:dataExtractionRules="@xml/data_extraction_rules" android:fullBackupContent="false"';
/** The real rules, so the fixture starts from what ships. */
const REAL_EXTRACTION_RULES = fs.readFileSync(path.join(REPO_ROOT, ANDROID_DATA_EXTRACTION_RULES_PATH), 'utf8');
/** Their part about a move to a new phone. */
const TRANSFER_RULES = REAL_EXTRACTION_RULES.slice(REAL_EXTRACTION_RULES.indexOf('<device-transfer>'), REAL_EXTRACTION_RULES.indexOf('</data-extraction-rules>'));

/** `text` with `from` replaced once; throws when it isn't there, so a case can't pass vacuously. */
function replaced(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`nothing to change: ${from}`);
  return text.replace(from, to);
}

/** `linkActivity` moves the app-link filter off the launcher activity onto a sibling activity. */
function manifest(opts: { autoVerify: boolean; host: string; linkActivity?: string; configChanges?: string }): string {
  const linkFilter = [
    `        <intent-filter${opts.autoVerify ? ' android:autoVerify="true"' : ''}>`,
    '            <action android:name="android.intent.action.VIEW" />',
    '            <category android:name="android.intent.category.DEFAULT" />',
    '            <category android:name="android.intent.category.BROWSABLE" />',
    '            <data',
    '              android:scheme="https"',
    `              android:host="${opts.host}"`,
    '              android:pathPrefix="/a/" />',
    '        </intent-filter>',
  ];
  return [
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
    `    <application android:name=".MainApplication" ${NO_BACKUP}>`,
    '      <activity',
    '        android:name=".MainActivity"',
    '        android:launchMode="singleTask"',
    '        android:screenOrientation="portrait"',
    `        android:configChanges="${opts.configChanges ?? REAL_CONFIG_CHANGES}"`,
    '        android:exported="true">',
    '        <intent-filter>',
    '            <action android:name="android.intent.action.MAIN" />',
    '            <category android:name="android.intent.category.LAUNCHER" />',
    '        </intent-filter>',
    ...(opts.linkActivity === undefined ? linkFilter : []),
    '      </activity>',
    ...(opts.linkActivity === undefined
      ? []
      : [`      <activity android:name="${opts.linkActivity}" android:exported="true">`, ...linkFilter, '      </activity>']),
    '    </application>',
    '</manifest>',
    '',
  ].join('\n');
}

const VALID_MANIFEST = manifest({ autoVerify: true, host: '${whimWebHost}' });

const MAIN_NETWORK_CONFIG = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<network-security-config>',
  '    <base-config cleartextTrafficPermitted="true"/>',
  '</network-security-config>',
  '',
].join('\n');

/** The pre-D20 store config: cleartext to no host, so a user's LAN server is unreachable. */
const MAIN_NETWORK_CONFIG_WITHOUT_CLEARTEXT = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<network-security-config>',
  '    <base-config cleartextTrafficPermitted="false"/>',
  '</network-security-config>',
  '',
].join('\n');

/** Cleartext to a fixed host list only, as the deleted dev config did: it carries a cleartext permit, but
 *  an arbitrary LAN IP stays unreachable. */
const MAIN_NETWORK_CONFIG_WITH_HOST_LIST = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<network-security-config>',
  '    <base-config cleartextTrafficPermitted="false"/>',
  '    <domain-config cleartextTrafficPermitted="true">',
  '        <domain includeSubdomains="false">10.0.2.2</domain>',
  '    </domain-config>',
  '</network-security-config>',
  '',
].join('\n');

/** Cleartext at the base, then refused again for one host by a <domain-config>. */
const MAIN_NETWORK_CONFIG_WITH_OVERRIDE = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<network-security-config>',
  '    <base-config cleartextTrafficPermitted="true"/>',
  '    <domain-config cleartextTrafficPermitted="false">',
  '        <domain includeSubdomains="false">192.168.1.20</domain>',
  '    </domain-config>',
  '</network-security-config>',
  '',
].join('\n');

/** The real `MainActivity.kt`, so the fixture starts from what ships. */
const REAL_MAIN_ACTIVITY = fs.readFileSync(path.join(REPO_ROOT, ANDROID_MAIN_ACTIVITY_PATH), 'utf8');
const SCRIM_OFF = /^.*\.isNavigationBarContrastEnforced\s*=\s*false.*$/gm;
/** The activity clearing its own window, in `onCreate`. */
const ACTIVITY_CLEAR_CALL = /^ *clearNavigationBarScrim\(window\)\n/m;
/** Every call starting the dialog walk (the activity's frames and each dialog's). */
const DIALOG_WALK_CALLS = /^ *clearDialogNavigationBarScrims\(\)\n/gm;
/** The dialog walk clearing a dialog's window. */
const DIALOG_CLEAR_CALLS = /^ *clearNavigationBarScrim\(dialogWindow\)\n/gm;
/** The window listing handing over to the walk. */
const WALK_FROM_LISTING = /^ *if \(unwatched\) watchDialogScrims\(window\.decorView\)\n/m;
/** The listing skipping a window once its dialog is watched. */
const SKIP_WATCHED = / \|\| root in scrimWatched\)/;
/** The dialog's pre-draw listener starting the walk again after clearing its window (the nested-sheet fix). */
const DIALOG_LISTENER_WALK = /(\n *matchNavigationBarToShellScheme\(dialogBars\)\n) *clearDialogNavigationBarScrims\(\)\n/;
/** The dialog's pre-draw listener clearing its window again (React Native turns the scrim back on). */
const DIALOG_LISTENER_CLEAR = /(addOnPreDrawListener \{\n) *clearNavigationBarScrim\(dialogWindow\)\n/;
/** The walk following a host into its dialog, where nested hosts live. */
const WALK_INTO_DIALOG = /^ *watchDialogScrims\(decor\)\n/m;
/** The activity's pre-draw listener matching the navigation bar's icons to the status bar's. */
const ACTIVITY_LISTENER_MATCH = /^ *matchNavigationBarToStatusBar\(activityBars\)\n/m;
/** The activity's listener agreeing the two appearance stores before the match, and again after it. */
const AGREE_BEFORE_MATCH = /^ *agreeBarAppearance\(\)\n(?= *matchNavigationBarToStatusBar\(activityBars\))/m;
const AGREE_AFTER_MATCH = /(matchNavigationBarToStatusBar\(activityBars\)\n) *agreeBarAppearance\(\)\n/;
/** `agreeBarAppearance`'s API gate: 31 up to 34 (React Native writes the platform store from 31, androidx from 35). */
const AGREE_FROM_S = /Build\.VERSION_CODES\.S \|\|/;
const AGREE_JOIN = /(Build\.VERSION_CODES\.S) \|\| /;
const AGREE_UNTIL_34 =/ \|\| Build\.VERSION\.SDK_INT > Build\.VERSION_CODES\.UPSIDE_DOWN_CAKE\) return/;
/** The value `matchNavigationBarToStatusBar` gives the navigation bar: the status bar's. */
const MATCH_FROM_STATUS = /val light = bars\.isAppearanceLightStatusBars\n/;
/** The dialog's pre-draw listener putting its navigation bar in the shell's scheme, before the walk. */
const DIALOG_LISTENER_SHELL = /(\n *clearNavigationBarScrim\(dialogWindow\)\n) *matchNavigationBarToShellScheme\(dialogBars\)\n(?= *clearDialogNavigationBarScrims)/;
/** The start of `onConfigurationChanged`, where 21g's night-mode icon line sat. */
const CONFIGURATION_CHANGED = /(super\.onConfigurationChanged\(newConfig\)\n)/;
/** The scrim walk's time budget, and the clock it is read against. */
const WALK_BUDGET = /const val SCRIM_WALK_MS = \d+L/;
const WALK_CLOCK = /SystemClock\.uptimeMillis\(\)/;
/** The scrim walk's checks floor, and the comparisons that stop walking for an unwatched window. */
const WALK_CHECKS = /const val SCRIM_WALK_CHECKS = \d+/;
const WALK_ELAPSED = /now - walk\.firstListed >= SCRIM_WALK_MS/;
const WALK_COUNTED = / && walk\.checks >= SCRIM_WALK_CHECKS\)/;
const WALK_BOTH = /(SCRIM_WALK_MS) && (walk\.checks)/;
/** The activity's pre-draw listener starting the walk, and the end of that listener. */
const ACTIVITY_LISTENER_WALK = /(mirrorBarAppearance\(\)\n) *clearDialogNavigationBarScrims\(\)\n( *true\n *\}\n)/;

/** `REAL_MAIN_ACTIVITY` with `pattern` replaced; throws when the pattern no longer matches, so a
 *  case can't pass vacuously after `MainActivity.kt` is reworded. */
function mainActivityWith(pattern: RegExp, replacement: string): string {
  const changed = REAL_MAIN_ACTIVITY.replace(pattern, replacement);
  if (changed === REAL_MAIN_ACTIVITY) throw new Error(`${pattern} no longer matches ${ANDROID_MAIN_ACTIVITY_PATH}`);
  return changed;
}

/** The real `gradle.properties`, with its `newArchEnabled` line replaced. */
function gradlePropertiesWith(line: string): string {
  const real = fs.readFileSync(path.join(REPO_ROOT, ANDROID_GRADLE_PROPERTIES_PATH), 'utf8');
  const changed = real.replace(/^newArchEnabled=true$/m, line);
  if (changed === real) throw new Error(`${ANDROID_GRADLE_PROPERTIES_PATH} has no newArchEnabled=true line to change`);
  return changed;
}

function writeValidFixture(root: string): void {
  writeFile(root, ANDROID_GRADLE_PROPERTIES_PATH, 'newArchEnabled=true\n');
  writeFile(root, ANDROID_MANIFEST_PATH, VALID_MANIFEST);
  writeFile(root, ANDROID_DATA_EXTRACTION_RULES_PATH, REAL_EXTRACTION_RULES);
  writeFile(root, ANDROID_MAIN_NETWORK_CONFIG_PATH, MAIN_NETWORK_CONFIG);
  writeFile(root, ANDROID_MAIN_ACTIVITY_PATH, REAL_MAIN_ACTIVITY);
}

export async function run(): Promise<void> {
  await test('android-project: the real Android project passes checkAndroidProject', () => {
    const findings = checkAndroidProject(REPO_ROOT);
    assert(findings.length === 0, `expected no findings in the real project, got ${JSON.stringify(findings)}`);
  });

  await test('android-project: a well-formed temp fixture passes', () => {
    const dir = makeTempDir();
    try {
      writeValidFixture(dir);
      const findings = checkAndroidProject(dir);
      assert(findings.length === 0, `expected no findings on a valid fixture, got ${JSON.stringify(findings)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const mutationCases: readonly {
    name: string;
    file: string;
    content: () => string;
    expectFile: string;
    matches: RegExp;
  }[] = [
    ...([
      ['newArchEnabled=false', 'newArchEnabled=false'],
      ['the newArchEnabled line missing', ''],
      ['newArchEnabled=true only in a comment', '# newArchEnabled=true'],
      ['newArchEnabled turned off again further down', 'newArchEnabled=true\nnewArchEnabled=false'],
    ] as const).map(([what, line]) => ({
      name: `gradle.properties with ${what} fails`,
      file: ANDROID_GRADLE_PROPERTIES_PATH,
      content: () => gradlePropertiesWith(line),
      expectFile: ANDROID_GRADLE_PROPERTIES_PATH,
      matches: /newArchEnabled/,
    })),
    {
      name: 'a VIEW intent-filter without autoVerify fails',
      file: ANDROID_MANIFEST_PATH,
      content: () => manifest({ autoVerify: false, host: '${whimWebHost}' }),
      expectFile: ANDROID_MANIFEST_PATH,
      matches: /autoVerify/,
    },
    {
      name: 'an app-link filter on an activity other than the launcher fails',
      file: ANDROID_MANIFEST_PATH,
      content: () => manifest({ autoVerify: true, host: '${whimWebHost}', linkActivity: '.LinkActivity' }),
      expectFile: ANDROID_MANIFEST_PATH,
      matches: /VIEW intent-filter/,
    },
    {
      name: 'a literal host instead of the ${whimWebHost} placeholder fails',
      file: ANDROID_MANIFEST_PATH,
      content: () => manifest({ autoVerify: true, host: 'whim.example.com' }),
      expectFile: ANDROID_MANIFEST_PATH,
      matches: /host/,
    },
    {
      name: 'a MainActivity that does not handle fontScale fails',
      file: ANDROID_MANIFEST_PATH,
      content: () => manifest({ autoVerify: true, host: '${whimWebHost}', configChanges: configChangesWithout('fontScale') }),
      expectFile: ANDROID_MANIFEST_PATH,
      matches: /configChanges must include fontScale/,
    },
    {
      name: 'a MainActivity that does not handle uiMode fails',
      file: ANDROID_MANIFEST_PATH,
      content: () => manifest({ autoVerify: true, host: '${whimWebHost}', configChanges: configChangesWithout('uiMode') }),
      expectFile: ANDROID_MANIFEST_PATH,
      matches: /configChanges must include uiMode/,
    },
    {
      name: 'a MainActivity that handles density in place fails',
      file: ANDROID_MANIFEST_PATH,
      content: () => manifest({ autoVerify: true, host: '${whimWebHost}', configChanges: `${REAL_CONFIG_CHANGES}|density` }),
      expectFile: ANDROID_MANIFEST_PATH,
      matches: /must not include density/,
    },
    {
      name: 'a MainActivity that leaves the navigation bar contrast scrim on fails',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => REAL_MAIN_ACTIVITY.replace(SCRIM_OFF, ''),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /isNavigationBarContrastEnforced = false/,
    },
    {
      name: 'a MainActivity whose scrim-off line is commented out fails',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => REAL_MAIN_ACTIVITY.replace(SCRIM_OFF, (line) => `// ${line}`),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /isNavigationBarContrastEnforced = false/,
    },
    {
      name: 'a MainActivity whose scrim-off line is block-commented fails',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => REAL_MAIN_ACTIVITY.replace(SCRIM_OFF, (line) => `/* ${line} */`),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /isNavigationBarContrastEnforced = false/,
    },
    {
      name: 'a MainActivity that never clears the activity window fails (the clearing function still defined and used for dialogs)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => REAL_MAIN_ACTIVITY.replace(ACTIVITY_CLEAR_CALL, ''),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /onCreate must call clearNavigationBarScrim\(window\)/,
    },
    {
      name: 'a MainActivity whose activity-window clear is block-commented fails',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => REAL_MAIN_ACTIVITY.replace(ACTIVITY_CLEAR_CALL, (line) => `/* ${line.trimEnd()} */\n`),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /onCreate must call clearNavigationBarScrim\(window\)/,
    },
    {
      name: 'a MainActivity whose activity-window clear sits in a nested block comment fails (discriminating: a stripper that ends a comment at the first */ leaves the call in)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => REAL_MAIN_ACTIVITY.replace(ACTIVITY_CLEAR_CALL, (line) => `/* /* old */ ${line.trimEnd()} */\n`),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /onCreate must call clearNavigationBarScrim\(window\)/,
    },
    {
      name: 'a MainActivity that never starts the dialog walk fails',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => REAL_MAIN_ACTIVITY.replace(DIALOG_WALK_CALLS, ''),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /onCreate must add a pre-draw listener to the activity's window that calls clearDialogNavigationBarScrims/,
    },
    {
      name: 'a MainActivity whose dialog walk start is block-commented fails',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => REAL_MAIN_ACTIVITY.replace(DIALOG_WALK_CALLS, (line) => `/* ${line.trimEnd()} */\n`),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /onCreate must add a pre-draw listener to the activity's window that calls clearDialogNavigationBarScrims/,
    },
    {
      name: 'a MainActivity whose dialog walk clears no dialog window fails',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => REAL_MAIN_ACTIVITY.replace(DIALOG_CLEAR_CALLS, ''),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /watchDialogScrims must add a pre-draw listener to each dialog that calls clearNavigationBarScrim/,
    },
    {
      name: 'a MainActivity whose window listing never walks to the dialogs fails',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => REAL_MAIN_ACTIVITY.replace(WALK_FROM_LISTING, ''),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /clearDialogNavigationBarScrims, listing/,
    },
    {
      name: 'a MainActivity whose listing stops walking for a window once it has listed it, watched or not, fails (a preallocated Modal\'s dialog shows before its host is in the tree)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(SKIP_WATCHED, ' || root in scrimUnwatchedChecks)'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /clearDialogNavigationBarScrims must keep walking for a window until its dialog is in scrimWatched/,
    },
    {
      name: 'a MainActivity whose dialog listener no longer walks fails (the activity\'s listener still does: a sheet opened from a sheet keeps its band)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(DIALOG_LISTENER_WALK, '$1'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /watchDialogScrims must add a pre-draw listener to each dialog that calls clearDialogNavigationBarScrims/,
    },
    {
      name: 'a MainActivity whose walk no longer follows a host into its dialog fails (it still recurses into children)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(WALK_INTO_DIALOG, ''),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /watchDialogScrims must walk on into each dialog's decor view/,
    },
    {
      name: 'a MainActivity whose dialog listener no longer clears the dialog fails (the first-show clear stays: React Native turns the scrim back on)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(DIALOG_LISTENER_CLEAR, '$1'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /watchDialogScrims must add a pre-draw listener to each dialog that calls clearNavigationBarScrim/,
    },
    {
      name: 'a MainActivity that walks once in onCreate instead of before each frame fails',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(ACTIVITY_LISTENER_WALK, '$1$2    clearDialogNavigationBarScrims()\n'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /onCreate must add a pre-draw listener to the activity's window that calls clearDialogNavigationBarScrims/,
    },
    {
      name: 'a MainActivity whose listing walks on only for windows that are already watched fails (the inversion: `root !in scrimWatched`)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(SKIP_WATCHED, ' || root !in scrimWatched)'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /clearDialogNavigationBarScrims must keep walking for a window until its dialog is in scrimWatched/,
    },
    {
      name: 'a MainActivity whose walk budget is 1 ms fails (21i\'s skip-once bug again: the walk ends before a preallocated Modal\'s host is inserted)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(WALK_BUDGET, 'const val SCRIM_WALK_MS = 1L'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /must declare const val SCRIM_WALK_MS of at least 1000 ms/,
    },
    {
      name: 'a MainActivity whose walk budget sits just under the floor fails',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(WALK_BUDGET, 'const val SCRIM_WALK_MS = 999L'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /must declare const val SCRIM_WALK_MS of at least 1000 ms/,
    },
    {
      name: 'a MainActivity that budgets the walk by counting checks instead of the clock fails (several windows drawing spend a count in a fraction of a second)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(WALK_CLOCK, '++scrimChecks'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /clearDialogNavigationBarScrims must stop walking for an unwatched window only once both/,
    },
    {
      name: 'a MainActivity that names SCRIM_WALK_MS but never compares the elapsed time against it fails',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(WALK_ELAPSED, 'SCRIM_WALK_MS > 0'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /clearDialogNavigationBarScrims must stop walking for an unwatched window only once both/,
    },
    {
      name: 'a MainActivity that stops walking on time alone fails (idle seconds count: a preallocated Modal\'s host held back by a stalled JS thread lands after the walk)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(WALK_COUNTED, ')'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /clearDialogNavigationBarScrims must stop walking for an unwatched window only once both/,
    },
    {
      name: 'a MainActivity that stops walking once either budget is spent fails (`||` for `&&`)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(WALK_BOTH, '$1 || $2'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /clearDialogNavigationBarScrims must stop walking for an unwatched window only once both/,
    },
    {
      name: 'a MainActivity whose checks floor is 1 fails (the time budget alone again, in all but name)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(WALK_CHECKS, 'const val SCRIM_WALK_CHECKS = 1'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /must declare const val SCRIM_WALK_CHECKS of at least 30/,
    },
    {
      name: 'a MainActivity whose checks floor sits just under the minimum fails',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(WALK_CHECKS, 'const val SCRIM_WALK_CHECKS = 29'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /must declare const val SCRIM_WALK_CHECKS of at least 30/,
    },
    {
      name: 'a MainActivity whose activity listener no longer matches the navigation bar to the status bar fails (white icons on a light frame over a dark phone)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(ACTIVITY_LISTENER_MATCH, ''),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /onCreate must add a pre-draw listener to the activity's window that calls matchNavigationBarToStatusBar/,
    },
    {
      name: 'a MainActivity whose activity listener no longer agrees the bars\' stores before the match fails (the status bar is read before the keyboard controller\'s write is brought over)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(AGREE_BEFORE_MATCH, ''),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /must call agreeBarAppearance\(\) before and after matchNavigationBarToStatusBar/,
    },
    {
      name: 'a MainActivity whose activity listener no longer agrees the bars\' stores after the match fails (the navigation bar\'s copy never reaches the platform)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(AGREE_AFTER_MATCH, '$1'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /must call agreeBarAppearance\(\) before and after matchNavigationBarToStatusBar/,
    },
    {
      name: 'a MainActivity whose bar agreement also runs on API 30 fails (React Native uses the legacy flags there, one store)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(AGREE_FROM_S, 'Build.VERSION_CODES.R ||'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /agreeBarAppearance, returning below API 31 and above API 34/,
    },
    {
      name: 'a MainActivity whose bar agreement also runs on API 35 and up fails (androidx writes the platform store itself there)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(AGREE_UNTIL_34, ') return'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /agreeBarAppearance, returning below API 31 and above API 34/,
    },
    {
      name: 'a MainActivity whose bar agreement joins the API 31 and 34 bounds with && fails (a gate that is never true passes both separate comparisons)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(AGREE_JOIN, '$1 && '),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /agreeBarAppearance, returning below API 31 and above API 34/,
    },
    {
      name: 'a MainActivity whose activity match takes the shell\'s scheme instead of the status bar\'s fails (the weaker variant: right on Home, wrong over a frame)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(MATCH_FROM_STATUS, 'val light = shellSchemeLight()\n'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /must define matchNavigationBarToStatusBar, setting isAppearanceLightNavigationBars from isAppearanceLightStatusBars/,
    },
    {
      name: 'a MainActivity that sets the navigation bar\'s icons from the night mode on a configuration change fails (the 21g regression, the pre-draw match still in place)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () =>
        mainActivityWith(
          CONFIGURATION_CHANGED,
          '$1    val night = (newConfig.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES\n    WindowInsetsControllerCompat(window, window.decorView).isAppearanceLightNavigationBars = !night\n',
        ),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /must set isAppearanceLightNavigationBars only in matchNavigationBarToStatusBar and matchNavigationBarToShellScheme/,
    },
    {
      name: 'a MainActivity whose dialog listener no longer puts the navigation bar in the shell\'s scheme fails (React Native sets it again with each prop update; the first-show call stays)',
      file: ANDROID_MAIN_ACTIVITY_PATH,
      content: () => mainActivityWith(DIALOG_LISTENER_SHELL, '$1'),
      expectFile: ANDROID_MAIN_ACTIVITY_PATH,
      matches: /watchDialogScrims must add a pre-draw listener to each dialog that calls matchNavigationBarToShellScheme/,
    },
    ...['android:allowBackup="false"', 'android:dataExtractionRules="@xml/data_extraction_rules"', 'android:fullBackupContent="false"'].map((attribute) => ({
      name: `a manifest without ${attribute} fails, the other two in place`,
      file: ANDROID_MANIFEST_PATH,
      content: () => replaced(VALID_MANIFEST, attribute, ''),
      expectFile: ANDROID_MANIFEST_PATH,
      matches: new RegExp(`must declare ${attribute}`),
    })),
    {
      name: 'rules that keep cloud backup out but say nothing of a move to a new phone fail (what isn\'t excluded is moved)',
      file: ANDROID_DATA_EXTRACTION_RULES_PATH,
      content: () => replaced(REAL_EXTRACTION_RULES, TRANSFER_RULES, ''),
      expectFile: ANDROID_DATA_EXTRACTION_RULES_PATH,
      matches: /<device-transfer> must exclude all of root, file, database/,
    },
    {
      name: 'rules that exclude only the app\'s root directory from a move fail (files and databases are places of their own)',
      file: ANDROID_DATA_EXTRACTION_RULES_PATH,
      content: () => replaced(REAL_EXTRACTION_RULES, TRANSFER_RULES, '<device-transfer><exclude domain="root" path="." /></device-transfer>'),
      expectFile: ANDROID_DATA_EXTRACTION_RULES_PATH,
      matches: /<device-transfer> must exclude all of file, database/,
    },
    {
      name: 'rules with an <include> beside the exclusions fail',
      file: ANDROID_DATA_EXTRACTION_RULES_PATH,
      content: () => replaced(REAL_EXTRACTION_RULES, '<cloud-backup>', '<cloud-backup><include domain="database" path="." />'),
      expectFile: ANDROID_DATA_EXTRACTION_RULES_PATH,
      matches: /must include nothing/,
    },
    {
      name: 'a main config that refuses cleartext at the base fails',
      file: ANDROID_MAIN_NETWORK_CONFIG_PATH,
      content: () => MAIN_NETWORK_CONFIG_WITHOUT_CLEARTEXT,
      expectFile: ANDROID_MAIN_NETWORK_CONFIG_PATH,
      matches: /base-config/,
    },
    {
      name: 'a main config permitting cleartext to a host list only fails (discriminating: a check for any cleartext permit would pass it)',
      file: ANDROID_MAIN_NETWORK_CONFIG_PATH,
      content: () => MAIN_NETWORK_CONFIG_WITH_HOST_LIST,
      expectFile: ANDROID_MAIN_NETWORK_CONFIG_PATH,
      matches: /base-config/,
    },
    {
      name: 'a build-variant network config that would replace the main one fails',
      file: 'android/app/src/debug/res/xml/network_security_config.xml',
      content: () => MAIN_NETWORK_CONFIG_WITH_HOST_LIST,
      expectFile: 'android/app/src/debug/res/xml/network_security_config.xml',
      matches: /replace/,
    },
    {
      name: 'a main config overriding the base for one host fails',
      file: ANDROID_MAIN_NETWORK_CONFIG_PATH,
      content: () => MAIN_NETWORK_CONFIG_WITH_OVERRIDE,
      expectFile: ANDROID_MAIN_NETWORK_CONFIG_PATH,
      matches: /domain-config/,
    },
  ];

  for (const c of mutationCases) {
    await test(`android-project: ${c.name}`, () => {
      const dir = makeTempDir();
      try {
        writeValidFixture(dir);
        writeFile(dir, c.file, c.content());
        const findings = checkAndroidProject(dir);
        const hit = findings.find((f) => f.file === c.expectFile && c.matches.test(f.message));
        assert(!!hit, `expected a finding on ${c.expectFile} matching ${c.matches}, got ${JSON.stringify(findings)}`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}
