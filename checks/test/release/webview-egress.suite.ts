/**
 * Source checks for the native half of sandbox-egress (decision #92): every Android WebView page is
 * served as a response carrying `Connection-Allowlist: ()`, and only once the dead proxy is applied.
 * Every case mutates the real files, so the guard is always tried against the code that ships.
 */

import fs from 'node:fs';
import path from 'node:path';
import { assert, test } from '../harness';
import {
  ANDROID_NETWORK_DENY_MANAGER_PATH,
  lexKotlin,
  maskComments,
  type NativeNetworkDenyFinding,
} from './native-network-deny.suite';
import { ANDROID_MAIN_FRAME_WEBVIEW_PATH, LIBRARY_ANDROID_WEBVIEW_PATH } from './webview-main-frame.suite';

const WEBVIEW_DIR = 'android/app/src/main/java/com/whim/webview';
const DEAD_PROXY_PATH = `${WEBVIEW_DIR}/DeadProxy.kt`;
const PAGE_CLIENT_PATH = `${WEBVIEW_DIR}/RuntimePageClient.kt`;
const LIBRARY_DIR = 'node_modules/react-native-webview/android/src';
const LIBRARY_MANAGER_IMPL_PATH = LIBRARY_ANDROID_WEBVIEW_PATH.replace('RNCWebView.java', 'RNCWebViewManagerImpl.kt');
const LIBRARY_MANAGER_PATH = `${LIBRARY_DIR}/newarch/com/reactnativecommunity/webview/RNCWebViewManager.java`;

type ReadFile = (file: string) => string;
const readRepo: ReadFile = (file) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
const squash = (text: string): string => text.replaceAll(/\s+/g, ' ');

function checkWebViewEgress(read: ReadFile): NativeNetworkDenyFinding[] {
  const findings: NativeNetworkDenyFinding[] = [];
  // `text` keeps string literals (comments blanked); `code` blanks both, so no literal can pose as code.
  const text = (file: string): string => squash(maskComments(read(file)));
  const code = (file: string): string => squash(lexKotlin(read(file)).code);
  const need = (file: string, holds: boolean, message: string): void => {
    if (!holds) findings.push({ file, message });
  };

  const proxyText = text(DEAD_PROXY_PATH);
  const proxyCode = code(DEAD_PROXY_PATH);
  need(DEAD_PROXY_PATH, proxyText.includes('const val NOWHERE = "127.0.0.1:1"'), 'the proxy must be loopback port 1, where nothing can listen');
  need(DEAD_PROXY_PATH, proxyCode.includes('ProxyConfig.Builder().addProxyRule(NOWHERE).removeImplicitRules().build()'),
    'the proxy config must be the one dead rule, with the implicit loopback and link-local bypass removed');
  need(DEAD_PROXY_PATH, (proxyCode.match(/applied = true/g) ?? []).length === 1
    && /setProxyOverride\(config, ContextCompat\.getMainExecutor\(context\)\) \{ applied = true waiting\.forEach \{ it\(\) \}/.test(proxyCode),
  'pages may be released only by the platform’s own confirmation that the proxy is applied');
  need(DEAD_PROXY_PATH, (proxyCode.match(/\bready\(\)/g) ?? []).length === 1 && proxyCode.includes('if (applied) { ready() return }'),
    'a page asked for before the proxy is applied must wait');
  need(DEAD_PROXY_PATH, /if \(!WebViewFeature\.isFeatureSupported\(WebViewFeature\.PROXY_OVERRIDE\)\) \{ Log\.e\([^)]*\) return \}/.test(proxyCode),
    'without PROXY_OVERRIDE no page may load');

  need(PAGE_CLIENT_PATH, onlyHeaderValue(text(PAGE_CLIENT_PATH), 'Connection-Allowlist', '()'), 'the page must be served with an empty Connection-Allowlist');
  need(PAGE_CLIENT_PATH, onlyHeaderValue(text(PAGE_CLIENT_PATH), 'Content-Security-Policy', 'sandbox allow-scripts'),
    'the page must be served sandboxed: with an origin of its own, no mini-app hears an answer to a capability call');
  need(PAGE_CLIENT_PATH, code(PAGE_CLIENT_PATH).includes(', HEADERS, page.byteInputStream())'), 'the page response must carry HEADERS');
  need(PAGE_CLIENT_PATH, /const val PAGE_URL = "http:\/\/[a-z-]+\.invalid\/"/.test(text(PAGE_CLIENT_PATH)),
    'the page URL must be an insecure-context `.invalid` host');

  need(ANDROID_MAIN_FRAME_WEBVIEW_PATH,
    /override fun loadDataWithBaseURL\([^)]*\) \{ pageClient\.html = data DeadProxy\.whenApplied\(context\) \{ loadUrl\(RuntimePageClient\.PAGE_URL\) \} \}/
      .test(code(ANDROID_MAIN_FRAME_WEBVIEW_PATH)),
    'loadDataWithBaseURL must hand the HTML to the page client and load its URL once the proxy is applied');
  need(ANDROID_NETWORK_DENY_MANAGER_PATH,
    /override fun addEventEmitters\([^)]*\) \{ val webView = view\.webView as MainFrameOnlyWebView webView\.webViewClient = webView\.pageClient \}/
      .test(code(ANDROID_NETWORK_DENY_MANAGER_PATH)),
    'the manager must install the page client on every WebView');

  for (const entry of fs.readdirSync(path.join(process.cwd(), WEBVIEW_DIR))) {
    const file = `${WEBVIEW_DIR}/${entry}`;
    need(file, !/clearProxyOverride|addDirect|addBypassRule|bypassSimpleHostnames/.test(code(file)), 'nothing may lift or bypass the dead proxy');
  }

  // The two library seams this rides on.
  need(LIBRARY_MANAGER_IMPL_PATH, /if \(source\.hasKey\("html"\)\) \{[^}]*view\.loadDataWithBaseURL\(/.test(text(LIBRARY_MANAGER_IMPL_PATH)),
    'react-native-webview must load an html source through loadDataWithBaseURL; MainFrameOnlyWebView relies on it');
  need(LIBRARY_MANAGER_PATH, (code(LIBRARY_MANAGER_PATH).match(/setWebViewClient\(/g) ?? []).length === 1
    && /void addEventEmitters\([^)]*\) \{ view\.getWebView\(\)\.setWebViewClient\(new RNCWebViewClient\(\)\); \}/.test(code(LIBRARY_MANAGER_PATH)),
  'react-native-webview must install its client only in addEventEmitters; NetworkDeniedWebViewManager overrides it');
  return findings;
}

/** The header has this value, and no other value is given for it. */
function onlyHeaderValue(source: string, header: string, value: string): boolean {
  return source.includes(`"${header}" to "${value}"`) && source.split(`"${header}"`).length === 2;
}

interface Mutation { readonly name: string; readonly file: string; readonly from: string; readonly to: string }

/** Findings for the repository with one edit applied. */
function findingsAfter(mutation: Mutation): NativeNetworkDenyFinding[] {
  const original = readRepo(mutation.file);
  assert(original.includes(mutation.from), `the mutation's text is no longer in ${mutation.file}: ${mutation.from}`);
  const mutated = original.replace(mutation.from, () => mutation.to);
  return checkWebViewEgress((file) => (file === mutation.file ? mutated : readRepo(file)));
}

const MUTATIONS: readonly Mutation[] = [
  { name: 'a proxy something could listen on fails', file: DEAD_PROXY_PATH, from: '"127.0.0.1:1"', to: '"127.0.0.1:8888"' },
  { name: 'keeping the implicit bypass rules fails', file: DEAD_PROXY_PATH, from: '.removeImplicitRules()', to: '' },
  { name: 'a direct fallback fails', file: DEAD_PROXY_PATH, from: '.removeImplicitRules()', to: '.addDirect().removeImplicitRules()' },
  {
    name: 'releasing pages without waiting for the proxy fails', file: DEAD_PROXY_PATH,
    from: '    requested = true\n', to: '    requested = true\n    applied = true\n',
  },
  {
    name: 'loading a page where the proxy is unsupported fails', file: DEAD_PROXY_PATH,
    from: '      return\n    }\n    val config', to: '      ready()\n      return\n    }\n    val config',
  },
  { name: 'dropping the unsupported branch fails', file: DEAD_PROXY_PATH, from: '      return\n    }\n    val config', to: '    }\n    val config' },
  { name: 'dropping the allowlist header fails', file: PAGE_CLIENT_PATH, from: '"Connection-Allowlist" to "()",', to: '' },
  { name: 'a page with an origin of its own fails', file: PAGE_CLIENT_PATH, from: '"Content-Security-Policy" to "sandbox allow-scripts",', to: '' },
  { name: 'a sandbox that keeps the page’s origin fails', file: PAGE_CLIENT_PATH, from: '"sandbox allow-scripts"', to: '"sandbox allow-scripts allow-same-origin"' },
  { name: 'an allowlist that permits the page’s own origin fails', file: PAGE_CLIENT_PATH, from: 'to "()"', to: 'to "(response-origin)"' },
  { name: 'a report-only allowlist fails', file: PAGE_CLIENT_PATH, from: '"Connection-Allowlist" to', to: '"Connection-Allowlist-Report-Only" to' },
  { name: 'a response without the headers fails', file: PAGE_CLIENT_PATH, from: '"OK", HEADERS,', to: '"OK", mapOf(),' },
  { name: 'a secure-context page URL fails', file: PAGE_CLIENT_PATH, from: '"http://', to: '"https://' },
  {
    name: 'loading the HTML the stock way fails', file: ANDROID_MAIN_FRAME_WEBVIEW_PATH,
    from: '    DeadProxy.whenApplied(context) { loadUrl(RuntimePageClient.PAGE_URL) }',
    to: '    super.loadDataWithBaseURL(baseUrl, data, mimeType, encoding, historyUrl)',
  },
  {
    name: 'loading the page before the proxy is applied fails', file: ANDROID_MAIN_FRAME_WEBVIEW_PATH,
    from: 'DeadProxy.whenApplied(context) { loadUrl(RuntimePageClient.PAGE_URL) }', to: 'loadUrl(RuntimePageClient.PAGE_URL)',
  },
  { name: 'leaving the library’s client in place fails', file: ANDROID_NETWORK_DENY_MANAGER_PATH, from: '    webView.webViewClient = webView.pageClient\n', to: '' },
  {
    name: 'lifting the proxy anywhere in the package fails', file: ANDROID_NETWORK_DENY_MANAGER_PATH,
    from: '    webView.webViewClient = webView.pageClient\n',
    to: '    webView.webViewClient = webView.pageClient\n    ProxyController.getInstance().clearProxyOverride({ it.run() }, {})\n',
  },
  { name: 'a library that loads html another way fails', file: LIBRARY_MANAGER_IMPL_PATH, from: 'view.loadDataWithBaseURL(', to: 'view.loadData(' },
  {
    name: 'a library that installs its client elsewhere fails', file: LIBRARY_MANAGER_PATH,
    from: 'protected void addEventEmitters(', to: 'protected void installClient(',
  },
];

export async function run(): Promise<void> {
  await test('webview egress: the repository passes', () => {
    const findings = checkWebViewEgress(readRepo);
    assert(findings.length === 0, `expected no findings, got ${JSON.stringify(findings)}`);
  });
  for (const mutation of MUTATIONS) {
    await test(`webview egress: ${mutation.name}`, () => {
      const findings = findingsAfter(mutation);
      assert(findings.some((f) => f.file === mutation.file), `expected a finding naming ${mutation.file}, got ${JSON.stringify(findings)}`);
    });
  }
}
