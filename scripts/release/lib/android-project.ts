/**
 * Checks the Android project's identity-independent shape: the app-link intent filter,
 * `singleTask` + portrait + the handled config changes on `MainActivity`, its opting out of the
 * navigation bar's contrast scrim, the new-architecture flag the native libraries read, app data
 * staying out of every phone backup and transfer, and the one network security config every build type uses (specs/app-links/spec.md "The Android app verifies and delivers app links";
 * specs/native-release-config/spec.md "Store builds carry no cleartext exception" as beta-1 D20
 * amends it, "The iOS app declares its export, device and permission surface" Android portrait
 * sentence; design D4, D5). Pure text reading, no shelling out, so it runs in the Linux
 * devcontainer gate (chains.md's suite-portability rule).
 */

import fs from 'node:fs';
import path from 'node:path';

export const ANDROID_MANIFEST_PATH = 'android/app/src/main/AndroidManifest.xml';
export const ANDROID_MAIN_NETWORK_CONFIG_PATH = 'android/app/src/main/res/xml/network_security_config.xml';
export const ANDROID_DATA_EXTRACTION_RULES_PATH = 'android/app/src/main/res/xml/data_extraction_rules.xml';
export const ANDROID_MAIN_ACTIVITY_PATH = 'android/app/src/main/java/com/whim/MainActivity.kt';
export const ANDROID_GRADLE_PROPERTIES_PATH = 'android/gradle.properties';
/** The least time `MainActivity`'s scrim walk may keep looking for an unwatched window's Modal host. */
const SCRIM_WALK_FLOOR_MS = 1000;
/** The fewest drawing checks `MainActivity`'s scrim walk may spend on an unwatched window: a check
 *  runs only when something draws, so a floor this size outlasts a stall, not just idle time. */
const SCRIM_WALK_CHECKS_FLOOR = 30;
const ANDROID_SOURCE_SETS_DIR = 'android/app/src';

export interface AndroidProjectFinding {
  readonly file: string;
  readonly message: string;
}

/** The file's text with XML comments removed, or `undefined` when it doesn't exist. */
function readXml(repoRoot: string, relPath: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return undefined;
    throw err;
  }
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

/** `.MainActivity`'s opening-tag attributes and element body, or `undefined`. */
function findMainActivity(manifest: string): { attrs: string; body: string } | undefined {
  for (const m of manifest.matchAll(/<activity\b([^>]*)>([\s\S]*?)<\/activity>/g)) {
    if (/android:name="\.MainActivity"/.test(m[1])) {
      return { attrs: m[1], body: m[2] };
    }
  }
  return undefined;
}

/** The first `<intent-filter>` in `activityBody` whose action is VIEW, or `undefined`. */
function findViewIntentFilter(activityBody: string): { attrs: string; body: string } | undefined {
  for (const m of activityBody.matchAll(/<intent-filter([^>]*)>([\s\S]*?)<\/intent-filter>/g)) {
    if (m[2].includes('android.intent.action.VIEW')) {
      return { attrs: m[1], body: m[2] };
    }
  }
  return undefined;
}

/** `MainActivity` handles a font-size change and a light/dark switch in place (MainActivity.kt
 *  re-reads both), and leaves a display-size change to Android's default, recreating it. */
function configChangesProblems(activityAttrs: string): string[] {
  const configChanges = new Set((/android:configChanges="([^"]*)"/.exec(activityAttrs)?.[1] ?? '').split('|'));
  const problems: string[] = [];
  for (const [change, why] of [
    ['fontScale', 'recreating the activity on a font-size change closes a running app and loses its state (issue #201)'],
    ['uiMode', 'recreating the activity on a light/dark switch closes a running app and loses its state'],
  ] as const) {
    if (!configChanges.has(change)) {
      problems.push(`MainActivity's android:configChanges must include ${change}: ${why}`);
    }
  }
  if (configChanges.has('density')) {
    problems.push(
      "MainActivity's android:configChanges must not include density: a display-size change keeps Android's default and recreates the activity, since React Native's Fabric pins the pixel density when it starts (FabricUIManagerBinding.setPixelDensity) and nothing re-lays the views out at a new density in place",
    );
  }
  return problems;
}

function checkManifest(repoRoot: string): AndroidProjectFinding[] {
  const text = readXml(repoRoot, ANDROID_MANIFEST_PATH);
  if (text === undefined) {
    return [{ file: ANDROID_MANIFEST_PATH, message: 'file not found' }];
  }
  const activity = findMainActivity(text);
  if (activity === undefined) {
    return [{ file: ANDROID_MANIFEST_PATH, message: 'no <activity android:name=".MainActivity"> found' }];
  }

  const problems: string[] = [];
  if (!/android:launchMode="singleTask"/.test(activity.attrs)) {
    problems.push('MainActivity must keep android:launchMode="singleTask"');
  }
  if (!/android:screenOrientation="portrait"/.test(activity.attrs)) {
    problems.push('MainActivity must declare android:screenOrientation="portrait"');
  }
  problems.push(...configChangesProblems(activity.attrs));

  const filter = findViewIntentFilter(activity.body);
  if (filter === undefined) {
    problems.push('MainActivity has no VIEW intent-filter for app links');
  } else {
    const required: readonly [RegExp, string][] = [
      [/<category\s+android:name="android\.intent\.category\.DEFAULT"\s*\/>/, 'the DEFAULT category'],
      [/<category\s+android:name="android\.intent\.category\.BROWSABLE"\s*\/>/, 'the BROWSABLE category'],
      [/android:scheme="https"/, 'android:scheme="https"'],
      [/android:pathPrefix="\/a\/"/, 'android:pathPrefix="/a/"'],
    ];
    if (!/android:autoVerify="true"/.test(filter.attrs)) {
      problems.push('the VIEW intent-filter must declare android:autoVerify="true"');
    }
    for (const [pattern, what] of required) {
      if (!pattern.test(filter.body)) problems.push(`the VIEW intent-filter is missing ${what}`);
    }
    if (!/android:host="\$\{whimWebHost\}"/.test(filter.body)) {
      problems.push('the VIEW intent-filter must declare android:host="${whimWebHost}", not a literal host');
    }
  }
  return problems.map((message) => ({ file: ANDROID_MANIFEST_PATH, message }));
}

/** Every place an Android app keeps data, as the platform's backup rules name them. The rules back up
 *  whatever they don't exclude, so one name left out is that place backed up. */
export const BACKUP_DOMAINS = [
  'root', 'file', 'database', 'sharedpref', 'external',
  'device_root', 'device_file', 'device_database', 'device_sharedpref',
] as const;

/** Apps and saved data stay on the phone (decision "What a phone's own backup takes"; the site and the
 *  privacy page say so): no cloud backup and no move to a new phone. `allowBackup="false"` alone
 *  leaves the second open from Android 12 on, where phone makers may move app data all the same. */
function checkBackups(repoRoot: string): AndroidProjectFinding[] {
  const application = /<application\b([^>]*)>/.exec(readXml(repoRoot, ANDROID_MANIFEST_PATH) ?? '')?.[1] ?? '';
  const findings = [
    'android:allowBackup="false"',
    'android:fullBackupContent="false"',
    'android:dataExtractionRules="@xml/data_extraction_rules"',
  ]
    .filter((attribute) => !application.includes(attribute))
    .map((attribute) => ({ file: ANDROID_MANIFEST_PATH, message: `<application> must declare ${attribute}` }));

  const rules = readXml(repoRoot, ANDROID_DATA_EXTRACTION_RULES_PATH);
  if (rules === undefined) return [...findings, { file: ANDROID_DATA_EXTRACTION_RULES_PATH, message: 'file not found' }];
  const problems = /<include\b/.test(rules) ? ['must include nothing: an <include> backs that up'] : [];
  for (const section of ['cloud-backup', 'device-transfer']) {
    const body = new RegExp(String.raw`<${section}\b[^>]*>([\s\S]*?)</${section}>`).exec(rules)?.[1] ?? '';
    const missing = BACKUP_DOMAINS.filter((domain) => !body.includes(`<exclude domain="${domain}" path="." />`));
    if (missing.length > 0) problems.push(`<${section}> must exclude all of ${missing.join(', ')}`);
  }
  return [...findings, ...problems.map((message) => ({ file: ANDROID_DATA_EXTRACTION_RULES_PATH, message }))];
}

/** The config every build type uses (beta-1 design D20): cleartext permitted at the base, so a user's own
 *  server on a LAN IP is reachable (a <domain> can't name an arbitrary address), and no
 *  <domain-config> overriding it. The launcher's address rule is the guard against plain http to
 *  a public host; the sandbox's CSP keeps mini-app bundles off the network either way. */
function checkMainNetworkConfig(repoRoot: string): AndroidProjectFinding[] {
  const text = readXml(repoRoot, ANDROID_MAIN_NETWORK_CONFIG_PATH);
  if (text === undefined) {
    return [{ file: ANDROID_MAIN_NETWORK_CONFIG_PATH, message: 'file not found' }];
  }
  const problems: string[] = [];
  const base = /<base-config\b([^>]*)>/.exec(text);
  if (base === null || !/cleartextTrafficPermitted\s*=\s*"true"/.test(base[1])) {
    problems.push('the network security config\'s <base-config> must set cleartextTrafficPermitted="true", so a user\'s own LAN server is reachable');
  }
  if (/<domain-config\b/.test(text)) {
    problems.push('the network security config must carry no <domain-config>: per-host rules would override the base for those hosts');
  }
  return problems.map((message) => ({ file: ANDROID_MAIN_NETWORK_CONFIG_PATH, message }));
}

/** A network security config under any other source set (`debug`, `offline`, ...) replaces main's
 *  whole file in that build type, so every build type must use main's (beta-1 design D20). */
function checkVariantNetworkConfigs(repoRoot: string): AndroidProjectFinding[] {
  const sourceSets = path.join(repoRoot, ANDROID_SOURCE_SETS_DIR);
  if (!fs.existsSync(sourceSets)) return [];
  return fs
    .readdirSync(sourceSets, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'main')
    .map((entry) => `${ANDROID_SOURCE_SETS_DIR}/${entry.name}/res/xml/network_security_config.xml`)
    .filter((file) => fs.existsSync(path.join(repoRoot, file)))
    .map((file) => ({ file, message: `a build-variant network security config would replace ${ANDROID_MAIN_NETWORK_CONFIG_PATH} in that build type; delete it` }));
}

/** The index past the block comment opening at `start`, nested as Kotlin (and Swift) nest them. */
export function blockCommentEnd(text: string, start: number): number {
  let depth = 0;
  let i = start;
  do {
    if (text.startsWith('/*', i)) {
      depth += 1;
      i += 2;
    } else if (text.startsWith('*/', i)) {
      depth -= 1;
      i += 2;
    } else {
      i += 1;
    }
  } while (depth > 0 && i < text.length);
  return i;
}

/** The index past the string or character literal opening at `start`. */
function literalEnd(text: string, start: number): number {
  if (text.startsWith('"""', start)) {
    const close = text.indexOf('"""', start + 3);
    return close === -1 ? text.length : close + 3;
  }
  const quote = text[start];
  let i = start + 1;
  while (i < text.length && text[i] !== quote && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
  return i + 1;
}

/** Kotlin source with its comments removed (line and block, nested as Kotlin nests them) and its
 *  string and character literals emptied, so a commented-out call doesn't count and a brace inside
 *  a string can't unbalance a body. A plain scan, no backtracking regexes. String templates aren't
 *  parsed: a string nested in a template (`"${f("/*")}"`) ends the outer literal early, so what
 *  follows reads as code or a comment; that can only drop code, so the check fails closed. */
function kotlinCode(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('//', i)) {
      const lineEnd = text.indexOf('\n', i);
      i = lineEnd === -1 ? text.length : lineEnd;
    } else if (text.startsWith('/*', i)) {
      i = blockCommentEnd(text, i);
      out += ' ';
    } else if (text[i] === '"' || text[i] === "'") {
      i = literalEnd(text, i);
      out += '""';
    } else {
      out += text[i];
      i += 1;
    }
  }
  return out;
}

/** The index of the bracket closing the one at `open`, or `undefined`. */
function closingBracket(code: string, open: number): number | undefined {
  const opener = code[open];
  const closer = opener === '(' ? ')' : '}';
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === opener) depth += 1;
    else if (code[i] === closer) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return undefined;
}

/** The block body of the function `name`, or `undefined` when it has none. */
function kotlinFunction(code: string, name: string): { body: string } | undefined {
  const declaration = new RegExp(String.raw`\bfun ${name}\(`).exec(code);
  if (declaration === null) return undefined;
  const params = closingBracket(code, declaration.index + declaration[0].length - 1);
  if (params === undefined) return undefined;
  for (let i = params + 1; i < code.length; i += 1) {
    if (code[i] === '=') return undefined;
    if (code[i] === '{') {
      const end = closingBracket(code, i);
      return end === undefined ? undefined : { body: code.slice(i, end + 1) };
    }
  }
  return undefined;
}

/** The bodies of the `addOnPreDrawListener { … }` lambdas in `body`, and `body` with them blanked. */
function preDrawListeners(body: string): { lambdas: string[]; rest: string } {
  const lambdas: string[] = [];
  let rest = '';
  let from = 0;
  const opener = /\.addOnPreDrawListener\s*\{/g;
  for (let found = opener.exec(body); found !== null; found = opener.exec(body)) {
    const open = found.index + found[0].length - 1;
    const close = closingBracket(body, open);
    if (close === undefined) break;
    lambdas.push(body.slice(open, close + 1));
    rest += body.slice(from, open);
    from = close + 1;
    opener.lastIndex = from;
  }
  return { lambdas, rest: rest + body.slice(from) };
}

/** `MainActivity` turns off the contrast scrim Android draws under a transparent 3-button
 *  navigation bar, which React Native's edge to edge turns on for the activity and for every
 *  Modal's dialog: without it a lighter band (darker in dark) sits under every page's `bg` and every
 *  sheet. So the clearing function must exist, the activity must clear its own window as it is
 *  created, and the dialog walk must run before each of the activity's frames (its pre-draw
 *  listener), follow each host into its dialog (where nested hosts live), and give each dialog a
 *  pre-draw listener that clears the dialog's window and runs the walk again (a sheet opened from a
 *  sheet). The listing must skip a window only once its dialog is watched (`scrimWatched`, or both a
 *  time budget of at least `SCRIM_WALK_FLOOR_MS` and a checks budget of at least
 *  `SCRIM_WALK_CHECKS_FLOOR` are spent): a window merely seen once may be a preallocated
 *  Modal's dialog whose host isn't in the tree yet. Each call is looked for where it must sit, not anywhere in the function. Comments
 *  are dropped, so a commented-out call fails. */
function checkNavigationBarScrim(repoRoot: string): AndroidProjectFinding[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(repoRoot, ANDROID_MAIN_ACTIVITY_PATH), 'utf8');
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return [{ file: ANDROID_MAIN_ACTIVITY_PATH, message: 'file not found' }];
    throw err;
  }
  const code = kotlinCode(text);
  const problems: string[] = checkNavigationBarIcons(code);
  const clear = kotlinFunction(code, 'clearNavigationBarScrim');
  if (clear === undefined || !/\.isNavigationBarContrastEnforced\s*=\s*false\b/.test(clear.body)) {
    problems.push('MainActivity must define clearNavigationBarScrim(window), setting isNavigationBarContrastEnforced = false: with 3-button navigation Android otherwise draws a contrast band under the page');
  }
  const onCreate = kotlinFunction(code, 'onCreate');
  if (onCreate === undefined || !/\bclearNavigationBarScrim\(window\)/.test(onCreate.body)) {
    problems.push('MainActivity.onCreate must call clearNavigationBarScrim(window): React Native turns the activity\'s scrim on as it starts');
  }
  const activityListeners = onCreate === undefined ? [] : preDrawListeners(onCreate.body).lambdas;
  if (!activityListeners.some((lambda) => /\bclearDialogNavigationBarScrims\(/.test(lambda))) {
    problems.push('MainActivity.onCreate must add a pre-draw listener to the activity\'s window that calls clearDialogNavigationBarScrims, or a dialog shown after the first frame keeps its scrim');
  }
  const watch = kotlinFunction(code, 'watchDialogScrims');
  const dialogListeners = watch === undefined ? { lambdas: [], rest: '' } : preDrawListeners(watch.body);
  if (!dialogListeners.lambdas.some((lambda) => /\bclearNavigationBarScrim\(/.test(lambda))) {
    problems.push('MainActivity.watchDialogScrims must add a pre-draw listener to each dialog that calls clearNavigationBarScrim on the dialog\'s window: React Native turns a dialog\'s scrim on each time it applies the Modal\'s props');
  }
  if (!dialogListeners.lambdas.some((lambda) => /\bclearDialogNavigationBarScrims\(/.test(lambda))) {
    problems.push('MainActivity.watchDialogScrims must add a pre-draw listener to each dialog that calls clearDialogNavigationBarScrims: a sheet opened from a sheet shows over the first, never before an activity frame');
  }
  const decorNames = new Set([...dialogListeners.rest.matchAll(/\bval (\w+)\s*=\s*[\w.?]*\.decorView\b/g)].map((m) => m[1]));
  const intoDialog = [...dialogListeners.rest.matchAll(/\bwatchDialogScrims\(([\w.?]+)\)/g)].some(
    ([, arg]) => decorNames.has(arg) || arg.endsWith('.decorView'),
  );
  if (!intoDialog) {
    problems.push('MainActivity.watchDialogScrims must walk on into each dialog\'s decor view: a Modal inside another\'s content has its host there');
  }
  problems.push(...checkScrimListing(code));
  return problems.map((message) => ({ file: ANDROID_MAIN_ACTIVITY_PATH, message }));
}

/** The window listing behind the dialog walk: it walks while a window is unwatched, keeps walking
 *  for a window until its dialog is watched, and gives up on one only once both its time since first
 *  listed (read off `SystemClock.uptimeMillis()`) reaches `SCRIM_WALK_MS`, at least
 *  `SCRIM_WALK_FLOOR_MS`, and its checks reach `SCRIM_WALK_CHECKS`, at least `SCRIM_WALK_CHECKS_FLOOR`:
 *  `<elapsed> >= SCRIM_WALK_MS && <checks> >= SCRIM_WALK_CHECKS`, in either order. */
function checkScrimListing(code: string): string[] {
  const problems: string[] = [];
  const dialogs = kotlinFunction(code, 'clearDialogNavigationBarScrims');
  if (dialogs === undefined || !/\bwatchDialogScrims\(/.test(dialogs.body)) {
    problems.push('MainActivity must define clearDialogNavigationBarScrims, listing the activity\'s windows and calling watchDialogScrims while one is unwatched');
  }
  if (dialogs !== undefined && !/\broot\s+in\s+scrimWatched\b|(?<!!)\bscrimWatched\.containsKey\(\s*root\s*\)/.test(dialogs.body)) {
    problems.push('MainActivity.clearDialogNavigationBarScrims must keep walking for a window until its dialog is in scrimWatched (or its time budget is spent), never stop once it has listed it: React Native can show a preallocated Modal\'s dialog frames before its host is in the tree');
  }
  const budget = /\bconst val SCRIM_WALK_MS\s*=\s*(\d+)L?\b/.exec(code);
  if (budget === null || Number(budget[1]) < SCRIM_WALK_FLOOR_MS) {
    problems.push(`MainActivity must declare const val SCRIM_WALK_MS of at least ${SCRIM_WALK_FLOOR_MS} ms: a shorter walk ends before a slow render inserts a preallocated Modal's host, and its sheet keeps the band`);
  }
  const checks = /\bconst val SCRIM_WALK_CHECKS\s*=\s*(\d+)\b/.exec(code);
  if (checks === null || Number(checks[1]) < SCRIM_WALK_CHECKS_FLOOR) {
    problems.push(`MainActivity must declare const val SCRIM_WALK_CHECKS of at least ${SCRIM_WALK_CHECKS_FLOOR}: a time budget alone counts idle seconds, so a Modal's host held back by a stalled JS thread lands after the walk and its sheet keeps the band`);
  }
  const elapsed = String.raw`[\w.]+\s*-\s*[\w.]+\s*>=?\s*SCRIM_WALK_MS\b`;
  const counted = String.raw`[\w.]+\s*>=?\s*SCRIM_WALK_CHECKS\b`;
  const bothSpent = new RegExp(String.raw`${elapsed}\s*&&\s*${counted}|${counted}\s*&&\s*${elapsed}`);
  if (dialogs !== undefined && !(bothSpent.test(dialogs.body) && /\bSystemClock\.uptimeMillis\(\)/.test(dialogs.body))) {
    problems.push('MainActivity.clearDialogNavigationBarScrims must stop walking for an unwatched window only once both budgets are spent: the time since it was first listed (SystemClock.uptimeMillis()) >= SCRIM_WALK_MS && its checks >= SCRIM_WALK_CHECKS. Time alone counts idle seconds while a stalled JS thread holds a Modal\'s host back; checks alone are spent in a fraction of a second by several windows drawing');
  }
  return problems;
}

/** The expression assigned to `isAppearanceLightNavigationBars` in `body`, a local `val` it names
 *  replaced by that val's initialiser, or `undefined` when there is no such assignment. */
function navigationBarsAssignment(body: string): string | undefined {
  const assigned = /\.isAppearanceLightNavigationBars\s*=\s*([^\n;]+)/.exec(body)?.[1].trim();
  if (assigned === undefined || !/^\w+$/.test(assigned)) return assigned;
  return new RegExp(String.raw`\bval ${assigned}\s*=\s*([^\n;]+)`).exec(body)?.[1].trim() ?? assigned;
}

/** With the scrim off the navigation bar shows what is under it, so `MainActivity` sets its icons
 *  from that, never from the phone's night mode alone. On the activity's window that is the page
 *  the status bar is over (a running app's frame keeps its scheme when the phone switches), so
 *  `matchNavigationBarToStatusBar` copies the status bar's appearance and runs before each of the
 *  activity's frames; on a Modal's dialog it is the overlay, in the shell's scheme, so each watched
 *  dialog's pre-draw listener runs `matchNavigationBarToShellScheme`. No other code may set the
 *  navigation bar's appearance through `isAppearanceLightNavigationBars`: the night-mode assignment
 *  in `onConfigurationChanged` is the regression (white icons on a light frame over a dark phone).
 *  The one other writer is `agreeBarAppearance`, which copies the bars' appearance between the legacy
 *  flags and the platform's store on API 31-34 (where React Native and the keyboard controller write
 *  different stores); the activity's listener runs it on both sides of the match, so the match reads
 *  the agreed status bar and its result reaches the platform. */
function checkNavigationBarIcons(code: string): string[] {
  const problems: string[] = [];
  const match = kotlinFunction(code, 'matchNavigationBarToStatusBar');
  const copied = match === undefined ? undefined : navigationBarsAssignment(match.body);
  if (copied === undefined || !/\bisAppearanceLightStatusBars\b/.test(copied)) {
    problems.push('MainActivity must define matchNavigationBarToStatusBar, setting isAppearanceLightNavigationBars from isAppearanceLightStatusBars: the navigation bar shows the page the status bar is over, a running app\'s frame included');
  }
  const onCreate = kotlinFunction(code, 'onCreate');
  const activityListeners = onCreate === undefined ? [] : preDrawListeners(onCreate.body).lambdas;
  if (!activityListeners.some((lambda) => /\bmatchNavigationBarToStatusBar\(/.test(lambda))) {
    problems.push('MainActivity.onCreate must add a pre-draw listener to the activity\'s window that calls matchNavigationBarToStatusBar: the JS StatusBar\'s style changes with the page, and the navigation bar\'s icons must follow it');
  }
  const bracketed = /\bagreeBarAppearance\(\)[\s\S]*\bmatchNavigationBarToStatusBar\([\s\S]*\bagreeBarAppearance\(\)/;
  if (!activityListeners.some((lambda) => bracketed.test(lambda))) {
    problems.push('MainActivity.onCreate\'s pre-draw listener must call agreeBarAppearance() before and after matchNavigationBarToStatusBar: the status bar is read from the store the JS StatusBar last wrote, and the navigation bar\'s copy must reach the platform');
  }
  const agree = kotlinFunction(code, 'agreeBarAppearance');
  const gated = agree !== undefined &&
    /\bSDK_INT\s*<\s*Build\.VERSION_CODES\.S\b\s*\|\|\s*Build\.VERSION\.SDK_INT\s*>\s*Build\.VERSION_CODES\.UPSIDE_DOWN_CAKE\s*\)\s*return\b/.test(agree.body);
  if (!gated) {
    problems.push('MainActivity must define agreeBarAppearance, returning below API 31 and above API 34: React Native writes the platform appearance only from 31, and androidx writes it from 35, so only 31-34 have two stores to agree');
  }
  const watch = kotlinFunction(code, 'watchDialogScrims');
  const dialogListeners = watch === undefined ? [] : preDrawListeners(watch.body).lambdas;
  if (!dialogListeners.some((lambda) => /\bmatchNavigationBarToShellScheme\(/.test(lambda))) {
    problems.push('MainActivity.watchDialogScrims must add a pre-draw listener to each dialog that calls matchNavigationBarToShellScheme: a sheet is drawn in the shell\'s scheme, whatever the frame under it');
  }
  const owners = ['matchNavigationBarToStatusBar', 'matchNavigationBarToShellScheme'].map((name) => kotlinFunction(code, name)?.body ?? '');
  const elsewhere = owners.reduce((rest, body) => (body === '' ? rest : rest.replace(body, '')), code);
  if (/\.isAppearanceLightNavigationBars\s*=(?!=)/.test(elsewhere)) {
    problems.push('MainActivity must set isAppearanceLightNavigationBars only in matchNavigationBarToStatusBar and matchNavigationBarToShellScheme: set from the night mode elsewhere (onConfigurationChanged), a light frame over a dark phone gets white icons');
  }
  return problems;
}

/** Every finding across the manifest, MainActivity and the network security configs. Empty means the project passes. */
/** `newArchEnabled=true` in the project's Gradle properties, where a `#` line is a comment and the
 *  last assignment of a key wins. React Native ignores the flag, but the native libraries named
 *  beside it in that file read it `== "true"` and otherwise build for the old architecture, which
 *  this app does not run. */
function checkNewArchitecture(repoRoot: string): AndroidProjectFinding[] {
  const file = ANDROID_GRADLE_PROPERTIES_PATH;
  const absolute = path.join(repoRoot, file);
  const lines = fs.existsSync(absolute) ? fs.readFileSync(absolute, 'utf8').split('\n') : [];
  let value: string | undefined;
  for (const line of lines) {
    const [key, ...rest] = line.split('=');
    if (key.trim() === 'newArchEnabled') value = rest.join('=').trim();
  }
  if (value === 'true') return [];
  const found = value === undefined ? 'it is missing' : `it is "${value}"`;
  return [{ file, message: `newArchEnabled must be true, and ${found}: libraries that read it (react-native-webview, react-native-mmkv and others) would build for the old architecture` }];
}

export function checkAndroidProject(repoRoot: string): AndroidProjectFinding[] {
  return [
    ...checkNewArchitecture(repoRoot),
    ...checkManifest(repoRoot),
    ...checkBackups(repoRoot),
    ...checkNavigationBarScrim(repoRoot),
    ...checkMainNetworkConfig(repoRoot),
    ...checkVariantNetworkConfigs(repoRoot),
  ];
}
