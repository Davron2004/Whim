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
 *   it is (a close mid-way turns back; a tap on the place mid-close reopens it). What moves is the card
 *   itself with its page on it, both ways (§4.3 rule 4): laid out at its place and final size, it is
 *   drawn scaled with the width of the shape between the place's rect and its own, from its top, and
 *   cut to that shape, corners and all (`shapeAt`, `Surface`, the two clips in `SheetFrame`). It fades
 *   in under the place's own face, in the place's own rect, and leaves that rect only as the face, which
 *   stays where it is, starts to fade (`IN_PLACE`), so nothing of the page is seen around a whole face;
 *   closing plays the same picture back. Every part of a frame is a function of `grown`, so a turn
 *   mid-way needs nothing of its own. A page's ember (`useSheetLead`) travels between its own place and
 *   the place's ember ahead of the card, one ember on every frame. The `Modal` stays up until the card
 *   is back in the place. Under Reduce Motion it cross-fades as any sheet does. A growth keeps the place
 *   it set out from until it ends, whatever page replaces the one it opened on, and goes on from where
 *   the place was last seen should that leave the screen meanwhile.
 * - What a frame of it costs: one commit, of one leaf's insets and corners (`Surface`: the paint and the
 *   shadow, which a transform would stretch) and of two views' transforms and corners. The move itself
 *   never lays the page out again, but the keyboard does: where it rises or falls during a move (M6),
 *   the card's bottom padding follows it, and the page is laid out on each of those frames.
 * - A sheet that is up and wanted always comes to rest with its card whole at its place, whatever
 *   page, anchor, close, drag or setting changes on the way: every move is one step on the UI thread
 *   (`playEntrance`, `playExit`).
 */

import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Keyboard, Pressable, StyleSheet, Text as RNText, useWindowDimensions, View } from 'react-native';
import type { LayoutChangeEvent, StyleProp, TextInstance, ViewStyle } from 'react-native';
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
import { measured, placeIn, useAnchorEntry, usePlace, type PlaceRef, type SheetAnchorEntry } from './SheetAnchor';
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

// ── Growing out of a place (M6, M5) ───────────────────────────────────────────

/** Up to here along the way from the place to the card (0 → 1) the sheet is in the place: its shape is the
 *  place's own rect, under the place's whole face, and its card fades in and out there, unseen. */
export const IN_PLACE = 0.05;
/** From `IN_PLACE` to here the page fades in on the card's paint, and the shape's bottom edge is the place's
 *  own (while a drag has not left the card lower than that), so no lines of the page stand cut off along the
 *  edges of a face that is mostly there. */
export const PAGE_WHOLE = 0.15;
/** From `IN_PLACE` to here the face fades as the shape sets out from the place, and from here on the shape
 *  keeps up with the way. */
export const FACE_GONE = 0.3;
/** A page's ember has reached the place once the sheet is this share of its way back into it: it leads. */
export const LEAD_SHARE = 0.6;

const clamp01 = (v: number) => {
  'worklet';
  return Math.min(1, Math.max(0, v));
};
const lerp = (a: number, b: number, p: number) => {
  'worklet';
  return a + (b - a) * p;
};
/** The centre nearest `c` that keeps something `size` long between `start` and `end` (their middle, when
 *  it does not fit). */
const within = (c: number, size: number, start: number, end: number) => {
  'worklet';
  return end - start <= size ? (start + end) / 2 : Math.min(end - size / 2, Math.max(start + size / 2, c));
};

/** How far an edge of the shape is from the place's (0) to the card's (1), `k` of the way, for one that
 *  rests on the place's up to `rest`: eased from there up to `k` and its pace at `FACE_GONE`. A spring
 *  spends its longest stretch on its last twentieth: edges that went by `k` itself stood around the place,
 *  under a face already whole, for all of it. */
const edgeAt = (k: number, rest: number) => {
  'worklet';
  if (k >= FACE_GONE) return k;
  const span = FACE_GONE - rest;
  const s = clamp01((k - rest) / span);
  return s * s * (3 * FACE_GONE - span - s * (2 * FACE_GONE - span));
};

/** How much of a card whose place was never measured shows, `k` of the way: it fades in and out where it
 *  rests, over the half of the way next to it. */
const unplacedOpacity = (k: number) => {
  'worklet';
  return clamp01(2 * k - 1);
};

/** A place, as last measured from the top-left of the card at rest, and the card's size (`placeIn`). */
type Placed = NonNullable<ReturnType<typeof placeIn>>;

/** Where `place` is drawn, from the card at rest (`stand`); `null` when either cannot be measured, or
 *  the card is not laid out yet. */
function placeFrom(stand: PlaceRef, place: PlaceRef | null): Placed | null {
  'worklet';
  const at = place === null ? null : placeIn(stand, place);
  return at === null || at.frameWidth === 0 || at.frameHeight === 0 ? null : at;
}

/** The sheet as drawn on one frame, from the card at rest: the rect it fills (its `top` without the
 *  drag, which is `dy`), its corners, how much of it shows and how much of its page shows on it (`page`),
 *  and the card in it: its scale, and how much of its bottom, at its own size, the rect cuts off (`crop`, 0
 *  or less). `k` is how far it has grown; the rect, and the drag with it, go by `edgeAt`. */
interface SheetShape {
  readonly k: number;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly dy: number;
  readonly topRadius: number;
  readonly bottomRadius: number;
  readonly opacity: number;
  readonly page: number;
  readonly scale: number;
  readonly crop: number;
}

/** The sheet's shape now: the card at its place, `y` down; or, growing out of a place of corner radius
 *  `radius`, between the two. A place that was never measured gives no shape to grow from: the card
 *  then fades in and out at its place (`unplacedOpacity`). Nothing once the exit has ended: the window
 *  is going. */
function shapeAt({ y, fade, grown, place, ended }: SheetMotion, radius: number): SheetShape {
  'worklet';
  const k = clamp01(grown.value);
  const at = place.value;
  const whole = { k, left: 0, top: 0, right: 0, bottom: 0, dy: y.value, topRadius: RADII.xl.radius, bottomRadius: 0, page: 1, scale: 1, crop: 0 };
  if (ended.value) return { ...whole, opacity: 0 };
  if (k >= 1) return { ...whole, opacity: fade.value };
  if (at === null) return { ...whole, opacity: fade.value * unplacedOpacity(k) };
  const r = Math.min(radius, at.height / 2, at.width / 2);
  const way = edgeAt(k, IN_PLACE);
  const low = edgeAt(k, PAGE_WHOLE);
  const width = lerp(at.width, at.frameWidth, way);
  const left = lerp(at.x, 0, way);
  const top = lerp(at.y, 0, way);
  const dy = y.value * way;
  const height = Math.max(at.height, lerp(at.y + at.height, at.frameHeight + y.value, low) - dy - top);
  const scale = width / at.frameWidth;
  return {
    k,
    left,
    top,
    right: at.frameWidth - left - width,
    bottom: at.frameHeight - top - height,
    dy,
    topRadius: lerp(r, RADII.xl.radius, way),
    bottomRadius: lerp(r, 0, way),
    opacity: fade.value * clamp01(k / IN_PLACE),
    page: clamp01((k - IN_PLACE) / (PAGE_WHOLE - IN_PLACE)),
    scale,
    crop: Math.min(0, height / scale - at.frameHeight),
  };
}

/** The scrim's opacity under a card `y` below its open position, `height` tall: it follows the card,
 *  so a drag fades it with the finger, the Reduce Motion cross-fade `fade`, and how far the sheet has
 *  grown out of its anchor, `grown`; with no place to grow from, the card's own fade, so the two are
 *  gone together when the window goes (`exitLanded`). */
function scrimOpacity({ y, height, fade, scrimLeft, grown, place }: SheetMotion): number {
  'worklet';
  const shown = height.value > 0 ? 1 - clamp01(y.value / height.value) : 1;
  const k = clamp01(grown.value);
  return shown * fade.value * scrimLeft.value * (place.value === null ? unplacedOpacity(k) : k);
}

/** Where the page's ember is laid out on the card at rest (`from`), and where the anchor's ember place
 *  is drawn (`to`), both from the card at rest, or `null` when either cannot be measured: then the
 *  page's ember stays its own, on the card. The card is drawn scaled on its way, and `measure` sees it
 *  so: its own measured width says by how much. */
function leadPlaces({ stand, card, ended }: SheetMotion, source: PlaceRef, target: PlaceRef) {
  'worklet';
  if (ended.value) return null;
  const to = placeFrom(stand, target);
  const drawn = measured(card);
  const from = measured(source);
  if (to === null || drawn === null || from === null || drawn.width === 0) return null;
  const scale = drawn.width / to.frameWidth;
  return { from: { x: (from.pageX - drawn.pageX) / scale, y: (from.pageY - drawn.pageY) / scale, width: from.width / scale, height: from.height / scale }, to };
}

/** The ember a page hands the sheet to lead with: where it is drawn, its light, and how to draw it. */
interface Lead {
  readonly ref: PlaceRef;
  readonly light: EmberLightRef;
  readonly draw: (from: EmberLight | null) => React.ReactNode;
}

/** The ember the page shown leads with, if it has one. */
type LeadStore = { current: Lead | null };

/** What a page in an anchored sheet reads: the sheet's motion, where the anchor's ember is, and where
 *  its own ember goes. */
interface SheetMorph {
  readonly motion: SheetMotion;
  readonly target: PlaceRef | null;
  readonly lead: LeadStore;
}
const SheetMorphContext = createContext<SheetMorph | null>(null);

/** From now on the sheet draws the page's ember: on the way out from the place's, on the way back from
 *  where the page draws it, however far the card has come by the time React has drawn this. */
function takeLead({ grown, leadFrom }: SheetMotion, closing: boolean): void {
  'worklet';
  leadFrom.value = closing ? clamp01(grown.value) : 1;
}
function endLead({ leadFrom }: SheetMotion): void {
  'worklet';
  leadFrom.value = null;
}

/** The caller's page is leaving the sheet under the page that replaced it (`TravelPage`): its step
 *  back and its ember are no longer the sheet's. */
const PageLeavingContext = createContext(false);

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
  const motion = morph?.motion ?? null;
  const target = morph?.target ?? null;
  // A page replaced on the way hands its ember to the page that replaced it, which draws it from then on.
  const replaced = useContext(PageLeavingContext);
  useLayoutEffect(() => {
    if (replaced && motion !== null) scheduleOnUI(endLead, motion);
  }, [replaced, motion]);
  return useAnimatedStyle(() => {
    if (motion === null || target === null) return { opacity: 1 };
    const led = motion.leadFrom.value !== null && motion.grown.value < 1;
    return { opacity: led && leadPlaces(motion, ref, target) !== null ? 0 : 1 };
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
  /** What the sheet covers leaves together with it, over something that dims by itself (an app going
   *  back into its tile on Home, M3): the scrim then goes first, on `color`, rather than with the card,
   *  so nothing is dimmed twice and the app is seen in its own colours against Home. */
  scrimFirst?: boolean;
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
  // The sheet's paint and shadow, in the shape it is drawn in. It has no border: on Android React Native
  // shrinks a rounded view's background by 0.8 px on every side once it has any border, so a top border
  // here left a 1 px line of the scrim and shadow along the card's sides and bottom. The 1 px top
  // highlight is its own line over the card (`TopHighlight`), and the card keeps its 1 px of room for it.
  surface: {
    position: 'absolute' as const,
    backgroundColor: t.colors.sheet,
    borderCurve: 'continuous' as const,
    boxShadow: t.shadows.raised,
  },
  // Two clips the card's own size make the shape: the outer one's bottom edge and corners are the
  // shape's, the card's top edge and corners are. Neither changes size as the sheet moves, so the move
  // never lays the page between them out again. At rest both are square: the card keeps clear of its
  // corners by itself.
  cut: { flexGrow: 1, flexShrink: 1, overflow: 'hidden' as const, borderCurve: 'continuous' as const, transformOrigin: 'left top' as const },
  card: { flexGrow: 1, flexShrink: 1, overflow: 'hidden' as const, borderCurve: 'continuous' as const, paddingTop: 1 },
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
  /** What is left of the scrim beside the card's own way: 1, or on its way to 0 (`scrimFirst`). */
  scrimLeft: SharedValue<number>;
  /** How far it has grown out of its anchor (1 when it has none). */
  grown: SharedValue<number>;
  /** Where that place is drawn, as last measured on the way; `null` before it has been. */
  place: SharedValue<Placed | null>;
  /** How far the sheet had grown when it took over the page's ember (`LeadEmber`); `null` while the
   *  page draws its own. */
  leadFrom: SharedValue<number | null>;
  /** The exit has ended, as the UI thread saw it (`exitEnded`), until the next entrance. */
  ended: SharedValue<boolean>;
  /** A finger has the sheet by its header. */
  held: SharedValue<boolean>;
  /** The card's place at rest: the view it is laid out in, which never moves. */
  stand: PlaceRef;
  /** The card, as drawn. */
  card: PlaceRef;
}

// What the worklets animate with, worked out here on the JS thread: `springConfig` and `timing` are
// not worklets, a call to one from a worklet throws, and that throw ends the app. Above every worklet
// that uses one: a worklet takes the module's constants as they are where it is declared, so one
// declared further down reaches it as undefined (checks/test/repo/worklet-constants.suite.ts).
const MORPH = springConfig('morph');
const SMOOTH = springConfig('smooth');
const FLING = springConfig('fling');
const FADE_OUT = timing('fadeOut', true);
const FADE_IN = timing('fadeIn', true);
const UNDIM = timing('color', true);

/** How a sheet moves: cross-faded under Reduce Motion, else out of and back into its anchor when it
 *  has one, else up from and down to the bottom edge. */
interface SheetMoves {
  readonly reduced: boolean;
  readonly anchored: boolean;
  /** The anchor's view, while it is on the screen. */
  readonly from: PlaceRef | null;
}

/** The entrance: from off screen (or, `fresh` false, from wherever a close has got to). `grew` once it
 *  has grown out of its anchor. */
function playEntrance({ y, height, fade, scrimLeft, grown, place, ended, stand }: SheetMotion, { reduced, anchored, from }: SheetMoves, fresh: boolean, grew: () => void): void {
  'worklet';
  const done = (finished?: boolean) => {
    'worklet';
    if (finished) scheduleOnRN(grew);
  };
  ended.value = false;
  scrimLeft.value = fresh ? 1 : withTiming(1, FADE_IN);
  if (reduced) {
    y.value = 0;
    grown.value = 1;
    fade.value = withTiming(1, FADE_IN);
    return;
  }
  fade.value = 1;
  if (!fresh) {
    y.value = withSpring(0, SMOOTH);
    grown.value = withSpring(1, MORPH, done);
  } else if (anchored) {
    y.value = 0;
    place.value = placeFrom(stand, from);
    grown.value = 0;
    grown.value = withSpring(1, MORPH, done);
  } else {
    // A showing that last went back into a place starts again from the bottom edge.
    if (grown.value < 1) y.value = height.value;
    grown.value = 1;
    y.value = withSpring(0, SMOOTH);
  }
}

/** Back into the place from where the sheet is, setting out at `velocity` (progress per second); `done`
 *  once it is in the place. A turn back out cancels it. */
function shrinkInto({ grown, place, stand }: SheetMotion, from: PlaceRef | null, velocity: number, done: (finished?: boolean) => void): void {
  'worklet';
  // From rest it goes to where the place is now, which may be another than it came out of.
  if (grown.value >= 1) place.value = placeFrom(stand, from);
  grown.value = withSpring(0, { ...SMOOTH, velocity }, done);
}

/** Closer than this to where it lands, a moving edge is drawn where it lands. */
const LANDED = 0.5;
/** The last step of 8-bit opacity: faded further, nothing of the sheet is drawn. */
const FADED = 1 / 255;
/** The sheet is in its place and its card, under the face, is down to this: what is left of its shadow and
 *  of the scrim is less than a step of 8-bit colour. */
const SUNK = 0.02;

/** Whether a leaving sheet is drawn where its exit lands, however long its animation has still to
 *  run: faded out (Reduce Motion, or a place that was never measured), within `LANDED` of off-screen,
 *  or in its place (an anchor) with nothing left to see around the face (`SUNK`). */
function exitLanded({ y, height, fade, grown, place }: SheetMotion): boolean {
  'worklet';
  if (fade.value <= FADED || y.value >= height.value - LANDED) return true;
  if (grown.value >= 1) return false;
  return place.value === null ? unplacedOpacity(grown.value) <= 0 : grown.value <= IN_PLACE * SUNK;
}

/** A global of both runtimes that React Native's types leave out. */
declare function queueMicrotask(callback: () => void): void;

/** The exit has ended, on the UI thread: from this frame on nothing in the window is measured, and only
 *  then does JS hear it (`settled`) and take the window down. Once per exit: the spring that carried it
 *  runs on past the frame it is seen to land, and its own end, heard by JS as the sheet is shown again,
 *  would take that showing down. JS hears it on the next frame, when this one has been drawn: heard on
 *  this one, React could take the page's ember out while the face under it still stood. */
function exitEnded(ended: SharedValue<boolean>, settled: () => void): void {
  'worklet';
  if (ended.value) return;
  ended.value = true;
  requestAnimationFrame(() => {
    'worklet';
    scheduleOnRN(settled);
  });
}

/** The exit of a tapped close, from where the sheet is; `settled` once it has ended. */
function playExit(motion: SheetMotion, { reduced, anchored, from }: SheetMoves, scrimFirst: boolean, settled: () => void): void {
  'worklet';
  const { y, height, fade } = motion;
  const done = (finished?: boolean) => {
    'worklet';
    if (finished) exitEnded(motion.ended, settled);
  };
  // Under Reduce Motion the whole sheet goes on `fade-out`.
  if (scrimFirst && !reduced) motion.scrimLeft.value = withTiming(0, UNDIM);
  if (reduced) fade.value = withTiming(0, FADE_OUT, done);
  else if (anchored) shrinkInto(motion, from, 0, done);
  else y.value = withSpring(height.value, SMOOTH, done);
}

/** Lets a card whose drag has lost its view back to its place: the finger's release never comes. */
function dropDrag({ y, held }: SheetMotion): void {
  'worklet';
  if (!held.value) return;
  held.value = false;
  y.value = withSpring(0, FLING);
}

export function Sheet({ visible, onClose, onClosed, title, detent = 'fit', closeLabel = COPY.sheetClose, anchor, scrimFirst = false, children }: Readonly<SheetProps>) {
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
  const scrimLeft = useSharedValue(1);
  // How far the sheet has grown out of its anchor: 1 is the card, 0 the place.
  const grown = useSharedValue(1);
  const placed = useSharedValue<Placed | null>(null);
  const leadFrom = useSharedValue<number | null>(null);
  const ended = useSharedValue(false);
  const held = useSharedValue(false);
  const stand = usePlace();
  const card = usePlace();
  const motion = useMemo<SheetMotion>(() => ({ y, height, fade, scrimLeft, grown, place: placed, leadFrom, ended, held, stand, card }), [y, height, fade, scrimLeft, grown, placed, leadFrom, ended, held, stand, card]);
  // The place a growth or shrink is under way out of or into: it stays the sheet's until that ends,
  // whatever page comes meanwhile, and the sheet draws the page's ember until then.
  const [movingBy, setMovingBy] = useState<string | undefined>(undefined);
  const place = movingBy ?? anchor;
  const entry = useAnchorEntry(place);
  const from = entry?.ref ?? null;
  // Also while it moves by a place that has left the screen, or under a setting turned on since.
  const anchored = movingBy !== undefined || (entry !== undefined && !t.reduceMotion);
  const scaleOf = useCallback(() => {
    'worklet';
    return shapeAt(motion, 0).scale;
  }, [motion]);
  useScrimCount(turn, () => {
    'worklet';
    return scrimOpacity(motion);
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
    const how = { reduced: t.reduceMotion, anchored, from };
    if (open) {
      const fresh = !entered.current;
      entered.current = true;
      closingRef.current = false;
      setMovingBy(anchored && !t.reduceMotion ? place : undefined);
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
    scheduleOnUI(playExit, motion, how, scrimFirst, settled);
  }, [open, up, t.reduceMotion, anchored, from, place, motion, scrimFirst, grew, settled, exited]);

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
              <TravelLayer scaleOf={scaleOf}>
                <SheetFrame
                  key={t.fontScale}
                  closing={!open}
                  motion={motion}
                  anchored={anchored}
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
  /** It grows out of a place and shrinks into it, rather than rising and falling. */
  anchored: boolean;
  /** That place, while it is on the screen. */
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

function SheetFrame({ closing, motion, anchored, anchor, moving, lead, reduceMotion, title, detent, closeLabel, onClose, onBack, onDragClosed, onSettled, children }: Readonly<SheetFrameProps>) {
  const t = useTokens();
  const s = styles(t);
  const insets = useSafeAreaInsets();
  const { y, height, fade, grown, stand, card } = motion;
  const place = anchor?.ref ?? null;
  // The corners it grows out of, kept should the place leave the screen on the way.
  const lastRadius = useRef(0);
  if (anchor !== undefined) lastRadius.current = anchor.look.radius;
  const radius = lastRadius.current;
  const frame = usePlace();
  const titleRef = useRef<TextInstance>(null);
  // The sheet's window keeps its Done bar here, on the frame, which fills the window: a drag of the
  // card leaves it on the keyboard.
  const doneBar = useDoneBar();
  const { overlap, keyboard, onLayout: onFrameLayout } = useKeyboardOverlap(frame.ref, true, 0, doneBar.height);
  const safeBottom = insets.bottom;

  useEffect(() => {
    const node = titleRef.current;
    if (node) AccessibilityInfo.sendAccessibilityEvent(node, 'focus');
  }, []);

  useEffect(
    () => () => {
      scheduleOnUI(dropDrag, motion);
    },
    [motion],
  );
  const dragStart = useSharedValue(0);
  const slop = useSharedValue(0);
  const commit = useSharedValue<DragCommit>(startCommit(0));
  const drag = usePanGesture({
    activeOffsetY: [-DRAG_SLOP, DRAG_SLOP] as [number, number],
    onBegin: () => {
      'worklet';
      scheduleOnRN(prepareCommit);
    },
    onActivate: (e) => {
      'worklet';
      motion.held.value = true;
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
      motion.held.value = false;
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
        else if (anchored) shrinkInto(motion, place, height.value > 0 ? -e.velocityY / height.value : 0, done);
        else y.value = withSpring(height.value, { ...FLING, velocity: e.velocityY }, done);
      } else if (reduceMotion) {
        y.value = withTiming(0, FADE_IN);
      } else {
        y.value = withSpring(0, { ...FLING, velocity: e.velocityY });
      }
    },
  });
  // The exit ends on the frame it is seen to end. Reanimated 4.6 ends a spring once its energy is
  // down to 6e-9 of where it set out: ~790 ms for `smooth`, where the card is within half a point of
  // off-screen by ~420 ms. Until the exit ends the `Modal` is presented and takes every touch, so a
  // tap on Home in between would land on nothing. The animation's own end stays the fallback.
  // Told once every style has been worked out for the frame: written while they are, those worked out
  // before this reaction would still draw the sheet and those after it not (the place's face a frame
  // longer than the ember on it).
  useAnimatedReaction(
    () => closing && exitLanded(motion),
    (landed, before) => {
      if (!landed || before === true) return;
      queueMicrotask(() => {
        'worklet';
        exitEnded(motion.ended, onSettled);
      });
    },
  );
  // The place, on every frame of the way: a press still lifting off it, or Home under it, may move it.
  useAnimatedReaction(
    () => (grown.value < 1 && !motion.ended.value ? placeFrom(stand, place) : null),
    (at) => {
      if (at !== null) motion.place.value = at;
    },
  );

  const cutMotion = useAnimatedStyle(() => {
    const { left, top, dy, scale, crop, bottomRadius, opacity } = shapeAt(motion, radius);
    return {
      opacity,
      borderBottomLeftRadius: bottomRadius / scale,
      borderBottomRightRadius: bottomRadius / scale,
      transform: [{ translateX: left }, { translateY: top + dy }, { scale }, { translateY: crop }],
    };
  });
  const cardMotion = useAnimatedStyle(() => {
    const { k, page, scale, crop, topRadius } = shapeAt(motion, radius);
    const corner = k < 1 ? topRadius / scale : 0;
    return {
      opacity: page,
      borderTopLeftRadius: corner,
      borderTopRightRadius: corner,
      transform: [{ translateY: -crop }],
      paddingBottom: sheetBottomPadding(overlap.value, safeBottom),
    };
  });
  const scrimMotion = useAnimatedStyle(() => ({ opacity: scrimOpacity(motion) }));
  const target = anchor?.ember ?? null;
  const morph = useMemo<SheetMorph>(() => ({ motion, target, lead }), [motion, target, lead]);
  const onStandLayout = (event: LayoutChangeEvent) => {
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
      {/* Modal to screen readers: the card, and the Done bar on the keyboard, which they reach too. */}
      <View collapsable={false} pointerEvents="box-none" style={s.modal} accessibilityViewIsModal onAccessibilityEscape={onClose}>
        <View ref={stand.attach} collapsable={false} onLayout={onStandLayout} pointerEvents="box-none" style={detent === 'large' ? { height: SHEET_MAX_HEIGHT } : { maxHeight: SHEET_MAX_HEIGHT }}>
          <Surface motion={motion} radius={radius} paint={s.surface} />
          <Animated.View pointerEvents={closing ? 'none' : 'auto'} style={[s.cut, cutMotion]}>
            <Animated.View ref={card.attach} style={[s.card, cardMotion]}>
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
          </Animated.View>
          {anchor ? (
            <Face motion={motion} ember={anchor.ember} width={anchor.size.width} height={anchor.size.height} closing={closing} onPress={anchor.look.onPress}>
              {anchor.look.face}
            </Face>
          ) : null}
          {anchor && moving ? <LeadEmber lead={lead} motion={motion} target={anchor.ember} closing={closing} /> : null}
        </View>
        {doneBar.height > 0 ? <DoneBar keyboard={keyboard} /> : null}
      </View>
    </View>
  );
}

/** The sheet's paint and shadow under the card: the one leaf whose insets and corners move (§4.3
 *  rule 4). At rest it fills the card's place, so it follows the card's height; under a card above its
 *  place it goes on down to the bottom edge. A memoised view of its own, as the face and the ember are, so
 *  a render of the sheet or of Home never recomputes its style mid-way off the UI thread. */
const Surface = React.memo(function SurfaceView({ motion, radius, paint }: Readonly<{ motion: SheetMotion; radius: number; paint: StyleProp<ViewStyle> }>) {
  const style = useAnimatedStyle(() => {
    const { left, top, right, bottom, dy, topRadius, bottomRadius, opacity } = shapeAt(motion, radius);
    return {
      opacity,
      left,
      top,
      right,
      // Above its place (a pull up, the overshoot as it springs back) the card leaves no gap under it: a
      // point more than the gap, or rounding to the phone's pixels leaves a hairline.
      bottom: bottom + (dy < 0 ? dy - 1 : 0),
      borderTopLeftRadius: topRadius,
      borderTopRightRadius: topRadius,
      borderBottomLeftRadius: bottomRadius,
      borderBottomRightRadius: bottomRadius,
      transform: [{ translateY: dy }],
    };
  });
  return <Animated.View pointerEvents="none" style={[paint, style]} />;
});

interface FaceProps {
  motion: SheetMotion;
  /** The place's ember place, which the face leaves empty for the sheet's ember. */
  ember: PlaceRef;
  width: number;
  height: number;
  closing: boolean;
  onPress: (() => void) | undefined;
  children: React.ReactNode;
}

/** The place's face where the place is drawn, over the card and never moving with it: it fades as the
 *  sheet leaves it and comes back as the sheet returns, and takes a tap while the sheet shrinks into it:
 *  the place's own tap, which reopens it. Screen readers skip it: it is a copy of what is behind the
 *  sheet. A press or a lift scales the place, and Android measures what is drawn, so the copy, laid out at the place's own size, is scaled uniformly from its top-left to
 *  what the place measures: it sits exactly on it. A face that leaves its ember to the sheet is drawn
 *  only while the sheet draws it, so the place is never seen without one. */
function Face({ motion, ember, width, height, closing, onPress, children }: Readonly<FaceProps>) {
  const { grown, place, leadFrom, ended } = motion;
  const style = useAnimatedStyle(() => {
    const k = grown.value;
    const at = place.value;
    if (k >= 1 || at === null || ended.value || (leadFrom.value === null && ember.on.getDirty() > 0)) return { opacity: 0 };
    const scale = width > 0 ? at.width / width : 1;
    return { opacity: clamp01((FACE_GONE - k) / (FACE_GONE - IN_PLACE)), transform: [{ translateX: at.x }, { translateY: at.y }, { scale }] };
  });
  return (
    <Animated.View style={[morphStyles.at, morphStyles.fromCorner, { width, height }, style]} pointerEvents={closing ? 'auto' : 'none'}>
      <Pressable style={StyleSheet.absoluteFill} onPress={onPress} disabled={!closing || onPress === undefined} accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {children}
      </Pressable>
    </Animated.View>
  );
}

/** The page's ember on its way between where the page draws it on the card and the anchor's ember
 *  place, ahead of the card (`LEAD_SHARE`) but never off it (a card let go low reaches the place after
 *  it would): drawn at its own size, scaled uniformly, setting out in the light it had. Drawn as the move starts and not again until it ends; the page's own is hidden from the
 *  frame this one shows (`useSheetLead`). */
const LeadEmber = React.memo(function LeadEmberView({ lead: store, motion, target, closing }: Readonly<{ lead: LeadStore; motion: SheetMotion; target: PlaceRef; closing: boolean }>) {
  const [lead] = useState(() => store.current);
  const [node] = useState(() => lead?.draw(lead.light.current?.() ?? null) ?? null);
  const source = lead?.ref ?? target;
  const led = node !== null;
  useEffect(() => {
    if (!led) return undefined;
    scheduleOnUI(takeLead, motion, closing);
    return () => {
      scheduleOnUI(endLead, motion);
    };
    // Taken over once, as the move starts: a turn mid-way keeps it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [led, motion]);
  const style = useAnimatedStyle(() => {
    const since = motion.leadFrom.value;
    const k = clamp01(motion.grown.value);
    const places = since === null || k >= 1 ? null : leadPlaces(motion, source, target);
    if (since === null || places === null) return { opacity: 0 };
    const { from, to } = places;
    const { left, top, right, bottom, dy, scale } = shapeAt(motion, 0);
    const e = since > 0 ? clamp01((since - k) / (since * LEAD_SHARE)) : 1;
    const drawnAt = lerp(scale, to.width / from.width, e);
    const x = lerp(left + (from.x + from.width / 2) * scale, to.x + to.width / 2, e);
    const y = lerp(top + dy + (from.y + from.height / 2) * scale, to.y + to.height / 2, e);
    return {
      opacity: 1,
      transform: [
        { translateX: within(x, from.width * drawnAt, left, to.frameWidth - right) - from.width / 2 },
        { translateY: within(y, from.height * drawnAt, top + dy, to.frameHeight - bottom + dy) - from.height / 2 },
        { scale: drawnAt },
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
