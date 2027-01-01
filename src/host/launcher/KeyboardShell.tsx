/**
 * KeyboardShell — the one keyboard-safe frame every launcher screen or sheet with a text field
 * renders (beta-1 D3; app-launcher "Text input keeps its field and action above the keyboard";
 * design-system-v1 task 11.3). The keyboard is tracked by `react-native-keyboard-controller`; the
 * decisions live in `keyboard-shell.ts`.
 *
 * The scrolling content, and a pinned `footer` for the primary action. On a
 * screen the frame pads its bottom by the keyboard's overlap with it, frame by frame on the UI
 * thread as the keyboard moves, so the footer rides above the keyboard on its own curve and the
 * scroll view ends above the footer; inside a sheet the host (`Sheet`) pads.
 * While a field in the scroll view is focused, any change to what the scroll view shows (the
 * keyboard arriving or changing height, the field growing) scrolls the field, or the block it
 * names, back into view, `REVEAL_MARGIN` clear of the keyboard and the footer; while the keyboard
 * rises, it does so on the UI thread in each of the keyboard's frames, in step with the padding, so
 * the field rises with the keyboard, and a drag stops it.
 * A hairline above the footer shows while content continues below. In a sheet the frame fills the
 * body it sits in, so the footer sits at the bottom of a large sheet whatever the content; a footer that has outgrown its share of the
 * window (`footerShare`: the largest text sizes) scrolls with the content instead; and content
 * scrolling under the sheet's header fades out over 16 pt, as it does at the sheet's bottom edge when
 * no footer is pinned there. A drag puts the keyboard away, a tap a control handles reaches the
 * control, and a tap on empty space anywhere in the frame puts the keyboard away.
 * On iOS a focused multiline field brings up its window's Done bar on the keyboard's top edge
 * (`useDoneBar`: a screen's frame draws it, a sheet draws its own), and every frame pads for it too.
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  Keyboard,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  findNodeHandle,
} from 'react-native';
import type {
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  ScrollViewInstance,
  ScrollViewProps,
  StyleProp,
  TextInputInstance,
  TextInputProps,
  ViewInstance,
  ViewStyle,
} from 'react-native';
import Animated, { scrollTo, useAnimatedRef, useAnimatedStyle, useEvent, useSharedValue, type SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnUI } from 'react-native-worklets';
import {
  KeyboardController,
  KeyboardEvents,
  KeyboardStickyView,
  useGenericKeyboardHandler,
  useWindowDimensions as useKeyboardWindow,
  type NativeEvent,
} from 'react-native-keyboard-controller';
import { LAYOUT, SPACE } from '../../design/tokens';
import WhimKeyboard from '../../native/NativeWhimKeyboard';
import { wrappingType } from '../ui/Text';
import { useTokens } from '../ui/tokens';
import { COPY } from './copy';
import {
  bottomFadeOpacity,
  contentBelow,
  fieldSelection,
  followOffset,
  FOOTER_SHARE,
  footerJoinsScroll,
  hiddenAtRest,
  keyboardDismissMode,
  keyboardOverlap,
  pinsFooter,
  REVEAL_MARGIN,
  revealOffset,
  riseProgress,
  sheetBottomPadding,
  showsDoneBar,
  topFadeOpacity,
  type FocusedSpans,
  type KeyboardShellHost,
  type ScrollMetrics,
  type Span,
} from './keyboard-shell';
import { EDGE_FADE_HEIGHT, EdgeGradient } from './ScrollEdgeFade';

export interface KeyboardShellProps {
  /** Pinned below the scrolling content and kept above the keyboard: the primary action and what
   *  sits with it. Leave it out on a screen with no primary action. */
  footer?: React.ReactNode;
  /** In a sheet, the most of the window the footer may take before it scrolls with the content:
   *  `FOOTER_SHARE`, or `FIELDLESS_FOOTER_SHARE` for a sheet with no field. */
  footerShare?: number;
  /** `sheet` inside a `Sheet`, which pads for the keyboard itself. */
  host?: KeyboardShellHost;
  /** The frame's own style (its background). */
  style?: StyleProp<ViewStyle>;
  contentContainerStyle?: StyleProp<ViewStyle>;
  /** The content scroll view, for a screen that scrolls it itself. */
  scrollRef?: React.Ref<ScrollViewInstance>;
  /** Called when the scrolling content changes size. */
  onContentSizeChange?: ScrollViewProps['onContentSizeChange'];
  /** Called with the content's vertical offset as it scrolls. */
  onScrollOffset?: (offset: number) => void;
  /** Content above what is in view changing height (a block collapsing once scrolled past) leaves
   *  what is in view where it is, rather than shifting it. */
  keepsVisibleContent?: boolean;
  children: React.ReactNode;
}

/** A view the shell can measure inside its scroll view: a field, or the block a field names. */
type RevealTarget = React.RefObject<ViewInstance | TextInputInstance | null>;

/** What a focused field gives its shell to keep in view: the block it names (or itself), itself, and
 *  whether the caret is on its last line when it stands `height` tall (`FocusedSpans`). */
interface FocusedField {
  readonly block: RevealTarget;
  readonly field: RevealTarget;
  readonly caretLast: (height: number) => boolean;
}

/** How a shell's fields tell it what to keep in view. */
interface RevealRegistry {
  focused: (field: FocusedField) => void;
  blurred: (field: FocusedField) => void;
}

const KeyboardShellContext = createContext<RevealRegistry | null>(null);

/** Whether the overlay a field sits in has been presented. An overlay (`Sheet`) provides it as
 *  `false` until its window reports it is shown; a field outside one is always `true`. */
export const OverlayShownContext = createContext(true);

const dismissKeyboard = () => Keyboard.dismiss();
const takesTouch = () => true;

/** The iOS keyboard toolbar's height — no space-token counterpart. */
const DONE_BAR_HEIGHT = 44;

/** Height covered from the window's bottom by a keyboard `keyboard` tall and the Done bar on its top
 *  edge (`bar`; 0 while none shows). The bar stands whole on the edge wherever that is, and comes out
 *  from below the window's bottom with the keyboard's first points, so it never shows without one. A
 *  worklet. */
function coveredBy(keyboard: number, bar: number): number {
  'worklet';
  return keyboard + Math.min(bar, Math.max(0, keyboard));
}

/** How a window's fields drive its Done bar (`useDoneBar`). */
export interface DoneBarHost {
  /** How tall the bar stands on the keyboard: `DONE_BAR_HEIGHT` while it shows, else 0. Every frame
   *  in the window pads for it on top of the keyboard. */
  readonly height: number;
  /** A field took focus; `wantsBar` when it is one the bar serves (`showsDoneBar`). */
  readonly focused: (field: object, wantsBar: boolean) => void;
  /** A field lost focus, or left the tree. */
  readonly blurred: (field: object) => void;
}

/** The Done bar of the window a field sits in: a sheet's (`Sheet`) or a screen's (`KeyboardShell`). */
export const DoneBarContext = createContext<DoneBarHost | null>(null);

/** Every mounted window's way to drop a bar it keeps for a field that has let go. */
const doneBarHosts = new Set<() => void>();

/**
 * A window's Done bar state (iOS: shown while a multiline field is focused, `showsDoneBar`). After its
 * field blurs, the bar stays until the keyboard has gone down (`keyboardDidHide`). It goes at once when
 * a field it does not serve takes focus, in this window or another, while the keyboard stays up. The
 * window renders `DoneBar` while `height` is above 0.
 */
export function useDoneBar(): DoneBarHost {
  const [shown, setShown] = useState(false);
  const owner = useRef<object | null>(null);
  const release = useCallback(() => {
    if (owner.current === null) setShown(false);
  }, []);
  useEffect(() => {
    doneBarHosts.add(release);
    const subscription = KeyboardEvents.addListener('keyboardDidHide', release);
    return () => {
      doneBarHosts.delete(release);
      subscription.remove();
    };
  }, [release]);
  const focused = useCallback((field: object, wantsBar: boolean) => {
    for (const other of doneBarHosts) if (other !== release) other();
    owner.current = field;
    setShown(wantsBar);
  }, [release]);
  const blurred = useCallback((field: object) => {
    if (owner.current !== field) return;
    owner.current = null;
    if (!KeyboardController.isVisible()) setShown(false);
  }, []);
  return useMemo<DoneBarHost>(() => ({ height: shown ? DONE_BAR_HEIGHT : 0, focused, blurred }), [shown, focused, blurred]);
}

/** A screen's window: its own Done bar state for the fields in it (a sheet keeps its own in `Sheet`). */
function ScreenDoneBar({ children }: Readonly<{ children: React.ReactNode }>) {
  const host = useDoneBar();
  return <DoneBarContext.Provider value={host}>{children}</DoneBarContext.Provider>;
}

/** Where the view `frame` holds ends, measured from the top of its root (the app's, or a Modal's),
 *  which fills its window wherever a frame pads, just as the keyboard's height is reported from that
 *  window's bottom. `measureInWindow` would not do on Android, which measures from below the status bar. */
function measureBottom(frame: React.RefObject<ViewInstance | null>, done: (bottom: number) => void): void {
  frame.current?.measure((_x, _y, _width, height, _pageX, pageY) => done(pageY + height));
}

/** Whether the keyboard has settled up, as JS last heard: since its `keyboardDidShow`, until it sets
 *  off to hide (`keyboardWillHide`). The library's `isVisible()` stays true until `keyboardDidHide`
 *  reaches JS, which is after the UI thread has already ended the hide at 0, and its `state()` keeps
 *  the last show's height: a frame mounted in between would pad for a keyboard that has gone. */
let settledUp = false;
/** Called as the keyboard settles up, once `settledUp` says so: frames that saw nothing of it. */
const settleListeners = new Set<() => void>();
KeyboardEvents.addListener('keyboardDidShow', () => {
  settledUp = true;
  for (const listener of [...settleListeners]) listener();
});
for (const gone of ['keyboardWillHide', 'keyboardDidHide'] as const) {
  KeyboardEvents.addListener(gone, () => {
    settledUp = false;
  });
}

/** The height of the keyboard as it rests up, or 0: what a frame that mounts or lays out now pads
 *  for. A keyboard still rising is 0 here, as its own frames pad for it. */
function settledKeyboardHeight(): number {
  return settledUp && KeyboardController.isVisible() ? KeyboardController.state().height : 0;
}

/** What a frame that pads for the keyboard spreads onto the view it measures, and the padding. */
export interface KeyboardOverlap {
  /** The keyboard's overlap with the frame, on the UI thread; 0 when it is down or the frame is inactive. */
  readonly overlap: SharedValue<number>;
  /** The keyboard height the overlap is figured from, active or not: what every frame that pads for
   *  this keyboard pads for, Done bar included, and a keyboard already up as the frame mounted. */
  readonly height: SharedValue<number>;
  /** How tall the keyboard stands on this frame, the Done bar left out: what the bar stands on. */
  readonly keyboard: SharedValue<number>;
  /** Spread onto the measured view, whose bottom edge must not move with the padding this feeds. */
  readonly onLayout: () => void;
  /** The overlap a keyboard `keyboardHeight` tall has with the frame; a worklet, so a keyboard frame
   *  on the UI thread can ask it too. */
  readonly overlapFor: (keyboardHeight: number) => number;
}

/**
 * The keyboard's overlap with the view `frame` holds, while `active`, following the keyboard frame
 * by frame (showing, hiding, an interactive drag, and a keyboard that changes height while up). The
 * view is measured on layout and again when the keyboard starts to show, in case an ancestor moved it.
 * `clearBelow` is how far the frame keeps clear of the window's bottom edge, when it is known: a
 * screen on the native stack sits in a `SafeAreaView`, which keeps it above the home indicator, yet
 * `measure` counts the frame from a root laid out far below the window (a pushed screen's frame
 * read 2420 in an 874-high window) and would put its bottom at the window's: the frame was then
 * padded by the home indicator's inset on top of what the keyboard covers.
 * `bar` is the height of the window's Done bar while it shows (`DoneBarHost.height`), padded for on
 * top of the keyboard.
 */
export function useKeyboardOverlap(frame: React.RefObject<ViewInstance | null>, active: boolean, clearBelow = 0, bar = 0): KeyboardOverlap {
  const overlap = useSharedValue(0);
  const height = useSharedValue(0);
  const frameBottom = useSharedValue(0);
  // The keyboard's height as the library last reported it, the Done bar left out.
  const keyboard = useSharedValue(0);
  // Whether the frame has seen the keyboard move. From then on where the keyboard is, is what it saw:
  // what JS heard may be behind (the keyboard can go down again, on the UI thread, before JS hears that it
  // came up). So what JS heard is weighed on the UI thread, after every frame that has run.
  const seen = useSharedValue(false);
  const { height: windowHeight } = useKeyboardWindow();
  const windowSize = useSharedValue(windowHeight);
  useEffect(() => {
    windowSize.value = windowHeight;
  }, [windowSize, windowHeight]);
  /** Measures where the frame ends; `place` then pads it for the keyboard as it rests. */
  const measure = useCallback((place: boolean) => {
    measureBottom(frame, (measured) => {
      const bottom = Math.min(measured, windowSize.value - clearBelow);
      frameBottom.value = bottom;
      const settled = settledKeyboardHeight();
      if (!place || !active || settled === 0) return;
      scheduleOnUI(() => {
        'worklet';
        if (seen.value && keyboard.value === 0) return;
        overlap.value = keyboardOverlap(coveredBy(settled, bar), bottom, windowSize.value);
      });
    });
  }, [active, bar, clearBelow, frame, frameBottom, keyboard, overlap, seen, windowSize]);
  const onLayout = useCallback(() => measure(true), [measure]);
  const follow = (event: NativeEvent) => {
    'worklet';
    seen.value = true;
    keyboard.value = event.height;
    height.value = coveredBy(event.height, bar);
    overlap.value = active ? keyboardOverlap(height.value, frameBottom.value, windowSize.value) : 0;
  };
  // A keyboard that changes height at once (iOS's emoji keyboard: a start with no duration, then no
  // frames before its end, which comes some frames later) pads for its new height in the start's own
  // frame. Its padded-for `height` waits for the end, so the reveal still sees where it set off from.
  const setOff = (event: NativeEvent) => {
    'worklet';
    seen.value = true;
    if (event.duration !== 0) return;
    keyboard.value = event.height;
    overlap.value = active ? keyboardOverlap(coveredBy(event.height, bar), frameBottom.value, windowSize.value) : 0;
  };
  useGenericKeyboardHandler({ onStart: setOff, onMove: follow, onInteractive: follow, onEnd: follow }, [active, bar]);
  // A keyboard already resting up as the frame mounts is padded for (`onLayout`) before any frame of
  // it; and the Done bar coming or going while the keyboard holds still (a field it serves taking over
  // from one it does not, or the reverse) moves the padding by the bar at once.
  useEffect(() => {
    const settled = settledKeyboardHeight();
    scheduleOnUI(() => {
      'worklet';
      if (settled > 0 && !seen.value) keyboard.value = settled;
      height.value = coveredBy(keyboard.value, bar);
      if (active) overlap.value = keyboardOverlap(height.value, frameBottom.value, windowSize.value);
    });
  }, [active, bar, frameBottom, height, keyboard, overlap, seen, windowSize]);
  // A frame that mounts after the show has ended on the UI thread, before JS hears `keyboardDidShow`,
  // saw none of its frames and found it not yet settled: it is padded for it as JS hears it settle.
  useEffect(() => {
    const missed = () => {
      const settled = settledKeyboardHeight();
      if (settled === 0 || height.value > 0) return;
      scheduleOnUI(() => {
        'worklet';
        if (seen.value) return;
        keyboard.value = settled;
        height.value = coveredBy(keyboard.value, bar);
      });
      measure(true);
    };
    settleListeners.add(missed);
    return () => {
      settleListeners.delete(missed);
    };
  }, [bar, height, keyboard, measure, seen]);
  useEffect(() => {
    if (!active) {
      overlap.value = 0;
      return undefined;
    }
    // Only where the frame ends: the library already reports the keyboard visible at its destination
    // here, before it has moved, and padding for that would cut the frame short a frame ahead of the
    // keyboard. The keyboard's own frames take the padding there.
    const subscription = KeyboardEvents.addListener('keyboardWillShow', () => measure(false));
    return () => subscription.remove();
  }, [active, measure, overlap]);
  const overlapFor = useCallback(
    (keyboardHeight: number) => {
      'worklet';
      return active ? keyboardOverlap(keyboardHeight, frameBottom.value, windowSize.value) : 0;
    },
    [active, frameBottom, windowSize],
  );
  return { overlap, height, keyboard, onLayout, overlapFor };
}

/**
 * The keyboard's overlap with the view `frame` holds, while `active`, as React state that changes
 * once the keyboard has settled (shown, hidden, or a new height while up); 0 when it is down or
 * `active` is false. For a frame whose padding should not follow the keyboard frame by frame (a
 * mini-app's WebView, which would lay its page out again on every frame). The view's bottom edge
 * must not move with the padding this feeds.
 */
export function useKeyboardInset(frame: React.RefObject<ViewInstance | null>, active: boolean): number {
  const [inset, setInset] = useState(0);
  const { height: windowHeight } = useKeyboardWindow();
  useEffect(() => {
    if (!active) return undefined;
    let live = true;
    const place = (keyboardHeight: number) => {
      measureBottom(frame, (bottom) => {
        if (live) setInset(keyboardOverlap(keyboardHeight, bottom, windowHeight));
      });
    };
    if (KeyboardController.isVisible()) place(KeyboardController.state().height);
    const subscriptions = [
      KeyboardEvents.addListener('keyboardDidShow', (event) => place(event.height)),
      KeyboardEvents.addListener('keyboardDidHide', () => setInset(0)),
    ];
    return () => {
      live = false;
      for (const subscription of subscriptions) subscription.remove();
    };
  }, [active, frame, windowHeight]);
  return active ? inset : 0;
}

/** Hands `node` to a ref the caller passed in, whichever kind it is. */
function assignRef<T>(ref: React.Ref<T> | undefined, node: T | null): void {
  if (typeof ref === 'function') ref(node);
  else if (ref) (ref as React.MutableRefObject<T | null>).current = node;
}

/** Where `target` sits in the view `content`; `done` is not called when it cannot be measured. */
function measureSpan(target: ViewInstance | TextInputInstance, content: ViewInstance, done: (span: Span) => void): void {
  target.measureLayout(content, (_x, top, _width, height) => done({ top, bottom: top + height }), () => {});
}

/** A keyboard setting off: whether the focused block follows it; the scroll view's height, offset
 *  and shrink (`shrinkAt`) as it set off, and the shrink it is heading to; and how far the block sat
 *  below where it is kept as it set off (`hiddenAtRest`), -1 until the block is known. */
interface Rise {
  readonly following: boolean;
  readonly viewport: number;
  readonly offset: number;
  readonly shrink: number;
  readonly end: number;
  readonly hidden: number;
}

/** What `useEvent` hands back, for a handler registered on a view by its tag: the scroll view is a
 *  plain one, so its native events reach the UI thread this way rather than through a prop. */
interface NativeEventHandler {
  readonly workletEventHandler: {
    registerForEvents: (tag: number) => void;
    unregisterFromEvents: (tag: number) => void;
  };
}

/** The scroll view's wiring: its metrics, whether content continues below, and revealing the focused
 *  block. `shrinkAt` is a worklet: how much of its height the scroll view has lost to a keyboard of a
 *  given height (on a screen, the frame's own padding; in a sheet, the card's growth). `keyboardHeight`
 *  is the height that padding is figured from now (`KeyboardOverlap.height`): a keyboard changing
 *  height starts from what is padded, not from what the library last reported. `bar` is the Done
 *  bar's height while it shows, which the keyboard takes from the scroll view with it. */
function useRevealingScroll(
  scrollRef: React.Ref<ScrollViewInstance> | undefined,
  onContentSizeChange: ScrollViewProps['onContentSizeChange'],
  onScrollOffset: ((offset: number) => void) | undefined,
  shrinkAt: (keyboardHeight: number) => number,
  keyboardHeight: SharedValue<number>,
  bar: number,
) {
  const scroll = useRef<ScrollViewInstance | null>(null);
  const scrollOnUI = useAnimatedRef<ScrollView>();
  const inner = useRef<ViewInstance>(null);
  const metrics = useRef<ScrollMetrics>({ offset: 0, viewport: 0, content: 0 });
  const focusedField = useRef<FocusedField | null>(null);
  const [below, setBelow] = useState(false);
  const topFade = useSharedValue(0);
  const bottomFade = useSharedValue(0);
  const pendingReveal = useRef<number | null>(null);
  const revealVersion = useRef(0);
  const keyboardMoving = useRef(false);
  // The UI thread's copy: the scroll view's metrics as JS last heard them (its offset as its native
  // scroll events report it), the focused block, the rise in progress, and whether the person
  // dragged the content while the keyboard rose.
  const shown = useSharedValue<ScrollMetrics>({ offset: 0, viewport: 0, content: 0 });
  const offset = useSharedValue(0);
  const block = useSharedValue<FocusedSpans | null>(null);
  const rise = useSharedValue<Rise>({ following: false, viewport: 0, offset: 0, shrink: 0, end: 0, hidden: -1 });
  const dragged = useSharedValue(false);

  const cancelReveal = useCallback(() => {
    revealVersion.current += 1;
    if (pendingReveal.current != null) cancelAnimationFrame(pendingReveal.current);
    pendingReveal.current = null;
  }, []);

  const settle = useCallback((next: Partial<ScrollMetrics>) => {
    metrics.current = { ...metrics.current, ...next };
    shown.value = metrics.current;
    setBelow(contentBelow(metrics.current));
    topFade.value = topFadeOpacity(metrics.current.offset, EDGE_FADE_HEIGHT);
    bottomFade.value = bottomFadeOpacity(metrics.current, EDGE_FADE_HEIGHT);
  }, [shown, topFade, bottomFade]);

  /** Measures the focused field and its block in the content and hands them to the UI thread; `then`
   *  gets them. */
  const place = useCallback((then?: (spans: FocusedSpans) => void) => {
    const focused = focusedField.current;
    const content = inner.current;
    const blockView = focused?.block.current;
    const fieldView = focused?.field.current;
    if (!focused || !content || !blockView || !fieldView) return;
    measureSpan(blockView, content, (blockSpan) => {
      const measured = (field: Span) => {
        if (focusedField.current !== focused || focused.block.current !== blockView) return;
        const spans = { block: blockSpan, field, caretLast: focused.caretLast(field.bottom - field.top) };
        block.value = spans;
        then?.(spans);
      };
      if (fieldView === blockView) measured(blockSpan);
      else measureSpan(fieldView, content, measured);
    });
  }, [block]);

  /** On the next frame, scrolls the focused block into view of the scroll view as it is. */
  const reveal = useCallback(() => {
    cancelReveal();
    if (!focusedField.current) return;
    const version = revealVersion.current;
    // onLayout reports Yoga's destination while the native scroll view can still have its old
    // bounds. Measuring on the next frame lets that commit land before UIKit clamps scrollTo.
    pendingReveal.current = requestAnimationFrame(() => {
      pendingReveal.current = null;
      place((spans) => {
        const { content, viewport, offset: at } = metrics.current;
        // Not before the content's size is known (`onContentSizeChange` reveals again), and never
        // past its end: a screen's scroll view does not clamp a scroll (below). One already past
        // it is pulled back.
        if (version !== revealVersion.current || content === 0) return;
        const end = Math.max(0, content - viewport);
        const next = Math.min(revealOffset(metrics.current, spans, REVEAL_MARGIN) ?? at, end);
        if (Math.abs(next - at) > 0.5) scroll.current?.scrollTo({ y: next, animated: true });
      });
    });
  }, [cancelReveal, place]);

  // While the keyboard rises, the block follows it on the UI thread, in the keyboard's own frames:
  // each frame pads the frame (or the sheet's card) for the keyboard, which shrinks the scroll view
  // by `shrinkAt`, and in that same frame the block is scrolled up to where that shorter scroll view
  // keeps it, so it is never under the keyboard on the way up. JS plays no part in it: on iOS the
  // field's focus reaches JS only after the keyboard has set off. A drag stops it (`dragged`).
  useGenericKeyboardHandler(
    {
      onStart: (event) => {
        'worklet';
        const covered = coveredBy(event.height, bar);
        const rising = covered > keyboardHeight.value;
        const set = {
          following: rising,
          viewport: shown.value.viewport,
          offset: offset.value,
          shrink: shrinkAt(keyboardHeight.value),
          end: shrinkAt(covered),
          hidden: -1,
        };
        rise.value = set;
        if (rising) dragged.value = false;
        // A keyboard that grows at once (no duration: no frames will come) leaves the scroll view its
        // end's height in this very frame, as its padding does: the block is kept clear of that now.
        const at = block.value;
        if (!rising || event.duration !== 0 || at == null) return;
        const frame = { offset: offset.value, viewport: set.viewport - (set.end - set.shrink), content: shown.value.content };
        const next = followOffset(frame, at, REVEAL_MARGIN);
        if (next != null) scrollTo(scrollOnUI, 0, next, false);
        rise.value = { ...set, following: false };
      },
      onMove: (event) => {
        'worklet';
        const set = rise.value;
        const at = block.value;
        if (!set.following || at == null) return;
        let hidden = set.hidden;
        if (hidden < 0) {
          hidden = hiddenAtRest(set, at, REVEAL_MARGIN);
          rise.value = { ...set, hidden };
        }
        const now = shrinkAt(coveredBy(event.height, bar));
        const frame = { offset: offset.value, viewport: set.viewport - (now - set.shrink), content: shown.value.content };
        const left = hidden * (1 - riseProgress(set.shrink, set.end, now));
        const next = followOffset(frame, at, REVEAL_MARGIN, left);
        if (next != null) scrollTo(scrollOnUI, 0, next, false);
      },
      onEnd: () => {
        'worklet';
        rise.value = { ...rise.value, following: false };
      },
    },
    [shrinkAt, keyboardHeight, bar],
  );

  // The scroll view's native scroll events, on the UI thread as they happen: where it stands, and a
  // drag while the keyboard rises, which is the person's own scroll: nothing scrolls it back.
  const nativeScroll = useEvent<NativeScrollEvent>(
    (event) => {
      'worklet';
      offset.value = event.contentOffset.y;
      if (event.eventName.endsWith('onScrollBeginDrag') && rise.value.following) {
        rise.value = { ...rise.value, following: false };
        dragged.value = true;
      }
    },
    ['onScroll', 'onScrollBeginDrag'],
  ) as unknown as NativeEventHandler;
  useEffect(
    () =>
      scrollOnUI.observe((tag) => {
        if (tag == null) return undefined;
        nativeScroll.workletEventHandler.registerForEvents(tag);
        return () => nativeScroll.workletEventHandler.unregisterFromEvents(tag);
      }),
    [nativeScroll, scrollOnUI],
  );

  useEffect(() => {
    // While the keyboard moves, the UI thread keeps the block in view (above); JS rechecks once it
    // has settled: `keyboardDidShow`, also sent for a new height while up, unless a drag took over.
    const subscriptions = [
      KeyboardEvents.addListener('keyboardWillShow', () => {
        keyboardMoving.current = true;
        cancelReveal();
      }),
      KeyboardEvents.addListener('keyboardWillHide', () => {
        keyboardMoving.current = true;
        cancelReveal();
      }),
      KeyboardEvents.addListener('keyboardDidShow', () => {
        keyboardMoving.current = false;
        if (!dragged.value) reveal();
      }),
      KeyboardEvents.addListener('keyboardDidHide', () => { keyboardMoving.current = false; }),
    ];
    return () => {
      for (const subscription of subscriptions) subscription.remove();
      cancelReveal();
      focusedField.current = null;
      block.value = null;
    };
  }, [block, cancelReveal, dragged, reveal]);

  /** The focused block is new, or changed place or size: the UI thread learns it at once, to follow
   *  it while the keyboard rises; JS reveals it otherwise. */
  const refresh = useCallback(() => {
    place();
    if (!keyboardMoving.current) reveal();
  }, [place, reveal]);

  const registry = useMemo<RevealRegistry>(
    () => ({
      focused: (field) => {
        focusedField.current = field;
        refresh();
      },
      blurred: (field) => {
        if (focusedField.current === field) {
          focusedField.current = null;
          block.value = null;
          cancelReveal();
        }
      },
    }),
    [block, cancelReveal, refresh],
  );

  const setScroll = useCallback(
    (node: ScrollViewInstance | null) => {
      scroll.current = node;
      scrollOnUI(node);
      assignRef(scrollRef, node);
    },
    [scrollOnUI, scrollRef],
  );

  const scrollProps = {
    ref: setScroll,
    innerViewRef: inner,
    scrollEventThrottle: 16,
    onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      settle({ offset: event.nativeEvent.contentOffset.y });
      onScrollOffset?.(event.nativeEvent.contentOffset.y);
    },
    onLayout: (event: LayoutChangeEvent) => {
      const viewport = event.nativeEvent.layout.height;
      const resized = viewport !== metrics.current.viewport;
      settle({ viewport });
      if (resized && !keyboardMoving.current) reveal();
    },
    onContentSizeChange: (width: number, height: number) => {
      settle({ content: height });
      refresh();
      onContentSizeChange?.(width, height);
    },
  };
  return { scrollProps, below, topFade, bottomFade, registry };
}

/** The scroll view's anchor for `keepsVisibleContent`: the first block in view, from the first block on. */
const VISIBLE_ANCHOR = { minIndexForVisible: 0 } as const;

/** The hairline above the footer, drawn only while content continues below it; always laid out, so
 *  showing it never shifts anything. */
function EdgeLine({ shown }: Readonly<{ shown: boolean }>) {
  const t = useTokens();
  return <View style={[styles.edge, shown && { backgroundColor: t.colors.separator }]} />;
}

/** The soft edge of a sheet's scrolling content, under the header or at the sheet's bottom: the
 *  `sheet` colour fading to clear, drawn over the content as far as `opacity` says (nothing where the
 *  content ends) and never taking a touch. */
function SheetEdgeFade({ edge, opacity }: Readonly<{ edge: 'top' | 'bottom'; opacity: SharedValue<number> }>) {
  const t = useTokens();
  const shown = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={[styles.edgeFade, edge === 'top' ? styles.atTop : styles.atBottom, shown]}>
      <EdgeGradient edge={edge} color={t.colors.sheet} />
    </Animated.View>
  );
}

/** The footer's wrapper: a screen spaces it from the scroll view; a sheet's own actions space
 *  themselves; one that scrolls with the content runs edge to edge, undoing the content's side
 *  padding that its actions carry again. */
function footerStyleFor(joinsScroll: boolean, inSheet: boolean, contentContainerStyle: StyleProp<ViewStyle>): StyleProp<ViewStyle> {
  if (joinsScroll) {
    const inset = StyleSheet.flatten(contentContainerStyle)?.paddingHorizontal;
    return { marginHorizontal: typeof inset === 'number' ? -inset : 0 };
  }
  return inSheet ? undefined : styles.footer;
}

/** A screen is a window of its own and keeps its own Done bar; in a sheet the fields use the sheet's. */
export default function KeyboardShell(props: Readonly<KeyboardShellProps>) {
  if (props.host === 'sheet') return <ShellFrame {...props} />;
  return (
    <ScreenDoneBar>
      <ShellFrame {...props} />
    </ScreenDoneBar>
  );
}

function ShellFrame({
  footer,
  footerShare = FOOTER_SHARE,
  host = 'screen',
  style,
  contentContainerStyle,
  scrollRef,
  onContentSizeChange,
  onScrollOffset,
  keepsVisibleContent = false,
  children,
}: Readonly<KeyboardShellProps>) {
  const inSheet = host === 'sheet';
  const frameRef = useRef<ViewInstance>(null);
  // iOS screens sit above the home indicator (`NativeStack`'s `SafeAreaView`); Android's frame
  // measures true and is left to its own measure.
  const { bottom: safeBottom } = useSafeAreaInsets();
  const clearBelow = Platform.OS === 'ios' ? safeBottom : 0;
  const bar = useContext(DoneBarContext)?.height ?? 0;
  const { overlap, height: paddedFor, keyboard, onLayout, overlapFor } = useKeyboardOverlap(frameRef, !inSheet, clearBelow, bar);
  const padding = useAnimatedStyle(() => ({ paddingBottom: overlap.value }));
  // What a keyboard takes from the scroll view: on a screen, the frame's padding; in a sheet, the
  // card's (`Sheet`), all of which a large sheet's body gives up. In a sheet this
  // frame pads nothing, yet `paddedFor` tracks the keyboard as the card's padding does.
  const shrinkAt = useCallback(
    (keyboardHeight: number) => {
      'worklet';
      return inSheet ? sheetBottomPadding(keyboardHeight, safeBottom) : overlapFor(keyboardHeight);
    },
    [inSheet, overlapFor, safeBottom],
  );
  const { scrollProps, below, topFade, bottomFade, registry } = useRevealingScroll(scrollRef, onContentSizeChange, onScrollOffset, shrinkAt, paddedFor, bar);
  // A sheet's footer that has grown past its share of the window (large text) scrolls with the
  // content, so the content keeps room of its own and the footer's actions stay reachable.
  const { height: windowHeight } = useKeyboardWindow();
  const [footerHeight, setFooterHeight] = useState(0);
  const joinsScroll = inSheet && footerJoinsScroll(footerHeight, windowHeight, footerShare);
  const pinned = pinsFooter(footer);
  const footerBelow = pinned && !joinsScroll;
  const footerStyle = footerStyleFor(joinsScroll, inSheet, contentContainerStyle);
  const footerView = pinned ? (
    <View onLayout={(event) => setFooterHeight(event.nativeEvent.layout.height)} style={footerStyle}>
      {footer}
    </View>
  ) : null;
  // iOS clamps a scroll to the bounds the scroll view has when the scroll runs, and a keyboard frame's
  // scroll runs before that frame's padding has shrunk it: the block would trail the keyboard by a
  // frame's travel. A screen knows the height every frame leaves it, and every scroll it issues stops
  // at the content's end itself, so its scroll view is told not to clamp. A sheet's card pads outside
  // it, so it keeps the clamp.
  const scroller = (
    <ScrollView
      {...scrollProps}
      scrollToOverflowEnabled={!inSheet}
      contentContainerStyle={contentContainerStyle}
      keyboardDismissMode={keyboardDismissMode(Platform.OS)}
      keyboardShouldPersistTaps="handled"
      maintainVisibleContentPosition={keepsVisibleContent ? VISIBLE_ANCHOR : undefined}
    >
      {children}
      {joinsScroll ? footerView : null}
    </ScrollView>
  );
  // No view around the scroll view answers a touch: iOS does not scroll while a view around the
  // scroll view holds the touch (`RCTScrollViewComponentView` will not take a drag from an ancestor
  // that is the JS responder), so a drag that started on plain content moved nothing. Inside the
  // scroll view, a tap on empty space with the keyboard up is the scroll view's own
  // (`keyboardShouldPersistTaps="handled"` blurs the field); only the pinned footer, outside it, takes
  // a touch on its own empty space, and its actions, deeper, take theirs first.
  const frame = (
    <KeyboardShellContext.Provider value={registry}>
      <View style={inSheet ? [styles.grow, style] : styles.fill}>
        {inSheet ? (
          <View style={styles.grow}>
            {scroller}
            <SheetEdgeFade edge="top" opacity={topFade} />
            {footerBelow ? null : <SheetEdgeFade edge="bottom" opacity={bottomFade} />}
          </View>
        ) : (
          scroller
        )}
        {footerBelow && (
          <View onStartShouldSetResponder={takesTouch} onResponderRelease={dismissKeyboard}>
            <EdgeLine shown={below} />
            {footerView}
          </View>
        )}
      </View>
    </KeyboardShellContext.Provider>
  );
  if (inSheet) return frame;
  return (
    <View ref={frameRef} collapsable={false} onLayout={onLayout} style={[styles.fill, style]}>
      <Animated.View style={[styles.fill, padding]}>{frame}</Animated.View>
      {bar > 0 ? <DoneBar keyboard={keyboard} below={clearBelow} /> : null}
    </View>
  );
}

/** How many frames an Android field asks for the keyboard before it gives up: about two seconds at
 *  60 Hz, which only a window that is never served (a hardware keyboard that keeps the soft one away)
 *  outlasts. */
const KEYBOARD_ASK_FRAMES = 120;

/** How many frames a keyboard that has set off (`keyboardWillShow`) is waited for before the field
 *  asks again: past a keyboard's rise (about 250 ms at 60 Hz), so a show cut short with nothing
 *  reported after its start does not leave the field without one. */
const KEYBOARD_RISE_FRAMES = 30;
/** Frames after which a keyboard a field asked for as it mounted is not coming: it has stopped asking. */
export const KEYBOARD_WAIT_FRAMES = KEYBOARD_ASK_FRAMES + KEYBOARD_RISE_FRAMES;

/**
 * Android: focuses `input` and asks for its keyboard once a frame until the keyboard is up. The
 * request `focus()` makes is dropped (the field takes focus, with its caret and ring, and no keyboard
 * comes) while the system does not yet serve the field: measured, the first request, 80 to 300 ms
 * after the window reported it is shown, was ignored ("view is not served"), and a field mounted into
 * a window already shown (a plan row opened for editing) can take focus before it is even attached
 * to its window, as React Native runs a view command ahead of the mount that attaches the view.
 * Nothing reports the moment the field is served, and `focus()` of a field that is already focused
 * does nothing, so the field asks again, frame by frame, until `keyboardDidShow` says the keyboard is
 * up, naming itself (`WhimKeyboard.showFor`, which shows a keyboard only for this field, once it is
 * served). Not through the keyboard library's `setFocusTo('current')`: that asks for the field the
 * library last saw take focus, and it never sees one focused before it was attached, so it asked for
 * the page before's field, no longer on screen, for good (measured on API 37). While a keyboard is on
 * its way (`keyboardWillShow`) it waits; a show that ends hidden (`keyboardDidHide` before the
 * keyboard was up) or reports nothing more within `KEYBOARD_RISE_FRAMES` is asked for again. While
 * the field is not focused it asks nothing, and it asks again if the focus comes back before the
 * frames run out (a blur and refocus while the field is revealed). It stops at once if the keyboard
 * is already up. Returns the stop.
 */
function askForKeyboard(input: React.RefObject<TextInputInstance | null>, blurred: { current: boolean }): () => void {
  blurred.current = false;
  input.current?.focus();
  if (settledUp && KeyboardController.isVisible()) return () => {};
  let frames = KEYBOARD_ASK_FRAMES;
  // Frames still to wait for a keyboard on its way; 0 while none is.
  let rising = KeyboardController.isVisible() ? KEYBOARD_RISE_FRAMES : 0;
  let pending = 0;
  let stopped = false;
  const stop = () => {
    stopped = true;
    cancelAnimationFrame(pending);
    for (const subscription of subscriptions) subscription.remove();
  };
  const subscriptions = [
    KeyboardEvents.addListener('keyboardWillShow', () => {
      rising = KEYBOARD_RISE_FRAMES;
    }),
    KeyboardEvents.addListener('keyboardDidShow', stop),
    KeyboardEvents.addListener('keyboardDidHide', () => {
      rising = 0;
    }),
  ];
  const ask = () => {
    frames -= 1;
    if (frames < 0) {
      stop();
      return;
    }
    if (rising > 0) rising -= 1;
    else if (!blurred.current) {
      const tag = findNodeHandle(input.current);
      if (tag != null) WhimKeyboard?.showFor(tag);
    }
    if (!stopped) pending = requestAnimationFrame(ask);
  };
  pending = requestAnimationFrame(ask);
  return stop;
}

export interface KeyboardTextInputProps extends TextInputProps {
  /** The block to keep in view while this field is focused (a plan row with its Save and Cancel), as
   *  long as it fits above the keyboard; the field itself when left out. */
  revealTarget?: React.RefObject<ViewInstance | null>;
}

/**
 * A text field for a `KeyboardShell`: an `ink` caret and selection handles, a highlight its selected
 * text stays readable on (`fieldSelection`), and the shell keeps it in view while it is focused.
 * `autoFocus` focuses it once it has mounted rather than natively, so an overlay can hold the focus
 * until it is on screen. Multiline on iOS, it brings up its window's Done bar (`useDoneBar`), which
 * puts the keyboard away and submits nothing; one line on iOS, it takes the font's own line height
 * (`naturalLineHeight`).
 */
export function KeyboardTextInput({
  revealTarget,
  autoFocus,
  onFocus,
  onBlur,
  onSelectionChange,
  style,
  ...props
}: Readonly<KeyboardTextInputProps>) {
  const tokens = useTokens();
  const input = useRef<TextInputInstance>(null);
  const shell = useContext(KeyboardShellContext);
  const doneBar = useContext(DoneBarContext);
  const leaveDoneBar = doneBar?.blurred;
  // Where the caret is in the words, at their end until the field says otherwise. The words reach the
  // field's last line only once they have grown it past its least height.
  const caret = useRef(Infinity);
  const caretLast = (height: number) => caret.current >= (props.value?.length ?? 0) && height > Number(StyleSheet.flatten(style)?.minHeight ?? 0) + 0.5;
  const latest = useRef({ revealTarget, caretLast });
  latest.current = { revealTarget, caretLast };
  const [focusedAs] = useState<FocusedField>(() => ({
    get block() { return latest.current.revealTarget ?? input; },
    field: input,
    caretLast: (height) => latest.current.caretLast(height),
  }));
  const autoFocusOnMount = useRef(autoFocus === true);
  const overlayShown = useContext(OverlayShownContext);
  // The field is not focused after it asked for the keyboard (the person put it away, or a blur it
  // has not yet come back from): Android asks nothing while it is.
  const blurred = useRef(false);
  useEffect(() => {
    if (!autoFocusOnMount.current) return undefined;
    // In an overlay, the first request waits for the overlay's own report that it is on screen, on
    // both platforms: an iOS field focused before its `Modal` is presented (one still leaving holds
    // the screen) takes no focus, and nothing would focus it again. Android: see `askForKeyboard`.
    if (!overlayShown) return undefined;
    if (Platform.OS === 'android') return askForKeyboard(input, blurred);
    input.current?.focus();
    return undefined;
  }, [overlayShown]);
  // A field that leaves the tree focused lets go of the Done bar as a blur would.
  useEffect(() => () => leaveDoneBar?.(input), [leaveDoneBar]);
  const wantsDoneBar = showsDoneBar(Platform.OS, props.multiline);
  return (
    <TextInput
      {...fieldSelection(tokens, props.multiline === true)}
      {...props}
      ref={input}
      style={[style, Platform.OS === 'ios' && props.multiline !== true && styles.naturalLineHeight]}
      onFocus={(event) => {
        blurred.current = false;
        shell?.focused(focusedAs);
        doneBar?.focused(input, wantsDoneBar);
        onFocus?.(event);
      }}
      onBlur={(event) => {
        blurred.current = true;
        shell?.blurred(focusedAs);
        doneBar?.blurred(input);
        onBlur?.(event);
      }}
      onSelectionChange={(event) => {
        caret.current = event.nativeEvent.selection.end;
        onSelectionChange?.(event);
      }}
    />
  );
}

/** How far the Done bar's label grows with the text size: the bar is the keyboard's, whose own keys
 *  don't grow with it, and a label at 200% outgrew the bar. */
const DONE_LABEL_MAX_SCALE = 1.3;

/** The iOS keyboard's Done bar: a full-width `surface` strip riding the keyboard's top edge, in the
 *  scheme the shell is in, with a `separator` hairline and Done in `text`. Render it last in a view
 *  whose bottom edge is `below` above the window's.
 *
 *  It stands on `keyboard`, the window's own record of the keyboard's frames (`useKeyboardOverlap`),
 *  which its frame is padded for too; with the keyboard down it is below the window. Not on the
 *  library's `KeyboardStickyView`: on iOS that takes the keyboard's destination as the keyboard sets
 *  off and leaves the way there to UIKit's animation. A field's focus reaches JS after that, so the
 *  bar it brings up had missed the animation and stood at the top, waiting for the keyboard. */
export function DoneBar({ keyboard, below = 0 }: Readonly<{ keyboard: SharedValue<number>; below?: number }>) {
  const t = useTokens();
  const bottom = below > 0 ? -below : 0;
  const riding = useAnimatedStyle(() => ({ transform: [{ translateY: DONE_BAR_HEIGHT - coveredBy(keyboard.value, DONE_BAR_HEIGHT) }] }));
  return (
    <Animated.View style={[styles.doneBarDock, { bottom }, riding]}>
      <View style={[styles.doneBar, { backgroundColor: t.colors.surface, borderTopColor: t.colors.separator }]}>
        <TouchableOpacity onPress={dismissKeyboard} accessibilityRole="button" hitSlop={10}>
          <Text style={{ ...wrappingType(t, 'headline'), color: t.colors.text }} maxFontSizeMultiplier={DONE_LABEL_MAX_SCALE}>
            {COPY.keyboardDone}
          </Text>
        </TouchableOpacity>
      </View>
      <View style={[styles.doneBarBacking, { backgroundColor: t.colors.surface }]} />
    </Animated.View>
  );
}

/** iOS: a speck nobody sees that UIKit animates down with the keyboard, mounted once for the app. A
 *  keyboard let go low in a drag is animated away by UIKit together with whatever views moved as it
 *  announced that (`keyboardWillHide`), and with none that animation is over at once: the keyboard
 *  vanishes where it was let go while everything that follows its frames still glides down. The
 *  library's `KeyboardStickyView` moves in that very call, which is all it is here for. */
export function KeyboardDragEscort() {
  if (Platform.OS !== 'ios') return null;
  return <KeyboardStickyView pointerEvents="none" style={styles.dragEscort} />;
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  // A sheet's frame fills the body it sits in (a large sheet has a height of its own, so the footer
  // sits at its bottom) and gives way to a sheet that is capped by its content.
  grow: { flexGrow: 1, flexShrink: 1 },
  edgeFade: { position: 'absolute', left: 0, right: 0, height: EDGE_FADE_HEIGHT },
  atTop: { top: 0 },
  atBottom: { bottom: 0 },
  edge: { height: StyleSheet.hairlineWidth },
  // A screen's gap between the scrolling content's cut edge and its pinned action (system.md §2.8
  // Bottom action area). A sheet spaces its own actions (`ReportPage`'s actions pad themselves).
  footer: { paddingTop: LAYOUT.actionAreaTop },
  // A one-line iOS field draws its text low in a set line height and cuts the descenders. The font's
  // own is asked for with 0, never by leaving it out: React Native recycles native fields, and one
  // that last had a line height (Describe's, a plan row's) comes back drawing its placeholder with it
  // when no new one is given (`UITextField` keeps the old paragraph style). 0 replaces it.
  naturalLineHeight: { lineHeight: 0 },
  // Clear, not hidden or empty: UIKit must have a view to move.
  dragEscort: { position: 'absolute', left: 0, bottom: 0, width: 1, height: 1 },
  doneBarDock: { position: 'absolute', left: 0, right: 0 },
  // The bar's `surface` goes on behind the keyboard: its rounded top corners show the bar rather than
  // the page, and a keyboard falling faster than the bar on a busy frame bares no gap between them.
  doneBarBacking: { position: 'absolute', top: DONE_BAR_HEIGHT, left: 0, right: 0, height: 600 },
  doneBar: {
    height: DONE_BAR_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    paddingHorizontal: SPACE[4],
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
