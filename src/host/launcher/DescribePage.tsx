/**
 * DescribePage — the making sheet's first page (system.md §9 Describe; `prompt-flow` "Describe opens
 * with the keyboard"): "What should it do?" in `title1`, a 17 pt area focused with the keyboard up,
 * a helper line, and Continue (`ember`) riding the keyboard. Three idea chips show while the field
 * is empty and the keyboard is down for good: not on the way in, with the keyboard about to come, nor
 * on the way out, as it goes with the sheet. Change mode puts the app's 24 pt tile and "Changing <name>"
 * over "What should change?".
 *
 * Two rules this page exists to hold: the field is NEVER live-highlighted (Whim Syntax rule 6 — a
 * prompt is marked up only after submission, so nothing here renders through `WhimProse`), and an
 * idea chip FILLS the field without advancing the flow. Purely presentational: the clarify request
 * lives in `LauncherRoot`. Android back closes the sheet and keeps the draft, as the close control
 * does, so the page registers nothing with the sheet.
 */
import React, { useContext, useEffect, useState } from 'react';
import { View } from 'react-native';
import { KeyboardController, KeyboardEvents } from 'react-native-keyboard-controller';
import { LAYOUT, SPACE } from '../../design/tokens';
import { Button } from '../ui/Button';
import { Chip } from '../ui/Chip';
import { Notice } from '../ui/Notice';
import { Text } from '../ui/Text';
import { TextArea } from '../ui/TextField';
import { useTokens } from '../ui/tokens';
import { makeStyles } from '../ui/tokens-pure';
import type { InstalledApp } from './app-index';
import { ChangingLine } from './ChangingLine';
import { COPY, composeHeadline, composePlaceholder } from './copy';
import { FlowNoticeBlock } from './FlowNoticeBlock';
import KeyboardShell, { KEYBOARD_WAIT_FRAMES, OverlayShownContext } from './KeyboardShell';
import type { FlowNotice } from './prompt-flow';
import { useRetryGate } from './refusal-window';

/** The three idea chips, verbatim from the copy table. */
const IDEAS: readonly string[] = [COPY.homeIdeaTimer, COPY.homeIdeaTracker, COPY.homeIdeaDice];

export interface DescribePageProps {
  text: string;
  /** The app being changed (change mode): its tile and name head the page. */
  editing?: InstalledApp;
  /** The change these words ask for goes onto a copy of the app: the person has said so already. */
  copy?: boolean;
  /** The effective server's last probe/retry failed. Advisory only — never gates the field or
   *  Continue (`prompt-flow` "The compose entry point shows a server-unreachable notice without
   *  blocking generation"). */
  serverUnreachable?: boolean;
  /** A service refusal that landed here (design D9/D12); clearing (or not) as the person retypes
   *  is the caller's job (`prompt-flow.ts#describeTextChanged`). */
  notice?: FlowNotice;
  onChangeText: (text: string) => void;
  /** Sends the clarify request and opens the plan page. */
  onContinue: () => void;
}

const styles = makeStyles(() => ({
  content: { paddingHorizontal: LAYOUT.gutter, paddingBottom: SPACE[4], gap: SPACE[4] },
  chips: { flexDirection: 'row' as const, flexWrap: 'wrap' as const, gap: SPACE[2] },
  footer: { paddingHorizontal: LAYOUT.gutter, paddingTop: LAYOUT.actionAreaTop, paddingBottom: LAYOUT.actionAreaBottom, gap: SPACE[3] },
}));

/** Whether the keyboard is down and staying down: false from the start, since the page opens asking for
 *  it, and once the sheet has started to leave it stays what it was, so nothing comes as the keyboard goes
 *  down with it. A show that is cut short on the way in (Android drops the first requests) is still on its way;
 *  one that has not come when the field has stopped asking (a hardware keyboard) is not coming. */
function useKeyboardAway(): boolean {
  const shown = useContext(OverlayShownContext);
  const [away, setAway] = useState(false);
  useEffect(() => {
    if (!shown) return undefined;
    setAway(false);
    let coming = true;
    const up = () => {
      coming = false;
      setAway(false);
    };
    const down = () => {
      if (!coming) setAway(true);
    };
    let frames = KEYBOARD_WAIT_FRAMES;
    let pending = 0;
    const wait = () => {
      if (!coming) return;
      frames -= 1;
      if (frames > 0) {
        pending = requestAnimationFrame(wait);
        return;
      }
      coming = false;
      if (!KeyboardController.isVisible()) down();
    };
    pending = requestAnimationFrame(wait);
    const subscriptions = [
      KeyboardEvents.addListener('keyboardWillShow', () => setAway(false)),
      KeyboardEvents.addListener('keyboardDidShow', up),
      KeyboardEvents.addListener('keyboardWillHide', down),
      KeyboardEvents.addListener('keyboardDidHide', down),
    ];
    return () => {
      cancelAnimationFrame(pending);
      for (const subscription of subscriptions) subscription.remove();
    };
  }, [shown]);
  return away;
}

export function DescribePage({ text, editing, copy = false, serverUnreachable, notice, onChangeText, onContinue }: Readonly<DescribePageProps>) {
  const t = useTokens();
  const s = styles(t);
  const gated = useRetryGate(notice?.retryAt);
  const keyboardAway = useKeyboardAway();
  const changing = editing !== undefined;
  const headline = composeHeadline(changing);
  return (
    <KeyboardShell
      host="sheet"
      contentContainerStyle={s.content}
      footer={
        <View style={s.footer}>
          {notice ? <FlowNoticeBlock notice={notice} /> : null}
          <Button label={COPY.flowContinue} variant="ember" disabled={text.trim().length === 0 || gated} onPress={onContinue} />
        </View>
      }
    >
      {editing ? <ChangingLine app={editing} copy={copy} /> : null}
      <Text type="title1">{headline}</Text>
      {serverUnreachable ? <Notice message={COPY.promptServerUnreachable} /> : null}
      <TextArea
        value={text}
        onChangeText={onChangeText}
        placeholder={composePlaceholder(changing)}
        accessibilityLabel={headline}
        helper={COPY.composeHelper}
        autoFocus
      />
      {!changing && text === '' && keyboardAway ? (
        <View style={s.chips}>
          {IDEAS.map((idea) => (
            <Chip key={idea} kind="suggestion" label={idea} onPress={() => onChangeText(idea)} />
          ))}
        </View>
      ) : null}
    </KeyboardShell>
  );
}
