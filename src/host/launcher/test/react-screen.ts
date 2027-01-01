import React from 'react';
import TestRenderer from 'react-test-renderer';
import { StyleSheet } from 'react-native';
import { resetOverlayHolds } from '../../ui/OverlayModal';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// React Native's frame callbacks, which Node lacks: one frame is the next timer turn.
globalThis.requestAnimationFrame ??= (callback) => setTimeout(() => callback(Date.now()), 0) as unknown as number;
globalThis.cancelAnimationFrame ??= (handle) => clearTimeout(handle);

/** Starts a new app for the test about to render: the dismissals an earlier tree left in flight
 *  (overlays it unmounted while up) are over, so they hold nothing of this one's overlays. */
export function freshApp(): void {
  resetOverlayHolds();
}

export async function renderScreen(element: React.ReactElement, options?: TestRenderer.TestRendererOptions): Promise<TestRenderer.ReactTestRenderer> {
  freshApp();
  let tree!: TestRenderer.ReactTestRenderer;
  await TestRenderer.act(async () => { tree = TestRenderer.create(element, options); });
  return tree;
}
/** Awaits `work` with React's act open. Waiting on the store or the engine while a screen is mounted
 *  also lets what the screen has under way land, and those updates belong in act like any other. */
export async function inAct<T>(work: () => Promise<T>): Promise<T> {
  let result!: T;
  await TestRenderer.act(async () => { result = await work(); });
  return result;
}
export async function unmountScreen(tree: TestRenderer.ReactTestRenderer): Promise<void> {
  await TestRenderer.act(async () => tree.unmount());
}
/** The name of the host component `node` is ('View', 'Text', 'TextInput', ...), or undefined for a
 *  composite. The native-host double renders React Native's host components as plain string types,
 *  which `ReactTestInstance.type` (typed for react-dom's intrinsic elements) cannot name. */
export function hostType(node: TestRenderer.ReactTestInstance): string | undefined {
  const type: unknown = node.type;
  return typeof type === 'string' ? type : undefined;
}
/** A `find`/`findAll` predicate for the host component named `name`. */
export const isHost = (name: string) => (node: TestRenderer.ReactTestInstance): boolean => hostType(node) === name;
/** The WebView the open app runs in. A WebView slot's visibility and `pointerEvents` live on the wrapper
 *  `View` around the WebView, never on the WebView (react-native-webview ignores `pointerEvents`), so the
 *  waiting WebView beside the app's is the one in an unseen (`opacity` 0), untouchable `View`; the app's
 *  own is untouchable, but seen, while the app moves over Home. Throws unless exactly one is the app's. */
export function boundWebView(tree: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance {
  const waits = (up: TestRenderer.ReactTestInstance) =>
    hostType(up) === 'View' && up.props.pointerEvents === 'none' && (StyleSheet.flatten(up.props.style) as { opacity?: number } | undefined)?.opacity === 0;
  const bound = tree.root.findAll(isHost('WebView')).filter((web) => {
    for (let up = web.parent; up; up = up.parent) if (waits(up)) return false;
    return true;
  });
  if (bound.length !== 1) throw new Error(`Expected one WebView bound to an app, got ${bound.length}`);
  return bound[0];
}
/** What a sheet is drawn with (`Sheet`), or `null` with none up: the `stand`, the card's place, which its
 *  detent sizes and which never moves; in it the `paint`, the leaf that is the sheet's colour and shadow;
 *  and the two clips its page is drawn in, `cut`, which moves, and in that the `card`, which pads for the
 *  keyboard. */
export function sheetParts(tree: TestRenderer.ReactTestRenderer) {
  const [modal] = tree.root.findAll((node) => hostType(node) === 'View' && node.props.accessibilityViewIsModal === true);
  if (modal === undefined) return null;
  const [cut, card] = modal.findAll((node) => hostType(node) === 'Animated.View' && (StyleSheet.flatten(node.props.style) as { overflow?: string }).overflow === 'hidden');
  const [stand] = modal.findAll((node) => hostType(node) === 'View' && node.props.collapsable === false && typeof node.props.onLayout === 'function');
  const [paint] = stand.findAll(isHost('Animated.View'));
  return { stand, paint, cut, card };
}
/** Whether `style` by itself draws nothing, or draws its view away from where it is laid out. */
function drawsAway(style: Record<string, unknown>): boolean {
  const moves = (style.transform as Record<string, unknown>[] | undefined ?? []).some((step) => Object.entries(step).some(([key, by]) => by !== (key.startsWith('scale') ? 1 : 0)));
  const empty = ['width', 'height', 'maxWidth', 'maxHeight'].some((key) => key in style && Number.parseFloat(String(style[key])) <= 0);
  const offset = ['top', 'left', 'right', 'bottom'].some((key) => key in style && Number.parseFloat(String(style[key])) !== 0);
  return moves || empty || offset || style.display === 'none';
}
/** How the page on a sheet is drawn, below the sheet's own header: every text on it, down the whole chain
 *  of views from the window. `opacity` is the faintest text's; `astray` names the texts not cut by both
 *  of the sheet's clips, or that a view other than those two draws smaller, elsewhere or not at all. The
 *  place's face and a page that is leaving are not the page. */
export function sheetPage(tree: TestRenderer.ReactTestRenderer) {
  const { cut, card } = sheetParts(tree)!;
  const [modal] = tree.root.findAll((node) => hostType(node) === 'View' && node.props.accessibilityViewIsModal === true);
  const texts: { words: string; opacity: number; astray: boolean }[] = [];
  for (const node of modal.findAll((n) => hostType(n) === 'Text' && textOf(n).trim() !== '')) {
    const above: TestRenderer.ReactTestInstance[] = [];
    for (let up: TestRenderer.ReactTestInstance | null = node; up; up = up.parent) if (typeof up.type === 'string') above.push(up);
    if (above.some((n) => hostType(n) === 'GestureDetector' || n.props.importantForAccessibility === 'no-hide-descendants')) continue;
    const styleOf = (n: TestRenderer.ReactTestInstance) => (StyleSheet.flatten(n.props.style) ?? {}) as Record<string, unknown>;
    texts.push({
      words: textOf(node),
      opacity: above.reduce((seen, n) => seen * ((styleOf(n).opacity as number | undefined) ?? 1), 1),
      astray: !above.includes(cut) || !above.includes(card) || above.some((n) => n !== cut && n !== card && drawsAway(styleOf(n))),
    });
  }
  if (texts.length === 0) throw new Error('The page on the sheet has no text to see');
  return { opacity: Math.min(...texts.map((t) => t.opacity)), astray: texts.filter((t) => t.astray).map((t) => t.words) };
}
export function textOf(node: TestRenderer.ReactTestInstance): string {
  return node.children.map(child => typeof child === 'string' ? child : textOf(child)).join('');
}
export function button(tree: TestRenderer.ReactTestRenderer, label: string): TestRenderer.ReactTestInstance {
  const matches = tree.root.findAll(node =>
    typeof node.type === 'string' && ['TouchableOpacity', 'Pressable'].includes(node.type) &&
    (node.props.accessibilityLabel === label || textOf(node) === label),
  );
  if (matches.length !== 1) throw new Error(`Expected one visible button "${label}", got ${matches.length}`);
  return matches[0];
}
export async function press(node: TestRenderer.ReactTestInstance): Promise<void> {
  for (let ancestor: TestRenderer.ReactTestInstance | null = node; ancestor; ancestor = ancestor.parent) {
    if (ancestor.props.disabled || ancestor.props.accessibilityState?.disabled || ancestor.props.pointerEvents === 'none') {
      throw new Error('Cannot press a disabled control');
    }
  }
  if (typeof node.props.onPress !== 'function') throw new Error('Control has no press handler');
  await TestRenderer.act(async () => { node.props.onPress(); });
}

/** Android back as a device delivers it while a sheet is up: to the topmost `Modal`'s
 *  `onRequestClose`, never to `BackHandler` (a Modal consumes the press). The last `Modal` in tree
 *  order is the one presented last. */
export async function androidBack(tree: TestRenderer.ReactTestRenderer): Promise<void> {
  const modals = tree.root.findAll(isHost('Modal'));
  const top = modals.at(-1);
  if (!top || typeof top.props.onRequestClose !== 'function') throw new Error('No modal is up to take Android back');
  await TestRenderer.act(async () => { top.props.onRequestClose(); });
}

/** React Native's touchables, text and inputs are accessibility elements unless `accessible={false}`
 *  (`Pressable` passes `accessible !== false`); a plain View is one only with `accessible`. */
const ACCESSIBLE_BY_DEFAULT = new Set(['TouchableOpacity', 'Pressable', 'Text', 'TextInput', 'Switch']);

const isAccessibilityElement = (node: TestRenderer.ReactTestInstance) =>
  typeof node.type === 'string' && node.props.accessible !== false && (node.props.accessible === true || ACCESSIBLE_BY_DEFAULT.has(node.type));

/** The element VoiceOver reads `node` as: the outermost accessibility element around it, itself
 *  included. iOS reads an accessibility element and everything inside it as one element, with one
 *  joined label, and activating it runs that element's own press. */
export function screenReaderElement(node: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance | null {
  let element: TestRenderer.ReactTestInstance | null = null;
  for (let up: TestRenderer.ReactTestInstance | null = node; up; up = up.parent) if (isAccessibilityElement(up)) element = up;
  return element;
}

/** A VoiceOver double-tap on `control`: it presses the element the control is read as. */
export async function activate(control: TestRenderer.ReactTestInstance): Promise<void> {
  const element = screenReaderElement(control);
  if (!element) throw new Error('A screen reader cannot reach this control');
  await press(element);
}

/** Advance only a named timeout, leaving promise settlement to React.act. */
export function captureTimeouts() {
  const originalSet = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  let next = 0;
  const pending = new Map<number, { callback: () => void; delay: number }>();
  globalThis.setTimeout = ((callback: () => void, delay: number) => {
    const id = ++next;
    pending.set(id, { callback, delay });
    return id;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => { pending.delete(id); }) as unknown as typeof clearTimeout;
  return {
    count: (delay: number) => [...pending.values()].filter(timer => timer.delay === delay).length,
    fire: (delay: number) => {
      const matches = [...pending].filter(([, timer]) => timer.delay === delay);
      if (!matches.length) throw new Error(`No pending ${delay}ms timeout`);
      for (const [id, timer] of matches) { pending.delete(id); timer.callback(); }
    },
    /** Fires every pending timeout of at most `ms`, shortest first, and says how many that was: the
     *  time `ms` of fake time brings, for a test that must not name the constant behind a wait. */
    fireWithin: (ms: number) => {
      const due = [...pending].filter(([, timer]) => timer.delay <= ms).sort((a, b) => a[1].delay - b[1].delay);
      for (const [id, timer] of due) { pending.delete(id); timer.callback(); }
      return due.length;
    },
    restore: () => { globalThis.setTimeout = originalSet; globalThis.clearTimeout = originalClear; },
  };
}
