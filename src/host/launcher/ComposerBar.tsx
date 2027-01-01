/**
 * ComposerBar — Home's way into making an app (system.md §9 Your apps; app-launcher "The home grid
 * orders and lays out apps for every text size"): a raised capsule at the bottom, the 24 pt ember leading, that reads
 * "Make an app…", or `Continue "A timer for my…"` when a description waits (`draft`, the start
 * of the words, `flow-draft.ts#draftPreview`). Tapping it opens the making sheet at the page the
 * draft was left on. One line. The capsule is the place the making sheet grows out of and goes back
 * into (M6, `SheetAnchor`): the sheet draws a copy of it, still, where it is.
 */
import React from 'react';
import { Pressable, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { LAYOUT, RADII, SPACE } from '../../design/tokens';
import { Ember, RESTING_ACTIVITY } from '../ui/Ember';
import { useSheetAnchor } from '../ui/SheetAnchor';
import { usePressFeedback } from '../ui/motion';
import { Text } from '../ui/Text';
import { TopHighlight } from '../ui/TopHighlight';
import { useTokens } from '../ui/tokens';
import { makeStyles, PRESS_RETENTION } from '../ui/tokens-pure';
import { COPY, composerContinueLine } from './copy';
import { draftPreview } from './flow-draft';

/** The capsule's height, and how far it reaches above the safe area: a toast sits above both. */
export const COMPOSER_BAR = { height: LAYOUT.buttonHeight.large, bottomGap: LAYOUT.actionAreaBottom } as const;
const COMPOSER_CLEARANCE = COMPOSER_BAR.height + COMPOSER_BAR.bottomGap;

/** The name the capsule is registered under as a sheet's anchor. */
export const COMPOSER_ANCHOR = 'composer';

/** How far above the safe area a toast must sit on the screen of this kind: clear of the composer on
 *  Home, the safe area itself everywhere else. */
export const toastClearance = (screen: string): number => (screen === 'home' ? COMPOSER_CLEARANCE : 0);

export interface ComposerBarProps {
  /** The description left in the making sheet, if any; the bar offers to continue it. */
  draft?: string;
  onPress: () => void;
}

const styles = makeStyles((t) => ({
  frame: { paddingHorizontal: LAYOUT.gutter, paddingBottom: COMPOSER_BAR.bottomGap, paddingTop: SPACE[2] },
  capsule: {
    minHeight: COMPOSER_BAR.height,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: SPACE[3],
    paddingHorizontal: SPACE[4],
    borderRadius: RADII.full.radius,
    borderCurve: 'continuous' as const,
    backgroundColor: t.colors.raised,
    // 1 px of room for the top highlight (`TopHighlight`), which is not a border on the capsule.
    paddingTop: 1,
  },
  // The bar's own only: the sheet draws its copy of the bar right over it, and two shadows would show as
  // one dark one that lightens as the sheet's window goes.
  raised: { boxShadow: t.shadows.raised },
  words: { flex: 1 },
  face: { flex: 1 },
}));

/** What the capsule shows: the ember and its one line. */
function CapsuleContent({ draft, drafting }: Readonly<{ draft: string | undefined; drafting: boolean }>) {
  const s = styles(useTokens());
  return (
    <>
      <TopHighlight radius={RADII.full.radius} continuous />
      <Ember size={24} state="working" activity={RESTING_ACTIVITY} />
      <View style={s.words}>
        <Text type="body" color={drafting ? 'text' : 'text-2'} numberOfLines={1}>
          {drafting ? composerContinueLine(draftPreview(draft ?? '')) : COPY.homeComposerPlaceholder}
        </Text>
      </View>
    </>
  );
}

export function ComposerBar({ draft, onPress }: Readonly<ComposerBarProps>) {
  const t = useTokens();
  const s = styles(t);
  const press = usePressFeedback('button', t);
  const drafting = draft !== undefined && draft.trim() !== '';
  const anchor = useSheetAnchor(COMPOSER_ANCHOR, {
    radius: RADII.full.radius,
    face: (
      <View style={[s.capsule, s.face]}>
        <CapsuleContent draft={draft} drafting={drafting} />
      </View>
    ),
    onPress,
  });
  return (
    <View style={s.frame}>
      <Pressable
        onPress={onPress}
        onPressIn={press.pressIn}
        onPressOut={press.pressOut}
        pressRetentionOffset={PRESS_RETENTION}
        accessibilityRole="button"
        accessibilityLabel={drafting ? `${COPY.homeComposerDraftLabel}: ${draft}` : COPY.homeComposerPlaceholder}
        accessibilityHint={COPY.homeComposerHint}
      >
        <Animated.View ref={anchor.ref} collapsable={false} onLayout={anchor.onLayout} style={[s.capsule, s.raised, press.style]}>
          <CapsuleContent draft={draft} drafting={drafting} />
        </Animated.View>
      </Pressable>
    </View>
  );
}
