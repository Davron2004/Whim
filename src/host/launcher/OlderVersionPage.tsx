/**
 * OlderVersionPage — the making sheet's page between Describe and Plan when the app being changed is
 * on an older version (system.md §9 Older version; `prompt-flow` "A change asked for on an older
 * version says so before anything is sent"). It asks where the change should go, and nothing has been
 * sent or made yet:
 *
 * - "Change the newest version": the app goes to it first, and the change follows it;
 * - "Change a copy of this one": a new app from the version the app is on, which gets the change.
 *
 * The person's words head the page, so it is plain they are kept. When the app has saved data, the copy
 * has one more question, "Copy the data, or start fresh?", as the next page of the same sheet, never a
 * sheet over it. Each answer is a row that acts at once, like the copy question's own: the two are
 * equal choices, so neither is the page's filled button. The back control and Android back take the
 * same step back; closing the sheet keeps the words, as on every page before Make it.
 */
import React from 'react';
import { View } from 'react-native';
import { LAYOUT, SPACE } from '../../design/tokens';
import { GroupedRow, GroupedSection } from '../ui/GroupedList';
import { Notice } from '../ui/Notice';
import { useSheetBack } from '../ui/Sheet';
import { Text } from '../ui/Text';
import { ChangingLine } from './ChangingLine';
import { COPY, olderVersionCopySubtitle, olderVersionLine, olderVersionNewestSubtitle, quotedWords } from './copy';
import { CopyAnswers } from './CopyQuestionSheet';
import KeyboardShell from './KeyboardShell';
import type { OlderVersionScreen } from './prompt-flow';

/** How much of the words the page shows: enough to know them by, so the choices stay in view under a
 *  long description or an attached error. The plan page shows them whole. */
const WORDS_LINES = 3;

export interface OlderVersionPageProps {
  screen: OlderVersionScreen;
  /** One step back: from the copy's question to the choice, from the choice to Describe. */
  onBack: () => void;
  onNewest: () => void;
  onCopy: () => void;
  /** The copy's question answered: it starts with the app's saved data, or empty. */
  onAnswer: (data: 'copy' | 'fresh') => void;
}

const content = { paddingHorizontal: LAYOUT.gutter, paddingBottom: SPACE[4], gap: SPACE[4] };

export function OlderVersionPage({ screen, onBack, onNewest, onCopy, onAnswer }: Readonly<OlderVersionPageProps>) {
  useSheetBack(onBack, { control: true });
  const { editing, text, standing } = screen;
  const { name } = editing;
  const current = standing.current.number;
  const newest = standing.newest.number;
  if (screen.ask === 'data') {
    return (
      <KeyboardShell host="sheet" contentContainerStyle={content}>
        <ChangingLine app={editing} copy />
        <Text type="title1">{COPY.copyQuestionTitle}</Text>
        <View>
          <CopyAnswers appName={name} onCopyData={() => onAnswer('copy')} onStartFresh={() => onAnswer('fresh')} />
        </View>
      </KeyboardShell>
    );
  }
  return (
    <KeyboardShell host="sheet" contentContainerStyle={content}>
      <ChangingLine app={editing} />
      <Text type="title1">{COPY.olderVersionTitle}</Text>
      <Text type="title2" italic numberOfLines={WORDS_LINES}>
        {quotedWords(text)}
      </Text>
      <Text>{olderVersionLine(name, current, newest)}</Text>
      {screen.failed ? <Notice tone="danger" message={COPY.olderVersionFailed} /> : null}
      <View>
        <GroupedSection on="sheet">
          <GroupedRow
            title={COPY.olderVersionNewest}
            subtitle={olderVersionNewestSubtitle(name, current, newest)}
            icon="arrow-up"
            trailing={screen.switching ? { kind: 'value', text: COPY.historyUseVersionBusy } : undefined}
            onPress={onNewest}
          />
          <GroupedRow title={COPY.olderVersionCopy} subtitle={olderVersionCopySubtitle(name, current)} icon="copy" onPress={onCopy} />
        </GroupedSection>
      </View>
    </KeyboardShell>
  );
}
