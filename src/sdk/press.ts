// ─────────────────────────────────────────────────────────────────────────────
// vc-sdk — what a touch on a control is: tap-highlight suppression, pressed state, and a drag is no tap
// ─────────────────────────────────────────────────────────────────────────────
// Android WebView paints its own translucent `-webkit-tap-highlight-color` highlight across
// the FULL border box of any element carrying a click/pointer handler, independent of the
// element's own visual response — a Switch's whole row flashes cyan, a ghost Button flashes
// blue. `TAP_RESET` is spread into every such element's style to suppress that native paint;
// `usePressed` gives a pressable `ListItem` its pressed `fill` (the press scale itself is
// `motion.ts`'s `usePressMotion`). Not part of the public `vc-sdk`
// surface — `index.tsx` never re-exports this module, only consumes it internally (same
// pattern as `events.ts`).
import * as React from 'react';

/** Spread into the `style` of every element that carries an `onClick`/`onPointerDown` handler
 *  so Android's system tap highlight never paints. */
export const TAP_RESET = { WebkitTapHighlightColor: 'transparent' } as const;

/** Spread into the `style` of every control (a button, a toggle row, a slider, a pressable row):
 *  `TAP_RESET`, and no long-press text selection of its label. Only controls: text stays
 *  selectable (system.md §7.2). */
export const CONTROL_RESET = { ...TAP_RESET, userSelect: 'none', WebkitUserSelect: 'none' } as const;

// ── A drag is never a tap (system.md §4.3 rule 5) ─────────────────────────────
/** How far a finger moves before its touch is a drag (system.md §4.3 rules 5 and 6). */
export const TOUCH_SLOP = 10;

/** What lets go if the finger now down turns out to drag. */
const held = new Set<() => void>();

/** Run `letGo` if a finger now down drags. Returns what to call when the press ends by itself. */
export function unlessDragged(letGo: () => void): () => void {
  held.add(letGo);
  return () => held.delete(letGo);
}

interface Finger {
  identifier: number;
  clientX: number;
  clientY: number;
}
interface FingersEvent {
  touches: ArrayLike<Finger>;
  changedTouches: ArrayLike<Finger>;
  target: Partial<Touchable> | null;
  cancelable: boolean;
  preventDefault(): void;
}
type FingersListener = (e: FingersEvent) => void;
type ListenTo = (type: string, listener: FingersListener, options: { capture: boolean; passive?: boolean }) => void;
interface Touchable {
  addEventListener: ListenTo;
  removeEventListener: ListenTo;
}

/**
 * Once a finger has moved past the slop its touch is a drag until every finger is up: the presses under it let go and
 * the engine makes no click of it. WebKit drops a tap only for a scroll, so where nothing scrolls it clicks after as
 * much as 45 px. The click is refused at its source, the end of the touch, so nothing is remembered that could take a
 * later click, or one that no touch made (a mouse, a keyboard, a screen reader), for the drag's.
 * For the whole page, whatever an app puts on it. A touch stays with the element it landed on, and once a render has
 * taken that one out of the page its events no longer pass the window, so they are heard on the element too.
 * Returns what takes it all off again.
 */
export function keepDragsFromTapping(): () => void {
  const page = globalThis as Partial<Touchable>;
  if (typeof page.addEventListener !== 'function') return () => undefined;
  const landedOn = new Set<Partial<Touchable>>();
  const from = new Map<number, { x: number; y: number }>();
  let dragged = false;
  const start: FingersListener = (e) => {
    if (e.touches.length === e.changedTouches.length) {
      from.clear();
      dragged = false;
      leave();
    }
    if (e.target && !landedOn.has(e.target)) {
      landedOn.add(e.target);
      follow(e.target);
    }
    for (const finger of Array.from(e.changedTouches)) from.set(finger.identifier, { x: finger.clientX, y: finger.clientY });
  };
  const move: FingersListener = (e) => {
    if (dragged) return;
    dragged = Array.from(e.changedTouches).some((finger) => {
      const first = from.get(finger.identifier);
      return first !== undefined && Math.hypot(finger.clientX - first.x, finger.clientY - first.y) > TOUCH_SLOP;
    });
    if (!dragged) return;
    for (const letGo of held) letGo();
    held.clear();
  };
  const end: FingersListener = (e) => {
    if (dragged && e.cancelable) e.preventDefault();
  };
  const follow = (on: Partial<Touchable>): void => {
    on.addEventListener?.('touchmove', move, { capture: true, passive: true });
    on.addEventListener?.('touchend', end, { capture: true, passive: false });
  };
  const unfollow = (on: Partial<Touchable>): void => {
    on.removeEventListener?.('touchmove', move, { capture: true });
    on.removeEventListener?.('touchend', end, { capture: true });
  };
  const leave = (): void => {
    for (const element of landedOn) unfollow(element);
    landedOn.clear();
  };
  page.addEventListener('touchstart', start, { capture: true, passive: true });
  follow(page);
  return () => {
    page.removeEventListener?.('touchstart', start, { capture: true });
    unfollow(page);
    leave();
  };
}

export interface PressHandlers {
  onPointerDown: () => void;
  onPointerUp: () => void;
  onPointerLeave: () => void;
  onPointerCancel: () => void;
}

/** Minimal pressed-state toggle for components whose ONLY press feedback is this state (no
 *  built-in toggle/track/knob motion to lean on already): down until the pointer lifts, leaves, is
 *  taken over, or drags. */
export function usePressed(): { pressed: boolean; pressHandlers: PressHandlers } {
  const [pressed, setPressed] = React.useState(false);
  const ended = React.useRef<(() => void) | null>(null);
  const release = (): void => {
    ended.current?.();
    setPressed(false);
  };
  const pressHandlers: PressHandlers = {
    onPointerDown: () => {
      ended.current = unlessDragged(release);
      setPressed(true);
    },
    onPointerUp: release,
    onPointerLeave: release,
    onPointerCancel: release,
  };
  return { pressed, pressHandlers };
}
