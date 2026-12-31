/** A rendered `LauncherRoot` over in-memory native storage and a scripted server, for tests that
 *  drive the real shell the way a user does. The server is a `fetch` stub: every request is
 *  recorded with its parsed body and abort signal, and the test decides each response. */
import React from 'react';
import TestRenderer from 'react-test-renderer';
import LauncherRoot from '../LauncherRoot';
import HomeScreen from '../HomeScreen';
import { DescribePage } from '../DescribePage';
import { PlanPage } from '../PlanPage';
import { MakingSheet } from '../MakingSheet';
import { FirstRunSheet } from '../FirstRunSheet';
import { AppIndex, type InstalledApp } from '../app-index';
import { grantConsent } from '../ai-consent';
import { acceptTerms } from '../terms-acceptance';
import { createMmkvBackend } from '../../version-store/fs/mmkv-backend';
import type { KVBackend } from '../../version-store/fs/kv-fs';
import { createPersistentStore } from '../../version-store';
import { SEED_VERSION } from '../seed';
import { APP_BUNDLES } from '../../../runtime/generated/app-bundles';
import { APP_RECORDS } from '../../../runtime/generated/app-records';
import type { AppInfo } from '../app-info';
import type { SignificantUpdateSheet } from '../age-check';
import { resetNativeStorage } from './native-storage';
import { captureTimeouts, isHost, renderScreen, unmountScreen } from './react-screen';
import { COPY } from '../copy';
import { testAppInfo, streamResponse } from './client-fixtures';
import { tileNodeMock } from './home-rig';

export type Tree = TestRenderer.ReactTestRenderer;

export interface SentRequest {
  /** The full request URL, so a test can tell which server it went to. */
  url: string;
  path: string;
  body: Record<string, unknown> | null;
  signal: AbortSignal | undefined;
  headers: Headers;
}

export interface LauncherSetup {
  /** Installed apps the phone already has before the shell mounts, each on its one version. */
  apps?: InstalledApp[];
  /** Launch as a first run, so the shell installs its example apps itself (default false). */
  examples?: boolean;
  /** Grant AI-data consent before mounting (default true). */
  consent?: boolean;
  /** Accept the terms of use before mounting (default true). */
  terms?: boolean;
  /** The phone's preferred locale, as the shell reads it (default `en-US`, whatever the machine
   *  running the suite is set to). */
  locale?: string;
  /** Any other persisted state the shell should find at launch. */
  prepare?: (kv: KVBackend) => void;
  /** The installed app's info reader the shell builds its envelope from (default `testAppInfo`). */
  appInfo?: () => AppInfo;
  /** Answers the store age check the shell runs before the terms step, as the native module would
   *  (default: `unavailable`, a phone with no signal). */
  ageSignal?: () => Promise<unknown>;
  /** The platform's significant-change acknowledgment, as the iOS module would answer it
   *  (default: none, as on Android). */
  significantUpdate?: SignificantUpdateSheet;
  /** Answers the connectivity probe's health route (default: healthy, with no `minBuild`). */
  health?: () => Response | Promise<Response>;
  /** A server from before `/health` existed (decision #70, a self-hosted server on older code):
   *  `/health` is Hono's plain-text 404 and `health` answers on `/healthz` instead. */
  olderServer?: boolean;
  /** Answers every request except the health routes. */
  server: (request: SentRequest) => Response | Promise<Response>;
  /** Called on every commit of the shell, so a test can see each frame React showed, including
   *  one replaced before the test could look. */
  onCommit?: (tree: Tree) => void;
  /** What a host view's ref holds, as a phone that measures it (default: a tile's place on Home). */
  nodeMock?: (element: React.ReactElement) => unknown;
}

export interface Launcher {
  tree: Tree;
  kv: KVBackend;
  sent: SentRequest[];
  /** The headers of every health probe request (`/health` and `/healthz`), in order. */
  probes: Headers[];
  /** The full URL of every health probe request, in order, so a test can tell which server it went to. */
  probeUrls: string[];
  paths: () => string[];
  /** Every `setTimeout` is held here instead of scheduled (connect timeouts, probe retries). */
  clock: ReturnType<typeof captureTimeouts>;
}

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** A `/v1/generate` response whose events the test pushes one at a time. Aborting the request
 *  errors the body, as a real fetch does. */
export function sseStream(signal?: AbortSignal) {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let open = true;
  const body = new ReadableStream<Uint8Array>({ start: (c) => { controller = c; } });
  signal?.addEventListener('abort', () => {
    if (!open) return;
    open = false;
    controller.error(new DOMException('The operation was aborted.', 'AbortError'));
  });
  return {
    response: streamResponse(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    /** Send one event; a stream already ended or aborted takes nothing more. */
    push: (event: unknown) => { if (open) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)); },
    end: () => { if (open) { open = false; controller.close(); } },
    /** Send the keepalive comment frame (build-liveness B2): transport noise, never an event. */
    keepalive: () => { if (open) controller.enqueue(encoder.encode(': keepalive\n\n')); },
  };
}

/** A terminal `result` event carrying a real build output (the tip-splitter fixture's host record
 *  and compiled bundle), as the server would stream it. Tip Splitter declares no storage, so its
 *  schema is empty. */
export function resultEvent(name = 'Tip Splitter') {
  const record = APP_RECORDS['tip-splitter'];
  return {
    type: 'result',
    app: { name, source: 'export default {}', bundle: APP_BUNDLES['tip-splitter'], manifest: record.manifest, schema: { collections: [] } },
  };
}

/** Let queued promise work (stream reads, store writes) settle inside React's act. */
export async function settle(rounds = 20): Promise<void> {
  await TestRenderer.act(async () => {
    for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  });
}

/** Yield to queued work inside React's act until `ready()` holds. Bounded by a wall-clock deadline
 *  (timers are captured, so no timer can bound it): a condition that never comes true fails the
 *  test by name instead of hanging the suite. */
export async function waitFor(ready: () => boolean, what: string, deadlineMs = 5000): Promise<void> {
  const until = Date.now() + deadlineMs;
  while (!ready()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await TestRenderer.act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
  }
}

/** Installed apps as a phone holds them: the index entry, and the version it runs. */
async function putApps(index: AppIndex, apps: readonly InstalledApp[]): Promise<void> {
  const versions = createPersistentStore(createMmkvBackend('whim-version-store'));
  for (const app of apps) {
    index.put(app);
    await versions.snapshot(app.storeId ?? app.id, { 'bundle.js': APP_BUNDLES['tip-splitter'], 'manifest.json': JSON.stringify(app.record.manifest) }, app.name);
  }
}

export async function withLauncher(setup: LauncherSetup, body: (launcher: Launcher) => Promise<void>): Promise<void> {
  resetNativeStorage();
  const kv = createMmkvBackend('whim.launcher');
  const index = new AppIndex(kv);
  if (!setup.examples) index.markSeeded(SEED_VERSION);
  await putApps(index, setup.apps ?? []);
  if (setup.terms !== false) acceptTerms(kv, '2026-09-18T12:00:00.000Z');
  if (setup.consent !== false) grantConsent(kv, '2026-09-18T12:00:00.000Z');
  setup.prepare?.(kv);
  const clock = captureTimeouts();
  const originalFetch = globalThis.fetch;
  const sent: SentRequest[] = [];
  const probes: Headers[] = [];
  const probeUrls: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === '/health' || path === '/healthz') {
      probes.push(new Headers(init?.headers));
      probeUrls.push(String(url));
      if (setup.olderServer ? path === '/health' : path === '/healthz') {
        return new Response('404 Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
      }
      return setup.health ? setup.health() : json({ service: 'whim-server' });
    }
    const request: SentRequest = {
      url: String(url),
      path,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      signal: init?.signal ?? undefined,
      headers: new Headers(init?.headers),
    };
    sent.push(request);
    return setup.server(request);
  }) as typeof fetch;
  let tree: Tree | undefined;
  try {
    const locale = setup.locale ?? 'en-US';
    const ageSignal = setup.ageSignal ?? (() => Promise.resolve('unavailable'));
    const root = (
      <LauncherRoot
        appInfo={setup.appInfo ?? testAppInfo}
        deviceLocale={() => locale}
        ageSignal={ageSignal}
        significantUpdate={setup.significantUpdate}
      />
    );
    const { onCommit } = setup;
    const committed = onCommit
      ? <React.Profiler id="launcher" onRender={() => { if (tree) onCommit(tree); }}>{root}</React.Profiler>
      : root;
    tree = await renderScreen(committed, { createNodeMock: setup.nodeMock ?? tileNodeMock });
    await body({ tree, kv, sent, probes, probeUrls, paths: () => sent.map((r) => r.path), clock });
  } finally {
    if (tree) await unmountScreen(tree);
    globalThis.fetch = originalFetch;
    clock.restore();
  }
  const failed = rejections.splice(0);
  if (failed.length > 0) throw new Error(`a handler the test tapped rejected: ${String(failed[0])}`);
}

/** Rejections from handlers the test started without awaiting (a request that stays open, a
 *  stream that runs until the test ends it). The shell catches its own failures, so any rejection
 *  here is a bug, and `withLauncher` fails the test with it. */
const rejections: unknown[] = [];

/** Call a screen's async handler the way a tap does: inside act, without waiting for it. */
export async function tap(handler: () => unknown): Promise<void> {
  await TestRenderer.act(async () => {
    Promise.resolve(handler()).catch((err: unknown) => { rejections.push(err); });
  });
}

/** Home → describe → type → Continue: the clarify exchange is sent. */
export async function composeAndContinue(tree: Tree, text: string): Promise<void> {
  await TestRenderer.act(async () => tree.root.findByType(HomeScreen).props.onCreate());
  await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText(text));
  await tap(() => tree.root.findByType(DescribePage).props.onContinue());
}

/** Tap the plan's `Make it` without awaiting the attempt (it runs until the stream ends). */
export async function buildIt(tree: Tree): Promise<void> {
  await tap(() => tree.root.findByType(PlanPage).props.onMake());
}

/** The plan page is showing, with its rows loaded. */
export function planLoaded(tree: Tree): boolean {
  const plan = tree.root.findAllByType(PlanPage);
  return plan.length === 1 && !plan[0].props.screen.loading;
}

/** The plan page is showing, with its questions landed. */
export function questionsLanded(tree: Tree): boolean {
  const plan = tree.root.findAllByType(PlanPage);
  return plan.length === 1 && !plan[0].props.screen.asking;
}

/** The making sheet is open, on a page. */
export function makingSheetOpen(tree: Tree): boolean {
  return tree.root.findAllByType(MakingSheet).some((sheet) => sheet.props.content !== null);
}

/** The first-run sheet is open. */
export function firstRunOpen(tree: Tree): boolean {
  return tree.root.findAllByType(FirstRunSheet).some((sheet) => sheet.props.visible === true);
}

/** The person is on Home itself: the grid shows and no sheet is open over it. */
export function onHome(tree: Tree): boolean {
  return tree.root.findAllByType(HomeScreen).length === 1 && !makingSheetOpen(tree) && !firstRunOpen(tree);
}

/** Home lists an installed app with this name. */
export function hasInstalled(tree: Tree, name: string): boolean {
  return tree.root.findByType(HomeScreen).props.apps.some((app: InstalledApp) => app.name === name);
}

/** The Failure page's Try again, worded as its kind words it: "Try again as it is" where rewording
 *  could help, "Try again" where it could not. */
export function failureTryAgain(tree: Tree): TestRenderer.ReactTestInstance {
  const labels: readonly string[] = [COPY.actionTryAgain, COPY.failureTryAgainAsIs];
  const found = tree.root.findAll((node) => isHost('Pressable')(node) && labels.includes(String(node.props.accessibilityLabel)));
  if (found.length !== 1) throw new Error(`Expected one Try again on the failure page, got ${found.length}`);
  return found[0];
}

/** A request to this path was sent. */
export function wasSent(sent: readonly SentRequest[], path: string): boolean {
  return sent.some((request) => request.path === path);
}
