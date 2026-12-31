// ─────────────────────────────────────────────────────────────────────────────
// NativeWhimWebView — codegen spec for the in-repo Android WebView TurboModule (spec app-launcher
// "Below the oldest supported WebView no app runs").
// ─────────────────────────────────────────────────────────────────────────────
// Which WebView this phone would run a mini-app in, asked before one is created: `webview-floor.ts`
// decides whether it is recent enough. And focus, kept out of the WebView that waits unseen
// (`MiniAppView.tsx`), which no React Native prop can do on Android. Android only: iOS's WebView is
// part of the system, has no version of its own, and has no implementation here.
import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

export interface Spec extends TurboModule {
  /** The package Android takes its WebView from now (Android System WebView, Chrome, or a phone
   *  maker's build), and its version name as installed. Starts no WebView. `null` when Android names
   *  none (none installed, or one being updated at this moment). */
  provider(): { packageName: string; versionName: string } | null;
  /** The user agent the WebView itself reports. Loads the WebView's code into this process, so it is
   *  asked only when `provider`'s version name says nothing. `null` when the WebView can't be loaded. */
  userAgent(): string | null;
  /** Keeps keyboard and D-pad focus out of everything inside the view tagged `viewTag`, or lets it in
   *  again. Fire-and-forget: a view not attached yet is tried again over the next frames. */
  setFocusBlocked(viewTag: number, blocked: boolean): void;
}

// `get` (not `getEnforcing`): iOS, which has no implementation, resolves to null.
export default TurboModuleRegistry.get<Spec>('WhimWebView');
