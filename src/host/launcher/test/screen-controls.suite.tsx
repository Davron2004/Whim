import React from 'react';
import TestRenderer from 'react-test-renderer';
import { Harness } from './harness';
import { androidBack, button, press, renderScreen, unmountScreen, hostType, textOf } from './react-screen';
import { hardwareBack, backListenerCount, setColorScheme, StyleSheet, windowMetrics } from './native-host';
import { androidHeaderBack, headerBackShown, iosPop } from './native-screens';
import { COPY, LEGAL_COPY, webViewTooOldBody } from '../copy';
import type { LegalLanguage } from '../legal-language';
import type { ScreenKind } from '../screen-exits';
import type { InstalledApp } from '../app-index';
import type { StoreAccess } from '../store-access';
import SettingsScreen from '../SettingsScreen';
import AdvancedScreen from '../AdvancedScreen';
import ReportScreen from '../ReportScreen';
import NativeStack from '../NativeStack';
import { ToastHost } from '../../ui/Toast';
import { COLORS } from '../../../design/tokens';
import { reportClientOptions } from '../transport-shared';
import { testAppInfo } from './client-fixtures';
import HistoryScreen from '../HistoryScreen';
import AppLinkMissingScreen from '../AppLinkMissingScreen';
import UpdateRequiredScreen from '../UpdateRequiredScreen';
import WebViewTooOldScreen from '../WebViewTooOldScreen';
import { webViewStanding } from '../webview-floor';
import ConsentScreen from '../ConsentScreen';
import { FirstRunSheet } from '../FirstRunSheet';
import AgeScreen from '../AgeScreen';
import { DescribePage } from '../DescribePage';
import { PlanPage } from '../PlanPage';
import { OlderVersionPage } from '../OlderVersionPage';
import { MakingSheet } from '../MakingSheet';
import { describeStep, planStep } from '../prompt-flow';
import MakingPage from '../MakingPage';
import ReadyPage from '../ReadyPage';
import FailurePage from '../FailurePage';
import ScreenErrorFallback from '../ScreenErrorFallback';
import { consentScreenActions } from '../consent-screen-actions';

export const SCREEN_APP: InstalledApp = {
  id: 'timer', name: 'Timer', createdAt: 1, lineageId: 'main',
  record: { appId: 'timer', name: 'Timer', manifest: { capabilities: [] } },
};
const noop = () => {};
const TOO_OLD = webViewStanding('android', { provider: () => ({ packageName: 'com.google.android.webview', versionName: '91.0.4472.114' }), userAgent: () => null });
if (TOO_OLD.ok) throw new Error('WebView 91 passed the floor');
const { update } = TOO_OLD;
const access = { timeline: async () => [], activeId: async () => null } as unknown as StoreAccess;

/** `screen` pushed over Home on the native stack, its header's back leaving through `leave` — the
 *  same handler the shell gives the screen's own system back. */
function pushed(title: string, leave: () => void, screen: React.ReactElement): React.ReactElement {
  const look = { background: COLORS.light.bg, foreground: COLORS.light.text };
  return (
    <ToastHost>
      <NativeStack entries={[{ key: 'home', onLeave: noop, ...look, children: null }, { key: 'pushed', title, onLeave: leave, ...look, children: screen }]} />
    </ToastHost>
  );
}

/** `page` in the making sheet, whose close control calls `close`. */
function sheeted(close: () => void, page: React.ReactElement): React.ReactElement {
  return <MakingSheet content={{ key: 'page', node: page }} onClose={close} />;
}

/** The visible control that leaves a screen: a labelled control of its own, or, on the native
 *  stack, the stack's header back (an iOS pop, or Android's header back button). */
type Exit = string | 'native header';

// Adding a screen kind requires a behavioral fixture (home and mini-app exits have separate
// contracts). These are real screens with only their outside callbacks/storage supplied.
const cases: Record<Exclude<ScreenKind, 'home' | 'app' | 'dev'>, { label: Exit; render: (leave: () => void) => React.ReactElement; sheet?: true }> = {
  settings: { label: 'native header', render: leave => pushed(COPY.settingsTitle, leave, <SettingsScreen onBack={leave} onOpenAIFeatures={noop} legalLanguage="en" onLegalLanguageChange={noop} onReportProblem={noop} onOpenAdvanced={noop} />) },
  advanced: { label: 'native header', render: leave => pushed(COPY.settingsAdvancedSectionTitle, leave, <AdvancedScreen onBack={leave} errorDetails onErrorDetailsChange={noop} deviceId="test-device" onResetDeviceId={noop} serverChoice="whim" ownServerAcknowledged={false} onAcknowledgeOwnServer={noop} onChooseServer={noop} onServerUrlChange={noop} canProbe={false} probe={null} legalLanguage="en" />) },
  report: { label: 'native header', render: leave => pushed(COPY.reportScreenTitle, leave, <ReportScreen app={null} access={access} options={reportClientOptions({ kind: 'absent' }, 'https://server.test', 'device', testAppInfo)} onLeave={leave} onUpdateRequired={noop} legalLanguage="en" />) },
  history: { label: COPY.backLabel, render: leave => <ToastHost><HistoryScreen app={SCREEN_APP} access={access} onBack={leave} onReport={noop} onFork={async () => null} onOpen={noop} onUseVersion={async () => {}} /></ToastHost> },
  'link-missing': { label: COPY.appLinkMissingBack, render: leave => <AppLinkMissingScreen onBackToApps={leave} /> },
  'update-required': { label: COPY.updateNotNow, render: leave => <UpdateRequiredScreen onNotNow={leave} /> },
  'webview-too-old': { label: COPY.webViewTooOldBack, render: leave => <WebViewTooOldScreen update={update} onBackToApps={leave} /> },
  age: { label: COPY.ageBack, render: leave => <AgeScreen language="en" onLanguageChange={noop} held="minor-not-approved" onClose={leave} /> },
  terms: { label: COPY.consentDecline, render: leave => <FirstRunSheet visible language="en" onLanguageChange={noop} termsDue consentDue onAgree={noop} onClose={leave} />, sheet: true },
  consent: { label: COPY.consentDecline, render: leave => <FirstRunSheet visible language="en" onLanguageChange={noop} termsDue={false} consentDue onAgree={noop} onClose={leave} />, sheet: true },
  describe: { label: COPY.sheetClose, render: leave => sheeted(leave, <DescribePage text="" onChangeText={noop} onContinue={noop} />), sheet: true },
  'older-version': { label: COPY.backLabel, render: leave => sheeted(noop, <OlderVersionPage screen={{ kind: 'older-version', editing: SCREEN_APP, text: 'Bigger numbers', ask: 'where', standing: { current: { id: 'v1', number: 1 }, newest: { id: 'v2', number: 2 } } }} onBack={leave} onNewest={noop} onCopy={noop} onAnswer={noop} />), sheet: true },
  plan: { label: COPY.backLabel, render: leave => sheeted(noop, <PlanPage screen={planStep(describeStep(undefined, 'Timer'))} onBack={leave} onAnswer={noop} onChangeName={noop} onChangeRow={noop} onMake={noop} onTryAgain={noop} onMakeInstead={noop} />), sheet: true },
  making: { label: COPY.sheetClose, render: leave => sheeted(leave, <MakingPage name="Timer" changing={false} words="A timer" stage={null} delivering={false} signals={null} now={0} activity={0} onStop={noop} />), sheet: true },
  ready: { label: COPY.readyDone, render: leave => sheeted(leave, <ReadyPage app={SCREEN_APP} words="A timer" changed={false} onOpen={noop} onDone={leave} />), sheet: true },
  failure: { label: COPY.sheetClose, render: leave => sheeted(leave, <FailurePage kind="other" reason="Unavailable" diagnostics={[]} rephraseHelps changing={false} onChange={noop} onRetry={noop} />), sheet: true },
};

export async function runScreenControlTests(h: Harness): Promise<void> {
  for (const [kind, fixture] of Object.entries(cases)) {
    await h.test(`${kind}: enabled visible exit and system back invoke the same action`, async () => {
      let leaves = 0;
      // A valid wrapper is intentional: behavior must not require a bare handler identifier.
      const tree = await renderScreen(fixture.render(() => { leaves++; }));
      try {
        // A sheet's Modal takes Android back itself: nothing registers on `BackHandler`, and the press
        // reaches the page through the Modal's `onRequestClose`.
        h.eq(backListenerCount(), fixture.sheet ? 0 : 1, fixture.sheet ? 'a sheet-hosted page registers no BackHandler listener, which a Modal would starve' : 'screen owns one system-back subscription');
        let visible = 1;
        if (fixture.label === 'native header') {
          h.ok(headerBackShown(tree), 'the stack’s header shows its back control');
          await iosPop(tree);
          h.eq(leaves, 1, 'an iOS pop (header back or swipe) leaves once');
          await androidHeaderBack(tree);
          visible = 2;
          h.eq(leaves, 2, 'Android’s header back leaves once');
        } else {
          await press(button(tree, fixture.label));
          h.eq(leaves, 1, 'visible exit leaves once');
        }
        if (fixture.sheet) await androidBack(tree);
        else await TestRenderer.act(async () => { h.eq(hardwareBack(), true, 'system back is handled'); });
        h.eq(leaves, visible + 1, 'system back performs the same exit');
      } finally { await unmountScreen(tree); }
      h.eq(backListenerCount(), 0, 'unmount removes the listener');
    });
  }
  for (const consentOn of [false, true]) {
    await h.test(`consent review (${consentOn}): safe exit neither grants nor revokes`, async () => {
      let closed = 0;
      let changes = 0;
      const tree = await renderScreen(<ConsentScreen language="en" onLanguageChange={() => {}} consentOn={consentOn} onClose={() => { closed++; }} onAgree={() => { changes++; }} onTurnOff={() => { changes++; }} />);
      try {
        await press(button(tree, consentOn ? COPY.consentReviewKeepOn : COPY.consentDecline));
        await TestRenderer.act(async () => { hardwareBack(); });
        h.eq([closed, changes], [2, 0], 'both exits preserve the current grant');
      } finally { await unmountScreen(tree); }
    });
  }
  // The full screens and the AI features review draw from the phone's scheme: each one's canvas, title,
  // second line and `ink` action are the scheme's roles, and the Language row names itself in `text`, its value in `text-2`.
  const drawn: [string, React.ReactElement, { title: string; line: string; lineRole: 'text' | 'text-2'; action: string; switch?: string }][] = [
    ['link-missing', <AppLinkMissingScreen onBackToApps={noop} />, { title: COPY.appLinkMissingTitle, line: COPY.appLinkMissingBody, lineRole: 'text-2', action: COPY.appLinkMissingBack }],
    ['update-required', <UpdateRequiredScreen onNotNow={noop} />, { title: COPY.updateTitle, line: COPY.updateBody, lineRole: 'text-2', action: COPY.updateAction }],
    ['webview-too-old', <WebViewTooOldScreen update={update} onBackToApps={noop} />, { title: COPY.webViewTooOldTitle, line: webViewTooOldBody(update.name), lineRole: 'text-2', action: COPY.webViewTooOldAction }],
    ['age', <AgeScreen language="en" onLanguageChange={noop} held="minor-not-approved" onClose={noop} />, { title: COPY.ageBlockedTitle, line: COPY.ageBlockedBody, lineRole: 'text', action: COPY.ageBack, switch: COPY.legalLanguageSwitch }],
    ['consent review', <ConsentScreen language="en" onLanguageChange={noop} consentOn={false} onAgree={noop} onClose={noop} />, { title: COPY.consentTitle, line: COPY.consentLead, lineRole: 'text', action: COPY.consentReviewTurnOn, switch: COPY.legalLanguageSwitch }],
    ['error fallback', <ScreenErrorFallback error={new Error('screen failed')} screen="history" resetErrorBoundary={noop} />, { title: COPY.screenErrorTitle, line: COPY.screenErrorBody, lineRole: 'text-2', action: COPY.screenErrorRetry }],
  ];
  for (const [name, element, want] of drawn) {
    await h.test(`${name}: drawn in the phone's scheme, light and dark`, async () => {
      for (const scheme of ['light', 'dark'] as const) {
        const c = COLORS[scheme];
        await TestRenderer.act(async () => setColorScheme(scheme));
        const tree = await renderScreen(element);
        try {
          const colour = (text: string) => StyleSheet.flatten(tree.root.find((n) => hostType(n) === 'Text' && textOf(n) === text).props.style).color;
          h.eq(StyleSheet.flatten(tree.root.find((n) => hostType(n) === 'View').props.style).backgroundColor, c.bg, `${scheme}: on the scheme's bg`);
          h.eq([colour(want.title), colour(want.line), colour(want.action)], [c.text, c[want.lineRole], c['on-ink']], `${scheme}: title in text, the line under it in ${want.lineRole}, the action's label on ink`);
          if (want.switch !== undefined) h.eq([colour(COPY.firstRunLanguage), colour(want.switch)], [c.text, c['text-2']], `${scheme}: the Language row, its value the switch`);
        } finally {
          await unmountScreen(tree);
          await TestRenderer.act(async () => setColorScheme('light'));
        }
      }
    });
  }
  // At 200% text a long line (a server's notice, on the update screen) is taller than a small phone:
  // the words scroll, and the actions stay pinned under them, never scrolled or clipped off-screen.
  const LONG_NOTICE = Array.from({ length: 40 }, () => 'This message from the server is long.').join(' ');
  const scrolled: [string, React.ReactElement, { line: string; actions: string[] }][] = [
    ['link-missing', <AppLinkMissingScreen onBackToApps={noop} />, { line: COPY.appLinkMissingBody, actions: [COPY.appLinkMissingBack] }],
    ['update-required', <UpdateRequiredScreen notice={LONG_NOTICE} onNotNow={noop} />, { line: LONG_NOTICE, actions: [COPY.updateAction, COPY.updateNotNow] }],
    ['webview-too-old', <WebViewTooOldScreen update={update} onBackToApps={noop} />, { line: webViewTooOldBody(update.name), actions: [COPY.webViewTooOldAction, COPY.webViewTooOldBack] }],
    ['age', <AgeScreen language="en" onLanguageChange={noop} held="minor-not-approved" onClose={noop} />, { line: COPY.ageBlockedBody, actions: [COPY.ageBack] }],
    ['error fallback', <ScreenErrorFallback error={new Error('screen failed')} screen="history" resetErrorBoundary={noop} onLeave={noop} />, { line: COPY.screenErrorBody, actions: [COPY.screenErrorRetry, COPY.screenErrorBack] }],
  ];
  for (const [name, element, want] of scrolled) {
    await h.test(`${name}: at 200% text the words scroll and the actions stay pinned under them`, async () => {
      windowMetrics.fontScale = 2;
      const tree = await renderScreen(element);
      try {
        const inScroll = (node: TestRenderer.ReactTestInstance) => {
          for (let up = node.parent; up; up = up.parent) if (hostType(up) === 'ScrollView') return true;
          return false;
        };
        const line = tree.root.find((n) => hostType(n) === 'Text' && textOf(n) === want.line);
        h.ok(inScroll(line), 'the line is in a scroll view');
        h.eq(want.actions.filter((label) => inScroll(button(tree, label))), [], 'no action scrolls with it');
      } finally {
        windowMetrics.fontScale = 1;
        await unmountScreen(tree);
      }
    });
  }
  // system.md §2.8: the screen's title comes first, right under the header row (#258).
  for (const [name, screen, title, lead] of [
    ['consent review', (language: LegalLanguage, change: (to: LegalLanguage) => void) => <ConsentScreen language={language} onLanguageChange={change} consentOn onAgree={noop} onClose={noop} />, 'consentTitle', 'consentLead'],
    ['age', (language: LegalLanguage, change: (to: LegalLanguage) => void) => <AgeScreen language={language} onLanguageChange={change} held="under-13" onClose={noop} />, 'ageUnder13Title', 'ageUnder13Body'],
  ] as const) {
    await h.test(`${name}: the title comes first, then the lead, then the Language row, which switches in one tap`, async () => {
      for (const language of ['en', 'fr'] as const) {
        const copy = LEGAL_COPY[language];
        const asked: LegalLanguage[] = [];
        const tree = await renderScreen(screen(language, (to) => asked.push(to)));
        try {
          const words = tree.root.find((n) => hostType(n) === 'ScrollView').findAll((n) => hostType(n) === 'Text').map(textOf);
          h.eq(words.slice(0, 4), [copy[title], copy[lead], copy.firstRunLanguage, copy.legalLanguageSwitch], `${language}: in this order`);
          await press(button(tree, `${copy.firstRunLanguage}, ${copy.legalLanguageSwitch}`));
          h.eq(asked, [language === 'en' ? 'fr' : 'en'], `${language}: one tap asks for the other language`);
        } finally {
          await unmountScreen(tree);
        }
      }
    });
  }
  await h.test('consent review: a `separator` hairline marks where the disclosure is cut off above the pinned actions, light and dark', async () => {
    for (const scheme of ['light', 'dark'] as const) {
      await TestRenderer.act(async () => setColorScheme(scheme));
      const tree = await renderScreen(<ConsentScreen language="en" onLanguageChange={noop} consentOn onAgree={noop} onClose={noop} />);
      try {
        const scroll = tree.root.find((n) => hostType(n) === 'ScrollView' && textOf(n).includes(COPY.consentLead));
        const edge = StyleSheet.flatten(scroll.props.style) as { borderBottomWidth?: number; borderBottomColor?: string };
        h.eq([edge.borderBottomWidth, edge.borderBottomColor], [StyleSheet.hairlineWidth, COLORS[scheme].separator], `${scheme}: a hairline in \`separator\` under the scroll`);
        h.ok(!textOf(scroll).includes(COPY.consentReviewKeepOn), `${scheme}: and the actions are below it, not in it`);
      } finally {
        await unmountScreen(tree);
        await TestRenderer.act(async () => setColorScheme('light'));
      }
    }
  });
  await h.test('consent review: the action table is the footer, top to bottom, and only the row it marks `grants` agrees', async () => {
    for (const consentOn of [false, true]) {
      const rows = consentScreenActions({ consentOn });
      h.eq(rows.filter((row) => row.grants).length, consentOn ? 0 : 1, `consent ${consentOn ? 'on' : 'off'}: ${consentOn ? 'no row' : 'exactly one row'} grants`);
      for (let i = 0; i < rows.length; i++) {
        const fired: string[] = [];
        const tree = await renderScreen(
          <ConsentScreen language="en" onLanguageChange={noop} consentOn={consentOn} onAgree={() => fired.push('agree')} onTurnOff={() => fired.push('turnOff')} onClose={() => fired.push('close')} />,
        );
        try {
          const footer = tree.root.findAll((n) => hostType(n) === 'Pressable').filter((n) => {
            for (let up = n.parent; up; up = up.parent) if (hostType(up) === 'ScrollView') return false;
            return true;
          });
          h.eq(footer.length, rows.length, `consent ${consentOn ? 'on' : 'off'}: one footer action per row`);
          await press(footer[i]);
          h.eq(fired.includes('agree'), rows[i].grants, `consent ${consentOn ? 'on' : 'off'}, row ${i + 1} (${rows[i].action}): agrees exactly when the table says it grants`);
        } finally {
          await unmountScreen(tree);
        }
      }
    }
  });
  await h.test('error fallback: leave is visible only when supplied, and differs from retry', async () => {
    let leaves = 0;
    let retries = 0;
    const tree = await renderScreen(<ScreenErrorFallback error={new Error('screen failed')} screen="history" resetErrorBoundary={() => { retries++; }} onLeave={() => { leaves++; }} />);
    try {
      await press(button(tree, COPY.screenErrorBack));
      await TestRenderer.act(async () => { hardwareBack(); });
      h.eq([leaves, retries], [2, 0], 'both leave controls navigate without retrying');
      await TestRenderer.act(async () => tree.update(<ScreenErrorFallback error={new Error('screen failed')} screen="history" resetErrorBoundary={() => { retries++; }} />));
      h.eq(backListenerCount(), 0, 'home fallback has no back listener');
      h.eq(tree.root.findAll(node => hostType(node) === 'Text' && node.children.includes(COPY.screenErrorBack)).length, 0, 'home fallback hides leave');
      await press(button(tree, COPY.screenErrorRetry));
      h.eq(retries, 1, 'home fallback can retry');
    } finally { await unmountScreen(tree); }
  });
}
