/** installed-webview — the one place the `WhimWebView` native module meets `webview-floor`. */
import { Platform } from 'react-native';
import NativeWhimWebView from '../../native/NativeWhimWebView';
import { webViewStanding, type WebViewStanding } from './webview-floor';

/** Whether this phone's WebView may run an app now. Creates no WebView. */
export const installedWebView = (): WebViewStanding => webViewStanding(Platform.OS, NativeWhimWebView ?? null);
