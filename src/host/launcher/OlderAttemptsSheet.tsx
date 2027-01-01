/**
 * OlderAttemptsSheet — the list the collapsed "2 didn't work" tile opens (app-launcher "Tiles show
 * their state"; system.md §3.2): the failed and stopped attempts older than a day, one row each, with
 * what became of it. Tapping a row opens that attempt's page, as its own tile would have. Discarding
 * them all is the tile's menu.
 */
import React, { useRef } from 'react';
import { StyleSheet } from 'react-native';
import { LAYOUT } from '../../design/tokens';
import { GroupedRow, GroupedSection } from '../ui/GroupedList';
import { Sheet } from '../ui/Sheet';
import { COPY } from './copy';
import { attemptName } from './grid-composition';
import KeyboardShell from './KeyboardShell';
import type { PendingBuildRecord } from './pending-builds';

export interface OlderAttemptsSheetProps {
  /** The attempts listed; an empty list closes the sheet. */
  attempts: readonly PendingBuildRecord[];
  visible: boolean;
  onOpen: (rec: PendingBuildRecord) => void;
  onClose: () => void;
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: LAYOUT.gutter, paddingBottom: LAYOUT.actionAreaBottom },
});

export function OlderAttemptsSheet({ attempts, visible, onOpen, onClose }: Readonly<OlderAttemptsSheetProps>) {
  // The last ones listed: a list that empties closes the sheet, which leaves with its rows on it.
  const last = useRef(attempts);
  if (attempts.length > 0) last.current = attempts;
  return (
    <Sheet visible={visible && attempts.length > 0} onClose={onClose} title={COPY.olderTitle} detent="fit">
      <KeyboardShell host="sheet" contentContainerStyle={styles.content}>
        <GroupedSection on="sheet">
          {last.current.map((rec) => (
            <GroupedRow
              key={rec.id}
              title={attemptName(rec)}
              subtitle={rec.state === 'interrupted' ? COPY.tileStopped : COPY.tileFailed}
              trailing={{ kind: 'chevron' }}
              onPress={() => onOpen(rec)}
            />
          ))}
        </GroupedSection>
      </KeyboardShell>
    </Sheet>
  );
}
