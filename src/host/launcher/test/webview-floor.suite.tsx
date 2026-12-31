/** The oldest WebView an app opens in (`webview-floor.ts`; spec app-launcher "Below the oldest supported
 *  WebView no app runs"): how the version is read, and what the launcher does below it. */
import React from 'react';
import TestRenderer from 'react-test-renderer';
import { Harness } from './harness';
import { COPY, webViewTooOldBody } from '../copy';
import HomeScreen from '../HomeScreen';
import LauncherRoot from '../LauncherRoot';
import MiniAppView from '../MiniAppView';
import WebViewTooOldScreen from '../WebViewTooOldScreen';
import { StoreAccess } from '../store-access';
import { appLinkFor } from '../app-link';
import { AppIndex, type InstalledApp } from '../app-index';
import { MIN_WEBVIEW_CHROMIUM, webViewStanding, type WebViewSource } from '../webview-floor';
import { WEBVIEW_FLOOR_CHROMIUM } from '../../../../checks/contract';
import { createMmkvBackend } from '../../version-store/fs/mmkv-backend';
import { SEED_VERSION } from '../seed';
import { resetNativeStorage } from './native-storage';
import { CURRENT_WEBVIEW, hardwareBack, installedWebViews, Linking, openLink, Platform, setAppState } from './native-host';
import { button, hostType, press, renderScreen, textOf, unmountScreen } from './react-screen';
import { waitFor } from './rendered-launcher';
import { tiles } from './home-rig';

const GOOGLE = 'com.google.android.webview';
const OLD = { packageName: GOOGLE, versionName: '91.0.4472.114' };
const uaOf = (chromium: number) => `Mozilla/5.0 (Linux; Android 10; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/${chromium}.0.0.0 Mobile Safari/537.36`;

/** A phone whose provider is `packageName` at `versionName` and whose WebView reports `userAgent`;
 *  `loads` counts the user-agent reads. */
function phone(packageName: string | null, versionName = '', userAgent: string | null = null) {
  const source = {
    loads: 0,
    provider: () => (packageName === null ? null : { packageName, versionName }),
    userAgent: () => { source.loads += 1; return userAgent; },
  };
  return source;
}
const standing = (source: WebViewSource | null) => webViewStanding('android', source);

const app: InstalledApp = { id: 'timer', name: 'Timer', createdAt: 1, lineageId: 'main', record: { appId: 'timer', name: 'Timer', manifest: { capabilities: [] } } };

/** The launcher on an Android phone whose WebView is `OLD`, with one app installed; `opened` records
 *  every read of what an app runs. */
async function onOldPhone(body: (tree: TestRenderer.ReactTestRenderer, opened: string[]) => Promise<void>): Promise<void> {
  resetNativeStorage();
  const index = new AppIndex(createMmkvBackend('whim.launcher'));
  index.markSeeded(SEED_VERSION);
  index.put(app);
  const { activeLaunch } = StoreAccess.prototype;
  const opened: string[] = [];
  StoreAccess.prototype.activeLaunch = async (target) => { opened.push(target.id); return { app: target, source: 'window.__WHIM_APP_MODULE__ = {};', versionId: 'g1' }; };
  const os = Platform.OS;
  Platform.OS = 'android';
  installedWebViews.provider = OLD;
  try {
    const tree = await renderScreen(<LauncherRoot deviceLocale={() => 'en-US'} />);
    try {
      await waitFor(() => tree.root.findAllByType(HomeScreen).length === 1, 'Home');
      await body(tree, opened);
    } finally { await unmountScreen(tree); }
  } finally {
    Platform.OS = os;
    installedWebViews.provider = CURRENT_WEBVIEW;
    StoreAccess.prototype.activeLaunch = activeLaunch;
  }
}
const webViews = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAll((n) => hostType(n) === 'WebView').length;
const refused = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAllByType(WebViewTooOldScreen).length === 1;

export async function runWebViewFloorTests(h: Harness): Promise<void> {
  await h.test('webview floor: the version name decides, at the floor and one below it, whoever provides the WebView, and loads no WebView code', () => {
    for (const name of [GOOGLE, 'com.android.chrome', 'com.android.webview', 'com.amazon.webview.chromium']) {
      const at = phone(name, `${MIN_WEBVIEW_CHROMIUM}.0.5414.117`);
      const below = phone(name, `${MIN_WEBVIEW_CHROMIUM - 1}.0.5359.128`, uaOf(200));
      h.eq([standing(at).ok, standing(below).ok], [true, false], name);
      h.eq([at.loads, below.loads], [0, 0], `${name}: nothing was loaded to find out`);
    }
  });
  await h.test('webview floor: a maker’s own version name is not read as Chromium’s; the WebView’s user agent decides', () => {
    // Huawei's 14.0.0.331 is not Chromium 14, and a maker's 200.1 is not Chromium 200.
    h.ok(standing(phone('com.huawei.webview', '14.0.0.331', uaOf(114))).ok, 'a low name over a recent Chromium opens apps');
    h.ok(!standing(phone('com.huawei.webview', '200.1', uaOf(99))).ok, 'a high name over an old Chromium does not');
  });
  await h.test('webview floor: a version that can’t be read locks nobody out; a WebView that can’t be loaded does open the page', () => {
    h.ok(standing(phone('com.vendor.webview', 'release-7', 'Mozilla/5.0 (Linux; Android 12) VendorWeb/3')).ok, 'neither the name nor the user agent says');
    h.ok(standing(phone(null, '', uaOf(150))).ok, 'Android names no provider, but the WebView loads');
    h.ok(!standing(phone(null, '', uaOf(91))).ok, 'and one that loads and says it is old is old');
    h.ok(standing({ provider: () => { throw new Error('dead object'); }, userAgent: () => { throw new Error('dead object'); } }).ok, 'the reads themselves failed');
    h.ok(standing(null).ok, 'a build without the native module');
    h.ok(!standing(phone(null)).ok, 'no WebView to load: creating one would crash Whim');
    h.ok(webViewStanding('ios', null).ok, 'iOS has no floor');
  });
  await h.test('webview floor: the page sends the person to what this phone really runs apps with', () => {
    const listing = (source: WebViewSource) => { const s = standing(source); return s.ok ? null : [s.update.name, s.update.listing.store]; };
    h.eq(listing(phone('com.android.chrome', '80.0.3987.99')), ['Google Chrome', 'market://details?id=com.android.chrome'], 'Chrome');
    h.eq(listing(phone(GOOGLE, '91.0.4472.114')), ['Android System WebView', 'market://details?id=com.google.android.webview'], 'Android System WebView');
    h.eq(listing(phone('com.vendor.webview', 'x', uaOf(90))), ['Android System WebView', 'market://details?id=com.google.android.webview'], 'a maker’s build has no listing of its own');
  });
  await h.test('webview floor: generated code may not rely on built-ins newer than the oldest WebView apps open in', () => {
    h.ok(WEBVIEW_FLOOR_CHROMIUM <= MIN_WEBVIEW_CHROMIUM, `the static checks assume Chromium ${WEBVIEW_FLOOR_CHROMIUM}, apps open from ${MIN_WEBVIEW_CHROMIUM}`);
  });

  await h.test('webview floor: below it a tile and a link open the page, no WebView is ever made, and nothing of the app is read', async () => {
    await onOldPhone(async (tree, opened) => {
      h.eq(webViews(tree), 0, 'none waits behind Home');
      await press(tiles(tree)[0]);
      h.ok(refused(tree), 'the tile opened the page');
      h.ok(textOf(tree.root).includes(webViewTooOldBody('Android System WebView')), 'which names what is old');
      await press(button(tree, COPY.webViewTooOldBack));
      h.eq(tree.root.findAllByType(HomeScreen).length, 1, 'its button goes Home');
      await TestRenderer.act(async () => openLink(appLinkFor(app.id)));
      h.ok(refused(tree), 'a link opens the same page');
      await TestRenderer.act(async () => { hardwareBack(); });
      h.eq(tree.root.findAllByType(HomeScreen).length, 1, 'system back goes Home too');
      h.eq([webViews(tree), tree.root.findAllByType(MiniAppView).length, opened], [0, 0, []], 'no WebView, no app, no read');
    });
  });
  await h.test('webview floor: the button opens the Google Play page; back with the update in, the app opens', async () => {
    await onOldPhone(async (tree, opened) => {
      await press(tiles(tree)[0]);
      const before = Linking.opened.length;
      await press(button(tree, COPY.webViewTooOldAction));
      h.eq(Linking.opened.slice(before), ['market://details?id=com.google.android.webview'], 'Android System WebView’s page');
      const comeBack = async () => {
        await TestRenderer.act(async () => setAppState('background'));
        await TestRenderer.act(async () => setAppState('active'));
      };
      await comeBack();
      h.ok(refused(tree), 'back without the update: the page stays');
      installedWebViews.provider = CURRENT_WEBVIEW;
      await comeBack();
      await waitFor(() => tree.root.findAllByType(MiniAppView).length === 1, 'the app');
      h.eq(tree.root.findByType(MiniAppView).props.installedApp.id, app.id, 'the one that was tapped');
      h.ok(webViews(tree) >= 1, 'in a WebView');
      h.eq(opened, [app.id], 'read once');
    });
  });
}
