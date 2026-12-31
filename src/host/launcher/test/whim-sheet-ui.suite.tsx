/** The Whim sheet over a running app (`app-launcher` "The Whim sheet is a running app's one menu";
 *  system.md §9 Whim sheet), driven through the real shell over a real version store: what the orb
 *  opens and in what order, each row its own accessibility element (#103), the running version's line
 *  and the Reload row while a newer version waits, sending growing the same sheet into the change's
 *  plan page with the app still running, See why while a change of the app has failed, History,
 *  Report pushed inside the sheet, Back to your apps, Android back, and typed words surviving a
 *  text-size rebuild. */
import type React from 'react';
import TestRenderer from 'react-test-renderer';
import { StyleSheet, type StyleProp, type ViewStyle } from 'react-native';
import { Harness } from './harness';
import { rebuild } from './change-rig';
import { COLORS, TYPE_SCALE } from '../../../design/tokens';
import { COPY } from '../copy';
import { Icon } from '../../ui/Icon';
import HomeScreen from '../HomeScreen';
import HistoryScreen from '../HistoryScreen';
import MiniAppView from '../MiniAppView';
import { DescribePage } from '../DescribePage';
import { PlanPage } from '../PlanPage';
import MakingPage from '../MakingPage';
import FailurePage from '../FailurePage';
import { toastDuration } from '../../ui/Toast';
import { Sheet } from '../../ui/Sheet';
import { MakingSheet } from '../MakingSheet';
import { PendingBuildStore } from '../pending-builds';
import type { InstalledApp } from '../app-index';
import type { StoreAccess } from '../store-access';
import type { KVBackend } from '../../version-store/fs/kv-fs';
import { listVersions } from '../history-logic';
import { setColorScheme, windowMetrics } from './native-host';
import { iosPop } from './native-screens';
import { androidBack, button, hostType, isHost, press, screenReaderElement, textOf } from './react-screen';
import { toastOf } from './home-rig';
import { makeChange, paintRunningApp } from './changing-in-use-ui.suite';
import { buildIt, makingSheetOpen, planLoaded, resultEvent, settle, sseStream, tap, waitFor, withLauncher, type Tree } from './rendered-launcher';
import { streamingServer } from './prompt-flow-ui.suite';
import { stubFutureFrame } from '../../../../server/src/stub-markers';

type Node = TestRenderer.ReactTestInstance;

export const APP_NAME = 'Tip Splitter';
const DAY_MS = 24 * 60 * 60 * 1000;
/** The Reload row as a screen reader names it: its title, then its trailing word. */
export const RELOAD_ROW = `${COPY.whimSheetNewVersion}, ${COPY.actionReload}`;
export const SEE_WHY_ROW = `${COPY.changeFailedToast}, ${COPY.toastSeeWhy}`;

export const home = (tree: Tree) => tree.root.findByType(HomeScreen);
export const showing = (tree: Tree, type: React.ElementType) => tree.root.findAllByType(type).length === 1;
const tipSplitter = (tree: Tree): InstalledApp => (home(tree).props.apps as InstalledApp[]).find((a) => a.name === APP_NAME)!;
export const runningApp = (tree: Tree) => tree.root.findByType(MiniAppView);

/** The orb, whatever state it reads ("Whim menu", then its state after a comma). */
export function orb(tree: Tree): Node {
  const found = tree.root.findAll((n) => hostType(n) === 'Pressable' && String(n.props.accessibilityLabel).startsWith(COPY.orbMenuOpenLabel));
  if (found.length !== 1) throw new Error(`expected one orb, got ${found.length}`);
  return found[0];
}

/** The open sheet's modal part, not its card: the one view a screen reader is held inside, holding
 *  the card and, while it shows, the keyboard's Done bar. */
export function sheetModal(tree: Tree): Node {
  const cards = tree.root.findAll((n) => typeof n.type === 'string' && n.props.accessibilityViewIsModal === true);
  if (cards.length !== 1) throw new Error(`expected one open sheet, got ${cards.length}`);
  return cards[0];
}

/** The controls in the open sheet, in the order they are drawn, by the name a screen reader reads,
 *  leaving out the sheet's own close control. */
export const controlsIn = (tree: Tree) =>
  sheetModal(tree)
    .findAll((n) => (hostType(n) === 'Pressable' || hostType(n) === 'TextInput') && n.props.accessibilityLabel !== COPY.sheetClose)
    .map((n) => String(n.props.accessibilityLabel));

const field = (tree: Tree) => sheetModal(tree).find((n) => hostType(n) === 'TextInput' && n.props.accessibilityLabel === COPY.whimSheetAsk);
export const typeWords = (tree: Tree, words: string) => TestRenderer.act(async () => field(tree).props.onChangeText(words));
export const hasButton = (tree: Tree, label: string) =>
  tree.root.findAll((n) => hostType(n) === 'Pressable' && n.props.accessibilityLabel === label).length > 0;

/** The running app's version line in the open sheet. */
export const versionLine = (tree: Tree) =>
  sheetModal(tree).findAll(isHost('Text')).map(textOf).find((text) => text.startsWith('Version ')) ?? null;

/** Home with the example apps, then Tip Splitter opened from it. */
export async function openTipSplitter(tree: Tree): Promise<InstalledApp> {
  await waitFor(() => showing(tree, HomeScreen) && home(tree).props.apps.length > 0, 'the example apps');
  const app = tipSplitter(tree);
  await tap(() => home(tree).props.onOpen(app));
  await waitFor(() => showing(tree, MiniAppView), `${APP_NAME} to open`);
  return app;
}

/** The orb's tap, and the Whim sheet open over the app. */
export async function openSheet(tree: Tree): Promise<void> {
  await press(orb(tree));
  await waitFor(() => hasButton(tree, COPY.whimSheetBackToApps), 'the Whim sheet');
}

/** The 8 pt dots drawn in the open sheet, by colour: a view of exactly 8 x 8 with a round radius. */
function dotsIn(tree: Tree): string[] {
  return sheetModal(tree)
    .findAll((n) => hostType(n) === 'View' && StyleSheet.flatten(n.props.style as StyleProp<ViewStyle>)?.width === 8 && StyleSheet.flatten(n.props.style as StyleProp<ViewStyle>)?.height === 8)
    .map((n) => String(StyleSheet.flatten(n.props.style as StyleProp<ViewStyle>)?.backgroundColor));
}

const never = () => new Promise<Response>(() => {});

/** A change's record says it failed. */
const changeFailed = (kv: KVBackend) => new PendingBuildStore(kv).list().some((r) => r.state === 'failed');

// Taken before `withLauncher` captures the timers, so a wait on real work can still end in a
// failure that names it instead of hanging the suite.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
/** A bound for a read whose cost grows with the machine's load: the failure, not the expectation. */
const READ_BUDGET_MS = 120_000;

/** `promise`, or a failure naming `what` once `ms` of real time has passed without it settling. */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = realSetTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    realClearTimeout(timer);
  }
}

/** Every version timeline `access` reads from now on, as the read's own promise. */
function timelineReads(access: StoreAccess): Promise<unknown>[] {
  const reads: Promise<unknown>[] = [];
  const timeline = access.timeline.bind(access);
  access.timeline = (...args: Parameters<StoreAccess['timeline']>) => {
    const read = timeline(...args);
    reads.push(read);
    return read;
  };
  return reads;
}

type Spacing = { gap?: number; marginTop?: number; marginBottom?: number; paddingBottom?: number };
const spacing = (style: unknown) => (StyleSheet.flatten(style as StyleProp<ViewStyle>) ?? {}) as Spacing;

/** The first host views under `node`, looking through components. */
function hostChildren(node: Node): Node[] {
  return node.children.flatMap((child) => {
    if (typeof child === 'string') return [];
    return typeof child.type === 'string' ? [child] : hostChildren(child);
  });
}

/** The space between each block of the sheet's content and the next one (its margin, the content's
 *  gap and the next one's margin), from the block holding `inside` up to the content itself. */
function blockGaps(inside: Node): number[] {
  let content: Node | null = inside.parent;
  while (content && !(typeof content.type === 'string' && hostChildren(content).length >= 3)) content = content.parent;
  if (!content) throw new Error('no content holds that control');
  const blocks = hostChildren(content);
  // A scroll view lays its children out in its content container.
  const gap = spacing(content.props.contentContainerStyle ?? content.props.style).gap ?? 0;
  return blocks.slice(1).map((next, i) => (spacing(blocks[i].props.style).marginBottom ?? 0) + gap + (spacing(next.props.style).marginTop ?? 0));
}

/** The space under the last block of the content holding `inside`: its margin and the content's own
 *  bottom padding. With the keyboard up it is all that separates the last row from the Done bar. */
function trailingSpace(inside: Node): number {
  let content: Node | null = inside.parent;
  while (content && !(typeof content.type === 'string' && hostChildren(content).length >= 3)) content = content.parent;
  if (!content) throw new Error('no content holds that control');
  const last = hostChildren(content).at(-1)!;
  return (spacing(last.props.style).marginBottom ?? 0) + (spacing(content.props.contentContainerStyle ?? content.props.style).paddingBottom ?? 0);
}

export async function runWhimSheetUiTests(h: Harness): Promise<void> {
  await h.test('whim sheet: the last row ends the same space above the sheet’s bottom (and, with the keyboard up, the Done bar) as lies under every block above it, not that space and more', async () => {
    await withLauncher({ examples: true, server: never }, async ({ tree }) => {
      await openTipSplitter(tree);
      await openSheet(tree);
      const name = sheetModal(tree).findAll(isHost('Text')).find((n) => textOf(n) === APP_NAME)!;
      const gaps = blockGaps(name);
      h.ok(gaps.length === 2 && gaps.every((gap) => gap === gaps[0]) && gaps[0] > 0, `the blocks are evenly spaced (${gaps.join(', ')})`);
      h.eq(trailingSpace(name), gaps[0], 'and the last one ends that far from the bottom');
    });
  });

  await h.test('whim sheet: an icon row with no subtitle keeps its icon in the middle of the row, level with its title', async () => {
    await withLauncher({ examples: true, server: never }, async ({ tree }) => {
      await openTipSplitter(tree);
      await openSheet(tree);
      for (const label of [COPY.actionHistory, COPY.reportScreenTitle, COPY.whimSheetBackToApps]) {
        let wrapper = button(tree, label).findAllByType(Icon)[0].parent;
        while (wrapper && hostType(wrapper) !== 'View') wrapper = wrapper.parent;
        const placed = StyleSheet.flatten(wrapper!.props.style as StyleProp<ViewStyle>) ?? {};
        // The icon and the title are one block, centred in the row's height; in it, the icon's middle is the title line's.
        const row = StyleSheet.flatten(button(tree, label).props.style({ pressed: false }) as StyleProp<ViewStyle>) ?? {};
        h.eq(row.alignItems, 'center', `${label}: the block is centred in the row`);
        h.eq(Number(placed.marginTop ?? 0) + 20 / 2, TYPE_SCALE.body.lineHeight / 2, `${label}: the icon is level with the middle of the title`);
      }
    });
  });

  await h.test('whim sheet: the orb opens it over the running app: tile, name and version line, then the send area, History, Report a problem and Back to your apps, in that order', async () => {
    await withLauncher({ examples: true, server: never }, async ({ tree }) => {
      await openTipSplitter(tree);
      const launch = runningApp(tree).props.tappedAt;
      await openSheet(tree);
      h.eq(controlsIn(tree), [COPY.whimSheetAsk, COPY.whimSheetSend, COPY.actionHistory, COPY.reportScreenTitle, COPY.whimSheetBackToApps],
        'the send area and its arrow, then History, Report a problem and Back to your apps; no Reload with no newer version');
      const shown = textOf(sheetModal(tree));
      h.ok(shown.indexOf(APP_NAME) >= 0 && shown.indexOf(APP_NAME) < shown.indexOf(COPY.actionHistory), 'the app’s name heads the sheet');
      await waitFor(() => versionLine(tree) !== null, 'the version line');
      h.eq(runningApp(tree).props.tappedAt, launch, 'and the app runs on under it, the same launch');
    });
  });

  await h.test('whim sheet: every row is its own accessibility element, each control a button, the field a text input, the name and version line read on their own', async () => {
    await withLauncher({ examples: true, server: never }, async ({ tree }) => {
      await openTipSplitter(tree);
      await openSheet(tree);
      await waitFor(() => versionLine(tree) !== null, 'the version line');
      for (const label of [COPY.whimSheetSend, COPY.actionHistory, COPY.reportScreenTitle, COPY.whimSheetBackToApps]) {
        const found = sheetModal(tree).findAll((n) => hostType(n) === 'Pressable' && n.props.accessibilityLabel === label);
        h.eq(found.length, 1, `"${label}" is one element`);
        h.eq(found[0]?.props.accessibilityRole, 'button', `"${label}" is announced as a button`);
        h.ok(found[0] !== undefined && screenReaderElement(found[0]) === found[0], `"${label}" sits inside no other element, so VoiceOver reaches it on its own`);
      }
      h.ok(screenReaderElement(field(tree)) === field(tree), 'the send area’s field is reached on its own');
      const texts = sheetModal(tree).findAll(isHost('Text'));
      for (const words of [APP_NAME, versionLine(tree)!]) {
        const text = texts.find((n) => textOf(n) === words);
        h.ok(text !== undefined && screenReaderElement(text) === text, `"${words}" is read on its own`);
      }
    });
  });

  await h.test('whim sheet: the version line names the running version and how long ago it was made', async () => {
    const realNow = Date.now;
    try {
      await withLauncher({ examples: true, server: never }, async ({ tree }) => {
        await openTipSplitter(tree);
        await openSheet(tree);
        await waitFor(() => versionLine(tree) !== null, 'the version line');
        h.eq(versionLine(tree), 'Version 1 · changed just now', 'an example installed a moment ago is its first version');
        await press(button(tree, COPY.sheetClose));
        Date.now = () => realNow() + 2 * DAY_MS + 60_000;
        await openSheet(tree);
        await waitFor(() => versionLine(tree) !== null, 'the version line');
        h.eq(versionLine(tree), 'Version 1 · changed 2 days ago', 'two days on, it says so');
      });
    } finally {
      Date.now = realNow;
    }
  });

  await h.test('whim sheet: past a hundred versions the version line still counts the whole chain, as History does', async () => {
    await withLauncher({ examples: true, server: never }, async ({ tree }) => {
      await waitFor(() => showing(tree, HomeScreen) && home(tree).props.apps.length > 0, 'the example apps');
      const app = tipSplitter(tree);
      await TestRenderer.act(async () => home(tree).props.onHistory(app));
      await waitFor(() => showing(tree, HistoryScreen), 'History, for the store it reads');
      const access: StoreAccess = tree.root.findByType(HistoryScreen).props.access;
      await TestRenderer.act(async () => {
        for (let i = 2; i <= 102; i++) await rebuild(access, app, { record: app.record, bundleSource: `V${i}`, prompt: `change ${i}` });
      });
      const chain = await listVersions(access, app);
      h.eq(chain.length, 102, 'setup: 102 versions, more than the store lists by default');
      await TestRenderer.act(async () => { await access.rollback(app, chain[chain.length - 2].id); });
      await iosPop(tree);
      await openTipSplitter(tree);
      const reads = timelineReads(access);
      await openSheet(tree);
      // The sheet reads all 102 versions (~1.2 s idle, several times that on a loaded machine): await
      // that read itself, then give the render waitFor's usual budget (#232).
      h.ok(reads.length > 0, 'setup: the sheet read the chain');
      await TestRenderer.act(async () => { await within(Promise.all(reads), READ_BUDGET_MS, 'the sheet’s read of the whole chain'); });
      await waitFor(() => versionLine(tree) !== null, 'the version line');
      h.ok(versionLine(tree)!.startsWith('Version 2 · '), `the app runs its second version, and the sheet says so (${versionLine(tree)})`);
    });
  });

  await h.test('whim sheet: a change that lands while the app runs shows "New version ready · Reload" on top; the app keeps its version until Reload opens the new one', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    const realNow = Date.now;
    try {
      await withLauncher({ examples: true, server: streamingServer(streams) }, async ({ tree, kv }) => {
        await waitFor(() => showing(tree, HomeScreen) && home(tree).props.apps.length > 0, 'the example apps');
        const app = tipSplitter(tree);
        await TestRenderer.act(async () => home(tree).props.onPromptAgain(app));
        await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('Add a tip slider'));
        await tap(() => tree.root.findByType(DescribePage).props.onContinue());
        await waitFor(() => planLoaded(tree), 'the change’s plan');
        await buildIt(tree);
        await waitFor(() => showing(tree, MakingPage) && streams.length === 1, 'the change being made');
        await press(button(tree, COPY.sheetClose));
        await tap(() => home(tree).props.onOpen(app));
        await waitFor(() => showing(tree, MiniAppView), `${APP_NAME} to open while its change is made`);
        const opened = runningApp(tree).props.tappedAt;
        await openSheet(tree);
        await waitFor(() => versionLine(tree) !== null, 'the version line');
        h.ok(!hasButton(tree, RELOAD_ROW), 'no Reload while the running version is the newest');
        await press(button(tree, COPY.sheetClose));

        // The change lands a minute later: a version's time is its commit's, to the second.
        Date.now = () => realNow() + 60_000;
        streams[0].push(resultEvent(APP_NAME));
        streams[0].end();
        await waitFor(() => new PendingBuildStore(kv).list().length === 0, 'the change delivered');
        await settle();
        h.eq(runningApp(tree).props.tappedAt, opened, 'nothing reloads by itself');
        await openSheet(tree);
        await waitFor(() => hasButton(tree, RELOAD_ROW), 'the Reload row');
        h.eq(controlsIn(tree)[0], RELOAD_ROW, 'on top of the sheet');
        h.eq(versionLine(tree), 'Version 1 · changed 1 min ago', 'the line still names the version that runs');
        const gaps = blockGaps(button(tree, RELOAD_ROW));
        h.ok(gaps.length === 3 && gaps.every((gap) => gap === gaps[0]) && gaps[0] > 0,
          `the same space under each block: the name, the Reload row, the send area (${gaps.join(', ')})`);

        await press(button(tree, RELOAD_ROW));
        await waitFor(() => showing(tree, MiniAppView) && runningApp(tree).props.tappedAt !== opened, 'the app to open again');
        h.eq(runningApp(tree).props.installedApp.id, app.id, 'the same app');
        await openSheet(tree);
        await waitFor(() => versionLine(tree) === 'Version 2 · changed just now', 'the new version’s line');
        h.ok(!hasButton(tree, RELOAD_ROW), 'on the new version, no Reload');
      });
    } finally {
      Date.now = realNow;
    }
  });

  await h.test('whim sheet: a failed change of the running app shows See why, still after its toast has gone, opening its Failure page in the sheet; no row before it fails or once a new change runs', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ examples: true, server: streamingServer(streams) }, async ({ tree, kv, clock }) => {
      await openTipSplitter(tree);
      await paintRunningApp(tree);
      const launch = runningApp(tree).props.tappedAt;
      await openSheet(tree);
      h.ok(!hasButton(tree, SEE_WHY_ROW), 'no See why while nothing has failed');
      h.eq(dotsIn(tree), [], 'and no dot in the sheet');
      await press(button(tree, COPY.sheetClose));

      await makeChange(tree, streams);
      streams[0].push({ type: 'failure', reason: 'The change did not build.', attempts: 1, diagnostics: [] });
      streams[0].end();
      await waitFor(() => changeFailed(kv), 'the change to fail');
      await settle();
      h.eq(toastOf(tree)?.action, COPY.toastSeeWhy, 'setup: the failed-change toast is up');
      await TestRenderer.act(async () => clock.fire(toastDuration({ message: COPY.changeFailedToast, action: { label: COPY.toastSeeWhy, onPress: () => undefined } })));
      await waitFor(() => toastOf(tree) === null, 'the toast to expire');

      await openSheet(tree);
      h.eq(controlsIn(tree)[0], SEE_WHY_ROW, 'See why stands on top of the sheet once the toast has gone');
      h.eq(dotsIn(tree), [COLORS.light.danger], 'the row carries the orb’s failed dot: one 8 pt dot, in the danger colour');
      h.ok(controlsIn(tree).includes(COPY.whimSheetAsk), 'with the send area still there: no change is being made');
      await press(button(tree, SEE_WHY_ROW));
      await waitFor(() => showing(tree, FailurePage), 'the Failure page');
      h.eq(tree.root.findByType(FailurePage).props.changing, true, 'the failed change’s page, which says the current version still works');
      h.ok(makingSheetOpen(tree) && !hasButton(tree, COPY.whimSheetBackToApps), 'in the sheet, in place of its rows');
      h.ok(runningApp(tree).props.tappedAt === launch && !showing(tree, HomeScreen), 'over the same running app');
      await press(button(tree, COPY.sheetClose));
      await openSheet(tree);
      h.eq(controlsIn(tree)[0], SEE_WHY_ROW, 'the row stays while the change stays failed');

      await typeWords(tree, 'Make it purple');
      await press(button(tree, COPY.whimSheetSend));
      await waitFor(() => planLoaded(tree), 'the new change’s plan');
      await press(button(tree, COPY.planBuildEdit));
      await waitFor(() => streams.length === 2 && !makingSheetOpen(tree), 'the new change being made');
      await openSheet(tree);
      h.ok(hasButton(tree, COPY.actionStopChange) && !hasButton(tree, SEE_WHY_ROW), 'once a new change runs, Stop the change and no See why');
      h.eq(dotsIn(tree), [], 'and no dot');
    });
  });

  await h.test('whim sheet: a change that ends needing a newer Whim, opened with See why over the running app, returns to the app on Not now', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ examples: true, server: streamingServer(streams) }, async ({ tree, kv, clock }) => {
      await openTipSplitter(tree);
      await paintRunningApp(tree);
      const launch = runningApp(tree).props.tappedAt;
      await makeChange(tree, streams);
      streams[0].push(stubFutureFrame('update'));
      await waitFor(() => changeFailed(kv), 'the change to fail');
      await settle();
      await TestRenderer.act(async () => clock.fire(toastDuration({ message: COPY.changeFailedToast, action: { label: COPY.toastSeeWhy, onPress: () => undefined } })));
      await waitFor(() => toastOf(tree) === null, 'the toast to expire');
      await openSheet(tree);
      await press(button(tree, SEE_WHY_ROW));
      await waitFor(() => showing(tree, FailurePage), 'the Failure page');
      h.eq(tree.root.findByType(FailurePage).props.kind, 'needs-update', 'the page of a change only a newer Whim can finish');
      await press(button(tree, COPY.updateNotNow));
      h.ok(!showing(tree, FailurePage) && !showing(tree, HomeScreen), 'Not now leaves the page and does not go Home');
      h.ok(showing(tree, MiniAppView) && runningApp(tree).props.tappedAt === launch, 'the same app is still running on screen');
      streams[0].end();
    });
  });

  await h.test('whim sheet: sending grows the same sheet into the plan page for a change of this app, with the app still running; closing the plan returns to the app', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ examples: true, server: streamingServer(streams) }, async ({ tree, sent }) => {
      const app = await openTipSplitter(tree);
      const launch = runningApp(tree).props.tappedAt;
      await openSheet(tree);
      h.eq(button(tree, COPY.whimSheetSend).props.disabled, true, 'the arrow waits for words');
      const modal = tree.root.find(isHost('Modal'));
      h.eq(tree.root.findByType(Sheet).props.detent, 'fit', 'the sheet fits its rows');
      await typeWords(tree, 'Add a tip slider');
      await press(button(tree, COPY.whimSheetSend));
      await waitFor(() => showing(tree, PlanPage), 'the plan page');
      h.eq(tree.root.findByType(PlanPage).props.editing?.id, app.id, 'the plan is for a change of this app');
      h.eq(sent.find((r) => r.path === '/v1/clarify')?.body?.prompt, 'Add a tip slider', 'asked about the words typed');
      h.ok(tree.root.findAll(isHost('Modal')).includes(modal), 'in the same sheet, never closed in between');
      h.eq(tree.root.findByType(Sheet).props.detent, 'large', 'grown to the plan’s height');
      h.ok(showing(tree, MiniAppView) && runningApp(tree).props.tappedAt === launch, 'the app keeps running under it');
      h.ok(!showing(tree, HomeScreen), 'and Home is not drawn under it');

      await press(button(tree, COPY.sheetClose));
      h.ok(!makingSheetOpen(tree), 'closing the plan closes the sheet');
      h.ok(showing(tree, MiniAppView) && runningApp(tree).props.tappedAt === launch, 'onto the same running app');
      h.ok(!showing(tree, HomeScreen), 'not Home');
      await openSheet(tree);
      h.eq(field(tree).props.value, '', 'the words went with the change: the field starts empty again');
    });
  });

  await h.test('whim sheet: a close that lands before the app is drawn again (Make it, then the close control, both on the change’s plan as drawn) keeps no draft: the change runs on detached from one request, and the next Change it starts afresh instead of on the plan Make it already took', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ examples: true, server: streamingServer(streams) }, async ({ tree, kv, sent }) => {
      const app = await openTipSplitter(tree);
      const launch = runningApp(tree).props.tappedAt;
      await openSheet(tree);
      await typeWords(tree, 'Add a tip slider');
      await press(button(tree, COPY.whimSheetSend));
      await waitFor(() => planLoaded(tree), 'the change’s plan');
      const make = tree.root.findByType(PlanPage).props.onMake;
      const close = tree.root.findByType(MakingSheet).props.onClose;
      await tap(() => { make(); close(); });
      await waitFor(() => streams.length === 1, 'the change being made');
      h.ok(!makingSheetOpen(tree) && showing(tree, MiniAppView) && runningApp(tree).props.tappedAt === launch, 'the sheet closed onto the same running app');
      h.eq(sent.filter((r) => r.path === '/v1/generate').length, 1, 'with one request for the change');
      streams[0].push(resultEvent(APP_NAME));
      streams[0].end();
      await waitFor(() => new PendingBuildStore(kv).list().length === 0, 'the change delivered');
      await settle();
      h.ok(showing(tree, MiniAppView) && !makingSheetOpen(tree), 'it ended under the running app, which never left it');
      await openSheet(tree);
      await press(button(tree, COPY.whimSheetBackToApps));
      await TestRenderer.act(async () => home(tree).props.onPromptAgain(app));
      h.ok(showing(tree, DescribePage) && !showing(tree, PlanPage), 'asking to change the app again opens Describe, not the spent plan');
      h.eq(tree.root.findByType(DescribePage).props.text, '', 'with no words kept');
    });
  });

  await h.test('whim sheet: History opens History for this app', async () => {
    await withLauncher({ examples: true, server: never }, async ({ tree }) => {
      const app = await openTipSplitter(tree);
      await openSheet(tree);
      await press(button(tree, COPY.actionHistory));
      await waitFor(() => showing(tree, HistoryScreen), 'History');
      h.eq(tree.root.findByType(HistoryScreen).props.app.id, app.id, 'for the app the sheet was opened over');
      h.ok(!makingSheetOpen(tree), 'the sheet is gone');
    });
  });

  await h.test('whim sheet: Report a problem is pushed inside the sheet over the running app; its back control and Android back return to the sheet', async () => {
    await withLauncher({ examples: true, server: never }, async ({ tree }) => {
      await openTipSplitter(tree);
      const launch = runningApp(tree).props.tappedAt;
      await openSheet(tree);
      const modal = tree.root.find(isHost('Modal'));
      for (const [name, back] of [
        ['the back control', () => press(button(tree, COPY.backLabel))],
        ['Android back', () => androidBack(tree)],
      ] as const) {
        await press(button(tree, COPY.reportScreenTitle));
        await waitFor(() => hasButton(tree, COPY.reportSend), 'the report form');
        h.ok(textOf(sheetModal(tree)).includes(COPY.reportScreenTitle) && !hasButton(tree, COPY.whimSheetBackToApps), `${name}: the report replaces the sheet’s rows`);
        h.ok(tree.root.findAll(isHost('Modal')).length === 1 && tree.root.findAll(isHost('Modal')).includes(modal), `${name}: inside the same sheet`);
        h.ok(runningApp(tree).props.tappedAt === launch, `${name}: over the same running app`);
        await back();
        h.ok(hasButton(tree, COPY.whimSheetBackToApps) && !hasButton(tree, COPY.reportSend), `${name}: returns to the sheet’s rows`);
      }
    });
  });

  await h.test('whim sheet: Back to your apps closes the app and goes Home', async () => {
    await withLauncher({ examples: true, server: never }, async ({ tree }) => {
      await openTipSplitter(tree);
      await openSheet(tree);
      await press(button(tree, COPY.whimSheetBackToApps));
      h.ok(showing(tree, HomeScreen) && !showing(tree, MiniAppView), 'Home, with the app closed');
      h.ok(!makingSheetOpen(tree), 'and no sheet');
    });
  });

  await h.test('whim sheet: Android back closes the sheet and leaves the app running', async () => {
    await withLauncher({ examples: true, server: never }, async ({ tree }) => {
      await openTipSplitter(tree);
      const launch = runningApp(tree).props.tappedAt;
      await openSheet(tree);
      await androidBack(tree);
      h.ok(!makingSheetOpen(tree), 'the sheet closes');
      h.ok(showing(tree, MiniAppView) && runningApp(tree).props.tappedAt === launch && !showing(tree, HomeScreen), 'onto the same running app');
    });
  });

  await h.test('whim sheet: words typed in the send area survive the rebuild a text-size change makes of the sheet', async () => {
    await withLauncher({ examples: true, server: never }, async ({ tree }) => {
      await openTipSplitter(tree);
      await openSheet(tree);
      await typeWords(tree, 'Round to the nearest dollar');
      const before = field(tree);
      try {
        windowMetrics.fontScale = 1.35;
        await TestRenderer.act(async () => { setColorScheme('dark'); });
        h.ok(field(tree) !== before, 'the sheet’s content is built again at the new size');
        h.eq(field(tree).props.value, 'Round to the nearest dollar', 'with the words still in the field');
      } finally {
        windowMetrics.fontScale = 1;
        await TestRenderer.act(async () => { setColorScheme('light'); });
      }
    });
  });
}
