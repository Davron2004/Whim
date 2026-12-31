/**
 * webview-floor — the oldest Android System WebView Whim runs an app in, and whether this phone's is
 * recent enough (spec app-launcher "Below the oldest supported WebView no app runs"). iOS's WebView is
 * part of the system and has no floor here.
 *
 * The version is the installed provider's version name, which Android's WebView update service answers
 * without loading any WebView code. Android may take its WebView from Android System WebView, from
 * Chrome or from a phone maker's build, and only Chromium's own naming (`<major>.0.<build>.<patch>`)
 * says which Chromium that is. Any other name proves nothing, so the WebView is asked for its user
 * agent, which names its Chromium.
 *
 * Only a known old version is refused. A WebView that loads and says no version opens apps: a maker's
 * build Whim can't read is far likelier recent than ancient, and refusing it would take away every app
 * with nothing the person could do. A WebView that can't be loaded at all is no such case: creating
 * one would bring Whim down with it.
 *
 * Pure: no `react-native` import, so Node suites load it directly. `installed-webview.ts` is the one
 * place that reads the phone.
 */
import { log } from '../logging';
import { CHANNELS } from '../logging/channels';
import { messageOf } from '../logging/message-of';
import { playListing, type StoreListing } from './release-config';

/** The oldest Chromium an app may run in: the oldest one every example ran in and every containment
 *  layer but `Connection-Allowlist` (Chromium 153, decision #92) was measured to hold in. WebView 91's
 *  renderer crashes as an app opens (#249). Raising it here is all a higher floor takes. */
export const MIN_WEBVIEW_CHROMIUM = 109;

/** What the `WhimWebView` native module answers (`NativeWhimWebView`). */
export interface WebViewSource {
  provider(): { packageName: string; versionName: string } | null;
  /** `null` when this phone's WebView can't be loaded. */
  userAgent(): string | null;
}

/** What the person updates: Chrome where Android takes its WebView from it (Android 7 to 9, mostly),
 *  else Android System WebView, also when the phone names none or a maker's own build. */
export interface WebViewComponent {
  readonly name: 'Android System WebView' | 'Google Chrome';
  readonly listing: StoreListing;
}

export type WebViewStanding = { readonly ok: true } | { readonly ok: false; readonly update: WebViewComponent };

const SYSTEM_WEBVIEW: WebViewComponent = { name: 'Android System WebView', listing: playListing('com.google.android.webview') };
const CHROME: WebViewComponent = { name: 'Google Chrome', listing: playListing('com.android.chrome') };

const CHROMIUM_VERSION_NAME = /^(\d+)\.0\.\d{4,}\.\d+/;
const CHROMIUM_IN_USER_AGENT = /\bChrome\/(\d+)\./;

function majorIn(text: string | null | undefined, pattern: RegExp): number | null {
  const found = typeof text === 'string' ? pattern.exec(text) : null;
  return found === null ? null : Number(found[1]);
}

/** `read`'s answer, or `undefined` when the call itself failed, which says nothing about the WebView. */
function answerOf<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (err) {
    log.warn(CHANNELS.app, 'webview version unreadable', { message: messageOf(err) });
    return undefined;
  }
}

/** Whether an app may open on this phone now. Read again at each open: the WebView is updated while
 *  Whim runs. */
export function webViewStanding(os: string, source: WebViewSource | null): WebViewStanding {
  if (os !== 'android' || source === null) return { ok: true };
  const provider = answerOf(() => source.provider());
  const named = majorIn(provider?.versionName, CHROMIUM_VERSION_NAME);
  const userAgent = named === null ? answerOf(() => source.userAgent()) : undefined;
  const chromium = named ?? majorIn(userAgent, CHROMIUM_IN_USER_AGENT);
  const loads = userAgent !== null;
  if (loads && (chromium === null || chromium >= MIN_WEBVIEW_CHROMIUM)) return { ok: true };
  log.warn(CHANNELS.app, 'webview too old for apps', { package: provider?.packageName, version: provider?.versionName, chromium, loads, minimum: MIN_WEBVIEW_CHROMIUM });
  return { ok: false, update: provider?.packageName === 'com.android.chrome' ? CHROME : SYSTEM_WEBVIEW };
}
