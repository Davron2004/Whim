/** M2 Open an app and M3 Close an app (system.md §4.4), with their Reduce Motion pairs (§4.5), in the
 *  rendered launcher. What moves shows its content the whole way: a tapped tile's app grows out of that
 *  tile's measured rect to the screen on `morph`, the app's icon on its `bg` until this launch has painted
 *  and its live page from then on, Home under it until it covers the screen; leaving, the live page itself
 *  shrinks back into the tile on `smooth`, handing over to the icon near it, and its realm ends after
 *  that. Back mid-open turns it round from where it is, a tap on the tile mid-close turns it back out; the
 *  page is only ever cut and evenly scaled, never resized; an open held by History's pop grows only once
 *  the pop is over. */
import React from 'react';
import TestRenderer from 'react-test-renderer';
import { Harness } from './harness';
import HomeScreen from '../HomeScreen';
import { HomeScroll } from '../HomeScroll';
import HistoryScreen from '../HistoryScreen';
import LauncherRoot from '../LauncherRoot';
import MiniAppView, { MiniAppStage } from '../MiniAppView';
import Orb from '../Orb';
import { AppStandIn } from '../AppStandIn';
import { clipOf, shapeOf as shapeAt } from '../app-shape';
import { StoreAccess } from '../store-access';
import { AppIndex, type InstalledApp } from '../app-index';
import { createMmkvBackend } from '../../version-store/fs/mmkv-backend';
import { SEED_VERSION } from '../seed';
import { COPY } from '../copy';
import { COLORS, TINTS } from '../../../design/tokens';
import { AppTile, TilePlate } from '../../ui/AppTile';
import { TILE, TILE_SIDE } from '../../ui/AppTile-geometry';
import { springConfig, timingOf } from '../../ui/tokens-pure';
import { resetNativeStorage } from './native-storage';
import { accessibilitySettings, Dimensions, emitAccessibility, hardwareBack, injectedScripts, Platform, setColorScheme, signed, StyleSheet } from './native-host';
import { Easing, makeMutable, withSpring, withTiming } from 'react-native-reanimated';
import { animations, elapse, elapseSprings, holdAnimations, holdHops, isStep, measuring, ReduceMotion, runningAnimations, viewTagOf, type Step } from './native-reanimated';
import { stackMoveEnds, stackUnmountsMidMove } from './native-screens';
import { boundWebView, button, captureTimeouts, hostType, press, renderScreen, unmountScreen } from './react-screen';
import { settle, waitFor } from './rendered-launcher';
import { keyboardWindow, moveKeyboard, resetKeyboard } from './native-keyboard-controller';
import { SYSCALL_VERSION } from '../../bridge/contract';
import { OPENING_LABEL_AFTER_MS, STARTUP_DEADLINE_MS } from '../boot-state';
import { AppCrashed } from '../AppCrashed';
import { log } from '../../logging';
import { Dispatcher } from '../../bridge/dispatcher';

type Tree = TestRenderer.ReactTestRenderer;
type Node = TestRenderer.ReactTestInstance;
type Style = Record<string, unknown>;
type Rect = { x: number; y: number; width: number; height: number; pageX: number; pageY: number };
const flat = (node: Node): Style => (StyleSheet.flatten(node.props.style) ?? {}) as Style;

const MORPH = springConfig('morph');
const SMOOTH = springConfig('smooth');
const FADE_IN_MS = timingOf('fadeIn').duration;

const rect = (pageX: number, pageY: number, width: number, height: number): Rect => ({ x: 0, y: 0, width, height, pageX, pageY });
/** The status-bar strip (`useSafeAreaInsets` in the double), over the view the app's area is laid out in. */
const STRIP = 20;
const AREA = rect(0, STRIP, 390, 844 - STRIP);
/** The stage: the whole screen. */
const STAGE = rect(0, 0, 390, 844);
/** Home's scroll view, under its title and search, and the grid in it: at its top, and shorter than it. */
const SCROLL = rect(0, 110, 390, 620);
const GRID = rect(0, 110, 390, 300);
/** Two tiles where a phone draws them on Home's grid: the second row's second cell, and the first cell. */
const TIMER_TILE = rect(112, 260, 64, 64);
const DICE_TILE = rect(24, 140, 64, 64);

const timer: InstalledApp = { id: 'timer', name: 'Timer', createdAt: 2, lineageId: 'main', tint: 'ocean', icon: 'timer', record: { appId: 'timer', name: 'Timer', manifest: { capabilities: ['diag'] } } };
const dice: InstalledApp = { id: 'dice', name: 'Dice', createdAt: 1, lineageId: 'main', tint: 'rose', icon: 'dice-5', record: { appId: 'dice', name: 'Dice', manifest: { capabilities: [] } } };

/** Every host view's ref holds its element, so `measure` can tell the stage and each tile apart. */
const nodeMock = (element: React.ReactElement) => ({
  element,
  measure: (done: (...at: number[]) => void) => {
    const at = placeOf({ element });
    if (at) done(at.x, at.y, at.width, at.height, at.pageX, at.pageY);
  },
});
function placeOf(node: unknown): Rect | undefined {
  const { props } = (node as { element: React.ReactElement<Record<string, unknown>> }).element;
  const kids = React.Children.toArray(props.children as React.ReactNode) as React.ReactElement<Record<string, unknown>>[];
  if (props.collapsable === false && kids.some((kid) => React.isValidElement(kid) && kid.props.pointerEvents === 'box-none')) return AREA;
  if (String((node as { element: React.ReactElement }).element.type) === 'ScrollView') return SCROLL;
  if (kids.some((kid) => React.isValidElement(kid) && kid.type === AppTile)) return GRID;
  const plate = kids.find((kid) => React.isValidElement(kid) && kid.type === TilePlate);
  if (props.collapsable === false && typeof props.onLayout === 'function' && plate) return plate.props.tint === 'ocean' ? TIMER_TILE : DICE_TILE;
  return undefined;
}

async function reduceMotion(on: boolean): Promise<void> {
  accessibilitySettings.reduceMotion = on;
  await TestRenderer.act(async () => emitAccessibility('reduceMotionChanged', on));
}

/** The phone lays the names on Home out, one line each: its rows are where they stay. */
const namesLaidOut = (tree: Tree) => TestRenderer.act(async () => {
  for (const name of tree.root.findAll((n) => hostType(n) === 'Text' && typeof n.props.onTextLayout === 'function')) name.props.onTextLayout({ nativeEvent: { lines: [{}] } });
});

/** Called on every commit, when what it drew can be read: for a frame that must never be drawn. */
let onCommit: () => void = () => undefined;

interface Rig {
  tree: Tree;
  clock: ReturnType<typeof captureTimeouts>;
}

/** The launcher with the two apps on Home, measured where a phone draws them; Reduce Motion `reduced`. */
async function withLauncher(body: (rig: Rig) => Promise<void>, reduced = false): Promise<void> {
  resetNativeStorage();
  injectedScripts.length = 0;
  const index = new AppIndex(createMmkvBackend('whim.launcher'));
  index.markSeeded(SEED_VERSION);
  index.put(dice);
  index.put(timer);
  const { activeLaunch } = StoreAccess.prototype;
  StoreAccess.prototype.activeLaunch = async (target) => ({ app: target, source: `window.__WHIM_APP_MODULE__ = { id: "${target.id}" };`, versionId: 'g1' });
  measuring.rectOf = placeOf;
  const clock = captureTimeouts();
  const tree = await renderScreen(<React.Profiler id="launcher" onRender={() => onCommit()}><LauncherRoot deviceLocale={() => 'en-US'} /></React.Profiler>, { createNodeMock: nodeMock });
  try {
    await reduceMotion(reduced);
    await waitFor(() => tree.root.findAllByType(HomeScreen).length === 1 && tree.root.findByType(HomeScreen).props.apps.length === 2, 'Home with both apps');
    await namesLaidOut(tree);
    await waitFor(() => tree.root.findByType(HomeScroll).props.settled === true, 'a grid that holds still');
    await body({ tree, clock });
  } finally {
    await reduceMotion(false);
    await unmountScreen(tree);
    clock.restore();
    onCommit = () => undefined;
    measuring.rectOf = null;
    StoreAccess.prototype.activeLaunch = activeLaunch;
  }
}

const tileOf = (tree: Tree, name: string) => tree.root.findAll((n) => hostType(n) === 'Pressable' && String(n.props.accessibilityLabel).startsWith(name))[0];
/** A tap on the tile, then the bundle read it starts. */
async function tapTile(tree: Tree, name: string): Promise<void> {
  await TestRenderer.act(async () => tileOf(tree, name).props.onPress());
  await settle();
}
/** The part of a sheet a screen reader is held in: its card, and the Done bar while it shows. */
const isSheetModal = (n: Node) => typeof n.type === 'string' && n.props.accessibilityViewIsModal === true;
const homeShown = (tree: Tree) => tree.root.findAllByType(HomeScreen).length === 1;
const appOpen = (tree: Tree) => tree.root.findAllByType(MiniAppView).length === 1;
const transformOf = (node: Node) => Object.assign({}, ...((flat(node)?.transform as Record<string, number>[] | undefined) ?? [])) as Record<string, number>;
const round = (v: number) => Math.round(v * 1000) / 1000;
/** A rect in the stage, and how much a point of it is scaled. */
interface Box { x: number; y: number; w: number; h: number; scale: number; r: number }
/** The two boxes `node` is cut by (`AppClip`), outer first, each where it is drawn in the stage. */
function cutsOf(node: Node): Box[] {
  const around: Node[] = [];
  for (let n: Node | null = node.parent; n; n = n.parent) if (hostType(n) === 'Animated.View' && flat(n).overflow === 'hidden') around.unshift(n);
  let at = { x: 0, y: 0, scale: 1 };
  return around.map((n, i) => {
    const s = flat(n);
    if (s.transformOrigin !== 'left top' || s.position !== 'absolute' || s.top !== (i === 0 ? -STRIP : 0) || [s.right, s.bottom, s.left].some((v) => v !== 0)) throw new Error('A cut is laid out over the whole stage and moved from its top-left');
    const t = transformOf(n);
    if ('scaleX' in t || 'scaleY' in t) throw new Error('A cut is never scaled unevenly');
    at = { x: at.x + at.scale * (t.translateX ?? 0), y: at.y + at.scale * (t.translateY ?? 0), scale: at.scale * (t.scale ?? 1) };
    return { ...at, w: STAGE.width * at.scale, h: STAGE.height * at.scale, r: (s.borderRadius as number) * at.scale };
  });
}
/** What both cuts leave of `node`: the shape it is seen in. */
export function seenIn(node: Node): { x: number; y: number; w: number; h: number; r: number } {
  const [outer, inner] = cutsOf(node);
  const x = Math.max(outer.x, inner.x);
  const y = Math.max(outer.y, inner.y);
  if (round(outer.r) !== round(inner.r)) throw new Error('Both cuts round their corners alike');
  return { x, y, w: Math.min(outer.x + outer.w, inner.x + inner.w) - x, h: Math.min(outer.y + outer.h, inner.y + inner.h) - y, r: inner.r };
}
/** How much of `node` shows: its opacity times that of every view around it. */
function opacityOf(node: Node): number {
  let shown = 1;
  for (let n: Node | null = node; n; n = n.parent) if (typeof n.type === 'string') shown *= (flat(n)?.opacity as number | undefined) ?? 1;
  return shown;
}
const standIn = (tree: Tree) => tree.root.findByType(MiniAppView).findByType(AppStandIn);
/** How much of the stand-in shows over the page. */
const standInShown = (tree: Tree) => opacityOf(standIn(tree));
export const pageOpacity = (tree: Tree) => opacityOf(boundWebView(tree));
/** The shape the app is drawn in, in the stage, and how much of it shows: the page's own, which the
 *  stand-in over it must share. */
function shapeOf(tree: Tree) {
  const page = seenIn(boundWebView(tree));
  const over = seenIn(standIn(tree));
  if (JSON.stringify(Object.values(page).map(round)) !== JSON.stringify(Object.values(over).map(round))) throw new Error(`The stand-in is cut like the page: ${JSON.stringify([page, over])}`);
  return { ...page, opacity: Math.max(pageOpacity(tree), standInShown(tree)) };
}
const insetsOf = (tree: Tree) => {
  const { x, y, w, h } = shapeOf(tree);
  return { top: round(y), left: round(x), right: round(STAGE.width - x - w), bottom: round(STAGE.height - y - h) };
};
/** Where `tile` is, as insets in the stage. */
const insetsAt = (tile: Rect) => ({ top: tile.pageY - STAGE.pageY, left: tile.pageX, right: STAGE.width - tile.pageX - tile.width, bottom: STAGE.pageY + STAGE.height - tile.pageY - tile.height });
const FULL = { top: 0, left: 0, right: 0, bottom: 0 };
/** How far the app has grown from `tile` (0) to the stage (1), read off its left inset. */
const grownFrom = (tree: Tree, tile: Rect) => 1 - shapeOf(tree).x / tile.pageX;
/** The stand-in's icon where it is drawn in the stage: its centre and side. It is laid out in the
 *  middle of the stand-in, at its own size, and moved from there. */
function iconRect(tree: Tree) {
  const plate = standIn(tree).findByType(TilePlate);
  const t = transformOf(plate.parent!);
  const at = cutsOf(plate).at(-1)!;
  return {
    cx: round(at.x + at.scale * (STAGE.width / 2 + (t.translateX ?? 0))),
    cy: round(at.y + at.scale * (STAGE.height / 2 + (t.translateY ?? 0))),
    side: round(at.scale * TILE_SIDE[plate.props.size as 'hero'] * (t.scale ?? 1)),
  };
}
/** `tile` as the icon that stands on it. */
const iconAt = (tile: Rect) => ({ cx: tile.pageX + tile.width / 2, cy: tile.pageY + tile.height / 2 - STAGE.pageY, side: tile.width });
/** What a person sees inside the app's shape on this frame, and nothing else: the live page, drawn whole
 *  and above Home, or the icon over it, or one fading into the other. Anything empty is named. */
function contentSeen(tree: Tree): 'page' | 'icon' | 'both' | string {
  const host = tree.root.findAll((n) => typeof n.type === 'string');
  const web = boundWebView(tree);
  const home = tree.root.findAllByType(HomeScreen)[0];
  if (home && host.indexOf(web) < host.indexOf(home.findAll((n) => typeof n.type === 'string')[0])) return 'the page is under Home';
  const over = standInShown(tree);
  if (over === 1) return standIn(tree).findAllByType(TilePlate).length === 1 && iconRect(tree).side > 0 ? 'icon' : 'an empty stand-in';
  if (pageOpacity(tree) !== 1) return `the page at ${pageOpacity(tree)}`;
  // Nothing but the stand-in may be drawn over the page: no other view that is filled, seen and over it.
  const covers = host.slice(host.indexOf(web) + 1).filter((n) => {
    const s = flat(n) ?? {};
    for (let up: Node | null = n; up; up = up.parent) if (up.type === AppStandIn) return false;
    return s.backgroundColor !== undefined && s.backgroundColor !== 'transparent' && s.position === 'absolute' && Number(s.top) <= 0 && s.bottom === 0 && s.left === 0 && s.right === 0 && opacityOf(n) > 0 && !insideModal(n);
  });
  if (covers.length > 0) return 'something covers the page';
  return over === 0 ? 'page' : 'both';
}
const insideModal = (n: Node) => {
  for (let up: Node | null = n; up; up = up.parent) if (hostType(up) === 'Modal') return true;
  return false;
};
/** Every view between the bound WebView and the stage that holds it, the WebView first, its slot last. */
function webViewLine(tree: Tree): Node[] {
  const line: Node[] = [];
  for (let n: Node | null = boundWebView(tree); n && n.type !== MiniAppStage; n = n.parent) {
    if (typeof n.type === 'string') line.push(n);
  }
  return line.slice(0, -1);
}
/** The layout of the WebView and every view holding it: what would resize the page if it changed. */
const LAYOUT_KEYS = ['width', 'height', 'top', 'left', 'right', 'bottom', 'flex', 'display', 'position', 'padding', 'paddingBottom', 'margin', 'borderWidth'];
const webViewLaidOut = (tree: Tree) => webViewLine(tree).map((n) => Object.fromEntries(Object.entries(flat(n) ?? {}).filter(([k]) => LAYOUT_KEYS.includes(k))));
/** The springs and timings assigned since `from`. */
const stepsSince = (from: number) => animations.slice(from).filter(isStep) as Step[];
const isConfig = (step: Step, config: object) => Object.entries(config).every(([k, v]) => step.config?.[k] === v);

/** The generation the last delivery bound its realm at. */
const deliveredGeneration = () => Number(/,generation:(\d+)/.exec(injectedScripts.at(-1) ?? '')?.[1]);
/** The bound WebView's page loads, and the app is delivered into it. */
async function deliver(tree: Tree): Promise<number> {
  await TestRenderer.act(async () => boundWebView(tree).props.onLoadEnd());
  return deliveredGeneration();
}
/** A trusted first paint through the bound WebView, stamped `generation` (by default the last delivery's). */
async function paintAt(tree: Tree, generation: number): Promise<void> {
  const frame = { kind: 'paint', trusted: true, payload: { generation, mountToFirstPaintMs: 12, appName: 'Timer' } };
  await TestRenderer.act(async () => boundWebView(tree).props.onMessage({ nativeEvent: { data: signed(boundWebView(tree), frame) } }));
}
export async function paint(tree: Tree): Promise<void> {
  await paintAt(tree, await deliver(tree));
}
const crashed = (tree: Tree) => tree.root.findAllByType(AppCrashed).length === 1;
const paintTimeouts = () => log.buffer.snapshot().filter((r) => r.level === 'error' && (r.fields as { where?: string } | undefined)?.where === 'paint-timeout').length;
/** Opened from its tile, delivered, grown, but not painted; then left (Android back at depth 0) and
 *  caught mid-way back into the tile, animations held: `release` lets them run. */
async function leaveWhileBooting(tree: Tree): Promise<{ generation: number; release: () => void }> {
  const grow = holdAnimations();
  await tapTile(tree, 'Timer');
  const generation = await deliver(tree);
  await TestRenderer.act(async () => grow());
  const release = holdAnimations();
  await TestRenderer.act(async () => { hardwareBack(); });
  await closeSetsOut();
  await TestRenderer.act(async () => elapseSprings(150));
  return { generation, release };
}
/** The page shows, all of it: the stand-in over it has fully gone. */
const pageShown = (tree: Tree) => standInShown(tree) === 0 && pageOpacity(tree) === 1;

/** Where a view of the app's layers is drawn in the stage: laid out over the whole stage, moved and
 *  scaled from its top-left. */
function drawnRect(node: Node) {
  const t = transformOf(node);
  return { x: t.translateX ?? 0, y: t.translateY ?? 0, w: (t.scaleX ?? 1) * STAGE.width, h: (t.scaleY ?? 1) * STAGE.height };
}
/** Where a view is drawn in the stage, how much its own points are scaled there, and how far in from its
 *  top and bottom it lays out what it holds. */
interface Laid { x: number; y: number; w: number; h: number; sx: number; sy: number; padTop?: number; padBottom?: number }
/** Where `node` is drawn inside `up`: placed by its insets if it is absolute, else filling what `up`'s
 *  padding leaves, then moved and scaled from its top-left. */
function laidIn(up: Laid, node: Node): Laid {
  const s = flat(node) ?? {};
  const t = transformOf(node);
  const padding: Record<string, number | undefined> = { top: up.padTop, bottom: up.padBottom };
  const from: Record<string, unknown> = s.position === 'absolute' ? s : padding;
  const inset = (side: string) => (typeof from[side] === 'number' ? from[side] : 0);
  const sx = up.sx * (t.scaleX ?? t.scale ?? 1);
  const sy = up.sy * (t.scaleY ?? t.scale ?? 1);
  return {
    x: up.x + up.sx * (inset('left') + (t.translateX ?? 0)),
    y: up.y + up.sy * (inset('top') + (t.translateY ?? 0)),
    w: (up.w / up.sx - inset('left') - inset('right')) * sx,
    h: (up.h / up.sy - inset('top') - inset('bottom')) * sy,
    sx,
    sy,
    padTop: (s.paddingTop as number | undefined) ?? 0,
    padBottom: (s.paddingBottom as number | undefined) ?? 0,
  };
}
/** The stage's own view, under the status-bar strip. */
const STAGE_LAID: Laid = { x: AREA.pageX, y: AREA.pageY, w: AREA.width, h: AREA.height, sx: 1, sy: 1 };
/** Where the page itself is drawn in the stage. */
const pageLaid = (tree: Tree): Laid => webViewLine(tree).reverse().reduce(laidIn, STAGE_LAID);
const within = (r: { x: number; y: number; w: number; h: number }, x: number, y: number) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
/** The orb, if a touch at (`x`, `y`) is on its target. */
function orbAt(orb: Node, x: number, y: number): Node | null {
  const frame = orb.findAll((n) => hostType(n) === 'Animated.View')[0];
  const s = flat(frame);
  const size = s.width as number;
  const at = { x: transformOf(frame).translateX ?? 0, y: STAGE.height - (s.bottom as number) - size, w: size, h: size };
  return frame.props.pointerEvents !== 'none' && within(at, x, y) ? orb.findAll((n) => hostType(n) === 'Pressable')[0] : null;
}
/** What a touch at (`x`, `y`) lands on in `node`, drawn in `up`, or `null` when it goes on to what is
 *  under it: both platforms' rule (`RCTViewComponentView.hitTest`, `TouchTargetHelper`). The view drawn
 *  last is asked first; `none` takes nothing, `box-none` only through its children, and a view that
 *  cuts its content takes no touch outside itself. */
function landsOn(node: Node, up: Laid, x: number, y: number): Node | 'home' | null {
  if (node.type === HomeScreen) return 'home';
  if (node.type === Orb) return orbAt(node, x, y);
  const drawn = typeof node.type === 'string';
  const at = drawn ? laidIn(up, node) : up;
  const takes = node.props.pointerEvents ?? 'auto';
  if (takes === 'box-only') throw new Error('No view here takes its children’s touches');
  if (drawn && (takes === 'none' || (flat(node)?.overflow === 'hidden' && !within(at, x, y)))) return null;
  for (const kid of [...node.children].reverse()) {
    const hit = typeof kid === 'string' ? null : landsOn(kid, at, x, y);
    if (hit !== null) return hit;
  }
  return drawn && takes !== 'box-none' && within(at, x, y) ? node : null;
}
/** What a touch at (`x`, `y`) on the screen lands on, of everything drawn there: Home, the WebViews'
 *  slots, the app's layers and the orb. */
function touchAt(tree: Tree, x: number, y: number): Node | 'home' {
  const stage = tree.root.findByType(MiniAppStage);
  const hit = landsOn(stage, STAGE_LAID, x, y);
  if (hit === null) throw new Error(`Nothing takes a touch at ${x}, ${y}`);
  return hit;
}
/** The same by name: Home, the app's page, or the moving app's own shape (`ShapeTouches`). */
function touched(tree: Tree, x: number, y: number): string {
  const hit = touchAt(tree, x, y);
  if (hit === 'home') return 'home';
  if (webViewLine(tree).includes(hit)) return 'page';
  return hit.props.onStartShouldSetResponder?.() === true ? 'shape' : `a ${hostType(hit)}`;
}
/** Points all over the app as drawn (its middle, and 3 pt inside each corner), and, where there is room,
 *  one just outside each of its sides. */
function pointsAround(tree: Tree): { inside: [number, number][]; outside: [number, number][] } {
  const { x, y, w, h } = shapeOf(tree);
  const inside: [number, number][] = [[x + w / 2, y + h / 2], [x + 3, y + 3], [x + w - 3, y + 3], [x + 3, y + h - 3], [x + w - 3, y + h - 3]];
  const outside: [number, number][] = [[x - 2, y + h / 2], [x + w + 2, y + h / 2], [x + w / 2, y - 2], [x + w / 2, y + h + 2]];
  return { inside, outside: outside.filter(([px, py]) => px >= 0 && px <= STAGE.width && py >= 0 && py <= STAGE.height) };
}
/** Whether the view with tag `viewTag`, which a finger was put down on, is still drawn. */
const holdsTouch = (tree: Tree, viewTag: number): boolean => tree.root.findAll((n) => typeof n.type === 'string' && n.props.viewTag === viewTag).length > 0;
/** What the app's touch layer is told when a finger goes down on it or moves, at (`x`, `y`) on the screen. */
const fingerAt = (x: number, y: number) => ({ nativeEvent: { pageX: x, pageY: y } });
const putDown = (node: Node, x = 200, y = 400) => TestRenderer.act(async () => node.props.onResponderGrant(fingerAt(x, y)));
const moveTo = (node: Node, x: number, y: number) => TestRenderer.act(async () => node.props.onResponderMove(fingerAt(x, y)));
const liftFinger = (node: Node) => TestRenderer.act(async () => node.props.onResponderRelease());
/** The centre of the app as drawn. */
const shapeCentre = (tree: Tree): [number, number] => {
  const { x, y, w, h } = shapeOf(tree);
  return [x + w / 2, y + h / 2];
};
/** Whether the orb can be touched and is in the accessibility tree: no view holding it says otherwise. */
function orbReach(tree: Tree) {
  let touch = true;
  let a11y = true;
  for (let up: Node | null = button(tree, COPY.orbMenuOpenLabel); up; up = up.parent) {
    if (up.props.pointerEvents === 'none') touch = false;
    if (up.props.accessibilityElementsHidden === true || up.props.importantForAccessibility === 'no-hide-descendants') a11y = false;
  }
  return { touch, a11y };
}
/** The bundle reads, held: each app's read waits until `answer(appId)` lets it through. */
function holdReads(): (appId: string) => Promise<void> {
  const waiting = new Map<string, () => void>();
  const read = StoreAccess.prototype.activeLaunch;
  StoreAccess.prototype.activeLaunch = function (target) {
    return new Promise((resolve) => waiting.set(target.id, () => resolve(read.call(this, target))));
  };
  return async (appId) => {
    const go = waiting.get(appId);
    waiting.delete(appId);
    await TestRenderer.act(async () => go?.());
    await settle();
  };
}
/** Every syscall's answer held back until the returned call lets them all through. */
function holdSyscalls(): () => void {
  const { handle } = Dispatcher.prototype;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  Dispatcher.prototype.handle = async function held(raw) {
    await gate;
    return handle.call(this, raw);
  };
  return () => {
    Dispatcher.prototype.handle = handle;
    open();
  };
}
/** A call into the host from the realm bound at `generation`. */
const syscallAt = (generation: number, id: number) => JSON.stringify({ kind: 'syscall', trusted: false, payload: { whim: 'syscall', v: SYSCALL_VERSION, id, gen: generation, method: 'diag.echo', params: { payload: id } } });
/** Answers relayed into any WebView so far. */
const relayed = () => injectedScripts.filter((js) => js.includes('__whimRelaySysret(')).length;
/** How strongly Home is dimmed under the app, in shares of a sheet's `scrim`: the view that does it lies
 *  over the whole of Home, strip included, under the page, and takes no touch. 0 with no such view. */
function homeDimmed(tree: Tree): number {
  const host = tree.root.findAll((n) => typeof n.type === 'string');
  const dims = host.filter((n) => [COLORS.light.scrim, COLORS.dark.scrim].includes(String(flat(n)?.backgroundColor)) && !insideModal(n));
  if (dims.length === 0) return 0;
  const [dim] = dims;
  const s = flat(dim);
  if (dims.length > 1 || s.position !== 'absolute' || s.top !== -STRIP || [s.right, s.bottom, s.left].some((v) => v !== 0)) throw new Error('One view dims the whole screen');
  if (dim.props.pointerEvents !== 'none') throw new Error('The dim takes no touch');
  const at = host.indexOf(dim);
  if (at < host.indexOf(tree.root.findByType(HomeScreen).findAll((n) => typeof n.type === 'string').at(-1)!) || at > host.indexOf(boundWebView(tree))) throw new Error('The dim is between Home and the page');
  return opacityOf(dim);
}
/** How strongly the sheet over the app dims all that is under it: its scrim's opacity. */
const sheetDim = (tree: Tree) => {
  const scrim = tree.root.findAll((n) => hostType(n) === 'Animated.View' && flat(n).backgroundColor === COLORS.light.scrim && insideModal(n))[0];
  return scrim === undefined ? 0 : opacityOf(scrim);
};
/** Every frame from here until the app has come to rest or is all but on `tile` (animations held, time
 *  moved 16 ms a frame), Home drawn under it on each: how far out of the tile it is, its shape, what is seen in it, how much of the
 *  stand-in is over the page, where its icon is, and how strongly Home is dimmed. */
async function watch(tree: Tree, tile: Rect) {
  const frames: { k: number; shape: ReturnType<typeof shapeOf>; content: string; over: number; icon: ReturnType<typeof iconRect>; dim: number }[] = [];
  for (let i = 0; i < 60; i++) {
    await TestRenderer.act(async () => { elapseSprings(16); elapse(16); });
    if (!appOpen(tree) || !homeShown(tree)) break;
    const k = grownFrom(tree, tile);
    if (k >= 1) break;
    frames.push({ k, shape: shapeOf(tree), content: contentSeen(tree), over: standInShown(tree), icon: iconRect(tree), dim: homeDimmed(tree) });
    if (i > 5 && k < 0.01) break;
  }
  return frames;
}
/** How many times a realm bound from now on is torn down (`tearDownRealm` ends its `alive`). */
function countTeardowns(): { count: () => number; restore: () => void } {
  const { forRealm } = Dispatcher;
  let torn = 0;
  Dispatcher.forRealm = (realm, ...rest) => {
    let { alive } = realm;
    Object.defineProperty(realm, 'alive', {
      get: () => alive,
      set: (next: boolean) => {
        if (!next) torn += 1;
        alive = next;
      },
    });
    return forRealm.call(Dispatcher, realm, ...rest);
  };
  return { count: () => torn, restore: () => { Dispatcher.forRealm = forRealm; } };
}
/** The first UI frame of a close, on which it finds its tile and sets out. */
const closeSetsOut = () => TestRenderer.act(async () => elapse(1));
/** Leaves the open app (Android back at depth 0) and lets it shrink until `k` of it is left. */
async function shrinkTo(tree: Tree, k: number): Promise<void> {
  await TestRenderer.act(async () => { hardwareBack(); });
  await closeSetsOut();
  for (let i = 0; i < 40 && grownFrom(tree, TIMER_TILE) > k; i++) await TestRenderer.act(async () => elapseSprings(20));
}

export async function runAppMorphUiTests(h: Harness): Promise<void> {
  await h.test('M2: a tapped tile’s app grows from that tile’s measured rect to the screen on morph, its icon in the middle of it, and Home stays under it until it covers the screen; a page that has not painted is never what grows', async () => {
    await withLauncher(async ({ tree }) => {
      const from = animations.length;
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      h.ok(appOpen(tree) && homeShown(tree), 'the app opens over Home, which stays drawn under it');
      h.eq(insetsOf(tree), insetsAt(TIMER_TILE), 'it sets out exactly on the tapped tile (the second tile, not the first)');
      h.eq(round(shapeOf(tree).r), round(TILE.corner * TIMER_TILE.width), 'with the tile’s corners');
      h.eq(iconRect(tree), iconAt(TIMER_TILE), 'and its icon is the tile: at its place, at its size');
      const grow = stepsSince(from).filter((s) => s.kind === 'spring' && isConfig(s, MORPH));
      h.ok(grow.length === 1 && grow[0].to === 1, 'it grows on morph');
      const frames = await watch(tree, TIMER_TILE);
      h.ok(frames.length > 10, `watched on its way (${frames.length} frames), Home under it on each`);
      h.eq([...new Set(frames.map((f) => f.content))], ['icon'], 'every frame shows the app’s icon on its bg, never an empty surface');
      h.eq(frames.filter((f) => Math.abs(f.icon.cx - (f.shape.x + f.shape.w / 2)) > 0.01 || Math.abs(f.icon.cy - (f.shape.y + f.shape.h / 2)) > 0.01), [], 'in the middle of what the shape shows');
      h.eq(frames.filter((f) => f.icon.side > f.shape.w + 0.01 || f.icon.side < TIMER_TILE.width - 0.01), [], 'never wider than the shape, nor smaller than the tile');
      await TestRenderer.act(async () => release());
      h.eq(insetsOf(tree), FULL, 'grown, the app is the screen');
      h.eq(iconRect(tree), { cx: STAGE.width / 2, cy: STAGE.height / 2, side: TILE_SIDE.hero }, 'its icon in the middle of it');
      h.ok(!homeShown(tree), 'and Home goes once the app covers it');
      h.ok(!pageShown(tree), 'the page stays unseen until this launch paints, whatever the wait');
      await paint(tree);
      h.ok(pageShown(tree), 'and shows once it has');
    });
  });

  await h.test('M2: an app whose tile is not measured yet shows nothing until it is, then sets out from the tile: no frame of it in the middle of the screen', async () => {
    await withLauncher(async ({ tree }) => {
      const release = holdAnimations();
      let missing = 3;
      measuring.rectOf = (node) => (placeOf(node) === TIMER_TILE && missing > 0 ? rect(0, 0, 0, 0) : placeOf(node));
      await tapTile(tree, 'Timer');
      const frames: { missing: boolean; shape: ReturnType<typeof shapeOf> }[] = [];
      for (let i = 0; i < 8; i++) {
        await TestRenderer.act(async () => { elapseSprings(16); elapse(16); });
        frames.push({ missing: missing > 0, shape: shapeOf(tree) });
        missing -= 1;
      }
      h.eq(frames.filter((f) => f.missing).map((f) => f.shape.opacity), [0, 0, 0], 'nothing of the app is seen over Home');
      const first = frames.find((f) => !f.missing)!;
      h.ok(first.shape.opacity === 1 && first.shape.w < TIMER_TILE.width * 1.6 && frames.at(-1)!.shape.w > first.shape.w, `then it grows, from its tile (${first.shape.w.toFixed(0)} pt wide at first)`);
      await TestRenderer.act(async () => release());
      h.eq(insetsOf(tree), FULL, 'to the whole screen');
    });
    await withLauncher(async ({ tree }) => {
      const release = holdAnimations();
      measuring.rectOf = (node) => (placeOf(node) === TIMER_TILE ? rect(0, 0, 0, 0) : placeOf(node));
      await tapTile(tree, 'Timer');
      for (let i = 0; i < 40 && shapeOf(tree).opacity === 0; i++) await TestRenderer.act(async () => { elapseSprings(16); elapse(16); });
      h.ok(shapeOf(tree).opacity > 0, 'an app whose tile is never found opens all the same');
      await TestRenderer.act(async () => release());
      h.eq([insetsOf(tree), homeShown(tree)], [FULL, false], 'and covers the screen');
    });
  });

  await h.test('M2: a page that paints while the app grows shows from then on, still growing, above Home; a paint stamped for another launch shows nothing', async () => {
    await withLauncher(async ({ tree }) => {
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      const generation = await deliver(tree);
      await TestRenderer.act(async () => elapseSprings(70));
      await paintAt(tree, generation - 1);
      await TestRenderer.act(async () => elapse(FADE_IN_MS));
      h.eq(contentSeen(tree), 'icon', 'another launch’s paint leaves the icon over the page');
      await paintAt(tree, generation);
      const frames = await watch(tree, TIMER_TILE);
      h.eq(frames.map((f) => f.content).filter((c) => !['icon', 'both', 'page'].includes(c)), [], 'its own fades the icon away over the page, with nothing empty between');
      const first = frames.find((f) => f.content === 'page');
      h.ok(first !== undefined && first.k < 0.9, `and the live page itself does the rest of the way, over Home (from ${first?.k.toFixed(2)} of it)`);
      await TestRenderer.act(async () => release());
      h.ok(pageShown(tree), 'grown, it is the page');
    });
  });

  await h.test('M2: what grows is the app’s bg in light and dark, never the tint: no frame shows the tint larger than the icon, and nothing rounded is scaled unevenly', async () => {
    try {
      for (const scheme of ['light', 'dark'] as const) {
        setColorScheme(scheme);
        await withLauncher(async ({ tree }) => {
          const release = holdAnimations();
          await tapTile(tree, 'Timer');
          const tints = new Set<unknown>([TINTS.ocean.light, TINTS.ocean.dark]);
          for (const ms of [0, 60, 160, 400]) {
            await TestRenderer.act(async () => elapseSprings(ms));
            const app = tree.root.findByType(MiniAppView);
            const filled = app.findAll((n) => typeof n.type === 'string').map((n) => flat(n)?.backgroundColor).filter((c) => c !== undefined && c !== 'transparent');
            h.ok(standIn(tree).findAll((n) => typeof n.type === 'string' && flat(n)?.backgroundColor === COLORS[scheme].bg).length === 1, `${scheme}, +${ms} ms: the stand-in is the bg`);
            h.eq(filled.filter((c) => tints.has(c)), [], `${scheme}, +${ms} ms: no view is filled with the tint`);
            h.ok(iconRect(tree).side <= TILE_SIDE.hero + 0.01, `${scheme}, +${ms} ms: the tint is the icon`);
            h.ok(app.findAll((n) => typeof n.type === 'string' && Boolean(flat(n)?.borderRadius)).every((n) => !('scaleX' in transformOf(n) || 'scaleY' in transformOf(n))), `${scheme}, +${ms} ms: no rounded view is scaled unevenly`);
          }
          await TestRenderer.act(async () => release());
        });
      }
    } finally {
      setColorScheme('light');
    }
  });

  await h.test('M2/M3: Home dims under the app by the sheets’ scrim, exactly as far as the app is out of its tile, in and out, light and dark; the app covers the status-bar strip too, and nothing stays dim on the screen or on Home', async () => {
    try {
      for (const scheme of ['light', 'dark'] as const) {
        setColorScheme(scheme);
        await withLauncher(async ({ tree }) => {
          const release = holdAnimations();
          await tapTile(tree, 'Timer');
          h.eq(homeDimmed(tree), 0, `${scheme}: on the tile, Home is as it was`);
          const scrims = tree.root.findAll((n) => hostType(n) === 'Animated.View' && flat(n).backgroundColor === COLORS[scheme].scrim && !insideModal(n));
          h.eq(scrims.length, 1, `${scheme}: what dims it is that scheme’s scrim`);
          await paint(tree);
          const opening = await watch(tree, TIMER_TILE);
          h.eq(opening.filter((f) => Math.abs(f.dim - Math.min(1, f.k)) > 0.001).map((f) => [f.k, f.dim]), [], `${scheme}: opening, the dim is how far out the app is`);
          h.ok(opening.some((f) => f.dim > 0.9), `${scheme}: all of the scrim by the end`);
          await TestRenderer.act(async () => release());
          h.eq([insetsOf(tree), homeShown(tree), homeDimmed(tree)], [FULL, false, 0], `${scheme}: then the app is the whole screen and the dim has gone with Home`);
          const close = holdAnimations();
          await TestRenderer.act(async () => { hardwareBack(); });
          await closeSetsOut();
          const closing = await watch(tree, TIMER_TILE);
          h.eq(closing.filter((f) => Math.abs(f.dim - f.k) > 0.001).map((f) => [f.k, f.dim]), [], `${scheme}: closing, it clears as the app shrinks`);
          h.ok(closing[0].dim > 0.9 && closing.at(-1)!.dim < 0.02, `${scheme}: from all of it to none`);
          await TestRenderer.act(async () => close());
          h.eq([homeShown(tree), homeDimmed(tree)], [true, 0], `${scheme}: Home is as it was`);
        });
      }
    } finally {
      setColorScheme('light');
    }
  });

  await h.test('M2/M3: whatever turns or ends the way, the dim goes on from where it is and none is left: back mid-open, the tile tapped mid-close, an app that fails as it opens, one with no tile to go into', async () => {
    await withLauncher(async ({ tree }) => {
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      await paint(tree);
      for (let i = 0; i < 40 && grownFrom(tree, TIMER_TILE) < 0.6; i++) await TestRenderer.act(async () => { elapseSprings(16); elapse(16); });
      const midOpen = homeDimmed(tree);
      h.ok(midOpen > 0.55 && midOpen < 0.9, `mid-open Home is half dim (${midOpen.toFixed(2)})`);
      await TestRenderer.act(async () => { hardwareBack(); });
      h.eq(homeDimmed(tree), midOpen, 'back changes nothing on its own frame');
      for (let i = 0; i < 40 && grownFrom(tree, TIMER_TILE) > 0.4; i++) await TestRenderer.act(async () => elapseSprings(16));
      const midClose = homeDimmed(tree);
      await tapTile(tree, 'Timer');
      h.eq(homeDimmed(tree), midClose, 'nor does its tile, tapped as it goes back in');
      const out = await watch(tree, TIMER_TILE);
      h.ok(out.every((f, i) => Math.abs(f.dim - (i === 0 ? midClose : out[i - 1].dim)) < 0.25) && out.at(-1)!.dim > 0.9, 'it dims on from there, with no jump');
      await TestRenderer.act(async () => { hardwareBack(); });
      await TestRenderer.act(async () => release());
      h.eq([appOpen(tree), homeShown(tree), homeDimmed(tree)], [false, true, 0], 'and left at last, Home is not dim');
    });
    await withLauncher(async ({ tree, clock }) => {
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      await deliver(tree);
      await TestRenderer.act(async () => elapseSprings(150));
      h.ok(homeDimmed(tree) > 0.2, 'an app on its way out dims Home');
      const hold = holdHops();
      await TestRenderer.act(async () => clock.fire(STARTUP_DEADLINE_MS));
      h.ok(crashed(tree), 'it fails there');
      h.eq(tree.root.findAll((n) => typeof n.type === 'string' && flat(n)?.backgroundColor === COLORS.light.scrim && !insideModal(n)).map(opacityOf), [0], 'and with the crash screen over its area, nothing dims the strip, even before Home is taken away');
      await TestRenderer.act(async () => hold.release());
      await TestRenderer.act(async () => release());
      await TestRenderer.act(async () => { hardwareBack(); });
      await settle();
      h.eq([appOpen(tree), homeShown(tree), homeDimmed(tree)], [false, true, 0], 'left, Home is not dim');
    });
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      const release = holdAnimations();
      measuring.rectOf = (node) => (placeOf(node) === TIMER_TILE ? rect(0, 0, 0, 0) : placeOf(node));
      await TestRenderer.act(async () => { hardwareBack(); });
      const dims: number[] = [];
      for (let i = 0; i < 60 && appOpen(tree); i++) {
        await TestRenderer.act(async () => { elapse(16); elapseSprings(16); });
        if (appOpen(tree) && pageOpacity(tree) < 1) dims.push(homeDimmed(tree));
      }
      h.ok(dims.length > 5 && dims.every((d) => d === 0), 'an app that fades where it is lifts nothing off Home, so nothing dims');
      await TestRenderer.act(async () => release());
      h.eq(homeDimmed(tree), 0, 'nor after it');
    });
  });

  await h.test('M2/M3 under Reduce Motion: the cross-fade never dims Home', async () => {
    await withLauncher(async ({ tree }) => {
      const release = holdAnimations();
      const dims: number[] = [];
      const fade = async () => {
        for (let i = 0; i < 12; i++) {
          await TestRenderer.act(async () => elapse(16));
          if (appOpen(tree)) dims.push(homeDimmed(tree));
        }
      };
      await tapTile(tree, 'Timer');
      await paint(tree);
      await fade();
      await TestRenderer.act(async () => { hardwareBack(); });
      await fade();
      h.ok(dims.length > 12 && dims.every((d) => d === 0), `no frame is dimmed (${dims.length} frames)`);
      await TestRenderer.act(async () => release());
    }, true);
  });

  await h.test('M3: Back to your apps: the Whim sheet’s scrim goes ahead of its card, so the app shrinks in its own colours and Home under it is never dimmed twice over', async () => {
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      await press(button(tree, COPY.orbMenuOpenLabel));
      h.eq(sheetDim(tree), 1, 'the sheet dims the app');
      const release = holdAnimations();
      await press(button(tree, COPY.whimSheetBackToApps));
      await closeSetsOut();
      const frames: { k: number; over: number; home: number }[] = [];
      for (let i = 0; i < 24 && appOpen(tree); i++) {
        await TestRenderer.act(async () => { elapseSprings(16); elapse(16); });
        if (appOpen(tree)) frames.push({ k: grownFrom(tree, TIMER_TILE), over: sheetDim(tree), home: homeDimmed(tree) });
      }
      h.ok(frames[0].over > 0.6, `the page brightens over several frames, not at once (${frames[0].over.toFixed(2)})`);
      h.ok(frames.every((f, i) => i === 0 || f.over <= frames[i - 1].over), 'and never darkens again');
      h.eq(frames.slice(10).map((f) => f.over), frames.slice(10).map(() => 0), 'the sheet’s scrim has gone in 160 ms, its card still on its way');
      // What the two leave of Home's light, in shares of one scrim at its strongest (the dark one).
      const alpha = parseFloat(COLORS.dark.scrim.split(',')[3]);
      const both = frames.map((f) => (1 - (1 - alpha * f.over) * (1 - alpha * f.home)) / alpha);
      h.ok(both.every((d, i) => round(d) <= 1 || frames[i].k > 0.8), `with more than a rim of Home in sight, it is never darker than under one scrim (${both.map((d) => d.toFixed(2)).join(' ')})`);
      h.ok(both.every((d, i) => i === 0 || d <= both[i - 1] + 0.001), 'and it only ever clears');
      await TestRenderer.act(async () => release());
      h.eq([homeDimmed(tree), sheetDim(tree)], [0, 0], 'nothing is left of either');
      await tapTile(tree, 'Timer');
      await paint(tree);
      await press(button(tree, COPY.orbMenuOpenLabel));
      h.eq(sheetDim(tree), 1, 'the next Whim sheet dims the app as before');
    });
  });

  await h.test('M2/M3: the WebView is never laid out again while the app grows, shows, and shrinks: it is cut and evenly scaled, its top at the shape’s top, the whole width of it in the shape', async () => {
    await withLauncher(async ({ tree }) => {
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      const web = boundWebView(tree);
      const still = JSON.stringify(webViewLaidOut(tree));
      const seen: string[] = [];
      const misfits: unknown[] = [];
      const look = () => {
        seen.push(JSON.stringify(webViewLaidOut(tree)));
        const [, page] = cutsOf(boundWebView(tree));
        const s = shapeOf(tree);
        if (Math.abs(page.x - s.x) > 0.01 || Math.abs(page.y - s.y) > 0.01 || Math.abs(page.w - s.w) > 0.01) misfits.push({ page, s });
      };
      for (const ms of [40, 200]) {
        await TestRenderer.act(async () => elapseSprings(ms));
        look();
      }
      await TestRenderer.act(async () => release());
      await paint(tree);
      look();
      const hold = holdAnimations();
      await press(button(tree, COPY.orbMenuOpenLabel));
      await press(button(tree, COPY.whimSheetBackToApps));
      look();
      for (const ms of [60, 90, 60]) {
        await TestRenderer.act(async () => elapseSprings(ms));
        look();
      }
      h.ok(homeShown(tree) && appOpen(tree) && boundWebView(tree) === web, 'shrinking, the same WebView is still drawn over Home');
      h.ok(seen.every((frame) => frame === still), `its layout, and that of the views holding it, is the same on every frame: ${still}`);
      h.eq(misfits, [], 'and the page is as wide as the shape and starts at its top');
      await TestRenderer.act(async () => hold());
    });
  });

  await h.test('M2/M3: the page starts right under the status-bar strip, which the app covers too: at rest, and by as much of the app’s own points on every frame of the way out of the tile and back', async () => {
    await withLauncher(async ({ tree }) => {
      const tops: number[] = [];
      /** How far under the top of the app, as drawn, its page starts, in the app's own points. */
      const look = () => {
        const page = pageLaid(tree);
        tops.push(round((page.y - shapeOf(tree).y) / page.sy));
      };
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      for (let i = 0; i < 8; i++) {
        await TestRenderer.act(async () => elapseSprings(30));
        look();
      }
      await TestRenderer.act(async () => release());
      await paint(tree);
      const { x, y, w, h: tall } = pageLaid(tree);
      h.eq([x, y, w, tall], [AREA.pageX, AREA.pageY, AREA.width, AREA.height], 'at rest the page is the screen under the strip, no more and no less');
      look();
      const hold = holdAnimations();
      await shrinkTo(tree, 0.9);
      for (let i = 0; i < 8 && appOpen(tree); i++) {
        look();
        await TestRenderer.act(async () => elapseSprings(30));
      }
      h.ok(tops.length >= 15, `looked at on the way out, at rest and on the way back (${tops.length} frames)`);
      h.eq([...new Set(tops)], [STRIP], 'the strip’s height on every frame');
      await TestRenderer.act(async () => hold());
    });
  });

  await h.test('M2/M3: on a screen wider than tall, or a tile that is not square, the app still covers its shape and the two cuts leave exactly that shape', () => {
    for (const at of [
      { x: 112, y: 240, width: 64, height: 64, frameWidth: 390, frameHeight: 824 },
      { x: 700, y: 100, width: 64, height: 64, frameWidth: 1180, frameHeight: 796 },
      { x: 20, y: 300, width: 200, height: 40, frameWidth: 390, frameHeight: 824 },
      { x: 20, y: 300, width: 40, height: 200, frameWidth: 390, frameHeight: 824 },
    ]) {
      for (const k of [0, 0.1, 0.5, 0.9, 1]) {
        const s = shapeAt(k, at, false);
        const c = clipOf(k, at, false);
        const want = s.full ? [0, 0, at.frameWidth, at.frameHeight] : [s.x, s.y, s.w, s.h];
        const outer = { x: c.outer.x, y: c.outer.y };
        const inner = { x: outer.x + c.scale * c.inner.x, y: outer.y + c.scale * c.inner.y };
        const [w, tall] = [at.frameWidth * c.scale, at.frameHeight * c.scale];
        const left = [Math.max(outer.x, inner.x), Math.max(outer.y, inner.y)];
        const got = [...left, Math.min(outer.x, inner.x) + w - left[0], Math.min(outer.y, inner.y) + tall - left[1]];
        h.eq(got.map(round), want.map(round), `${at.width}×${at.height} in ${at.frameWidth}×${at.frameHeight}, ${k} of the way out`);
      }
    }
  });

  await h.test('M3: leaving, the live page itself shrinks into its tile on smooth, on top of Home and never covered, handing over to the icon near the tile; its realm is torn down after that, once', async () => {
    await withLauncher(async ({ tree }) => {
      const closes = countTeardowns();
      try {
        await tapTile(tree, 'Timer');
        await paint(tree);
        const web = boundWebView(tree);
        const delivered = injectedScripts.length;
        await press(button(tree, COPY.orbMenuOpenLabel));
        const from = animations.length;
        const release = holdAnimations();
        await press(button(tree, COPY.whimSheetBackToApps));
        await closeSetsOut();
        h.ok(homeShown(tree) && contentSeen(tree) === 'page', 'Home is drawn under the page, which is still what is seen');
        const shrink = stepsSince(from).filter((s) => s.kind === 'spring' && s.to === 0 && isConfig(s, SMOOTH));
        h.eq(shrink.length, 1, 'and it shrinks on smooth');
        const frames = await watch(tree, TIMER_TILE);
        h.ok(frames.length > 10, `watched on its way (${frames.length} frames)`);
        h.eq(frames.filter((f) => f.k > 0.5 && f.content !== 'page').map((f) => [f.k, f.content]), [], 'for the first half nothing but the page is seen');
        h.eq(frames.map((f) => f.content).filter((c) => !['page', 'both', 'icon'].includes(c)), [], 'and no frame is empty');
        h.ok(frames.every((f, i) => i === 0 || f.over >= frames[i - 1].over), 'the icon only ever comes in over it');
        const last = frames.at(-1)!;
        h.ok(last.k < 0.02 && last.content === 'icon', `near the tile it is the icon alone (${last.k.toFixed(3)})`);
        const tile = iconAt(TIMER_TILE);
        h.ok(Math.abs(last.icon.cx - tile.cx) < 6 && Math.abs(last.icon.cy - tile.cy) < 12 && Math.abs(last.icon.side - tile.side) < 8, `landing on the tile: ${JSON.stringify(last.icon)}`);
        h.ok(boundWebView(tree) === web && closes.count() === 0, 'up to there its realm is alive');
        h.eq(injectedScripts.length, delivered, 'and nothing has been sent to the page: not reset, not scrolled');
        await TestRenderer.act(async () => release());
        h.ok(!appOpen(tree) && homeShown(tree), 'in the tile, the launch ends on Home');
        h.ok(!tree.root.findAll((n) => n === web).length, 'with its WebView');
        h.eq(closes.count(), 1, 'and its realm is torn down, once');
      } finally {
        closes.restore();
      }
    });
  });

  await h.test('M3: Home drawn afresh under the app can find its tile late, and lay it out higher on its first two frames: the close waits for the tile, whole, and never jumps', async () => {
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      await press(button(tree, COPY.orbMenuOpenLabel));
      const release = holdAnimations();
      // As measured on an iOS 27 simulator: the first two frames of a Home mounted afresh under an app
      // opened from History lay its grid out 108 pt higher (no status bar, no navigation bar yet).
      let missing = 3;
      let lagging = 2;
      measuring.rectOf = (node) => {
        const at = placeOf(node);
        if (at !== TIMER_TILE) return at;
        if (missing > 0) return rect(0, 0, 0, 0);
        return lagging > 0 ? { ...TIMER_TILE, pageY: TIMER_TILE.pageY - 108 } : at;
      };
      await press(button(tree, COPY.whimSheetBackToApps));
      const frames: { shape: ReturnType<typeof shapeOf>; missing: boolean; content: string }[] = [];
      for (let frame = 0; frame < 20; frame++) {
        await TestRenderer.act(async () => { elapse(16); elapseSprings(16); });
        frames.push({ shape: shapeOf(tree), missing: missing > 0, content: contentSeen(tree) });
        if (missing > 0) missing -= 1;
        else lagging -= 1;
      }
      const waiting = frames.filter((f) => f.missing);
      h.ok(waiting.length === 3 && waiting.every((f) => f.shape.w === STAGE.width && f.shape.h === STAGE.height && f.content === 'page'), 'with no tile yet, the page stays whole');
      const steps = frames.slice(1).map((f, i) => Math.abs(f.shape.y - frames[i].shape.y));
      h.ok(Math.max(...steps) < 45, `then sets out with no jump (${steps.map((d) => d.toFixed(0)).join(' ')})`);
      await TestRenderer.act(async () => release());
      h.ok(!appOpen(tree) && homeShown(tree), 'and the launch ends on Home');
    });
  });

  await h.test('M3: an app with no tile on Home to go into fades where it is, its page whole, and ends', async () => {
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      measuring.rectOf = (node) => {
        const at = placeOf(node);
        return at === TIMER_TILE ? rect(0, 0, 0, 0) : at;
      };
      const release = holdAnimations();
      await TestRenderer.act(async () => { hardwareBack(); });
      const seen: { page: number; insets: unknown }[] = [];
      for (let i = 0; i < 60 && appOpen(tree); i++) {
        await TestRenderer.act(async () => { elapse(16); elapseSprings(16); });
        if (appOpen(tree)) seen.push({ page: round(pageOpacity(tree)), insets: insetsOf(tree) });
      }
      h.ok(!appOpen(tree) && homeShown(tree), 'the launch ends on Home');
      h.ok(seen.some((f) => f.page > 0 && f.page < 1) && seen.every((f) => JSON.stringify(f.insets) === JSON.stringify(FULL)), `after a fade at the screen’s size: ${JSON.stringify(seen.map((f) => f.page))}`);
      await TestRenderer.act(async () => release());
    });
  });

  await h.test('M2: back mid-open turns it round from where it is, on smooth, with no fade first; Android back at depth 0 leaves the same way', async () => {
    await withLauncher(async ({ tree }) => {
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      await TestRenderer.act(async () => elapseSprings(150));
      const before = insetsOf(tree);
      const k = grownFrom(tree, TIMER_TILE);
      const from = animations.length;
      await TestRenderer.act(async () => { hardwareBack(); });
      h.eq(insetsOf(tree), before, `back leaves the app where it was (${k.toFixed(2)}), no jump`);
      const steps = stepsSince(from);
      h.ok(steps.some((s) => s.kind === 'spring' && s.to === 0 && isConfig(s, SMOOTH)), 'and turns it back toward the tile on smooth');
      h.eq(contentSeen(tree), 'icon', 'still its icon: the page has not painted');
      await TestRenderer.act(async () => elapseSprings(60));
      h.ok(grownFrom(tree, TIMER_TILE) < k, 'it heads back into the tile');
      await TestRenderer.act(async () => release());
      h.ok(!appOpen(tree) && homeShown(tree), 'and the launch ends on Home');
    });
  });

  await h.test('M2: back mid-open after the page painted shrinks the page from where it is and brings the icon back over the last of the way, never a jump or an empty shape', async () => {
    await withLauncher(async ({ tree }) => {
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      await paint(tree);
      for (let i = 0; i < 40 && grownFrom(tree, TIMER_TILE) < 0.6; i++) await TestRenderer.act(async () => { elapseSprings(16); elapse(16); });
      h.ok(appOpen(tree) && homeShown(tree) && contentSeen(tree) === 'page', `painted mid-open, the page itself is what grows (${contentSeen(tree)})`);
      const before = [insetsOf(tree), standInShown(tree)];
      await TestRenderer.act(async () => { hardwareBack(); });
      h.eq([insetsOf(tree), standInShown(tree)], before, 'back changes nothing on its own frame');
      const seen = await watch(tree, TIMER_TILE);
      h.eq(seen.map((f) => f.content).filter((c) => !['page', 'icon', 'both'].includes(c)), [], 'every frame back in shows the page, the icon, or one fading into the other');
      const jumps = seen.slice(1).filter((f, i) => Math.abs(f.over - seen[i].over) > 0.35);
      h.eq(jumps, [], 'and the icon never pops over the page');
      await TestRenderer.act(async () => release());
      h.ok(!appOpen(tree) && homeShown(tree), 'and the launch ends on Home');
    });
  });

  await h.test('M3: a tap on its tile mid-close turns the app back out from where it is on morph, the same launch in the same WebView', async () => {
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      const web = boundWebView(tree);
      const delivered = injectedScripts.length;
      const release = holdAnimations();
      await TestRenderer.act(async () => { hardwareBack(); });
      await closeSetsOut();
      await TestRenderer.act(async () => elapseSprings(150));
      const before = insetsOf(tree);
      const k = grownFrom(tree, TIMER_TILE);
      h.ok(k > 0 && k < 1 && homeShown(tree), `mid-close (${k.toFixed(2)}) Home is under the app`);
      const from = animations.length;
      await tapTile(tree, 'Timer');
      h.eq(insetsOf(tree), before, 'the tap leaves the app where it was');
      h.ok(stepsSince(from).some((s) => s.kind === 'spring' && s.to === 1 && isConfig(s, MORPH)), 'and turns it back out on morph');
      h.ok(boundWebView(tree) === web && injectedScripts.length === delivered, 'the same launch: its WebView kept, nothing delivered again');
      await TestRenderer.act(async () => release());
      h.ok(appOpen(tree) && !homeShown(tree), 'grown, the app covers the screen and Home goes');
      h.ok(pageShown(tree), 'and its page shows again');
      const generation = Number(/,generation:(\d+)/.exec(injectedScripts.at(-1) ?? '')?.[1]);
      const write = { kind: 'syscall', trusted: false, payload: { whim: 'syscall', v: SYSCALL_VERSION, id: 1, gen: generation, method: 'diag.echo', params: { payload: 1 } } };
      await TestRenderer.act(async () => web.props.onMessage({ nativeEvent: { data: signed(web, write) } }));
      await settle();
      const replies = (web.props.injected as string[]).filter((s) => s.includes('__whimRelaySysret('));
      h.ok(replies.length === 1 && replies[0].includes('\\"ok\\":true'), `its realm was never torn down: a call after the reopen is still answered (${replies.join(' ').slice(0, 160)})`);
    });
  });

  await h.test('M3: an app turned back out while it boots still has its startup deadline: with no paint it fails to the crash screen; one that ends while it goes back in fails it only once it is back out', async () => {
    await withLauncher(async ({ tree, clock }) => {
      const { release } = await leaveWhileBooting(tree);
      h.eq(clock.count(STARTUP_DEADLINE_MS), 1, 'leaving, its startup deadline keeps running');
      await tapTile(tree, 'Timer');
      await TestRenderer.act(async () => release());
      h.ok(appOpen(tree) && !pageShown(tree) && !crashed(tree), 'turned back out, it is still booting');
      h.eq(clock.count(STARTUP_DEADLINE_MS), 1, 'with its startup deadline armed');
      await TestRenderer.act(async () => clock.fire(STARTUP_DEADLINE_MS));
      h.ok(crashed(tree), 'and with no paint, the deadline fails it to the crash screen');
    });
    await withLauncher(async ({ tree, clock }) => {
      const { release } = await leaveWhileBooting(tree);
      log.buffer.clear();
      await TestRenderer.act(async () => clock.fire(STARTUP_DEADLINE_MS));
      h.ok(appOpen(tree) && homeShown(tree) && !crashed(tree) && grownFrom(tree, TIMER_TILE) < 1, 'a deadline that ends while it goes back in leaves it going: no crash screen over Home');
      h.eq(paintTimeouts(), 0, 'and records no failure yet');
      await tapTile(tree, 'Timer');
      h.ok(crashed(tree), 'turned back out, it fails to the crash screen at once');
      h.eq(paintTimeouts(), 1, 'recorded once');
      await TestRenderer.act(async () => release());
    });
    await withLauncher(async ({ tree, clock }) => {
      const { release } = await leaveWhileBooting(tree);
      log.buffer.clear();
      await TestRenderer.act(async () => clock.fire(STARTUP_DEADLINE_MS));
      await TestRenderer.act(async () => release());
      h.ok(!appOpen(tree) && homeShown(tree) && !crashed(tree), 'left for good, it goes into its tile as any app does');
      h.eq(paintTimeouts(), 0, 'and an app the person left is not recorded as failed');
    });
  });

  await h.test('M3: an app turned back out while it boots is the same realm: a paint stamped at the generation it was delivered with opens it, and disarms the deadline', async () => {
    await withLauncher(async ({ tree, clock }) => {
      const { generation, release } = await leaveWhileBooting(tree);
      const delivered = injectedScripts.length;
      await tapTile(tree, 'Timer');
      await TestRenderer.act(async () => release());
      h.eq(injectedScripts.length, delivered, 'nothing is delivered again');
      await paintAt(tree, generation);
      await TestRenderer.act(async () => elapse(FADE_IN_MS));
      h.ok(pageShown(tree), 'the realm delivered before the close paints, and the page shows');
      h.eq(clock.count(STARTUP_DEADLINE_MS), 0, 'its paint ends the startup deadline');
    });
    await withLauncher(async ({ tree, clock }) => {
      const { generation, release } = await leaveWhileBooting(tree);
      log.buffer.clear();
      await TestRenderer.act(async () => clock.fire(STARTUP_DEADLINE_MS));
      await paintAt(tree, generation);
      await tapTile(tree, 'Timer');
      await TestRenderer.act(async () => release());
      await TestRenderer.act(async () => elapse(FADE_IN_MS));
      h.ok(pageShown(tree) && !crashed(tree), 'a paint after a deadline that ended while it went back in still opens it');
      h.eq(paintTimeouts(), 0, 'and no failure is recorded');
    });
  });

  await h.test('M3: a close that ends unmounts the realm: the next open is a new realm in a new WebView, and a paint stamped for the closed one cannot open it', async () => {
    await withLauncher(async ({ tree, clock }) => {
      await tapTile(tree, 'Timer');
      const first = await deliver(tree);
      const web = boundWebView(tree);
      const release = holdAnimations();
      await TestRenderer.act(async () => { hardwareBack(); });
      await TestRenderer.act(async () => release());
      h.ok(!appOpen(tree) && homeShown(tree), 'the close ends on Home');
      await tapTile(tree, 'Timer');
      const second = await deliver(tree);
      h.ok(boundWebView(tree) !== web, 'the next open is in another WebView');
      h.ok(second > first, `delivered at a later generation (${first} → ${second})`);
      await paintAt(tree, first);
      await TestRenderer.act(async () => elapse(FADE_IN_MS));
      h.ok(!pageShown(tree) && clock.count(STARTUP_DEADLINE_MS) === 1, 'a paint stamped for the closed realm opens nothing, and the deadline stays armed');
      await paintAt(tree, second);
      await TestRenderer.act(async () => elapse(FADE_IN_MS));
      h.ok(pageShown(tree) && clock.count(STARTUP_DEADLINE_MS) === 0, 'the new realm’s own paint does');
    });
  });

  await h.test('M2/M3 under Reduce Motion: the app keeps the screen’s size and cross-fades over Home in 160 ms, in and out, and no spring runs; with motion, the same moments spring', async () => {
    for (const reduced of [false, true]) {
      await withLauncher(async ({ tree }) => {
        const from = animations.length;
        const release = holdAnimations();
        await tapTile(tree, 'Timer');
        const opening = { insets: insetsOf(tree), opacity: shapeOf(tree).opacity };
        await TestRenderer.act(async () => release());
        const opened = stepsSince(from);
        await paint(tree);
        await press(button(tree, COPY.orbMenuOpenLabel));
        const leaving = animations.length;
        const close = holdAnimations();
        await press(button(tree, COPY.whimSheetBackToApps));
        await closeSetsOut();
        await TestRenderer.act(async () => close());
        h.ok(!appOpen(tree) && homeShown(tree), `${reduced ? 'reduced' : 'motion'}: open and closed, Home again`);
        const steps = [...opened, ...stepsSince(leaving)];
        // The open's growth, and the close's shrink (the sheet over the app leaves downward, never to 0).
        const springs = [...opened.filter((s) => s.kind === 'spring' && s.to === 1 && isConfig(s, MORPH)), ...stepsSince(leaving).filter((s) => s.kind === 'spring' && s.to === 0 && isConfig(s, SMOOTH))];
        if (reduced) {
          h.eq(opening, { insets: FULL, opacity: 0 }, 'reduced: the app is the screen from the start, unseen, and fades in');
          h.eq(springs.length, 0, 'reduced: no morph or smooth spring');
          const fades = steps.filter((s) => s.kind === 'timing');
          h.ok(fades.length > 0 && fades.every((s) => s.config?.reduceMotion === ReduceMotion.Never), 'reduced: every fade is played, not skipped by the system setting');
          h.ok(fades.some((s) => s.to === 1 && s.config?.duration === FADE_IN_MS), 'reduced: the cross-fade in takes 160 ms');
        } else {
          h.eq(opening, { insets: insetsAt(TIMER_TILE), opacity: 1 }, 'motion: the app sets out on the tile');
          h.eq(springs.map((s) => s.to), [1, 0], 'motion: it grows on a spring and shrinks on one');
        }
      }, reduced);
    }
  });

  await h.test('M2 under Reduce Motion: the icon fades in over Home whole, then the page over the icon: a page that paints meanwhile, or has not, is never seen through the fading icon', async () => {
    await withLauncher(async ({ tree }) => {
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      const through: number[] = [];
      const step = async (ms: number) => {
        await TestRenderer.act(async () => elapse(ms));
        // What the eye gets of the page: its own opacity, through what the stand-in lets by.
        through.push(round(pageOpacity(tree) * (1 - standInShown(tree))));
      };
      for (let i = 0; i < 3; i++) await step(FADE_IN_MS / 6);
      await paint(tree);
      for (let i = 0; i < 2; i++) await step(FADE_IN_MS / 6);
      h.ok(homeShown(tree) && standInShown(tree) > 0 && standInShown(tree) < 1, 'the icon is fading in over Home, the page painted under it');
      h.ok(through.every((v) => v <= 0.01), `nothing of the page is seen meanwhile: ${JSON.stringify(through)}`);
      await TestRenderer.act(async () => release());
      h.ok(pageShown(tree), 'then the page shows');
    }, true);
  });

  await h.test('M3 under Reduce Motion: going back is the cross-fade of the page itself; the icon never shows', async () => {
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      await press(button(tree, COPY.orbMenuOpenLabel));
      const release = holdAnimations();
      await press(button(tree, COPY.whimSheetBackToApps));
      h.ok(homeShown(tree) && appOpen(tree), 'Home is drawn under the app, which fades');
      const frames: { page: number; icon: number; insets: unknown }[] = [];
      // Until the fade is seen to end, where the launch ends.
      for (let frame = 0; frame < 6 && appOpen(tree); frame++) {
        await TestRenderer.act(async () => elapse(FADE_IN_MS / 8));
        if (appOpen(tree)) frames.push({ page: round(pageOpacity(tree)), icon: standInShown(tree), insets: insetsOf(tree) });
      }
      h.ok(frames.length >= 3 && frames.every((f, i) => f.page > 0 && f.page < (frames[i - 1]?.page ?? 1)), `the page itself fades, frame by frame: ${JSON.stringify(frames.map((f) => f.page))}`);
      h.eq(frames.filter((f) => f.icon > 0 || JSON.stringify(f.insets) !== JSON.stringify(FULL)), [], 'at the screen’s size, and no frame shows the icon');
      await TestRenderer.act(async () => release());
      h.ok(!appOpen(tree) && homeShown(tree), 'and the launch ends on Home');
    }, true);
  });

  await h.test('M3: the launch ends on the frame the app is seen to land in its tile (every edge within half a point; under Reduce Motion, faded past the last step of opacity), not ~0.35 s later when the spring formally ends, so Android back and a Reload are not held past it', async () => {
    for (const reduced of [false, true]) {
      await withLauncher(async ({ tree }) => {
        await tapTile(tree, 'Timer');
        await paint(tree);
        const release = holdAnimations();
        try {
          await TestRenderer.act(async () => { hardwareBack(); });
          await closeSetsOut();
          h.ok(homeShown(tree) && appOpen(tree), `${reduced ? 'reduced' : 'motion'}: the app goes back in over Home`);
          // The same motion on a value of the test's own, set out on the same frame: where the app is.
          const k = makeMutable(1);
          k.value = reduced ? withTiming(0, { duration: FADE_IN_MS, easing: Easing.bezier(...timingOf('fadeIn').bezier) }) : withSpring(0, SMOOTH);
          const tile = insetsAt(TIMER_TILE);
          const span = Math.max(tile.top, tile.left, tile.right, tile.bottom);
          const landed = () => (reduced ? k.value <= 1 / 255 : k.value * span <= 0.5);
          const frames: { open: boolean; landed: boolean; running: boolean }[] = [];
          for (let i = 0; i < 80 && frames.at(-1)?.open !== false; i++) {
            await TestRenderer.act(async () => { elapseSprings(reduced ? 4 : 16); elapse(reduced ? 4 : 16); });
            frames.push({ open: appOpen(tree), landed: landed(), running: k.value !== 0 });
          }
          const ended = frames.findIndex((f) => !f.open);
          h.ok(ended > 2 && frames.slice(0, ended).every((f) => !f.landed), `${reduced ? 'reduced' : 'motion'}: the launch goes on while the app is still seen on its way (${ended} frames)`);
          h.ok(ended >= 0 && frames[ended].landed && frames[ended].running, `${reduced ? 'reduced' : 'motion'}: and ends on Home on the first frame it has landed, its animation still formally running`);
        } finally {
          await TestRenderer.act(async () => release());
        }
      }, reduced);
    }
  });

  await h.test('Back to your apps, then a tile tapped as soon as the sheet and the app are seen to have gone (their springs still formally running): the tap opens that app — no window is left presented over Home to take it', async () => {
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      await press(button(tree, COPY.orbMenuOpenLabel));
      const release = holdAnimations();
      try {
        await press(button(tree, COPY.whimSheetBackToApps));
        const sheetGone = () => {
          const card = tree.root.findAll(isSheetModal)[0]?.findAll((n) => hostType(n) === 'Animated.View')[0];
          return card === undefined || (transformOf(card).translateY ?? 0) >= Dimensions.get().height - 0.5;
        };
        const diceCentre = [DICE_TILE.pageX + DICE_TILE.width / 2, DICE_TILE.pageY + DICE_TILE.height / 2 - STAGE.pageY] as const;
        const homeTakes = () => homeShown(tree) && (!appOpen(tree) || touchAt(tree, ...diceCentre) === 'home');
        for (let i = 0; i < 60 && !(sheetGone() && homeTakes()); i++) await TestRenderer.act(async () => { elapseSprings(16); elapse(16); });
        h.ok(sheetGone() && homeTakes() && runningAnimations() > 0, 'the sheet is off the screen and Home is drawn where the Dice tile is, the springs still formally running');
        const presented = tree.root.findAll((n) => hostType(n) === 'Modal' && n.props.visible === true);
        h.eq(presented.length, 0, 'no window is presented over Home: a presented one takes every touch on the screen');
        if (presented.length === 0) await tapTile(tree, 'Dice');
        await waitFor(() => appOpen(tree) && tree.root.findByType(MiniAppView).props.installedApp.id === 'dice', 'Dice open');
        h.ok(appOpen(tree) && tree.root.findByType(MiniAppView).props.installedApp.id === 'dice', 'the tap opened Dice');
      } finally {
        await TestRenderer.act(async () => release());
      }
    });
  });

  await h.test('M2: a tile tapped during History’s pop to Home grows only once the pop has finished, over the same Home, and no stack is unmounted mid-move', async () => {
    await withLauncher(async ({ tree }) => {
      await TestRenderer.act(async () => tree.root.findByType(HomeScreen).props.onHistory(timer));
      await waitFor(() => tree.root.findAllByType(HistoryScreen).length === 1, 'History');
      await stackMoveEnds();
      const midMove = stackUnmountsMidMove();
      await TestRenderer.act(async () => button(tree, COPY.backLabel).props.onPress());
      await settle();
      const release = holdAnimations();
      await tapTile(tree, 'Dice');
      h.ok(!appOpen(tree), 'the tap waits while the pop runs');
      await stackMoveEnds();
      await waitFor(() => appOpen(tree), 'the app once the pop finished');
      h.eq(insetsOf(tree), insetsAt(DICE_TILE), 'it grows out of the tapped tile');
      h.ok(homeShown(tree), 'over Home, still drawn under it');
      h.eq(stackUnmountsMidMove(), midMove, 'no stack was unmounted while the pop ran');
      await TestRenderer.act(async () => release());
      h.ok(!homeShown(tree), 'Home goes once the app covers the screen');
      h.eq(stackUnmountsMidMove(), midMove, 'and no stack was unmounted mid-move then either');
    });
  });

  await h.test('M2/M3: while Home is drawn under the app, a touch inside its shape lands on the app on every frame, never on Home: coming out it does nothing, going back in it turns the app back out', async () => {
    await withLauncher(async ({ tree }) => {
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      const growing: string[] = [];
      for (let frame = 0; frame < 4; frame++) {
        await TestRenderer.act(async () => elapseSprings(50));
        const at = touchAt(tree, ...shapeCentre(tree));
        const shape = shapeOf(tree);
        const spansShape = at !== 'home' && JSON.stringify(Object.values(drawnRect(at)).map(round)) === JSON.stringify([shape.x, shape.y, shape.w, shape.h].map(round));
        if (at === 'home') growing.push('home');
        else growing.push(spansShape ? 'app' : 'app, off its shape');
      }
      h.ok(homeShown(tree) && grownFrom(tree, TIMER_TILE) < 1, 'mid-open, over Home');
      h.eq(growing, ['app', 'app', 'app', 'app'], 'coming out, a touch inside the bg lands on the app, and what takes it spans the app as drawn');
      const from = animations.length;
      const inside = touchAt(tree, ...shapeCentre(tree)) as Node;
      await putDown(inside);
      await liftFinger(inside);
      h.ok(stepsSince(from).length === 0 && appOpen(tree) && homeShown(tree), 'and does nothing: it goes on growing');
      await TestRenderer.act(async () => release());
      await paint(tree);
      const web = boundWebView(tree);
      const held = holdAnimations();
      await shrinkTo(tree, 0.6);
      const k = grownFrom(tree, TIMER_TILE);
      h.ok(homeShown(tree) && k > 0 && k < 1, `mid-close (${k.toFixed(2)}), over Home`);
      const back = touchAt(tree, ...shapeCentre(tree));
      h.ok(back !== 'home', 'going back in, a touch inside the app lands on it');
      const before = insetsOf(tree);
      const turned = animations.length;
      await putDown(back as Node);
      await liftFinger(back as Node);
      h.eq(insetsOf(tree), before, 'the touch leaves the app where it was');
      h.ok(stepsSince(turned).some((st) => st.kind === 'spring' && st.to === 1 && isConfig(st, MORPH)), 'and turns it back out on morph');
      await TestRenderer.act(async () => held());
      h.ok(appOpen(tree) && !homeShown(tree) && boundWebView(tree) === web, 'the same launch covers the screen again');
    });
  });

  await h.test('M2/M3: the view under a finger stays until the finger lifts, so its lift is heard and the next tap is not lost: the close waits for it and a tap turns the app back out, a touch the system takes lets the close end, and an opening app covers the screen meanwhile', async () => {
    for (const lift of ['release', 'terminate'] as const) {
      await withLauncher(async ({ tree }) => {
        await tapTile(tree, 'Timer');
        await paint(tree);
        const web = boundWebView(tree);
        const release = holdAnimations();
        await shrinkTo(tree, 0.3);
        const finger = touchAt(tree, ...shapeCentre(tree)) as Node;
        const tag = viewTagOf(finger);
        await putDown(finger);
        for (let i = 0; i < 40 && grownFrom(tree, TIMER_TILE) > 0.008; i++) await TestRenderer.act(async () => elapseSprings(10));
        h.ok(appOpen(tree) && touchAt(tree, ...shapeCentre(tree)) === 'home', `${lift}: with the app all but in its tile, a new touch there lands on Home, whose tile outlives the close`);
        await TestRenderer.act(async () => release());
        h.eq(grownFrom(tree, TIMER_TILE), 0, `${lift}: the app has come to rest in its tile`);
        h.ok(appOpen(tree) && holdsTouch(tree, tag), `${lift}: and stays, with the view under the finger, while the finger is down`);
        await TestRenderer.act(async () => (lift === 'release' ? finger.props.onResponderRelease() : finger.props.onResponderTerminate()));
        await settle();
        h.eq(appOpen(tree), lift === 'release', lift === 'release' ? 'lifted: the tap opens the app again' : 'taken away: the close ends');
        if (lift === 'release') h.ok(boundWebView(tree) === web && grownFrom(tree, TIMER_TILE) === 1, 'the same launch, over the whole screen');
      });
    }
    await withLauncher(async ({ tree }) => {
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      await TestRenderer.act(async () => elapseSprings(100));
      const finger = touchAt(tree, ...shapeCentre(tree)) as Node;
      const tag = viewTagOf(finger);
      await putDown(finger);
      await TestRenderer.act(async () => release());
      h.ok(!homeShown(tree) && holdsTouch(tree, tag), 'opening: Home has gone, the view under the finger has not');
      await TestRenderer.act(async () => finger.props.onResponderRelease());
      h.ok(appOpen(tree) && !holdsTouch(tree, tag), 'lifted: it goes, and the app stays open with nothing over its page');
    });
  });

  await h.test('M3: a finger that moves more than 10 pt on the shrinking app is a swipe: the app goes on into its tile, however late the finger lifts and wherever it is by then; a finger that only trembles is a tap; either way the close waits for the lift', async () => {
    for (const [what, path, opens] of [
      ['trembles', [[206, 407], [193, 394]], true],
      ['swipes across', [[204, 400], [180, 402], [90, 410]], false],
      ['swipes down', [[200, 411]], false],
      ['swipes and comes back', [[150, 400], [200, 400]], false],
    ] as const) {
      for (const late of [false, true]) {
        await withLauncher(async ({ tree }) => {
          await tapTile(tree, 'Timer');
          await paint(tree);
          const release = holdAnimations();
          await shrinkTo(tree, 0.5);
          const finger = touchAt(tree, ...shapeCentre(tree)) as Node;
          const tag = viewTagOf(finger);
          await putDown(finger);
          for (const [x, y] of path) await moveTo(finger, x, y);
          const name = `${what}, lifted ${late ? 'after the app came to rest' : 'as it shrinks'}`;
          if (late) {
            await TestRenderer.act(async () => release());
            h.ok(appOpen(tree) && holdsTouch(tree, tag), `${name}: the view under the finger waits for it`);
          }
          await liftFinger(finger);
          if (!late) await TestRenderer.act(async () => release());
          await settle();
          h.eq([appOpen(tree), homeShown(tree)], opens ? [true, false] : [false, true], `${name}: ${opens ? 'the app is open again' : 'Home stays'}`);
        });
      }
    }
  });

  await h.test('M2: an app that fails under a finger as it opens can still be left: the touch went with the view, so the close waits for no one', async () => {
    await withLauncher(async ({ tree, clock }) => {
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      await deliver(tree);
      await TestRenderer.act(async () => elapseSprings(100));
      await putDown(touchAt(tree, ...shapeCentre(tree)) as Node);
      await TestRenderer.act(async () => clock.fire(STARTUP_DEADLINE_MS));
      h.ok(crashed(tree), 'the crash screen takes the place of the app and of the view under the finger');
      await TestRenderer.act(async () => release());
      await TestRenderer.act(async () => { hardwareBack(); });
      await settle();
      h.ok(!appOpen(tree) && homeShown(tree), 'and back leaves it for Home');
    });
  });

  await h.test('M3 under Reduce Motion: the fading app takes the touches over the screen until it is all but gone (a tenth of its opacity), then Home does, before the close ends', async () => {
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      const release = holdAnimations();
      await TestRenderer.act(async () => { hardwareBack(); });
      const frames: { opacity: number; home: boolean }[] = [];
      for (let i = 0; i < 80; i++) {
        await TestRenderer.act(async () => elapse(4));
        if (!appOpen(tree)) break;
        frames.push({ opacity: shapeOf(tree).opacity as number, home: touchAt(tree, STAGE.width / 2, STAGE.height / 2) === 'home' });
      }
      h.ok(frames.some((f) => f.home) && frames.some((f) => !f.home), `both are seen before the close ends (${frames.length} frames)`);
      h.eq(frames.filter((f) => f.home !== f.opacity <= 0.1), [], 'Home takes the touches exactly from a tenth of the opacity on');
      await TestRenderer.act(async () => release());
    }, true);
  });

  await h.test('M3: a touch on Home where the shrinking app is not drawn reaches Home: a tile tapped there opens its app, the closing one torn down, its answer still in flight dropped, the new one at a later generation', async () => {
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      const first = deliveredGeneration();
      const release = holdAnimations();
      await shrinkTo(tree, 0.3);
      const diceCentre = [DICE_TILE.pageX + DICE_TILE.width / 2, DICE_TILE.pageY + DICE_TILE.height / 2 - STAGE.pageY] as const;
      h.ok(touchAt(tree, ...diceCentre) === 'home', `the Dice tile, outside the app (${JSON.stringify(shapeOf(tree))}), takes the touch`);
      const answers = holdSyscalls();
      try {
        await TestRenderer.act(async () => boundWebView(tree).props.onMessage({ nativeEvent: { data: signed(boundWebView(tree), syscallAt(first, 7)) } }));
        const before = relayed();
        await tapTile(tree, 'Dice');
        await waitFor(() => appOpen(tree) && tree.root.findByType(MiniAppView).props.installedApp.id === 'dice', 'Dice open');
        const second = await deliver(tree);
        h.ok(second > first, `Dice is a new realm at a later generation (${first} → ${second})`);
        h.eq(insetsOf(tree), insetsAt(DICE_TILE), 'growing out of its tile');
        answers();
        await settle();
        h.eq(relayed(), before, 'the closing app’s call, answered after it was torn down, reaches no WebView');
        await TestRenderer.act(async () => release());
        h.ok(appOpen(tree) && tree.root.findByType(MiniAppView).props.installedApp.id === 'dice', 'and the closing app’s shrink, ending after, ends nothing: Dice stays open');
      } finally {
        answers();
        await TestRenderer.act(async () => release());
      }
    });
  });

  await h.test('M3: a call the app makes while it goes back into its tile, answered once the close has ended, reaches no WebView', async () => {
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      const generation = deliveredGeneration();
      const web = boundWebView(tree);
      const release = holdAnimations();
      await shrinkTo(tree, 0.6);
      const answers = holdSyscalls();
      try {
        const before = relayed();
        await TestRenderer.act(async () => web.props.onMessage({ nativeEvent: { data: signed(web, syscallAt(generation, 9)) } }));
        await TestRenderer.act(async () => release());
        h.ok(!appOpen(tree) && homeShown(tree), 'the close ends on Home');
        answers();
        await settle();
        h.eq(relayed(), before, 'no answer is relayed');
      } finally {
        answers();
      }
    });
  });

  await h.test('M3: a Reload whose bundle is read while the app goes back into its tile opens nothing: the close goes on and ends on Home', async () => {
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      const { tappedAt } = tree.root.findByType(MiniAppView).props;
      const answer = holdReads();
      await TestRenderer.act(async () => tree.root.findByType(MiniAppView).props.onReload());
      const release = holdAnimations();
      await shrinkTo(tree, 0.6);
      await answer('timer');
      const still = tree.root.findByType(MiniAppView).props;
      h.ok(still.tappedAt === tappedAt && still.morph.leaving === true, 'the read lands while the same launch goes on going back in');
      await TestRenderer.act(async () => release());
      await settle();
      h.ok(!appOpen(tree) && homeShown(tree), 'and the close ends on Home, nothing reopened');
    });
  });

  await h.test('M2/M3: the orb, faded while the app comes out and from the moment it leaves, takes no touch and is out of the accessibility tree', async () => {
    await withLauncher(async ({ tree }) => {
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      await TestRenderer.act(async () => elapseSprings(150));
      h.eq(orbReach(tree), { touch: false, a11y: false }, 'coming out, before it covers the screen');
      await h.throws(() => press(button(tree, COPY.orbMenuOpenLabel)), 'Cannot press a disabled control', 'a tap where it is drawn does nothing');
      await TestRenderer.act(async () => release());
      await paint(tree);
      h.eq(orbReach(tree), { touch: true, a11y: true }, 'once the app covers the screen, it is there');
      holdAnimations();
      await TestRenderer.act(async () => { hardwareBack(); });
      h.eq(orbReach(tree), { touch: false, a11y: false }, 'leaving, it is gone at once');
    });
  });

  await h.test('M2: of two tiles tapped quickly, the later tap’s app shows, growing out of its tile over Home; the earlier read landing after it, or once an app covers Home, opens nothing', async () => {
    await withLauncher(async ({ tree }) => {
      const answer = holdReads();
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      await tapTile(tree, 'Dice');
      await answer('dice');
      await answer('timer');
      const shown = tree.root.findByType(MiniAppView).props;
      h.eq(shown.installedApp.id, 'dice', 'the later tap’s app shows');
      h.ok(shown.morph.homeUnder === true && homeShown(tree), 'over Home');
      h.eq(insetsOf(tree), insetsAt(DICE_TILE), 'growing out of its own tile');
      await TestRenderer.act(async () => release());
      await paint(tree);
      await TestRenderer.act(async () => { hardwareBack(); });
      await settle();
      h.ok(!appOpen(tree) && homeShown(tree), 'closed again');
      const grow = holdAnimations();
      await tapTile(tree, 'Timer');
      await tapTile(tree, 'Dice');
      await answer('timer');
      await TestRenderer.act(async () => grow());
      h.ok(!homeShown(tree) && tree.root.findByType(MiniAppView).props.installedApp.id === 'timer', 'the earlier tap’s app landed first and covers Home');
      await answer('dice');
      h.eq(tree.root.findByType(MiniAppView).props.installedApp.id, 'timer', 'the later read, landing once Home has gone, opens nothing');
    });
  });

  await h.test('M2: a painted page takes the touches from where the app is within a tap’s slop of the screen, before Home has gone; until then, and for as long as it has not painted, the app’s shape does; no touch on the app ever reaches Home, nor one beside it the app; back still turns it round', async () => {
    const SLOP = 10;
    for (const painted of [true, false]) {
      await withLauncher(async ({ tree }) => {
        const release = holdAnimations();
        await tapTile(tree, 'Timer');
        if (painted) await paint(tree);
        const frames: { left: number; inside: string[]; outside: string[] }[] = [];
        for (let i = 0; i < 400; i++) {
          await TestRenderer.act(async () => { elapseSprings(4); elapse(4); });
          if (!homeShown(tree)) break;
          const { inside, outside } = pointsAround(tree);
          frames.push({ left: Math.max(...Object.values(insetsOf(tree))), inside: inside.map((at) => touched(tree, ...at)), outside: outside.map((at) => touched(tree, ...at)) });
        }
        const name = painted ? 'painted' : 'unpainted';
        h.ok(frames.length > 60 && !homeShown(tree), `${name}: watched until Home went (${frames.length} frames)`);
        h.eq(frames.filter((f) => f.outside.some((at) => at !== 'home')).slice(0, 3), [], `${name}: a touch beside the app always lands on Home`);
        h.eq(frames.filter((f) => f.left > SLOP && f.inside.some((at) => at !== 'shape')).slice(0, 3), [], `${name}: one on the app, still on its way, lands on its shape`);
        const near = frames.filter((f) => f.left <= 8);
        h.ok(near.length > 5, `${name}: it is all but the screen for ${near.length} frames with Home still there`);
        h.eq(near.filter((f) => f.inside.some((at) => at !== (painted ? 'page' : 'shape'))).slice(0, 3), [], painted ? 'painted: from there on one lands on the page' : 'unpainted: and goes on doing so');
        await TestRenderer.act(async () => release());
        h.eq(touched(tree, STAGE.width / 2, STAGE.height / 2), 'page', `${name}: open, the page has the screen`);
      });
    }
    await withLauncher(async ({ tree }) => {
      const release = holdAnimations();
      await tapTile(tree, 'Timer');
      await paint(tree);
      const middle = () => touched(tree, STAGE.width / 2, STAGE.height / 2);
      for (let i = 0; i < 200 && middle() !== 'page'; i++) await TestRenderer.act(async () => elapseSprings(4));
      h.ok(homeShown(tree) && middle() === 'page', 'the page has the touches, Home still under it');
      await TestRenderer.act(async () => { hardwareBack(); });
      h.eq(middle(), 'shape', 'back: the app takes them again, for a tap that turns it back out');
      await closeSetsOut();
      await TestRenderer.act(async () => elapseSprings(150));
      h.ok(homeShown(tree) && grownFrom(tree, TIMER_TILE) < 0.9, 'and is on its way into its tile');
      await TestRenderer.act(async () => release());
      h.ok(!appOpen(tree) && homeShown(tree), 'where it ends');
    });
  });

  await h.test('M3: a screen reader has left the page as soon as the app leaves, and has it again when the app is turned back out', async () => {
    const pageRead = (tree: Tree) => webViewLine(tree).every((n) => n.props.accessibilityElementsHidden !== true && n.props.importantForAccessibility !== 'no-hide-descendants');
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      h.ok(pageRead(tree), 'open, the page is read');
      const release = holdAnimations();
      await TestRenderer.act(async () => { hardwareBack(); });
      const [slot] = webViewLine(tree).slice(-1);
      h.eq([slot.props.accessibilityElementsHidden, slot.props.importantForAccessibility], [true, 'no-hide-descendants'], 'leaving, it is skipped on both platforms: Home is what is read');
      await closeSetsOut();
      await TestRenderer.act(async () => elapseSprings(150));
      await tapTile(tree, 'Timer');
      h.ok(pageRead(tree), 'turned back out, it is read again');
      await TestRenderer.act(async () => release());
    });
  });

  await h.test('M3: an app left with the keyboard up keeps its page as it was laid out, though the keyboard goes while it shrinks; turned back out, the page gets its room back', async () => {
    const before = { OS: Platform.OS, Version: Platform.Version };
    try {
      Object.assign(Platform, { OS: 'android', Version: 34 });
      await withLauncher(async ({ tree }) => {
        await tapTile(tree, 'Timer');
        await paint(tree);
        const whole = JSON.stringify(webViewLaidOut(tree));
        await TestRenderer.act(async () => { moveKeyboard(keyboardWindow.height - 500); });
        const typing = JSON.stringify(webViewLaidOut(tree));
        h.ok(typing !== whole, 'the page ends above the keyboard');
        const release = holdAnimations();
        await TestRenderer.act(async () => { hardwareBack(); });
        await closeSetsOut();
        await TestRenderer.act(async () => { moveKeyboard(0); });
        const seen: string[] = [];
        for (let i = 0; i < 5; i++) {
          await TestRenderer.act(async () => elapseSprings(30));
          seen.push(JSON.stringify(webViewLaidOut(tree)));
        }
        h.ok(appOpen(tree) && homeShown(tree), 'the keyboard goes as the app shrinks');
        h.eq(seen.filter((layout) => layout !== typing), [], 'and the page is not laid out again');
        await tapTile(tree, 'Timer');
        h.eq(JSON.stringify(webViewLaidOut(tree)), whole, 'turned back out, it has the whole screen again');
        await TestRenderer.act(async () => release());
      });
    } finally {
      Object.assign(Platform, before);
      resetKeyboard();
    }
  });

  await h.test('M3: an app that dies while it goes back into its tile, painted or not, goes on into it as its icon, never an empty card, and no commit draws the crash screen over Home; a finger on it turns nothing back out, is waited for, and loses no later tap; its tile tapped shows that it crashed; one that had crashed before is left with that screen up until Home is there', async () => {
    const crash = (tree: Tree) => ({ nativeEvent: { data: signed(boundWebView(tree), { kind: 'error', trusted: true, payload: { where: 'render', name: 'LedgerError' } }) } });
    const deaths: Record<string, (tree: Tree) => void> = {
      'a fatal error': (tree) => boundWebView(tree).props.onMessage(crash(tree)),
      'its process gone (Android)': (tree) => boundWebView(tree).props.onRenderProcessGone({ nativeEvent: { didCrash: true } }),
      'its process gone (iOS)': (tree) => boundWebView(tree).props.onContentProcessDidTerminate({ nativeEvent: {} }),
    };
    for (const [how, die] of Object.entries(deaths)) {
      for (const painted of [true, false]) {
        for (const finger of [null, 'lifts', 'lifts late', 'is taken away'] as const) {
          await withLauncher(async ({ tree }) => {
            const touch = finger ? `, a finger on it that ${finger}` : '';
            const name = `${how}, ${painted ? 'painted' : 'unpainted'}${touch}`;
            await tapTile(tree, 'Timer');
            if (painted) await paint(tree);
            else await deliver(tree);
            const release = holdAnimations();
            await shrinkTo(tree, 0.7);
            const at = shapeCentre(tree);
            const under = touchAt(tree, ...at) as Node;
            const tag = viewTagOf(under);
            if (finger) await putDown(under);
            const drawn: string[] = [];
            onCommit = () => {
              if (crashed(tree)) drawn.push('crash screen');
              else if (!homeShown(tree)) drawn.push('no Home');
              // The page the dead app leaves is its bare `bg`: a card with nothing on it, unless its icon is over it.
              else if (appOpen(tree) && tree.root.findAllByType(AppStandIn).length === 0) drawn.push('an empty card');
            };
            const shape = shapeOf(tree);
            await TestRenderer.act(async () => die(tree));
            h.eq(drawn, [], `${name}: only its icon is ever drawn in its place`);
            h.eq(insetsOf(tree), { top: round(shape.y), left: round(shape.x), right: round(STAGE.width - shape.x - shape.w), bottom: round(STAGE.height - shape.y - shape.h) }, `${name}: it is where it was`);
            await TestRenderer.act(async () => elapse(FADE_IN_MS));
            h.ok(contentSeen(tree) === 'icon' && grownFrom(tree, TIMER_TILE) > 0.5, `${name}: more than half-way out, its icon has come in over the empty page (${contentSeen(tree)})`);
            if (finger === 'lifts late') {
              await TestRenderer.act(async () => release());
              h.ok(holdsTouch(tree, tag) && contentSeen(tree) === 'icon', `${name}: in its tile, the finger still down, the icon stands on it`);
              h.eq(iconRect(tree), iconAt(TIMER_TILE), `${name}: exactly`);
            }
            if (finger) {
              // React Native gives the next tap to no one when the view a finger is on goes before it lifts.
              await TestRenderer.act(async () => (finger === 'is taken away' ? under.props.onResponderTerminate() : under.props.onResponderRelease()));
              await settle();
              h.ok(homeShown(tree) && !crashed(tree), `${name}: a dead app is not turned back out`);
            }
            if (finger !== 'lifts late') {
              const frames = await watch(tree, TIMER_TILE);
              h.ok(frames.length > 5 && frames.every((f, i) => f.content === 'icon' && (i === 0 || f.k <= frames[i - 1].k)), `${name}: the icon goes on into the tile (${frames.length} frames)`);
            }
            await TestRenderer.act(async () => release());
            h.eq(drawn, [], `${name}: nor anything else on the rest of the way`);
            h.ok(!appOpen(tree) && homeShown(tree), `${name}: and the launch ends on Home`);
            onCommit = () => undefined;
            await tapTile(tree, 'Dice');
            h.ok(appOpen(tree), `${name}: the next tap, on a tile, opens its app`);
            await TestRenderer.act(async () => release());
          });
        }
      }
    }
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      const release = holdAnimations();
      await shrinkTo(tree, 0.5);
      await TestRenderer.act(async () => boundWebView(tree).props.onMessage(crash(tree)));
      await tapTile(tree, 'Timer');
      await TestRenderer.act(async () => release());
      h.ok(crashed(tree) && !homeShown(tree), 'its tile tapped while it goes in, it is back with its crash screen');
      await TestRenderer.act(async () => { hardwareBack(); });
      await settle();
      h.ok(!appOpen(tree) && homeShown(tree), 'which leaves for Home at once');
    });
    await withLauncher(async ({ tree }) => {
      await tapTile(tree, 'Timer');
      await paint(tree);
      await TestRenderer.act(async () => boundWebView(tree).props.onMessage(crash(tree)));
      h.ok(crashed(tree), 'an open app that crashes shows the crash screen');
      let blank = 0;
      onCommit = () => { if (!crashed(tree) && !homeShown(tree)) blank += 1; };
      await TestRenderer.act(async () => { hardwareBack(); });
      await settle();
      h.ok(blank === 0 && !appOpen(tree) && homeShown(tree), `left, it is the crash screen until Home is there (${blank} blank commits)`);
    });
  });

  await h.test('M2: an app whose WebView never loads its page is not waited for without end: back leaves it for Home while its icon is up, after the sheet if that is open, and the startup deadline, running from the open, fails it', async () => {
    await withLauncher(async ({ tree, clock }) => {
      await tapTile(tree, 'Timer');
      h.ok(appOpen(tree) && !homeShown(tree) && contentSeen(tree) === 'icon', 'its icon covers the screen, nothing delivered');
      await press(button(tree, COPY.orbMenuOpenLabel));
      h.ok(tree.root.findByType(MiniAppView).props.sheetOpen === true, 'the Whim sheet is up');
      let taken = false;
      await TestRenderer.act(async () => { taken = hardwareBack(); });
      h.ok(taken && appOpen(tree) && tree.root.findByType(MiniAppView).props.sheetOpen === false, 'back closes the sheet first');
      await TestRenderer.act(async () => { taken = hardwareBack(); });
      await settle();
      h.ok(taken, 'the next back is Whim’s: Android does not leave Whim on it');
      h.ok(!appOpen(tree) && homeShown(tree), 'it goes Home');
      h.eq(clock.count(STARTUP_DEADLINE_MS), 0, 'and no deadline is left behind');
    });
    await withLauncher(async ({ tree, clock }) => {
      await tapTile(tree, 'Timer');
      h.eq(clock.count(STARTUP_DEADLINE_MS), 1, 'the startup deadline runs before the page has loaded');
      log.buffer.clear();
      await TestRenderer.act(async () => clock.fire(STARTUP_DEADLINE_MS));
      h.ok(crashed(tree), 'and with no load at all it fails the launch to the crash screen');
      const [record] = log.buffer.snapshot().filter((r) => r.level === 'error');
      h.eq(record?.fields, { where: 'paint-timeout', errorClass: 'StartupDeadline', appId: 'timer' }, 'recorded under the app');
    });
    await withLauncher(async ({ tree, clock }) => {
      await tapTile(tree, 'Timer');
      await deliver(tree);
      h.eq(clock.count(STARTUP_DEADLINE_MS), 1, 'the delivery starts the one deadline again rather than adding another');
      await paintAt(tree, deliveredGeneration());
      h.eq(clock.count(STARTUP_DEADLINE_MS), 0, 'and the paint ends it');
    });
  });

  await h.test('M3: an app left while it still says "Opening…" takes the words with its icon: both are moved and scaled by one view that spans the stand-in', async () => {
    await withLauncher(async ({ tree, clock }) => {
      await tapTile(tree, 'Timer');
      await deliver(tree);
      await TestRenderer.act(async () => clock.fire(OPENING_LABEL_AFTER_MS));
      /** Every move of `node` inside the stand-in, and whether what moves it spans the stand-in. */
      const moves = (node: Node) => {
        const by: unknown[] = [];
        for (let n: Node | null = node; n && n.type !== AppStandIn; n = n.parent) {
          if (typeof n.type !== 'string' || !flat(n)?.transform) continue;
          const s = flat(n);
          by.push({ ...transformOf(n), spans: s.position === 'absolute' && [s.top, s.right, s.bottom, s.left].every((v) => v === 0) });
        }
        return by;
      };
      const words = () => standIn(tree).findAll((n) => hostType(n) === 'Text' && n.children.includes(COPY.appBootLabel))[0];
      h.ok(words() !== undefined, 'the words are under the icon');
      const release = holdAnimations();
      await TestRenderer.act(async () => { hardwareBack(); });
      await closeSetsOut();
      const seen = new Set<string>();
      for (let i = 0; i < 6; i++) {
        await TestRenderer.act(async () => elapseSprings(30));
        const [icon, label] = [moves(standIn(tree).findByType(TilePlate)), moves(words())];
        h.eq(label, icon, `+${(i + 1) * 30} ms: the words move exactly as the icon does`);
        h.ok(icon.length === 1 && (icon[0] as { spans: boolean }).spans, `+${(i + 1) * 30} ms: about the same point`);
        seen.add(JSON.stringify(icon));
      }
      h.eq(seen.size, 6, 'on every frame of the way');
      await TestRenderer.act(async () => release());
    });
  });
}
