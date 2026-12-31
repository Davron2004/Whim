/** Room for text, and marks beside it, at a large text size on a phone that enlarges text non-linearly
 *  (Android 14 and later): `LineRuler` measures the lines the phone draws, and every layout that made
 *  room by its own arithmetic goes by them. */
import React from 'react';
import TestRenderer from 'react-test-renderer';
import { TYPE_SCALE, type TypeToken } from '../../../design/tokens';
import type { InstalledApp } from '../app-index';
import { ChangingLine } from '../ChangingLine';
import { HomeSkeleton } from '../HomeSkeleton';
import MakingPage from '../MakingPage';
import { TilePlate } from '../../ui/AppTile';
import { ContextMenu } from '../../ui/ContextMenu';
import { GroupedRow, GroupedSection } from '../../ui/GroupedList';
import { Icon } from '../../ui/Icon';
import { LineRuler } from '../../ui/LineRuler';
import { TextArea } from '../../ui/TextField';
import { drawnLines } from '../../ui/tokens';
import { besideFirstLine, textAt } from '../../ui/tokens-pure';
import { Harness } from './harness';
import { Platform, StyleSheet, windowMetrics } from './native-host';
import { hostType, renderScreen, unmountScreen } from './react-screen';
import { withLauncher } from './rendered-launcher';

const APP: InstalledApp = { id: 'timer', name: 'Pour Timer', createdAt: 1, lineageId: 'main', record: { appId: 'timer', name: 'Pour Timer', manifest: { capabilities: [] } } };

type Node = TestRenderer.ReactTestInstance;
type Style = Record<string, unknown>;
const flat = (node: Node): Style => (StyleSheet.flatten(node.props.style) ?? {}) as Style;

/** What Android 14 and later makes of a size at 200%, in dp (AOSP's `FontScaleConverterFactory`): small
 *  sizes double, large ones grow by less, linearly between the table's steps. */
const TABLE = [[8, 16], [10, 20], [12, 24], [14, 26], [18, 30], [20, 34], [24, 36], [30, 38], [100, 100]] as const;
function doubledByAndroid(sp: number): number {
  const above = TABLE.findIndex(([from]) => from >= sp);
  const [[x0, y0], [x1, y1]] = [TABLE[Math.max(0, above - 1)], TABLE[above]];
  return x1 === x0 ? y1 : y0 + ((sp - x0) / (x1 - x0)) * (y1 - y0);
}

/** A view that measures one line of its text as that phone draws it. */
const measuredByAndroid = (element: React.ReactElement) => {
  const style = (StyleSheet.flatten((element.props as { style?: unknown }).style) ?? {}) as Style;
  const height = typeof style.lineHeight === 'number' ? doubledByAndroid(style.lineHeight) : 0;
  return { measure: (done: (x: number, y: number, width: number, height: number, pageX: number, pageY: number) => void) => done(0, 0, 10, height, 0, 0) };
};

const BODY = doubledByAndroid(TYPE_SCALE.body.lineHeight);
/** An icon of 20 beside text at 200% (it grows to 150%). */
const ICON = 30;

/** `children` on that phone at 200%, under the shell's ruler. */
async function on(os: 'android' | 'ios', children: React.ReactNode, check: (tree: TestRenderer.ReactTestRenderer) => void): Promise<void> {
  const was = Platform.OS;
  Platform.OS = os;
  windowMetrics.fontScale = 2;
  drawnLines.forget();
  const tree = await renderScreen(<><LineRuler />{children}</>, { createNodeMock: measuredByAndroid });
  try {
    check(tree);
  } finally {
    await unmountScreen(tree);
    drawnLines.forget();
    windowMetrics.fontScale = 1;
    Platform.OS = was;
  }
}
const icons = (tree: TestRenderer.ReactTestRenderer, name: string) => tree.root.findAllByType(Icon).filter((icon) => icon.props.name === name);
/** The native view `node` is drawn in. */
function holderOf(node: Node): Node {
  let up = node.parent!;
  while (hostType(up) === undefined) up = up.parent!;
  return up;
}
/** How far down its row the view holding `mark` starts, and how that row places what it holds. */
const placed = (mark: Node) => [flat(holderOf(mark)).marginTop, flat(holderOf(holderOf(mark))).alignItems];

export async function runDrawnLinesUiTests(h: Harness): Promise<void> {
  await h.test('at 200% on Android 14 and later, whose 22 pt line is drawn shorter than 44, a row’s icon is centred on its title’s first line as drawn; on iOS, where the line is 44, on that', async () => {
    const row = <GroupedSection on="sheet"><GroupedRow title="History" icon="clock" /></GroupedSection>;
    h.ok(BODY < TYPE_SCALE.body.lineHeight * 2 - 5, `the phone draws the line ${BODY} tall`);
    await on('android', row, (tree) => h.eq(placed(icons(tree, 'clock')[0]), [(BODY - ICON) / 2, 'flex-start'], 'Android: by the measured line'));
    await on('ios', row, (tree) => h.eq(placed(icons(tree, 'clock')[0]), [(TYPE_SCALE.body.lineHeight * 2 - ICON) / 2, 'flex-start'], 'iOS: by twice the token’s'));
  });

  await h.test('the ruler measures every size once per text size, unseen by eye, touch and screen reader, and is gone once it has; at the default size it never draws', async () => {
    await on('android', null, (tree) => {
      h.eq(tree.toJSON(), null, 'nothing of it is left');
      const lines = drawnLines.at(2);
      h.ok(lines !== undefined && (Object.keys(TYPE_SCALE) as TypeToken[]).every((type) => lines[type] === doubledByAndroid(TYPE_SCALE[type].lineHeight)), 'every size has its line');
      h.eq(drawnLines.at(1.5), undefined, 'another text size is still to measure');
    });
    const was = Platform.OS;
    Platform.OS = 'android';
    const frames: unknown[] = [];
    const tree = await renderScreen(<LineRuler />, { createNodeMock: (element) => { frames.push(element); return measuredByAndroid(element); } });
    h.eq([tree.toJSON(), frames.length], [null, 0], 'nothing to find out at 100%');
    await unmountScreen(tree);
    Platform.OS = was;
  });

  await h.test('the shell measures the lines itself, on whatever it opens with', async () => {
    const was = Platform.OS;
    Platform.OS = 'android';
    windowMetrics.fontScale = 2;
    drawnLines.forget();
    try {
      await withLauncher({ server: () => { throw new Error('nothing is asked of the server'); }, nodeMock: measuredByAndroid }, async () => {
        h.eq(drawnLines.at(2)?.body, BODY, 'the body line, as this phone draws it');
      });
    } finally {
      drawnLines.forget();
      windowMetrics.fontScale = 1;
      Platform.OS = was;
    }
  });

  await h.test('every layout that makes room for text goes by the drawn line: Home’s rows, a text area’s lines', async () => {
    const caption = doubledByAndroid(TYPE_SCALE.caption.lineHeight);
    await on('android', <><HomeSkeleton count={1} /><TextArea value="" onChangeText={() => {}} accessibilityLabel="Words" /></>, (tree) => {
      const rows = tree.root.findAll((n) => hostType(n) === 'View' && flat(n).minHeight === BODY + caption + 24);
      h.eq(rows.length, 1, 'a list row is its name, its state line and 12 above and below');
      const area = tree.root.findAll((n) => typeof n.type === 'string' && n.props.multiline === true)[0];
      h.eq([flat(area).minHeight, flat(area).maxHeight], [3 * BODY + 30, 8 * BODY + 30], 'the area is three lines, growing to eight');
    });
  });

  await h.test('a mark beside words that wrap sits beside their first line: a menu row’s icon, the tile of "Changing …", a step’s circle and its time on the Making page', async () => {
    const callout = doubledByAndroid(TYPE_SCALE.callout.lineHeight);
    await on('android', <ContextMenu visible title="Tea" anchor={{ x: 0, y: 0, width: 64, height: 64 }} rows={[{ key: 'customize', label: 'Customize tile', icon: 'palette' }]} onClose={() => {}} />, (tree) => {
      h.eq(placed(icons(tree, 'palette')[0]), [(BODY - ICON) / 2, 'flex-start'], 'the menu row');
    });
    await on('android', <ChangingLine app={APP} copy />, (tree) => {
      h.eq(placed(tree.root.findAllByType(TilePlate)[0]), [(callout - 24) / 2, 'flex-start'], '"Changing a copy of …"');
    });
    await on('android', <MakingPage name="Tea" changing={false} words="A tea timer" stage="generate" delivering={false} signals={null} now={0} activity={0} onStop={() => {}} />, (tree) => {
      h.eq(placed(icons(tree, 'circle-check')[0]), [(BODY - ICON) / 2, 'flex-start'], 'a done step’s check');
    });
  });

  await h.test('a mark taller than the line starts at the top and lets the words down to its middle; one shorter goes down itself', async () => {
    const { lines } = textAt(1);
    h.eq(besideFirstLine({ lines }, 'callout', lines.callout + 4), { mark: { marginTop: 0 }, words: { marginTop: 2 } }, 'taller');
    h.eq(besideFirstLine({ lines }, 'callout', lines.callout - 4), { mark: { marginTop: 2 }, words: { marginTop: 0 } }, 'shorter');
  });
}
