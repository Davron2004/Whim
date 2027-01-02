// ─────────────────────────────────────────────────────────────────────────────
// vc-sdk — interactive form controls (design sdk-design-system D5/D6)
// ─────────────────────────────────────────────────────────────────────────────
// Sibling module to `index.tsx` (the barrel re-exports everything below — design D5: "New
// components live in src/sdk/controls.tsx ... re-exported through index.tsx"). Same two hard
// contracts as index.tsx apply here: components accept TOKENS, not values (tokens.ts), and the
// only ambient capability touched is the one-way `ReactNativeWebView.postMessage` transport via
// `emitUiEvent` (constraint #2, shared from `events.ts` — not duplicated).
import * as React from 'react';
import { space, radius, color, weight, textSize, textColor, activeTheme, own, FONT, LONG_WORDS, TABULAR_NUMS, WEIGHT, WORDS_BESIDE, type PaintRole } from './tokens';
import { raisedShadow, stacks, touchTarget, typeStyle, useGroupSurface, type TypeStyle } from './kit';
import { emitUiEvent } from './events';
import { CONTROL_RESET, TAP_RESET, TOUCH_SLOP, unlessDragged } from './press';
import { Glyph } from './icon';
import { LAYOUT, RADII, TYPE_SCALE } from '../design/tokens';
import { colorTransition, fadeTiming, joinHandlers, motionElement, play, reduceMotion, releaseVelocity, springTiming, usePressMotion, useSlideSpring, withoutOvershoot, type SlideSpring } from './motion';

// ── Field anatomy (system.md §7.1, §7.2) ─────────────────────────────────────
// The label every labelled control shares: `footnote` 600 in `text-muted`, 6 px above its field.
const LABEL_GAP = '6px';

function FieldLabel({ children }: { children?: React.ReactNode }) {
  return React.createElement('span', { style: { ...typeStyle('footnote', WEIGHT.semibold), color: textColor('text-muted'), ...LONG_WORDS } }, children);
}

/** `field` with its label above it, or the bare field. */
function labelled(label: string | undefined, field: React.ReactElement): React.ReactElement {
  if (!label) return field;
  return React.createElement(
    'label',
    { style: { display: 'flex', flexDirection: 'column', gap: LABEL_GAP } },
    React.createElement(FieldLabel, null, label),
    field,
  );
}

/** The field box: `surface` (`sheet-group` in a Modal), 1 px `border`, r-md, 12 × 14, body text;
 *  focused, a 2 px border in the app's tint (the padding gives back the extra pixel). */
function fieldBox(focused: boolean, surface: PaintRole): Record<string, unknown> {
  const body = textSize('body');
  return {
    boxSizing: 'border-box',
    width: '100%',
    margin: 0,
    padding: focused ? '11px 13px' : '12px 14px',
    border: focused ? `2px solid ${color('primary')}` : `1px solid ${color('border')}`,
    borderRadius: radius('md'),
    background: color(surface),
    color: textColor('text'),
    caretColor: color('text'),
    fontFamily: FONT,
    fontSize: body.size,
    lineHeight: body.line,
    outline: 'none',
  };
}

interface TextFieldProps {
  label?: string;
  /** The native input's own props (type, value, placeholder, onChange, …). */
  input: Record<string, unknown>;
  tabular?: boolean;
}

/** A native text-like input in the field anatomy; `TextInput` and `NumberInput` draw through it.
 *  The placeholder is drawn by the SDK in `text-muted`: the native one can't be coloured inline,
 *  and the WebView's own grey falls under 4.5:1 on the dark `surface`. */
export function TextField({ label, input, tabular = false }: TextFieldProps) {
  const [focused, setFocused] = React.useState(false);
  const surface = useGroupSurface();
  const { placeholder, ...native } = input;
  const box = fieldBox(focused, surface);
  const field = React.createElement('input', {
    ...native,
    ...(typeof placeholder === 'string' ? { 'aria-placeholder': placeholder } : {}),
    onFocus: () => setFocused(true),
    onBlur: () => setFocused(false),
    style: {
      ...box,
      WebkitAppearance: 'none',
      MozAppearance: 'textfield',
      appearance: 'none',
      userSelect: 'text',
      WebkitUserSelect: 'text',
      ...(tabular ? TABULAR_NUMS : {}),
      ...TAP_RESET,
    },
  });
  const empty = native.value === '' || native.value === undefined;
  // One tree shape whether or not the placeholder shows, so typing the first character never
  // remounts the input (and never drops its focus).
  const shown = React.createElement(
    'div',
    { style: { position: 'relative' } },
    field,
    typeof placeholder === 'string' && placeholder !== '' && empty
      ? React.createElement(
          'span',
          {
            'aria-hidden': true,
            style: {
              position: 'absolute',
              inset: 0,
              // The field's padding plus its 1 px border, so the text sits where typing starts.
              padding: '13px 15px',
              color: textColor('text-muted'),
              fontFamily: FONT,
              fontSize: box.fontSize,
              lineHeight: box.lineHeight,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              pointerEvents: 'none',
            },
          },
          placeholder,
        )
      : null,
  );
  return labelled(label, shown);
}

// ── TextInput ──────────────────────────────────────────────────────────────────
export interface TextInputProps {
  label?: string;
  value: string;
  placeholder?: string;
  onChange?: (s: string) => void;
}
export function TextInput({ label, value, placeholder, onChange }: TextInputProps) {
  return React.createElement(TextField, {
    label,
    input: {
      type: 'text',
      value,
      placeholder,
      onChange: (e: { target: { value: string } }) => {
        if (onChange) onChange(e.target.value);
      },
    },
  });
}

/** A labelled control's row: the whole row is the button, at least the platform's touch target
 *  high, the label in `body` `text` filling the space before the control. */
function controlRow(props: Record<string, unknown>, children: React.ReactNode[]): React.ReactElement {
  const body = textSize('body');
  return React.createElement(
    'button',
    {
      type: 'button',
      ...props,
      style: {
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        gap: space('md'),
        width: '100%',
        minHeight: `${touchTarget()}px`,
        margin: 0,
        padding: 0,
        border: 'none',
        background: 'transparent',
        cursor: 'pointer',
        textAlign: 'start',
        fontFamily: FONT,
        fontSize: body.size,
        lineHeight: body.line,
        color: textColor('text'),
        ...CONTROL_RESET,
      },
    },
    ...children,
  );
}

function rowLabel(label: string): React.ReactElement {
  return React.createElement('span', { key: 'label', style: { flex: '1 1 auto', minWidth: 0, ...LONG_WORDS } }, label);
}

// ── Switch ────────────────────────────────────────────────────────────────────
// The platform's own shape (system.md §7.2): iOS a 48 × 28 track with a 24 knob; Android Material's
// outlined 52 × 32 track whose knob grows from 16 to 24 when on. Off, the iOS track is `border`
// under a `thumb` knob, and the Android track's outline is `border`: either way the off track holds
// 3:1 against `surface` (WCAG 1.4.11). On, the track is the app's tint under an on-tint knob. The
// knob springs to its side (M15) and the colours fade. A finger slides the knob too. Both go to the side
// asked for before the app answers; `aria-checked` is always the app's `value`.
interface SwitchShape {
  width: number;
  height: number;
  border: number;
  /** Knob side and offset from the inner top-left corner, off and on. */
  off: { size: number; inset: number };
  on: { size: number; inset: number };
}
const SWITCH_SHAPE: Readonly<Record<'ios' | 'android', SwitchShape>> = {
  ios: { width: 48, height: 28, border: 0, off: { size: 24, inset: 2 }, on: { size: 24, inset: 2 } },
  android: { width: 52, height: 32, border: 2, off: { size: 16, inset: 6 }, on: { size: 24, inset: 2 } },
};

/** How far to the side of the track a finger still has hold of the knob. */
const GRIP_ROOM = 10;
/** A release faster than this (px/s) goes the way the finger went; a slower one to the nearer side. */
const FLICK_SPEED = 100;
/** How long (ms) a switch stays where it was sent while the app keeps its old `value`. An app that saves first takes up
 *  to 200 ms, three times less; and a refusal is still seen within the second a person waits for an answer. */
const ANSWER_WAIT = 600;

interface SlidePointer {
  clientX: number;
  clientY: number;
  pointerId: number;
  pointerType: string;
  timeStamp: number;
}
interface KnobSlide {
  down: SlidePointer;
  last: SlidePointer;
  /** Takes the wait for a drag back. */
  ended: () => void;
  /** From the slop on: where the finger took hold, and where the knob was then, from its off side. */
  from: { finger: number; knob: number } | null;
  /** Where the knob has been, from its off side. */
  samples: { t: number; y: number }[];
}

/**
 * The side a switch shows: the last one asked for while the app answers, else the app's `value`. Both only ever turn
 * round, so each change of `value` answers the oldest ask still open, and an odd number of them open means the other
 * side. Asks left open for `ANSWER_WAIT` are dropped, but never under a finger (`slide`).
 */
function useAskedSide(value: boolean, slide: { readonly current: KnobSlide | null }): { side: boolean; ask: () => void } {
  const [open, setOpen] = React.useState(0);
  const [answered, setAnswered] = React.useState(value);
  if (value !== answered) {
    setAnswered(value);
    setOpen(Math.max(0, open - 1));
  }
  React.useEffect(() => {
    if (open === 0) return undefined;
    const wait = setInterval(() => {
      if (!slide.current) setOpen(0);
    }, ANSWER_WAIT);
    return () => clearInterval(wait);
  }, [open, slide]);
  return { side: open % 2 === 1 ? !value : value, ask: () => setOpen((n) => n + 1) };
}

/**
 * The knob under a finger: past the slop, if the finger went sideways, it follows along the track's
 * `travel`, and letting go sets the side it is nearer to or was flicked to, once. A finger that goes up
 * or down is the page's. A mouse clicks, as on any control.
 */
function useKnobSlide(
  slide: { current: KnobSlide | null },
  side: boolean,
  travel: number,
  knob: SlideSpring,
  set: (next: boolean) => void,
): Record<string, (e: SlidePointer) => void> {
  const latest = React.useRef(side);
  latest.current = side;
  const rest = (): number => (latest.current ? travel : 0);
  const begin = (): void => {
    const s = slide.current;
    if (!s) return;
    const across = s.last.clientX - s.down.clientX;
    if (Math.abs(across) <= Math.abs(s.last.clientY - s.down.clientY)) {
      slide.current = null;
      return;
    }
    s.from = { finger: s.down.clientX + Math.sign(across) * Math.min(TOUCH_SLOP, Math.abs(across)), knob: rest() + knob.hold() };
    s.samples.push({ t: s.down.timeStamp, y: s.from.knob });
    follow(s, s.last);
  };
  const follow = (s: KnobSlide, e: SlidePointer): void => {
    if (!s.from) return;
    const at = Math.min(travel, Math.max(0, s.from.knob + e.clientX - s.from.finger));
    s.samples.push({ t: e.timeStamp, y: at });
    if (s.samples.length > 8) s.samples.shift();
    knob.place(at - rest());
  };
  const end = (e: SlidePointer, lifted: boolean): void => {
    const s = slide.current;
    if (s?.down.pointerId !== e.pointerId) return;
    slide.current = null;
    s.ended();
    if (!s.from) return;
    if (!lifted) {
      knob.release(0);
      return;
    }
    follow(s, e);
    const { y: at } = s.samples[s.samples.length - 1];
    const velocity = releaseVelocity(s.samples);
    const next = Math.abs(velocity) > FLICK_SPEED ? velocity > 0 : at > travel / 2;
    knob.release(withoutOvershoot(velocity, (next ? travel : 0) - at));
    if (next !== latest.current) set(next);
  };
  return {
    onPointerDown: (e) => {
      if (e.pointerType === 'mouse' || slide.current) return;
      slide.current = { down: e, last: e, ended: unlessDragged(begin), from: null, samples: [] };
    },
    onPointerMove: (e) => {
      const s = slide.current;
      if (s?.down.pointerId !== e.pointerId) return;
      s.last = e;
      follow(s, e);
    },
    onPointerUp: (e) => end(e, true),
    onPointerCancel: (e) => end(e, false),
  };
}

export interface SwitchProps {
  label?: string;
  value: boolean;
  onChange?: (b: boolean) => void;
}
export function Switch({ label, value, onChange }: SwitchProps) {
  const finger = React.useRef<KnobSlide | null>(null);
  const { side, ask } = useAskedSide(value, finger);
  const slide = useSlideSpring(side);
  const { ref: trackRef, ...press } = usePressMotion('button');
  const platform = activeTheme().platform;
  const shape = SWITCH_SHAPE[platform];
  const inner = shape.width - shape.border * 2;
  const travel = inner - shape.on.inset - shape.on.size / 2 - (shape.off.inset + shape.off.size / 2);
  const set = (next: boolean): void => {
    emitUiEvent('press', label ?? 'switch');
    if (!onChange) return;
    ask();
    onChange(next);
  };
  const grip = useKnobSlide(finger, side, travel, slide, set);
  const gripRoom = (touchTarget() - shape.height) / 2 + shape.border;
  const knob = side ? shape.on : shape.off;
  const knobLeft = side ? inner - knob.size - knob.inset : knob.inset;
  const android = platform === 'android';
  const offTrack = android ? color('fill') : color('border');
  const offKnob = android ? color('text-muted') : color('thumb');
  const onOrOff = side ? color('primary') : color('border');
  const track = React.createElement(
    'span',
    {
      key: 'track',
      ref: trackRef,
      style: {
        position: 'relative',
        display: 'block',
        boxSizing: 'border-box',
        width: `${shape.width}px`,
        height: `${shape.height}px`,
        borderRadius: radius('full'),
        background: side ? color('primary') : offTrack,
        border: android ? `${shape.border}px solid ${onOrOff}` : 'none',
        transition: colorTransition('background-color', 'border-color'),
        flexShrink: 0,
      },
    },
    React.createElement('span', {
      ref: slide.ref,
      style: {
        position: 'absolute',
        top: `${knob.inset}px`,
        left: `${knobLeft}px`,
        width: `${knob.size}px`,
        height: `${knob.size}px`,
        borderRadius: radius('full'),
        background: side ? color('on-primary') : offKnob,
        boxShadow: !android && !side ? raisedShadow() : 'none',
        transition: colorTransition('background-color'),
      },
    }),
    // What a finger takes the knob by: the track and the room around it. Up and down stays the page's.
    React.createElement('span', {
      ...grip,
      style: { position: 'absolute', top: `-${gripRoom}px`, bottom: `-${gripRoom}px`, left: `-${GRIP_ROOM}px`, right: 0, touchAction: 'pan-y pinch-zoom' },
    }),
  );
  return controlRow(
    {
      role: 'switch',
      'aria-checked': value,
      'aria-label': label,
      ...press,
      onClick: () => set(!side),
    },
    [...(label ? [rowLabel(label)] : []), track],
  );
}

// ── Checkbox ──────────────────────────────────────────────────────────────────
// A 24 box, r-sm, 2 px `border`; checked, the app's tint with an on-tint `check` whose stroke draws
// over 160 ms (M15; under Reduce Motion it is there at once, the colour still fades). The whole row is
// the target and the only click handler, so box and label always toggle together.
const CHECKBOX_SIZE = 24;

interface StrokePath {
  getTotalLength(): number;
}
interface HasPath {
  querySelector(selector: string): unknown;
}

/** Draw the check's stroke when the box turns checked after it first rendered. */
function useCheckStroke(checked: boolean): (node: unknown) => void {
  const box = React.useRef<HasPath | null>(null);
  const was = React.useRef(checked);
  React.useLayoutEffect(() => {
    const turnedOn = checked && !was.current;
    was.current = checked;
    if (!turnedOn || reduceMotion() || !box.current) return;
    const path = box.current.querySelector('path');
    const el = motionElement(path);
    if (!el) return;
    const length = (path as StrokePath).getTotalLength();
    play(el, 'draw', [{ strokeDasharray: `${length}`, strokeDashoffset: `${length}` }, { strokeDasharray: `${length}`, strokeDashoffset: '0' }], fadeTiming('in'));
  }, [checked]);
  return React.useCallback((node: unknown) => {
    box.current = node && typeof (node as HasPath).querySelector === 'function' ? (node as HasPath) : null;
  }, []);
}

export interface CheckboxProps {
  label: string;
  checked: boolean;
  onChange?: (b: boolean) => void;
}
export function Checkbox({ label, checked, onChange }: CheckboxProps) {
  const strokeRef = useCheckStroke(checked);
  const { ref: pressRef, ...press } = usePressMotion('icon');
  const boxRef = React.useCallback(
    (node: unknown) => {
      strokeRef(node);
      pressRef(node);
    },
    [strokeRef, pressRef],
  );
  const box = React.createElement(
    'span',
    {
      key: 'box',
      ref: boxRef,
      style: {
        boxSizing: 'border-box',
        width: `${CHECKBOX_SIZE}px`,
        height: `${CHECKBOX_SIZE}px`,
        borderRadius: radius('sm'),
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        background: checked ? color('primary') : 'transparent',
        border: `2px solid ${checked ? color('primary') : color('border')}`,
        transition: colorTransition('background-color', 'border-color'),
      },
    },
    checked ? React.createElement(Glyph, { name: 'check', sizePx: 16, colorValue: color('on-primary') }) : null,
  );
  return controlRow(
    {
      role: 'checkbox',
      'aria-checked': checked,
      ...press,
      onClick: () => {
        emitUiEvent('press', label);
        if (onChange) onChange(!checked);
      },
    },
    [box, rowLabel(label)],
  );
}

// ── Slider ────────────────────────────────────────────────────────────────────
// A 6 px `border` track (3:1 on `surface`, WCAG 1.4.11) with the app's tint up to a 28 `thumb`,
// driven by Pointer Events with pointer capture (the native range input can't be styled inline). The
// touch area is the platform's target high, and the track is inset by half a thumb so the thumb never
// leaves the control. A drag moves the thumb 1:1; a tap springs it to the new value (M15).
interface SliderTrackEl {
  getBoundingClientRect(): { left: number; width: number };
}
type SliderPointerEvent = {
  clientX: number;
  pointerId: number;
  currentTarget: {
    setPointerCapture(pointerId: number): void;
    releasePointerCapture(pointerId: number): void;
  };
};
const SLIDER_TRACK = 6;
const SLIDER_THUMB = 28;

export interface SliderProps {
  label?: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange?: (n: number) => void;
}
export function Slider({ label, value, min = 0, max = 100, step = 1, onChange }: SliderProps) {
  const trackRef = React.useRef<SliderTrackEl | null>(null);
  const draggingRef = React.useRef(false);
  // Whether the value change now arriving came from the touch that started the press (a tap, which
  // springs) rather than from the finger moving (which tracks 1:1).
  const tapRef = React.useRef(false);
  const fillRef = React.useRef<{ style: Record<string, string> } | null>(null);
  const pctRef = React.useRef(0);
  const safeValue = Number.isFinite(value) ? value : min;
  const lastEmittedRef = React.useRef(safeValue);

  // Raw pointer position -> quantized value; only calls `onChange` when the quantized result
  // actually moves (keeps the last emitted value in `lastEmittedRef` so a sub-step jitter
  // doesn't spam identical onChange calls).
  const commit = (clientX: number) => {
    const track = trackRef.current;
    if (!track) return;
    const rect = track.getBoundingClientRect();
    const pct = rect.width > 0 ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) : 0;
    const raw = min + pct * (max - min);
    const stepped = Math.round((raw - min) / step) * step + min;
    const next = Math.min(max, Math.max(min, stepped));
    if (next !== lastEmittedRef.current) {
      lastEmittedRef.current = next;
      if (onChange) onChange(next);
    }
  };
  const release = (e: SliderPointerEvent) => {
    tapRef.current = false;
    if (!draggingRef.current) return;
    draggingRef.current = false;
    e.currentTarget.releasePointerCapture(e.pointerId);
    emitUiEvent('press', label ?? 'slider');
  };

  const clampedValue = Math.min(max, Math.max(min, safeValue));
  const pct = max > min ? ((clampedValue - min) / (max - min)) * 100 : 0;
  pctRef.current = pct;
  // The fill ends under the thumb wherever the spring has it.
  const { ref: thumbRef } = useSlideSpring(clampedValue, {
    immediate: () => draggingRef.current && !tapRef.current,
    follow: (offset) => {
      const fill = fillRef.current;
      if (fill) fill.style.width = offset === 0 ? `${pctRef.current}%` : `calc(${pctRef.current}% + ${offset}px)`;
    },
  });

  const touchArea = React.createElement(
    'div',
    {
      role: 'slider',
      'aria-label': label,
      'aria-valuenow': clampedValue,
      'aria-valuemin': min,
      'aria-valuemax': max,
      style: {
        boxSizing: 'border-box',
        width: '100%',
        height: `${touchTarget()}px`,
        padding: `0 ${SLIDER_THUMB / 2}px`,
        display: 'flex',
        alignItems: 'center',
        touchAction: 'none',
        cursor: 'pointer',
        ...CONTROL_RESET,
      },
      onPointerDown: (e: SliderPointerEvent) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        draggingRef.current = true;
        tapRef.current = true;
        commit(e.clientX);
      },
      onPointerMove: (e: SliderPointerEvent) => {
        if (!draggingRef.current) return;
        tapRef.current = false;
        commit(e.clientX);
      },
      onPointerUp: release,
      onPointerCancel: release,
    },
    React.createElement(
      'div',
      {
        ref: trackRef,
        style: {
          position: 'relative',
          flexGrow: 1,
          height: `${SLIDER_TRACK}px`,
          borderRadius: radius('full'),
          background: color('border'),
        },
      },
      React.createElement('div', {
        ref: (node: unknown) => {
          fillRef.current = node && typeof node === 'object' && 'style' in node ? (node as { style: Record<string, string> }) : null;
        },
        style: {
          position: 'absolute',
          left: 0,
          top: 0,
          bottom: 0,
          width: `${pct}%`,
          background: color('primary'),
          borderRadius: radius('full'),
        },
      }),
      React.createElement('div', {
        ref: thumbRef,
        style: {
          position: 'absolute',
          width: `${SLIDER_THUMB}px`,
          height: `${SLIDER_THUMB}px`,
          borderRadius: radius('full'),
          background: color('thumb'),
          boxShadow: raisedShadow(),
          left: `calc(${pct}% - ${SLIDER_THUMB / 2}px)`,
          top: `${(SLIDER_TRACK - SLIDER_THUMB) / 2}px`,
        },
      }),
    ),
  );

  if (!label) return touchArea;
  const body = textSize('body');
  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column' } },
    React.createElement(
      'div',
      {
        style: {
          display: 'flex',
          flexDirection: 'row',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          columnGap: space('md'),
          fontSize: body.size,
          lineHeight: body.line,
        },
      },
      React.createElement('span', { style: { color: textColor('text'), ...LONG_WORDS } }, label),
      React.createElement('span', { style: { color: textColor('text-muted'), ...TABULAR_NUMS } }, String(value)),
    ),
    touchArea,
  );
}

// ── SegmentedControl ──────────────────────────────────────────────────────────
// A `fill` capsule 36 high with a `thumb` under the selected option, labels `callout` 600 in `text`.
// Like the Stepper, the capsule is drawn behind buttons that are the platform's target high. The one
// thumb slides between options on the rAF spring (M15), so a quick second tap turns it around.
// From 135% text (system.md §6) the options take a line each in an r-lg track, every line as high as
// the tallest, and the thumb slides down and up instead.
const SEGMENT_VISUAL = LAYOUT.minHitVisual;
const SEGMENT_INSET = 2;

interface SegmentProps {
  option: string;
  selected: boolean;
  onSelect: () => void;
  label: TypeStyle;
  target: number;
}
function Segment({ option, selected, onSelect, label, target }: SegmentProps) {
  const { ref, ...press } = usePressMotion('button');
  return React.createElement(
    'button',
    {
      type: 'button',
      role: 'radio',
      'aria-checked': selected,
      ref,
      ...press,
      onClick: onSelect,
      style: {
        position: 'relative',
        flex: '1 1 0',
        minWidth: 0,
        margin: 0,
        minHeight: `${target}px`,
        padding: `${space('sm')} ${space('md')}`,
        ...(stacks() ? LONG_WORDS : {}),
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        border: 'none',
        background: 'transparent',
        fontFamily: FONT,
        ...label,
        color: textColor('text'),
        cursor: 'pointer',
        ...CONTROL_RESET,
      },
    },
    option,
  );
}

export interface SegmentedControlProps {
  options: string[];
  value: string;
  onChange?: (s: string) => void;
}
export function SegmentedControl({ options, value, onChange }: SegmentedControlProps) {
  const target = touchTarget();
  const stacked = stacks();
  // How far the track sits inside the control: a line of its own is a full target already.
  const trackInset = stacked ? 0 : (target - SEGMENT_VISUAL) / 2;
  const label = typeStyle('callout', WEIGHT.semibold);
  const dark = activeTheme().scheme === 'dark';
  const selected = options.indexOf(value);
  const { ref: thumbRef } = useSlideSpring(selected, { axis: stacked ? 'y' : 'x' });
  const inner = `(100% - ${SEGMENT_INSET * 2}px)`;
  const slotStart = `calc(${SEGMENT_INSET}px + ${inner} * ${selected} / ${options.length})`;
  const slotSize = `calc(${inner} / ${options.length})`;
  const thumbPlace = stacked
    ? { top: slotStart, height: slotSize, left: `${SEGMENT_INSET}px`, right: `${SEGMENT_INSET}px`, borderRadius: `${RADII.lg.radius - SEGMENT_INSET}px` }
    : { left: slotStart, width: slotSize, top: `${trackInset + SEGMENT_INSET}px`, bottom: `${trackInset + SEGMENT_INSET}px`, borderRadius: radius('full') };
  return React.createElement(
    'div',
    {
      role: 'radiogroup',
      style: {
        position: 'relative',
        ...(stacked
          ? { display: 'grid', gridAutoRows: '1fr', padding: `${SEGMENT_INSET}px` }
          : { display: 'flex', flexDirection: 'row', minHeight: `${target}px`, padding: `0 ${SEGMENT_INSET}px` }),
        boxSizing: 'border-box',
      },
    },
    React.createElement('div', {
      key: 'capsule',
      style: {
        position: 'absolute',
        left: 0,
        right: 0,
        top: `${trackInset}px`,
        bottom: `${trackInset}px`,
        borderRadius: radius(stacked ? 'lg' : 'full'),
        background: color('fill'),
      },
    }),
    selected === -1
      ? null
      : React.createElement('span', {
          key: 'thumb',
          ref: thumbRef,
          style: {
            position: 'absolute',
            ...thumbPlace,
            background: color('thumb'),
            boxShadow: dark ? 'none' : raisedShadow(),
          },
        }),
    ...options.map((option, i) =>
      React.createElement(Segment, {
        key: `${i}:${option}`,
        option,
        selected: i === selected,
        label,
        target,
        onSelect: () => {
          emitUiEvent('press', option);
          if (onChange) onChange(option);
        },
      }),
    ),
  );
}

// ── Stepper ───────────────────────────────────────────────────────────────────
// Label at the start; at the end a `fill` capsule 36 high holding minus, the tabular value and plus.
// Each button is 44 wide and as tall as the platform's touch target, so the capsule is the visual
// and the box around it is the target (system.md §7.2). A tap steps as it ends, so a finger that scrolls
// the page from here changes nothing; holding steps at 400 ms and goes on at 8 a second; a button at its
// bound is disabled.
const STEPPER_VISUAL_HEIGHT = LAYOUT.minHitVisual;
const STEPPER_BUTTON_WIDTH = 44;
/** The capsule's fill above and below the value's line, together, at the default text size; the capsule
 *  grows with the value to keep it. */
const STEPPER_VALUE_ROOM = STEPPER_VISUAL_HEIGHT - TYPE_SCALE.title3.lineHeight;
/** How long a press is held before it steps by itself, and the repeat period (8 a second). */
export const STEPPER_HOLD_MS = 400;
export const STEPPER_REPEAT_MS = 125;

export interface StepperProps {
  label?: string;
  value: number;
  onChange: (n: number) => void;
  min?: number;
  max?: number;
  step?: number;
}

/** How far the value's digits roll when it changes (M15). */
const DIGIT_ROLL_PX = 6;

/** Roll the value in from below when it rises and from above when it falls (M15). Under Reduce
 *  Motion the new value is simply there. */
function useDigitRoll(value: number): (node: unknown) => void {
  const element = React.useRef<unknown>(null);
  const was = React.useRef(value);
  React.useLayoutEffect(() => {
    const previous = was.current;
    was.current = value;
    const el = motionElement(element.current);
    if (!el || previous === value || reduceMotion()) return;
    const from = value > previous ? DIGIT_ROLL_PX : -DIGIT_ROLL_PX;
    play(el, 'roll', [{ transform: `translateY(${from}px)`, opacity: 0 }, { transform: 'none', opacity: 1 }], springTiming('snappy'));
  }, [value]);
  return React.useCallback((node: unknown) => {
    element.current = node;
  }, []);
}

/** A stepper's minus or plus: an icon button that repeats while held. */
function StepButton({ direction, disabled, props }: { direction: 1 | -1; disabled: boolean; props: Record<string, unknown> }) {
  const { ref, ...press } = usePressMotion('icon', !disabled);
  return React.createElement('button', { ...joinHandlers(props, press), ref, disabled }, React.createElement(Glyph, { name: direction === 1 ? 'plus' : 'minus', sizePx: 20 }));
}

/** Decimal places of `step`, so repeated steps never accumulate float error (0.1 + 0.2). */
function decimalsOf(step: number): number {
  const text = String(step);
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : text.length - dot - 1;
}

export function Stepper({ label, value, onChange, min = 0, max, step = 1 }: StepperProps) {
  const safeStep = Number.isFinite(step) && step > 0 ? step : 1;
  const upper = max !== undefined && Number.isFinite(max) ? max : Infinity;
  const current = Number.isFinite(value) ? value : min;
  const latest = React.useRef(current);
  latest.current = current;
  const rollRef = useDigitRoll(current);
  const repeat = React.useRef<{ hold?: ReturnType<typeof setTimeout>; tick?: ReturnType<typeof setInterval> }>({});
  /** The press now ending was held and has stepped, so its click is no step. */
  const held = React.useRef(false);

  const stop = React.useCallback(() => {
    clearTimeout(repeat.current.hold);
    clearInterval(repeat.current.tick);
    repeat.current = {};
  }, []);
  React.useEffect(() => stop, [stop]);

  const stepBy = (direction: 1 | -1): boolean => {
    const raw = latest.current + direction * safeStep;
    const next = Math.min(upper, Math.max(min, Number(raw.toFixed(decimalsOf(safeStep)))));
    if (next === latest.current) return false;
    latest.current = next;
    onChange(next);
    return true;
  };

  const startHold = (direction: 1 | -1, name: string): void => {
    stop();
    held.current = false;
    unlessDragged(stop);
    const tick = (): void => {
      if (!stepBy(direction)) stop();
    };
    repeat.current.hold = setTimeout(() => {
      held.current = true;
      emitUiEvent('press', label ?? name);
      repeat.current.tick = setInterval(tick, STEPPER_REPEAT_MS);
      tick();
    }, STEPPER_HOLD_MS);
  };

  const button = (direction: 1 | -1) => {
    const disabled = direction === 1 ? current >= upper : current <= min;
    const name = direction === 1 ? 'Increase' : 'Decrease';
    return React.createElement(StepButton, {
      key: name,
      direction,
      disabled,
      props: {
        type: 'button',
        'aria-label': name,
        onPointerDown: () => {
          if (!disabled) startHold(direction, name);
        },
        onPointerUp: stop,
        onPointerLeave: stop,
        onPointerCancel: stop,
        // A click with no pointer (`detail` 0: a keyboard, a screen reader) ends no hold.
        onClick: (e: { detail: number }) => {
          const afterHold = held.current && e.detail !== 0;
          held.current = false;
          if (disabled || afterHold) return;
          emitUiEvent('press', label ?? name);
          stepBy(direction);
        },
        style: {
          position: 'relative',
          boxSizing: 'border-box',
          width: `${STEPPER_BUTTON_WIDTH}px`,
          height: '100%',
          padding: 0,
          border: 'none',
          background: 'transparent',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: disabled ? color('text-3') : textColor('text'),
          cursor: disabled ? 'default' : 'pointer',
          touchAction: 'manipulation',
          ...CONTROL_RESET,
        },
      },
    });
  };

  const valueSize = textSize('subtitle');
  const visual = Math.max(STEPPER_VISUAL_HEIGHT, Number.parseFloat(valueSize.line) + STEPPER_VALUE_ROOM);
  const target = Math.max(touchTarget(), visual);
  const group = React.createElement(
    'div',
    {
      role: 'spinbutton',
      'aria-label': label,
      'aria-valuenow': current,
      'aria-valuemin': min,
      ...(upper === Infinity ? {} : { 'aria-valuemax': upper }),
      style: {
        position: 'relative',
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        height: `${target}px`,
        // Its own width, never stretched across a Stack.
        width: 'max-content',
        flexShrink: 0,
      },
    },
    React.createElement('div', {
      key: 'capsule',
      style: {
        position: 'absolute',
        left: 0,
        right: 0,
        top: `${(target - visual) / 2}px`,
        height: `${visual}px`,
        borderRadius: radius('full'),
        background: color('fill'),
      },
    }),
    button(-1),
    React.createElement(
      'span',
      {
        key: 'value',
        ref: rollRef,
        style: {
          position: 'relative',
          display: 'inline-block',
          minWidth: '2ch',
          textAlign: 'center',
          fontSize: valueSize.size,
          lineHeight: valueSize.line,
          letterSpacing: valueSize.tracking,
          fontWeight: weight(valueSize.weight),
          color: textColor('text'),
          ...TABULAR_NUMS,
        },
      },
      String(current),
    ),
    button(1),
  );
  if (!label) return group;
  const body = textSize('body');
  // The label wraps beside the capsule, which goes under it only for a word too long for what is left;
  // from 135% a label that no longer fits beside it on one line is above it at once (system.md §6).
  return React.createElement(
    'div',
    {
      style: {
        display: 'flex',
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: `${space('xs')} ${space('md')}`,
        fontSize: body.size,
        lineHeight: body.line,
        color: textColor('text'),
      },
    },
    React.createElement('span', { style: stacks() ? LONG_WORDS : WORDS_BESIDE }, label),
    group,
  );
}

// ── Field shell (DateInput, Picker) ───────────────────────────────────────────
// The field anatomy (`fieldBox`) drawn around the value, with the platform's own control
// laid over it fully transparent: a tap lands on the native element and opens the native picker or
// list, while no native chrome ever shows. Pure SDK styles; nothing in the sandbox changes.
interface FieldShellProps {
  label?: string;
  /** The text the field shows; absent = the placeholder, in `text-muted`. */
  shown?: string;
  placeholder: string;
  leadingIcon?: string;
  trailingIcon?: string;
  /** The transparent native control, given its overlay style by the shell. */
  renderNative: (overlay: Record<string, unknown>, focus: { onFocus: () => void; onBlur: () => void }) => React.ReactElement;
}

function FieldShell({ label, shown, placeholder, leadingIcon, trailingIcon, renderNative }: FieldShellProps) {
  const [focused, setFocused] = React.useState(false);
  const surface = useGroupSurface();
  const body = textSize('body');
  const overlay = {
    position: 'absolute',
    top: 0,
    left: 0,
    width: '100%',
    height: '100%',
    margin: 0,
    padding: 0,
    border: 'none',
    opacity: 0,
    fontSize: body.size,
    cursor: 'pointer',
    WebkitAppearance: 'none',
    appearance: 'none',
    ...TAP_RESET,
  };
  const icon = (name: string, key: string) =>
    React.createElement(Glyph, { key, name, sizePx: 20, colorValue: textColor('text-muted') });
  const field = React.createElement(
    'div',
    {
      style: {
        ...fieldBox(focused, surface),
        position: 'relative',
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        gap: space('sm'),
      },
    },
    ...(leadingIcon ? [icon(leadingIcon, 'leading')] : []),
    React.createElement(
      'span',
      {
        key: 'shown',
        style: {
          flexGrow: 1,
          minWidth: 0,
          color: shown === undefined ? textColor('text-muted') : textColor('text'),
          ...(shown === undefined ? {} : TABULAR_NUMS),
        },
      },
      shown ?? placeholder,
    ),
    ...(trailingIcon ? [icon(trailingIcon, 'trailing')] : []),
    React.cloneElement(
      renderNative(overlay, { onFocus: () => setFocused(true), onBlur: () => setFocused(false) }),
      { key: 'native' },
    ),
  );
  return labelled(label, field);
}

// ── DateInput ─────────────────────────────────────────────────────────────────
// The value is epoch milliseconds (the storage `date` field's own shape) or null when unset. `date`
// mode stores local midnight of the picked day; `time` keeps the value's day (today when unset);
// `datetime` stores the picked local minute.
export type DateInputMode = 'date' | 'time' | 'datetime';

export interface DateInputProps {
  label?: string;
  value: number | null;
  onChange: (ms: number | null) => void;
  mode?: DateInputMode;
}

const NATIVE_TYPE: Readonly<Record<DateInputMode, string>> = { date: 'date', time: 'time', datetime: 'datetime-local' };
const DATE_FORMAT: Readonly<Record<DateInputMode, Intl.DateTimeFormatOptions>> = {
  date: { dateStyle: 'medium' },
  time: { timeStyle: 'short' },
  datetime: { dateStyle: 'medium', timeStyle: 'short' },
};
const DATE_PLACEHOLDER: Readonly<Record<DateInputMode, string>> = {
  date: 'Choose a date',
  time: 'Choose a time',
  datetime: 'Choose a date and time',
};

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** `ms` in the native control's own value format, read in local time. */
function nativeValue(ms: number, mode: DateInputMode): string {
  const d = new Date(ms);
  const day = `${String(d.getFullYear()).padStart(4, '0')}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (mode === 'date') return day;
  if (mode === 'time') return time;
  return `${day}T${time}`;
}

/** Local time of a calendar day and minute, valid for every year (no two-digit year mapping). */
function localMs(year: number, month: number, day: number, hours: number, minutes: number): number {
  const d = new Date(0);
  d.setFullYear(year, month - 1, day);
  d.setHours(hours, minutes, 0, 0);
  return d.getTime();
}

/** The native control's value as epoch ms; null when cleared, undefined when unreadable. */
function msFromNative(text: string, mode: DateInputMode, previous: number | null): number | null | undefined {
  if (text === '') return null;
  const day = /^(\d{4,})-(\d{2})-(\d{2})/.exec(text);
  const time = /(?:^|T)(\d{2}):(\d{2})/.exec(text);
  if (mode === 'date') return day ? localMs(+day[1], +day[2], +day[3], 0, 0) : undefined;
  if (mode === 'time') {
    if (!time) return undefined;
    const base = new Date(previous !== null && Number.isFinite(previous) ? previous : Date.now());
    return localMs(base.getFullYear(), base.getMonth() + 1, base.getDate(), +time[1], +time[2]);
  }
  return day && time ? localMs(+day[1], +day[2], +day[3], +time[1], +time[2]) : undefined;
}

export function DateInput({ label, value, onChange, mode = 'date' }: DateInputProps) {
  const safeMode: DateInputMode = own(NATIVE_TYPE, mode) ? mode : 'date';
  const has = typeof value === 'number' && Number.isFinite(value);
  return React.createElement(FieldShell, {
    label,
    shown: has ? new Intl.DateTimeFormat(undefined, DATE_FORMAT[safeMode]).format(new Date(value)) : undefined,
    placeholder: DATE_PLACEHOLDER[safeMode],
    leadingIcon: safeMode === 'time' ? 'clock' : 'calendar',
    renderNative: (overlay, focus) =>
      React.createElement('input', {
        type: NATIVE_TYPE[safeMode],
        'aria-label': label ?? DATE_PLACEHOLDER[safeMode],
        value: has ? nativeValue(value, safeMode) : '',
        onChange: (e: { target: { value: string } }) => {
          const next = msFromNative(e.target.value, safeMode, has ? value : null);
          if (next === undefined) return;
          emitUiEvent('press', label ?? 'date');
          onChange(next);
        },
        ...focus,
        style: overlay,
      }),
  });
}

// ── Picker ────────────────────────────────────────────────────────────────────
// One choice from a list, through the platform's own list (a transparent native `select` over the
// field). For two to four short options a `SegmentedControl` reads better.
export interface PickerProps {
  label?: string;
  options: string[];
  value: string;
  onChange: (s: string) => void;
  placeholder?: string;
}

export function Picker({ label, options, value, onChange, placeholder = 'Choose one' }: PickerProps) {
  const list = Array.isArray(options) ? options.map(String) : [];
  const chosen = list.includes(value);
  return React.createElement(FieldShell, {
    label,
    shown: chosen ? value : undefined,
    placeholder,
    trailingIcon: 'chevron-down',
    renderNative: (overlay, focus) =>
      React.createElement(
        'select',
        {
          'aria-label': label ?? placeholder,
          value: chosen ? value : '',
          onChange: (e: { target: { value: string } }) => {
            emitUiEvent('press', label ?? 'picker');
            onChange(e.target.value);
          },
          ...focus,
          style: overlay,
        },
        ...(chosen ? [] : [React.createElement('option', { key: 'placeholder', value: '', disabled: true }, placeholder)]),
        // Keyed by position too: two equal options are still two rows.
        ...list.map((option, i) => React.createElement('option', { key: `${i}:${option}`, value: option }, option)),
      ),
  });
}
