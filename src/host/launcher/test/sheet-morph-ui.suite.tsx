/** M6 Composer → Describe and M5 Leave it running (system.md §4.4), with their Reduce Motion pairs
 *  (§4.5): the making sheet grows out of a place on Home and goes back into it (`SheetAnchor`), its
 *  plate set out from and landing on the place's measured rect, the place's face still where it is,
 *  the card fading in only once the plate covers it and out before the plate shrinks inside it; a close mid-way turns back from where it is, a
 *  tap on the place mid-close reopens it; the Making page's ember leads it into the tile's ember, one
 *  ember on every frame, in the light it had. */
import React, { useState } from 'react';
import TestRenderer from 'react-test-renderer';
import { View } from 'react-native';
import { Harness } from './harness';
import { COPY } from '../copy';
import { COMPOSER_ANCHOR, COMPOSER_BAR, ComposerBar } from '../ComposerBar';
import MakingPage from '../MakingPage';
import { MakingSheet } from '../MakingSheet';
import { AppTile } from '../../ui/AppTile';
import { gridLayout } from '../../ui/AppTile-geometry';
import { Ember } from '../../ui/Ember';
import { measured as measuredPlace, SheetAnchors, tileAnchor, usePlace, type PlaceRef } from '../../ui/SheetAnchor';
import { Text } from '../../ui/Text';
import { useTokens } from '../../ui/tokens';
import { emberLook, springConfig, textAt, timingOf } from '../../ui/tokens-pure';
import { Platform, StyleSheet, accessibilitySettings, emitAccessibility, holdModalDismissals, windowMetrics } from './native-host';
import { pan, type PanConfig } from './native-gesture-handler';
import { animations, elapse, elapseSprings, frameStyles, holdAnimations, holdHops, holdReactions, holdWrites, isStep, jsThreadReads, measuredRect, measureWarnings, measuring, onUi, ReduceMotion, runningAnimations } from './native-reanimated';
import { androidBack, button, captureTimeouts, hostType, isHost, press, renderScreen, textOf, unmountScreen } from './react-screen';
import { EXIT_CEILING_MS } from '../../ui/OverlayModal';

type Tree = TestRenderer.ReactTestRenderer;
type Node = TestRenderer.ReactTestInstance;
type Style = Record<string, unknown>;
type Rect = { x: number; y: number; width: number; height: number; pageX: number; pageY: number };
const flat = (node: Node): Style => (StyleSheet.flatten(node.props.style) ?? {}) as Style;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const close = (a: number, b: number) => Math.abs(a - b) < 1e-6;
const run = (fn: () => void) => TestRenderer.act(async () => { fn(); });

const MORPH = springConfig('morph');
const SMOOTH = springConfig('smooth');
const FADE_OUT_MS = timingOf('fadeOut').duration;

const RUN = 'run-1';
const rect = (pageX: number, pageY: number, width: number, height: number): Rect => ({ x: 0, y: 0, width, height, pageX, pageY });
/** The sheet's frame fills the window; the capsule, the tile, its ember and the Making page's 128 sit
 *  where a phone draws them. */
const FRAME = rect(0, 0, 390, 844);
const CAPSULE = rect(16, 760, 358, COMPOSER_BAR.height);
const TILE = rect(40, 120, 64, 64);
const TILE_EMBER = rect(60, 140, 24, 24);
const MAKING_EMBER = rect(131, 150, 128, 128);

/** Every host view's ref holds its element, so `measure` can tell the places apart. */
const nodeMock = (element: React.ReactElement) => ({ element });
function placeOf(node: unknown): Rect | undefined {
  const { props } = (node as { element: React.ReactElement<Record<string, unknown>> }).element;
  const style = (StyleSheet.flatten(props.style) ?? {}) as Style;
  if (style.justifyContent === 'flex-end' && style.flex === 1) return FRAME;
  if (style.minHeight === COMPOSER_BAR.height) return CAPSULE;
  if (props.collapsable === false && React.isValidElement(props.children) && props.children.type === Ember) return TILE_EMBER;
  if (props.collapsable === false && typeof props.onLayout === 'function' && props.style == null) return TILE;
  if (style.width === 128 && style.height === 128) return MAKING_EMBER;
  return undefined;
}

/** The sheet a test opens on, or none. */
type Start = 'describe' | 'making' | null;

/** Home's composer and one tile being made, and the making sheet over them: Describe begun from the
 *  composer, or the run's Making page. `hosted` false: what the sheet was in has left the screen. */
function Rig({ start, activity, hosted = true }: Readonly<{ start: Start; activity: number; hosted?: boolean }>) {
  useTokens();
  const [page, setPage] = useState(start);
  const node =
    page === 'making' ? (
      <MakingPage name="Tea" changing={false} words="A tea timer" stage="generate" delivering={false} signals={null} now={0} activity={activity} onStop={() => {}} />
    ) : (
      <View>
        <Text type="body">Describe it</Text>
      </View>
    );
  return (
    <SheetAnchors>
      <AppTile layout={gridLayout(390, textAt(1))} name="Tea" state="making" tint="slate" glyph="circle" activity={activity} onPress={() => setPage('making')} onLongPress={() => {}} anchor={tileAnchor(RUN)} />
      <ComposerBar onPress={() => setPage('describe')} />
      {hosted ? (
        <View>
          <MakingSheet content={page ? { key: page, node } : null} onClose={() => setPage(null)} anchor={page === 'making' ? tileAnchor(RUN) : COMPOSER_ANCHOR} />
        </View>
      ) : null}
    </SheetAnchors>
  );
}

async function reduceMotion(on: boolean): Promise<void> {
  accessibilitySettings.reduceMotion = on;
  await TestRenderer.act(async () => emitAccessibility('reduceMotionChanged', on));
}

/** Home under `start` (Reduce Motion `reduced`), every motion so far at rest, then motion held. */
async function rig(start: Start, reduced = false, activity = 0.5) {
  measuring.rectOf = placeOf;
  const tree = await renderScreen(<Rig start={start} activity={activity} />, { createNodeMock: nodeMock });
  await reduceMotion(reduced);
  animations.splice(0);
  const release = holdAnimations();
  return { tree, release };
}
/** The capsule laid out at its resting size, as the phone reports it once. */
async function laidOut(tree: Tree): Promise<void> {
  const capsule = tree.root.findAll((n) => typeof n.type === 'string' && typeof n.props.onLayout === 'function' && flat(n).minHeight === COMPOSER_BAR.height)[0];
  await TestRenderer.act(async () => capsule.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: CAPSULE.width, height: CAPSULE.height } } }));
}
async function leave(tree: Tree, release: () => void): Promise<void> {
  await run(release);
  await reduceMotion(false);
  await unmountScreen(tree);
  measuring.rectOf = null;
}

const modal = (tree: Tree) => tree.root.findAll(isHost('Modal'))[0] as Node | undefined;
const inside = (node: Node, ancestor: Node) => {
  for (let up: Node | null = node; up; up = up.parent) if (up === ancestor) return true;
  return false;
};
/** How a node is drawn: every view above it fades it, and the scales above it. */
function seen(node: Node) {
  let opacity = 1;
  const scales: Record<string, number>[] = [];
  for (let up: Node | null = node; up; up = up.parent) {
    if (typeof up.type !== 'string') continue;
    const style = flat(up);
    opacity *= (style.opacity as number | undefined) ?? 1;
    for (const step of (style.transform as Record<string, number>[] | undefined) ?? []) if ('scale' in step || 'scaleX' in step || 'scaleY' in step) scales.push(step);
  }
  return { opacity, scales };
}
const transformOf = (node: Node) => Object.assign({}, ...((flat(node).transform as Record<string, number>[] | undefined) ?? [])) as Record<string, number>;
/** The leaf plate: the one childless view in the sheet painted as the card is, shadow and all. */
const plate = (tree: Tree) => tree.root.findAll((n) => hostType(n) === 'Animated.View' && n.children.length === 0 && 'width' in flat(n) && 'boxShadow' in flat(n))[0] ?? null;
/** The place's face, which takes the place's tap while the sheet goes back into it. */
const faceTap = (tree: Tree) => tree.root.findAll((n) => hostType(n) === 'Pressable' && n.props.importantForAccessibility === 'no-hide-descendants')[0] ?? null;
const face = (tree: Tree) => {
  for (let up = faceTap(tree)?.parent ?? null; up; up = up.parent) if (hostType(up) === 'Animated.View') return up;
  return null;
};
/** The sheet's card: the first animated view in the part of the sheet a screen reader is held in. */
const card = (tree: Tree) => tree.root.findAll((n) => typeof n.type === 'string' && n.props.accessibilityViewIsModal === true)[0]?.findAll((n) => hostType(n) === 'Animated.View')[0];
/** How far the plate is from the place (0) to the card (1), read off its width. */
const grownOf = (tree: Tree, from: Rect) => ((flat(plate(tree)!).width as number) - from.width) / (FRAME.width - from.width);
const embersIn = (tree: Tree) => {
  const m = modal(tree);
  return tree.root.findAll((n) => hostType(n) === 'RadialGradient' && n.props.cy === '74%').filter((n) => m !== undefined && inside(n, m) && seen(n).opacity > 0);
};
/** The ember the sheet leads with, as drawn, if it draws one. */
function lead(tree: Tree) {
  const view = tree.root.findAll((n) => hostType(n) === 'Animated.View' && flat(n).position === 'absolute' && flat(n).top === 0 && flat(n).left === 0 && n.props.pointerEvents === 'none' && n.findAll((c) => hostType(c) === 'RadialGradient').length > 0)[0];
  if (view === undefined) return null;
  const at = transformOf(view);
  return { node: view, opacity: flat(view).opacity as number, translateX: at.translateX, scale: at.scale };
}
const springsTo = (to: number, config: object) => animations.filter((a) => isStep(a) && a.kind === 'spring' && a.to === to && same({ ...a.config, velocity: undefined }, { ...config, velocity: undefined }));
const composerButton = (tree: Tree) => tree.root.findAll((n) => hostType(n) === 'Pressable' && n.props.accessibilityLabel === COPY.homeComposerPlaceholder)[0];
const tileButton = (tree: Tree) => tree.root.findAll((n) => hostType(n) === 'Pressable' && n.props.delayLongPress !== undefined)[0];
const sheetDrag = (tree: Tree) => tree.root.findAll((n) => hostType(n) === 'GestureDetector')[0].props.gesture;
/** No transform in the sheet's window stretches a shape one way more than the other. */
const uniform = (tree: Tree) => {
  const m = modal(tree);
  return m === undefined || m.findAll((n) => typeof n.type === 'string').every((n) => !('scaleX' in transformOf(n)) && !('scaleY' in transformOf(n)));
};

/** The card as the phone lays it out, `CARD_HEIGHT` tall at the bottom of the window. */
const CARD_HEIGHT = 600;
async function cardLaidOut(tree: Tree): Promise<void> {
  await TestRenderer.act(async () => card(tree).props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: FRAME.width, height: CARD_HEIGHT } } }));
}
/** One frame of the sheet as drawn: how much of the card shows, and whether a drawn plate covers the
 *  card's rect (where its translation puts it), read off the plate's own style. */
function frameOf(tree: Tree) {
  const shown = seen(card(tree)).opacity;
  const p = plate(tree);
  const ps = p ? flat(p) : null;
  const drawn = ps !== null && ((ps.opacity as number | undefined) ?? 1) > 0 && ((ps.width as number | undefined) ?? 0) > 0;
  const top = FRAME.height - CARD_HEIGHT + ((transformOf(card(tree)).translateY as number | undefined) ?? 0);
  let covers = false;
  if (drawn && p) {
    const at = transformOf(p);
    const [x, y, w, hgt] = [at.translateX, at.translateY, ps.width as number, ps.height as number];
    covers = ps.opacity === 1 && x <= 1e-6 && y <= top + 1e-6 && x + w >= FRAME.width - 1e-6 && y + hgt >= top + CARD_HEIGHT - 1e-6;
  }
  return { shown, drawn, covers };
}
/** Runs 16 ms frames (springs and timings alike) until `until` holds or `frames` have passed, calling
 *  `each` on every frame. */
async function frames(tree: Tree, count: number, each: (f: ReturnType<typeof frameOf>) => void, until: () => boolean = () => false): Promise<void> {
  for (let i = 0; i < count && !until(); i++) {
    await run(() => { elapseSprings(16); elapse(16); });
    if (modal(tree) === undefined) return;
    each(frameOf(tree));
  }
}

/** Checks every frame: wherever any of the card shows over a plate, or shows only in part, the plate
 *  covers it. Counts the frames the card showed in part and the plate was smaller than the card. */
const coveredOnly = (h: Harness, where: string, parts: { partly: number; grew: number }) => (f: ReturnType<typeof frameOf>) => {
  if (f.shown > 0 && f.shown < 1) parts.partly += 1;
  if (f.drawn && !f.covers) parts.grew += 1;
  h.ok(!(f.shown > 0 && (f.drawn || f.shown < 1) && !f.covers), `${where}: the card (${f.shown.toFixed(2)}) shows only over a plate that covers it`);
};
const fadesOn = (to: number, token: 'fadeIn' | 'fadeOut') => animations.some((a) => isStep(a) && a.kind === 'timing' && a.to === to && a.config?.duration === timingOf(token).duration);

/** M5 by X, checked frame by frame: all the way into the tile (`none`), or turned back by a tap on the
 *  tile while the card fades out (`fading`) or while the plate shrinks (`shrinking`). */
async function closeIntoTile(h: Harness, turn: 'none' | 'fading' | 'shrinking'): Promise<void> {
  const { tree, release } = await rig('making');
  try {
    await run(release);
    await cardLaidOut(tree);
    animations.splice(0);
    const hold = holdAnimations();
    await press(button(tree, COPY.sheetClose));
    const parts = { partly: 0, grew: 0 };
    const check = coveredOnly(h, `M5 ${turn}`, parts);
    check(frameOf(tree));
    if (turn === 'none') {
      await frames(tree, 120, check);
      h.ok(fadesOn(0, 'fadeOut') && parts.partly > 0 && parts.grew > 5, `M5: the card faded out on fade-out (${parts.partly} frames), then the plate shrank (${parts.grew} frames)`);
      h.eq(modal(tree), undefined, 'M5: in the tile, the sheet has left');
    } else {
      await frames(tree, turn === 'fading' ? 3 : Math.ceil(FADE_OUT_MS / 16) + 8, check);
      const at = frameOf(tree);
      const caught = turn === 'fading' ? at.shown > 0 && at.shown < 1 : at.shown === 0 && at.drawn && !at.covers;
      h.ok(caught, `M5 ${turn}: caught where the turn is meant (${at.shown.toFixed(2)})`);
      await press(faceTap(tree)!);
      await frames(tree, 120, check, () => seen(card(tree)).opacity === 1 && !frameOf(tree).drawn);
      h.ok(modal(tree) !== undefined && seen(card(tree)).opacity === 1, `M5 ${turn}: turned back, the card shows whole`);
    }
    await run(hold);
  } finally { await leave(tree, release); }
}

/** A close (`closeIt`) of the making sheet over Home (`start`), in 16 ms frames until its window hides,
 *  or, `ending` given, with hops to the JS thread held from that frame on and three frames run past it
 *  before they are let go. How many frames ran, how often the sheet's frame and the Making page's
 *  ember (views in the window) were measured before and after `ending`, and, held: the hops waiting,
 *  the window still up, a spring still running, and the window gone once the hops ran. */
async function closeFrames(start: 'making' | 'describe', closeIt: (tree: Tree) => Promise<void>, ending: number | null) {
  const { tree, release } = await rig(start);
  const reported = holdModalDismissals();
  const seenSoFar = { frames: 0, before: 0, after: 0, waiting: 0, up: false, still: false, gone: false };
  let hops: ReturnType<typeof holdHops> | null = null;
  try {
    await run(release);
    await cardLaidOut(tree);
    let past = false;
    measuring.rectOf = (node) => {
      const at = placeOf(node);
      if (at === FRAME || at === MAKING_EMBER) seenSoFar[past ? 'after' : 'before'] += 1;
      return at;
    };
    const hold = holdAnimations();
    await closeIt(tree);
    while (seenSoFar.frames < 120 && modal(tree)?.props.visible === true && seenSoFar.frames !== ending) {
      if (seenSoFar.frames + 1 === ending) hops = holdHops();
      await run(() => { elapseSprings(16); elapse(16); });
      seenSoFar.frames += 1;
    }
    if (hops) {
      past = true;
      seenSoFar.waiting = hops.waiting();
      seenSoFar.up = modal(tree)?.props.visible === true;
      for (let i = 0; i < 3; i++) await run(() => { elapseSprings(16); elapse(16); stylesOnUi(tree); });
      seenSoFar.still = runningAnimations() > 0;
      const held = hops;
      hops = null;
      await run(held.release);
      seenSoFar.gone = modal(tree)?.props.visible !== true;
    }
    await run(hold);
    return seenSoFar;
  } finally {
    if (hops) await run(hops.release);
    await run(reported);
    await leave(tree, release);
  }
}
/** The frame after four consecutive frames `[a, b, c, d]` of a critically damped spring on equal
 *  frames, (α + β·n)·qⁿ: `ca − b²` and `db − c²` are −β²·q^(2n) one frame apart, so their ratio is q²,
 *  and the next frame is 2q·d − q²·c. */
function carriedOn([a, b, c, d]: readonly number[]): number {
  const q = Math.sqrt((d * b - c * c) / (c * a - b * b));
  return 2 * q * d - q * q * c;
}
/** A UI frame of the plate's and the face's styles, whatever they read last. */
function stylesOnUi(tree: Tree): void {
  for (const node of [plate(tree), face(tree)]) if (node) frameStyles(node.props.style);
}

/** What the sheet over Home shows, as a test sets it: a page, and the place it grows out of. */
interface Showing {
  readonly page: string | null;
  readonly anchor?: string;
}
const MAKING_PAGE: Showing = { page: 'making', anchor: tileAnchor(RUN) };
const FAILURE_PAGE: Showing = { page: 'failure' };
const PLAN_PAGE: Showing = { page: 'plan', anchor: COMPOSER_ANCHOR };

/** Home's composer and tile (`tile` false: it has left Home), and the making sheet showing `showing`. */
function Steered({ showing, tile, onClose }: Readonly<{ showing: Showing; tile: boolean; onClose: () => void }>) {
  useTokens();
  return (
    <SheetAnchors>
      {tile ? <AppTile layout={gridLayout(390, textAt(1))} name="Tea" state="making" tint="slate" glyph="circle" activity={0.5} onPress={() => {}} onLongPress={() => {}} anchor={tileAnchor(RUN)} /> : null}
      <ComposerBar onPress={() => {}} />
      <MakingSheet content={showing.page === null ? null : { key: showing.page, node: <Text type="body">{showing.page}</Text> }} onClose={onClose} anchor={showing.anchor} />
    </SheetAnchors>
  );
}

/** Home with no sheet, steered by the test with motion held: what it shows, whether the tile is there,
 *  and 16 ms frames. A close by any route takes the page away, as the shell does. */
async function steered(reduced = false) {
  measuring.rectOf = placeOf;
  let showing: Showing = { page: null };
  let tile = true;
  let tree!: Tree;
  const draw = () => <Steered showing={showing} tile={tile} onClose={() => { showing = { page: null }; tree.update(draw()); }} />;
  const show = (next: Showing) => {
    showing = next;
    return TestRenderer.act(async () => tree.update(draw()));
  };
  tree = await renderScreen(draw(), { createNodeMock: nodeMock });
  await reduceMotion(reduced);
  const release = holdAnimations();
  const reactions = holdReactions();
  return {
    tree,
    show,
    wanted: () => showing.page !== null,
    tileThere: (there: boolean) => {
      tile = there;
      return TestRenderer.act(async () => tree.update(draw()));
    },
    pass: async (count: number) => {
      for (let i = 0; i < count; i++) await run(() => { elapseSprings(16); elapse(16); reactions.frame(); });
    },
    leave: async () => {
      await run(reactions.release);
      await leave(tree, release);
    },
  };
}
type Steering = Awaited<ReturnType<typeof steered>>;

/** What a person sees of the sheet at rest: its card whole at its place under a full scrim, or no
 *  window at all. Anything else is a dimmed screen nobody can use. */
function restOf(tree: Tree): 'open' | 'gone' | string {
  if (modal(tree) === undefined) return 'gone';
  const scrims = tree.root.findAll((n) => hostType(n) === 'Animated.View' && flat(n).backgroundColor !== undefined && flat(n).position === 'absolute' && flat(n).top === 0 && flat(n).right === 0);
  const [opacity, y, scrim] = [seen(card(tree)).opacity, transformOf(card(tree)).translateY, seen(scrims[0]).opacity];
  return opacity === 1 && Math.abs(y) < 1e-6 && scrim === 1 ? 'open' : `up with its card at opacity ${opacity}, ${y} from its place, the scrim at ${scrim}`;
}
/** Longer than any entrance or exit, in 16 ms frames. */
const SETTLED = 150;

/** How far a press moves before it is a drag (system.md §4.3): the card follows from there. */
const DRAG_SLOP = 10;
const dragAt = (translationY: number) => ({ translationX: 0, translationY, velocityX: 0, velocityY: 0 });
/** The drag that `node` is drawn in. */
function gestureOver(node: Node): PanConfig {
  for (let up = node.parent; up; up = up.parent) if (hostType(up) === 'GestureDetector') return up.props.gesture;
  throw new Error('no drag over it');
}
/** The drag of the card's header, inside the part a screen reader is held in. */
const headerGesture = (tree: Tree): PanConfig => card(tree).findAll((n) => hostType(n) === 'GestureDetector')[0].props.gesture;
/** A finger that has pulled the card `down` points and has not let go. */
const heldAt = (gesture: PanConfig, down: number) =>
  run(() => {
    gesture.onBegin!(dragAt(0));
    gesture.onActivate!(dragAt(DRAG_SLOP));
    gesture.onUpdate!(dragAt(DRAG_SLOP + down));
  });

/** A repeatable stream of numbers from 0 to 1 (Lehmer's generator). */
function randomFrom(seed: number): () => number {
  const modulus = 2 ** 31 - 1;
  let state = seed * 7919;
  return () => {
    state = (state * 48271) % modulus;
    return state / modulus;
  };
}

/** A walk of `steps` random moves over the sheet, a random number of frames apart, told as it goes. */
async function randomWalk(s: Steering, next: () => number, steps: number): Promise<string[]> {
  const told: string[] = [];
  const pick = <T,>(from: readonly T[]) => from[Math.floor(next() * from.length)];
  let reduced = false;
  const moves: Record<string, () => Promise<unknown>> = {
    making: () => s.show(MAKING_PAGE),
    failure: () => s.show(FAILURE_PAGE),
    plan: () => s.show(PLAN_PAGE),
    ready: () => s.show({ page: 'ready' }),
    close: () => s.show({ page: null }),
    'close and making in one go': async () => { await s.show({ page: null }); await s.show(MAKING_PAGE); },
    'tile gone': () => s.tileThere(false),
    'tile back': () => s.tileThere(true),
    'Reduce Motion turned': () => {
      reduced = !reduced;
      return reduceMotion(reduced);
    },
    'plate dragged and let go': async () => {
      const shape = modal(s.tree) && plate(s.tree);
      if (!shape || !s.wanted()) return;
      for (let up = shape.parent; up; up = up.parent) {
        if (hostType(up) !== 'GestureDetector') continue;
        const { gesture } = up.props;
        const down = pick([30, 200]);
        await TestRenderer.act(async () => pan(gesture, [15, down], pick([0, 1500])));
        return;
      }
    },
  };
  for (let i = 0; i < steps; i++) {
    const move = pick(Object.keys(moves));
    const wait = Math.floor(next() * 30);
    told.push(`${move}, ${wait} frames`);
    await moves[move]();
    await s.pass(wait);
  }
  return told;
}

export async function runSheetMorphUiTests(h: Harness): Promise<void> {
  await h.test('a sheet that is up ends with its card seen whole: Making replaced by Failure while it still grows out of its tile (a retry refused at once) goes on growing out of the tile and shows the failure, on both platforms, at every moment of the growth', async () => {
    const previousOs = Platform.OS;
    try {
      for (const os of ['android', 'ios'] as const) {
        Platform.OS = os;
        for (const after of [0, 1, 6, 15, 25, 45, 60]) {
          const s = await steered();
          try {
            await s.show(MAKING_PAGE);
            await cardLaidOut(s.tree);
            await s.pass(after);
            const drawn = frameOf(s.tree).drawn;
            await s.show(FAILURE_PAGE);
            h.eq(frameOf(s.tree).drawn, drawn, `${os}, ${after} frames in: the plate does not vanish with the page it grew for`);
            await s.pass(SETTLED);
            h.eq(restOf(s.tree), 'open', `${os}, ${after} frames in: the failure is seen`);
            h.ok(textOf(card(s.tree)).includes('failure'), `${os}, ${after} frames in: on the card`);
            await press(button(s.tree, COPY.sheetClose));
            await s.pass(SETTLED);
            h.eq(restOf(s.tree), 'gone', `${os}, ${after} frames in: and it closes`);
          } finally { await s.leave(); }
        }
      }
    } finally { Platform.OS = previousOs; }
  });

  await h.test('a sheet still growing for a page that was replaced closes back into the place it was growing from', async () => {
    const s = await steered();
    try {
      await s.show(MAKING_PAGE);
      await cardLaidOut(s.tree);
      await s.pass(6);
      await s.show(FAILURE_PAGE);
      const was = grownOf(s.tree, TILE);
      await press(button(s.tree, COPY.sheetClose));
      await s.pass(2);
      const now = grownOf(s.tree, TILE);
      h.ok(was > 0 && was < 1 && now < was + 0.05 && springsTo(0, SMOOTH).length === 1, `back into the tile from where it was (${was.toFixed(2)} → ${now.toFixed(2)})`);
      await s.pass(SETTLED);
      h.eq(restOf(s.tree), 'gone', 'and it has left');
    } finally { await s.leave(); }
  });

  await h.test('a sheet whose place leaves Home while it grows out of it (the tile went with its change), or before its first frame, shows its card at once, where it rests, and never waits unseen', async () => {
    for (const after of [0, 6]) {
      const s = await steered();
      try {
        await s.show(MAKING_PAGE);
        await cardLaidOut(s.tree);
        await s.pass(after);
        h.eq(seen(card(s.tree)).opacity, 0, `${after} frames in, the card waits`);
        await s.tileThere(false);
        await s.pass(Math.ceil(timingOf('fadeIn').duration / 16) + 1);
        h.eq(seen(card(s.tree)).opacity, 1, `${after} frames in: the tile gone, it has faded in`);
        await s.pass(SETTLED);
        h.eq(restOf(s.tree), 'open', `${after} frames in: and rests open`);
      } finally { await s.leave(); }
    }
  });

  await h.test('a sheet closed and reopened in quick turns, on a page with no place and then on one with a place, stays open, whatever the frame of each turn: a fade-out taken back never shrinks the plate after it', async () => {
    for (const closed of [6, 7, 8, 9]) {
      for (const open of [12, 18, 25]) {
        for (const again of [2, 4, 6]) {
          const s = await steered();
          try {
            await s.show(MAKING_PAGE);
            await cardLaidOut(s.tree);
            // The card shows whole, the growth's spring a hair past its end and still running.
            await s.pass(48);
            await s.show({ page: null });
            await s.pass(closed);
            await s.show({ page: 'ready' });
            await s.pass(2);
            await s.show(MAKING_PAGE);
            await s.pass(open);
            await s.show({ page: null });
            await s.pass(again);
            await s.show(MAKING_PAGE);
            await s.pass(SETTLED);
            h.eq(restOf(s.tree), 'open', `closed ${closed} frames, open ${open}, closed ${again}: open`);
          } finally { await s.leave(); }
        }
      }
    }
  });

  await h.test('a sheet reopened in the instant its close begins, before any frame has seen it leaving, stays open: the close’s fade does not run on under it', async () => {
    const s = await steered();
    try {
      await s.show(MAKING_PAGE);
      await cardLaidOut(s.tree);
      await s.pass(SETTLED);
      const writes = holdWrites();
      await s.show({ page: null });
      await s.show(MAKING_PAGE);
      await run(writes.release);
      await s.pass(SETTLED);
      h.eq(restOf(s.tree), 'open', 'open');
    } finally { await s.leave(); }
  });

  await h.test('a drag on the growing plate whose view goes before the finger lifts (its place left Home) lets the card back to its place', async () => {
    const s = await steered();
    try {
      await s.show(MAKING_PAGE);
      await cardLaidOut(s.tree);
      await s.pass(6);
      await heldAt(gestureOver(plate(s.tree)!), 500);
      await s.tileThere(false);
      await s.pass(SETTLED);
      h.eq(restOf(s.tree), 'open', 'open, at its place');
    } finally { await s.leave(); }
  });

  await h.test('a card held by its header stays under the finger while the page changes to one with no place to grow from (Making’s build lands), whose plate goes, and goes on with the finger', async () => {
    for (const next of [{ page: 'ready' }, FAILURE_PAGE]) {
      const s = await steered();
      try {
        await s.show(MAKING_PAGE);
        await cardLaidOut(s.tree);
        await s.pass(SETTLED);
        await heldAt(headerGesture(s.tree), 200);
        const held = transformOf(card(s.tree)).translateY;
        await s.show(next);
        h.eq(plate(s.tree), null, `${next.page}: the plate has gone`);
        const seenAt: number[] = [];
        for (let i = 0; i < 12; i++) {
          await s.pass(1);
          seenAt.push(transformOf(card(s.tree)).translateY);
        }
        h.eq([held, ...new Set(seenAt)], [200, 200], `${next.page}: it has not moved from under the finger`);
        const header = headerGesture(s.tree);
        await run(() => header.onUpdate!(dragAt(DRAG_SLOP + 212)));
        h.eq(transformOf(card(s.tree)).translateY, 212, `${next.page}: the finger moves it on`);
        await run(() => header.onDeactivate!({ ...dragAt(DRAG_SLOP + 60), canceled: false }));
        await s.pass(SETTLED);
        h.eq(restOf(s.tree), 'open', `${next.page}: let go, it is back at its place`);
      } finally { await s.leave(); }
    }
  });

  await h.test('a card held by its header when the text size changes, which draws the sheet anew, goes back to its place: the finger’s release never comes', async () => {
    const s = await steered();
    try {
      await s.show(FAILURE_PAGE);
      await cardLaidOut(s.tree);
      await s.pass(SETTLED);
      await heldAt(headerGesture(s.tree), 200);
      h.eq(transformOf(card(s.tree)).translateY, 200, 'held');
      windowMetrics.fontScale = 1.5;
      await s.show(FAILURE_PAGE);
      await cardLaidOut(s.tree);
      await s.pass(SETTLED);
      h.eq(restOf(s.tree), 'open', 'open, at its place');
    } finally {
      windowMetrics.fontScale = 1;
      await s.leave();
    }
  });

  await h.test('whatever the order of pages, places, closes, drags and Reduce Motion, however few frames apart, a sheet comes to rest open and seen, or gone (random walks from fixed seeds)', async () => {
    const previousOs = Platform.OS;
    try {
      for (let seed = 1; seed <= 100; seed++) {
        Platform.OS = seed % 2 ? 'ios' : 'android';
        const s = await steered();
        try {
          const told = await randomWalk(s, randomFrom(seed), 8);
          await s.pass(SETTLED);
          h.eq(restOf(s.tree), s.wanted() ? 'open' : 'gone', `seed ${seed}, ${Platform.OS}: ${told.join('; ')}`);
        } finally { await s.leave(); }
      }
    } finally { Platform.OS = previousOs; }
  });

  await h.test('M6: tapping the composer grows the sheet out of the capsule on morph, from its measured rect to the card, the placeholder still where it was, the card fading in at the end', async () => {
    const { tree, release } = await rig(null);
    try {
      await press(composerButton(tree));
      await run(() => elapseSprings(0));
      h.eq(springsTo(1, MORPH).length, 1, 'one growth, on the morph spring');
      const at = transformOf(plate(tree)!);
      h.eq([at.translateX, at.translateY, flat(plate(tree)!).width, flat(plate(tree)!).height], [CAPSULE.pageX, CAPSULE.pageY, CAPSULE.width, CAPSULE.height], 'the plate sets out on the capsule’s measured rect');
      h.eq(flat(plate(tree)!).borderBottomLeftRadius, CAPSULE.height / 2, 'with the capsule’s round ends');
      h.ok(textOf(face(tree)!).includes(COPY.homeComposerPlaceholder) && seen(face(tree)!).opacity === 1, 'the capsule’s face, placeholder and all, is drawn over it');
      h.eq(seen(card(tree)).opacity, 0, 'the card waits unseen');
      const still = [transformOf(face(tree)!).translateX, transformOf(face(tree)!).translateY];
      h.eq(still, [CAPSULE.pageX, CAPSULE.pageY], 'the face sits on the capsule');
      for (const ms of [60, 60, 120]) {
        await run(() => elapseSprings(ms));
        const k = grownOf(tree, CAPSULE);
        h.ok(k > 0 && k < 1, `the plate grows between the capsule and the card (${k.toFixed(2)})`);
        h.eq([transformOf(face(tree)!).translateX, transformOf(face(tree)!).translateY], still, 'the placeholder does not move');
        h.ok(seen(face(tree)!).scales.every((step) => step.scale === 1), 'nor scale');
        h.ok(uniform(tree), 'nothing is stretched');
      }
      await run(release);
      h.ok(flat(plate(tree)!).opacity === 0 && seen(face(tree)!).opacity === 0, 'grown: the plate and the face have gone');
      h.eq(seen(card(tree)).opacity, 1, 'the card shows');
    } finally { await leave(tree, release); }
  });

  await h.test('M6: tapped, the capsule is drawn pressed and Android measures it so; the face, laid out at the capsule’s size, sits exactly on the capsule as drawn', async () => {
    const { tree, release } = await rig(null);
    const scale = 0.97;
    const pressed = rect(CAPSULE.pageX + (CAPSULE.width * (1 - scale)) / 2, CAPSULE.pageY + (CAPSULE.height * (1 - scale)) / 2, CAPSULE.width * scale, CAPSULE.height * scale);
    try {
      await laidOut(tree);
      measuring.rectOf = (node) => (placeOf(node) === CAPSULE ? pressed : placeOf(node));
      await press(composerButton(tree));
      await run(() => elapseSprings(0));
      const at = transformOf(face(tree)!);
      const drawn = [at.translateX, at.translateY, CAPSULE.width * at.scale, CAPSULE.height * at.scale];
      h.ok(flat(face(tree)!).transformOrigin === 'left top' && drawn.every((v, i) => close(v, [pressed.pageX, pressed.pageY, pressed.width, pressed.height][i])), `the face covers the pressed capsule (${drawn.map((v) => v.toFixed(2)).join(', ')})`);
    } finally { await leave(tree, release); }
  });

  await h.test('M6: a swipe down mid-growth turns it back into the bar on smooth, from where it has got to', async () => {
    const { tree, release } = await rig(null);
    try {
      await press(composerButton(tree));
      await run(() => elapseSprings(120));
      const was = grownOf(tree, CAPSULE);
      await TestRenderer.act(async () => pan(sheetDrag(tree), [40, 120, 200], 1500));
      h.eq(springsTo(0, SMOOTH).length, 1, 'back into the bar on smooth');
      await run(() => elapseSprings(16));
      const now = grownOf(tree, CAPSULE);
      h.ok(now < was + 0.05 && now > was - 0.25, `from where it was (${was.toFixed(2)} → ${now.toFixed(2)}), not from either end`);
      await run(release);
      h.eq(modal(tree), undefined, 'the sheet has left once it is back in the bar');
    } finally { await leave(tree, release); }
  });

  await h.test('M6: mid-growth, before any of the card shows (a view not seen takes no touch), the plate, the shape seen, takes the drag: a swipe down on it turns the sheet back into the bar', async () => {
    const { tree, release } = await rig(null);
    try {
      await press(composerButton(tree));
      await run(() => elapseSprings(120));
      const was = grownOf(tree, CAPSULE);
      h.ok(was > 0.05 && was < 0.95 && seen(card(tree)).opacity === 0, `mid-growth, the card not seen yet (${was.toFixed(2)})`);
      const shape = plate(tree)!;
      let detector: Node | null = null;
      for (let up = shape.parent; up && detector === null; up = up.parent) if (hostType(up) === 'GestureDetector') detector = up;
      h.ok(detector !== null && shape.props.pointerEvents !== 'none' && detector.props.gesture.enabled !== false, 'the plate takes touches, in a drag of its own');
      await TestRenderer.act(async () => pan(detector!.props.gesture, [40, 120, 200], 1500));
      h.eq(springsTo(0, SMOOTH).length, 1, 'a swipe down on it goes back into the bar on smooth');
      await run(release);
      h.eq(modal(tree), undefined, 'and the sheet has left');
    } finally { await leave(tree, release); }
  });

  await h.test('M6 and M5: nothing of the card draws outside the plate — it fades in on fade-in only once the plate covers it, and out on fade-out before the plate shrinks inside it, turns mid-way included', async () => {
    // M6 open, then a swipe down mid-growth.
    {
      const { tree, release } = await rig(null);
      try {
        await press(composerButton(tree));
        await cardLaidOut(tree);
        const parts = { partly: 0, grew: 0 };
        await frames(tree, 120, coveredOnly(h, 'M6 open', parts), () => seen(card(tree)).opacity === 1 && !frameOf(tree).drawn);
        h.ok(parts.grew > 5 && parts.partly > 0, `M6 open: the plate grew over frames (${parts.grew}) and the card faded in over frames (${parts.partly})`);
        h.ok(fadesOn(1, 'fadeIn') && seen(card(tree)).opacity === 1, 'M6 open: the card faded in on fade-in and shows whole');
      } finally { await leave(tree, release); }
    }
    {
      const { tree, release } = await rig(null);
      try {
        await press(composerButton(tree));
        await cardLaidOut(tree);
        await frames(tree, 6, coveredOnly(h, 'M6 growing', { partly: 0, grew: 0 }));
        await TestRenderer.act(async () => pan(sheetDrag(tree), [40, 120, 200], 1500));
        await frames(tree, 120, coveredOnly(h, 'M6 swiped back mid-growth', { partly: 0, grew: 0 }));
        h.eq(modal(tree), undefined, 'M6 swiped back: in the bar, the sheet has left');
      } finally { await leave(tree, release); }
    }
    // M5 close by X, then turns: a tap on the tile while the card fades out, and while the plate shrinks.
    for (const turn of ['none', 'fading', 'shrinking'] as const) await closeIntoTile(h, turn);
  });

  await h.test('M6 under Reduce Motion: the composer cross-fades the sheet in, nothing grows (the pair: without it, it grows on morph)', async () => {
    for (const reduced of [false, true]) {
      const { tree, release } = await rig(null, reduced);
      try {
        await press(composerButton(tree));
        await run(() => elapseSprings(0));
        h.eq([springsTo(1, MORPH).length > 0, plate(tree) !== null], [!reduced, !reduced], reduced ? 'Reduce Motion: no growth, no plate' : 'motion: it grows');
        if (reduced) h.ok(animations.some((a) => isStep(a) && a.kind === 'timing' && a.to === 1 && a.config?.duration === timingOf('fadeIn').duration && a.config?.reduceMotion === ReduceMotion.Never), 'it fades in over fade-in');
      } finally { await leave(tree, release); }
    }
  });

  await h.test('M5: closing the Making sheet by X or by back shrinks it on smooth into its tile’s measured rect, the ember first, one ember on every frame', async () => {
    for (const route of ['x', 'back'] as const) {
      const { tree, release } = await rig('making');
      try {
        await run(release);
        animations.splice(0);
        const hold = holdAnimations();
        if (route === 'x') await press(button(tree, COPY.sheetClose));
        else await androidBack(tree);
        await run(() => elapseSprings(0));
        h.eq(springsTo(0, SMOOTH).length, 0, `${route}: the plate waits while the card fades out`);
        await run(() => elapse(FADE_OUT_MS));
        h.eq(springsTo(0, SMOOTH).length, 1, `${route}: then goes back into the tile on smooth`);
        for (const ms of [16, 50, 80, 120, 200]) {
          await run(() => elapseSprings(ms));
          const k = grownOf(tree, TILE);
          const l = lead(tree)!;
          const e = Math.min(1, (1 - k) / 0.6);
          const cx = MAKING_EMBER.pageX + MAKING_EMBER.width / 2 + (TILE_EMBER.pageX + TILE_EMBER.width / 2 - MAKING_EMBER.pageX - MAKING_EMBER.width / 2) * e;
          h.ok(l !== null && close(l.translateX + MAKING_EMBER.width / 2, cx) && close(l.scale, 1 + (TILE_EMBER.width / MAKING_EMBER.width - 1) * e), `${route}: the ember is ${(e * 100).toFixed(0)}% of the way to the tile’s ember while the sheet is ${((1 - k) * 100).toFixed(0)}% of the way`);
          h.ok(e > 1 - k || e === 1, `${route}: the ember leads`);
          h.eq(embersIn(tree).length, 1, `${route}: one ember seen`);
          h.ok(uniform(tree), `${route}: nothing is stretched`);
        }
        await run(hold);
        h.eq(modal(tree), undefined, `${route}: in the tile, the sheet has left`);
      } finally { await leave(tree, release); }
    }
  });

  await h.test('M5 and M6: the sheet’s window hides on the frame the plate is seen back in its place (every edge within half a point, the card gone), not ~0.35 s later when the smooth spring formally ends: a presented window takes every touch on the screen (by X into the tile, by a drag into the capsule)', async () => {
    const cases: [string, 'making' | 'describe', Rect, (tree: Tree) => Promise<void>][] = [
      ['M5 by X', 'making', TILE, (tree) => press(button(tree, COPY.sheetClose))],
      ['M6 by a drag', 'describe', CAPSULE, (tree) => TestRenderer.act(async () => pan(sheetDrag(tree), [40, 120, 200], 1500))],
    ];
    for (const [name, start, place, closeIt] of cases) {
      const { tree, release } = await rig(start);
      const reported = holdModalDismissals();
      try {
        await run(release);
        await cardLaidOut(tree);
        const hold = holdAnimations();
        await closeIt(tree);
        // How far the plate as drawn is from the place, at its furthest edge; null while none is drawn.
        const gap = () => {
          const p = plate(tree);
          if (p === null || seen(card(tree)).opacity > 0 || ((flat(p).width as number | undefined) ?? 0) <= 0) return null;
          const at = transformOf(p);
          const [w, ht] = [flat(p).width as number, flat(p).height as number];
          const edges = [at.translateX - place.pageX, at.translateY - place.pageY, at.translateX + w - place.pageX - place.width, at.translateY + ht - place.pageY - place.height];
          return Math.max(...edges.map(Math.abs));
        };
        const steps: { visible: boolean; gap: number | null; still: boolean }[] = [];
        for (let i = 0; i < 120 && steps.at(-1)?.visible !== false; i++) {
          await run(() => { elapseSprings(16); elapse(16); });
          steps.push({ visible: modal(tree)?.props.visible === true, gap: gap(), still: runningAnimations() > 0 });
        }
        const hidden = steps.findIndex((f) => !f.visible);
        h.ok(hidden > 5 && steps.slice(0, hidden).every((f) => f.gap === null || f.gap > 0.5), `${name}: the window stays up on every frame the plate is still on its way (${hidden} frames)`);
        // The frame the exit ends on draws no plate (nothing in the window is measured from then on), so
        // where it got to is carried on from the frames drawn before it: the gap follows the smooth
        // spring, critically damped, so on equal frames it is (a + b·n)·qⁿ, and four drawn frames give
        // the next one. Carried onto the last drawn frame it must hit it; onto the hidden one, it is
        // within half a point, short only of rounding (one frame early it is more than half a point).
        const drawn = steps.slice(Math.max(0, hidden - 5), Math.max(0, hidden)).map((f) => f.gap);
        const tail = drawn.length === 5 && drawn.every((g): g is number => g !== null) ? drawn : null;
        const check = tail && carriedOn(tail.slice(0, 4));
        const next = tail && carriedOn(tail.slice(1));
        const rounding = 1e-9;
        h.ok(tail !== null && check !== null && Math.abs(check - tail[4]) <= rounding, `${name}: the drawn gaps follow the spring, carried on to the last drawn one (${JSON.stringify(tail)}, carried on: ${check})`);
        h.ok(hidden >= 0 && steps[hidden].still && next !== null && next <= 0.5 + rounding, `${name}: and hides on the first frame it is in its place, its spring still formally running (${JSON.stringify(steps.slice(Math.max(0, hidden - 2), hidden + 1))}, carried on: ${next})`);
        await run(hold);
      } finally {
        await run(reported);
        await leave(tree, release);
      }
    }
  });

  await h.test('M5 and M6: from the frame the exit lands on, while the JS thread has yet to hear it and take the window down, no UI frame measures a view in the sheet’s window (on a phone React takes the window out of the shadow tree before its places’ `on` turns false on the UI thread, and a frame in between got null and a Reanimated `LayoutMetrics` warning), by X into the tile and by a drag into the capsule', async () => {
    const cases: [string, 'making' | 'describe', (tree: Tree) => Promise<void>][] = [
      ['M5 by X', 'making', (tree) => press(button(tree, COPY.sheetClose))],
      ['M6 by a drag', 'describe', (tree) => TestRenderer.act(async () => pan(sheetDrag(tree), [40, 120, 200], 1500))],
    ];
    for (const [name, start, closeIt] of cases) {
      const ends = await closeFrames(start, closeIt, null);
      h.ok(ends.frames > 5, `${name}: unheld, the window hides on frame ${ends.frames}`);
      const held = await closeFrames(start, closeIt, ends.frames);
      h.ok(held.waiting > 0 && held.up && held.before > 0, `${name}: held from that frame on, the exit ended with the window still up, the frames on its way having measured the window (${held.before})`);
      h.ok(held.still, `${name}: its spring still runs on the frames after`);
      h.eq(held.after, 0, `${name}: and not one of them measured a view in the window`);
      h.ok(held.gone, `${name}: once the JS thread hears the end, the window goes`);
    }
  });

  await h.test('M6 and M5 on Android: an exit that outruns the overlay’s ceiling (a slow phone) has its window taken down mid-way, and no UI frame of the plate and the face, which run on until the UI thread hears they stopped, measures a view that left the tree with it', async () => {
    const cases: [string, 'describe' | 'making'][] = [['M6 by X', 'describe'], ['M5 by X', 'making']];
    const previousOs = Platform.OS;
    Platform.OS = 'android';
    try {
      for (const [name, start] of cases) {
        const timers = captureTimeouts();
        const { tree, release } = await rig(start);
        let writes: ReturnType<typeof holdWrites> | null = null;
        let hold: (() => void) | null = null;
        try {
          await run(release);
          await cardLaidOut(tree);
          hold = holdAnimations();
          await press(button(tree, COPY.sheetClose));
          for (let i = 0; i < 3; i++) await run(() => { elapseSprings(16); elapse(16); });
          const running = [plate(tree), face(tree)].map((node) => node?.props.style);
          h.ok(modal(tree) !== undefined && running.every((style) => style !== undefined), `${name}: mid-way out, the window is up with its plate and face`);
          measureWarnings.unattached = 0;
          measureWarnings.outOfTree = 0;
          let inWindow = 0;
          measuring.rectOf = (node) => {
            const at = placeOf(node);
            if (at === FRAME || at === MAKING_EMBER) inWindow += 1;
            return at;
          };
          writes = holdWrites();
          await TestRenderer.act(async () => timers.fire(EXIT_CEILING_MS));
          h.eq(modal(tree), undefined, `${name}: the ceiling took the window down`);
          for (let i = 0; i < 3; i++) await run(() => { elapseSprings(16); elapse(16); for (const style of running) frameStyles(style); });
          h.eq([inWindow, measureWarnings], [0, { unattached: 0, outOfTree: 0 }], `${name}: the frames before the UI thread hears of it measure no view of the window, and Reanimated warns of nothing`);
        } finally {
          if (writes) await run(writes.release);
          if (hold) await run(hold);
          timers.restore();
          await leave(tree, release);
        }
      }
    } finally { Platform.OS = previousOs; }
  });

  await h.test('M6: a sheet closed all the way into the capsule grows out of it again when the composer is tapped once more, the plate and the face drawn on the capsule as it sets out', async () => {
    const { tree, release } = await rig(null);
    try {
      await press(composerButton(tree));
      await run(release);
      await cardLaidOut(tree);
      const hold = holdAnimations();
      await press(button(tree, COPY.sheetClose));
      for (let i = 0; i < 120 && modal(tree) !== undefined; i++) await run(() => { elapseSprings(16); elapse(16); });
      h.eq(modal(tree), undefined, 'closed: the sheet has left');
      await run(hold);
      const again = holdAnimations();
      await press(composerButton(tree));
      await run(() => elapseSprings(0));
      const p = plate(tree);
      const at = p ? transformOf(p) : null;
      h.eq(at && [at.translateX, at.translateY, flat(p!).width, flat(p!).opacity], [CAPSULE.pageX, CAPSULE.pageY, CAPSULE.width, 0], 'the plate sets out on the capsule’s measured rect again');
      h.ok(face(tree) !== null && seen(face(tree)!).opacity === 1, 'with the capsule’s face drawn over it');
      await run(() => elapseSprings(60));
      h.ok(flat(plate(tree)!).opacity as number > 0 && grownOf(tree, CAPSULE) > 0, 'and grows from there, drawn');
      await run(again);
    } finally { await leave(tree, release); }
  });

  await h.test('M6: a drag of the open sheet measures nothing on the UI thread: the plate, hidden under a card shown whole, runs on every frame the card moves (its style captures the card’s place) and never measures its place', async () => {
    const { tree, release } = await rig(null);
    try {
      await press(composerButton(tree));
      await run(release);
      await cardLaidOut(tree);
      h.ok(seen(card(tree)).opacity === 1 && flat(plate(tree)!).opacity === 0, 'open: the card shows whole, the plate is hidden');
      const measured: unknown[] = [];
      measuring.rectOf = (node) => {
        measured.push(placeOf(node));
        return placeOf(node);
      };
      const drag = sheetDrag(tree);
      const at = (translationY: number) => ({ translationX: 0, translationY, velocityX: 0, velocityY: 0 });
      const plateFrames: { plate: Record<string, unknown>; cardY: number }[] = [];
      await TestRenderer.act(async () => {
        drag.onBegin(at(0));
        drag.onActivate(at(20));
        for (const y of [40, 80, 120]) {
          drag.onUpdate(at(y));
          const cardAt = (frameStyles(card(tree).props.style).transform as Record<string, number>[])[0];
          plateFrames.push({ plate: frameStyles(plate(tree)!.props.style), cardY: cardAt.translateY });
        }
        drag.onDeactivate({ ...at(120), canceled: false });
      });
      h.eq(plateFrames.map((f) => [f.cardY, f.plate.opacity]), [[20, 0], [60, 0], [100, 0]], 'the drag moved the card 1:1 past the slop, the plate hidden under it');
      h.eq(measured, [], 'and the plate measured nothing on its frames');
    } finally { await leave(tree, release); }
  });

  await h.test('M5: tapping the tile while the sheet shrinks into it reverses it on morph, from where it has got to', async () => {
    const { tree, release } = await rig('making');
    try {
      await run(release);
      animations.splice(0);
      const hold = holdAnimations();
      await press(button(tree, COPY.sheetClose));
      await run(() => elapse(FADE_OUT_MS));
      await run(() => elapseSprings(150));
      const was = grownOf(tree, TILE);
      h.ok(was > 0.05 && was < 0.95, `mid-way (${was.toFixed(2)})`);
      await press(faceTap(tree)!);
      h.eq(springsTo(1, MORPH).length, 1, 'it grows back on morph');
      await run(() => elapseSprings(16));
      const now = grownOf(tree, TILE);
      h.ok(now > was - 0.25 && now < was + 0.25, `from where it was (${was.toFixed(2)} → ${now.toFixed(2)})`);
      await run(hold);
      h.ok(modal(tree) !== undefined && seen(card(tree)).opacity === 1, 'open again');
      h.eq(embersIn(tree).length, 1, 'the Making page’s own ember is back, alone');
    } finally { await leave(tree, release); }
  });

  await h.test('M5: the ember leaves the Making page in the light it is drawn in there, so it neither brightens nor dims on the way', async () => {
    const { tree, release } = await rig('making', false, 0.1);
    try {
      await run(release);
      animations.splice(0);
      const hold = holdAnimations();
      // The stream picks up: the Making ember's light is on its way up, part way along its spring.
      await TestRenderer.act(async () => tree.update(<Rig start="making" activity={1} />));
      await run(() => elapseSprings(150));
      // The body's own layer: the nearest animated view above its gradient.
      const body = (n: Node) => {
        for (let up = n.parent; up; up = up.parent) if (hostType(up) === 'Animated.View') return flat(up).opacity as number;
        return NaN;
      };
      const own = embersIn(tree)[0];
      const drawn = body(own);
      h.ok(drawn < emberLook('working', 1).body - 0.05, `the Making ember is still on its way up (${drawn.toFixed(3)})`);
      await press(button(tree, COPY.sheetClose));
      await run(() => { elapse(1); elapseSprings(1); });
      const led = embersIn(tree)[0];
      h.ok(inside(led, lead(tree)!.node), 'the ember seen is the one leading');
      h.ok(Math.abs(body(led) - drawn) < 1e-3, `it sets out in the light it had (${drawn.toFixed(3)} → ${body(led).toFixed(3)})`);
      await run(hold);
    } finally { await leave(tree, release); }
  });

  await h.test('M6 and M5: a parent that takes the sheet away mid-spring, growing or shrinking, ends it with no exit of its own, and no UI frame of the plate and the face, which run on until the UI thread hears of it, measures a view that left with it', async () => {
    const opening = (opener: (tree: Tree) => Node) => async (tree: Tree) => {
      await press(opener(tree));
      await cardLaidOut(tree);
    };
    const closing = async (tree: Tree) => {
      await run(() => { elapseSprings(5000); elapse(5000); });
      await cardLaidOut(tree);
      await press(button(tree, COPY.sheetClose));
      await run(() => elapse(FADE_OUT_MS));
    };
    const cases: [string, Start, (tree: Tree) => Promise<void>][] = [
      ['growing out of the composer', null, opening(composerButton)],
      ['growing out of the tile', null, opening(tileButton)],
      ['shrinking into the composer', 'describe', closing],
      ['shrinking into the tile', 'making', closing],
    ];
    for (const [name, start, begin] of cases) {
      const { tree, release } = await rig(start);
      let writes: ReturnType<typeof holdWrites> | null = null;
      try {
        await begin(tree);
        for (let i = 0; i < 4; i++) await run(() => { elapseSprings(16); elapse(16); });
        const running = [plate(tree), face(tree)].map((node) => node?.props.style);
        const grown = grownOf(tree, start === 'making' || name.endsWith('the tile') ? TILE : CAPSULE);
        h.ok(grown > 0 && grown < 1 && running.every((style) => style !== undefined), `${name}: caught mid-spring (${grown.toFixed(2)}) with its plate and face`);
        measureWarnings.unattached = 0;
        measureWarnings.outOfTree = 0;
        let inWindow = 0;
        measuring.rectOf = (node) => {
          const at = placeOf(node);
          if (at === FRAME || at === MAKING_EMBER) inWindow += 1;
          return at;
        };
        for (const style of running) frameStyles(style);
        h.ok(inWindow > 0, `${name}: on the frame before, those styles measured the window`);
        inWindow = 0;
        writes = holdWrites();
        await TestRenderer.act(async () => tree.update(<Rig start={start} activity={0.5} hosted={false} />));
        h.eq(modal(tree), undefined, `${name}: the window went with the parent`);
        const frame = () => run(() => { elapseSprings(16); elapse(16); for (const style of running) frameStyles(style); });
        for (let i = 0; i < 3; i++) await frame();
        await run(writes.release);
        writes = null;
        for (let i = 0; i < 3; i++) await frame();
        h.eq([inWindow, measureWarnings], [0, { unattached: 0, outOfTree: 0 }], `${name}: no frame before or after the UI thread hears of it measures a view of the window, and Reanimated warns of nothing`);
      } finally {
        if (writes) await run(writes.release);
        await leave(tree, release);
      }
    }
  });

  await h.test('M5 under Reduce Motion: a close cross-fades the sheet away, no shrink and no ember travel (the pair: without it, it shrinks on smooth)', async () => {
    for (const reduced of [false, true]) {
      const { tree, release } = await rig('making', reduced);
      try {
        await run(release);
        animations.splice(0);
        const hold = holdAnimations();
        await press(button(tree, COPY.sheetClose));
        await run(() => { elapse(reduced ? 16 : FADE_OUT_MS); elapseSprings(16); });
        const fadeOut = animations.some((a) => isStep(a) && a.kind === 'timing' && a.to === 0 && a.config?.duration === timingOf('fadeOut').duration);
        h.eq([springsTo(0, SMOOTH).length > 0, lead(tree) !== null && lead(tree)!.opacity === 1, fadeOut], [!reduced, !reduced, true], reduced ? 'Reduce Motion: it fades out where it is' : 'motion: the card fades out, then it shrinks, the ember leading');
        await run(hold);
      } finally { await leave(tree, release); }
    }
  });

  await h.test('M6 and M5: no frame of a morph measures a place that is on no view (Reanimated 4.8 logs a warning on each such call, ~60 a second through a morph): the composer, which has no ember place, still grows its sheet from the capsule and takes it back; the tile still grows its sheet and takes it back, the ember leading', async () => {
    const plateAt = (tree: Tree) => {
      const p = plate(tree)!;
      return [transformOf(p).translateX, transformOf(p).translateY, flat(p).width, flat(p).height];
    };
    const opened = (tree: Tree) => () => seen(card(tree)).opacity === 1 && !frameOf(tree).drawn;
    // Describe has no ember to lead with; the Making page leads with its own.
    const cases: [string, Rect, (tree: Tree) => Node, (tree: Tree) => Promise<void>, boolean][] = [
      ['M6, the composer', CAPSULE, composerButton, (tree) => TestRenderer.act(async () => pan(sheetDrag(tree), [40, 120, 200], 1500)), false],
      ['M5, the tile', TILE, tileButton, (tree) => press(button(tree, COPY.sheetClose)), true],
    ];
    for (const [name, place, opener, closeIt, leads] of cases) {
      const { tree, release } = await rig(null);
      try {
        measureWarnings.unattached = 0;
        await press(opener(tree));
        await cardLaidOut(tree);
        await run(() => elapseSprings(0));
        h.eq(plateAt(tree), [place.pageX, place.pageY, place.width, place.height], `${name}: the plate sets out on the place’s measured rect`);
        await frames(tree, 120, () => {}, opened(tree));
        h.ok(opened(tree)(), `${name}: open, the card shows whole`);
        await closeIt(tree);
        let led = 0;
        await frames(tree, 120, () => {
          if ((lead(tree)?.opacity ?? 0) === 1) led += 1;
        });
        h.eq(modal(tree), undefined, `${name}: back in its place, the sheet has left`);
        h.eq(led > 5, leads, `${name}: ${leads ? 'the page’s ember led it in' : 'no ember led it'} (${led} frames)`);
        h.eq(measureWarnings.unattached, 0, `${name}: and not one frame measured a place on no view`);
      } finally { await leave(tree, release); }
    }
  });

  await h.test('a place measures its view on the UI thread while it is on one, and answers null without asking Reanimated (no warning) before it is put on one and once it is taken off', async () => {
    let place!: PlaceRef;
    function Probe({ shown }: Readonly<{ shown: boolean }>) {
      place = usePlace();
      return shown ? <View ref={place.attach} /> : null;
    }
    const tree = await renderScreen(<Probe shown={false} />, { createNodeMock: nodeMock });
    measureWarnings.unattached = 0;
    try {
      const before = onUi(() => measuredPlace(place));
      await TestRenderer.act(async () => tree.update(<Probe shown />));
      const held = onUi(() => measuredPlace(place));
      await TestRenderer.act(async () => tree.update(<Probe shown={false} />));
      const after = onUi(() => measuredPlace(place));
      h.eq([before, held, after, measureWarnings.unattached], [null, measuredRect, null, 0], 'null, then the view’s rect, then null again, and no warning');
    } finally { await unmountScreen(tree); }
  });

  await h.test('a place is never measured on a UI frame that runs before the UI thread has heard the JS thread’s writes: not once React has taken its view out of the tree, not before the ref holds the view, and not after a view put on and taken off at once', async () => {
    let place!: PlaceRef;
    function Probe({ shown }: Readonly<{ shown: boolean }>) {
      place = usePlace();
      return shown ? <View ref={place.attach} /> : null;
    }
    const tree = await renderScreen(<Probe shown />, { createNodeMock: nodeMock });
    measureWarnings.unattached = 0;
    measureWarnings.outOfTree = 0;
    let writes: ReturnType<typeof holdWrites> | null = null;
    try {
      h.eq(onUi(() => measuredPlace(place)), measuredRect, 'on its view, the place measures');
      writes = holdWrites();
      await TestRenderer.act(async () => tree.update(<Probe shown={false} />));
      const removed = onUi(() => measuredPlace(place));
      h.ok(writes.waiting() > 0, 'the JS thread’s writes for the removal are still on their way to the UI thread');
      await run(writes.release);
      writes = holdWrites();
      await TestRenderer.act(async () => tree.update(<Probe shown />));
      const putOn = onUi(() => measuredPlace(place));
      await run(writes.release);
      writes = null;
      const on = onUi(() => measuredPlace(place));
      writes = holdWrites();
      await TestRenderer.act(async () => tree.update(<Probe shown={false} />));
      await TestRenderer.act(async () => tree.update(<Probe shown />));
      await TestRenderer.act(async () => tree.update(<Probe shown={false} />));
      await run(writes.release);
      writes = null;
      const offAgain = onUi(() => measuredPlace(place));
      h.eq([removed, putOn, on, offAgain], [null, null, measuredRect, null], 'null once its view left the tree, null until the ref holds the new view, its rect once it does, null after it was put on and taken off');
      h.eq(measureWarnings, { unattached: 0, outOfTree: 0 }, 'and Reanimated was never asked about a view out of the tree or a ref on none');
    } finally {
      if (writes) await run(writes.release);
      await unmountScreen(tree);
    }
  });

  await h.test('a place asked on the JS thread (a style’s first run, during render) answers null without reading its place’s Synchronizable or any shared value on the JS thread', async () => {
    let place!: PlaceRef;
    function Probe() {
      place = usePlace();
      return <View ref={place.attach} />;
    }
    const tree = await renderScreen(<Probe />, { createNodeMock: nodeMock });
    try {
      const reads = jsThreadReads.count;
      const onJs = measuredPlace(place);
      h.eq([onJs, jsThreadReads.count - reads], [null, 0], 'null, and not one JS-thread read of the place’s Synchronizable');
      h.eq(onUi(() => measuredPlace(place)), measuredRect, 'while on the UI thread the same attached place still measures');
    } finally { await unmountScreen(tree); }
  });
}
