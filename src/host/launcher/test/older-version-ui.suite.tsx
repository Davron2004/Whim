/** A change asked for while the app is on an older version (`prompt-flow` "A change asked for on an
 *  older version says so before anything is sent"; decision #82's owner direction; #184, #211), driven
 *  through the real shell over a real version store, real stores and a scripted server. From every
 *  place a change starts, one page in the same sheet asks where it should go before a request leaves
 *  the phone, and the words are kept: to the newest version, which the app goes to first, or to a copy
 *  of the version it is on, which lands with the change, on data of its own. A change lands after the
 *  version it was made from, wherever the app has gone meanwhile, and one that landed before Whim was
 *  killed is not made again. Apps an older Whim made to share data say so. */
import TestRenderer from 'react-test-renderer';
import { Harness } from './harness';
import { COPY, changedTitle, copyOfName, copyReadyTitle, editingEyebrow, olderVersionLine, quotedWords, sharesDataLine } from '../copy';
import HistoryScreen from '../HistoryScreen';
import HomeScreen from '../HomeScreen';
import MiniAppView from '../MiniAppView';
import FailurePage from '../FailurePage';
import MakingPage from '../MakingPage';
import ReadyPage from '../ReadyPage';
import { AppCrashed } from '../AppCrashed';
import { DescribePage } from '../DescribePage';
import { OlderVersionPage } from '../OlderVersionPage';
import { PlanPage } from '../PlanPage';
import { AppIndex, type InstalledApp } from '../app-index';
import { StoreAccess } from '../store-access';
import { PendingBuildStore } from '../pending-builds';
import { DataCopyJournal } from '../data-copy-journal';
import { JOURNAL_KEY, LAST_RUN_KEY } from '../run-journal';
import { promptEnvelope } from '../prompt-envelope';
import type { KVBackend } from '../../version-store/fs/kv-fs';
import { createStorageEngine, peekAppliedSchema } from '../../storage-engine';
import type { SchemaArtifact, StorageEngine } from '../../storage-engine/contract';
import { burnedIdFloor } from '../../storage-engine/schema';
import { APP_BUNDLES } from '../../../runtime/generated/app-bundles';
import { rebuild, sharerOf } from './change-rig';
import { failNativeCopiesWith, hasDatabase, savedUserData, saveUserData } from './native-storage';
import { consentStatus, revokeConsent } from '../ai-consent';
import { termsStatus } from '../terms-acceptance';
import { createMmkvBackend } from '../../version-store/fs/mmkv-backend';
import { hardwareBack } from './native-host';
import { inAct, androidBack, button, hostType, press, screenReaderElement, textOf, unmountScreen } from './react-screen';
import { chooseRow, dismissToast, longPress, pressToastAction, tileLabels, toastOf } from './home-rig';
import { firstRunOpen, makingSheetOpen, json, planLoaded, resultEvent, settle, sseStream, waitFor, withLauncher, type Launcher, type SentRequest, type Tree } from './rendered-launcher';
import { streamingServer } from './prompt-flow-ui.suite';
import { afterRelaunch } from './attempt-lifecycle-ui.suite';
import { controlsIn, hasButton, home, openSheet, openTipSplitter, runningApp, sheetModal, showing, typeWords } from './whim-sheet-ui.suite';
import { makeChange, orbState, pageOf, paintRunningApp, send } from './changing-in-use-ui.suite';
import RENDER_ERROR_FRAME from './render-error-frame.json';

const TIPS = 'tip-splitter';
const WATER = 'water-counter';
const NAMES: Readonly<Record<string, string>> = { [TIPS]: 'Tip Splitter', [WATER]: 'Water Counter' };
const WORDS = 'Add a tip slider';

/** The shell's own app list and store access: a second access over the same phone would not see the
 *  versions this one has read. */
function phoneOf(tree: Tree): { index: AppIndex; access: StoreAccess } {
  const shell = tree.root.find((n) => typeof n.type === 'function' && n.props.access instanceof StoreAccess && n.props.index instanceof AppIndex);
  return { index: shell.props.index, access: shell.props.access };
}

const idsOf = async (read: Promise<{ id: string }[]>) => (await inAct(() => read)).map((version) => version.id);

/** The example `id` with three versions, on version `on`; every version id, oldest first. */
async function threeVersions(tree: Tree, id: string, on: 1 | 2 | 3): Promise<string[]> {
  await waitFor(() => showing(tree, HomeScreen) && home(tree).props.apps.length > 0, 'the example apps');
  const { access, index } = phoneOf(tree);
  for (const n of [2, 3]) {
    const app = index.get(id)!;
    await rebuild(access, app, { record: app.record, bundleSource: `${APP_BUNDLES[id]}\n// version ${n}`, source: `SOURCE ${n}`, prompt: promptEnvelope(`version ${n} words`) });
  }
  const versions = (await idsOf(access.timeline(index.get(id)!))).reverse();
  await access.rollback(index.get(id)!, versions[on - 1]);
  return versions;
}

const asked = (tree: Tree) => showing(tree, OlderVersionPage);
const older = (tree: Tree) => tree.root.findByType(OlderVersionPage);
/** The page's rows, by the title each starts with. */
const row = (tree: Tree, title: string) => {
  const found = sheetModal(tree).findAll((n) => hostType(n) === 'Pressable' && String(n.props.accessibilityLabel).startsWith(title));
  if (found.length !== 1) throw new Error(`expected one row "${title}", got ${found.length}`);
  return found[0];
};
const aiRequests = (sent: readonly SentRequest[]) => sent.map((r) => r.path).filter((path) => path.startsWith('/v1/'));
const bodyOf = (sent: readonly SentRequest[], path: string) => sent.filter((r) => r.path === path).at(-1)?.body as { prompt?: string; app?: { description?: string; source?: string; appliedSchema?: { collections: unknown[] } } } | undefined;

const describeWords = async (tree: Tree, words: string) => {
  await waitFor(() => showing(tree, DescribePage), 'Describe');
  await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText(words));
  await press(button(tree, COPY.flowContinue));
};

/** Every place a change starts, up to the moment its words are sent. */
const WHIM_SHEET = 'the Whim sheet inside the running app';
const ENTRIES: readonly { from: string; inApp?: true; words?: string; ask: (tree: Tree) => Promise<void> }[] = [
  {
    from: 'the tile menu’s Change it',
    ask: async (tree) => {
      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionChangeIt);
      await describeWords(tree, WORDS);
    },
  },
  {
    from: 'History’s current version',
    ask: async (tree) => {
      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionHistory);
      await waitFor(() => showing(tree, HistoryScreen), 'History');
      const isCurrent = (n: TestRenderer.ReactTestInstance) => typeof n.type === 'function' && n.props.row?.isCurrent === true && typeof n.props.onToggle === 'function';
      await waitFor(() => tree.root.findAll(isCurrent).length > 0, 'the current version’s row');
      await TestRenderer.act(async () => tree.root.findAll(isCurrent)[0].props.onToggle());
      await press(button(tree, COPY.actionChangeIt));
      await describeWords(tree, WORDS);
    },
  },
  {
    from: WHIM_SHEET,
    inApp: true,
    ask: async (tree) => {
      await openTipSplitter(tree);
      await paintRunningApp(tree);
      await openSheet(tree);
      await typeWords(tree, WORDS);
      await press(button(tree, COPY.whimSheetSend));
    },
  },
  {
    from: 'Ask Whim to fix it on the crash screen',
    inApp: true,
    words: COPY.appCrashedFixRequest,
    ask: async (tree) => {
      await openTipSplitter(tree);
      await send(pageOf(await paintRunningApp(tree)), RENDER_ERROR_FRAME);
      await waitFor(() => showing(tree, AppCrashed), 'the crash screen');
      await press(button(tree, COPY.appCrashedAskFix));
      await waitFor(() => hasButton(tree, COPY.whimSheetSend), 'the Whim sheet');
      await press(button(tree, COPY.whimSheetSend));
    },
  },
];

async function makeIt(tree: Tree, streams: readonly unknown[]): Promise<void> {
  const before = streams.length;
  await waitFor(() => planLoaded(tree), 'the plan');
  await press(button(tree, COPY.planBuildEdit));
  await waitFor(() => streams.length === before + 1, 'the change being made');
}

async function land(kv: KVBackend, stream: ReturnType<typeof sseStream>, name = NAMES[TIPS]): Promise<void> {
  stream.push(resultEvent(name));
  stream.end();
  await waitFor(() => new PendingBuildStore(kv).list().length === 0, 'the change delivered');
  await settle();
}

const scenario = (body: (launcher: Launcher, streams: ReturnType<typeof sseStream>[]) => Promise<void>) => {
  const streams: ReturnType<typeof sseStream>[] = [];
  return withLauncher({ examples: true, server: streamingServer(streams) }, (launcher) => body(launcher, streams));
};

/** What the phone has stored of the two acts, as the shell reads it: the terms, then the consent. */
const permissions = (): string[] => {
  const kv = createMmkvBackend('whim.launcher');
  return [termsStatus(kv).kind, consentStatus(kv).kind];
};

/** A phone on which nothing was agreed to yet. `unpermitted`: every request, the health probes
 *  included, that left while either consent was missing. */
const beforePermission = (body: (launcher: Launcher & { unpermitted: string[] }, streams: ReturnType<typeof sseStream>[]) => Promise<void>) => {
  const streams: ReturnType<typeof sseStream>[] = [];
  const unpermitted: string[] = [];
  const noted = (path: string) => { if (permissions().join() !== 'accepted,granted') unpermitted.push(path); };
  const answer = streamingServer(streams);
  return withLauncher(
    {
      examples: true,
      terms: false,
      consent: false,
      health: () => { noted('/health'); return json({ service: 'whim-server' }); },
      server: (request) => { noted(request.path); return answer(request); },
    },
    (launcher) => body({ ...launcher, unpermitted }, streams),
  );
};

/** The words in the Whim sheet's field, or `undefined` while it is not open. */
const sheetWords = (tree: Tree): string | undefined =>
  tree.root.findAll((n) => hostType(n) === 'TextInput' && n.props.accessibilityLabel === COPY.whimSheetAsk)[0]?.props.value;

export async function runOlderVersionUiTests(h: Harness): Promise<void> {
  for (const { from, inApp, ask, words = WORDS } of ENTRIES) {
    await h.test(`older version: from ${from}, one page in the same sheet asks where the change should go before anything is sent; the newest version gets it, made from that version`, async () => {
      await scenario(async ({ tree, kv, sent }, streams) => {
        const [v1, v2, v3] = await threeVersions(tree, TIPS, 2);
        await ask(tree);
        await waitFor(() => asked(tree), 'the older-version page');
        await settle();
        const page = textOf(older(tree));
        h.eq([page.includes(COPY.olderVersionTitle), page.includes(olderVersionLine(NAMES[TIPS], 2, 3))], [true, true], '"You’re on an older version", version 2 of 3');
        h.ok(textOf(older(tree)).includes(quotedWords(words).slice(0, 20)), 'over the person’s own words');
        h.eq(controlsIn(tree).filter((label) => label !== COPY.backLabel).map((label) => label.split(',')[0]), [COPY.olderVersionNewest, COPY.olderVersionCopy], 'its two choices, and nothing else to press');
        h.eq([aiRequests(sent), new PendingBuildStore(kv).list()], [[], []], 'nothing was sent and nothing is being made');

        await press(row(tree, COPY.olderVersionNewest));
        await waitFor(() => aiRequests(sent).includes('/v1/clarify'), 'the change to be asked about');
        const { access, index } = phoneOf(tree);
        h.eq(await inAct(() => access.activeId(index.get(TIPS)!)), v3, 'the app is on its newest version');
        const clarify = bodyOf(sent, '/v1/clarify');
        h.ok(String(clarify?.prompt).startsWith(words) && clarify?.app?.description === 'version 3 words', `the words, about the version they now change (${clarify?.app?.description})`);
        await makeIt(tree, streams);
        h.eq(bodyOf(sent, '/v1/generate')?.app?.source, 'SOURCE 3', 'and that version’s code');
        await land(kv, streams[0]);
        const line = await idsOf(access.history(index.get(TIPS)!));
        h.eq([line.slice(1), index.list().filter((app) => app.name === NAMES[TIPS]).length], [[v3, v2, v1], 1], 'the change is the app’s next version, after the newest, with no second app');
        h.eq(await inAct(() => access.activeId(index.get(TIPS)!)), line[0], 'which it is on');
      });
    });

    await h.test(`older version: from ${from}, "Change a copy of this one" makes the change on a new app from the version the person was on, and leaves the app alone`, async () => {
      await scenario(async ({ tree, kv, sent }, streams) => {
        const [v1, v2, v3] = await threeVersions(tree, TIPS, 2);
        await ask(tree);
        await waitFor(() => asked(tree), 'the older-version page');
        await press(row(tree, COPY.olderVersionCopy));
        await waitFor(() => planLoaded(tree), 'the plan, with no question about data the app does not have');
        h.ok(textOf(tree.root.findByType(PlanPage)).includes(editingEyebrow(copyOfName(NAMES[TIPS]))), 'the plan says it is a copy that changes');
        h.eq(new AppIndex(kv).list().length, 3, 'no copy exists before the change is made');
        await makeIt(tree, streams);
        h.eq(bodyOf(sent, '/v1/generate')?.app?.source, 'SOURCE 2', 'the change is made from the version the person was on');
        const [record] = new PendingBuildStore(kv).list();
        h.eq([record.editingAppId, record.baseVersionId, record.copyOf], [undefined, v2, { id: TIPS, data: 'fresh' }], 'and its record says so');
        if (inApp) {
          h.ok(!makingSheetOpen(tree) && runningApp(tree).props.installedApp.id === TIPS, 'the app runs on under it');
          await openSheet(tree);
          h.ok(textOf(sheetModal(tree)).includes(COPY.whimSheetMakingCopy) && hasButton(tree, COPY.actionStop), 'its Whim sheet says a copy is being made, with Stop');
          await press(button(tree, COPY.sheetClose));
        } else {
          h.eq([tree.root.findByType(MakingPage).props.name, tree.root.findByType(MakingPage).props.changing], [copyOfName(NAMES[TIPS]), true], '"Changing a copy of Tip Splitter"');
        }
        await land(kv, streams[0]);

        const { access, index } = phoneOf(tree);
        const copy = index.get(record.id)!;
        h.eq([copy.name, copy.storageGroupId, access.engineAppId(copy)], [NAMES[TIPS], undefined, copy.id], 'the copy is an app of its own, on its own data');
        const [own, ...before] = await idsOf(access.history(copy));
        h.eq([before, await inAct(() => access.activeId(copy))], [[v2, v1], own], 'the version the person was on, then the change');
        h.eq([(await idsOf(access.timeline(index.get(TIPS)!))), await inAct(() => access.activeId(index.get(TIPS)!))], [[v3, v2, v1], v2], 'the app gained nothing, lost nothing and stayed where it was');
        if (inApp) {
          h.eq([runningApp(tree).props.installedApp.id, toastOf(tree)], [TIPS, { message: copyReadyTitle(NAMES[TIPS]), action: COPY.actionOpen }], 'the app still runs, and a toast says the copy is ready');
          h.eq(orbState(tree), COPY.orbStateFinished, 'with the orb’s dot: another app finished, not a newer version of this one');
          if (from === WHIM_SHEET) {
            // The toast is missed: the sheet still says what the dot is for.
            await dismissToast(tree);
            await openSheet(tree);
            h.ok(!textOf(sheetModal(tree)).includes(COPY.whimSheetNewVersion), 'no newer version of the app that runs is claimed');
            await press(button(tree, `${copyReadyTitle(NAMES[TIPS])}, ${COPY.actionOpen}`));
          } else {
            await pressToastAction(tree);
          }
          await waitFor(() => runningApp(tree).props.installedApp.id === copy.id, 'the copy to open');
          h.eq(orbState(tree), '', 'and it opens with no dot: nothing finished over it');
        } else {
          const ready = tree.root.findByType(ReadyPage);
          h.eq([ready.props.app.id, textOf(ready).includes(COPY.readyOnHome)], [copy.id, true], 'Ready shows the copy: it is new on the home screen');
        }
      });
    });
  }

  for (const { from, ask, words = WORDS } of ENTRIES.filter((entry) => entry.inApp)) {
    for (const [choice, source] of [[COPY.olderVersionNewest, 'SOURCE 3'], [COPY.olderVersionCopy, 'SOURCE 2']] as const) {
      await h.test(`older version, permission due: from ${from}, the legal page comes first over the app, then the older-version page, then the plan ("${choice}"); nothing is sent before both consents are stored`, async () => {
        await beforePermission(async ({ tree, sent, unpermitted }, streams) => {
          await threeVersions(tree, TIPS, 2);
          await ask(tree);
          await waitFor(() => firstRunOpen(tree), 'the first-run sheet');
          await settle();
          const launch = runningApp(tree).props.tappedAt;
          h.eq([asked(tree), makingSheetOpen(tree), aiRequests(sent)], [false, false, []], 'permission is asked for first, and alone');
          await press(button(tree, COPY.firstRunTermsCheck));
          h.eq([asked(tree), permissions(), aiRequests(sent)], [false, ['absent', 'absent'], []], 'ticking the terms box stores nothing and goes nowhere');
          await press(button(tree, COPY.consentAgree));
          await waitFor(() => asked(tree), 'the older-version page');
          await settle();
          h.eq([firstRunOpen(tree), showing(tree, DescribePage), runningApp(tree).props.tappedAt], [false, false, launch], 'it takes the legal page’s place over the same running app, with no other page between');
          h.ok(textOf(older(tree)).includes(quotedWords(words).slice(0, 20)), 'over the person’s own words');
          h.eq([permissions(), aiRequests(sent)], [['accepted', 'granted'], []], 'both consents are stored and still nothing was sent: where the change goes is not settled');

          await press(row(tree, choice));
          await makeIt(tree, streams);
          h.ok(String(bodyOf(sent, '/v1/clarify')?.prompt).startsWith(words), 'the words go out as they were');
          h.eq(bodyOf(sent, '/v1/generate')?.app?.source, source, 'about the version chosen');
          h.eq([makingSheetOpen(tree), orbState(tree)], [false, COPY.orbStateChanging], 'and the change is made under the app’s orb');
          h.eq(unpermitted, [], 'no request left before both consents were stored');
        });
      });
    }

    await h.test(`older version, permission due: from ${from}, declining the legal page, or leaving either page after agreeing, returns to the app with the words kept`, async () => {
      await beforePermission(async ({ tree, sent }) => {
        await threeVersions(tree, TIPS, 2);
        await ask(tree);
        await waitFor(() => firstRunOpen(tree), 'the first-run sheet');
        const launch = runningApp(tree).props.tappedAt;
        let kept: string | undefined;
        const theApp = (what: string) =>
          h.eq([showing(tree, HomeScreen), firstRunOpen(tree), makingSheetOpen(tree), runningApp(tree).props.tappedAt], [false, false, false, launch], `${what}: the same launch of the app, and nothing over it`);
        const backInApp = async (what: string) => {
          theApp(what);
          await openSheet(tree);
          const held = sheetWords(tree);
          h.ok(held?.startsWith(words) === true && held === (kept ?? held), `${what}: the words are in its Whim sheet, whole (${held})`);
          kept = held;
        };
        await press(button(tree, COPY.consentDecline));
        await backInApp('declined');
        h.eq([permissions(), sent.length], [['absent', 'absent'], 0], 'declining stored nothing');

        await press(button(tree, COPY.whimSheetSend));
        await waitFor(() => firstRunOpen(tree), 'the first-run sheet again');
        await press(button(tree, COPY.firstRunTermsCheck));
        await press(button(tree, COPY.consentAgree));
        await waitFor(() => asked(tree), 'the older-version page');
        await press(button(tree, COPY.sheetClose));
        await backInApp('left on the older-version page');
        h.eq(aiRequests(sent), [], 'and nothing was sent');

        await press(button(tree, COPY.whimSheetSend));
        await waitFor(() => asked(tree), 'the older-version page, with no permission left to ask for');
        await press(row(tree, COPY.olderVersionCopy));
        await waitFor(() => planLoaded(tree), 'the plan');
        await press(button(tree, COPY.sheetClose));
        theApp('left on the plan');
        await TestRenderer.act(async () => { hardwareBack(); });
        await waitFor(() => showing(tree, HomeScreen) && !showing(tree, MiniAppView), 'Home');
        await longPress(tree, NAMES[TIPS]);
        await chooseRow(tree, COPY.actionChangeIt);
        await waitFor(() => planLoaded(tree), 'the plan, as it was left');
        h.eq([tree.root.findByType(PlanPage).props.screen.text, phoneOf(tree).index.list().length], [kept, 3], 'its words are still on it, and no app was made of them');
      });
    });
  }

  await h.test('older version, permission due: Try again on a failed change asks for permission, then where the change goes, over its words', async () => {
    await scenario(async ({ tree, kv, sent }, streams) => {
      const [v1] = await threeVersions(tree, TIPS, 3);
      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionChangeIt);
      await describeWords(tree, WORDS);
      await makeIt(tree, streams);
      streams[0].push({ type: 'failure', reason: 'It did not run.', diagnostics: [] });
      streams[0].end();
      await waitFor(() => showing(tree, FailurePage), 'the Failure page');
      await press(button(tree, COPY.sheetClose));
      const { access, index } = phoneOf(tree);
      await inAct(() => access.rollback(index.get(TIPS)!, v1));
      revokeConsent(kv);
      const before = sent.length;
      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionTryAgain);
      await waitFor(() => firstRunOpen(tree), 'the first-run sheet');
      h.ok(!asked(tree), 'permission first');
      await press(button(tree, COPY.consentAgree));
      await waitFor(() => asked(tree), 'the older-version page');
      h.eq([textOf(older(tree)).includes(quotedWords(WORDS)), aiRequests(sent.slice(before)), streams.length], [true, [], 1], 'over the words it was asked for with, and nothing is made yet');
    });
  });

  for (const [answer, data, kept] of [[COPY.copyQuestionData, 'copy', '1'], [COPY.copyQuestionFresh, 'fresh', undefined]] as const) {
    await h.test(`older version: a copy of an app that has saved data asks "${COPY.copyQuestionTitle}" once, as the sheet’s next page; "${answer}" is what the copy gets as the change lands`, async () => {
      await scenario(async ({ tree, kv, sent }, streams) => {
        await threeVersions(tree, WATER, 1);
        saveUserData(WATER);
        await longPress(tree, NAMES[WATER]);
        await chooseRow(tree, COPY.actionChangeIt);
        await describeWords(tree, WORDS);
        await waitFor(() => asked(tree), 'the older-version page');
        await press(row(tree, COPY.olderVersionCopy));
        await waitFor(() => textOf(sheetModal(tree)).includes(COPY.copyQuestionTitle), 'the data question');
        h.eq(controlsIn(tree).filter((label) => label !== COPY.backLabel).map((label) => label.split(',')[0]), [COPY.copyQuestionData, COPY.copyQuestionFresh], 'in the one open sheet, its two answers in place of the choice');
        for (const label of [COPY.copyQuestionData, COPY.copyQuestionFresh]) h.ok(screenReaderElement(row(tree, label)) === row(tree, label), `"${label}" is its own element`);
        h.eq(aiRequests(sent), [], 'nothing was sent yet');

        await androidBack(tree);
        h.ok(asked(tree) && hasButton(tree, COPY.backLabel) && textOf(older(tree)).includes(COPY.olderVersionTitle), 'Android back goes one step back, to the choice');
        await press(button(tree, COPY.backLabel));
        h.eq(tree.root.findByType(DescribePage).props.text, WORDS, 'and the back control to the words, as they were');
        await press(button(tree, COPY.flowContinue));
        await waitFor(() => asked(tree), 'the older-version page again');
        await press(row(tree, COPY.olderVersionCopy));
        await waitFor(() => textOf(sheetModal(tree)).includes(COPY.copyQuestionTitle), 'the data question again');
        await press(row(tree, answer));
        await makeIt(tree, streams);

        const [record] = new PendingBuildStore(kv).list();
        h.eq([record.copyOf, hasDatabase(`${record.id}.db`)], [{ id: WATER, data }, false], 'the answer is on the change’s record, and nothing is copied while it is made');
        await press(button(tree, COPY.sheetClose));
        h.eq(tileLabels(tree).filter((label) => label.startsWith(NAMES[WATER])), [`${NAMES[WATER]}, making`, `${NAMES[WATER]}, example`], 'the copy is a tile of its own meanwhile, and the app’s own reads as ever');
        await land(kv, streams[0], NAMES[WATER]);
        h.eq([savedUserData(record.id), savedUserData(WATER)], [kept, '1'], 'the copy has the data it was to have, and the app its own');
        h.eq(toastOf(tree)?.message, copyReadyTitle(NAMES[WATER]), 'Home says the copy is ready');
        h.eq(tileLabels(tree).filter((label) => label.startsWith(NAMES[WATER])), [`${NAMES[WATER]}, copy`, `${NAMES[WATER]}, example`], 'and its tile reads "Copy": it shares nothing');
      });
    });
  }

  await h.test('older version: a field the app gains while a copy with its data is changed stays out of that copy, which starts from what the change was written for (#333)', async () => {
    await scenario(async ({ tree, kv, sent }, streams) => {
      const versions = await threeVersions(tree, WATER, 1);
      const drinks = phoneOf(tree).index.get(WATER)!.record.schemaArtifact!;
      const withNote = structuredClone(drinks);
      withNote.collections.Drinks.fields.note = { id: 'f2', type: 'text', default: '' };
      const inStore = (appId: string, schema: SchemaArtifact, body: (engine: StorageEngine) => void) => {
        const engine = createStorageEngine({ appId, mode: 'persistent' });
        engine.open(schema);
        body(engine);
        engine.close();
      };
      inStore(WATER, drinks, (engine) => engine.records.append('Drinks', { at: 1 }));

      await longPress(tree, NAMES[WATER]);
      await chooseRow(tree, COPY.actionChangeIt);
      await describeWords(tree, WORDS);
      await waitFor(() => asked(tree), 'the older-version page');
      await press(row(tree, COPY.olderVersionCopy));
      await waitFor(() => textOf(sheetModal(tree)).includes(COPY.copyQuestionTitle), 'the data question');
      await press(row(tree, COPY.copyQuestionData));
      await makeIt(tree, streams);
      const [record] = new PendingBuildStore(kv).list();
      const drinksColumn = { id: 'c1', active: [{ id: 'f1', type: 'date' }], retired: [] };
      h.eq([bodyOf(sent, '/v1/generate')?.app?.appliedSchema, record.knownSchema], [{ collections: [drinksColumn] }, { collections: [drinksColumn] }], 'the attempt keeps what its request said the store holds');

      // Meanwhile a change of the app itself, with a field of its own under the same next id, is opened and used.
      inStore(WATER, withNote, (engine) => engine.records.append('Drinks', { at: 2, note: 'the app’s own' }));
      await land(kv, streams[0], NAMES[WATER]);

      const copy = phoneOf(tree).index.get(record.id)!;
      h.eq([copy.dataCopied, (await idsOf(phoneOf(tree).access.history(copy))).slice(1)], [true, [versions[0]]], 'setup: the copy landed with the data');
      h.eq([peekAppliedSchema({ appId: copy.id }), burnedIdFloor(peekAppliedSchema({ appId: WATER }))], [{ collections: [drinksColumn] }, { c1: 2 }], 'the copy’s store never had the app’s new field, and the app’s has it');
      inStore(copy.id, withNote, (engine) => h.eq(engine.records.list('Drinks').map((drink) => [drink.at, drink.note]), [[1, ''], [2, '']], 'the copy has every record, and a field of its own under that id starts empty'));
      inStore(WATER, withNote, (engine) => h.eq(engine.records.list('Drinks').map((drink) => drink.note), ['', 'the app’s own'], 'the app’s note is where it was'));
    });
  });

  await h.test('older version: Whim killed after the copy was written and before the change landed shows a stopped tile, and no copy; Try again makes the same change on the same copy, unasked', async () => {
    await scenario(async ({ tree, kv, sent }, streams) => {
      const versions = await threeVersions(tree, WATER, 1);
      saveUserData(WATER);
      await unmountScreen(tree);
      // What the dead process had on disk: the attempt, and the copied data its entry never followed.
      const pending = new PendingBuildStore(kv);
      pending.create({ id: 'app-copy', prompt: WORDS, workingTitle: NAMES[WATER], baseVersionId: versions[0], copyOf: { id: WATER, data: 'copy' } });
      new DataCopyJournal(kv).put({ copyAppId: 'app-copy', sourceAppId: WATER, startedAt: 1 });
      saveUserData('app-copy');

      await afterRelaunch(async (next) => {
        h.eq(tileLabels(next).filter((label) => label.startsWith(NAMES[WATER])), [`${NAMES[WATER]}, stopped`, `${NAMES[WATER]}, example`], 'the attempt reads stopped, and no copy of the app is there');
        h.eq([savedUserData('app-copy'), new DataCopyJournal(kv).list()], [undefined, []], 'nor what it had copied');
        const before = sent.length;
        await TestRenderer.act(async () => home(next).props.onRetryPending(pending.get('app-copy')));
        await waitFor(() => streams.length === 1, 'the change being made again');
        h.eq([aiRequests(sent.slice(before)), asked(next)], [['/v1/generate'], false], 'the change is made at once: where it goes was settled');
        h.eq(new PendingBuildStore(kv).get('app-copy')?.copyOf, { id: WATER, data: 'copy' }, 'on the same copy');
        await land(kv, streams[0], NAMES[WATER]);
        h.eq([await idsOf(phoneOf(next).access.history(new AppIndex(kv).get('app-copy')!)).then(([, ...from]) => from), savedUserData('app-copy')], [[versions[0]], '1'], 'and lands from the version it was asked on, with the data');
      });
    });
  });

  await h.test('older version: a change that landed just before Whim was killed is the app’s new version at the next launch, not a change that didn’t work', async () => {
    await scenario(async ({ tree, kv }, streams) => {
      await waitFor(() => showing(tree, HomeScreen) && home(tree).props.apps.length > 0, 'the example apps');
      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionChangeIt);
      await describeWords(tree, WORDS);
      await makeIt(tree, streams);
      const recordOnDisk = kv.getString(`pending:${TIPS}`)!;
      await land(kv, streams[0]);
      await unmountScreen(tree);
      // What the dead process had on disk: the landed version, and the record and journal it had not settled.
      new PendingBuildStore(kv).create({ id: TIPS, prompt: WORDS, workingTitle: WORDS, editingAppId: TIPS });
      kv.set(`pending:${TIPS}`, recordOnDisk);
      kv.set(JOURNAL_KEY(TIPS), kv.getString(LAST_RUN_KEY(TIPS))!);
      kv.delete(LAST_RUN_KEY(TIPS));

      await afterRelaunch(async (next) => {
        h.ok(tileLabels(next).includes(`${NAMES[TIPS]}, example`), `its tile reads as before (${tileLabels(next).join(' | ')})`);
        h.eq([new PendingBuildStore(kv).list(), kv.getString(LAST_RUN_KEY(TIPS)) != null], [[], true], 'its record is gone and its journal is the app’s last-run report');
        const { access, index } = phoneOf(next);
        h.eq((await inAct(() => access.history(index.get(TIPS)!))).length, 2, 'and the change is there, once');
      });
    });
  });

  await h.test('older version: going back in History while a change is being made does not move the change: it lands as the app’s next version, which Reload opens, and no second app appears', async () => {
    await scenario(async ({ tree, kv }, streams) => {
      const [v1, v2, v3] = await threeVersions(tree, TIPS, 3);
      await openTipSplitter(tree);
      await paintRunningApp(tree);
      await makeChange(tree, streams);
      await openSheet(tree);
      await press(button(tree, COPY.actionHistory));
      await waitFor(() => showing(tree, HistoryScreen), 'History');
      const historyRow = () => tree.root.findAll((n) => typeof n.type === 'function' && n.props.row?.id === v1 && typeof n.props.onToggle === 'function');
      await waitFor(() => historyRow().length > 0, 'version 1’s row');
      await TestRenderer.act(async () => historyRow()[0].props.onToggle());
      await press(button(tree, COPY.historyUseVersion));
      await waitFor(() => toastOf(tree)?.action === COPY.toastUndo, 'the switch to land');
      const { access, index } = phoneOf(tree);
      h.eq(await inAct(() => access.activeId(index.get(TIPS)!)), v1, 'precondition: the app is on version 1');
      await press(button(tree, COPY.backLabel));
      await waitFor(() => showing(tree, MiniAppView) && !showing(tree, HistoryScreen), 'the app again');
      await paintRunningApp(tree);
      await dismissToast(tree);
      const launch = runningApp(tree).props.tappedAt;

      await land(kv, streams[0]);
      const line = await idsOf(access.history(index.get(TIPS)!));
      h.eq([line.slice(1), index.list().filter((app) => app.name === NAMES[TIPS]).length], [[v3, v2, v1], 1], 'it follows the version it was made from, on the one app');
      h.eq(toastOf(tree), { message: changedTitle(NAMES[TIPS]), action: COPY.actionReload }, 'and is offered as the app’s change');
      await pressToastAction(tree);
      await waitFor(() => runningApp(tree).props.tappedAt !== launch, 'Reload');
      h.eq([runningApp(tree).props.installedApp.id, await inAct(() => access.activeId(index.get(TIPS)!))], [TIPS, line[0]], 'which Reload opens');
    });
  });

  await h.test('older version: a copy with no change of its own keeps its versions in History, and a change on its older one asks where it goes and lands on that copy', async () => {
    await scenario(async ({ tree, kv }, streams) => {
      const [v1, v2, v3] = await threeVersions(tree, TIPS, 3);
      const { access, index } = phoneOf(tree);
      const copy = await inAct(() => access.fork(index.get(TIPS)!, v2));
      const installed = index.list().length;
      await TestRenderer.act(async () => home(tree).props.onHistory(copy));
      const listed = () => [...new Set(tree.root.findAll((n) => typeof n.type === 'function' && n.props.row?.id !== undefined && typeof n.props.onToggle === 'function').map((n) => n.props.row.id))];
      const versionRow = (id: string) => tree.root.findAll((n) => typeof n.type === 'function' && n.props.row?.id === id && typeof n.props.onToggle === 'function');
      await waitFor(() => listed().length > 0, 'the copy’s versions');
      h.eq(listed(), [v2, v1], 'its History lists what it was copied with');
      await TestRenderer.act(async () => versionRow(v1)[0].props.onToggle());
      await press(button(tree, COPY.historyUseVersion));
      await waitFor(() => toastOf(tree)?.action === COPY.toastUndo, 'the switch to land');
      await settle();
      h.eq([listed(), await inAct(() => access.activeId(copy))], [[v2, v1], v1], 'on version 1, version 2 is still there to go back to');
      await press(button(tree, COPY.actionChangeIt));
      await describeWords(tree, WORDS);
      await waitFor(() => asked(tree), 'the older-version page');
      h.ok(textOf(older(tree)).includes(olderVersionLine(NAMES[TIPS], 1, 2)), 'version 1 of 2: the change asks where it goes');
      await press(row(tree, COPY.olderVersionNewest));
      await makeIt(tree, streams);
      await land(kv, streams[0]);
      h.eq([(await idsOf(access.timeline(copy))).slice(1), index.list().length], [[v2, v1], installed], 'it lands on the copy after version 2, and no other copy appears');
      h.eq(await idsOf(access.timeline(index.get(TIPS)!)), [v3, v2, v1], 'and the app it was copied from is as it was');
    });
  });

  await h.test('older version: "Change the newest version" from inside the app opens the app again on that version under the sheet; if it cannot go there, the page stays with the words and says so', async () => {
    await scenario(async ({ tree, sent }) => {
      const [, v2, v3] = await threeVersions(tree, TIPS, 2);
      await openTipSplitter(tree);
      await paintRunningApp(tree);
      const launch = runningApp(tree).props.tappedAt;
      await openSheet(tree);
      await typeWords(tree, WORDS);
      await press(button(tree, COPY.whimSheetSend));
      await waitFor(() => asked(tree), 'the older-version page');
      const original = StoreAccess.prototype.rollback;
      StoreAccess.prototype.rollback = async () => { throw new Error('unreadable'); };
      try {
        await press(row(tree, COPY.olderVersionNewest));
        await waitFor(() => textOf(older(tree)).includes(COPY.olderVersionFailed), 'the page to say so');
      } finally {
        StoreAccess.prototype.rollback = original;
      }
      const { access, index } = phoneOf(tree);
      h.eq([aiRequests(sent), await inAct(() => access.activeId(index.get(TIPS)!)), textOf(older(tree)).includes(WORDS)], [[], v2, true], 'nothing was sent, the app is where it was and the words are kept');
      h.eq(runningApp(tree).props.tappedAt, launch, 'and runs on');

      await press(row(tree, COPY.olderVersionNewest));
      await waitFor(() => planLoaded(tree) && runningApp(tree).props.tappedAt !== launch, 'the plan, and the app opened again');
      h.eq([await inAct(() => access.activeId(index.get(TIPS)!)), String(runningApp(tree).props.bundleSource).endsWith('// version 3')], [v3, true], 'on its newest version');
      await press(button(tree, COPY.sheetClose));
      h.ok(showing(tree, MiniAppView) && !makingSheetOpen(tree), 'closing the sheet leaves the person in it');
    });
  });

  await h.test('older version: Try again on a change that failed asks where it goes when the app has gone back since, with the change’s words', async () => {
    await scenario(async ({ tree, sent }, streams) => {
      const [v1] = await threeVersions(tree, TIPS, 3);
      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionChangeIt);
      await describeWords(tree, WORDS);
      await makeIt(tree, streams);
      streams[0].push({ type: 'failure', reason: 'It did not run.', diagnostics: [] });
      streams[0].end();
      await waitFor(() => showing(tree, FailurePage), 'the Failure page');
      await press(button(tree, COPY.sheetClose));
      const { access, index } = phoneOf(tree);
      await inAct(() => access.rollback(index.get(TIPS)!, v1));
      const before = sent.length;
      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionTryAgain);
      await waitFor(() => asked(tree), 'the older-version page');
      h.eq([textOf(older(tree)).includes(quotedWords(WORDS)), aiRequests(sent.slice(before)), streams.length], [true, [], 1], 'over the words it was asked for with, and nothing is made yet');
    });
  });

  await h.test('older version: a plan left for the newest version is only its words once the app has gone back, so it cannot be made from a version it was not written for', async () => {
    await scenario(async ({ tree, sent }) => {
      const [v1] = await threeVersions(tree, TIPS, 3);
      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionChangeIt);
      await describeWords(tree, WORDS);
      await waitFor(() => planLoaded(tree), 'the plan');
      await press(button(tree, COPY.sheetClose));
      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionHistory);
      const versionRow = () => tree.root.findAll((n) => typeof n.type === 'function' && n.props.row?.id === v1 && typeof n.props.onToggle === 'function');
      await waitFor(() => versionRow().length > 0, 'version 1’s row');
      await TestRenderer.act(async () => versionRow()[0].props.onToggle());
      await press(button(tree, COPY.historyUseVersion));
      await waitFor(() => toastOf(tree)?.action === COPY.toastUndo, 'the switch to land');
      await press(button(tree, COPY.backLabel));
      await waitFor(() => showing(tree, HomeScreen), 'Home');
      const before = sent.length;
      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionChangeIt);
      h.eq([showing(tree, DescribePage), showing(tree, PlanPage)], [true, false], 'the draft is not the old plan');
      h.eq(tree.root.findByType(DescribePage).props.text, WORDS, 'it is the words');
      await press(button(tree, COPY.flowContinue));
      await waitFor(() => asked(tree), 'the older-version page');
      h.eq(aiRequests(sent.slice(before)), [], 'and where they go is asked before anything is sent');
    });
  });

  for (const on of [1, 3] as const) {
    await h.test(`older version: closing the sheet while the app’s versions are being read (it is on version ${on} of 3) opens nothing once they are, sends nothing and keeps the words`, async () => {
      await scenario(async ({ tree, sent }) => {
        await threeVersions(tree, TIPS, on);
        const read = StoreAccess.prototype.timeline;
        let release = () => {};
        const held = new Promise<void>((resolve) => { release = resolve; });
        StoreAccess.prototype.timeline = async function (...args) { await held; return read.apply(this, args); };
        try {
          await longPress(tree, NAMES[TIPS]);
          await chooseRow(tree, COPY.actionChangeIt);
          await describeWords(tree, WORDS);
          h.eq([showing(tree, DescribePage), asked(tree), showing(tree, PlanPage)], [true, false, false], 'setup: Continue waits for the versions');
          await press(button(tree, COPY.sheetClose));
        } finally {
          StoreAccess.prototype.timeline = read;
        }
        await TestRenderer.act(async () => release());
        await settle();
        h.eq([makingSheetOpen(tree), asked(tree), showing(tree, PlanPage), aiRequests(sent)], [false, false, false, []], 'Home stays as the person left it, and the words went nowhere');
        await longPress(tree, NAMES[TIPS]);
        await chooseRow(tree, COPY.actionChangeIt);
        h.eq(tree.root.findByType(DescribePage).props.text, WORDS, 'they are there to come back to');
      });
    });
  }

  await h.test('older version: a plan kept from before a change of the app landed is only its words after it, so it cannot be made from a version that is no longer the newest', async () => {
    await scenario(async ({ tree, kv }, streams) => {
      await threeVersions(tree, TIPS, 3);
      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionChangeIt);
      await describeWords(tree, 'Round the total');
      await makeIt(tree, streams);
      streams[0].push({ type: 'failure', reason: 'It did not run.', diagnostics: [] });
      streams[0].end();
      await waitFor(() => showing(tree, FailurePage), 'the Failure page');
      await press(button(tree, COPY.sheetClose));
      // The tile now offers Try again; another change is still asked for from History or inside the app.
      await TestRenderer.act(async () => home(tree).props.onPromptAgain(phoneOf(tree).index.get(TIPS)));
      await describeWords(tree, WORDS);
      await waitFor(() => planLoaded(tree), 'another change’s plan');
      await press(button(tree, COPY.sheetClose));

      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionTryAgain);
      await waitFor(() => streams.length === 2, 'the first change being made again');
      await press(button(tree, COPY.sheetClose));
      await land(kv, streams[1]);
      const { access, index } = phoneOf(tree);
      h.eq((await inAct(() => access.timeline(index.get(TIPS)!))).length, 4, 'setup: it landed as version 4');
      await dismissToast(tree);

      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionChangeIt);
      h.eq([showing(tree, PlanPage), tree.root.findAllByType(DescribePage).map((page) => page.props.text)], [false, [WORDS]], 'the plan written for version 3 is gone, its words kept');
      await press(button(tree, COPY.flowContinue));
      await makeIt(tree, streams);
      await land(kv, streams[2]);
      h.eq([(await inAct(() => access.timeline(index.get(TIPS)!))).length, index.list().filter((app) => app.name === NAMES[TIPS]).length], [5, 1], 'and the change they ask for is the app’s version 5, not a copy nobody asked for');
    });
  });

  await h.test('older version: a copy whose app was deleted while it was made says so on its tile’s page, with the words to describe it again and no Try again', async () => {
    await scenario(async ({ tree }, streams) => {
      await threeVersions(tree, TIPS, 1);
      await longPress(tree, NAMES[TIPS]);
      await chooseRow(tree, COPY.actionChangeIt);
      await describeWords(tree, WORDS);
      await waitFor(() => asked(tree), 'the older-version page');
      await press(row(tree, COPY.olderVersionCopy));
      await makeIt(tree, streams);
      const { access, index } = phoneOf(tree);
      await inAct(() => access.remove(index.get(TIPS)!));
      streams[0].push(resultEvent(NAMES[TIPS]));
      streams[0].end();
      await waitFor(() => showing(tree, FailurePage), 'the Failure page');
      const page = textOf(tree.root.findByType(FailurePage));
      h.ok(page.includes(COPY.failureCopyOfDeleted) && page.includes(COPY.failureOtherAppsUntouched), 'why there is no copy, and that nothing else changed');
      h.eq([hasButton(tree, COPY.failureChangeDescription), hasButton(tree, COPY.actionTryAgain), hasButton(tree, COPY.failureTryAgainAsIs)], [true, false, false], 'the description can be used again; making the same copy cannot');
      h.eq(index.list().some((app) => app.name === NAMES[TIPS]), false, 'no app was made');
    });
  });

  await h.test('older version: a copy whose data has no room says so, leaves no app and no data behind, and can be tried again', async () => {
    await scenario(async ({ tree, kv }, streams) => {
      await threeVersions(tree, WATER, 1);
      saveUserData(WATER);
      await longPress(tree, NAMES[WATER]);
      await chooseRow(tree, COPY.actionChangeIt);
      await describeWords(tree, WORDS);
      await waitFor(() => asked(tree), 'the older-version page');
      await press(row(tree, COPY.olderVersionCopy));
      await waitFor(() => textOf(sheetModal(tree)).includes(COPY.copyQuestionTitle), 'the data question');
      await press(row(tree, COPY.copyQuestionData));
      await makeIt(tree, streams);
      const { id } = new PendingBuildStore(kv).list()[0];
      failNativeCopiesWith(new Error('database or disk is full'));
      streams[0].push(resultEvent(NAMES[WATER]));
      streams[0].end();
      await waitFor(() => showing(tree, FailurePage), 'the Failure page');
      h.ok(textOf(tree.root.findByType(FailurePage)).includes(COPY.copyNoRoomToast), 'the page says there was no room, not that the words were the problem');
      h.eq([new AppIndex(kv).has(id), savedUserData(id), savedUserData(WATER)], [false, undefined, '1'], 'no app without its data, nothing left of the copy, and the app’s own data whole');
      failNativeCopiesWith(undefined);
      await press(button(tree, COPY.actionTryAgain));
      await waitFor(() => streams.length === 2, 'the change being made again');
      await land(kv, streams[1], NAMES[WATER]);
      h.eq([new AppIndex(kv).has(id), savedUserData(id)], [true, '1'], 'with room again, the same change lands on its copy, with the data');
    });
  });

  await h.test('shares data: an app an older Whim made to share another’s saved data says so on Home, in History and on Ready after a change, and both keep working on the one store', async () => {
    await scenario(async ({ tree, kv }, streams) => {
      await waitFor(() => showing(tree, HomeScreen) && home(tree).props.apps.length > 0, 'the example apps');
      const { access, index } = phoneOf(tree);
      saveUserData(WATER);
      const sharer = await sharerOf(access, index, index.get(WATER)!);
      const line = sharesDataLine(NAMES[WATER], [NAMES[WATER]]);
      await unmountScreen(tree);
      await afterRelaunch(async (next) => {
        h.eq(tileLabels(next).filter((label) => label.startsWith(NAMES[WATER])), [`${NAMES[WATER]}, shares data`, `${NAMES[WATER]}, shares data`], 'both tiles say so');
        await TestRenderer.act(async () => home(next).props.onHistory(sharer));
        await waitFor(() => showing(next, HistoryScreen) && textOf(next.root.findByType(HistoryScreen)).includes(line), `History to say "${line}"`);
        await press(button(next, COPY.backLabel));
        await waitFor(() => showing(next, HomeScreen), 'Home');
        await TestRenderer.act(async () => home(next).props.onPromptAgain(sharer));
        await describeWords(next, WORDS);
        await makeIt(next, streams);
        await land(kv, streams[0], NAMES[WATER]);
        const ready = textOf(next.root.findByType(ReadyPage));
        h.ok(ready.includes(COPY.readyChanged) && ready.includes(line), 'and Ready says it, after a change to it');
        const kept = index.get(sharer.id) as InstalledApp;
        h.eq([kept.storageGroupId, access.engineAppId(kept), savedUserData(WATER)], [WATER, WATER, '1'], 'the change left it on the shared data');
      });
    });
  });
}
