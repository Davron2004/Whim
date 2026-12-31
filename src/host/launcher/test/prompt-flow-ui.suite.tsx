/** The making sheet driven through the rendered launcher: describe → plan → making → ready, against
 *  a scripted server. Covers what the shell decides between the pages: when a request is sent, what it
 *  carries, which request closing a page cancels, where a response lands, what the draft keeps, and
 *  what the making page shows while the stream runs. */
import TestRenderer from 'react-test-renderer';
import { Harness } from './harness';
import HomeScreen from '../HomeScreen';
import { DescribePage } from '../DescribePage';
import { PlanPage } from '../PlanPage';
import MakingPage from '../MakingPage';
import ReadyPage from '../ReadyPage';
import FailurePage from '../FailurePage';
import MiniAppView from '../MiniAppView';
import { MakingSheet } from '../MakingSheet';
import { PendingBuildStore, type PendingBuildRecord } from '../pending-builds';
import { TextArea } from '../../ui/TextField';
import { AmbientLight, Ember } from '../../ui/Ember';
import { TilePlate } from '../../ui/AppTile';
import { COPY, makingStallLine } from '../copy';
import { StoreAccess } from '../store-access';
import { RunJournalStore } from '../run-journal';
import { AppIndex, type InstalledApp } from '../app-index';
import { grantConsent, revokeConsent } from '../ai-consent';
import { Share, emitAccessibility, holdModalDismissals, modalPresentations } from './native-host';
import { cancelled, elapse, holdAnimations } from './native-reanimated';
import type { FlickerPulse } from '../home-live';
import { chooseRow, longPress, pressToastAction, tileLabels, toastOf } from './home-rig';
import { breakerRefusal } from '../../../../server/src/admission/refusals';
import { errorForLevel } from '../../../../server/src/wire-level';
import { PROTOCOL_LEVEL } from '../wire-headers';
import { streamResponse } from './client-fixtures';
import { androidBack, button, isHost, press, textOf } from './react-screen';
import { buildIt, composeAndContinue, failureTryAgain, hasInstalled, json, makingSheetOpen, onHome, planLoaded, questionsLanded, resultEvent, settle, sseStream, tap, waitFor, wasSent, withLauncher, type SentRequest, type Tree } from './rendered-launcher';

const QUESTION = { id: 'alert', question: 'How should it tell you?', options: ['Sound', 'Buzz'], select: 'one', other: false };
const APP: InstalledApp = { id: 'timer', name: 'Timer', createdAt: 1, lineageId: 'main', record: { appId: 'timer', name: 'Timer', manifest: { capabilities: [] } } };

/** The rewrite requests among `sent`. */
const rewritesIn = (sent: readonly SentRequest[]) => sent.filter((r) => r.path === '/v1/rewrite');
/** The name of the app a request says it concerns. */
const appNameOf = (request: SentRequest): string | undefined => (request.body?.app as { name?: string } | undefined)?.name;
const on = (tree: Tree, type: Parameters<Tree['root']['findAllByType']>[0]) => tree.root.findAllByType(type).length === 1;
const home = (tree: Tree) => tree.root.findByType(HomeScreen);
const plan = (tree: Tree) => tree.root.findByType(PlanPage).props.screen;
const textInput = (tree: Tree) => tree.root.find((n) => String(n.type) === 'TextInput');
const chip = (tree: Tree, label: string) => tree.root.find((n) => String(n.type) === 'Pressable' && n.props.accessibilityLabel === label);
const checked = (node: TestRenderer.ReactTestInstance) => node.props.accessibilityState?.checked === true;
/** The modals the system has on screen: mounted hosts that are not hidden. */
const presentedModals = (tree: Tree) => tree.root.findAll(isHost('Modal')).filter((modal) => modal.props.visible === true);

/** Describe `text` and continue through a zero-question clarify to a loaded plan. */
async function composeToPlan(tree: Tree, text: string): Promise<void> {
  await composeAndContinue(tree, text);
  await waitFor(() => planLoaded(tree), 'the plan to load');
}

/** Make it through a zero-question clarify and an empty plan, leaving the generate stream open. */
export async function startBuild(tree: Tree, text: string): Promise<void> {
  await composeToPlan(tree, text);
  await buildIt(tree);
  await waitFor(() => on(tree, MakingPage), 'the making page');
}

/** A server whose clarify asks nothing, whose rewrite echoes, and whose every generation is a
 *  stream the test drives; `streams` holds them in request order. */
export function streamingServer(streams: ReturnType<typeof sseStream>[]) {
  return (r: SentRequest) => {
    if (r.path === '/v1/clarify') return json({ questions: [] });
    if (r.path === '/v1/rewrite') return json({ rewrittenPrompt: String(r.body?.prompt), plan: [] });
    const stream = sseStream(r.signal);
    streams.push(stream);
    return stream.response;
  };
}

/** Wait out more than a display frame of wall time, so the next arrival is not one with the last. */
async function moreThanAFrame(): Promise<void> {
  const later = Date.now() + 30;
  await waitFor(() => Date.now() >= later, 'more than a frame to pass');
}

/** The real `Date.now`, taken before any test holds the clock. */
const REAL_DATE_NOW = Date.now;

/** `waitFor` with its deadline on the real clock, for a test that holds `Date.now`: a regression
 *  fails by name instead of hanging. */
async function waitHeld(ready: () => boolean, what: string): Promise<void> {
  const until = REAL_DATE_NOW() + 5_000;
  while (!ready()) {
    if (REAL_DATE_NOW() > until) throw new Error(`timed out waiting for ${what}`);
    await TestRenderer.act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
  }
}

/** A promise the test resolves by hand. */
function held<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

export async function runPromptFlowUiTests(h: Harness): Promise<void> {
  await h.test('sheet: the composer opens Describe with the field set to focus and Continue waiting for words; nothing is sent', async () => {
    await withLauncher({ server: streamingServer([]) }, async ({ tree, paths }) => {
      h.ok(onHome(tree), 'Home to start with');
      await TestRenderer.act(async () => home(tree).props.onCreate());
      h.ok(makingSheetOpen(tree) && on(tree, DescribePage), 'the making sheet is open on Describe');
      h.ok(textOf(tree.root).includes(COPY.composeHeadline), 'asking what it should do');
      h.eq(tree.root.findByType(TextArea).props.autoFocus, true, 'with the field focused as it opens');
      h.eq(button(tree, COPY.flowContinue).props.disabled, true, 'Continue waits for words');
      h.eq(paths(), [], 'and nothing has been sent');
    });
  });

  await h.test('flow: nothing is made until Make it, which sends one generation with the answers; Continue sent exactly one clarify, and the rewrite went at once with every question delegated', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({
      server: (r: SentRequest) => {
        if (r.path === '/v1/clarify') return json({ questions: [QUESTION] });
        if (r.path === '/v1/rewrite') return json({ rewrittenPrompt: 'A tea timer that buzzes', plan: [] });
        return streamingServer(streams)(r);
      },
    }, async ({ tree, paths, sent }) => {
      await composeAndContinue(tree, 'A tea timer');
      await waitFor(() => questionsLanded(tree), 'the question');
      await waitFor(() => planLoaded(tree), 'the plan');
      await settle();
      h.eq(paths(), ['/v1/clarify', '/v1/rewrite'], 'Continue sent one clarify, and the rewrite followed at once; nothing else');
      h.eq(sent.find((r) => r.path === '/v1/rewrite')?.body?.clarifications, [{ id: 'alert', question: QUESTION.question, choices: [], decide: true }], 'the rewrite delegated the question');
      await press(chip(tree, 'Buzz'));
      await settle();
      h.eq(paths(), ['/v1/clarify', '/v1/rewrite'], 'answering sends nothing: the plan was written without the answer');
      await buildIt(tree);
      await settle();
      h.eq(paths(), ['/v1/clarify', '/v1/rewrite', '/v1/generate'], 'Make it sends the one generation request');
      const generate = sent.find((r) => r.path === '/v1/generate');
      h.eq(generate?.body?.prompt, 'A tea timer that buzzes', 'generation makes the rewritten prompt');
      h.eq(generate?.body?.clarifications, [{ id: 'alert', question: QUESTION.question, choices: ['Buzz'] }], 'with the answer given on the plan page');
      streams[0].push(resultEvent('Tea Timer'));
      streams[0].end();
      await waitFor(() => on(tree, ReadyPage), 'the delivered app to land on the ready page');
      h.eq(paths().filter((p) => p === '/v1/generate').length, 1, 'and no second generation was started');
    });
  });

  await h.test('flow: the build prompt is the rewrite’s string until a row is edited, then it is assembled from the rows', async () => {
    for (const edit of [false, true]) {
      const streams: ReturnType<typeof sseStream>[] = [];
      const rewritten = 'A tea timer.  \nWith an odd   gap';
      await withLauncher({
        server: (r: SentRequest) => (r.path === '/v1/rewrite' ? json({ rewrittenPrompt: rewritten, plan: [{ label: 'Timer', text: 'Counts down.' }, { label: 'Alert', text: 'Buzzes.' }] }) : streamingServer(streams)(r)),
      }, async ({ tree, sent }) => {
        await composeToPlan(tree, 'A tea timer');
        if (edit) {
          await press(button(tree, 'Alert, Buzzes.'));
          await TestRenderer.act(async () => textInput(tree).props.onChangeText('Chimes.'));
          await press(button(tree, COPY.planRowSave));
        }
        await buildIt(tree);
        await waitFor(() => streams.length === 1, 'the generation request');
        const prompt = sent.find((r) => r.path === '/v1/generate')?.body?.prompt;
        if (edit) h.eq(prompt, 'Timer: Counts down.\nAlert: Chimes.', 'an edited plan is assembled from its current rows');
        else h.ok(prompt === rewritten, 'an unedited plan is the rewrite’s string, byte for byte');
        streams[0].end();
      });
    }
  });

  await h.test('flow: a plan that arrives as one string renders one row', async () => {
    await withLauncher({ server: (r) => (r.path === '/v1/clarify' ? json({ questions: [] }) : json({ rewrittenPrompt: 'A tea timer with a bell' })) }, async ({ tree }) => {
      await composeToPlan(tree, 'A tea timer');
      h.eq(plan(tree).rows, [{ label: '', text: 'A tea timer with a bell' }], 'one unlabelled row');
      h.eq(tree.root.findAll((n) => String(n.type) === 'Pressable' && n.props.accessibilityHint === COPY.planRowEditHint).length, 1, 'and one row to tap');
    });
  });

  for (const leave of ['clarify', 'rewrite'] as const) {
    await h.test(`flow: closing the sheet while the ${leave} is in flight aborts that request, and the late answer cannot reopen anything`, async () => {
      const clarify = held<Response>();
      const rewrite = held<Response>();
      await withLauncher({
        server: (r) => (r.path === '/v1/clarify' ? clarify.promise : rewrite.promise),
      }, async ({ tree, sent }) => {
        await composeAndContinue(tree, 'A tea timer');
        if (leave === 'rewrite') {
          await TestRenderer.act(async () => { clarify.resolve(json({ questions: [QUESTION] })); });
          await waitFor(() => questionsLanded(tree) && wasSent(sent, '/v1/rewrite'), 'the rewrite to start');
        }
        const own = sent.find((r) => r.path === (leave === 'clarify' ? '/v1/clarify' : '/v1/rewrite'));
        h.eq(own?.signal?.aborted, false, 'the request is live while its page is showing');
        await press(button(tree, COPY.sheetClose));
        h.eq(own?.signal?.aborted, true, `closing aborts the ${leave} request`);
        h.ok(onHome(tree), 'the sheet is closed');
        await TestRenderer.act(async () => {
          clarify.resolve(json({ questions: [QUESTION] }));
          rewrite.resolve(json({ rewrittenPrompt: 'late', plan: [] }));
        });
        await settle();
        h.ok(onHome(tree), 'a late response leaves the user on Home');
        h.eq(tree.root.findAllByType(FailurePage).length, 0, 'and an abandoned request never shows a failure');
      });
    });
  }

  await h.test('draft: closing on Plan keeps the words, answers and edits; the composer reads Continue; reopening restores them and sends the abandoned rewrite again', async () => {
    const rewrite = held<Response>();
    let rewrites = 0;
    await withLauncher({
      server: (r) => {
        if (r.path === '/v1/clarify') return json({ questions: [QUESTION, { ...QUESTION, id: 'extra', question: 'Which sound?', options: ['Bell', 'Chime'] }] });
        rewrites++;
        return rewrites === 1 ? rewrite.promise : json({ rewrittenPrompt: 'A tea timer', plan: [{ label: 'Timer', text: 'Counts down.' }] });
      },
    }, async ({ tree, sent }) => {
      await composeAndContinue(tree, 'A tea timer');
      await waitFor(() => questionsLanded(tree) && wasSent(sent, '/v1/rewrite'), 'the questions and the rewrite');
      await press(chip(tree, 'Buzz'));
      await press(chip(tree, 'Chime'));
      const first = sent.find((r) => r.path === '/v1/rewrite');
      await press(button(tree, COPY.sheetClose));
      h.eq(first?.signal?.aborted, true, 'the abandoned rewrite was aborted');
      h.ok(onHome(tree), 'the sheet is closed');
      h.eq(home(tree).props.draft, 'A tea timer', 'Home is handed the draft');
      h.ok(textOf(tree.root).includes('Continue “A tea timer”'), 'and the composer reads Continue with the start of the words');
      await TestRenderer.act(async () => home(tree).props.onCreate());
      h.ok(on(tree, PlanPage) && makingSheetOpen(tree), 'the composer brings the Plan page back');
      h.eq([plan(tree).text, plan(tree).answers.alert.choices, plan(tree).answers.extra.choices], ['A tea timer', ['Buzz'], ['Chime']], 'with the same words and answers');
      await waitFor(() => planLoaded(tree), 'the plan to be written again');
      h.eq(sent.filter((r) => r.path === '/v1/rewrite').length, 2, 'the rewrite was sent again, and the clarify was not');
      h.eq(sent.filter((r) => r.path === '/v1/clarify').length, 1, 'the questions came back without asking');
      rewrite.resolve(json({ rewrittenPrompt: 'late', plan: [] }));
    });
  });

  await h.test('draft: closing on Plan after editing a row keeps the edit, and reopening shows it with no request sent again', async () => {
    await withLauncher({
      server: (r) => (r.path === '/v1/clarify' ? json({ questions: [QUESTION] }) : json({ rewrittenPrompt: 'A tea timer', plan: [{ label: 'Timer', text: 'Counts down.' }] })),
    }, async ({ tree, paths }) => {
      await composeToPlan(tree, 'A tea timer');
      await press(chip(tree, 'Buzz'));
      await press(button(tree, 'Timer, Counts down.'));
      await TestRenderer.act(async () => textInput(tree).props.onChangeText('Counts down in minutes.'));
      await press(button(tree, COPY.planRowSave));
      await press(button(tree, COPY.sheetClose));
      h.ok(textOf(tree.root).includes('Continue “A tea timer”'), 'the composer offers to continue');
      await TestRenderer.act(async () => home(tree).props.onCreate());
      h.eq(plan(tree).rows, [{ label: 'Timer', text: 'Counts down in minutes.', edited: true }], 'the edited row is back, marked Edited');
      h.eq([plan(tree).edited, checked(chip(tree, 'Buzz'))], [true, true], 'with the edit flag and the answer');
      h.ok(textOf(button(tree, 'Timer, Counts down in minutes., Edited')).includes(COPY.planRowEdited), 'and the row still says Edited after the draft was closed and restored');
      h.eq(paths(), ['/v1/clarify', '/v1/rewrite'], 'and nothing was sent again');
    });
  });

  await h.test('draft: closing on Describe keeps the words; emptying them, or making, clears the draft; a draft is kept per app', async () => {
    await withLauncher({ apps: [APP], server: streamingServer([]) }, async ({ tree }) => {
      await TestRenderer.act(async () => home(tree).props.onCreate());
      await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('A tea timer'));
      await press(button(tree, COPY.sheetClose));
      h.eq(home(tree).props.draft, 'A tea timer', 'words typed and closed are a draft');
      await TestRenderer.act(async () => home(tree).props.onPromptAgain(APP));
      h.eq(tree.root.findByType(DescribePage).props.text, '', 'changing an app starts from its own, empty, draft');
      await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('Add laps'));
      await press(button(tree, COPY.sheetClose));
      h.eq(home(tree).props.draft, 'A tea timer', 'the composer still shows the new-app draft');
      await TestRenderer.act(async () => home(tree).props.onPromptAgain(APP));
      h.eq(tree.root.findByType(DescribePage).props.text, 'Add laps', 'and the app’s own draft comes back for it');
      await press(button(tree, COPY.sheetClose));
      await TestRenderer.act(async () => home(tree).props.onCreate());
      await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText(''));
      await press(button(tree, COPY.sheetClose));
      h.eq(home(tree).props.draft, undefined, 'emptied words are no draft');
    });
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree }) => {
      await composeToPlan(tree, 'A tea timer');
      await press(button(tree, COPY.sheetClose));
      h.eq(home(tree).props.draft, 'A tea timer', 'closing on Plan left a draft');
      await TestRenderer.act(async () => home(tree).props.onCreate());
      await buildIt(tree);
      await waitFor(() => on(tree, MakingPage), 'the making page');
      await press(button(tree, COPY.sheetClose));
      h.eq(home(tree).props.draft, undefined, 'Make it spent the draft: the words are a run now');
      streams[0].end();
    });
  });

  await h.test('sheet: Back on Plan returns to Describe with the words and answers kept, and Continue returns to the same plan without asking again', async () => {
    await withLauncher({ server: (r) => (r.path === '/v1/clarify' ? json({ questions: [QUESTION] }) : json({ rewrittenPrompt: 'A tea timer', plan: [] })) }, async ({ tree, paths }) => {
      await composeAndContinue(tree, 'A tea timer');
      await waitFor(() => planLoaded(tree), 'the plan');
      await press(chip(tree, 'Sound'));
      await press(button(tree, COPY.backLabel));
      h.eq([on(tree, DescribePage), tree.root.findByType(DescribePage).props.text], [true, 'A tea timer'], 'Describe, with the words');
      await tap(() => tree.root.findByType(DescribePage).props.onContinue());
      h.ok(on(tree, PlanPage) && checked(chip(tree, 'Sound')), 'Continue brings the same plan back, with the answer');
      h.eq(paths(), ['/v1/clarify', '/v1/rewrite'], 'with no new request');
      await press(button(tree, COPY.backLabel));
      await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('A coffee timer'));
      await tap(() => tree.root.findByType(DescribePage).props.onContinue());
      await waitFor(() => planLoaded(tree), 'the new plan');
      h.eq(paths(), ['/v1/clarify', '/v1/rewrite', '/v1/clarify', '/v1/rewrite'], 'new words are a new idea: asked afresh');
    });
  });

  await h.test('sheet: Android back, as the sheet’s Modal delivers it, closes Describe keeping the draft, on Plan goes back to Describe first, and on Making leaves the run running', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree, sent }) => {
      await composeToPlan(tree, 'A tea timer');
      await androidBack(tree);
      h.ok(on(tree, DescribePage), 'back on Plan returns to Describe');
      h.eq(tree.root.findByType(DescribePage).props.text, 'A tea timer', 'with the words kept');
      await androidBack(tree);
      h.ok(onHome(tree) && home(tree).props.draft === 'A tea timer', 'back on Describe closes the sheet and keeps the draft');
      await TestRenderer.act(async () => home(tree).props.onCreate());
      await tap(() => tree.root.findByType(DescribePage).props.onContinue());
      await waitFor(() => on(tree, PlanPage) && planLoaded(tree), 'the same plan, back');
      await buildIt(tree);
      await waitFor(() => on(tree, MakingPage), 'the making page');
      const generate = sent.find((r) => r.path === '/v1/generate');
      await androidBack(tree);
      h.ok(onHome(tree), 'back on Making closes the sheet');
      h.eq(generate?.signal?.aborted, false, 'without stopping the run');
      streams[0].end();
    });
  });

  await h.test('sheet: Android back on Plan with a row being edited cancels that edit, keeps every saved row, and only the next back leaves for Describe', async () => {
    await withLauncher({
      server: (r) => (r.path === '/v1/clarify' ? json({ questions: [] }) : json({ rewrittenPrompt: 'A tea timer', plan: [{ label: 'Timer', text: 'Counts down.' }, { label: 'Alert', text: 'Buzzes.' }] })),
    }, async ({ tree }) => {
      await composeToPlan(tree, 'A tea timer');
      await press(button(tree, 'Timer, Counts down.'));
      await TestRenderer.act(async () => textInput(tree).props.onChangeText('Counts down in minutes.'));
      await press(button(tree, COPY.planRowSave));
      await press(button(tree, 'Alert, Buzzes.'));
      await TestRenderer.act(async () => textInput(tree).props.onChangeText('Half-typed and never saved'));
      await androidBack(tree);
      h.ok(on(tree, PlanPage), 'back with a row open stays on the plan page');
      h.eq(tree.root.findAll((n) => String(n.type) === 'TextInput').length, 0, 'and closes the open edit');
      h.eq(plan(tree).rows.map((row: { text: string }) => row.text), ['Counts down in minutes.', 'Buzzes.'], 'the saved row keeps its text and the unsaved one is untouched');
      await androidBack(tree);
      h.ok(on(tree, DescribePage), 'the next back leaves for Describe');
      await tap(() => tree.root.findByType(DescribePage).props.onContinue());
      h.eq(plan(tree).rows.map((row: { text: string }) => row.text), ['Counts down in minutes.', 'Buzzes.'], 'and Continue brings the plan back with the saved edit');
    });
  });

  await h.test('draft: reopening a change draft sends and shows the app as it is now, not as it was when the draft was kept; a deleted app takes its draft with it', async () => {
    const first = held<Response>();
    let rewrites = 0;
    await withLauncher({
      apps: [APP],
      server: (r) => {
        if (r.path === '/v1/clarify') return json({ questions: [] });
        rewrites++;
        return rewrites === 1 ? first.promise : json({ rewrittenPrompt: 'Timer with laps', plan: [] });
      },
    }, async ({ tree, kv, sent }) => {
      await TestRenderer.act(async () => home(tree).props.onPromptAgain(APP));
      await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('Add laps'));
      await tap(() => tree.root.findByType(DescribePage).props.onContinue());
      await waitFor(() => wasSent(sent, '/v1/rewrite'), 'the first rewrite');
      await press(button(tree, COPY.sheetClose));
      new AppIndex(kv).put({ ...APP, name: 'Stopwatch' });
      await TestRenderer.act(async () => home(tree).props.onPromptAgain(APP));
      await waitFor(() => rewritesIn(sent).length === 2, 'the rewrite, sent again');
      h.eq(rewritesIn(sent).map(appNameOf), ['Timer', 'Stopwatch'], 'the request sent after reopening carries the app’s current name');
      h.eq(tree.root.findByType(PlanPage).props.editing.name, 'Stopwatch', 'and the page is handed the current app');
      h.ok(textOf(tree.root).includes('Changing Stopwatch'), 'whose name heads it');
      await press(button(tree, COPY.sheetClose));
      new AppIndex(kv).remove(APP.id);
      await TestRenderer.act(async () => home(tree).props.onPromptAgain(APP));
      h.ok(on(tree, DescribePage), 'with the app gone, the draft is not restored');
      h.eq(tree.root.findByType(DescribePage).props.text, '', 'and starts empty');
      first.resolve(json({ rewrittenPrompt: 'late', plan: [] }));
    });
  });

  await h.test('flow: two fast taps on Continue send exactly one clarify, and two on Make it start exactly one run', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree, sent }) => {
      await TestRenderer.act(async () => home(tree).props.onCreate());
      await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('A tea timer'));
      const continueTap = tree.root.findByType(DescribePage).props.onContinue;
      await tap(() => { continueTap(); return continueTap(); });
      await waitFor(() => planLoaded(tree), 'the plan');
      h.eq(sent.filter((r) => r.path === '/v1/clarify').length, 1, 'the second tap, before the page changed, sent nothing');
      h.eq(sent.filter((r) => r.path === '/v1/clarify' && r.signal?.aborted).length, 0, 'and the first request was never aborted by a second one');
      const makeTap = tree.root.findByType(PlanPage).props.onMake;
      await tap(() => { makeTap(); return makeTap(); });
      await waitFor(() => on(tree, MakingPage), 'the making page');
      h.eq(sent.filter((r) => r.path === '/v1/generate').length, 1, 'one generation was started');
      streams[0].end();
    });
  });

  await h.test('flow: a Make it that cannot send takes nothing — the plan stays, and the next Make it on it starts the run', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    // The shell mounts with no grant, so nothing it has cached can stand in for the stored one.
    await withLauncher({ consent: false, server: streamingServer(streams) }, async ({ tree, kv, sent }) => {
      grantConsent(kv, '2026-09-18T12:00:00.000Z');
      await composeToPlan(tree, 'A tea timer');
      revokeConsent(kv);
      await buildIt(tree);
      await settle();
      h.eq([on(tree, PlanPage), sent.filter((r) => r.path === '/v1/generate').length], [true, 0], 'with the grant gone, Make it sends nothing and the plan stays');
      grantConsent(kv, '2026-09-18T12:00:00.000Z');
      await buildIt(tree);
      await waitFor(() => on(tree, MakingPage), 'the making page');
      h.eq(sent.filter((r) => r.path === '/v1/generate').length, 1, 'with the grant back, the same plan’s Make it starts the one run');
      streams[0].end();
    });
  });

  await h.test('draft: asking to change an app that has gone opens the new-app Describe, not a page for the app that is no longer there', async () => {
    await withLauncher({ apps: [APP], server: streamingServer([]) }, async ({ tree, kv }) => {
      await TestRenderer.act(async () => home(tree).props.onCreate());
      await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('A dice roller'));
      await press(button(tree, COPY.sheetClose));
      await TestRenderer.act(async () => home(tree).props.onPromptAgain(APP));
      await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('Add laps'));
      await press(button(tree, COPY.sheetClose));
      new AppIndex(kv).remove(APP.id);
      await TestRenderer.act(async () => home(tree).props.onPromptAgain(APP));
      const page = tree.root.findByType(DescribePage);
      h.eq(page.props.editing, undefined, 'the page changes no app');
      h.ok(textOf(tree.root).includes(COPY.composeHeadline) && !textOf(tree.root).includes('Changing Timer'), 'it asks what the new app should do, and names no app');
      h.eq(page.props.text, 'A dice roller', 'and carries the new-app draft, as the composer would: the words kept for the app that went are gone with it');
      await press(button(tree, COPY.sheetClose));
      h.eq(home(tree).props.draft, 'A dice roller', 'closing it keeps the new-app draft');
    });
  });

  await h.test('menu: Change it and Customize tile from a tile’s menu present their sheet only after the menu’s modal has dismissed, and the system refuses nothing', async () => {
    const sheets: [string, (tree: Tree) => boolean][] = [
      [COPY.actionChangeIt, (tree) => presentedModals(tree).some((modal) => modal.findAllByType(DescribePage).length === 1)],
      [COPY.actionCustomize, (tree) => presentedModals(tree).some((modal) => textOf(modal).includes(COPY.customizeTitle))],
    ];
    for (const [row, sheetUp] of sheets) {
      await withLauncher({ apps: [APP], server: streamingServer([]) }, async ({ tree }) => {
        const refused = modalPresentations.refused;
        await longPress(tree, 'Timer');
        h.eq(presentedModals(tree).length, 1, `${row}: the menu is the one modal up`);
        const release = holdModalDismissals();
        try {
          await chooseRow(tree, row);
          await settle();
          h.eq([sheetUp(tree), presentedModals(tree).length], [false, 0], `${row}: the menu is still dismissing: no sheet is presented`);
          await TestRenderer.act(async () => release());
          await waitFor(() => sheetUp(tree), `${row}: its sheet, once the menu has gone`);
          h.eq([presentedModals(tree).length, tree.root.findAll(isHost('Modal')).length], [1, 1], `${row}: alone`);
          h.eq(modalPresentations.refused - refused, 0, `${row}: the system refused no presentation`);
        } finally {
          release();
        }
      });
    }
  });

  await h.test('menu: Share link opens the system share sheet once the menu has gone, never under it', async () => {
    await withLauncher({ apps: [APP], server: streamingServer([]) }, async ({ tree }) => {
      Share.shared.splice(0);
      await longPress(tree, 'Timer');
      const release = holdModalDismissals();
      try {
        await chooseRow(tree, COPY.actionShareLink);
        h.eq(Share.shared.length, 0, 'the menu is still dismissing: nothing is handed to the share sheet');
        await TestRenderer.act(async () => release());
        h.eq(Share.shared.length, 1, 'once it has gone, the link is');
      } finally {
        release();
      }
    });
  });

  await h.test('sheet: closing on Making leaves the run going, and its tile reopens that run’s page', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree, sent }) => {
      await startBuild(tree, 'A tea timer');
      streams[0].push({ type: 'stage', stage: 'generate', status: 'start' });
      await waitFor(() => tree.root.findByType(MakingPage).props.stage === 'generate', 'the stage');
      await press(button(tree, COPY.sheetClose));
      h.ok(onHome(tree), 'the sheet collapses into the tile');
      h.eq(sent.find((r) => r.path === '/v1/generate')?.signal?.aborted, false, 'the run keeps going');
      h.eq(home(tree).props.pending.map((p: { state: string }) => p.state), ['building'], 'as a building tile');
      await TestRenderer.act(async () => home(tree).props.onOpenPending(home(tree).props.pending[0]));
      h.ok(makingSheetOpen(tree) && tree.root.findByType(MakingPage).props.stage === 'generate', 'tapping the tile reopens the page, where the run is');
      streams[0].end();
    });
  });

  await h.test('heading: a new app whose plan proposed no name has none yet, so its Making page reads "Making your app", not the start of the prompt, on Make it and reopened from its tile', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree }) => {
      const heading = () => tree.root.findByType(MakingPage).findAll((n) => String(n.type) === 'Text' && /^(?:Making|Changing) /.test(String(n.props.children))).map((n) => String(n.props.children));
      await startBuild(tree, 'I want to keep score for game night');
      h.eq(heading(), ['Making your app'], 'no fragment of the prompt in the heading');
      await press(button(tree, COPY.sheetClose));
      h.eq(home(tree).props.pending.map((p: { state: string }) => p.state), ['building'], 'the run has its tile');
      await TestRenderer.act(async () => home(tree).props.onOpenPending(home(tree).props.pending[0]));
      h.eq(heading(), ['Making your app'], 'nor on the page reopened from the tile');
      streams[0].end();
    });
  });

  /** `streamingServer`, whose rewrite proposes `name`. */
  const proposingServer = (streams: ReturnType<typeof sseStream>[], name: unknown) => (r: SentRequest) =>
    r.path === '/v1/rewrite' ? json({ rewrittenPrompt: 'A timer for pour over coffee', name, plan: [{ label: 'Timer', text: 'Counts down.' }] }) : streamingServer(streams)(r);
  const headingOf = (tree: Tree) => tree.root.findByType(MakingPage).findAll((n) => String(n.type) === 'Text' && /^(?:Making|Changing) /.test(String(n.props.children))).map((n) => String(n.props.children));
  const generatesIn = (sent: readonly SentRequest[]) => sent.filter((r) => r.path === '/v1/generate').map((r) => r.body);

  await h.test('name: the plan’s name is on the plan, the Making page, the tile and the finished app, whatever name the app comes back with and whatever is installed', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    const namesake: InstalledApp = { ...APP, name: 'Pour Timer' };
    await withLauncher({ server: proposingServer(streams, ' “Pour Timer” '), apps: [namesake] }, async ({ tree, sent }) => {
      await composeToPlan(tree, 'A timer for my pour over');
      button(tree, 'Name, Pour Timer');
      await buildIt(tree);
      await waitFor(() => on(tree, MakingPage) && streams.length === 1, 'the making page');
      h.eq(generatesIn(sent), [{ prompt: 'A timer for pour over coffee', name: 'Pour Timer' }], 'the request asks for the name');
      h.eq(headingOf(tree), ['Making Pour Timer'], 'the heading');
      await press(button(tree, COPY.sheetClose));
      h.eq(tileLabels(tree), ['Pour Timer, making', 'Pour Timer'], 'the tile, beside an app that has the same name');
      streams[0].push(resultEvent('Coffee Countdown'));
      streams[0].end();
      await waitFor(() => home(tree).props.pending.length === 0, 'the delivery');
      h.eq(tileLabels(tree), ['Pour Timer', 'Pour Timer'], 'the finished app keeps it, and the other app is still there');
    });
  });

  await h.test('name: the person’s own name is made, and Try again after Whim closed asks for it again', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    let left = '';
    await withLauncher({ server: proposingServer(streams, 'Pour Timer') }, async ({ tree, kv, sent }) => {
      await composeToPlan(tree, 'A timer for my pour over');
      await press(button(tree, 'Name, Pour Timer'));
      await TestRenderer.act(async () => textInput(tree).props.onChangeText('Brew Buddy'));
      await press(button(tree, COPY.planRowSave));
      await buildIt(tree);
      await waitFor(() => on(tree, MakingPage) && streams.length === 1, 'the making page');
      h.eq([generatesIn(sent), headingOf(tree)], [[{ prompt: 'A timer for pour over coffee', name: 'Brew Buddy' }], ['Making Brew Buddy']], 'their name, with the rewrite’s own prompt');
      left = JSON.stringify(new PendingBuildStore(kv).list()[0]);
      streams[0].end();
    });
    const { id } = JSON.parse(left) as PendingBuildRecord;
    await withLauncher({
      server: streamingServer(streams),
      prepare: (kv) => { kv.set(`pending:${id}`, left); kv.set('pending:order', JSON.stringify([id])); },
    }, async ({ tree, sent }) => {
      h.eq(tileLabels(tree), ['Brew Buddy, stopped'], 'the stopped tile still has it');
      await TestRenderer.act(async () => home(tree).props.onOpenPending(home(tree).props.pending[0]));
      await press(failureTryAgain(tree));
      await waitFor(() => on(tree, MakingPage) && generatesIn(sent).length === 1, 'the retried build');
      h.eq([generatesIn(sent), headingOf(tree)], [[{ prompt: 'A timer for my pour over', name: 'Brew Buddy' }], ['Making Brew Buddy']], 'so do the new request and its page');
      streams.at(-1)!.end();
    });
  });

  await h.test('name: a plan whose name can’t be used, from the server or not at all, makes the app as before', async () => {
    for (const name of [undefined, null, 7, 'A name far too long for any tile']) {
      const streams: ReturnType<typeof sseStream>[] = [];
      await withLauncher({ server: proposingServer(streams, name) }, async ({ tree, sent }) => {
        await composeToPlan(tree, 'A timer for my pour over');
        h.ok(!textOf(tree.root.findByType(PlanPage)).includes(COPY.planNameLabel) && plan(tree).rows.length === 1, `${JSON.stringify(name)}: the plan has its row and none for a name`);
        await buildIt(tree);
        await waitFor(() => on(tree, MakingPage) && streams.length === 1, 'the making page');
        h.eq([generatesIn(sent), headingOf(tree)], [[{ prompt: 'A timer for pour over coffee' }], ['Making your app']], `${JSON.stringify(name)}: none is asked for or shown`);
        await press(button(tree, COPY.sheetClose));
        h.eq(tileLabels(tree), ['Timer for my, making'], `${JSON.stringify(name)}: the tile is named from the words`);
        streams[0].push(resultEvent('Pour Timer'));
        streams[0].end();
        await waitFor(() => hasInstalled(tree, 'Pour Timer'), 'the app under the name it came with');
      });
    }
  });

  await h.test('name: a change sends no name and shows none but its app’s, even when its plan carries one', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: proposingServer(streams, 'Another Name'), apps: [APP] }, async ({ tree, sent }) => {
      await TestRenderer.act(async () => home(tree).props.onPromptAgain(APP));
      await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('Add a bell'));
      await tap(() => tree.root.findByType(DescribePage).props.onContinue());
      await waitFor(() => planLoaded(tree), 'the change’s plan');
      h.ok(!textOf(tree.root.findByType(PlanPage)).includes('Another Name'), 'not on the plan');
      await buildIt(tree);
      await waitFor(() => on(tree, MakingPage) && streams.length === 1, 'the making page');
      h.eq([headingOf(tree), Object.keys(generatesIn(sent)[0] ?? {})], [['Changing Timer'], ['prompt', 'app']], 'nor in the heading or the request');
      streams[0].push(resultEvent('Another Name'));
      streams[0].end();
      await waitFor(() => on(tree, ReadyPage), 'the change');
      h.eq(tree.root.findByType(ReadyPage).props.app.name, 'Timer', 'and the app keeps its own');
    });
  });

  await h.test('honest light: the run’s token and reasoning arrivals kick one pulse, which its making ember, its ambient light and its Home tile all read; other frames, a keepalive among them, kick nothing', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree }) => {
      await startBuild(tree, 'A tea timer');
      const page = () => tree.root.findByType(MakingPage);
      await waitFor(() => page().findByType(Ember).props.flicker !== undefined, 'the making ember to get its run’s pulse');
      const pulse = page().findByType(Ember).props.flicker as { value: number; listen: (fn: () => void) => () => void };
      h.ok(page().findByType(AmbientLight).props.flicker === pulse, 'the ambient light reads the same pulse');
      let kicks = 0;
      const stop = pulse.listen(() => { if (pulse.value !== 0) kicks += 1; });
      try {
        streams[0].push({ type: 'stage', stage: 'generate', status: 'start' });
        await waitFor(() => tree.root.findByType(MakingPage).props.stage === 'generate', 'the stage');
        streams[0].push({ type: 'diagnostic', diagnostic: { kind: 'type', hint: 'Use a number.' } });
        await settle();
        await moreThanAFrame();
        streams[0].keepalive();
        await settle();
        await moreThanAFrame();
        h.eq(kicks, 0, 'a stage, a diagnostic or a keepalive is no arrival');
        streams[0].push({ type: 'token', text: 'const a = 1;' });
        await waitFor(() => kicks === 1, 'a token to kick the pulse');
        await moreThanAFrame();
        streams[0].push({ type: 'thinking', chars: 40 });
        await waitFor(() => kicks === 2, 'a reasoning delta to kick it');
        await moreThanAFrame();
        for (let i = 0; i < 5; i++) streams[0].push({ type: 'token', text: 'x' });
        await settle();
        h.ok(kicks >= 3 && kicks <= 7, `five more tokens kick at least once and never more than five times (${kicks - 2})`);
        await press(button(tree, COPY.sheetClose));
        h.ok(onHome(tree), 'on Home');
        h.ok(tree.root.findByType(TilePlate).props.flicker === pulse, 'the run’s tile reads the same pulse');
      } finally {
        stop();
        streams[0].end();
      }
    });
  });

  await h.test('honest light: keepalives every 15 s with no event for 41 s show the Making page’s stall line and stick the Home tile; the line counts up from the last event, a keepalive alone clears neither, the next event clears both', async () => {
    // Keepalives are liveness, not progress (beta-2-spec-fixes D2, #188): they keep the stream
    // open but never reset the stall clock. The clock is held and moved only by the test, so the
    // line's seconds are exact; the shell's own tick redraws. The waits here measure their
    // deadline on the real clock, so a regression fails by name instead of hanging.
    const streams: ReturnType<typeof sseStream>[] = [];
    const realNow = REAL_DATE_NOW;
    let clockBase = 0;
    let skew = 0;
    const keepaliveAt = async (at: number) => {
      skew = at;
      streams[0].keepalive();
      await settle();
    };
    await withLauncher({ server: streamingServer(streams) }, async ({ tree }) => {
      try {
        await startBuild(tree, 'A tea timer');
        clockBase = realNow();
        Date.now = () => clockBase + skew;
        const page = () => tree.root.findByType(MakingPage);
        const anyStall = () => textOf(tree.root).includes('No progress for');
        const stallReads = (seconds: number) => textOf(tree.root).includes(makingStallLine(seconds));
        await keepaliveAt(0);
        streams[0].push({ type: 'stage', stage: 'generate', status: 'start' });
        await waitHeld(() => page().props.stage === 'generate', 'the stage');
        for (const at of [15_000, 30_000]) await keepaliveAt(at);
        await waitHeld(() => page().props.now === clockBase + 30_000, 'the page to redraw at 30 s');
        h.ok(!anyStall(), 'keepalives with no event for 30 s are no stall yet');
        await keepaliveAt(41_000);
        await waitHeld(() => stallReads(41), 'the stall line to read 41 s after 41 s of keepalives and no event');
        h.eq(page().findByType(Ember).props.state, 'stuck', 'the Making page shows the stall line with its ember stuck');
        await keepaliveAt(50_000);
        await waitHeld(() => page().props.now === clockBase + 50_000, 'the page to redraw after the keepalive');
        h.ok(stallReads(50), 'a keepalive alone does not clear the stall line, which still counts from the last event');
        skew = 90_000;
        await waitHeld(() => page().props.now === clockBase + 90_000, 'the page’s tick to redraw at 90 s');
        h.ok(stallReads(90), 'at 90 s with no event the line reads 90 s, counting up');
        h.ok(!stallReads(41), 'and no longer the 41 s it first said');
        streams[0].push({ type: 'stage', stage: 'check', status: 'start' });
        await waitHeld(() => !anyStall(), 'the next event to clear the stall line');
        h.ok(page().findByType(Ember).props.state !== 'stuck', 'the next event clears the stall line and unsticks the ember');

        await press(button(tree, COPY.sheetClose));
        const tileStuck = () => tree.root.findByType(TilePlate).props.stuck === true;
        // Home samples its lights about once a second, so the tile catches up with that event.
        await waitHeld(() => onHome(tree) && !tileStuck(), 'the tile to burn on Home after the event');
        h.ok(!tileStuck(), 'on Home the run’s tile burns');
        for (const at of [105_000, 120_000, 131_000]) await keepaliveAt(at);
        await waitHeld(tileStuck, 'the Home tile to go stuck on keepalives alone');
        h.ok(tileStuck(), 'the Home tile goes stuck on the same input');
        streams[0].push({ type: 'stage', stage: 'check', status: 'done' });
        await waitHeld(() => !tileStuck(), 'the next event to light the tile again');
        h.ok(!tileStuck(), 'and burns again at the next event');
      } finally {
        Date.now = realNow;
        streams[0]?.end();
      }
    });
  });

  await h.test('honest light: a run released mid-fall (Stop) has its pulse cancelled, at rest, and moved by nothing after', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree }) => {
      await startBuild(tree, 'A tea timer');
      await waitFor(() => tree.root.findByType(MakingPage).findByType(Ember).props.flicker !== undefined, 'the making ember to get its run’s pulse');
      const pulse = tree.root.findByType(MakingPage).findByType(Ember).props.flicker as FlickerPulse;
      const release = holdAnimations();
      try {
        streams[0].push({ type: 'token', text: 'const a = 1;' });
        await waitFor(() => pulse.value !== 0, 'a token to kick the pulse');
        const kicked = pulse.value;
        await TestRenderer.act(async () => elapse(100));
        h.ok(pulse.value !== 0 && Math.abs(pulse.value) < Math.abs(kicked), `the pulse is falling (${kicked.toFixed(2)} → ${pulse.value.toFixed(2)})`);
        await press(button(tree, COPY.actionStop));
        h.ok(onHome(tree), 'Stop released the run');
        h.ok(cancelled.values.includes(pulse), 'its pulse’s fall was cancelled');
        h.eq(pulse.value, 0, 'and the pulse rests at 0');
        await TestRenderer.act(async () => elapse(1_000));
        h.eq(pulse.value, 0, 'nothing moves it after');
      } finally {
        await TestRenderer.act(async () => release());
      }
    });
  });

  await h.test('honest light under Reduce Motion: the run’s arrivals start no pulse animation', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree }) => {
      await startBuild(tree, 'A tea timer');
      await waitFor(() => tree.root.findByType(MakingPage).findByType(Ember).props.flicker !== undefined, 'the making ember to get its run’s pulse');
      const pulse = tree.root.findByType(MakingPage).findByType(Ember).props.flicker as { value: number; listen: (fn: () => void) => () => void };
      let writes = 0;
      const stop = pulse.listen(() => { writes += 1; });
      try {
        await TestRenderer.act(async () => emitAccessibility('reduceMotionChanged', true));
        streams[0].push({ type: 'token', text: 'const a = 1;' });
        await moreThanAFrame();
        streams[0].push({ type: 'thinking', chars: 40 });
        streams[0].push({ type: 'stage', stage: 'generate', status: 'start' });
        await waitFor(() => tree.root.findByType(MakingPage).props.stage === 'generate', 'the frames after the arrivals');
        h.eq([writes, pulse.value], [0, 0], 'a token and a reasoning delta write nothing to the pulse: no kick, no fall');
      } finally {
        stop();
        await TestRenderer.act(async () => emitAccessibility('reduceMotionChanged', false));
        streams[0].end();
      }
    });
  });

  await h.test('sheet: two runs never cross — each tile reopens only its own run’s steps and place in line', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree }) => {
      await startBuild(tree, 'A tea timer');
      await press(button(tree, COPY.sheetClose));
      await startBuild(tree, 'A coffee timer');
      await press(button(tree, COPY.sheetClose));
      streams[0].push({ type: 'queued', position: 3 });
      streams[1].push({ type: 'stage', stage: 'check', status: 'start' });
      await waitFor(() => home(tree).props.pending.length === 2, 'both tiles');
      const [first, second] = [...home(tree).props.pending].sort((a: { createdAt: number }, b: { createdAt: number }) => a.createdAt - b.createdAt);
      await TestRenderer.act(async () => home(tree).props.onOpenPending(second));
      await waitFor(() => tree.root.findByType(MakingPage).props.stage === 'check', 'the second run’s stage');
      h.eq([tree.root.findByType(MakingPage).props.stage, tree.root.findByType(MakingPage).props.queuedPosition], ['check', undefined], 'the second run’s page shows only its own steps');
      await press(button(tree, COPY.sheetClose));
      await TestRenderer.act(async () => home(tree).props.onOpenPending(first));
      await waitFor(() => tree.root.findByType(MakingPage).props.queuedPosition === 3, 'the first run’s place in line');
      h.eq([tree.root.findByType(MakingPage).props.stage, tree.root.findByType(MakingPage).props.queuedPosition], [null, 3], 'the first run’s page shows its own place in line and none of the second’s steps');
      streams.forEach((stream) => stream.end());
    });
  });

  await h.test('flow: Change it sends the app’s name and current description with clarify and rewrite, even when the description resolves after Continue', async () => {
    const original = StoreAccess.prototype.activeEdit;
    const describedAs = (words: Promise<string | undefined>) =>
      async (app: InstalledApp) => ({ app, description: await words, versionId: 'g1' });
    try {
      const late = held<string | undefined>();
      StoreAccess.prototype.activeEdit = describedAs(late.promise);
      const clarify = held<Response>();
      await withLauncher({
        apps: [APP],
        server: (r) => (r.path === '/v1/clarify' ? clarify.promise : json({ rewrittenPrompt: 'Timer with laps', plan: [] })),
      }, async ({ tree, sent }) => {
        await TestRenderer.act(async () => home(tree).props.onPromptAgain(APP));
        await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('Add laps'));
        await tap(() => tree.root.findByType(DescribePage).props.onContinue());
        await waitFor(() => wasSent(sent, '/v1/clarify'), 'the clarify request');
        h.eq(sent[0]?.body?.app, { name: 'Timer' }, 'clarify, sent before the description resolved, carries the app’s name');
        await TestRenderer.act(async () => { late.resolve('  A stopwatch for tea  '); });
        await TestRenderer.act(async () => { clarify.resolve(json({ questions: [] })); });
        await waitFor(() => wasSent(sent, '/v1/rewrite'), 'the rewrite request');
        h.eq(sent.find((r) => r.path === '/v1/rewrite')?.body?.app, { name: 'Timer', description: 'A stopwatch for tea' },
          'the rewrite carries the description that resolved while clarify was in flight, trimmed');
      });
      const early = held<string | undefined>();
      StoreAccess.prototype.activeEdit = describedAs(early.promise);
      await withLauncher({ apps: [APP], server: () => json({ questions: [] }) }, async ({ tree, sent }) => {
        await TestRenderer.act(async () => home(tree).props.onPromptAgain(APP));
        await TestRenderer.act(async () => { early.resolve('A stopwatch for tea'); });
        await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('Add laps'));
        await tap(() => tree.root.findByType(DescribePage).props.onContinue());
        await waitFor(() => wasSent(sent, '/v1/clarify'), 'the clarify request');
        h.eq(sent[0]?.body?.app, { name: 'Timer', description: 'A stopwatch for tea' }, 'a description resolved before Continue rides with clarify');
      });
    } finally {
      StoreAccess.prototype.activeEdit = original;
    }
  });

  for (const from of ['clarify', 'rewrite'] as const) {
    await h.test(`flow: a busy-server refusal of the ${from} lands back on Describe with the words and the hint`, async () => {
      await withLauncher({
        server: (r) => (from === 'clarify' || r.path === '/v1/rewrite')
          ? json({ error: 'server_busy', hint: 'Whim is busy right now.' }, 429)
          : json({ questions: [] }),
      }, async ({ tree }) => {
        await composeAndContinue(tree, 'A dice roller');
        await waitFor(() => textOf(tree.root).includes('Whim is busy right now.') && on(tree, DescribePage), 'the refusal to land');
        h.eq(tree.root.findAllByType(PlanPage).length, 0, 'not on a page that did not send it');
        h.eq(tree.root.findByType(DescribePage).props.text, 'A dice roller', 'the user’s words are kept');
        h.eq(tree.root.findByType(DescribePage).props.notice?.tone, 'neutral', 'as an availability notice');
        await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('A dice roller for two'));
        h.ok(textOf(tree.root).includes('Whim is busy right now.'), 'which retyping does not clear: it is not about the words');
      });
    });
  }

  await h.test('flow: a refusal of the words themselves lands on Describe and clears when they change', async () => {
    await withLauncher({ server: () => json({ error: 'content_policy', hint: 'That is not something Whim makes.' }, 422) }, async ({ tree }) => {
      await composeAndContinue(tree, 'A dice roller');
      await waitFor(() => on(tree, DescribePage) && textOf(tree.root).includes('That is not something Whim makes.'), 'the refusal to land');
      h.eq(tree.root.findByType(DescribePage).props.notice?.tone, 'danger', 'as a notice about the words');
      await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('A different dice roller'));
      h.ok(!textOf(tree.root).includes('That is not something Whim makes.'), 'retyping clears it');
    });
  });

  await h.test('flow: a generation refused during a provider outage lands on the plan page with the server’s hint, the rows and a held Make it, and never the failure page', async () => {
    const refusal = breakerRefusal(45);
    const onWire = errorForLevel(refusal.body, PROTOCOL_LEVEL);
    const rows = [{ label: 'Timer', text: 'Counts down.' }, { label: 'Alert', text: 'Buzzes.' }];
    await withLauncher({
      server: (r) => {
        if (r.path === '/v1/clarify') return json({ questions: [] });
        if (r.path === '/v1/rewrite') return json({ rewrittenPrompt: 'A tea timer', plan: rows });
        return new Response(JSON.stringify(onWire), { status: refusal.status, headers: { 'Content-Type': 'application/json', ...refusal.headers } });
      },
    }, async ({ tree, kv, clock }) => {
      await composeToPlan(tree, 'A tea timer');
      const before = Date.now();
      await buildIt(tree);
      await waitFor(() => on(tree, PlanPage) && plan(tree).notice != null, 'the refusal to land on the plan page');
      const { notice } = plan(tree);
      h.eq([notice.hint, notice.tone], [refusal.body.hint, 'neutral'], 'the server’s own hint, as a neutral notice');
      h.ok(notice.retryAt >= before + 45_000 && notice.retryAt <= Date.now() + 45_000, 'held for the 45 seconds the server named');
      h.eq(plan(tree).rows.map((row: { label: string; text: string }) => ({ label: row.label, text: row.text })), rows, 'the plan’s rows are kept');
      h.eq(button(tree, COPY.planBuild).props.disabled, true, 'Make it waits for the window');
      h.eq(tree.root.findAllByType(FailurePage).length, 0, 'no failure page');
      h.eq(new PendingBuildStore(kv).list(), [], 'and no tile for a request that was never taken');
      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 46_000;
        await TestRenderer.act(async () => { clock.fireWithin(45_000); });
        h.ok(button(tree, COPY.planBuild).props.disabled !== true, 'Make it is enabled again once the 45 seconds have passed');
      } finally {
        Date.now = realNow;
      }
    });
  });

  await h.test('flow: a clarify refused during a provider outage lands back on Describe with the words and the hint', async () => {
    const refusal = breakerRefusal(45);
    await withLauncher({
      server: () => new Response(JSON.stringify(errorForLevel(refusal.body, PROTOCOL_LEVEL)), { status: refusal.status, headers: { 'Content-Type': 'application/json', ...refusal.headers } }),
    }, async ({ tree }) => {
      await composeAndContinue(tree, 'A dice roller');
      await waitFor(() => on(tree, DescribePage) && textOf(tree.root).includes(refusal.body.hint), 'the refusal to land');
      h.eq(tree.root.findAllByType(PlanPage).length, 0, 'not on a page that did not send it');
      h.eq(tree.root.findByType(DescribePage).props.text, 'A dice roller', 'the words are kept');
      h.eq(tree.root.findByType(DescribePage).props.notice?.tone, 'neutral', 'as a neutral notice');
      h.eq(tree.root.findAllByType(FailurePage).length, 0, 'never the failure page');
    });
  });

  await h.test('flow: a clarify the phone cannot reach stays on the plan page with the sentence and Try again, and Try again asks again', async () => {
    let clarifies = 0;
    await withLauncher({
      server: (r) => {
        if (r.path === '/v1/clarify') {
          clarifies++;
          return clarifies === 1 ? new Response('upstream down', { status: 500 }) : json({ questions: [] });
        }
        return json({ rewrittenPrompt: 'A dice roller', plan: [] });
      },
    }, async ({ tree, paths }) => {
      await composeAndContinue(tree, 'A dice roller');
      await waitFor(() => on(tree, PlanPage) && plan(tree).problem !== undefined, 'the notice');
      h.eq(tree.root.findAllByType(FailurePage).length, 0, 'never the failure page');
      await tap(() => button(tree, COPY.planTryAgain).props.onPress());
      await waitFor(() => planLoaded(tree), 'the plan after trying again');
      h.eq(paths(), ['/v1/clarify', '/v1/clarify', '/v1/rewrite'], 'Try again sent the clarify once more, and then the rewrite');
    });
  });

  await h.test('flow: the build screen shows stages, never streamed text or diagnostic detail', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree }) => {
      await startBuild(tree, 'A tea timer');
      streams[0].push({ type: 'stage', stage: 'generate', status: 'start' });
      streams[0].push({ type: 'token', text: 'SENTINEL_TOKEN_TEXT' });
      streams[0].push({ type: 'thinking', chars: 40 });
      streams[0].push({ type: 'diagnostic', diagnostic: { kind: 'type', symbol: 'SENTINEL_SYMBOL', message: 'SENTINEL_MESSAGE', hint: 'SENTINEL_HINT' } });
      streams[0].push({ type: 'stage', stage: 'check', status: 'start' });
      await waitFor(() => tree.root.findByType(MakingPage).props.stage === 'check', 'the stages to reach the screen');
      const shown = textOf(tree.root);
      for (const secret of ['SENTINEL_TOKEN_TEXT', 'SENTINEL_SYMBOL', 'SENTINEL_MESSAGE', 'SENTINEL_HINT']) {
        h.ok(!shown.includes(secret), `the build screen never shows "${secret}"`);
      }
    });
  });

  await h.test('flow: back on Making leaves the run going; delivered with the sheet closed, Home says it is ready and opens it, and the journal is the app’s last-run report', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree, sent, kv }) => {
      await startBuild(tree, 'A tea timer');
      streams[0].push({ type: 'stage', stage: 'generate', status: 'start' });
      await waitFor(() => tree.root.findByType(MakingPage).props.stage === 'generate', 'the stage');
      const generate = sent.find((r) => r.path === '/v1/generate');
      await androidBack(tree);
      h.ok(onHome(tree), 'back closes the sheet');
      h.eq(generate?.signal?.aborted, false, 'and never cancels the run');
      h.eq(home(tree).props.pending.map((p: { state: string }) => p.state), ['building'], 'the run shows as a tile being made');
      streams[0].push({ type: 'token', text: 'abc' });
      streams[0].push({ type: 'token', text: 'defg' });
      streams[0].push(resultEvent('Tea Timer'));
      streams[0].end();
      await waitFor(() => hasInstalled(tree, 'Tea Timer'), 'the detached run to deliver');
      h.ok(onHome(tree) && !makingSheetOpen(tree), 'the user stays on Home: no page opens over it');
      h.eq(toastOf(tree), { message: 'Tea Timer is ready', action: COPY.actionOpen }, 'a toast says it is ready, with Open');
      h.eq(home(tree).props.pending, [], 'and the tile being made is gone');
      const delivered = home(tree).props.apps.find((a: InstalledApp) => a.name === 'Tea Timer') as InstalledApp;
      const report = new RunJournalStore(kv).getLastRun(delivered.id) ?? [];
      h.eq(report.at(-1)?.kind, 'terminal', 'the journal became the delivered app’s last-run report, ending in its terminal entry');
      h.eq(report.at(-1)?.aggregates, { chars: 7, tokens: 2 }, 'which flushes the final output counts, too recent for any throttled entry');
      h.eq(kv.getAllKeys().filter((k) => k.startsWith('journal:')), [], 'and no attempt journal is left behind');
      await pressToastAction(tree);
      await waitFor(() => tree.root.findAllByType(MiniAppView).length === 1, 'the app to open');
      h.eq(tree.root.findByType(MiniAppView).props.installedApp.id, delivered.id, 'Open opens the app that was made');
    });
  });

  await h.test('flow: a close that lands before the Making page is drawn (Make it, then the close control, both on the plan as drawn) leaves the run going and keeps no draft: Home says it is ready, and the composer starts afresh, its Make it making again', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree, sent }) => {
      await composeToPlan(tree, 'A tea timer');
      const make = tree.root.findByType(PlanPage).props.onMake;
      const close = tree.root.findByType(MakingSheet).props.onClose;
      await tap(() => { make(); close(); });
      await waitFor(() => streams.length === 1, 'the run to start');
      h.ok(onHome(tree) && !makingSheetOpen(tree), 'the sheet closed onto Home');
      h.eq(home(tree).props.draft, undefined, 'and the composer offers nothing to continue: the words are a run');
      streams[0].push(resultEvent('Tea Timer'));
      streams[0].end();
      await waitFor(() => hasInstalled(tree, 'Tea Timer'), 'the run to deliver');
      h.eq(toastOf(tree), { message: 'Tea Timer is ready', action: COPY.actionOpen }, 'delivered with the sheet closed, a toast says it is ready');
      await composeToPlan(tree, 'A coffee timer');
      h.eq(plan(tree).text, 'A coffee timer', 'the composer opened a new Describe, not the spent plan');
      await buildIt(tree);
      await waitFor(() => on(tree, MakingPage), 'the making page');
      h.eq(sent.filter((r) => r.path === '/v1/generate').length, 2, 'and its Make it starts a second run');
      streams[1].end();
    });
  });

  await h.test('flow: a close that lands before the plan page is drawn (Continue, then the close control, both on Describe as drawn) keeps the words, and reopening them Continue asks again', async () => {
    await withLauncher({ server: (r) => (r.path === '/v1/clarify' ? json({ questions: [] }) : json({ rewrittenPrompt: String(r.body?.prompt), plan: [] })) }, async ({ tree, sent }) => {
      await TestRenderer.act(async () => home(tree).props.onCreate());
      await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('A tea timer'));
      const next = tree.root.findByType(DescribePage).props.onContinue;
      const close = tree.root.findByType(MakingSheet).props.onClose;
      await tap(() => { next(); close(); });
      await settle();
      h.ok(onHome(tree), 'the sheet closed onto Home');
      h.eq(home(tree).props.draft, 'A tea timer', 'the words are kept to continue');
      h.ok(sent.filter((r) => r.path === '/v1/clarify').every((r) => r.signal?.aborted === true), 'the clarify the plan page sent went with it');
      await TestRenderer.act(async () => home(tree).props.onCreate());
      await tap(() => tree.root.findByType(DescribePage).props.onContinue());
      await waitFor(() => planLoaded(tree), 'the plan');
      h.eq(sent.filter((r) => r.path === '/v1/clarify' && r.signal?.aborted !== true).length, 1, 'Continue on the kept words asks again');
    });
  });

  await h.test('flow: delivered with the sheet open, Ready shows the app, and Open it launches it', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree }) => {
      await startBuild(tree, 'A tea timer');
      streams[0].push(resultEvent('Tea Timer'));
      streams[0].end();
      await waitFor(() => on(tree, ReadyPage), 'the Ready page');
      h.eq(tree.root.findByType(ReadyPage).props.words, 'A tea timer', 'with the person’s words');
      h.eq(toastOf(tree), null, 'and no toast: the person is looking at it');
      h.eq(tree.root.findAllByType(MiniAppView).length, 0, 'nothing runs before it is opened');
      await press(button(tree, COPY.readyOpen));
      await waitFor(() => tree.root.findAllByType(MiniAppView).length === 1, 'the app to open');
      h.eq(tree.root.findByType(MiniAppView).props.installedApp.name, 'Tea Timer', 'Open it opens the delivered app');
    });
  });

  await h.test('flow: Stop ends the run at once and leaves a stopped tile, which reopens as stopped with Try again; Try again runs it as the same tile', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree, sent, kv }) => {
      await startBuild(tree, 'A tea timer');
      streams[0].push({ type: 'stage', stage: 'generate', status: 'start' });
      await waitFor(() => tree.root.findByType(MakingPage).props.stage === 'generate', 'the stage');
      await press(button(tree, COPY.actionStop));
      h.eq(sent.find((r) => r.path === '/v1/generate')?.signal?.aborted, true, 'the request is aborted at once');
      h.ok(onHome(tree) && !makingSheetOpen(tree), 'the sheet closes onto Home');
      const [stopped] = home(tree).props.pending as PendingBuildRecord[];
      h.eq([home(tree).props.pending.length, stopped?.state, stopped?.stopped], [1, 'interrupted', true], 'a stopped tile stays');
      h.ok(kv.getString(`journal:${stopped.id}`) != null, 'with its journal, for What happened');
      await TestRenderer.act(async () => home(tree).props.onOpenPending(stopped));
      const page = tree.root.findByType(FailurePage);
      h.eq(page.props.kind, 'stopped', 'the tile reopens as stopped');
      h.ok(textOf(page).includes(COPY.failureStopped) && !textOf(page).includes(COPY.interruptedBuildReason), 'saying the person stopped it, not that Whim closed');
      await press(button(tree, COPY.actionTryAgain));
      await waitFor(() => streams.length === 2 && on(tree, MakingPage), 'the run again');
      h.eq(home(tree).props.pending.map((p: PendingBuildRecord) => [p.id, p.state]), [[stopped.id, 'building']], 'as the same tile, building again');
      streams[1].end();
    });
  });

  await h.test('flow: Stop on a change ends it and leaves the app as it was, with no tile', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ examples: true, server: streamingServer(streams) }, async ({ tree, sent }) => {
      await waitFor(() => onHome(tree) && hasInstalled(tree, 'Tip Splitter'), 'the example apps');
      const app = (home(tree).props.apps as InstalledApp[]).find((a) => a.name === 'Tip Splitter')!;
      const before = (home(tree).props.apps as InstalledApp[]).map((a) => a.id);
      await TestRenderer.act(async () => home(tree).props.onPromptAgain(app));
      await TestRenderer.act(async () => tree.root.findByType(DescribePage).props.onChangeText('Add a tip slider'));
      await tap(() => tree.root.findByType(DescribePage).props.onContinue());
      await waitFor(() => planLoaded(tree), 'the plan');
      await buildIt(tree);
      await waitFor(() => wasSent(sent, '/v1/generate') && on(tree, MakingPage), 'the making page');
      h.ok(textOf(tree.root).includes('Changing Tip Splitter'), 'a change says so');
      await press(button(tree, COPY.actionStop));
      h.eq(home(tree).props.pending, [], 'no tile is left for a stopped change');
      h.eq((home(tree).props.apps as InstalledApp[]).map((a) => a.id), before, 'and the apps are as they were');
    });
  });

  await h.test('sheet: the Making page keeps one key from Make it to the run’s end, and a second run’s page starts at its own beginning', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    // Every key the sheet committed, one entry per change: a page that flashed under another key
    // and was replaced before the test could look still shows here.
    const shown: string[] = [];
    let recording = false;
    const onCommit = (tree: Tree) => {
      if (!recording) return;
      const key = String(sheetPageKey(tree));
      if (shown.at(-1) !== key) shown.push(key);
    };
    await withLauncher({ server: streamingServer(streams), onCommit }, async ({ tree }) => {
      await composeToPlan(tree, 'A tea timer');
      recording = true;
      shown.push(String(sheetPageKey(tree)));
      await buildIt(tree);
      await waitFor(() => on(tree, MakingPage), 'the making page');
      const firstKey = String(sheetPageKey(tree));
      streams[0].push({ type: 'stage', stage: 'check', status: 'start' });
      await waitFor(() => tree.root.findByType(MakingPage).props.stage === 'check', 'the first run’s stage');
      // #131: a second run started while the first is still checking.
      await press(button(tree, COPY.sheetClose));
      await startBuild(tree, 'A coffee timer');
      const second = tree.root.findByType(MakingPage).props;
      const secondKey = String(sheetPageKey(tree));
      h.ok(secondKey !== firstKey, 'the second run has its own key');
      h.eq([second.stage, second.words, second.repairAttempt], [null, 'A coffee timer', undefined], 'and its page shows its own start, not the first run’s check');
      await press(button(tree, COPY.sheetClose));
      const first = (home(tree).props.pending as PendingBuildRecord[]).find((p) => p.prompt === 'A tea timer')!;
      await TestRenderer.act(async () => home(tree).props.onOpenPending(first));
      streams[0].push(resultEvent('Tea Timer'));
      streams[0].end();
      await waitFor(() => on(tree, ReadyPage), 'the first run’s Ready page');
      h.ok(firstKey === `run:${first.id}`, 'the first run’s page is keyed by its own id');
      h.eq(shown, ['draft:new', firstKey, 'null', 'draft:new', secondKey, 'null', firstKey],
        'every frame from Make it to Ready showed each run under its one key, with no other key in between');
      streams[1].end();
    });
  });

  await h.test('flow: a stream cut partway says the connection was lost, never suggests rewording, and Try again waits for the phone to be back online (#151)', async () => {
    const net: { up: boolean; cut?: () => void } = { up: true };
    await withLauncher(cuttingServer(net), async ({ tree, clock }) => {
      await startBuild(tree, 'A tea timer');
      await waitFor(() => tree.root.findByType(MakingPage).props.stage === 'generate' && net.cut != null, 'the run under way');
      net.up = false;
      net.cut!();
      await waitFor(() => on(tree, FailurePage), 'the failure page');
      const page = () => tree.root.findByType(FailurePage);
      h.eq(page().props.kind, 'connection', 'the run ended in a lost connection');
      h.ok(textOf(page()).includes(COPY.failureConnection), 'and says so');
      h.ok(!textOf(page()).includes(COPY.failureChangeDescription) && !/describing it differently/i.test(textOf(page())), 'never suggesting the words were the problem');
      await waitFor(() => page().props.offline === true, 'the phone to be known offline');
      h.ok(textOf(page()).includes(COPY.failureOfflineNotice), 'the page says Try again waits for the connection');
      await h.throws(() => press(button(tree, COPY.actionTryAgain)), 'disabled', 'and Try again is off');
      net.up = true;
      await TestRenderer.act(async () => { clock.fireWithin(30_000); });
      await waitFor(() => page().props.offline === false, 'the phone to be back online');
      h.ok(!textOf(page()).includes(COPY.failureOfflineNotice), 'the notice goes');
      await press(button(tree, COPY.actionTryAgain));
      h.ok(!on(tree, FailurePage), 'and Try again runs it again');
    });
  });

  await h.test('flow: a Try again that never reaches the server keeps the earlier run’s What happened, on the page and on its tile', async () => {
    const net: { up: boolean; reach?: boolean; tries?: number; cut?: () => void } = { up: true };
    await withLauncher(cuttingServer(net), async ({ tree, kv }) => {
      await startBuild(tree, 'A tea timer');
      await waitFor(() => tree.root.findByType(MakingPage).props.stage === 'generate' && net.cut != null, 'the run under way');
      net.cut!();
      await waitFor(() => on(tree, FailurePage), 'the failure page');
      const whatHappened = async () => {
        const row = button(tree, COPY.timelineTitle);
        if (row.props.accessibilityState?.expanded !== true) await press(row);
        return textOf(tree.root.findByType(FailurePage));
      };
      h.ok((await whatHappened()).includes(COPY.timelineStageGenerate), 'What happened holds the run’s step');
      net.reach = false;
      await press(failureTryAgain(tree));
      await waitFor(() => net.tries === 2 && on(tree, FailurePage), 'the retry’s failure page');
      h.eq(tree.root.findByType(FailurePage).props.kind, 'connection', 'the retry could not reach the server');
      h.ok((await whatHappened()).includes(COPY.timelineStageGenerate), 'and What happened still holds the earlier run’s step');
      net.reach = true;
      await press(button(tree, COPY.sheetClose));
      await TestRenderer.act(async () => home(tree).props.onOpenPending(new PendingBuildStore(kv).list()[0]));
      h.ok((await whatHappened()).includes(COPY.timelineStageGenerate), 'as it does reopened from its tile, once back online');
    });
  });

  await h.test('flow: Stop on a Try again that has journaled nothing keeps the earlier run’s What happened on its stopped tile', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree, kv }) => {
      await startBuild(tree, 'A tea timer');
      await waitFor(() => streams.length === 1, 'the stream');
      streams[0].push({ type: 'stage', stage: 'generate', status: 'start' });
      streams[0].push({ type: 'failure', reason: 'The app did not build.', attempts: 1, diagnostics: [] });
      streams[0].end();
      await waitFor(() => on(tree, FailurePage), 'the failure page');
      await press(failureTryAgain(tree));
      await waitFor(() => streams.length === 2 && on(tree, MakingPage), 'the retry under way');
      await press(button(tree, COPY.actionStop));
      const [stopped] = home(tree).props.pending as PendingBuildRecord[];
      h.eq([stopped?.state, stopped?.stopped], ['interrupted', true], 'a stopped tile');
      await TestRenderer.act(async () => home(tree).props.onOpenPending(new PendingBuildStore(kv).get(stopped.id)));
      h.eq(tree.root.findByType(FailurePage).props.kind, 'stopped', 'reopening as stopped');
      await press(button(tree, COPY.timelineTitle));
      h.ok(textOf(tree.root.findByType(FailurePage)).includes(COPY.timelineStageGenerate), 'whose What happened still holds the earlier run’s step');
    });
  });

  await h.test('flow: the quoted words read as typed, without the stray spaces and line breaks dictation leaves', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree }) => {
      await composeToPlan(tree, ' A queue   one\n');
      h.ok(textOf(tree.root.findByType(PlanPage)).includes('“A queue one”'), 'the plan page quotes them');
      await buildIt(tree);
      await waitFor(() => on(tree, MakingPage) && streams.length === 1, 'the making page');
      h.ok(textOf(tree.root.findByType(MakingPage)).includes('“A queue one”'), 'so does the making page');
      streams[0].push(resultEvent('Queue'));
      streams[0].end();
      await waitFor(() => on(tree, ReadyPage), 'the ready page');
      h.ok(textOf(tree.root.findByType(ReadyPage)).includes('“A queue one”'), 'and the ready page');
    });
  });

  await h.test('flow: a run the network cut stores a lost connection as its cause', async () => {
    const net: { up: boolean; cut?: () => void } = { up: true };
    await withLauncher(cuttingServer(net), async ({ tree, kv }) => {
      await startBuild(tree, 'A tea timer');
      await waitFor(() => tree.root.findByType(MakingPage).props.stage === 'generate' && net.cut != null, 'the run under way');
      net.cut!();
      await waitFor(() => on(tree, FailurePage), 'the failure page');
      h.eq(new PendingBuildStore(kv).list().map((r) => r.failure?.cause), ['connection'], 'the record says the connection was lost, not only its sentence');
    });
  });

  await h.test('flow: a plan the phone cannot reach says so as a connection problem, never as a failed build, and stays with Try again', async () => {
    await withLauncher({
      server: (r) => (r.path === '/v1/clarify' ? Promise.reject(new TypeError('Network request failed')) : json({ rewrittenPrompt: 'A dice roller', plan: [] })),
    }, async ({ tree }) => {
      await composeAndContinue(tree, 'A dice roller');
      await waitFor(() => on(tree, PlanPage) && plan(tree).problem !== undefined, 'the notice');
      h.eq(plan(tree).problem, { request: 'clarify', reason: COPY.planOffline, offline: true }, 'the page keeps the words and says the server could not be reached');
      h.ok(!/went wrong|building/i.test(textOf(tree.root)), 'nothing claims a build went wrong');
      h.eq(tree.root.findAllByType(FailurePage).length, 0, 'and it is not the failure page');
      h.ok(button(tree, COPY.planTryAgain) != null, 'Try again is there');
    });
  });
}

/** A server whose generate stream sends one stage and is then cut by the network, as a phone
 *  going offline mid-run sees it; `net.up` also answers the connectivity probe. With `net.reach`
 *  false a generate request never reaches it; `net.tries` counts generate requests. */
function cuttingServer(net: { up: boolean; reach?: boolean; tries?: number; cut?: () => void }) {
  const encoder = new TextEncoder();
  return {
    health: () => {
      if (!net.up) throw new TypeError('Network request failed');
      return json({ service: 'whim-server' });
    },
    server: (r: SentRequest) => {
      if (r.path === '/v1/clarify') return json({ questions: [] });
      if (r.path === '/v1/rewrite') return json({ rewrittenPrompt: String(r.body?.prompt), plan: [] });
      net.tries = (net.tries ?? 0) + 1;
      if (net.reach === false) return Promise.reject(new TypeError('Network request failed'));
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'stage', stage: 'generate', status: 'start' })}\n\n`));
          net.cut = () => controller.error(new TypeError('Network request failed'));
        },
      });
      return streamResponse(body, { headers: { 'Content-Type': 'text/event-stream' } });
    },
  };
}

/** The key the making sheet shows its page under (`null` while it is closed). */
function sheetPageKey(tree: Tree): string | null {
  return tree.root.findByType(MakingSheet).props.content?.key ?? null;
}
