/** M6 Composer → Describe and M5 Leave it running (system.md §4.4), with their Reduce Motion pairs
 *  (§4.5): the making sheet grows out of a place on Home and goes back into it (`SheetAnchor`), carrying
 *  its page the whole way (§4.3 rule 4): the card set out from and landing on the place's measured rect,
 *  scaled with its shape's width and cut to it, the place's face still where it is; a close mid-way turns
 *  back from where it is, a tap on the place mid-close reopens it; the Making page's ember leads it into
 *  the tile's ember, one ember on every frame, in the light it had. */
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
import { useTravelTarget } from '../../ui/TravelLayer';
import { useTokens } from '../../ui/tokens';
import { emberLook, springConfig, textAt, timingOf } from '../../ui/tokens-pure';
import { Platform, StyleSheet, accessibilitySettings, emitAccessibility, holdModalDismissals, windowMetrics } from './native-host';
import { pan, type PanConfig } from './native-gesture-handler';
import { animations, elapse, elapseSprings, frameStyles, holdAnimations, holdHops, holdReactions, holdWrites, isStep, jsThreadReads, measuredRect, measureWarnings, measuring, onUi, ReduceMotion, runningAnimations } from './native-reanimated';
import { androidBack, button, captureTimeouts, hostType, isHost, press, renderScreen, sheetPage, sheetParts, textOf, unmountScreen } from './react-screen';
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

const RUN = 'run-1';
const rect = (pageX: number, pageY: number, width: number, height: number): Rect => ({ x: 0, y: 0, width, height, pageX, pageY });
/** The sheet's frame fills the window and its card, "large", rests at the bottom of it; the capsule, the
 *  tile, its ember and, on the card at rest, the Making page's 128 sit where a phone draws them. */
const FRAME = rect(0, 0, 390, 844);
const CARD_HEIGHT = 776;
const STAND = rect(0, FRAME.height - CARD_HEIGHT, FRAME.width, CARD_HEIGHT);
const CAPSULE = rect(16, 760, 358, COMPOSER_BAR.height);
const TILE = rect(40, 120, 64, 64);
const TILE_EMBER = rect(60, 140, 24, 24);
const MAKING_EMBER = rect(131, 150, 128, 128);
/** Where a page that takes the Making page's ember over lands it. */
const LANDING = rect(147, 200, 96, 96);
const EMBER_PLACES = [MAKING_EMBER, LANDING];
const landingStyles = StyleSheet.create({ place: { width: LANDING.width, height: LANDING.height } });

/** What the sheet's window holds: a close that has ended measures none of it. */
const inWindowAt = (at: Rect | undefined) => at !== undefined && ![CAPSULE, TILE, TILE_EMBER].includes(at);
/** The sheet as last committed, which is what `measure` sees of a card on its way. */
let committed: Tree | null = null;
/** Where `at`, a place on the card at rest, is drawn now. */
function onCard(at: Rect): Rect {
  const moved = committed && cutView(committed) ? transformsOf(cutView(committed)!) : null;
  if (moved === null) return at;
  const { scale } = moved;
  return rect(STAND.pageX + moved.translateX + (at.pageX - STAND.pageX) * scale, STAND.pageY + moved.translateY + (at.pageY - STAND.pageY) * scale, at.width * scale, at.height * scale);
}

/** Every host view's ref holds its element, so `measure` can tell the places apart. */
const nodeMock = (element: React.ReactElement) => ({ element });
function placeOf(node: unknown): Rect | undefined {
  const { props } = (node as { element: React.ReactElement<Record<string, unknown>> }).element;
  const style = (StyleSheet.flatten(props.style) ?? {}) as Style;
  if (style.justifyContent === 'flex-end' && style.flex === 1) return FRAME;
  if (style.height === '92%') return STAND;
  if (style.overflow === 'hidden' && style.paddingTop === 1) return onCard(STAND);
  if (style.minHeight === COMPOSER_BAR.height) return CAPSULE;
  if (props.collapsable === false && React.isValidElement(props.children) && props.children.type === Ember) return TILE_EMBER;
  if (props.collapsable === false && typeof props.onLayout === 'function' && props.style == null) return TILE;
  const ember = EMBER_PLACES.find((at) => style.width === at.width && style.height === at.height);
  if (ember) return onCard(ember);
  if (style.position === 'absolute' && style.right === 0 && props.pointerEvents === 'none') return FRAME;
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
  committed = tree;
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
  committed = null;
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
/** The clip the card is drawn in: moved to the shape's place, then scaled, then cropped from below. */
function transformsOf(node: Node) {
  const [{ translateX }, { translateY }, { scale }, { translateY: crop }] = flat(node).transform as Record<string, number>[];
  return { translateX, translateY, scale, crop };
}
/** The leaf that paints the sheet and its shadow. */
const surface = (tree: Tree) => sheetParts(tree)?.paint ?? null;
/** The rect, in the window, the surface is drawn in. */
function shapeOf(tree: Tree) {
  const style = flat(surface(tree)!) as Record<string, number>;
  const { translateY } = transformOf(surface(tree)!);
  return { x: STAND.pageX + style.left, y: STAND.pageY + style.top + translateY, width: STAND.width - style.left - style.right, height: STAND.height - style.top - style.bottom, opacity: style.opacity };
}
/** The two clips the page is drawn in, outer (its bottom is the shape's) and inner (the card). */
const clips = (tree: Tree): Node[] => {
  const parts = sheetParts(tree);
  return parts ? [parts.cut, parts.card] : [];
};
const cutView = (tree: Tree) => clips(tree)[0] as Node | undefined;
/** The rect, in the window, the page shows through: what both clips leave of the card. */
function windowOn(tree: Tree) {
  const [outer, inner] = clips(tree);
  const { translateX, translateY, scale, crop } = transformsOf(outer);
  const top = STAND.pageY + translateY + Math.max(crop, crop + transformOf(inner).translateY) * scale;
  const bottom = STAND.pageY + translateY + Math.min(crop, crop + transformOf(inner).translateY) * scale + STAND.height * scale;
  return { x: STAND.pageX + translateX, y: top, width: STAND.width * scale, height: bottom - top, scale };
}
/** The place's face, which takes the place's tap while the sheet goes back into it. */
const faceTap = (tree: Tree) => tree.root.findAll((n) => hostType(n) === 'Pressable' && n.props.importantForAccessibility === 'no-hide-descendants')[0] ?? null;
const face = (tree: Tree) => {
  for (let up = faceTap(tree)?.parent ?? null; up; up = up.parent) if (hostType(up) === 'Animated.View') return up;
  return null;
};
/** The sheet's card: the view its page is laid out in. */
const card = (tree: Tree) => clips(tree)[1];
/** How much of the card is seen: the fainter of its close control and its page's own content. */
const pageSeen = (tree: Tree) => Math.min(seen(button(tree, COPY.sheetClose)).opacity, sheetPage(tree).opacity);
/** How far the sheet is from the place (0) to the card (1), read off its width. */
const grownOf = (tree: Tree, from: Rect) => (shapeOf(tree).width - from.width) / (FRAME.width - from.width);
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
const sheetDrag = (tree: Tree): PanConfig => tree.root.findAll((n) => hostType(n) === 'GestureDetector')[0].props.gesture;
/** No transform in the sheet's window stretches a shape one way more than the other. */
const uniform = (tree: Tree) => {
  const m = modal(tree);
  return m === undefined || m.findAll((n) => typeof n.type === 'string').every((n) => !('scaleX' in transformOf(n)) && !('scaleY' in transformOf(n)));
};

/** The card's place as the phone lays it out. */
async function cardLaidOut(tree: Tree): Promise<void> {
  await TestRenderer.act(async () => sheetParts(tree)!.stand.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: STAND.width, height: STAND.height } } }));
}
const near = (a: number, b: number) => Math.abs(a - b) < 1e-3;
/** One frame of the sheet as drawn: how much of its surface and of its page is seen, and whether the
 *  page, drawn nowhere but on the card, shows through exactly the shape the surface is drawn in. */
function frameOf(tree: Tree) {
  const shape = shapeOf(tree);
  const page = windowOn(tree);
  const fits = near(shape.x, page.x) && near(shape.y, page.y) && near(shape.width, page.width) && near(shape.height, page.height) && sheetPage(tree).astray.length === 0;
  return { surface: shape.opacity, page: pageSeen(tree), fits, width: shape.width, scale: page.scale };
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

/** Checks a frame of a sheet on its way between `place` and its card (§4.3 rule 4): wherever its surface
 *  is seen its page is seen on it, whole but for the last few points next to the place, through exactly the
 *  surface's shape, scaled with its width and no other way. Tells the frames on the way in `seenOn`. */
const carried = (h: Harness, where: string, tree: Tree, place: Rect, seenOn: { count: number }) => (f: ReturnType<typeof frameOf>) => {
  const k = grownOf(tree, place);
  const at = `${where}, ${(k * 100).toFixed(0)}% of the way`;
  if (k > 0 && k < 1 && f.surface > 0) seenOn.count += 1;
  h.ok(f.page <= f.surface && (k < 0.1 || (f.page === 1 && f.surface === 1)), `${at}: the page is seen with its surface (${f.page.toFixed(2)} of ${f.surface.toFixed(2)})`);
  h.ok(f.fits && near(f.scale, f.width / STAND.width), `${at}: through exactly its shape, scaled with its width`);
  h.ok(uniform(tree) && clips(tree).every((n) => !['width', 'height', 'left', 'right', 'top', 'bottom'].some((key) => key in flat(n))), `${at}: nothing is stretched, and the card keeps its size`);
};
/** M5 by X, checked frame by frame: all the way into the tile (`none`), or turned back by a tap on the
 *  tile as it sets out (`early`) or near the tile (`late`). */
async function closeIntoTile(h: Harness, turn: 'none' | 'early' | 'late'): Promise<void> {
  const { tree, release } = await rig('making');
  try {
    await run(release);
    await cardLaidOut(tree);
    animations.splice(0);
    const hold = holdAnimations();
    await press(button(tree, COPY.sheetClose));
    const seenOn = { count: 0 };
    const check = carried(h, `M5 ${turn}`, tree, TILE, seenOn);
    if (turn === 'none') {
      await frames(tree, 120, check);
      h.ok(seenOn.count > 15, `M5: seen shrinking over ${seenOn.count} frames`);
      h.eq(modal(tree), undefined, 'M5: in the tile, the sheet has left');
    } else {
      await frames(tree, turn === 'early' ? 4 : 14, check);
      const k = grownOf(tree, TILE);
      h.ok(turn === 'early' ? k > 0.6 && k < 1 : k > 0.05 && k < 0.3, `M5 ${turn}: caught where the turn is meant (${k.toFixed(2)})`);
      await press(faceTap(tree)!);
      await frames(tree, 120, check);
      h.eq(restOf(tree), 'open', `M5 ${turn}: turned back, it rests open`);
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
      if (inWindowAt(at)) seenSoFar[past ? 'after' : 'before'] += 1;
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
/** Every animated style of the sheet on its way: the surface, its clips, the face and the ember. */
const movingStyles = (tree: Tree) => [surface(tree), ...clips(tree), face(tree), lead(tree)?.node ?? null].flatMap((node) => (node ? [node.props.style] : []));
/** A UI frame of them, whatever they read last. */
function stylesOnUi(tree: Tree): void {
  for (const style of movingStyles(tree)) frameStyles(style);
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
  committed = tree;
  await reduceMotion(reduced);
  animations.splice(0);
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

/** How strongly the sheet dims the screen behind it: not at all once its window has gone. */
function dimOf(tree: Tree): number {
  if (modal(tree) === undefined) return 0;
  const scrims = tree.root.findAll((n) => hostType(n) === 'Animated.View' && flat(n).backgroundColor !== undefined && flat(n).position === 'absolute' && flat(n).top === 0 && flat(n).right === 0);
  return seen(scrims[0]).opacity;
}

/** What a person sees of the sheet at rest: its card whole at its place under a full scrim, or no
 *  window at all. Anything else is a dimmed screen nobody can use. */
function restOf(tree: Tree): 'open' | 'gone' | string {
  if (modal(tree) === undefined) return 'gone';
  const [shape, page, scrim] = [shapeOf(tree), frameOf(tree), dimOf(tree)];
  const whole = near(shape.y, STAND.pageY) && near(shape.width, STAND.width) && near(shape.height, STAND.height) && page.fits && page.scale === 1;
  return page.page === 1 && page.surface === 1 && whole && scrim === 1 ? 'open' : `up with its page at opacity ${page.page}, ${JSON.stringify(shape)}, the scrim at ${scrim}`;
}
/** Longer than any entrance or exit, in 16 ms frames. */
const SETTLED = 150;

/** How far a press moves before it is a drag (system.md §4.3): the card follows from there. */
const DRAG_SLOP = 10;
const dragAt = (translationY: number) => ({ translationX: 0, translationY, velocityX: 0, velocityY: 0 });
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
    'header dragged and let go': async () => {
      if (!modal(s.tree) || !s.wanted()) return;
      const down = pick([30, 200]);
      await TestRenderer.act(async () => pan(headerGesture(s.tree), [15, down], pick([0, 1500])));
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
            const was = shapeOf(s.tree);
            const shown = pageSeen(s.tree);
            await s.show(FAILURE_PAGE);
            h.eq(shapeOf(s.tree), was, `${os}, ${after} frames in: the sheet does not jump with the page it grew for`);
            h.ok(pageSeen(s.tree) === shown && frameOf(s.tree).fits, `${os}, ${after} frames in: and carries the page that replaced it`);
            const check = carried(h, `${os}, replaced ${after} frames in`, s.tree, TILE, { count: 0 });
            for (let i = 0; i < 60 && grownOf(s.tree, TILE) < 1; i++) {
              await s.pass(1);
              check(frameOf(s.tree));
            }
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

  await h.test('a sheet whose place leaves Home while it grows out of it (the tile went with its change) goes on from where the place was last seen, its page on it, and rests open; one whose place goes before its first frame fades its card in where it rests', async () => {
    for (const after of [0, 6]) {
      const s = await steered();
      try {
        await s.show(MAKING_PAGE);
        await cardLaidOut(s.tree);
        await s.pass(after);
        const was = shapeOf(s.tree);
        await s.tileThere(false);
        h.eq(shapeOf(s.tree), was, `${after} frames in: the tile gone, the sheet has not jumped`);
        const seenOn = { count: 0 };
        const check = carried(h, `${after} frames in, the tile gone`, s.tree, TILE, seenOn);
        let widest = was.width;
        for (let i = 0; i < 20; i++) {
          await s.pass(1);
          check(frameOf(s.tree));
          const { width } = shapeOf(s.tree);
          h.ok(width >= widest - 1e-6, `${after} frames in: and only grows (${widest.toFixed(0)} → ${width.toFixed(0)})`);
          widest = width;
        }
        h.ok(seenOn.count > 5, `${after} frames in: seen growing on (${seenOn.count} frames)`);
        await s.pass(SETTLED);
        h.eq(restOf(s.tree), 'open', `${after} frames in: and rests open`);
      } finally { await s.leave(); }
    }
    const s = await steered();
    try {
      measuring.rectOf = (node) => (placeOf(node) === TILE ? { ...TILE, width: 0 } : placeOf(node));
      await s.show(MAKING_PAGE);
      await cardLaidOut(s.tree);
      const partly: number[] = [];
      for (let i = 0; i < 40; i++) {
        await s.pass(1);
        const f = frameOf(s.tree);
        h.ok(f.page === f.surface && f.width === STAND.width, 'never measured: nothing but the whole card, at its place, its page on it');
        if (f.page > 0 && f.page < 1) partly.push(f.page);
      }
      h.ok(partly.length > 2, `never measured: it fades in (${partly.map((v) => v.toFixed(2)).join(', ')})`);
      await s.pass(SETTLED);
      h.eq(restOf(s.tree), 'open', 'never measured: and rests open');
      await s.show({ page: null });
      const dims = [dimOf(s.tree)];
      for (let i = 0; i < SETTLED && dims.at(-1)! > 0; i++) {
        await s.pass(1);
        dims.push(dimOf(s.tree));
      }
      const steps = dims.slice(1).map((dim, i) => dims[i] - dim);
      h.ok(dims[0] === 1 && steps.every((by) => by >= 0 && by < 0.25), `never measured: closing, the dim fades out with the card, and none of it is left to snap off with the window (${dims.map((v) => v.toFixed(2)).join(', ')})`);
      await s.pass(SETTLED);
      h.eq(restOf(s.tree), 'gone', 'never measured: and closes');
    } finally { await s.leave(); }
  });

  await h.test('a sheet closed and reopened in quick turns, on a page with no place and then on one with a place, stays open, whatever the frame of each turn', async () => {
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

  await h.test('a growing sheet held by its header whose place leaves Home before the finger lifts stays under the finger, and let go rests open', async () => {
    const s = await steered();
    try {
      await s.show(MAKING_PAGE);
      await cardLaidOut(s.tree);
      await s.pass(6);
      await heldAt(headerGesture(s.tree), 200);
      await s.tileThere(false);
      await s.pass(SETTLED);
      h.eq(shapeOf(s.tree).y, STAND.pageY + 200, 'grown, under the finger');
      await run(() => headerGesture(s.tree).onDeactivate!({ ...dragAt(DRAG_SLOP + 200), canceled: false }));
      await s.pass(SETTLED);
      h.eq(restOf(s.tree), 'open', 'open, at its place');
    } finally { await s.leave(); }
  });

  await h.test('a card held by its header stays under the finger while the page changes to one with no place to grow from (Making’s build lands), and goes on with the finger', async () => {
    for (const next of [{ page: 'ready' }, FAILURE_PAGE]) {
      const s = await steered();
      try {
        await s.show(MAKING_PAGE);
        await cardLaidOut(s.tree);
        await s.pass(SETTLED);
        await heldAt(headerGesture(s.tree), 200);
        const held = shapeOf(s.tree).y;
        await s.show(next);
        const seenAt: number[] = [];
        for (let i = 0; i < 12; i++) {
          await s.pass(1);
          seenAt.push(shapeOf(s.tree).y);
        }
        h.eq([held, ...new Set(seenAt)], [STAND.pageY + 200, STAND.pageY + 200], `${next.page}: it has not moved from under the finger`);
        const header = headerGesture(s.tree);
        await run(() => header.onUpdate!(dragAt(DRAG_SLOP + 212)));
        h.eq(shapeOf(s.tree).y, STAND.pageY + 212, `${next.page}: the finger moves it on`);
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
      h.eq(shapeOf(s.tree).y, STAND.pageY + 200, 'held');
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

  await h.test('M6: tapping the composer grows the sheet out of the capsule on morph, from its measured rect to the card, its page on it all the way, the placeholder still where it was', async () => {
    const { tree, release } = await rig(null);
    try {
      await press(composerButton(tree));
      await run(() => elapseSprings(0));
      h.eq(springsTo(1, MORPH).length, 1, 'one growth, on the morph spring');
      const { x, y, width, height } = shapeOf(tree);
      h.eq([x, y, width, height], [CAPSULE.pageX, CAPSULE.pageY, CAPSULE.width, CAPSULE.height], 'the sheet sets out on the capsule’s measured rect');
      h.eq(flat(surface(tree)!).borderBottomLeftRadius, CAPSULE.height / 2, 'with the capsule’s round ends');
      h.ok(textOf(face(tree)!).includes(COPY.homeComposerPlaceholder) && seen(face(tree)!).opacity === 1, 'the capsule’s face, placeholder and all, is drawn over it');
      const shadows = (node: Node) => node.findAll((n) => typeof n.type === 'string' && flat(n).boxShadow !== undefined).length;
      h.eq([shadows(composerButton(tree)) > 0, shadows(face(tree)!)], [true, 0], 'and casts no shadow of its own over the capsule’s: two would darken it until the sheet’s window goes');
      const still = [transformOf(face(tree)!).translateX, transformOf(face(tree)!).translateY];
      h.eq(still, [CAPSULE.pageX - STAND.pageX, CAPSULE.pageY - STAND.pageY], 'the face sits on the capsule');
      const hidden = faceTap(tree)!.props;
      h.eq([hidden.accessible, hidden.accessibilityElementsHidden, hidden.importantForAccessibility], [false, true, 'no-hide-descendants'], 'and neither VoiceOver nor TalkBack finds that copy of it on the sheet');
      const check = carried(h, 'M6', tree, CAPSULE, { count: 0 });
      for (const ms of [60, 60, 120]) {
        await run(() => elapseSprings(ms));
        check(frameOf(tree));
        const k = grownOf(tree, CAPSULE);
        h.ok(k > 0.1 && k < 1 && pageSeen(tree) === 1, `the page is whole on the sheet between the capsule and the card (${k.toFixed(2)})`);
        h.eq([transformOf(face(tree)!).translateX, transformOf(face(tree)!).translateY], still, 'the placeholder does not move');
        h.ok(seen(face(tree)!).scales.every((step) => step.scale === 1), 'nor scale');
      }
      await run(release);
      h.eq([restOf(tree), seen(face(tree)!).opacity], ['open', 0], 'grown: the card rests whole, the face has gone');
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
      h.ok(flat(face(tree)!).transformOrigin === 'left top' && drawn.every((v, i) => close(v, [pressed.pageX - STAND.pageX, pressed.pageY - STAND.pageY, pressed.width, pressed.height][i])), `the face covers the pressed capsule (${drawn.map((v) => v.toFixed(2)).join(', ')})`);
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

  await h.test('M6: mid-growth the card is the shape seen and takes the touches: a swipe down on its header turns the sheet back into the bar, and its close control closes it', async () => {
    for (const way of ['swipe', 'close'] as const) {
      const { tree, release } = await rig(null);
      try {
        await press(composerButton(tree));
        await run(() => elapseSprings(120));
        const was = grownOf(tree, CAPSULE);
        h.ok(was > 0.1 && was < 0.95 && pageSeen(tree) === 1, `${way}: mid-growth, the card seen (${was.toFixed(2)})`);
        h.ok(clips(tree).every((n) => n.props.pointerEvents !== 'none') && surface(tree)!.props.pointerEvents === 'none' && face(tree)!.props.pointerEvents === 'none', `${way}: and it is what takes touches`);
        if (way === 'swipe') await TestRenderer.act(async () => pan(headerGesture(tree), [40, 120, 200], 1500));
        else await press(button(tree, COPY.sheetClose));
        h.eq(springsTo(0, SMOOTH).length, 1, `${way}: back into the bar on smooth`);
        await run(release);
        h.eq(modal(tree), undefined, `${way}: and the sheet has left`);
      } finally { await leave(tree, release); }
    }
  });

  await h.test('M6 and M5: a tenth of a second after the tap, and from then on, the page is seen in full on the growing sheet; closing, it is seen in full until the sheet is almost back in its place', async () => {
    for (const [name, opener] of [['M6', composerButton], ['M5', tileButton]] as const) {
      const { tree, release } = await rig(null);
      try {
        await press(opener(tree));
        const opening: number[] = [];
        for (const ms of [100, 50, 50, 50, 50]) {
          await run(() => { elapseSprings(ms); elapse(ms); });
          opening.push(pageSeen(tree));
        }
        h.eq(opening, [1, 1, 1, 1, 1], `${name}: opening, 100 to 300 ms after the tap`);
        await run(release);
        const hold = holdAnimations();
        await press(button(tree, COPY.sheetClose));
        const closing: number[] = [];
        for (const ms of [50, 50, 50, 50]) {
          await run(() => { elapseSprings(ms); elapse(ms); });
          closing.push(pageSeen(tree));
        }
        h.eq(closing, [1, 1, 1, 1], `${name}: closing, 50 to 200 ms after the tap`);
        await run(hold);
        h.eq(modal(tree), undefined, `${name}: and the sheet has left`);
      } finally { await leave(tree, release); }
    }
  });

  await h.test('M6 and M5: what moves shows its page the whole way, in and out — cut to the sheet’s shape, scaled with its width, a turn mid-way included; no blank surface ever grows or shrinks', async () => {
    // M6 open, close by a drag from rest, then a swipe down mid-growth.
    {
      const { tree, release } = await rig(null);
      try {
        await press(composerButton(tree));
        await cardLaidOut(tree);
        const opening = { count: 0 };
        await frames(tree, 120, carried(h, 'M6 open', tree, CAPSULE, opening), () => runningAnimations() === 0);
        h.ok(opening.count > 15 && restOf(tree) === 'open', `M6 open: seen growing over ${opening.count} frames, and rests open`);
        await TestRenderer.act(async () => pan(sheetDrag(tree), [40, 120, 200], 1500));
        const closing = { count: 0 };
        await frames(tree, 120, carried(h, 'M6 dragged shut', tree, CAPSULE, closing));
        h.ok(closing.count > 15 && modal(tree) === undefined, `M6 dragged shut: seen shrinking over ${closing.count} frames, and the sheet has left`);
      } finally { await leave(tree, release); }
    }
    {
      const { tree, release } = await rig(null);
      try {
        await press(composerButton(tree));
        await cardLaidOut(tree);
        await frames(tree, 6, carried(h, 'M6 growing', tree, CAPSULE, { count: 0 }));
        await TestRenderer.act(async () => pan(sheetDrag(tree), [40, 120, 200], 1500));
        const back = { count: 0 };
        await frames(tree, 120, carried(h, 'M6 swiped back mid-growth', tree, CAPSULE, back));
        h.ok(back.count > 5 && modal(tree) === undefined, `M6 swiped back: seen shrinking over ${back.count} frames, in the bar, the sheet has left`);
      } finally { await leave(tree, release); }
    }
    // M5 close by X, then turns: a tap on the tile as it sets out, and near the tile.
    for (const turn of ['none', 'early', 'late'] as const) await closeIntoTile(h, turn);
  });

  await h.test('M6 and M5: the card and the place’s face hand over to each other: the face is whole on every frame the card is not, so nothing behind them shows through both', async () => {
    for (const [name, opener, place] of [['M6', composerButton, CAPSULE], ['M5', tileButton, TILE]] as const) {
      const { tree, release } = await rig(null);
      try {
        const parts = { card: 0, face: 0 };
        const check = () => {
          const [shownFace, shownCard] = [seen(face(tree)!).opacity, shapeOf(tree).opacity];
          if (grownOf(tree, place) >= 1) return;
          if (shownCard < 1) parts.card += 1;
          if (shownFace > 0 && shownFace < 1) parts.face += 1;
          if (name === 'M5') h.eq(embersIn(tree).length, 1, 'M5: one ember seen on every frame, opening and closing');
          h.ok(shownCard === 1 || shownFace === 1, `${name}: the face is whole (${shownFace.toFixed(2)}) while the card is at ${shownCard.toFixed(2)}`);
        };
        await press(opener(tree));
        await cardLaidOut(tree);
        await frames(tree, 120, check, () => runningAnimations() === 0);
        await press(button(tree, COPY.sheetClose));
        await frames(tree, 120, check);
        h.ok(parts.card > 4 && parts.face > 4, `${name}: each fades over frames, both ways (the card ${parts.card}, the face ${parts.face})`);
      } finally { await leave(tree, release); }
    }
  });

  await h.test('M6 and M5: on every frame the place’s face is whole the sheet’s shape is the place’s own, so nothing of the page is seen around it: opening, and closing by X, the scrim, back and a drag let go high or low, slow or flung', async () => {
    const dragBy = (ys: number[], velocity: number) => (tree: Tree) => TestRenderer.act(async () => pan(headerGesture(tree), ys, velocity));
    const ways: [string, (tree: Tree) => Promise<unknown>][] = [
      ['X', (tree) => press(button(tree, COPY.sheetClose))],
      ['the scrim', (tree) => press(tree.root.findAll((n) => hostType(n) === 'Pressable' && n.props.importantForAccessibility === 'no')[0])],
      ['back', androidBack],
      ['a flick', dragBy([40, 120, 200], 1500)],
      ['a drag let go low', dragBy([40, 300, 600], 100)],
      ['a fling from low', dragBy([40, 300, 600], 4000)],
    ];
    for (const [name, opener, place] of [['M6', composerButton, CAPSULE], ['M5', tileButton, TILE]] as const) {
      for (const [way, closeIt] of ways) {
        const { tree, release } = await rig(null);
        try {
          let whole = 0;
          const check = (when: string) => () => {
            const at = shapeOf(tree);
            const past = Math.max(place.pageX - at.x, place.pageY - at.y, at.x + at.width - place.pageX - place.width, at.y + at.height - place.pageY - place.height);
            if (past > 0 && past < 3) h.ok(pageSeen(tree) < 0.55, `${name} ${when}: ${past.toFixed(1)} past the place, no more than a faint sliver of the page shows along the face (${pageSeen(tree).toFixed(2)})`);
            const under = at.y + at.height - place.pageY - place.height;
            if (seen(face(tree)!).opacity > 0.61 && at.y <= place.pageY) h.ok(under < 1e-6, `${name} ${when}: the face mostly there, the sheet reaches ${under.toFixed(1)} under it`);
            if (seen(face(tree)!).opacity < 1) return;
            whole += 1;
            h.ok(past < 1e-6, `${name} ${when}: the face whole, the sheet reaches ${past.toFixed(1)} past it`);
          };
          await press(opener(tree));
          await cardLaidOut(tree);
          await frames(tree, 120, check('opening'), () => runningAnimations() === 0);
          await closeIt(tree);
          const opened = whole;
          await frames(tree, 120, check(`closing by ${way}`));
          h.ok(opened > 0 && whole > opened + 4 && modal(tree) === undefined, `${name} by ${way}: the face seen whole on ${opened} frames opening, ${whole - opened} closing, and the sheet has left`);
        } finally { await leave(tree, release); }
      }
    }
  });

  await h.test('a sheet pulled above its place, or springing back past it after a short drag, is painted down to the bottom of the screen: no strip of the screen behind shows under it, a sheet with a place to grow from and one without', async () => {
    for (const [name, showing] of [['anchored', MAKING_PAGE], ['plain', FAILURE_PAGE]] as const) {
      const s = await steered();
      try {
        await s.show(showing);
        await cardLaidOut(s.tree);
        await s.pass(SETTLED);
        const reaches = () => {
          const at = shapeOf(s.tree);
          return { above: STAND.pageY - at.y, short: FRAME.height - at.y - at.height };
        };
        await TestRenderer.act(async () => pan(headerGesture(s.tree), [15, 60], 0));
        let highest = 0;
        for (let i = 0; i < SETTLED; i++) {
          await s.pass(1);
          const { above, short } = reaches();
          highest = Math.max(highest, above);
          h.ok(short <= 1e-6, `${name}, springing back: ${short.toFixed(2)} short of the bottom, ${above.toFixed(2)} above its place`);
        }
        h.ok(highest > 0.5, `${name}: it did spring past its place (${highest.toFixed(1)})`);
        await heldAt(headerGesture(s.tree), -200);
        const { above, short } = reaches();
        h.ok(above > 50 && short <= 0 && short >= -1, `${name}, pulled up ${above.toFixed(0)}: ${short.toFixed(2)} short of the bottom`);
        await run(() => headerGesture(s.tree).onDeactivate!({ ...dragAt(DRAG_SLOP - 200), canceled: false }));
        await s.pass(SETTLED);
        h.eq(restOf(s.tree), 'open', `${name}: let go, it rests at its place`);
      } finally { await s.leave(); }
    }
  });

  await h.test('M6 under Reduce Motion: the composer cross-fades the sheet in, nothing grows (the pair: without it, it grows on morph)', async () => {
    for (const reduced of [false, true]) {
      const { tree, release } = await rig(null, reduced);
      try {
        await press(composerButton(tree));
        await run(() => elapseSprings(0));
        h.eq([springsTo(1, MORPH).length > 0, shapeOf(tree).width === STAND.width, face(tree) !== null], [!reduced, reduced, !reduced], reduced ? 'Reduce Motion: the whole card at its place, nothing grows' : 'motion: it grows');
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
        h.eq(springsTo(0, SMOOTH).length, 1, `${route}: back into the tile on smooth, at once`);
        const check = carried(h, route, tree, TILE, { count: 0 });
        for (const ms of [16, 50, 80, 120, 200]) {
          await run(() => elapseSprings(ms));
          check(frameOf(tree));
          const k = grownOf(tree, TILE);
          const l = lead(tree)!;
          const e = Math.min(1, (1 - k) / 0.6);
          // Between where the card, as it is now, has the page's ember, and the tile's.
          const { x, scale } = windowOn(tree);
          const own = x + (MAKING_EMBER.pageX + MAKING_EMBER.width / 2 - STAND.pageX) * scale;
          const cx = own + (TILE_EMBER.pageX + TILE_EMBER.width / 2 - own) * e;
          h.ok(l !== null && near(l.translateX + MAKING_EMBER.width / 2, cx) && near(l.scale, scale + (TILE_EMBER.width / MAKING_EMBER.width - scale) * e), `${route}: the ember is ${(e * 100).toFixed(0)}% of the way from its place on the card to the tile’s ember while the sheet is ${((1 - k) * 100).toFixed(0)}% of the way`);
          h.ok(e > 1 - k || e === 1, `${route}: the ember leads`);
          h.eq(embersIn(tree).length, 1, `${route}: one ember seen`);
          h.ok(uniform(tree), `${route}: nothing is stretched`);
        }
        await run(hold);
        h.eq(modal(tree), undefined, `${route}: in the tile, the sheet has left`);
      } finally { await leave(tree, release); }
    }
  });

  await h.test('M5 and M6: the sheet’s window hides on the frame the sheet is seen back in its place (its shape the place’s, its card under the face faded to less than a step of colour), not ~0.35 s later when the smooth spring formally ends: a presented window takes every touch on the screen (by X into the tile, by a drag into the capsule)', async () => {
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
        // What is left to see of the sheet: how far it reaches past the place at its furthest edge, and how
        // much of its card shows; null while none is drawn.
        const left = () => {
          if (modal(tree) === undefined || surface(tree) === null) return null;
          const at = shapeOf(tree);
          if (at.opacity <= 0) return null;
          const gap = Math.max(...[at.x - place.pageX, at.y - place.pageY, at.x + at.width - place.pageX - place.width, at.y + at.height - place.pageY - place.height].map(Math.abs));
          return { gap, card: at.opacity };
        };
        const steps: { visible: boolean; left: ReturnType<typeof left>; still: boolean }[] = [];
        for (let i = 0; i < 120 && steps.at(-1)?.visible !== false; i++) {
          await run(() => { elapseSprings(16); elapse(16); });
          steps.push({ visible: modal(tree)?.props.visible === true, left: left(), still: runningAnimations() > 0 });
        }
        const hidden = steps.findIndex((f) => !f.visible);
        const GONE = 0.02;
        h.ok(hidden > 5 && steps.slice(0, hidden).every((f) => f.left === null || f.left.gap > 0.5 || f.left.card > GONE), `${name}: the window stays up on every frame something of the sheet is still seen (${hidden} frames)`);
        // The frame the exit ends on draws no sheet (nothing in the window is measured from then on), so
        // where it got to is carried on from the frames drawn before it: in the place, the card fades with
        // the smooth spring, critically damped, so on equal frames it is (a + b·n)·qⁿ, and four drawn frames
        // give the next one. Carried onto the last drawn frame it must hit it; onto the hidden one, the card
        // is gone to the eye, short only of rounding (one frame early it is not).
        const drawn = steps.slice(Math.max(0, hidden - 5), Math.max(0, hidden)).map((f) => f.left);
        const tail = drawn.length === 5 && drawn.every((f) => f !== null && f.gap < 1e-6 && f.card < 1) ? drawn.map((f) => f!.card) : null;
        const check = tail && carriedOn(tail.slice(0, 4));
        const next = tail && carriedOn(tail.slice(1));
        const rounding = 1e-9;
        h.ok(tail !== null && check !== null && Math.abs(check - tail[4]) <= rounding, `${name}: in its place, the card fades with the spring, carried on to the last drawn frame (${JSON.stringify(tail)}, carried on: ${check})`);
        h.ok(hidden >= 0 && steps[hidden].still && next !== null && next <= GONE + rounding, `${name}: and the window hides on the first frame nothing is left to see, its spring still formally running (${JSON.stringify(steps.slice(Math.max(0, hidden - 2), hidden + 1))}, carried on: ${next})`);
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

  await h.test('M5: the sheet’s copy of the tile and the ember on it go on the same frame as the sheet lands, whichever of their styles the UI thread works out first, and JS takes the ember away a frame later: the tile never shows without its flame', async () => {
    const { tree, release } = await rig('making');
    const reported = holdModalDismissals();
    const reactions = holdReactions();
    const platform = globalThis.requestAnimationFrame;
    const nextFrame: (() => void)[] = [];
    try {
      await run(release);
      await run(reactions.frame);
      await cardLaidOut(tree);
      await run(reactions.frame);
      const hold = holdAnimations();
      await press(button(tree, COPY.sheetClose));
      globalThis.requestAnimationFrame = (callback) => nextFrame.push(() => callback(0));
      const drawn = (node: Node | null | undefined) => node != null && (frameStyles(node.props.style).opacity as number) > 0;
      let together = 0;
      for (let i = 0; i < 120 && nextFrame.length === 0; i++) {
        // One pass of Reanimated's mappers, in both orders it can have them in: some styles are worked out
        // before the reaction that sees the sheet land, some after it.
        let before = { face: false, ember: false };
        let after = before;
        await run(() => {
          elapseSprings(16);
          elapse(16);
          before = { face: drawn(face(tree)), ember: drawn(lead(tree)?.node) };
          reactions.frame();
          after = { face: drawn(face(tree)), ember: drawn(lead(tree)?.node) };
        });
        if (before.face && before.ember) together += 1;
        h.ok((!before.face || after.ember) && (!after.face || before.ember), `frame ${i}: the tile’s copy is drawn only with the ember on it (${JSON.stringify({ before, after })})`);
      }
      h.ok(together > 5 && nextFrame.length === 1, `it landed, after ${together} frames of the two together`);
      h.ok(modal(tree)?.props.visible === true && !drawn(face(tree)) && !drawn(lead(tree)?.node), 'the frame it landed on draws neither, and JS has not heard of it');
      await run(() => nextFrame.splice(0).forEach((frame) => frame()));
      h.ok(modal(tree)?.props.visible !== true && lead(tree) === null, 'on the next one it has: the window and the ember go');
      await run(hold);
    } finally {
      globalThis.requestAnimationFrame = platform;
      await run(reactions.release);
      await run(reported);
      await leave(tree, release);
    }
  });

  await h.test('an exit is told once: the spring that carried a sheet out runs on past the frame it was seen to land, and its own end is not a second exit (told to the JS thread as the sheet is shown again, it took that showing down for good)', async () => {
    const cases: [string, Start, (tree: Tree) => Promise<void>][] = [
      ['into the tile', 'making', (tree) => press(button(tree, COPY.sheetClose))],
      ['into the capsule, dragged', 'describe', (tree) => TestRenderer.act(async () => pan(sheetDrag(tree), [40, 120, 200], 1500))],
    ];
    for (const [name, start, closeIt] of cases) {
      const { tree, release } = await rig(start);
      const reported = holdModalDismissals();
      let hops: ReturnType<typeof holdHops> | null = null;
      try {
        await run(release);
        await cardLaidOut(tree);
        const hold = holdAnimations();
        await closeIt(tree);
        for (let i = 0; i < 120 && modal(tree)?.props.visible === true; i++) await run(() => { elapseSprings(16); elapse(16); });
        h.ok(modal(tree)?.props.visible !== true && runningAnimations() > 0, `${name}: the window has gone, the spring still runs`);
        hops = holdHops();
        for (let i = 0; i < 120 && runningAnimations() > 0; i++) await run(() => { elapseSprings(16); elapse(16); });
        h.eq([runningAnimations(), hops.waiting()], [0, 0], `${name}: it ended, and told nobody`);
        await run(hold);
      } finally {
        if (hops) await run(hops.release);
        await run(reported);
        await leave(tree, release);
      }
    }
  });

  await h.test('M6 and M5 on Android: an exit that outruns the overlay’s ceiling (a slow phone) has its window taken down mid-way, and no UI frame of what moves it, which runs on until the UI thread hears it stopped, measures a view that left the tree with it', async () => {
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
          const running = movingStyles(tree);
          h.ok(modal(tree) !== undefined && shapeOf(tree).width < STAND.width && running.length > 3, `${name}: mid-way out, the window is up with its sheet and the place’s face`);
          measureWarnings.unattached = 0;
          measureWarnings.outOfTree = 0;
          let inWindow = 0;
          measuring.rectOf = (node) => {
            const at = placeOf(node);
            if (inWindowAt(at)) inWindow += 1;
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

  await h.test('M6: a sheet closed all the way into the capsule grows out of it again when the composer is tapped once more, the card and the face drawn on the capsule as it sets out', async () => {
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
      const at = shapeOf(tree);
      h.eq([at.x, at.y, at.width, at.opacity], [CAPSULE.pageX, CAPSULE.pageY, CAPSULE.width, 0], 'the sheet sets out on the capsule’s measured rect again');
      h.ok(face(tree) !== null && seen(face(tree)!).opacity === 1, 'with the capsule’s face drawn over it');
      await run(() => elapseSprings(60));
      h.ok(pageSeen(tree) > 0 && frameOf(tree).fits && grownOf(tree, CAPSULE) > 0, 'and grows from there, its page on it');
      await run(again);
    } finally { await leave(tree, release); }
  });

  await h.test('M6: a drag of the open sheet measures nothing on the UI thread: all that moves it runs on every frame the card moves, and never measures its place', async () => {
    const { tree, release } = await rig(null);
    try {
      await press(composerButton(tree));
      await run(release);
      await cardLaidOut(tree);
      h.eq(restOf(tree), 'open', 'open');
      const measured: unknown[] = [];
      measuring.rectOf = (node) => {
        measured.push(placeOf(node));
        return placeOf(node);
      };
      const drag = sheetDrag(tree);
      const at = (translationY: number) => ({ translationX: 0, translationY, velocityX: 0, velocityY: 0 });
      const drawn: number[][] = [];
      await TestRenderer.act(async () => {
        drag.onBegin!(at(0));
        drag.onActivate!(at(20));
        for (const y of [40, 80, 120]) {
          drag.onUpdate!(at(y));
          stylesOnUi(tree);
          const down = (style: unknown) => (frameStyles(style).transform as Record<string, number>[]).reduce((sum, step) => sum + (step.translateY ?? 0), 0);
          drawn.push([down(surface(tree)!.props.style), down(cutView(tree)!.props.style)]);
        }
        drag.onDeactivate!({ ...at(120), canceled: false });
      });
      h.eq(drawn, [[20, 20], [60, 60], [100, 100]], 'the drag moved the surface and the card 1:1 past the slop');
      h.eq(measured, [], 'and nothing was measured on its frames');
    } finally { await leave(tree, release); }
  });

  await h.test('M5: tapping the tile while the sheet shrinks into it reverses it on morph, from where it has got to', async () => {
    const { tree, release } = await rig('making');
    try {
      await run(release);
      animations.splice(0);
      const hold = holdAnimations();
      await press(button(tree, COPY.sheetClose));
      await run(() => elapseSprings(150));
      const was = grownOf(tree, TILE);
      h.ok(was > 0.05 && was < 0.95, `mid-way (${was.toFixed(2)})`);
      await press(faceTap(tree)!);
      h.eq(springsTo(1, MORPH).length, 1, 'it grows back on morph');
      await run(() => elapseSprings(16));
      const now = grownOf(tree, TILE);
      h.ok(now > was - 0.25 && now < was + 0.25, `from where it was (${was.toFixed(2)} → ${now.toFixed(2)})`);
      await run(hold);
      h.eq(restOf(tree), 'open', 'open again');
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

  await h.test('M6 and M5: a parent that takes the sheet away mid-spring, growing or shrinking, ends it with no exit of its own, and no UI frame of what moves it, which runs on until the UI thread hears of it, measures a view that left with it', async () => {
    const opening = (opener: (tree: Tree) => Node) => async (tree: Tree) => {
      await press(opener(tree));
      await cardLaidOut(tree);
    };
    const closing = async (tree: Tree) => {
      await run(() => { elapseSprings(5000); elapse(5000); });
      await cardLaidOut(tree);
      await press(button(tree, COPY.sheetClose));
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
        const running = movingStyles(tree);
        const grown = grownOf(tree, start === 'making' || name.endsWith('the tile') ? TILE : CAPSULE);
        h.ok(grown > 0 && grown < 1 && running.length > 3, `${name}: caught mid-spring (${grown.toFixed(2)})`);
        measureWarnings.unattached = 0;
        measureWarnings.outOfTree = 0;
        let inWindow = 0;
        measuring.rectOf = (node) => {
          const at = placeOf(node);
          if (inWindowAt(at)) inWindow += 1;
          return at;
        };
        const frame = () => run(() => { elapseSprings(16); elapse(16); for (const style of running) frameStyles(style); });
        await frame();
        h.ok(inWindow > 0, `${name}: the frame before measured the window`);
        inWindow = 0;
        writes = holdWrites();
        await TestRenderer.act(async () => tree.update(<Rig start={start} activity={0.5} hosted={false} />));
        h.eq(modal(tree), undefined, `${name}: the window went with the parent`);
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

  await h.test('M5: the ember that leads never leaves the card, also when the card is let go far below the tile: it is drawn inside the sheet’s shape on every frame, and lands on the tile’s', async () => {
    const { tree, release } = await rig('making');
    try {
      await run(release);
      await cardLaidOut(tree);
      const hold = holdAnimations();
      await TestRenderer.act(async () => pan(sheetDrag(tree), [40, 300, 600], 800));
      let last = { x: 0, y: 0, width: 0 };
      let ledOn = 0;
      await frames(tree, 120, () => {
        const led = lead(tree);
        if (led === null || led.opacity === 0) return;
        ledOn += 1;
        const shape = shapeOf(tree);
        const width = MAKING_EMBER.width * led.scale;
        last = { x: STAND.pageX + led.translateX + MAKING_EMBER.width / 2, y: STAND.pageY + transformOf(led.node).translateY + MAKING_EMBER.height / 2, width };
        const onIt = last.x - width / 2 >= shape.x - 1e-3 && last.x + width / 2 <= shape.x + shape.width + 1e-3 && last.y - width / 2 >= shape.y - 1e-3 && last.y + width / 2 <= shape.y + shape.height + 1e-3;
        h.ok(onIt, `the ember (${JSON.stringify(last)}) is on the card (${JSON.stringify(shape)})`);
      });
      h.ok(ledOn > 15 && modal(tree) === undefined, `it led over ${ledOn} frames, and the sheet has left`);
      h.ok(Math.abs(last.x - TILE_EMBER.pageX - TILE_EMBER.width / 2) < 1 && Math.abs(last.y - TILE_EMBER.pageY - TILE_EMBER.height / 2) < 1, `onto the tile’s (${JSON.stringify(last)})`);
      await run(hold);
    } finally { await leave(tree, release); }
  });

  await h.test('M5 and M10: a build that lands while its sheet still grows out of the tile hands the ember on there and then: one ember seen on every frame, the travelling one drawn at the size the card is drawn at', async () => {
    const Landing = () => {
      const arrival = useTravelTarget('ember', () => <Ember size={96} state="working" activity={0.5} />, false);
      return (
        <View>
          <View ref={arrival.ref} collapsable={false} style={landingStyles.place}>{arrival.travelling ? null : <Ember size={96} state="working" activity={0.5} />}</View>
          <Text type="body">Tea is ready</Text>
        </View>
      );
    };
    const making = <MakingPage name="Tea" changing={false} words="A tea timer" stage="generate" delivering={false} signals={null} now={0} activity={0.5} onStop={() => {}} />;
    const draw = (page: string | null) => (
      <SheetAnchors>
        <AppTile layout={gridLayout(390, textAt(1))} name="Tea" state="making" tint="slate" glyph="circle" activity={0.5} onPress={() => {}} onLongPress={() => {}} anchor={tileAnchor(RUN)} />
        <MakingSheet content={page === null ? null : { key: page, node: page === 'making' ? making : <Landing /> }} onClose={() => {}} anchor={page === 'making' ? tileAnchor(RUN) : undefined} />
      </SheetAnchors>
    );
    measuring.rectOf = placeOf;
    const tree = await renderScreen(draw(null), { createNodeMock: nodeMock });
    committed = tree;
    await reduceMotion(false);
    const release = holdAnimations();
    try {
      await TestRenderer.act(async () => tree.update(draw('making')));
      await cardLaidOut(tree);
      await frames(tree, 6, () => h.eq(embersIn(tree).length, 1, 'growing: one ember'));
      await TestRenderer.act(async () => tree.update(draw('ready')));
      let scaled = 0;
      await frames(tree, 90, () => {
        h.eq(embersIn(tree).length, 1, 'landed: one ember');
        const flying = tree.root.findAll((n) => hostType(n) === 'Animated.View' && flat(n).overflow !== 'hidden' && ((flat(n).transform as Style[] | undefined) ?? []).some((step) => 'translateX' in step) && embersIn(tree).some((e) => inside(e, n)))[0];
        const { scale } = windowOn(tree);
        if (flying === undefined || scale >= 1) return;
        scaled += 1;
        const drawn = transformOf(flying).scale * LANDING.width;
        h.ok(drawn >= LANDING.width * scale - 1 && drawn <= MAKING_EMBER.width * scale + 1, `on a card drawn at ${scale.toFixed(2)}, the ember on its way is ${drawn.toFixed(0)} wide`);
      });
      h.ok(scaled > 3, `seen travelling on the growing card (${scaled} frames)`);
      await run(release);
      h.eq(restOf(tree), 'open', 'and the sheet rests open');
    } finally { await leave(tree, release); }
  });

  await h.test('M5 under Reduce Motion: a close cross-fades the sheet away, no shrink and no ember travel (the pair: without it, it shrinks on smooth)', async () => {
    for (const reduced of [false, true]) {
      const { tree, release } = await rig('making', reduced);
      try {
        await run(release);
        animations.splice(0);
        const hold = holdAnimations();
        await press(button(tree, COPY.sheetClose));
        await run(() => { elapse(16); elapseSprings(16); });
        const fadeOut = animations.some((a) => isStep(a) && a.kind === 'timing' && a.to === 0 && a.config?.duration === timingOf('fadeOut').duration);
        h.eq([springsTo(0, SMOOTH).length > 0, lead(tree) !== null && lead(tree)!.opacity === 1, fadeOut], [!reduced, !reduced, reduced], reduced ? 'Reduce Motion: it fades out where it is' : 'motion: it shrinks, the ember leading');
        await run(hold);
      } finally { await leave(tree, release); }
    }
  });

  await h.test('M6 and M5: no frame of a morph measures a place that is on no view (Reanimated 4.8 logs a warning on each such call, ~60 a second through a morph): the composer, which has no ember place, still grows its sheet from the capsule and takes it back; the tile still grows its sheet and takes it back, the ember leading', async () => {
    const sheetAt = (tree: Tree) => {
      const { x, y, width, height } = shapeOf(tree);
      return [x, y, width, height];
    };
    const opened = () => runningAnimations() === 0;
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
        h.eq(sheetAt(tree), [place.pageX, place.pageY, place.width, place.height], `${name}: the sheet sets out on the place’s measured rect`);
        await frames(tree, 120, () => {}, opened);
        h.eq(restOf(tree), 'open', `${name}: open, the card shows whole`);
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
