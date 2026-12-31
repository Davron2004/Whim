/**
 * CopyQuestionSheet — "Copy the data, or start fresh?" (app-launcher "Forking creates an independent
 * launcher entry"; owner ruling 2026-10-09). Asked before a copy is made, wherever "Make a copy" is
 * offered: the Home tile menu and History share this one component. Both answers give the copy its
 * own storage; no row shares the original's data. The caller offers the question only when the copy
 * can copy data at all (`StoreAccess.canCopyData`); a one-option question is never asked.
 *
 * It creates nothing itself. A row calls its handler, a dismissal (close, scrim, back, a drag) calls
 * `onClose`, and the caller hides the sheet in every case. The copy starts with the answer; what came of
 * it is said once the sheet has gone (`useQuestionGone`).
 */
import React, { useCallback, useEffect, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { LAYOUT } from '../../design/tokens';
import { GroupedRow, GroupedSection } from '../ui/GroupedList';
import { Sheet } from '../ui/Sheet';
import { COPY, copyQuestionDataSubtitle } from './copy';

export interface CopyQuestionSheetProps {
  visible: boolean;
  /** The app being copied, named in the first row. */
  appName: string;
  /** History, from a version that would hide some of the current version's saved data: the
   *  hidden-data line, in a copy's terms, under the answers. */
  hidesData?: boolean;
  /** "Copy the data": the copy starts with a one-time copy of the original's saved data. */
  onCopyData: () => void;
  /** "Start fresh": the copy starts empty. */
  onStartFresh: () => void;
  /** Every other way out; nothing is created. */
  onClose: () => void;
  /** The sheet has left the screen (`useQuestionGone`). */
  onClosed: () => void;
}

/**
 * When the copy question, shown while `visible`, is off the screen: a copy can be made before the
 * sheet has finished leaving, and its toast would rise under the sheet's edge. `gone` resolves at once
 * when no question is up, else once the sheet reports `onClosed` or its screen goes with it.
 */
export function useQuestionGone(visible: boolean): { gone: () => Promise<void>; onClosed: () => void } {
  const up = useRef(false);
  const waiting = useRef<(() => void)[]>([]);
  const onClosed = useCallback(() => {
    up.current = false;
    for (const resolve of waiting.current.splice(0)) resolve();
  }, []);
  const gone = useCallback(() => (up.current ? new Promise<void>((resolve) => { waiting.current.push(resolve); }) : Promise.resolve()), []);
  useEffect(() => {
    if (visible) up.current = true;
  }, [visible]);
  useEffect(() => onClosed, [onClosed]);
  return { gone, onClosed };
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: LAYOUT.gutter, paddingBottom: LAYOUT.actionAreaBottom },
});

/** The question's two answers, each acting at once: the sheet's, and those of a change asked for on a
 *  copy (`OlderVersionPage`). */
export function CopyAnswers({ appName, hidesData = false, onCopyData, onStartFresh }: Readonly<Pick<CopyQuestionSheetProps, 'appName' | 'hidesData' | 'onCopyData' | 'onStartFresh'>>) {
  return (
    <GroupedSection on="sheet" footer={hidesData ? COPY.copyQuestionHiddenData : undefined}>
      <GroupedRow title={COPY.copyQuestionData} subtitle={copyQuestionDataSubtitle(appName)} icon="copy" onPress={onCopyData} />
      <GroupedRow title={COPY.copyQuestionFresh} subtitle={COPY.copyQuestionFreshSubtitle} icon="sprout" onPress={onStartFresh} />
    </GroupedSection>
  );
}

export function CopyQuestionSheet({ visible, appName, hidesData, onCopyData, onStartFresh, onClose, onClosed }: Readonly<CopyQuestionSheetProps>) {
  return (
    <Sheet visible={visible} onClose={onClose} onClosed={onClosed} title={COPY.copyQuestionTitle} detent="fit">
      <View style={styles.content}>
        <CopyAnswers appName={appName} hidesData={hidesData} onCopyData={onCopyData} onStartFresh={onStartFresh} />
      </View>
    </Sheet>
  );
}
