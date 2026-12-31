/**
 * Sheet — the shell's one presentation container (system.md §7.1 Sheet, §4.3 rule 6, M11; design-
 * system-v1 task 11.1). A `sheet` card rising from the bottom edge over a scrim, in its own
 * full-window `Modal` so it layers above a WebView and the orb and dims both system bars. It takes
 * its turn with the shell's other overlays (`OverlayModal`): shown while another sheet or a menu is
 * still on screen, it rises once that one has gone.
 *
 * - Grabber (36 × 5 `fill-strong`, 6 pt from the top, always), an optional `title2` title 12 pt
 *   under it, a close `x` trailing on both platforms, and, on a page that steps back, a back control
 *   leading in the same row (`useSheetBack` with `control`), so no page needs a row of its own for
 *   it. Both glyphs follow the text size to 1.5 times 24. Detents: `fit` (content height, to 92% of
 *   the window) and `large` (92%; the making flow); in `large` the page body fills the card, so its
 *   footer sits at the bottom.
 * - Opens from off-screen with `smooth`; a tapped close leaves the same way. The scrim's opacity
 *   follows the card's position, so a drag fades it with the finger.
 * - Drag from the grabber or the header: 1:1 after 10 pt of slop, rubber-banding at 0.55 above the
 *   open position. Each frame projects the position with its velocity
 *   (`current + (v/1000)·0.998/(1−0.998)`); the drag commits (`commit` haptic, on that frame) on a
 *   frame whose projected end passes half the card's height, once it is a quarter of the way down,
 *   and stays committed until it comes back past the slop (`stepCommit`). Letting go closes a
 *   committed drag unless the release velocity points back; an uncommitted one closes only when the
 *   release itself projects past half (the haptic plays then). Closing hands the release velocity to
 *   `fling`; staying springs back with `fling`. Position alone never closes it.
 * - Closes by scrim, close, Android back (and a hardware Escape, which Android delivers as back),
 *   the screen reader's escape gesture, or a drag. `onClose` must close it (`visible` false). Android
 *   back is the exception a page may take over (`useSheetBack`): the Modal consumes the press, so a
 *   page that steps back before it closes registers there, never on `BackHandler`. From the moment
 *   it starts to close, neither the card nor the scrim takes a touch.
 * - Modal to screen readers (`accessibilityViewIsModal`; its own window on Android), focus moves to
 *   its title on open, close reads "Close".
 * - The keyboard: the card's bottom padding follows the keyboard frame by frame on the keyboard's own
 *   curve (`useKeyboardOverlap`): the card continues behind the keyboard and its content ends above
 *   it. A body with fields renders a `KeyboardShell host="sheet"`, which keeps the focused field in view.
 *   The window's Done bar (`useDoneBar`) rides the keyboard from the frame's bottom edge, and the card
 *   pads for it too while it shows.
 *   A close, by any route, puts the keyboard away as it starts.
 * - Reduce Motion: opening and closing cross-fade in place (160 / 120 ms); a drag still tracks the
 *   finger and settles with a cross-fade.
 * - Growing from a place behind it (`anchor`, `SheetAnchor`; M6 the composer, M5 a ghost tile): it
 *   opens out of that place on `morph` and closes back into it on `smooth`, by every route, from where
 *   it is (a close mid-way turns back; a tap on the place mid-close reopens it). The card stays where
 *   it rests; one leaf plate behind it grows from the place's rect, corners and all, to the card's
 *   (width, height and radius on the UI thread, §4.3 rule 4: a rounded shape that changes its aspect
 *   is never scaled), the place's face stays where it is and fades, and the scrim follows. Nothing of
 *   the card draws outside the plate: the card fades in on `fade-in` once the plate covers it, and
 *   out on `fade-out` before the plate shrinks inside it, a turn mid-way included. A page's ember
 *   (`useSheetLead`) travels between its own place and the place's ember ahead of the card, one ember
 *   on every frame. The `Modal` stays up until the plate is back in the place. Under Reduce Motion it
 *   cross-fades as any sheet does. A growth keeps the place it set out from until the card shows,
 *   whatever page replaces the one it opened on; a place that leaves the screen meanwhile is no longer
 *   waited for.
 * - A sheet that is up and wanted always comes to rest with its card whole at its place, whatever
 *   page, anchor, close, drag or setting changes on the way: nothing but `toward` decides whether the
 *   card is to show, and every move is one step on the UI thread (`playEntrance`, `playExit`).
 */

import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Keyboard, Pressable, StyleSheet, Text as RNText, useWindowDimensions, View } from 'react-native';
import type { LayoutChangeEvent, TextInstance } from 'react-native';
import Animated, { useAnimatedReaction, useAnimatedStyle, useSharedValue, withSpring, withTiming, type SharedValue } from 'react-native-reanimated';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import { KeyboardController, KeyboardEvents } from 'react-native-keyboard-controller';
import { scheduleOnRN, scheduleOnUI } from 'react-native-worklets';
import { LAYOUT, RADII, SPACE } from '../../design/tokens';
import { haptics } from '../haptics';
import { COPY } from '../launcher/copy';
import { sheetBottomPadding } from '../launcher/keyboard-shell';
import { DoneBar, DoneBarContext, OverlayShownContext, useDoneBar, useKeyboardOverlap } from '../launcher/KeyboardShell';
import type { IconName } from '../../design/icons/names';
import type { EmberLight, EmberLightRef } from './Ember';
import { Icon } from './Icon';
import { timing, usePressFeedback } from './motion';
import { OverlayModal, useOverlayTurn, useScrimCount } from './OverlayModal';
import { placeIn, useAnchorEntry, usePlace, type PlaceRef, type SheetAnchorEntry } from './SheetAnchor';
import { TopHighlight } from './TopHighlight';
import { TravelLayer } from './TravelLayer';
import { wrappingType } from './Text';
import { useTokens } from './tokens';
import { hitSlopFor, ICON_BUTTON, iconBesideText, makeStyles, MAX_FONT_SCALE, PRESS_RETENTION, springConfig } from './tokens-pure';

// ── Drag physics (§4.3 rule 6), shared by every dragged surface ─────────────────

/** UIScrollView's normal deceleration rate, which the release projection assumes. */
const DECELERATION = 0.998;
/** How hard a drag past a bound is resisted. */
const RUBBER_BAND = 0.55;
/** A drag tracks the finger only after it has moved this far. */
export const DRAG_SLOP = 10;

/** Where a release at `velocity` (pt/s) from `position` would come to rest. */
export function projectRelease(position: number, velocity: number): number {
  'worklet';
  return position + ((velocity / 1000) * DECELERATION) / (1 - DECELERATION);
}

/** How far a drag `overshoot` past a bound moves, for a surface `dimension` tall. */
export function rubberBand(overshoot: number, dimension: number): number {
  'worklet';
  if (overshoot <= 0 || dimension <= 0) return 0;
  return (1 - 1 / ((overshoot * RUBBER_BAND) / dimension + 1)) * dimension;
}

/** Whether a drag released at `position` with `velocity` (both downward-positive) dismisses a
 *  surface `dimension` tall: its projected end passes half the height and the release velocity
 *  doesn't point back. Position alone never commits. */
export function releaseCommits(position: number, velocity: number, dimension: number): boolean {
  'worklet';
  return velocity >= 0 && projectRelease(position, velocity) > dimension / 2;
}

/** A drag's commit, carried from frame to frame of one gesture: whether letting go now commits
 *  (`armed`), and, along the drag's commit direction, the furthest it has come since it armed or the
 *  nearest since it last didn't (`mark`). The commit haptic plays on the frame it arms, and the release
 *  goes by it, so the haptic always marks the point where letting go commits. */
export interface DragCommit {
  readonly armed: boolean;
  readonly mark: number;
}

/** How far a committed drag comes back before it no longer commits, and how far an uncommitted one
 *  moves on before it can: the slop, so a finger's jitter at the commit point never flips it. */
const TURN_BACK = DRAG_SLOP;

/** How far toward the threshold (where position alone would commit) a drag has come before it can
 *  arm, as a share of the way: half, so a quarter of a sheet's height. A peek stays short of that,
 *  so a brisk start no longer arms ~10 pt in; past it, a frame that projects past the threshold is a
 *  throw. The one knob for how early the commit haptic can come. */
const ARM_FLOOR = 0.5;

/** A drag's commit as it takes over, `progress` along its commit direction. */
export function startCommit(progress: number): DragCommit {
  'worklet';
  return { armed: false, mark: progress };
}

/** One frame of a drag at `progress` along its commit direction, where `passes` is whether this
 *  frame's projected end passes the `threshold` (`releaseCommits`, `orbReleaseX`). It arms on a frame
 *  that passes once it is past `ARM_FLOOR` of the way to the threshold and has moved on past the slop
 *  from its nearest point, and disarms once it has come back past the slop from its furthest; a pause,
 *  or a slower finger, keeps the commit. */
export function stepCommit(state: DragCommit, progress: number, passes: boolean, threshold: number): DragCommit {
  'worklet';
  if (state.armed) {
    return progress < state.mark - TURN_BACK ? { armed: false, mark: progress } : { armed: true, mark: Math.max(state.mark, progress) };
  }
  const arms = passes && progress >= threshold * ARM_FLOOR && progress >= state.mark + TURN_BACK;
  return arms ? { armed: true, mark: progress } : { armed: false, mark: Math.min(state.mark, progress) };
}

/** The release, at `progress` with `velocity` along the commit direction: a committed drag commits
 *  unless it has come back past the slop or its release velocity points back (projects back past the
 *  slop); an uncommitted one commits only when the release itself passes (a flick, from anywhere),
 *  and confirms on that frame. */
export function releaseCommit(state: DragCommit, progress: number, velocity: number, passes: boolean, threshold: number): DragCommit {
  'worklet';
  const next = stepCommit(state, progress, passes, threshold);
  if (next.armed) return projectRelease(0, velocity) < -TURN_BACK ? { armed: false, mark: progress } : next;
  return { armed: passes, mark: progress };
}

/** Where a drag that started at `start` and has moved `translation` past the slop puts a surface
 *  that rests at 0: 1:1 downward, rubber-banding above 0. */
export function dragPosition(start: number, translation: number, dimension: number): number {
  'worklet';
  const raw = start + translation;
  return raw >= 0 ? raw : -rubberBand(-raw, dimension);
}

/** The scrim's opacity under a card `y` below its open position, `height` tall: it follows the card,
 *  so a drag fades it with the finger, the Reduce Motion cross-fade `fade`, and how far the sheet has
 *  grown out of its anchor, `grown`. */
function scrimOpacity(y: number, height: number, fade: number, grown: number): number {
  'worklet';
  const shown = height > 0 ? 1 - Math.min(1, Math.max(0, y / height)) : 1;
  return shown * fade * Math.min(1, Math.max(0, grown));
}

// ── Growing out of a place (M6, M5) ───────────────────────────────────────────

/** How far along the way from the place to the card (0 → 1) the plate is whole: it fades in over
 *  the first stretch and out over the last, so its corners never show beside the place's own shape. */
export const PLATE_WHOLE = 0.1;
/** The place's face has faded out by this far along. */
export const FACE_GONE = 0.4;
/** A page's ember has reached the place once the sheet is this far on its way back into it: it leads. */
export const LEAD_SHARE = 0.6;

const clamp01 = (v: number) => {
  'worklet';
  return Math.min(1, Math.max(0, v));
};
const lerp = (a: number, b: number, p: number) => {
  'worklet';
  return a + (b - a) * p;
};

/** Whether the plate, `k` of the way from the place to the card, covers the card. It is drawn
 *  between the place's rect and the card's, and a place is never as wide as the window, so it does
 *  only once it has reached the card's: the first frame the spring gets there. */
function plateCovers(k: number): boolean {
  'worklet';
  return k >= 1;
}

/** Where `place` is drawn in the sheet's frame (`placeIn`), or `null` from the frame the exit ended
 *  on (`ended`): the window is going, and nothing in it is drawn or measured again. A place whose view
 *  has left the tree is never measured (`usePlace`), however the window goes: also when the overlay's
 *  ceiling takes it down mid-exit, which no `ended` precedes. */
function placeInSheet(ended: SharedValue<boolean>, frame: PlaceRef, place: PlaceRef) {
  'worklet';
  return ended.value ? null : placeIn(frame, place);
}

/** Where the page's ember (`from`) and the anchor's ember place (`to`) are, or `null` when either
 *  cannot be measured: then the page's ember stays its own and fades with the card. */
function leadPlaces(ended: SharedValue<boolean>, frame: PlaceRef, source: PlaceRef, target: PlaceRef) {
  'worklet';
  const from = placeInSheet(ended, frame, source);
  const to = placeInSheet(ended, frame, target);
  return from === null || to === null ? null : { from, to };
}

/** The ember a page hands the sheet to lead with: where it is drawn, its light, and how to draw it. */
interface Lead {
  readonly ref: PlaceRef;
  readonly light: EmberLightRef;
  readonly draw: (from: EmberLight | null) => React.ReactNode;
}

/** The ember the page shown leads with, if it has one. */
type LeadStore = { current: Lead | null };

/** What a page in an anchored sheet reads: how far the sheet has grown, where its frame and the
 *  anchor's ember are, and where its own ember goes. */
interface SheetMorph {
  readonly grown: SharedValue<number>;
  /** How much of the card shows (0 → 1), never while the plate does not cover it. */
  readonly shown: SharedValue<number>;
  /** The exit has ended (`placeInSheet`). */
  readonly ended: SharedValue<boolean>;
  readonly anchored: boolean;
  readonly frame: PlaceRef;
  readonly target: PlaceRef | null;
  readonly lead: LeadStore;
}
const SheetMorphContext = createContext<SheetMorph | null>(null);

/**
 * The caller's ember leads the sheet into its anchor's ember place as it shrinks into it (M5, "ember
 * first") and back out as it grows from it. `ref` is the view the ember is drawn in, `light` reads its
 * light, `draw(from)` draws it at that view's size setting out in the light `from`. Put the returned
 * style on the ember: it hides it on exactly the frames the sheet draws it. Nothing outside an
 * anchored sheet.
 */
export function useSheetLead(ref: PlaceRef, light: EmberLightRef, draw: (from: EmberLight | null) => React.ReactNode) {
  const morph = useContext(SheetMorphContext);
  const store = morph?.lead ?? null;
  // Every render, so the ember the sheet draws follows the page's light inputs.
  useLayoutEffect(() => {
    if (store !== null) store.current = { ref, light, draw };
  });
  useEffect(
    () => () => {
      if (store !== null) store.current = null;
    },
    [store],
  );
  const still = useSharedValue(1);
  const going = useSharedValue(false);
  const grown = morph?.grown ?? still;
  const shown = morph?.shown ?? still;
  const ended = morph?.ended ?? going;
  const on = morph?.anchored === true && morph.target !== null;
  const frame = morph?.frame ?? ref;
  const target = morph?.target ?? ref;
  return useAnimatedStyle(() => {
    const whole = shown.value >= 1;
    const away = grown.value < 1 || !whole;
    return { opacity: on && away && leadPlaces(ended, frame, ref, target) !== null ? 0 : 1 };
  });
}

// ── Sheet ─────────────────────────────────────────────────────────────────────

export type SheetDetent = 'fit' | 'large';

/** The share of the window a sheet may take: `fit` grows to it, `large` is it. */
export const SHEET_MAX_HEIGHT = '92%';

export const SHEET_GRABBER = { width: 36, height: 5, top: 6 } as const;
/** The title sits this far under the grabber. */
const TITLE_GAP = SPACE[3];

export interface SheetProps {
  visible: boolean;
  /** Called by the scrim, the close control, Android back, the screen reader's escape and a drag
   *  past the commit point; it must set `visible` false. */
  onClose: () => void;
  /** Once per showing, when nothing of the sheet is left on screen. Not called for a sheet unmounted
   *  while it is up. */
  onClosed?: () => void;
  /** The `title2` title under the grabber, where screen-reader focus lands on open. */
  title?: string;
  /** `fit` (default) or `large`. */
  detent?: SheetDetent;
  /** Default `COPY.sheetClose`. */
  closeLabel?: string;
  /** The place behind it (`useSheetAnchor`) it grows out of as it opens and shrinks back into as it
   *  closes; it rises from the bottom edge as any sheet when that place is not on the screen. */
  anchor?: string;
  children: React.ReactNode;
}

/** What Android back does on the sheet's current page, when it is not "close", and the sheet's say
 *  over whether its header shows a back control for it. */
interface SheetBack {
  readonly slot: React.MutableRefObject<(() => void) | null>;
  readonly showControl: (shown: boolean) => void;
}
const SheetBackContext = createContext<SheetBack | null>(null);

/** The sheet is leaving: its owner closed it, by whatever route. */
const SheetLeavingContext = createContext(false);

/** Whether the sheet the caller is in is leaving (any close: the control, the scrim, a drag, Android
 *  back), so a page can end a moment it is playing rather than leave on a frame of it. */
export function useSheetLeaving(): boolean {
  return useContext(SheetLeavingContext);
}

/** The caller's page is leaving the sheet under the page that replaced it (`TravelPage`): its step
 *  back is no longer the sheet's. */
const PageLeavingContext = createContext(false);

/** Wraps a page that is leaving the sheet under its successor: from then on the page's
 *  `useSheetBack` no longer takes Android back or draws the back control. */
export function SheetPageLeaving({ leaving, children }: Readonly<{ leaving: boolean; children: React.ReactNode }>) {
  return <PageLeavingContext.Provider value={leaving}>{children}</PageLeavingContext.Provider>;
}

export interface SheetBackOptions {
  /** Also draws the back control in the sheet's header row, beside the close control, for as long as
   *  the page is up: the page's visible way back, taking the same step. */
  readonly control?: boolean;
}

/**
 * Takes Android back (and hardware Escape) on the page that calls it, in place of closing the sheet:
 * a page that steps back before it closes — Plan returning to Describe, a row edit cancelling —
 * passes the step here. A `Modal` consumes the press, so `BackHandler` never sees it while a sheet is
 * up. The close control, the scrim and a drag still call `onClose`. Outside a sheet, or once the
 * page is leaving (`SheetPageLeaving`), it does nothing.
 */
export function useSheetBack(handler: () => void, { control = false }: SheetBackOptions = {}): void {
  const back = useContext(SheetBackContext);
  const leaving = useContext(PageLeavingContext);
  const latest = useRef(handler);
  latest.current = handler;
  // Before the frame the page is drawn on, so a page that starts to leave drops its control on that frame.
  useLayoutEffect(() => {
    if (back === null || leaving) return undefined;
    const { slot, showControl } = back;
    const call = () => latest.current();
    slot.current = call;
    showControl(control);
    return () => {
      if (slot.current === call) slot.current = null;
      showControl(false);
    };
  }, [back, control, leaving]);
}

/** The glyph of a control in a sheet's header at the default text size (system.md §7.1 "24 in headers"). */
const HEADER_ICON = 24;

/** An icon control in the sheet's header row. `IconButton` draws its glyph at a fixed 20 or 24; these
 *  sit beside the title and grow with it as an icon beside text does (§6), inside the 44 target the
 *  control already has. */
function HeaderIconButton({ icon, label, onPress }: Readonly<{ icon: IconName; label: string; onPress: () => void }>) {
  const t = useTokens();
  const s = styles(t);
  const press = usePressFeedback('icon', t);
  return (
    <Pressable
      onPress={onPress}
      onPressIn={press.pressIn}
      onPressOut={press.pressOut}
      hitSlop={hitSlopFor(ICON_BUTTON.size, t)}
      pressRetentionOffset={PRESS_RETENTION}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <Animated.View style={[s.headerIcon, press.style]}>
        <Icon name={icon} size={iconBesideText(t, HEADER_ICON)} color={t.colors.text} />
      </Animated.View>
    </Pressable>
  );
}

const styles = makeStyles((t) => ({
  frame: { flex: 1, justifyContent: 'flex-end' as const },
  // Fills the frame and lays the card out as the frame would; touches on its empty part reach the scrim.
  modal: { flex: 1, justifyContent: 'flex-end' as const },
  scrim: { position: 'absolute' as const, top: 0, right: 0, bottom: 0, left: 0, backgroundColor: t.colors.scrim },
  // The card paints the sheet to its edges and has no border: on Android React Native shrinks a
  // rounded view's background by 0.8 px on every side once it has any border, so a top border here
  // left a 1 px line of the scrim and shadow along the card's sides and bottom. The 1 px top
  // highlight is its own line over the card (`TopHighlight`), and the card keeps its 1 px of room for it.
  card: {
    backgroundColor: t.colors.sheet,
    borderTopLeftRadius: RADII.xl.radius,
    borderTopRightRadius: RADII.xl.radius,
    borderCurve: 'continuous' as const,
    boxShadow: t.shadows.raised,
    paddingTop: 1,
  },
  header: { paddingTop: SHEET_GRABBER.top },
  grabber: {
    alignSelf: 'center' as const,
    width: SHEET_GRABBER.width,
    height: SHEET_GRABBER.height,
    borderRadius: RADII.full.radius,
    backgroundColor: t.colors['fill-strong'],
  },
  titleRow: {
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    paddingLeft: LAYOUT.gutter,
    paddingRight: SPACE[2],
    marginTop: TITLE_GAP - SPACE[2],
  },
  // A back control sits where the close control does, so the row reads the same from both edges.
  titleRowBack: { paddingLeft: SPACE[2] },
  titleSlot: { flex: 1 },
  title: { color: t.colors.text, ...wrappingType(t, 'title2') },
  headerIcon: { width: ICON_BUTTON.size, height: ICON_BUTTON.size, alignItems: 'center' as const, justifyContent: 'center' as const },
  // Fills the card of a `large` sheet, which has a height of its own, so a page's footer sits at its
  // bottom; a `fit` sheet has none to fill and is as tall as its content, up to its cap.
  body: { flexGrow: 1, flexShrink: 1 },
}));

/** The motion state a sheet's frame reads: the card's offset from open, its height, and the fade
 *  that stands in for motion under Reduce Motion. */
interface SheetMotion {
  y: SharedValue<number>;
  height: SharedValue<number>;
  fade: SharedValue<number>;
  /** How far it has grown out of its anchor (1 when it has none). */
  grown: SharedValue<number>;
  /** How much of the card shows over the plate (1 when it has no anchor). */
  shown: SharedValue<number>;
  /** Where the growth is headed: 1 out to the card, 0 back into the place. */
  toward: SharedValue<number>;
  /** The card has been told to show (`revealCard`), and nothing has taken that back since. */
  revealed: SharedValue<boolean>;
  /** The exit has ended, as the UI thread saw it (`exitEnded`), until the next entrance. */
  ended: SharedValue<boolean>;
  /** The view a finger has the sheet by, while one does. */
  heldBy: SharedValue<SheetHandle | null>;
}

/** What a sheet is dragged by: its card's header, or, while the card is not seen yet, the plate. */
type SheetHandle = 'header' | 'plate';

// What the worklets animate with, worked out here on the JS thread: `springConfig` and `timing` are
// not worklets, a call to one from a worklet throws, and that throw ends the app. Above every worklet
// that uses one: a worklet takes the module's constants as they are where it is declared, so one
// declared further down reaches it as undefined (checks/test/repo/worklet-constants.suite.ts).
const MORPH = springConfig('morph');
const SMOOTH = springConfig('smooth');
const FLING = springConfig('fling');
const FADE_OUT = timing('fadeOut', true);
const FADE_IN = timing('fadeIn', true);

/** How a sheet moves: cross-faded under Reduce Motion, else out of and back into its anchor when it
 *  has one, else up from and down to the bottom edge. */
interface SheetMoves {
  readonly reduced: boolean;
  readonly anchored: boolean;
}

/** Shows the card, from however much of it shows; `grew` once it shows whole. */
function revealCard({ shown, revealed }: SheetMotion, grew: () => void): void {
  'worklet';
  revealed.value = true;
  shown.value = withTiming(1, FADE_IN, (finished?: boolean) => {
    'worklet';
    if (finished) scheduleOnRN(grew);
  });
}

/** The entrance: from off screen (or, `fresh` false, from wherever a close has got to). Out of an
 *  anchor, the card shows once the plate covers it (`useCardReveal`); `grew` once it has. */
function playEntrance(motion: SheetMotion, { reduced, anchored }: SheetMoves, fresh: boolean, grew: () => void): void {
  'worklet';
  const { y, height, fade, grown, shown, toward, revealed, ended } = motion;
  ended.value = false;
  if (reduced) {
    y.value = 0;
    grown.value = 1;
    shown.value = 1;
    fade.value = withTiming(1, FADE_IN);
  } else if (!fresh) {
    // Every animation of the close is taken back here, however far each has got: no frame need have
    // seen the sheet leave, so nothing that watches for one can be left to do it.
    fade.value = 1;
    y.value = withSpring(0, SMOOTH);
    grown.value = withSpring(1, MORPH);
  } else if (anchored) {
    fade.value = 1;
    y.value = 0;
    shown.value = 0;
    grown.value = 0;
    grown.value = withSpring(1, MORPH);
  } else {
    fade.value = 1;
    // A showing that last went back into a place starts again from the bottom edge.
    if (grown.value < 1) y.value = height.value;
    grown.value = 1;
    shown.value = 1;
    y.value = withSpring(0, SMOOTH);
  }
  // Last, so `useCardReveal` never reads them beside where the last showing left the rest.
  revealed.value = reduced || (fresh && !anchored);
  toward.value = 1;
  // While any of the card shows the plate has not begun to shrink (`shrinkInto`), and the fade it is
  // to shrink after must not run on.
  if (!revealed.value && (shown.value > 0 || plateCovers(grown.value) || !anchored)) revealCard(motion, grew);
}

/** Back into the place from where the sheet is: the card fades out first if any of it shows, and the
 *  plate shrinks once it has gone, setting out at `velocity` (progress per second) when nothing had
 *  to fade; `done` once it is in the place. A turn back out cancels both. */
function shrinkInto({ grown, shown, toward, revealed }: SheetMotion, velocity: number, done: (finished?: boolean) => void): void {
  'worklet';
  toward.value = 0;
  revealed.value = false;
  if (shown.value <= 0) {
    grown.value = withSpring(0, { ...SMOOTH, velocity }, done);
    return;
  }
  shown.value = withTiming(0, FADE_OUT, (finished?: boolean) => {
    'worklet';
    if (finished) grown.value = withSpring(0, SMOOTH, done);
  });
}

/** Closer than this to where it lands, a moving edge is drawn where it lands. */
const LANDED = 0.5;
/** The last step of 8-bit opacity: faded further, nothing of the sheet is drawn. */
const FADED = 1 / 255;

/** Whether a leaving sheet is drawn where its exit lands, however long its animation has still to
 *  run: faded out (Reduce Motion), every edge of the plate within `LANDED` of its place with the card
 *  gone (an anchor), or the card within `LANDED` of off-screen. */
function exitLanded({ y, height, fade, grown, shown, ended }: SheetMotion, frame: PlaceRef, place: PlaceRef | null): boolean {
  'worklet';
  if (fade.value <= FADED) return true;
  if (place === null) return y.value >= height.value - LANDED;
  if (shown.value > 0) return false;
  const k = Math.max(0, grown.value);
  if (k === 0) return true;
  const at = placeInSheet(ended, frame, place);
  // A place that cannot be measured draws no plate and no face: nothing is left to see.
  if (at === null) return true;
  const top = at.frameHeight - height.value + y.value;
  const span = Math.max(Math.abs(at.x), Math.abs(at.frameWidth - at.x - at.width), Math.abs(top - at.y), Math.abs(top + height.value - at.y - at.height));
  return k * span <= LANDED;
}

/** The exit has ended, on the UI thread: from this frame on nothing in the window is measured
 *  (`placeInSheet`), and only then does JS hear it (`settled`) and take the window down. */
function exitEnded(ended: SharedValue<boolean>, settled: () => void): void {
  'worklet';
  ended.value = true;
  scheduleOnRN(settled);
}

/** The exit of a tapped close, from where the sheet is; `settled` once it has ended. */
function playExit(motion: SheetMotion, { reduced, anchored }: SheetMoves, settled: () => void): void {
  'worklet';
  const { y, height, fade } = motion;
  const done = (finished?: boolean) => {
    'worklet';
    if (finished) exitEnded(motion.ended, settled);
  };
  if (reduced) fade.value = withTiming(0, FADE_OUT, done);
  else if (anchored) shrinkInto(motion, 0, done);
  else y.value = withSpring(height.value, SMOOTH, done);
}

/** Lets a card whose drag has lost its view, `gone`, back to its place: the finger's release never
 *  comes. A finger that holds it by another view still has it. */
function dropDrag({ y, heldBy }: SheetMotion, gone: SheetHandle): void {
  'worklet';
  if (heldBy.value !== gone) return;
  heldBy.value = null;
  y.value = withSpring(0, FLING);
}

/** Lets the card back to its place should `handle`, drawn by this component, leave the tree under the
 *  finger that drags the card by it. */
function useDropDrag(motion: SheetMotion, handle: SheetHandle): void {
  useEffect(
    () => () => {
      scheduleOnUI(dropDrag, motion, handle);
    },
    [motion, handle],
  );
}

/** On its way out, the card shows from the frame nothing is left to wait for: the plate covers it, or
 *  there is no plate to cover it (`anchored` false: the place it grew from has left the screen). */
function useCardReveal(motion: SheetMotion, anchored: boolean, grew: () => void): void {
  const { grown, toward, revealed } = motion;
  useAnimatedReaction(
    () => {
      const waiting = toward.value === 1 && !revealed.value;
      const covered = plateCovers(grown.value);
      return waiting && (covered || !anchored);
    },
    (due) => {
      // What the sheet is now, never whether it has just changed: a frame can miss a change.
      if (due) revealCard(motion, grew);
    },
  );
}

export function Sheet({ visible, onClose, onClosed, title, detent = 'fit', closeLabel = COPY.sheetClose, anchor, children }: Readonly<SheetProps>) {
  const t = useTokens();
  const { height: windowHeight } = useWindowDimensions();
  const gate = useOverlayTurn(visible, { onRefused: onClose, onGone: onClosed });
  // The window's own report that it is on screen, which Android needs before it serves a field in it.
  // A sheet already leaving asks for no keyboard, however late the report comes.
  const [presented, setPresented] = useState(false);
  const turn = useMemo(() => ({ ...gate, shown: () => { gate.shown(); setPresented(true); } }), [gate]);
  const { open, up, exited } = turn;
  useEffect(() => {
    if (!up) setPresented(false);
  }, [up]);
  const openRef = useRef(open);
  // A drag past the commit point already carries the card out; closing must not restart it.
  const closingRef = useRef(false);
  const y = useSharedValue(windowHeight);
  const height = useSharedValue(windowHeight);
  const fade = useSharedValue(t.reduceMotion ? 0 : 1);
  // How far the sheet has grown out of its anchor: 1 is the card, 0 the place.
  const grown = useSharedValue(1);
  const shown = useSharedValue(1);
  const toward = useSharedValue(1);
  const revealed = useSharedValue(true);
  const ended = useSharedValue(false);
  const heldBy = useSharedValue<SheetHandle | null>(null);
  const motion = useMemo<SheetMotion>(() => ({ y, height, fade, grown, shown, toward, revealed, ended, heldBy }), [y, height, fade, grown, shown, toward, revealed, ended, heldBy]);
  // The place a growth or shrink is under way out of or into: it stays the sheet's until that ends,
  // whatever page comes meanwhile. The sheet then draws its ember lead, measured on every frame.
  const [movingBy, setMovingBy] = useState<string | undefined>(undefined);
  const place = movingBy ?? anchor;
  const entry = useAnchorEntry(place);
  const anchored = entry !== undefined && !t.reduceMotion;
  useScrimCount(turn, () => {
    'worklet';
    return scrimOpacity(y.value, height.value, fade.value, grown.value);
  });

  const grew = useCallback(() => {
    if (openRef.current) setMovingBy(undefined);
  }, []);
  const settled = useCallback(() => {
    if (!closingRef.current && openRef.current) return;
    setMovingBy(undefined);
    closingRef.current = false;
    exited();
  }, [exited]);
  useCardReveal(motion, anchored, grew);

  // The `open` last acted on: only a change of it plays the entrance or the exit, never a change of
  // settings while the sheet shows.
  const actedOn = useRef(false);
  // The entrance has played in this showing: a sheet that is up without ever having opened has no
  // exit to wait for.
  const entered = useRef(false);
  useEffect(() => {
    openRef.current = open;
    if (!up) entered.current = false;
    if (actedOn.current === open) {
      if (up && !open && !entered.current) exited();
      return;
    }
    actedOn.current = open;
    const how = { reduced: t.reduceMotion, anchored };
    if (open) {
      const fresh = !entered.current;
      entered.current = true;
      closingRef.current = false;
      setMovingBy(anchored ? place : undefined);
      scheduleOnUI(playEntrance, motion, how, fresh, grew);
      return;
    }
    // Its fields go with it, so the keyboard leaves as it starts to, not once its window has gone.
    // Under Reduce Motion the sheet is gone in a 120 ms fade, long before the keyboard's own slide
    // ends, so the keyboard is cut away at once, with no frames, rather than left on screen alone.
    if (up && t.reduceMotion) KeyboardController.dismiss({ animated: false }).catch(() => undefined);
    else if (up) Keyboard.dismiss();
    // Off screen already (its own drag ended it, or the system refused it), or a drag is carrying it out.
    if (!up || closingRef.current) return;
    if (anchored) setMovingBy(place);
    scheduleOnUI(playExit, motion, how, settled);
  }, [open, up, t.reduceMotion, anchored, place, motion, grew, settled, exited]);

  // A close that starts while the keyboard is still on its way (asked for, not yet risen) cannot
  // take the request back: the show comes after the close began. While leaving, any keyboard that
  // sets off is cut away at once, unanimated, so none is drawn over the sheet on its way out.
  const leaving = up && !open;
  useEffect(() => {
    if (!leaving) return undefined;
    const shows = KeyboardEvents.addListener('keyboardWillShow', () => {
      KeyboardController.dismiss({ animated: false }).catch(() => undefined);
    });
    return () => shows.remove();
  }, [leaving]);

  const dragClosed = useCallback(() => {
    closingRef.current = true;
    if (anchored) setMovingBy(place);
    onClose();
  }, [onClose, anchored, place]);
  const lead = useRef<Lead | null>(null);

  const backSlot = useRef<(() => void) | null>(null);
  const [backControl, setBackControl] = useState(false);
  const back = useMemo<SheetBack>(() => ({ slot: backSlot, showControl: setBackControl }), []);
  const requestClose = () => {
    if (backSlot.current) backSlot.current();
    else onClose();
  };

  return (
    // The frame is keyed by the text size: a size changed while the sheet is up leaves every text
    // measured at the old size on iOS (rows keep their height, words are cut in half), and only text
    // that is laid out again fits the new one. The sheet's own motion and the page's state in the
    // shell survive; what the page holds in itself (a ticked box, a half-edited row) starts again.
    <OverlayModal turn={turn} onRequestClose={requestClose}>
      <SafeAreaProvider>
        <SheetBackContext.Provider value={back}>
          <OverlayShownContext.Provider value={presented && open}>
            <SheetLeavingContext.Provider value={!visible}>
              <TravelLayer>
                <SheetFrame
                  key={t.fontScale}
                  closing={!open}
                  motion={motion}
                  anchor={anchored ? entry : undefined}
                  moving={movingBy !== undefined}
                  lead={lead}
                  reduceMotion={t.reduceMotion}
                  title={title}
                  detent={detent}
                  closeLabel={closeLabel}
                  onClose={onClose}
                  onBack={backControl ? () => backSlot.current?.() : undefined}
                  onDragClosed={dragClosed}
                  onSettled={settled}
                >
                  {children}
                </SheetFrame>
              </TravelLayer>
            </SheetLeavingContext.Provider>
          </OverlayShownContext.Provider>
        </SheetBackContext.Provider>
      </SafeAreaProvider>
    </OverlayModal>
  );
}

interface SheetFrameProps {
  /** The sheet is leaving (or not yet open): neither the card nor the scrim takes a touch. */
  closing: boolean;
  motion: SheetMotion;
  /** The place it grows out of and shrinks into, under motion. */
  anchor: SheetAnchorEntry | undefined;
  /** It is growing out of its anchor or shrinking into it. */
  moving: boolean;
  lead: LeadStore;
  reduceMotion: boolean;
  title?: string;
  detent: SheetDetent;
  closeLabel: string;
  onClose: () => void;
  /** The page's step back, when it asks for a control: drawn in the header row, leading. */
  onBack?: () => void;
  onDragClosed: () => void;
  onSettled: () => void;
  children: React.ReactNode;
}

const prepareCommit = () => haptics.prepare('commit');
const playCommit = () => haptics.play('commit');

function SheetFrame({ closing, motion, anchor, moving, lead, reduceMotion, title, detent, closeLabel, onClose, onBack, onDragClosed, onSettled, children }: Readonly<SheetFrameProps>) {
  const t = useTokens();
  const s = styles(t);
  const insets = useSafeAreaInsets();
  const { y, height, fade, grown, shown } = motion;
  const anchored = anchor !== undefined;
  const frame = usePlace();
  const titleRef = useRef<TextInstance>(null);
  // The sheet's window keeps its Done bar here, on the frame, which fills the window: a drag of the
  // card leaves it on the keyboard.
  const doneBar = useDoneBar();
  const { overlap, onLayout: onFrameLayout } = useKeyboardOverlap(frame.ref, true, 0, doneBar.height);
  const safeBottom = insets.bottom;

  useEffect(() => {
    const node = titleRef.current;
    if (node) AccessibilityInfo.sendAccessibilityEvent(node, 'focus');
  }, []);

  useDropDrag(motion, 'header');
  const dragStart = useSharedValue(0);
  const slop = useSharedValue(0);
  const commit = useSharedValue<DragCommit>(startCommit(0));
  const dragBy = (handle: SheetHandle, enabled = true) => ({
    enabled,
    activeOffsetY: [-DRAG_SLOP, DRAG_SLOP] as [number, number],
    onBegin: () => {
      'worklet';
      scheduleOnRN(prepareCommit);
    },
    onActivate: (e) => {
      'worklet';
      motion.heldBy.value = handle;
      dragStart.value = y.value;
      slop.value = e.translationY;
      commit.value = startCommit(y.value);
    },
    onUpdate: (e) => {
      'worklet';
      y.value = dragPosition(dragStart.value, e.translationY - slop.value, height.value);
      const next = stepCommit(commit.value, y.value, releaseCommits(y.value, e.velocityY, height.value), height.value / 2);
      if (next.armed && !commit.value.armed) scheduleOnRN(playCommit);
      commit.value = next;
    },
    onDeactivate: (e) => {
      'worklet';
      motion.heldBy.value = null;
      const done = (finished?: boolean) => {
        'worklet';
        if (finished) exitEnded(motion.ended, onSettled);
      };
      // A drag the system took away (cancelled, failed) never commits, whatever it had felt.
      const released = e.canceled
        ? startCommit(y.value)
        : releaseCommit(commit.value, y.value, e.velocityY, releaseCommits(y.value, e.velocityY, height.value), height.value / 2);
      if (released.armed && !commit.value.armed) scheduleOnRN(playCommit);
      commit.value = released;
      if (released.armed) {
        scheduleOnRN(onDragClosed);
        if (reduceMotion) fade.value = withTiming(0, FADE_OUT, done);
        // Back into its place, on `smooth` as any close of a morph, carrying the release's speed.
        else if (anchored) shrinkInto(motion, height.value > 0 ? -e.velocityY / height.value : 0, done);
        else y.value = withSpring(height.value, { ...FLING, velocity: e.velocityY }, done);
      } else if (reduceMotion) {
        y.value = withTiming(0, FADE_IN);
      } else {
        y.value = withSpring(0, { ...FLING, velocity: e.velocityY });
      }
    },
  }) satisfies Parameters<typeof usePanGesture>[0];
  const drag = usePanGesture(dragBy('header'));
  // The exit ends on the frame it is seen to end. Reanimated 4.6 ends a spring once its energy is
  // down to 6e-9 of where it set out: ~790 ms for `smooth`, where the card is within half a point of
  // off-screen by ~420 ms. Until the exit ends the `Modal` is presented and takes every touch, so a
  // tap on Home in between would land on nothing. The animation's own end stays the fallback.
  const place = anchor?.ref ?? null;
  useAnimatedReaction(
    () => closing && exitLanded(motion, frame, place),
    (landed, before) => {
      if (landed && before !== true) exitEnded(motion.ended, onSettled);
    },
  );
  // While it grows out of its place the card is not seen yet, and a view that is not seen takes no
  // touch, so the plate, the shape that is seen, takes the same drag.
  const plateDrag = usePanGesture(dragBy('plate', !closing));

  const cardMotion = useAnimatedStyle(() => ({
    transform: [{ translateY: y.value }],
    opacity: fade.value * shown.value,
    paddingBottom: sheetBottomPadding(overlap.value, safeBottom),
  }));
  const scrimMotion = useAnimatedStyle(() => ({ opacity: scrimOpacity(y.value, height.value, fade.value, grown.value) }));
  const morph = useMemo<SheetMorph>(() => ({ grown, shown, ended: motion.ended, anchored, frame, target: anchor?.ember ?? null, lead }), [grown, shown, motion.ended, anchored, frame, anchor?.ember, lead]);
  const onCardLayout = (event: LayoutChangeEvent) => {
    height.value = event.nativeEvent.layout.height;
  };

  // A sheet that has started to leave takes no touch, from the commit that closes it on: a tap meant
  // for what is under it would otherwise land on a row still sliding out. It does not reach what is
  // under it either: the presented `Modal` takes every touch until the exit lands (above).
  return (
    <View ref={frame.attach} collapsable={false} onLayout={onFrameLayout} style={s.frame} pointerEvents={closing ? 'box-none' : 'auto'}>
      <Animated.View style={[s.scrim, scrimMotion]} pointerEvents={closing ? 'none' : 'box-none'}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessible={false} accessibilityRole="none" importantForAccessibility="no" />
      </Animated.View>
      {anchor ? <AnchorMorph anchor={anchor} frame={frame} motion={motion} closing={closing} drag={plateDrag} /> : null}
      {/* Modal to screen readers: the card, and the Done bar on the keyboard, which they reach too. */}
      <View collapsable={false} pointerEvents="box-none" style={s.modal} accessibilityViewIsModal onAccessibilityEscape={onClose}>
        <Animated.View
          onLayout={onCardLayout}
          pointerEvents={closing ? 'none' : 'auto'}
          style={[s.card, detent === 'large' ? { height: SHEET_MAX_HEIGHT } : { maxHeight: SHEET_MAX_HEIGHT }, cardMotion]}
        >
          <TopHighlight radius={RADII.xl.radius} continuous corners="top" />
          <GestureDetector gesture={drag}>
            <View style={s.header}>
              <View style={s.grabber} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" />
              <View style={[s.titleRow, onBack ? s.titleRowBack : null]}>
                {onBack ? <HeaderIconButton icon={t.platform === 'ios' ? 'chevron-left' : 'arrow-left'} label={COPY.backLabel} onPress={onBack} /> : null}
                <View style={s.titleSlot}>
                  {title ? (
                    <RNText ref={titleRef} style={s.title} accessibilityRole="header" maxFontSizeMultiplier={MAX_FONT_SCALE}>
                      {title}
                    </RNText>
                  ) : null}
                </View>
                <HeaderIconButton icon="x" label={closeLabel} onPress={onClose} />
              </View>
            </View>
          </GestureDetector>
          <View style={s.body}>
            <DoneBarContext.Provider value={doneBar}>
              <SheetMorphContext.Provider value={morph}>{children}</SheetMorphContext.Provider>
            </DoneBarContext.Provider>
          </View>
        </Animated.View>
        {doneBar.height > 0 ? <DoneBar /> : null}
      </View>
      {anchor && moving ? <LeadEmber lead={lead} frame={frame} target={anchor.ember} grown={grown} shown={shown} ended={motion.ended} /> : null}
    </View>
  );
}

/** The plate growing between the anchor and the card, and the anchor's face, still, over it. The plate
 *  takes the sheet's drag while it is the shape seen; the face takes a tap while the sheet shrinks
 *  into it: the place's own tap, which reopens it. Each moving
 *  part is its own memoised view, so a render of the sheet or of Home never recomputes a style
 *  mid-way off the UI thread, where nothing can be measured. */
function AnchorMorph({ anchor, frame, motion, closing, drag }: Readonly<{ anchor: SheetAnchorEntry; frame: PlaceRef; motion: SheetMotion; closing: boolean; drag: ReturnType<typeof usePanGesture> }>) {
  const t = useTokens();
  useDropDrag(motion, 'plate');
  const { ref, look, size } = anchor;
  return (
    <>
      <GestureDetector gesture={drag}>
        <Plate frame={frame} place={ref} radius={look.radius} y={motion.y} height={motion.height} grown={motion.grown} shown={motion.shown} ended={motion.ended} color={t.colors.sheet} shadow={t.shadows.raised} />
      </GestureDetector>
      <Face frame={frame} place={ref} grown={motion.grown} ended={motion.ended} width={size.width} height={size.height} closing={closing} onPress={look.onPress}>
        {look.face}
      </Face>
    </>
  );
}

interface PlateProps {
  frame: PlaceRef;
  place: PlaceRef;
  radius: number;
  y: SharedValue<number>;
  height: SharedValue<number>;
  grown: SharedValue<number>;
  shown: SharedValue<number>;
  ended: SharedValue<boolean>;
  color: string;
  shadow: string;
}

/** The one leaf view whose width, height and corners move (§4.3 rule 4): from the place's measured
 *  rect and radius to the card's, the card's top corners and square bottom. It stays on the card's
 *  rect, under it, until the card shows whole. */
const Plate = React.memo(function PlateView({ frame, place, radius, y, height, grown, shown, ended, color, shadow }: Readonly<PlateProps>) {
  const style = useAnimatedStyle(() => {
    const k = Math.min(1, grown.value);
    // An open card hides the plate: settled there, a drag moves it without measuring anything.
    if (k >= 1 && shown.value >= 1) return { opacity: 0, width: 0, height: 0 };
    const at = placeInSheet(ended, frame, place);
    if (at === null) return { opacity: 0, width: 0, height: 0 };
    const r = Math.min(radius, at.height / 2, at.width / 2);
    const top = lerp(r, RADII.xl.radius, k);
    const bottom = lerp(r, 0, k);
    return {
      opacity: clamp01(k / PLATE_WHOLE),
      width: lerp(at.width, at.frameWidth, k),
      height: lerp(at.height, height.value, k),
      transform: [{ translateX: lerp(at.x, 0, k) }, { translateY: lerp(at.y, at.frameHeight - height.value + y.value, k) }],
      borderTopLeftRadius: top,
      borderTopRightRadius: top,
      borderBottomLeftRadius: bottom,
      borderBottomRightRadius: bottom,
    };
  });
  return <Animated.View style={[morphStyles.at, { backgroundColor: color, boxShadow: shadow }, style]} />;
});

interface FaceProps {
  frame: PlaceRef;
  place: PlaceRef;
  grown: SharedValue<number>;
  ended: SharedValue<boolean>;
  width: number;
  height: number;
  closing: boolean;
  onPress: (() => void) | undefined;
  children: React.ReactNode;
}

/** The place's face where the place is drawn, never moving with the plate: it fades as the sheet
 *  leaves it and comes back as the sheet returns. A press or a lift scales the place, and Android
 *  measures what is drawn, so the copy, laid out at the place's own size, is scaled uniformly from its
 *  top-left to what the place measures: it sits exactly on it. */
function Face({ frame, place, grown, ended, width, height, closing, onPress, children }: Readonly<FaceProps>) {
  const style = useAnimatedStyle(() => {
    const k = grown.value;
    if (k >= 1) return { opacity: 0 };
    const at = placeInSheet(ended, frame, place);
    if (at === null) return { opacity: 0 };
    const scale = width > 0 ? at.width / width : 1;
    return { opacity: 1 - clamp01(k / FACE_GONE), transform: [{ translateX: at.x }, { translateY: at.y }, { scale }] };
  });
  return (
    <Animated.View style={[morphStyles.at, morphStyles.fromCorner, { width, height }, style]} pointerEvents={closing ? 'auto' : 'none'}>
      <Pressable style={StyleSheet.absoluteFill} onPress={onPress} disabled={!closing || onPress === undefined} accessible={false} importantForAccessibility="no-hide-descendants">
        {children}
      </Pressable>
    </Animated.View>
  );
}

/** The page's ember on its way between its own place and the anchor's ember place, ahead of the card
 *  (`LEAD_SHARE`): drawn at its own size, scaled uniformly to the place's, setting out in the light it
 *  had. Drawn as the move starts and not again until it ends. */
const LeadEmber = React.memo(function LeadEmberView({ lead: store, frame, target, grown, shown, ended }: Readonly<{ lead: LeadStore; frame: PlaceRef; target: PlaceRef; grown: SharedValue<number>; shown: SharedValue<number>; ended: SharedValue<boolean> }>) {
  const [lead] = useState(() => store.current);
  const [node] = useState(() => lead?.draw(lead.light.current?.() ?? null) ?? null);
  const source = lead?.ref ?? target;
  const style = useAnimatedStyle(() => {
    const k = Math.min(1, grown.value);
    const whole = shown.value >= 1;
    const places = leadPlaces(ended, frame, source, target);
    if (places === null || (k >= 1 && whole)) return { opacity: 0 };
    const e = clamp01((1 - k) / LEAD_SHARE);
    const { from: a, to: b } = places;
    return {
      opacity: 1,
      transform: [
        { translateX: lerp(a.x + a.width / 2, b.x + b.width / 2, e) - a.width / 2 },
        { translateY: lerp(a.y + a.height / 2, b.y + b.height / 2, e) - a.height / 2 },
        { scale: lerp(1, b.width / a.width, e) },
      ],
    };
  });
  if (node === null) return null;
  return (
    <Animated.View style={[morphStyles.at, style]} pointerEvents="none">
      {node}
    </Animated.View>
  );
});

const morphStyles = StyleSheet.create({
  at: { position: 'absolute', top: 0, left: 0 },
  fromCorner: { transformOrigin: 'left top' },
});
