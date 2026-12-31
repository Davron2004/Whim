/**
 * keyboard-shell — the decisions behind `KeyboardShell.tsx` and the shell's
 * `Sheet` (beta-1 D3, design-system-v1 task 11.3), free of React Native so the launcher's Node
 * suite can import them.
 *
 * One keyboard model on every platform:
 * - The keyboard is tracked by `react-native-keyboard-controller`, frame by frame on the UI thread:
 *   its height above the window's bottom edge, from the window's own insets (Android) or the
 *   keyboard's frame notifications (iOS), including a keyboard that changes height while up (the
 *   emoji or voice panel, another keyboard, a suggestion bar).
 * - A frame (a screen, or a sheet's card) pads its own bottom by the keyboard's overlap with it:
 *   the keyboard's top edge and the frame's bottom edge both measured in the frame's window. No
 *   window resizes for the keyboard: iOS never does, and on Android Whim draws edge to edge on
 *   every version (`edgeToEdgeEnabled`; the keyboard provider keeps it so), which leaves the
 *   keyboard to the app. A frame that ends above the keyboard (split screen with Whim on top, a
 *   frame above a bottom bar) overlaps it less, or not at all, so nothing is ever lifted twice.
 * - No scroll view insets itself by the keyboard: the padding already ends it above the keyboard and
 *   the pinned footer, and an inset as well would count the keyboard twice.
 * - When the visible part of the scroll view or its content changes while a field in it is focused,
 *   the shell scrolls that field (or the block it names, like a plan row with its Save and Cancel,
 *   as much of the block as fits with the field whole) fully into view, `REVEAL_MARGIN` clear of the keyboard and the footer; while the keyboard rises,
 *   on the UI thread in each of its frames (`followOffset`).
 */

import { SPACE } from '../../design/tokens';
import type { ShellTokens } from '../ui/tokens-pure';

/** Who pads for the keyboard: a whole screen, or the `Sheet` a shell sits in, which
 *  pads for the shell inside it. */
export type KeyboardShellHost = 'screen' | 'sheet';

/** Whether a footer slot holds anything to pin: React renders nothing for these values. */
export function pinsFooter(footer: unknown): boolean {
  return footer !== undefined && footer !== null && typeof footer !== 'boolean' && footer !== '';
}

/** How far a keyboard `keyboardHeight` tall covers a frame whose bottom edge is at `frameBottom`, in a
 *  window `windowHeight` tall (both measured from the window's top): the padding that ends the
 *  frame's content above the keyboard. A frame never ends below the window: one measured while the
 *  native stack was still sliding it in reads as reaching the window's bottom, so a keyboard that is
 *  down covers nothing. A worklet: frames run it on the UI thread every keyboard frame. */
export function keyboardOverlap(keyboardHeight: number, frameBottom: number, windowHeight: number): number {
  'worklet';
  return Math.max(0, Math.min(frameBottom, windowHeight) - (windowHeight - keyboardHeight));
}

/** How far a focused field sits above the keyboard (and a pinned footer) once revealed: 16 pt
 *  (system.md §6 "Keyboard"). */
export const REVEAL_MARGIN = SPACE[4];

/** A sheet card's bottom padding: the keyboard covers the home indicator's inset, so the larger of
 *  the two, never both. The card continues behind the keyboard rather than stopping at its top
 *  edge, so nothing shows between them while both move. A worklet. */
export function sheetBottomPadding(overlap: number, safeBottom: number): number {
  'worklet';
  return Math.max(overlap, safeBottom);
}

/** Whether a mini-app's page is padded for the keyboard like a frame. Android: yes, the WebView
 *  draws under the keyboard like everything else, and only a page that ends above it has a
 *  viewport the runtime can keep a focused field inside. iOS: no, WKWebView scrolls a focused
 *  field clear of the keyboard itself, and a shorter page would count the keyboard twice. */
export function padsWebViewForKeyboard(os: string): boolean {
  return os === 'android';
}

/** A drag on iOS pulls the keyboard down with the finger; Android has no such gesture, so a drag
 *  dismisses. */
export function keyboardDismissMode(os: string): 'interactive' | 'on-drag' {
  return os === 'ios' ? 'interactive' : 'on-drag';
}

/** Where a scroll view stands: its offset, the height it shows, and its content's height. */
export interface ScrollMetrics {
  readonly offset: number;
  readonly viewport: number;
  readonly content: number;
}

/** Whether content continues below the visible part (the footer shows its divider). */
export function contentBelow({ offset, viewport, content }: ScrollMetrics): boolean {
  return offset + viewport < content - 0.5;
}

/** A part of the scroll content, from `top` to `bottom`. */
export interface Span {
  readonly top: number;
  readonly bottom: number;
}

/** What the focused field asks to keep in view, in content coordinates. */
export interface FocusedSpans {
  /** The field with what belongs to it (a plan row with its Save and Cancel), or the field alone. */
  readonly block: Span;
  readonly field: Span;
  /** The caret is on the field's last line: the person is writing at the end of words that fill it. */
  readonly caretLast: boolean;
}

/**
 * The offset that shows the focused block whole, `margin` clear of the viewport's edges, or `null`
 * when it already shows. A block the viewport is too short for (large text, a small phone) gives up
 * what is above the field first (a plan row's label), so its Save shows whole, then what is under it
 * too, so what is written in never loses its top to a row under it. A field that does
 * not fit either shows its last line while the caret is on it, else as much of itself as the viewport
 * holds, from its top when it comes in from below. A worklet: a rising keyboard runs it on the UI
 * thread every frame (`followOffset`).
 */
export function revealOffset(
  { offset, viewport }: Pick<ScrollMetrics, 'offset' | 'viewport'>,
  { block, field, caretLast }: FocusedSpans,
  margin: number,
): number | null {
  'worklet';
  const room = viewport - 2 * margin;
  const top = block.bottom - block.top <= room ? block.top : field.top;
  const bottom = block.bottom - top <= room ? block.bottom : field.bottom;
  // Where the start sits at the viewport's start, and the end at its end. Between the two, what fits
  // shows whole, and what does not fills the viewport.
  const start = top - margin;
  const end = bottom + margin - viewport;
  const kept = end > start && caretLast ? end : Math.min(Math.max(start, end), Math.max(Math.min(start, end), offset));
  const next = Math.max(0, kept);
  return next === offset ? null : next;
}

/** A keyboard rising from `start` to `end` (what it takes from a scroll view, `shrinkAt`), now at
 *  `now`: how far along it is, 0 to 1. One that takes nothing is already there. A worklet. */
export function riseProgress(start: number, end: number, now: number): number {
  'worklet';
  if (end <= start) return 1;
  return Math.min(1, Math.max(0, (now - start) / (end - start)));
}

/**
 * How far below where it is kept what the focused field asks for (`spans`) sat as the keyboard set
 * off, with the scroll view at `offset` showing `viewport`: 0 when it was in view. A worklet.
 */
export function hiddenAtRest(
  { offset, viewport }: Pick<ScrollMetrics, 'offset' | 'viewport'>,
  spans: FocusedSpans,
  margin: number,
): number {
  'worklet';
  const next = revealOffset({ offset, viewport }, spans, margin);
  return next != null && next > offset ? next - offset : 0;
}

/**
 * One frame of a rising keyboard, for the focused field's `spans`: the offset that keeps in view
 * what fits of them (`revealOffset`) on this frame, where the scroll view shows `viewport` of its
 * `content`, or `null` to leave the scroll alone. `hidden` is how much of it may still be
 * below there: a block that was partly out of view as the keyboard set off (`hiddenAtRest`) comes
 * into view over the rise rather than in its first frame. It only ever scrolls the content up, as a
 * rising keyboard needs, and never past the content's end. A worklet, run once per keyboard frame on
 * the UI thread, in the same frame as the padding that shrinks the scroll view.
 */
export function followOffset(
  { offset, viewport, content }: ScrollMetrics,
  spans: FocusedSpans,
  margin: number,
  hidden = 0,
): number | null {
  'worklet';
  const next = revealOffset({ offset, viewport }, spans, margin);
  if (next == null) return null;
  const kept = Math.min(next - hidden, Math.max(0, content - viewport));
  return kept > offset ? kept : null;
}

/** The most of the window a sheet's pinned footer may take before it scrolls with the content
 *  instead. Pinned, the footer is always in reach; but a footer that grows with the text size (two
 *  buttons, one of them on three lines at 200%) would leave the content a sliver to scroll in, less
 *  still once a keyboard takes its part of the window, and put some of it out of reach. Three tenths
 *  of the window: a two-button footer at default size is about a sixth of an iPhone 17 and a fifth of
 *  a small phone, and the largest text sizes are what cross it. */
export const FOOTER_SHARE = 0.3;

/** The share a sheet with no text field may give its footer, as no keyboard ever takes from its
 *  content: two fifths. The first-run footer (the terms row, Agree, Not now) at default size measured
 *  0.32 (English) and 0.36 (French: the checkbox label and Agree each on two lines) of a 360 × 640 dp
 *  Android phone, past `FOOTER_SHARE`, which put Agree below the fold; the largest text sizes still
 *  cross two fifths. */
export const FIELDLESS_FOOTER_SHARE = 0.4;

/** Whether a sheet's footer, `footerHeight` tall, scrolls with the content in a window `windowHeight`
 *  tall, when it may take `share` of it. Measured against the window, not the sheet: the sheet's own
 *  height changes with the keyboard, which would move the footer in and out of the scroll as it rises. */
export function footerJoinsScroll(footerHeight: number, windowHeight: number, share = FOOTER_SHARE): boolean {
  return windowHeight > 0 && footerHeight > windowHeight * share;
}

/** How far the content's edge fade under a sheet's header shows at scroll offset `offset`: nothing at
 *  rest, fully once the content has moved the fade's own height (system.md §6: content fades out over
 *  16 pt under floating chrome). Following the offset keeps the fade from popping in over content
 *  that has hardly moved. */
export function topFadeOpacity(offset: number, fadeHeight: number): number {
  if (fadeHeight <= 0) return 0;
  return Math.min(1, Math.max(0, offset / fadeHeight));
}

/** How far the content's edge fade above a sheet's bottom edge shows: fully while the content goes on
 *  by the fade's own height or more, nothing at its end, so the last row is never dimmed. */
export function bottomFadeOpacity({ offset, viewport, content }: ScrollMetrics, fadeHeight: number): number {
  if (fadeHeight <= 0) return 0;
  return Math.min(1, Math.max(0, (content - viewport - offset) / fadeHeight));
}

/** The colours a field draws its caret, selection handles and selected text's highlight in. */
export interface SelectionColors {
  readonly selectionColor: string;
  readonly cursorColor?: string;
  readonly selectionHandleColor?: string;
}

/** `hex` (`#rrggbb`) at `alpha`, as an rgba string. */
function withAlpha(hex: string, alpha: number): string {
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  return `rgba(${r},${g},${b},${alpha})`;
}

/** How opaque a one-line iOS field's `ink` is: a shade no eye tells from `ink`, so that its colour
 *  differs from a multiline field's (`fieldSelection`). */
const ONE_LINE_INK_ALPHA = 0.99;

/** A field's caret, selection handles and highlight (system.md §7.1 Text field: an `ink` caret). iOS
 *  tints all three from `selectionColor` and draws the highlight translucent itself, so `ink` is the
 *  whole answer there. Android paints the highlight in exactly `selectionColor`, under the selected
 *  text, so it gets `ink` at 30%, and the caret and handles take `ink` through their own props.
 *
 *  On iOS a one-line field's `ink` is a hair translucent (#218). React Native recycles native text
 *  fields, and one that comes back with the other line mode swaps its inner UIKit view for a new
 *  one, with the system blue tint (`RCTTextInputComponentView` `_setMultiline`); it tints the new
 *  view only when `selectionColor` differs from the recycled field's last. Measured on the iOS 27
 *  simulator: after the one-line server address in Advanced, the Whim sheet's multiline field showed
 *  a blue caret. With the colours apart by line mode, every such swap is tinted again. */
export function fieldSelection(t: Pick<ShellTokens, 'platform' | 'colors'>, multiline = false): SelectionColors {
  if (t.platform === 'ios') return { selectionColor: multiline ? t.colors.ink : withAlpha(t.colors.ink, ONE_LINE_INK_ALPHA) };
  return { selectionColor: withAlpha(t.colors.ink, 0.3), cursorColor: t.colors.ink, selectionHandleColor: t.colors.ink };
}

/** A multiline field on iOS gets the keyboard's Done bar: Return adds a newline there, and iOS has
 *  no system key that puts the keyboard away. */
export function showsDoneBar(os: string, multiline: boolean | undefined): boolean {
  return os === 'ios' && multiline === true;
}
