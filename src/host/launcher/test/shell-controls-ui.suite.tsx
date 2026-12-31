/** The shell's control primitives (design-system-v1 chain-10; system.md §2.7, §4.3, §4.5, §7.1):
 *  Text on the type scale, Button's seven variants, IconButton and the back control, Chip. Colours,
 *  type, press scales and the reduced press are read from system.md itself, so the doc and the
 *  primitives can't drift apart; motion is read from what each control asks Reanimated for. */
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import TestRenderer from 'react-test-renderer';
import { Harness } from './harness';
import { hapticCalls, Platform, setColorScheme, StyleSheet, accessibilitySettings, windowMetrics } from './native-host';
import { animations, isStep, type Step } from './native-reanimated';
import { hostType, press, renderScreen, textOf, unmountScreen } from './react-screen';
import { Text } from '../../ui/Text';
import { Button } from '../../ui/Button';
import { BackButton, IconButton } from '../../ui/IconButton';
import { Chip } from '../../ui/Chip';
import { GroupedRow, GroupedSection } from '../../ui/GroupedList';
import { Icon } from '../../ui/Icon';
import { Sheet } from '../../ui/Sheet';
import { haptics } from '../../haptics';
import { contrastRatio } from '../../../design/tints';
import { COPY } from '../copy';
import { ReportPage } from '../ReportScreen';
import { reportClientOptions } from '../transport-shared';
import type { InstalledApp } from '../app-index';
import type { StoreAccess } from '../store-access';
import { testAppInfo } from './client-fixtures';
import { COLORS, LAYOUT, ON_TINT, SPRINGS, TIMINGS, TINTS, TYPE_SCALE, type ColorRole, type Scheme, type TypeToken } from '../../../design/tokens';
import { ICON_PATHS } from '../../../design/icons/paths';
import { resolveTokens, type ButtonVariant } from '../../ui/tokens-pure';

type Node = TestRenderer.ReactTestInstance;
type Style = Record<string, unknown>;

const SYSTEM_MD = fs.readFileSync(path.join(process.cwd(), 'docs/design/system.md'), 'utf8');

const act = (fn: () => void) => TestRenderer.act(async () => { fn(); });
const style = (node: Node): Style => StyleSheet.flatten(node.props.style) as Style;
const all = (tree: TestRenderer.ReactTestRenderer, name: string) => tree.root.findAll((n) => hostType(n) === name);
const one = (tree: TestRenderer.ReactTestRenderer, name: string): Node => {
  const found = all(tree, name);
  if (found.length !== 1) throw new Error(`Expected one ${name}, got ${found.length}`);
  return found[0];
};
const drawn = (tree: TestRenderer.ReactTestRenderer) => all(tree, 'Path').map((p) => p.props.d as string);

async function resetPhone(): Promise<void> {
  await act(() => setColorScheme('light'));
  accessibilitySettings.reduceMotion = false;
  windowMetrics.fontScale = 1;
  Platform.OS = 'ios';
}

/** system.md §7.1's Button variant table: variant → [fill, label], each a colour role, `none`, or
 *  the tint's value / its on-tint colour. */
function documentedVariants(): Map<ButtonVariant, [string, string]> {
  const table = SYSTEM_MD.slice(SYSTEM_MD.indexOf('| Variant | Fill / label | Use |'));
  const rows = new Map<ButtonVariant, [string, string]>();
  for (const line of table.split('\n').slice(2)) {
    if (!line.startsWith('|')) break;
    const [variant, cell] = line.split('|').slice(1, 3).map((c) => c.trim());
    const [fill, label] = cell.split(' / ');
    const role = (part: string) => (/`([\w-]+)`/.exec(part)?.[1] ?? part.trim());
    rows.set(variant.replace(/`/g, '') as ButtonVariant, [fill.startsWith('app ') ? 'tint' : role(fill), role(label)]);
  }
  return rows;
}

/** §4.3 rule 5's press scales by what is pressed. */
function documentedPressScale(of: 'buttons' | 'chips' | 'icon buttons'): number {
  const start = SYSTEM_MD.indexOf('**Press:** scale ');
  const rule = SYSTEM_MD.slice(start, SYSTEM_MD.indexOf('\n', start));
  const m = [...rule.matchAll(/(\d\.\d+) \(([a-z ,]+)\)/g)].find(([, , what]) => what.split(', ').includes(of));
  if (!m) throw new Error(`system.md §4.3 names no press scale for ${of}`);
  return Number(m[1]);
}

/** §4.5: "press scale becomes opacity X over N ms". */
function documentedReducedPress(): { opacity: number; duration: number } {
  const m = /press\s+scale\s+becomes\s+opacity\s+([\d.]+)\s+over\s+(\d+)\s+ms/.exec(SYSTEM_MD);
  if (!m) throw new Error('system.md §4.5 no longer states the reduced press');
  return { opacity: Number(m[1]), duration: Number(m[2]) };
}

/** A §2.7 type row: size / line, weight, tracking in em. */
function documentedType(token: TypeToken): { size: number; line: number; weight: number; header?: number; tracking: number } {
  const m = new RegExp(`\\| \`${token}\` \\| (\\d+) / (\\d+) \\| (\\d+)(?: \\((\\d+) headers\\))? \\| ([+\\u2212-]?[\\d.]+) \\|`).exec(SYSTEM_MD);
  if (!m) throw new Error(`system.md §2.7 has no row for ${token}`);
  return { size: +m[1], line: +m[2], weight: +m[3], header: m[4] ? +m[4] : undefined, tracking: Number(m[5].replace('−', '-')) };
}

const springTo = (to: number): Step | undefined => animations.filter(isStep).find((a) => a.kind === 'spring' && a.to === to);
const timingTo = (to: unknown): Step | undefined => animations.filter(isStep).find((a) => a.kind === 'timing' && a.to === to);
const physics = (name: keyof typeof SPRINGS) => ({ mass: 1, stiffness: SPRINGS[name].stiffness, damping: SPRINGS[name].damping });

function channels(hex: string): number[] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

export async function runShellControlsUiTests(h: Harness): Promise<void> {
  await h.test('Text on iOS never opens the spacing of small sizes, which SF already does; titles keep their negative tracking (#242)', async () => {
    const before = Platform.OS;
    const spacing = async (token: TypeToken): Promise<number> => {
      const tree = await renderScreen(<Text type={token}>Needs update</Text>);
      const { letterSpacing } = style(one(tree, 'Text'));
      await unmountScreen(tree);
      return letterSpacing as number;
    };
    try {
      for (const [os, small, title] of [['ios', [0, 0, 0], -0.336], ['android', [0.06, 0.104, 0.144], -0.336]] as const) {
        Platform.OS = os;
        h.eq([await spacing('callout'), await spacing('footnote'), await spacing('caption')], small, `${os}: callout, footnote and caption`);
        h.eq(await spacing('title1'), title, `${os}: title1`);
      }
    } finally {
      Platform.OS = before;
    }
  });

  await h.test('Text sets every size of the type scale as system.md documents it, with tracking in points', async () => {
    const before = Platform.OS;
    for (const os of ['ios', 'android']) {
      Platform.OS = os;
      for (const token of ['largeTitle', 'title1', 'headline', 'body', 'callout', 'footnote', 'caption'] as TypeToken[]) {
        const doc = documentedType(token);
        const tree = await renderScreen(<Text type={token}>Pour Timer</Text>);
        const face = style(one(tree, 'Text'));
        h.eq([face.fontSize, face.fontWeight], [doc.size, String(doc.weight)], `${token} size and weight`);
        const line = face.lineHeight as number;
        h.ok(line < doc.line && doc.line - line < 0.001, `${token} line: the documented ${doc.line}, set under it by less than a thousandth of a point so a wrapped last line always fits (got ${line})`);
        const tracking = os === 'ios' ? Math.min(doc.tracking, 0) : doc.tracking;
        h.ok(Math.abs((face.letterSpacing as number) - tracking * doc.size) < 0.001, `${token} tracks ${tracking} em on ${os} (got ${face.letterSpacing} pt)`);
        await unmountScreen(tree);
      }
    }
    Platform.OS = before;
    const header = await renderScreen(<Text type="footnote" header>Your apps</Text>);
    h.eq(style(one(header, 'Text')).fontWeight, String(documentedType('footnote').header), 'a section header takes the footnote header weight');
    await unmountScreen(header);
  });

  await h.test('Text: titles are headings, counters are tabular, and text scales to 200%', async () => {
    const title = await renderScreen(<Text type="title1">Settings</Text>);
    h.eq(one(title, 'Text').props.accessibilityRole, 'header', 'a title is a heading to screen readers');
    await unmountScreen(title);
    const meta = await renderScreen(<Text type="footnote" tabular>v4 · 0:12</Text>);
    const node = one(meta, 'Text');
    h.eq(style(node).fontVariant, ['tabular-nums'], 'tabular figures');
    h.eq(node.props.accessibilityRole, 'text', 'plain text otherwise');
    h.ok(/Text scales to 200%/.test(SYSTEM_MD) && node.props.maxFontSizeMultiplier === 2, 'Dynamic Type up to the 200% system.md allows');
    await unmountScreen(meta);
  });

  await h.test('Button paints each variant with the fill and label system.md §7.1 gives it, in both schemes', async () => {
    const documented = documentedVariants();
    h.eq([...documented.keys()].sort((a, b) => a.localeCompare(b)), ['danger', 'ember', 'ink', 'plain', 'plain-ember', 'secondary', 'tint'], 'the table names the seven variants');
    for (const scheme of ['light', 'dark'] as Scheme[]) {
      await act(() => setColorScheme(scheme));
      for (const [variant, [fill, label]] of documented) {
        const tree = await renderScreen(<Button label="Open it" variant={variant} tint="ocean" onPress={() => {}} />);
        const capsule = style(one(tree, 'Animated.View'));
        const text = style(one(tree, 'Text'));
        let wantFill = fill === 'none' ? 'transparent' : COLORS[scheme][fill as ColorRole];
        let wantLabel = COLORS[scheme][label as ColorRole];
        if (fill === 'tint') {
          wantFill = TINTS.ocean[scheme];
          wantLabel = ON_TINT[scheme];
        }
        h.eq([capsule.backgroundColor, text.color], [wantFill, wantLabel], `${scheme} ${variant}`);
        await unmountScreen(tree);
      }
    }
    await resetPhone();
  });

  await h.test('a Button given a frame’s tokens draws in that scheme, not the phone’s, light over dark and dark over light', async () => {
    const documented = documentedVariants();
    for (const [phone, frame] of [['light', 'dark'], ['dark', 'light']] as [Scheme, Scheme][]) {
      await act(() => setColorScheme(phone));
      const tokens = resolveTokens({ scheme: frame, fontScale: 1, platform: Platform.OS, reduceMotion: false, increaseContrast: false });
      for (const variant of ['ink', 'plain-ember', 'plain'] as ButtonVariant[]) {
        const [fill, label] = documented.get(variant)!;
        const tree = await renderScreen(<Button tokens={tokens} label="Reload" variant={variant} onPress={() => {}} />);
        const want = [fill === 'none' ? 'transparent' : COLORS[frame][fill as ColorRole], COLORS[frame][label as ColorRole]];
        h.ok(COLORS[frame][label as ColorRole] !== COLORS[phone][label as ColorRole], `${variant}'s label differs between the schemes, so the check can tell them apart`);
        h.eq([style(one(tree, 'Animated.View')).backgroundColor, style(one(tree, 'Text')).color], want, `${frame} ${variant} on a ${phone} phone`);
        await unmountScreen(tree);
      }
    }
    await resetPhone();
  });

  await h.test('a pressed filled button darkens its fill by 8%; a plain one stays clear', async () => {
    const tree = await renderScreen(<Button label="Make it" variant="ember" onPress={() => {}} />);
    await act(() => one(tree, 'Pressable').props.onPressIn());
    const pressed = channels(style(one(tree, 'Animated.View')).backgroundColor as string);
    const rest = channels(COLORS.light.ember);
    h.ok(pressed.every((c, i) => Math.abs(c - rest[i] * 0.92) <= 0.5), `ember pressed is 8% darker (got ${pressed}, rest ${rest})`);
    await act(() => one(tree, 'Pressable').props.onPressOut());
    h.eq(style(one(tree, 'Animated.View')).backgroundColor, COLORS.light.ember, 'released, the fill returns');
    await unmountScreen(tree);
    const plain = await renderScreen(<Button label="Not now" variant="plain" onPress={() => {}} />);
    await act(() => one(plain, 'Pressable').props.onPressIn());
    h.eq(style(one(plain, 'Animated.View')).backgroundColor, 'transparent', 'a plain button has no fill to darken');
    await unmountScreen(plain);
  });

  await h.test('a disabled button is fill + text-3, announced disabled, and cannot be pressed', async () => {
    let pressed = 0;
    const tree = await renderScreen(<Button label="Send report" variant="ink" disabled onPress={() => { pressed++; }} />);
    h.eq([style(one(tree, 'Animated.View')).backgroundColor, style(one(tree, 'Text')).color], [COLORS.light.fill, COLORS.light['text-3']], 'fill and text-3, never a faded ink');
    const control = one(tree, 'Pressable');
    h.eq(control.props.accessibilityState, { disabled: true, busy: false }, 'announced disabled');
    await h.throws(() => press(control), 'disabled', 'a press does not reach it');
    h.eq(pressed, 0, 'its handler never ran');
    await unmountScreen(tree);
  });

  await h.test('a busy button shows its busy words, is announced busy, and ignores taps', async () => {
    let pressed = 0;
    const tree = await renderScreen(<Button label="Send report" busy="Sending…" variant="ink" haptic="handoff" onPress={() => { pressed++; }} />);
    const control = one(tree, 'Pressable');
    h.eq(textOf(one(tree, 'Text')), 'Sending…', 'the label becomes the busy words');
    h.eq([control.props.accessibilityLabel, control.props.accessibilityState], ['Sending…', { disabled: false, busy: true }], 'read as busy');
    hapticCalls.splice(0);
    await act(() => control.props.onPressIn());
    await press(control);
    h.eq([pressed, hapticCalls.length], [0, 0], 'the tap does nothing and plays nothing');
    await unmountScreen(tree);
  });

  await h.test('a button plays only the haptic moment it confirms: prepared on touch-down, played on the press', async () => {
    hapticCalls.splice(0);
    haptics.prepare('handoff');
    haptics.play('handoff');
    const expected = hapticCalls.splice(0);
    let pressed = 0;
    const tree = await renderScreen(<Button label="Make it" variant="ember" haptic="handoff" onPress={() => { pressed++; }} />);
    const control = one(tree, 'Pressable');
    await act(() => control.props.onPressIn());
    await press(control);
    h.eq([hapticCalls.splice(0), pressed], [expected, 1], 'handoff prepared then played, and the press ran');
    await unmountScreen(tree);
    const plainTap = await renderScreen(<Button label="Not now" variant="plain" onPress={() => {}} />);
    await act(() => one(plainTap, 'Pressable').props.onPressIn());
    await press(one(plainTap, 'Pressable'));
    h.eq(hapticCalls.splice(0), [], 'a plain tap plays no haptic');
    await unmountScreen(plainTap);
  });

  await h.test('press feedback: buttons, chips and icon buttons scale as §4.3 says, on the named springs', async () => {
    const cases: Array<[string, React.ReactElement, 'buttons' | 'chips' | 'icon buttons']> = [
      ['Button', <Button label="Open it" variant="secondary" onPress={() => {}} />, 'buttons'],
      ['Chip', <Chip label="V60" onPress={() => {}} />, 'chips'],
      ['IconButton', <IconButton icon="x" label="Close" onPress={() => {}} />, 'icon buttons'],
    ];
    for (const [name, element, kind] of cases) {
      const tree = await renderScreen(element);
      const control = one(tree, 'Pressable');
      const scale = documentedPressScale(kind);
      animations.splice(0);
      await act(() => control.props.onPressIn());
      h.eq(springTo(scale)?.config, physics('instant'), `${name} presses to ${scale} with instant`);
      await act(() => control.props.onPressOut());
      h.eq(springTo(1)?.config, physics('snappy'), `${name} releases with snappy`);
      h.eq(control.props.pressRetentionOffset, 10, `${name}: 10 pt off the control cancels`);
      await unmountScreen(tree);
    }
  });

  await h.test('under Reduce Motion a press is the documented opacity fade, never a scale, and it is not skipped', async () => {
    accessibilitySettings.reduceMotion = true;
    const reduced = documentedReducedPress();
    for (const element of [<Button label="Open it" variant="ink" onPress={() => {}} />, <Chip label="V60" onPress={() => {}} />, <IconButton icon="x" label="Close" onPress={() => {}} />]) {
      const tree = await renderScreen(element);
      animations.splice(0);
      await act(() => one(tree, 'Pressable').props.onPressIn());
      h.eq(animations.filter((a) => a.kind === 'spring'), [], 'no spring, no scale');
      h.eq(timingTo(reduced.opacity)?.config, { duration: reduced.duration, reduceMotion: 'never' }, `opacity ${reduced.opacity} over ${reduced.duration} ms, played even though the OS reduces motion`);
      await unmountScreen(tree);
    }
    await resetPhone();
  });

  await h.test('every control reaches the platform\'s touch target, whatever its visual size', async () => {
    for (const os of ['ios', 'android'] as const) {
      Platform.OS = os;
      const target = LAYOUT.touchTarget[os];
      const controls: Array<[string, React.ReactElement]> = [
        ['small Button', <Button label="Save" size="small" variant="ink" onPress={() => {}} />],
        ['medium Button', <Button label="Save" size="medium" variant="ink" onPress={() => {}} />],
        ['Chip', <Chip label="V60" onPress={() => {}} />],
        ['IconButton', <IconButton icon="x" label="Close" onPress={() => {}} />],
      ];
      for (const [name, element] of controls) {
        const tree = await renderScreen(element);
        const visual = style(one(tree, 'Animated.View'));
        const height = (visual.minHeight ?? visual.height) as number;
        const slop = one(tree, 'Pressable').props.hitSlop as number;
        h.ok(height < target || slop === 0, `${os} ${name}: the test measures a control (${height} pt) that needs no slop only when it is already big enough`);
        h.ok(height + 2 * slop >= target, `${os} ${name}: ${height} pt + ${slop} slop each side reaches ${target}`);
        await unmountScreen(tree);
      }
    }
    await resetPhone();
  });

  await h.test('a focused button shows a 2 pt text-coloured ring outside it; blurred, the ring goes', async () => {
    const tree = await renderScreen(<Button label="Open it" variant="tint" tint="blue" onPress={() => {}} />);
    const ring = () => all(tree, 'View').filter((v) => style(v).borderWidth === 2);
    h.eq(ring().length, 0, 'no ring at rest');
    await act(() => one(tree, 'Pressable').props.onFocus());
    h.eq(ring().map((v) => [style(v).borderColor, style(v).top]), [[COLORS.light.text, -4]], 'a text ring 2 pt outside the capsule');
    await act(() => one(tree, 'Pressable').props.onBlur());
    h.eq(ring().length, 0, 'gone on blur');
    await unmountScreen(tree);
  });

  await h.test('IconButton is labelled for screen readers; filled draws its icon on a fill disc', async () => {
    const tree = await renderScreen(<IconButton icon="settings" label="Settings" variant="filled" onPress={() => {}} />);
    const control = one(tree, 'Pressable');
    h.eq([control.props.accessibilityRole, control.props.accessibilityLabel], ['button', 'Settings'], 'a named button');
    h.ok(all(tree, 'View').some((v) => style(v).backgroundColor === COLORS.light.fill && style(v).width === 36), 'a 36 pt fill disc');
    h.eq(drawn(tree), [ICON_PATHS.settings], 'its icon');
    await unmountScreen(tree);
  });

  await h.test('the back control is each platform\'s own glyph, read as "Back"', async () => {
    for (const [os, glyph] of [['ios', 'chevron-left'], ['android', 'arrow-left']] as const) {
      Platform.OS = os;
      let backs = 0;
      const tree = await renderScreen(<BackButton onPress={() => { backs++; }} />);
      h.eq(drawn(tree), [ICON_PATHS[glyph]], `${os} draws ${glyph}`);
      h.eq(one(tree, 'Pressable').props.accessibilityLabel, 'Back', 'read as Back');
      await press(one(tree, 'Pressable'));
      h.eq(backs, 1, 'pressing it goes back');
      await unmountScreen(tree);
    }
    await resetPhone();
  });

  await h.test('Chip states take the colours §7.1 names, and only a selected chip carries the check', async () => {
    const chip = /Unselected `([\w-]+)`\/`([\w-]+)`; selected `([\w-]+)`\/`([\w-]+)` with a (\d+) pt `check`/.exec(SYSTEM_MD);
    const decide = /"Decide for me": unselected `([\w-]+)` \+ `([\w-]+)`, selected `([\w-]+)` \+ `([\w-]+)` \+ `check`/.exec(SYSTEM_MD);
    if (!chip || !decide) throw new Error('system.md §7.1 no longer states the chip colours');
    const c = COLORS.light;
    const cases: Array<[string, React.ReactElement, string, string, boolean]> = [
      ['choice', <Chip label="V60" onPress={() => {}} />, chip[1], chip[2], false],
      ['selected choice', <Chip label="V60" selected onPress={() => {}} />, chip[3], chip[4], true],
      ['decide', <Chip label="Decide for me" kind="decide" onPress={() => {}} />, decide[1], decide[2], false],
      ['selected decide', <Chip label="Decide for me" kind="decide" selected onPress={() => {}} />, decide[3], decide[4], true],
      ['suggestion, even if told selected', <Chip label="A tip splitter" kind="suggestion" selected onPress={() => {}} />, chip[1], chip[2], false],
    ];
    for (const [name, element, fill, label, check] of cases) {
      const tree = await renderScreen(element);
      h.eq([style(one(tree, 'Animated.View')).backgroundColor, style(one(tree, 'Text')).color], [c[fill as ColorRole], c[label as ColorRole]], `${name} colours`);
      h.eq(drawn(tree), check ? [ICON_PATHS.check] : [], `${name} ${check ? 'carries' : 'has no'} check`);
      if (check) h.eq(one(tree, 'Svg').props.width, Number(chip[5]), 'the check is 16 pt');
      await unmountScreen(tree);
    }
  });

  await h.test('Chip: selecting fades the fill over the colour timing; a change of appearance repaints at once', async () => {
    const tree = await renderScreen(<Chip label="V60" onPress={() => {}} />);
    animations.splice(0);
    await TestRenderer.act(async () => tree.update(<Chip label="V60" selected onPress={() => {}} />));
    const fade = timingTo(COLORS.light.ink);
    h.eq((fade?.config as Style | undefined)?.duration, TIMINGS.color, 'the fill fades to ink over the colour timing');
    h.eq((fade?.config as Style | undefined)?.reduceMotion, 'never', 'the colour fade is kept under Reduce Motion');
    animations.splice(0);
    await act(() => setColorScheme('dark'));
    h.eq(animations.filter((a) => a.kind === 'timing'), [], 'no animated light/dark switch');
    await TestRenderer.act(async () => tree.update(<Chip label="V60" selected onPress={() => {}} />));
    h.eq(style(one(tree, 'Animated.View')).backgroundColor, COLORS.dark.ink, 'the next frame is dark ink');
    await unmountScreen(tree);
    await resetPhone();
  });

  await h.test('a grouped row: its icon or dot is level with the title’s first line, on one line or wrapped, at every text size (#261)', async () => {
    const line = TYPE_SCALE.body.lineHeight;
    const hostAround = (node: Node): Node => {
      let up = node.parent!;
      while (!hostType(up)) up = up.parent!;
      return up;
    };
    /** How far the middle of `node`'s first `head` points sits below the row's content top, laid out as
     *  Yoga would: from the row down, each box `text` tall but `node` itself, `tall`. */
    const middle = (node: Node, tall: number, head: number, row: Node, text: number) => {
      let y = head / 2;
      for (let box = node; box !== row; box = box.parent!) {
        if (!hostType(box)) continue;
        const around = hostAround(box);
        const own = around === row ? StyleSheet.flatten(row.props.style({ pressed: false })) as Style : style(around);
        const room = around === row ? Math.max(LAYOUT.listRowMinHeight - 2 * LAYOUT.listRowPaddingVertical, text) : text;
        const place = style(box) ?? {};
        const height = box === node ? tall : text;
        y += Number(place.marginTop ?? 0);
        if ((place.alignSelf ?? own.alignItems) === 'center') y += (room - height) / 2;
      }
      return y;
    };
    for (const lead of [{ dot: 'danger' as const }, { icon: 'copy' as const }]) {
      for (const scale of [1, 1.35, 2]) {
        for (const extra of [0, 1, 2]) {
          await resetPhone();
          windowMetrics.fontScale = scale;
          const tree = await renderScreen(<GroupedRow title="See why" {...lead} onPress={() => {}} />);
          const row = one(tree, 'Pressable');
          const text = (1 + extra) * line * scale;
          const mark = hostAround('dot' in lead ? row.find((n) => hostType(n) === 'View' && style(n)?.width === 8) : row.findByType(Icon));
          const words = all(tree, 'Text')[0];
          const icon = Math.round(20 * Math.min(scale, 1.5));
          h.eq(middle(mark, icon, icon, row, text), middle(words, text, line * scale, row, text), `${Object.keys(lead)[0]}, ${1 + extra} line(s) at ${scale * 100}%: beside the first line`);
          await unmountScreen(tree);
        }
      }
    }
    await resetPhone();
  });

  await h.test('an icon beside text grows with it to 150% and never shrinks; an icon button keeps its size (#190)', async () => {
    const sizes = (tree: TestRenderer.ReactTestRenderer) => tree.root.findAllByType(Icon).map((icon) => [icon.props.name, icon.props.size]);
    try {
      for (const [scale, grown] of [[0.85, 20], [1, 20], [1.35, 27], [1.5, 30], [2, 30]]) {
        windowMetrics.fontScale = scale;
        const beside = await renderScreen(
          <GroupedSection>
            <GroupedRow title="Report a problem" icon="info" trailing={{ kind: 'chevron' }} onPress={() => {}} />
            <GroupedRow title="Privacy policy" icon="lock" trailing={{ kind: 'external' }} onPress={() => {}} />
          </GroupedSection>,
        );
        h.eq(sizes(beside), [['info', grown], ['chevron-right', grown], ['lock', grown], ['external-link', grown]], `${scale * 100}%: a row's icon and its trailing mark`);
        const inset = all(beside, 'View').map(style).find((s) => s?.height === StyleSheet.hairlineWidth)?.marginLeft;
        h.eq(inset, LAYOUT.separatorInsetWithIcon + grown - 20, `${scale * 100}%: the separator still starts where the titles do`);
        await unmountScreen(beside);
        const discard = await renderScreen(<Button label="Discard" variant="danger" icon="x" onPress={() => {}} />);
        h.eq(sizes(discard), [['x', grown]], `${scale * 100}%: a button's icon`);
        await unmountScreen(discard);
        const alone = await renderScreen(<IconButton icon="settings" iconSize={24} label="Settings" onPress={() => {}} />);
        h.eq(sizes(alone), [['settings', 24]], `${scale * 100}%: an icon with no text beside it stays`);
        await unmountScreen(alone);
      }
    } finally {
      await resetPhone();
    }
  });

  await h.test('a switch row: iOS keeps its own haptic for a flip of the switch and plays ours for a row press; Android plays ours for both', async () => {
    for (const os of ['ios', 'android'] as const) {
      Platform.OS = os;
      const flips: boolean[] = [];
      const tree = await renderScreen(<GroupedRow title="Send details" trailing={{ kind: 'switch', value: false, onValueChange: (v: boolean) => flips.push(v) }} />);
      hapticCalls.splice(0);
      haptics.play('toggle-on');
      const ours = hapticCalls.splice(0);
      h.ok(ours.length > 0, `${os}: toggle-on reaches the native module`);
      await act(() => one(tree, 'Switch').props.onValueChange(true));
      h.eq(hapticCalls.splice(0), os === 'ios' ? [] : ours, `${os}: the switch itself flipped`);
      await press(one(tree, 'Pressable'));
      h.eq(hapticCalls.splice(0), ours, `${os}: the row pressed`);
      h.eq(flips, [true, true], `${os}: both paths change the setting`);
      await unmountScreen(tree);
    }
    await resetPhone();
  });

  await h.test('Chip: a selection move plays the selection haptic; a suggestion plays none; roles say how it is picked', async () => {
    hapticCalls.splice(0);
    haptics.prepare('selection');
    haptics.play('selection');
    const expected = hapticCalls.splice(0);
    const single = await renderScreen(<Chip label="V60" selected onPress={() => {}} />);
    await act(() => one(single, 'Pressable').props.onPressIn());
    await press(one(single, 'Pressable'));
    h.eq(hapticCalls.splice(0), expected, 'selection prepared and played');
    h.eq([one(single, 'Pressable').props.accessibilityRole, one(single, 'Pressable').props.accessibilityState], ['radio', { checked: true, disabled: false }], 'one of several: a checked radio');
    await unmountScreen(single);
    const multi = await renderScreen(<Chip label="Milk" multiple onPress={() => {}} />);
    h.eq([one(multi, 'Pressable').props.accessibilityRole, one(multi, 'Pressable').props.accessibilityState], ['checkbox', { checked: false, disabled: false }], 'any of several: an unchecked checkbox');
    await unmountScreen(multi);
    let suggested = 0;
    const suggestion = await renderScreen(<Chip label="A tip splitter" kind="suggestion" onPress={() => { suggested++; }} />);
    await act(() => one(suggestion, 'Pressable').props.onPressIn());
    await press(one(suggestion, 'Pressable'));
    h.eq([hapticCalls.splice(0), suggested, one(suggestion, 'Pressable').props.accessibilityRole], [[], 1, 'button'], 'a suggestion is a plain button tap');
    await unmountScreen(suggestion);
  });

  await h.test('a switch row: its track holds 3:1 on the group it sits in and its knob 3:1 on the track and, where Android’s overhangs it, on the group, on and off, on the canvas and in a sheet, in both schemes, on both platforms', async () => {
    const short: string[] = [];
    for (const os of ['ios', 'android'] as const) {
      for (const scheme of ['light', 'dark'] as const) {
        for (const on of ['canvas', 'sheet'] as const) {
          short.push(...(await switchShortfalls({ os, scheme, on, value: false })), ...(await switchShortfalls({ os, scheme, on, value: true })));
        }
      }
    }
    h.eq(short, [], 'every part of every switch stands 3:1 off what it sits on');
    await resetPhone();
  });

  await h.test('the Report page in a sheet draws its groups (the include switch, What gets sent) on sheet-group, in both schemes: in dark a canvas group is the sheet’s own colour and shows no fill', async () => {
    for (const scheme of ['light', 'dark'] as const) {
      await resetPhone();
      await act(() => setColorScheme(scheme));
      const tree = await renderScreen(
        <Sheet visible title={COPY.reportScreenTitle} onClose={() => {}}>
          <ReportPage app={REPORTED_APP} access={reportAccess} options={reportClientOptions({ kind: 'absent' }, 'https://server.test', 'device', testAppInfo)} onLeave={() => {}} onUpdateRequired={() => {}} legalLanguage="en" />
        </Sheet>,
      );
      await TestRenderer.act(async () => { await new Promise((r) => setImmediate(r)); });
      h.ok(all(tree, 'Switch').length === 1, `${scheme}: the include switch shows for an app with words to include`);
      // What gets sent shows once there is a report to send: a reason picked.
      await press(all(tree, 'Pressable').find((n) => n.props.accessibilityLabel === COPY.reportReasonBroken)!);
      const fills = all(tree, 'Pressable')
        .filter((n) => n.props.accessibilityLabel === COPY.reportIncludePrompt || n.props.accessibilityLabel === COPY.reportPreviewTitle)
        .map(groupFillOf);
      h.eq(fills, [COLORS[scheme]['sheet-group'], COLORS[scheme]['sheet-group']], `${scheme}: both groups are sheet-group`);
      await unmountScreen(tree);
    }
    await resetPhone();
  });
}

/** An app with the words it was made from, so the Report form offers to include them. */
const REPORTED_APP: InstalledApp = {
  id: 'timer', name: 'Timer', createdAt: 1, lineageId: 'main',
  record: { appId: 'timer', name: 'Timer', manifest: { capabilities: [] } },
};
const reportAccess = { activeWords: async () => ({ prompt: 'A timer for my tea', source: 'export default 1;' }) } as unknown as StoreAccess;

/** The fill of the group `node` sits in: the nearest view around it that paints one. */
function groupFillOf(node: Node): string | undefined {
  for (let up = node.parent; up; up = up.parent) {
    if (hostType(up) !== 'View') continue;
    const fill = style(up).backgroundColor;
    if (typeof fill === 'string') return fill;
  }
  return undefined;
}

/** Every part of a switch row's switch, on `os` in `scheme` on the `on` surface, set to `value`, that
 *  stands less than 3:1 off what it sits on: its track on the group, its knob on its track. */
async function switchShortfalls({ os, scheme, on, value }: Readonly<{ os: 'ios' | 'android'; scheme: Scheme; on: 'canvas' | 'sheet'; value: boolean }>): Promise<string[]> {
  await resetPhone();
  Platform.OS = os;
  await act(() => setColorScheme(scheme));
  const tree = await renderScreen(
    <GroupedSection on={on}>
      <GroupedRow title="Include what I asked for" trailing={{ kind: 'switch', value, onValueChange: () => {} }} />
    </GroupedSection>,
  );
  const look = switchLook(one(tree, 'Switch'), value);
  await unmountScreen(tree);
  const where = `${os} ${scheme} on the ${on}, ${value ? 'on' : 'off'}`;
  const pairs: [string, string, string][] = [['track on the group', look.track, look.group], ['knob on the track', look.knob, look.track]];
  // A knob taller than its track overhangs it onto the group: there it sits on the group too.
  const { knob, track } = SWITCH_GEOMETRY[os];
  if (knob > track) pairs.push(['knob where it overhangs the track, on the group', look.knob, look.group]);
  return pairs.flatMap(([what, fg, bg]) => {
    const ratio = contrastRatio(fg, bg);
    return ratio < 3 ? [`${where}: ${what} ${fg} on ${bg} is ${ratio.toFixed(2)}:1`] : [];
  });
}

/** The platform switch's knob diameter and track height, in pt/dp. Android's (AppCompat `SwitchCompat`,
 *  which React Native's Switch is) measured on the Android 17 emulator: a 20 dp knob over a 14 dp track,
 *  3 dp proud of it above and below. iOS's knob sits inside its track. */
const SWITCH_GEOMETRY = { android: { knob: 20, track: 14 }, ios: { knob: 27, track: 31 } } as const;

/** What a switch draws, as the platform draws it: the track for `value` (iOS paints the off track
 *  from `ios_backgroundColor`), the knob (white unless told otherwise), and the group under it. */
function switchLook(node: Node, value: boolean): { track: string; knob: string; group: string } {
  const tracks = (node.props.trackColor ?? {}) as { true?: string; false?: string };
  const off = Platform.OS === 'ios' ? (node.props.ios_backgroundColor ?? tracks.false) : tracks.false;
  return {
    track: String((value ? tracks.true : off) ?? '#FFFFFF'),
    knob: String(node.props.thumbColor ?? '#FFFFFF'),
    group: String(groupFillOf(node)),
  };
}
