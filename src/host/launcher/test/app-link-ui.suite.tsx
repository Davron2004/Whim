/** Real Home/sheet/root interactions; URL parsing and routing policy have their own suites. */
import React from 'react';
import TestRenderer from 'react-test-renderer';
import { Harness } from './harness';
import { COPY } from '../copy';
import HomeScreen from '../HomeScreen';
import LauncherRoot from '../LauncherRoot';
import MiniAppView from '../MiniAppView';
import { DescribePage } from '../DescribePage';
import { StoreAccess } from '../store-access';
import { grantConsent } from '../ai-consent';
import { acceptTerms } from '../terms-acceptance';
import { log } from '../../logging';
import AppLinkMissingScreen from '../AppLinkMissingScreen';
import FailurePage from '../FailurePage';
import { appLinkFor } from '../app-link';
import { AppIndex, type InstalledApp } from '../app-index';
import { PendingBuildStore } from '../pending-builds';
import { PendingPurgeStore } from '../pending-purge';
import { createMmkvBackend } from '../../version-store/fs/mmkv-backend';
import { SEED_VERSION } from '../seed';
import { resetNativeStorage } from './native-storage';
import { Linking, linkListenerCount, openLink } from './native-host';
import { button, press, renderScreen, unmountScreen } from './react-screen';
import { testAppInfo } from './client-fixtures';
import { settle, waitFor } from './rendered-launcher';
import { tiles } from './home-rig';

const app: InstalledApp = { id: 'timer', name: 'Timer', createdAt: 1, lineageId: 'main', record: { appId: 'timer', name: 'Timer', manifest: { capabilities: [] } } };
export async function runAppLinkUiTests(h: Harness): Promise<void> {
  for (const cold of [false, true]) {
    await h.test(`App link: ${cold ? 'cold' : 'warm'} URL reaches missing and persisted-failure screens`, async () => {
      resetNativeStorage();
      const kv = createMmkvBackend('whim.launcher');
      new AppIndex(kv).markSeeded(SEED_VERSION);
      const pending = new PendingBuildStore(kv);
      pending.create({ id: 'failed', prompt: 'Timer', workingTitle: 'Timer' });
      pending.setFailed('failed', { reason: 'Server stopped', diagnostics: '' });
      Linking.initialURL = cold ? appLinkFor('missing') : null;
      const tree = await renderScreen(<LauncherRoot deviceLocale={() => 'en-US'} />);
      try {
        h.eq(linkListenerCount(), 1, 'launcher owns one native URL subscription');
        if (!cold) await TestRenderer.act(async () => openLink(appLinkFor('missing')));
        h.eq(tree.root.findAllByType(AppLinkMissingScreen).length, 1, 'missing link renders its friendly screen');
        await press(button(tree, COPY.appLinkMissingBack));
        h.eq(tree.root.findAllByType(HomeScreen).length, 1, 'visible action returns to the grid');
        await TestRenderer.act(async () => openLink(appLinkFor('failed')));
        h.eq(tree.root.findByType(FailurePage).props.reason, 'Server stopped', 'warm link hydrates the saved failure');
        await press(button(tree, COPY.sheetClose));
        h.eq(pending.list().length, 1, 'leaving preserves the failed attempt');
        await TestRenderer.act(async () => openLink('https://untrusted.example/path?secret=keep-private'));
        h.eq(tree.root.findAllByType(HomeScreen).length, 1, 'unsupported link does not navigate');
        const rejected = log.buffer.snapshot().filter(record => record.message === 'app link rejected').at(-1);
        h.eq(rejected?.fields, { scheme: 'https', host: 'untrusted.example' }, 'rejection logs only scheme and host');
      } finally { await unmountScreen(tree); Linking.initialURL = null; }
      h.eq(linkListenerCount(), 0, 'unmount removes the native URL subscription');
    });
  }
  await h.test('App link: a launcher iOS reattached opens the link it was attached with, never the first launch’s again', async () => {
    resetNativeStorage();
    const kv = createMmkvBackend('whim.launcher');
    new AppIndex(kv).markSeeded(SEED_VERSION);
    const pending = new PendingBuildStore(kv);
    pending.create({ id: 'failed', prompt: 'Timer', workingTitle: 'Timer' });
    pending.setFailed('failed', { reason: 'Server stopped', diagnostics: '' });
    // What `getInitialURL` keeps answering for as long as the runtime lives.
    Linking.initialURL = appLinkFor('missing');
    try {
      const linked = await renderScreen(<LauncherRoot deviceLocale={() => 'en-US'} reconnectLink={appLinkFor('failed')} />);
      try {
        h.eq(linked.root.findAllByType(FailurePage).length, 1, 'the reconnect link opened its own target');
        h.eq(linked.root.findAllByType(AppLinkMissingScreen).length, 0, 'and the first launch’s link was not opened again');
      } finally { await unmountScreen(linked); }
      const plain = await renderScreen(<LauncherRoot deviceLocale={() => 'en-US'} reconnectLink={null} />);
      try {
        h.eq(plain.root.findAllByType(HomeScreen).length, 1, 'a reconnect without a link shows Home');
        h.eq(plain.root.findAllByType(AppLinkMissingScreen).length, 0, 'and opens nothing');
      } finally { await unmountScreen(plain); }
    } finally { Linking.initialURL = null; }
  });
  await h.test('App link: installed target opens and a second link leaves its mounted app unchanged', async () => {
    resetNativeStorage();
    const index = new AppIndex(createMmkvBackend('whim.launcher'));
    index.markSeeded(SEED_VERSION);
    index.put(app);
    const originalActiveLaunch = StoreAccess.prototype.activeLaunch;
    const opened: string[] = [];
    StoreAccess.prototype.activeLaunch = async target => { opened.push(target.id); return { app: target, source: 'window.__WHIM_APP_MODULE__ = {};', versionId: 'g1' }; };
    const tree = await renderScreen(<LauncherRoot deviceLocale={() => 'en-US'} />);
    try {
      await TestRenderer.act(async () => openLink(appLinkFor(app.id)));
      const running = tree.root.findByType(MiniAppView);
      h.eq(running.props.installedApp.id, app.id, 'link opened the installed app');
      await TestRenderer.act(async () => openLink(appLinkFor(app.id)));
      h.ok(tree.root.findByType(MiniAppView) === running, 'same-app link preserves the mounted instance');
      h.eq(opened, [app.id], 'same-app link does not reload the stored bundle');
    } finally { await unmountScreen(tree); StoreAccess.prototype.activeLaunch = originalActiveLaunch; }
  });
  // app-data-copy "On every launch, before any app's store is opened": a store the launch is about to
  // delete must not be opened first, by a tap or by a link.
  for (const { step, method } of [
    { step: 'the sweep of unfinished data copies', method: 'sweepDataCopies' },
    { step: 'the completion of an interrupted delete', method: 'remove' },
  ] as const) {
    await h.test(`Launch order: no tile shows and no app link opens until ${step} has settled`, async () => {
      resetNativeStorage();
      const kv = createMmkvBackend('whim.launcher');
      const index = new AppIndex(kv);
      index.markSeeded(SEED_VERSION);
      index.put(app);
      const going: InstalledApp = { ...app, id: 'going', name: 'Going', createdAt: 2 };
      index.put(going);
      new PendingPurgeStore(kv).armApp(going);

      const { activeLaunch } = StoreAccess.prototype;
      const original = StoreAccess.prototype[method] as (...args: unknown[]) => Promise<void>;
      const events: string[] = [];
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      StoreAccess.prototype.activeLaunch = async (target) => {
        events.push(`opened ${target.id}`);
        return { app: target, source: 'window.__WHIM_APP_MODULE__ = {};', versionId: 'g1' };
      };
      StoreAccess.prototype[method] = async function (this: StoreAccess, ...args: unknown[]) {
        events.push('started');
        await held;
        await original.apply(this, args);
        events.push('settled');
      };
      Linking.initialURL = appLinkFor(app.id);
      let tree: TestRenderer.ReactTestRenderer | undefined;
      try {
        tree = await renderScreen(<LauncherRoot deviceLocale={() => 'en-US'} />);
        await waitFor(() => events.length > 0, `${step} to start`);
        await TestRenderer.act(async () => openLink(appLinkFor(app.id)));
        await settle();
        h.eq(events, ['started'], 'while it runs neither the link Whim was opened with nor one that arrives opens the app');
        h.eq([tiles(tree).length, tree.root.findAllByType(HomeScreen).length, tree.root.findAllByType(MiniAppView).length], [0, 0, 0], 'and there is no tile to tap');
        release();
        await waitFor(() => tree!.root.findAllByType(MiniAppView).length === 1, 'the held link to open its app');
        h.eq(events, ['started', 'settled', `opened ${app.id}`], 'the link is followed, once, after it has settled');
        h.eq(index.list().map((a) => a.id), [app.id], 'with the interrupted delete finished');
      } finally {
        release();
        if (tree) await unmountScreen(tree);
        Linking.initialURL = null;
        StoreAccess.prototype.activeLaunch = activeLaunch;
        StoreAccess.prototype[method] = original;
      }
    });
  }

  await h.test('App link: leaving clarify aborts its request and its late response cannot navigate', async () => {
    resetNativeStorage();
    const kv = createMmkvBackend('whim.launcher');
    new AppIndex(kv).markSeeded(SEED_VERSION);
    acceptTerms(kv, '2026-09-18T12:00:00.000Z');
    grantConsent(kv, '2026-09-18T12:00:00.000Z');
    const originalFetch = globalThis.fetch;
    let signal: AbortSignal | undefined;
    let finish!: (response: Response) => void;
    const response = new Promise<Response>(resolve => { finish = resolve; });
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/health')) return new Response(JSON.stringify({ service: 'whim-server' }));
      signal = init?.signal ?? undefined;
      return response;
    }) as typeof fetch;
    let tree: TestRenderer.ReactTestRenderer | undefined;
    try {
      tree = await renderScreen(<LauncherRoot appInfo={testAppInfo} deviceLocale={() => 'en-US'} />);
      await TestRenderer.act(async () => tree!.root.findByType(HomeScreen).props.onCreate());
      await TestRenderer.act(async () => tree!.root.findByType(DescribePage).props.onChangeText('Timer'));
      let request!: Promise<void>;
      await TestRenderer.act(async () => { request = tree!.root.findByType(DescribePage).props.onContinue(); });
      await TestRenderer.act(async () => openLink(appLinkFor('missing')));
      h.eq(signal?.aborted, true, 'arriving link aborts the request of the screen it leaves');
      await TestRenderer.act(async () => { finish(new Response(JSON.stringify({ questions: [] }))); await request; });
      h.eq(tree.root.findAllByType(AppLinkMissingScreen).length, 1, 'cancelled request cannot take over the linked screen');
    } finally {
      if (tree) await unmountScreen(tree);
      globalThis.fetch = originalFetch;
    }
  });

}
