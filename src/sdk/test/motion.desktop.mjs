// ─────────────────────────────────────────────────────────────────────────────
// SDK motion desktop verification (design-system-v1 task 6.5; system.md §4.4 M24, §4.5, §4.7).
// ─────────────────────────────────────────────────────────────────────────────
// Runs a mini-app that uses every moving SDK part inside the runtime's real sandboxed realm (the same
// outer page and locked CSP the app ships with, delivered by source) under headless Chromium, and
// checks each moment as a Reduce Motion PAIR, from inside the frame with `document.getAnimations()`:
//   - `reduceMotion: false`: the trigger starts motion (a transform, translate, width or stroke
//     animation; for the rAF parts, the element is drawn off its place on the next frames). This is
//     the negative control that proves the harness can see motion at all.
//   - `reduceMotion: true`: the identical trigger starts no motion, only the reduced form (opacity
//     cross-fades, colour fades) where the moment has one.
// It also checks that motion needs nothing beyond the sandbox's own surface (no CSP violation, no
// style sheet or script added), that Chromium plays the sampled `linear()` springs, that a keyed
// list animates only the row that left and closes the gap while an index-keyed one stays still, and
// that the off Switch track and the empty Slider track hold 3:1 against `surface` (WCAG 1.4.11) in
// both schemes on both platforms, and that a segmented control keeps every label inside its segment
// up to 200% text on a 360-wide phone, one option per line from 135% (issues #200, #208), and that paired buttons
// stack from there in a Row and in a two-column Grid (issue #250) while a keypad keeps its columns, that a bar
// chart's labels are never cut (issue #251), that an icon stays beside its words and a stepper's value inside its
// capsule, that the last row of anything an app renders scrolls
// clear of the orb (issue #327), and that a finger's drag moves the app, or nothing (issue #342). Not part of `invariants/` (owner-authored); the invariant it
// motivates is drafted in openspec/changes/design-system-v1/invariant-proposal.md.
//
//   npm run build && node src/sdk/test/motion.desktop.mjs
// WHIM_MOTION_CHROMIUM=<path to a Chromium binary> runs it on that engine instead: what a drag scrolls
// differs between Chromium versions, and the app supports WebViews as old as MIN_WEBVIEW_CHROMIUM.
/* global getComputedStyle, PointerEvent, DOMMatrix, NodeFilter -- used inside the browser frame through evaluate() */
import { chromium, webkit } from 'playwright';
import { build as esbuild } from 'esbuild';
import { existsSync, readdirSync } from 'node:fs';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { basename, dirname, join } from 'node:path';
import { buildSrcdoc, buildOuterHtml } from '../../../build/assemble.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');

const { parts } = JSON.parse(await readFile(join(ROOT, 'src/runtime/generated/runtime-artifacts.json'), 'utf8'));

/** The mini-app, compiled with build/build.mjs's app-bundle options. */
async function bundleSource(contents) {
  const out = await esbuild({
    stdin: { contents, loader: 'tsx', resolveDir: ROOT, sourcefile: 'motion-check.app.tsx' },
    bundle: true, format: 'iife', globalName: '__WHIM_APP_MODULE__',
    platform: 'browser', target: 'es2019',
    tsconfigRaw: '{}',
    jsx: 'transform', jsxFactory: 'React.createElement', jsxFragment: 'React.Fragment',
    inject: [join(ROOT, 'build/react-inject-shim.ts')],
    external: ['vc-sdk', 'react', 'react-dom', 'react-dom/client'],
    minify: false, write: false, logLevel: 'warning',
  });
  return out.outputFiles[0].text;
}

const APP = await bundleSource(`import {
  defineApp, Screen, Stack, Button, List, ListItem, Modal, ProgressBar, Switch, Checkbox, Stepper,
  SegmentedControl, Slider, Card, Text, toast, nav, useState,
} from 'vc-sdk';
interface Item { id: string; name: string }
function Home() {
  const [items, setItems] = useState<Item[]>([{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }, { id: 'c', name: 'Gamma' }]);
  const [plain, setPlain] = useState<string[]>(['One', 'Two']);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<Item | null>(null);
  const [progress, setProgress] = useState(0.2);
  const [remind, setRemind] = useState(false);
  const [stretch, setStretch] = useState(false);
  const [laps, setLaps] = useState(1);
  const [effort, setEffort] = useState('Easy');
  const [pace, setPace] = useState(0);
  return (
    <Screen title="Motion">
      <Stack>
        <Button label="Press me" variant="secondary" />
        <Button label="Push" onPress={() => nav.navigate('Second')} />
        <Button label="Open sheet" variant="secondary" onPress={() => setOpen(true)} />
        <Button label="Pick" variant="secondary" onPress={() => setPicked(items[0])} />
        <Button label="Toast" variant="secondary" onPress={() => toast('Hello')} />
        <Button label="Add" variant="secondary" onPress={() => setItems([...items, { id: 'd', name: 'Delta' }])} />
        <Button label="Remove B" variant="secondary" onPress={() => setItems(items.filter((i) => i.id !== 'b'))} />
        <Button label="Add plain" variant="secondary" onPress={() => setPlain([...plain, 'Three'])} />
        <Button label="Progress" variant="secondary" onPress={() => setProgress(0.9)} />
        <List items={items} keyBy="id" renderItem={(i) => <ListItem title={i.name} />} />
        <List items={plain} keyBy={(s) => plain.indexOf(s)} renderItem={(s) => <ListItem title={s} />} />
        <ProgressBar value={progress} />
        <Card>
          <Stack>
            <Switch label="Remind" value={remind} onChange={setRemind} />
            <Checkbox label="Stretch" checked={stretch} onChange={setStretch} />
            <Stepper label="Laps" value={laps} min={0} max={9} onChange={setLaps} />
            <SegmentedControl options={['Easy', 'Fast']} value={effort} onChange={setEffort} />
            <Slider label="Pace" value={pace} min={0} max={100} onChange={setPace} />
          </Stack>
        </Card>
      </Stack>
      <Modal visible={open} title="Sheet" onClose={() => setOpen(false)}><Text>Inside</Text></Modal>
      <Modal visible={picked !== null} title={picked?.name} onClose={() => setPicked(null)}>{picked ? <Text>About {picked.name}</Text> : null}</Modal>
    </Screen>
  );
}
function Second() { return <Screen title="Second"><Text>Pushed</Text></Screen>; }
export default defineApp({ name: 'Motion check', initial: 'Home', screens: { Home, Second }, capabilities: [] });
`);
/** Three long options, the case that can't share one line of a narrow phone at large text. */
const DAY_PARTS = await bundleSource(`import { defineApp, Screen, SegmentedControl, useState } from 'vc-sdk';
function Home() {
  const [part, setPart] = useState('Evening');
  return <Screen title="Day part"><SegmentedControl options={['Morning', 'Afternoon', 'Evening']} value={part} onChange={setPart} /></Screen>;
}
export default defineApp({ name: 'Day parts', initial: 'Home', screens: { Home }, capabilities: [] });
`);
/** Buttons in the two layouts apps pair them in; one pair comes from a component of the app's own. */
const BUTTON_PAIRS = await bundleSource(`import { defineApp, Screen, Stack, Row, Grid, Card, Text, Button } from 'vc-sdk';
function Grades() { return <><Button label="Good" /><Button label="Easy" variant="secondary" /></>; }
function Home() {
  return (
    <Screen title="Pairs">
      <Stack>
        <Row><Button label="Edit" /><Button label="Share" variant="secondary" /></Row>
        <Grid columns={2}><Button label="Add a walk" icon="plus" /><Button label="Remove last" variant="secondary" /></Grid>
        <Grid columns={2}><Grades /></Grid>
        <Grid columns={2}><Card><Text>Left card</Text></Card><Card><Text>Right card</Text></Card></Grid>
      </Stack>
    </Screen>
  );
}
export default defineApp({ name: 'Pairs', initial: 'Home', screens: { Home }, capabilities: [] });
`);
/** Bar charts whose labels fit as they are, fit on two lines, and fit only when some are left out. */
const CHART_LABELS = {
  short: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  phrases: ['Eating out', 'Night bus', 'Big shop', 'Date night', 'Phone bill'],
  words: ['Groceries', 'Transport', 'Rent', 'Household', 'Health', 'Fun'],
};
const LABELLED_CHARTS = await bundleSource(`import { defineApp, Screen, Stack, Chart, Text } from 'vc-sdk';
const charts = ${JSON.stringify(CHART_LABELS)};
function Home() {
  return (
    <Screen title="Charts">
      <Stack>{Object.entries(charts).map(([name, labels]) => (
        <Stack key={name}><Text>{name}</Text><Chart kind="bar" data={labels.map((label, i) => ({ label, value: i + 1 }))} /></Stack>
      ))}</Stack>
    </Screen>
  );
}
export default defineApp({ name: 'Charts', initial: 'Home', screens: { Home }, capabilities: [] });
`);
/** What an app can render around a list longer than the phone. `gap`: the px between its last row and
 *  the orb's footprint once scrolled to the end (a `Screen` or `Modal` keeps its own padding there). */
const LONG_LISTS = [
  { name: 'a list in a Screen', home: '<Screen title="Log"><Rows /></Screen>', gap: 20 },
  { name: 'a list in a Screen in a Screen', home: '<Screen title="Log"><Screen padding="none"><Rows /></Screen></Screen>', gap: 20 },
  { name: 'a Stack with no Screen', home: '<Stack><Text>Log</Text><Rows /></Stack>', gap: 0 },
  { name: 'a bare list', home: '<Rows />', gap: 0 },
  { name: 'a list after a Screen', home: '<><Screen title="Log"><Text>Books</Text></Screen><Rows /></>', gap: 0 },
  { name: 'a list after a Screen in a Stack', home: '<Stack><Screen title="Log"><Text>Books</Text></Screen><Rows /></Stack>', gap: 0 },
  { name: 'a list in a Modal', home: '<Screen title="Log"><Modal visible title="Books" onClose={() => undefined}><Rows /></Modal></Screen>', gap: 20 },
];
const longList = (home) => bundleSource(`import { defineApp, Screen, Stack, List, ListItem, Modal, Text } from 'vc-sdk';
const books = Array.from({ length: 14 }, (_, i) => ({ id: 'b' + i, title: 'Book ' + (i + 1) }));
function Rows() { return <List items={books} keyBy="id" renderItem={(b) => <ListItem title={b.title} subtitle="Finished" trailing="12 Dec" />} />; }
function Home() { return ${home}; }
void [Screen, Stack, Modal, Text];
export default defineApp({ name: 'Log', initial: 'Home', screens: { Home }, capabilities: [] });
`);
/** A sheet taller than the phone, over an app that fits it and over a tall one. */
const sheetOver = (under) => longList(`<Screen title="Log">${under}<Modal visible title="Books" onClose={() => undefined}><Rows /></Modal></Screen>`);
const SHORT_SCREEN = await bundleSource(`import { defineApp, Screen, Text } from 'vc-sdk';
function Home() { return <Screen title="Log"><Text>Books</Text></Screen>; }
export default defineApp({ name: 'Log', initial: 'Home', screens: { Home }, capabilities: [] });
`);
const SHEET = await bundleSource(`import { defineApp, Screen, Modal, Text } from 'vc-sdk';
function Home() { return <Screen title="Log"><Modal visible title="Book" onClose={() => undefined}><Text>Inside</Text><Text>About it</Text></Modal></Screen>; }
export default defineApp({ name: 'Log', initial: 'Home', screens: { Home }, capabilities: [] });
`);
/** A tall app whose rows open a sheet with nothing to scroll, which a button on it swaps for a tall one
 *  with a field at its end. */
const TWO_SHEETS = await bundleSource(`import { defineApp, Screen, List, ListItem, Modal, Text, TextInput, Button, useState } from 'vc-sdk';
const books = Array.from({ length: 24 }, (_, i) => ({ id: 'b' + i, title: 'Book ' + (i + 1) }));
function Home() {
  const [sheet, setSheet] = useState('');
  const [note, setNote] = useState('');
  const close = () => setSheet('');
  return (
    <Screen title="Log">
      <List items={books} keyBy="id" renderItem={(b) => <ListItem title={b.title} subtitle="Finished" onPress={() => setSheet('short')} />} />
      <Modal visible={sheet === 'short'} title="Short" onClose={close}><Text>Inside</Text><Text>About it</Text><Button label="More" onPress={() => setSheet('tall')} /></Modal>
      <Modal visible={sheet === 'tall'} title="Tall" onClose={close}><List items={books} keyBy="id" renderItem={(b) => <ListItem title={'Copy of ' + b.title} />} /><TextInput label="Note" value={note} onChange={setNote} /></Modal>
    </Screen>
  );
}
export default defineApp({ name: 'Log', initial: 'Home', screens: { Home }, capabilities: [] });
`);
/** A calculator's 4 × 4 keypad, and a 3-column one whose keys come from a component of the app's own
 *  with a pair of buttons under it, in a two-column Grid of the same screen. */
const KEYS = ['7', '8', '9', '÷', '4', '5', '6', '×', '1', '2', '3', '−', 'AC', '0', '=', '+'];
const DICE = ['d4', 'd6', 'd8', 'd10', 'd12', 'd20'];
const KEYPAD = await bundleSource(`import { defineApp, Screen, Stack, Grid, Card, Text, Button } from 'vc-sdk';
const KEYS = ${JSON.stringify(KEYS)};
const OPERATORS = ['÷', '×', '−', '+'];
function Dice() { return <>{${JSON.stringify(DICE)}.map((d) => <Button key={d} label={d} variant="secondary" />)}</>; }
function Home() {
  return (
    <Screen title="Calculator">
      <Stack>
        <Card><Text size="display" align="end">1,204</Text></Card>
        <Grid columns={4} gap="sm">
          {KEYS.map((k) => <Button key={k} label={k} variant={k === '=' ? 'primary' : OPERATORS.includes(k) ? 'ghost' : 'secondary'} />)}
        </Grid>
        <Grid columns={3} gap="sm"><Dice /></Grid>
        <Grid columns={3}><Grid columns={2}><Button label="Save" /><Button label="Clear" /></Grid></Grid>
      </Stack>
    </Screen>
  );
}
export default defineApp({ name: 'Calculator', initial: 'Home', screens: { Home }, capabilities: [] });
`);
/** Icons beside words that fit a line on their own but not with the icon, in the layouts apps put them in,
 *  and steppers whose label fits beside the capsule at every size (Laps) or not at large text. */
const ICON_LINES = { danger: 'danger · Over budget', caption: 'Give the walk a name to save it', stacked: 'Fifteen minutes left', amid: 'Milk, bread and butter', pair: 'Two icons, one line here' };
const LARGE_TEXT = await bundleSource(`import { defineApp, Screen, Stack, Row, Card, Icon, Text, Spacer, Badge, Stepper } from 'vc-sdk';
const LINES = ${JSON.stringify(ICON_LINES)};
const none = () => undefined;
function Home() {
  return (
    <Screen title="Large text">
      <Stack>
        <Card>
          <Stack>
            <Row gap="sm"><Icon name="circle-alert" color="danger" /><Text color="danger">{LINES.danger}</Text></Row>
            <Row gap="xs"><Icon name="circle-alert" size="sm" color="danger" /><Text size="caption" color="danger">{LINES.caption}</Text></Row>
            <Row gap="none"><Icon name="trophy" size="lg" /><Stack gap="none"><Text>{LINES.stacked}</Text><Text size="caption">Leading</Text></Stack></Row>
            <Row justify="between"><Row><Icon name="coffee" /><Text>Tea</Text></Row><Text>3</Text></Row>
            <Row><Icon name="coffee" /><Text>{LINES.amid}</Text><Spacer /><Badge label="New" /></Row>
            <Row><Icon name="coffee" /><Icon name="heart" /><Text>{LINES.pair}</Text></Row>
          </Stack>
        </Card>
        <Card>
          <Stack>
            <Stepper label="Laps" value={3} onChange={none} />
            <Stepper label="Glasses of water today" value={12} onChange={none} />
            <Row justify="between"><Text>Hours</Text><Stepper value={1.5} step={0.5} onChange={none} /></Row>
          </Stack>
        </Card>
      </Stack>
    </Screen>
  );
}
export default defineApp({ name: 'Large text', initial: 'Home', screens: { Home }, capabilities: [] });
`);
/** Words with no space to wrap at, longer than any line, wherever an app may show what a person typed or
 *  saved, and beside them words that must stay whole. */
const UNBROKEN = 'https://example.com/a/very/long/address/with/no/space/to/wrap/at/anywhere?in=it';
/** List rows whose trailing text leaves the title little or none of the line. `at`: where the trailing text
 *  goes at 100%; from 135% it is always under the title. */
const TRAILED = [
  { title: 'Eggs', trailing: '3', at: 'beside' },
  { title: 'Wed', trailing: 'Due 12 December, 18:30', at: 'beside' },
  { title: 'Buy milk, eggs and bread from the shop on the corner', trailing: '4.20', at: 'beside', lines: 2 },
  { title: 'Groceries', subtitle: 'Weekly shop', trailing: 'Due Friday 12 December, 18:30', opens: true, at: 'under' },
  { title: 'Thursday', trailing: '1,234.56 EUR', icon: 'coffee', opens: true, at: 'beside' },
  { title: 'Entertainment', trailing: '12,345,678.90 EUR', icon: 'globe', opens: true, at: 'under' },
];
const LONG_WORDS = await bundleSource(`import { defineApp, Screen, Stack, Row, Grid, Card, Icon, Text, Heading, List, ListItem, Switch, Stepper, Slider, TextInput } from 'vc-sdk';
const LONG = ${JSON.stringify(UNBROKEN)};
const ROWS = ${JSON.stringify(TRAILED)};
const none = () => undefined;
function Home() {
  return (
    <Screen title="Long words">
      <Stack>
        <Text>{LONG}</Text>
        <Heading>{LONG}</Heading>
        <Row><Icon name="coffee" /><Text>{LONG}</Text></Row>
        <Row justify="between"><Text>Total</Text><Text>{LONG}</Text><Text>Wednesday</Text></Row>
        <Grid columns={2}><Card><Text>{LONG}</Text></Card><Card><Text>Tea</Text></Card></Grid>
        <List><ListItem title={LONG} subtitle={LONG} trailing="12" onPress={none} /></List>
        <List>{ROWS.map((row) => <ListItem key={row.title} title={row.title} subtitle={row.subtitle} trailing={row.trailing} icon={row.icon} onPress={row.opens ? none : undefined} />)}</List>
        <List><ListItem title="Bank" trailing={LONG} /></List>
        <Switch label={LONG} value={true} onChange={none} />
        <Stepper label={LONG} value={1} onChange={none} />
        <Slider label={LONG} value={1} onChange={none} />
        <TextInput label={LONG} value="" onChange={none} />
        <Stepper label="Internationalisation" value={12} onChange={none} />
      </Stack>
    </Screen>
  );
}
export default defineApp({ name: 'Long words', initial: 'Home', screens: { Home }, capabilities: [] });
`);
/** One of each control a tap acts on, in an app that fits the phone, and the same in a sheet over it. Every
 *  action counts under its control's name in `__hits`. */
const TAPS = await bundleSource(`import { defineApp, Screen, Stack, Button, Card, Text, List, ListItem, Switch, Checkbox, SegmentedControl, Slider, Stepper, TextInput, Modal, useState } from 'vc-sdk';
const hits: Record<string, number> = {};
Object.assign(globalThis, { __hits: hits });
const hit = (name: string) => () => { hits[name] = (hits[name] ?? 0) + 1; };
const none = () => undefined;
function Home() {
  const [open, setOpen] = useState(false);
  const [laps, setLaps] = useState(0);
  return (
    <Screen title="Taps">
      <Stack gap="sm">
        <Button label="Press" onPress={hit('button')} />
        <Card onPress={hit('card')}><Text>Card</Text></Card>
        <List><ListItem title="Row" onPress={hit('row')} /></List>
        <Switch label="Remind" value={false} onChange={hit('switch')} />
        <Checkbox label="Stretch" checked={false} onChange={hit('checkbox')} />
        <SegmentedControl options={['Easy', 'Fast']} value="Easy" onChange={hit('segment')} />
        <Slider label="Pace" value={50} onChange={hit('slider')} />
        <Stepper label="Laps" value={laps} onChange={(n) => { hit('stepper')(); setLaps(n); }} />
        <TextInput label="Note" value="words" onChange={none} />
        <Button label="Sheet" variant="secondary" onPress={() => setOpen(true)} />
      </Stack>
      <Modal visible={open} title="Add" onClose={hit('close')}><Text>Inside</Text><Button label="Save" onPress={hit('save')} /></Modal>
    </Screen>
  );
}
export default defineApp({ name: 'Taps', initial: 'Home', screens: { Home }, capabilities: [] });
`);
/** What a finger slides or holds, on a page that scrolls. Every change is in `__log`; `Locked` refuses its own, and
 *  `Slow` takes its own `__answerIn` ms later, as an app that saves first does (never, when that is null). */
const SLIDES = await bundleSource(`import { defineApp, Screen, Stack, Card, Switch, Stepper, Text, useState } from 'vc-sdk';
const log: [string, unknown][] = [];
function Home() {
  const [remind, setRemind] = useState(false);
  const [slow, setSlow] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [laps, setLaps] = useState(0);
  const [drawn, setDrawn] = useState(0);
  const answer = (b: boolean) => {
    const wait = (globalThis as { __answerIn?: number | null }).__answerIn;
    log.push(['slow', b]);
    if (typeof wait === 'number') setTimeout(() => setSlow(b), wait);
  };
  Object.assign(globalThis, { __log: log, __setRemind: setRemind, __setSlow: setSlow, __hideSlow: setHidden, __renew: () => setDrawn(drawn + 1) });
  return (
    <Screen title="Slides">
      <Stack>
        <Switch label="Remind" value={remind} onChange={(b) => { log.push(['remind', b]); setRemind(b); }} />
        <Switch label="Locked" value={false} onChange={(b) => { log.push(['locked', b]); }} />
        {hidden ? null : <Switch label="Slow" value={slow} onChange={answer} />}
        <Stepper label="Laps" value={laps} onChange={(n) => { log.push(['laps', n]); setLaps(n); }} />
        <Card onPress={() => { log.push(['fresh', drawn]); }}><Text key={drawn}>Fresh</Text></Card>
        {Array.from({ length: 30 }, (_, i) => <Text key={i}>Line {String(i)}</Text>)}
      </Stack>
    </Screen>
  );
}
export default defineApp({ name: 'Slides', initial: 'Home', screens: { Home }, capabilities: [] });
`);
/** Two sheets of a screen that can go from under them, and one on a screen pushed over it. */
const HELD_BY_SHEETS = await bundleSource(`import { defineApp, Screen, Modal, Text, nav, useState } from 'vc-sdk';
const none = () => undefined;
function Sheets({ one, two }: { one: boolean; two: boolean }) {
  return <><Modal visible={one} title="One" onClose={none}><Text>First</Text></Modal><Modal visible={two} title="Two" onClose={none}><Text>Second</Text></Modal></>;
}
function useSheets() {
  const [up, setUp] = useState({ one: false, two: false, there: true });
  Object.assign(globalThis, { __up: (next: object) => setUp({ ...up, ...next }), __nav: nav });
  return up.there ? <Sheets one={up.one} two={up.two} /> : null;
}
function Home() { return <Screen title="Home">{useSheets()}</Screen>; }
function Next() { return <Screen title="Next">{useSheets()}</Screen>; }
export default defineApp({ name: 'Sheets', initial: 'Home', screens: { Home, Next }, capabilities: [] });
`);
const TIP_SPLITTER = await bundleSource(await readFile(join(ROOT, 'fixtures/tip-splitter.app.tsx'), 'utf8'));

const dir = await mkdtemp(join(tmpdir(), 'whim-motion-'));
const pageFile = join(dir, 'realm.html');
await writeFile(pageFile, buildOuterHtml({
  srcdoc: buildSrcdoc({ parts, channel: 'b' }), bundles: {}, initial: 'motion-check', channel: 'b',
  autostart: false, showDiagnostics: false,
}));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(ready, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await ready()) return true;
    await sleep(25);
  }
  return false;
}

/** Installed in the realm: find controls, run a trigger and report the animations it started. */
function installProbe() {
  const MOVING = new Set(['transform', 'translate', 'scale', 'rotate', 'width', 'height', 'left', 'top', 'strokeDashoffset', 'stroke-dashoffset', 'filter']);
  const IGNORED = new Set(['offset', 'computedOffset', 'easing', 'composite']);
  const violations = [];
  document.addEventListener('securitypolicyviolation', (e) => violations.push(`${e.violatedDirective} ${e.blockedURI}`));
  const describe = (a) => {
    const props = new Set();
    for (const frame of a.effect?.getKeyframes?.() ?? []) for (const k of Object.keys(frame)) if (!IGNORED.has(k)) props.add(k);
    if (a.transitionProperty) props.add(a.transitionProperty);
    const target = a.effect?.target;
    return {
      props: [...props],
      moving: [...props].some((p) => MOVING.has(p)),
      easing: a.effect?.getTiming?.().easing ?? '',
      text: target ? (target.textContent || '').trim().slice(0, 30) : '',
      inOffList: Boolean(target?.closest?.('[data-list-motion="off"]')),
    };
  };
  const button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
  window.__probe = {
    violations,
    sheets: () => document.styleSheets.length,
    scripts: () => document.scripts.length,
    find: {
      button,
      label: (label) => document.querySelector(`[aria-label="${label}"]`),
      role: (role, text) => [...document.querySelectorAll(`[role="${role}"]`)].find((el) => text === undefined || el.textContent.trim() === text),
      text: (text) => document.body.textContent.includes(text),
    },
    /** Run `trigger()` and describe the animations that exist once React has committed what it
     *  caused (a discrete event's update commits in a microtask) and not before it. */
    async started(trigger) {
      const before = new Set(document.getAnimations());
      trigger();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return document.getAnimations().filter((a) => !before.has(a)).map(describe);
    },
    mark() {
      window.__probe.before = new Set(document.getAnimations());
    },
    sinceMark() {
      return document.getAnimations().filter((a) => !window.__probe.before.has(a)).map(describe);
    },
    /** The `translate` an element is drawn with two frames after `trigger()`. */
    async drift(trigger, element) {
      trigger();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await new Promise((resolve) => setTimeout(resolve, 40));
      return getComputedStyle(element()).translate;
    },
    idle: () => document.getAnimations().every((a) => a.playState !== 'running'),
  };
}

function rgb(value) {
  const m = /rgba?\(([^)]*)\)/.exec(value);
  if (!m) throw new Error(`not an rgb colour: ${value}`);
  return m[1].split(',').slice(0, 3).map((n) => Number.parseFloat(n));
}
function luminance([r, g, b]) {
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
function contrast(a, b) {
  const [x, y] = [luminance(rgb(a)), luminance(rgb(b))].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

const failures = [];
function check(name, ok, detail) {
  const why = ok ? '' : ` — ${detail}`;
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${why}`);
  if (!ok) failures.push(name);
}

async function openRealm(browser, theme, { app = APP, ready = 'Press me', viewport = { width: 420, height: 2400 }, touch = false, height, prepare } = {}) {
  const page = await browser.newPage({ viewport, ...(touch ? { hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : {}) });
  if (prepare) await page.addInitScript(prepare);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e?.message || e)));
  // The outer page relays every realm frame to RN; keep them, to know when the runtime's own
  // containment probes (which try eval and data: scripts on purpose) have finished.
  await page.addInitScript(() => {
    if (window.top !== window) return;
    const frames = [];
    Object.defineProperty(window, '__relayed', { value: frames });
    window.ReactNativeWebView = { postMessage: (s) => frames.push(JSON.parse(s)) };
  });
  await page.goto(pathToFileURL(pageFile).href, { waitUntil: 'load', timeout: 20000 });
  if (height !== undefined) await page.addStyleTag({ content: `#app{bottom:auto!important;height:${height}px}` });
  await page.evaluate(({ src, th }) => globalThis.__whimControl.reinject({
    reset: true, bundle: 'motion-check', bundleSource: src, generation: 2, theme: th,
  }), { src: app, th: theme });
  const realm = () => page.frames().find((f) => f !== page.mainFrame());
  await until(async () => (await realm()?.evaluate((text) => document.body.textContent.includes(text), ready).catch(() => false)) === true);
  const probed = await until(() => page.evaluate(() => window.__relayed.some((f) => f.kind === 'probes')));
  if (!probed) throw new Error('the realm never reported its containment probes');
  // The probes' own CSP reports are queued as tasks after their verdict: let them land first.
  await sleep(300);
  await realm().evaluate(installProbe);
  return { page, realm: realm(), errors };
}

/** WebKit alone tells the page that the runtime's own probes were kept from the page around them. */
function realErrors(errors) {
  return errors.filter((e) => !e.startsWith('Blocked a frame'));
}

async function settle(realm) {
  await until(() => realm.evaluate(() => window.__probe.idle()), 3000);
  await sleep(50);
}

/** The off tracks hold 3:1 against surface (task 6.0) */
async function offTracks({ tag, realm, theme }) {
  // ── The off tracks hold 3:1 against surface (task 6.0) ──────────────────────
  const tracks = await realm.evaluate((platform) => {
    const surface = getComputedStyle(document.querySelector('[role="switch"]').closest('div[style*="border-radius: 20px"]')).backgroundColor;
    const track = document.querySelector('[role="switch"]').lastElementChild;
    const style = getComputedStyle(track);
    const switchEdge = platform === 'android' ? style.borderTopColor : style.backgroundColor;
    const slider = getComputedStyle(document.querySelector('[role="slider"]').firstElementChild).backgroundColor;
    return { surface, switchEdge, slider };
  }, theme.platform);
  const switchRatio = contrast(tracks.switchEdge, tracks.surface);
  const sliderRatio = contrast(tracks.slider, tracks.surface);
  check(`${tag} the off Switch track holds 3:1 on surface (${switchRatio.toFixed(2)})`, switchRatio >= 3, JSON.stringify(tracks));
  check(`${tag} the empty Slider track holds 3:1 on surface (${sliderRatio.toFixed(2)})`, sliderRatio >= 3, JSON.stringify(tracks));
}

/** M1 press */
async function pressMoment({ tag, reduced, realm, pair }) {
  // ── M1 press ────────────────────────────────────────────────────────────────
  const press = await realm.evaluate(() => window.__probe.started(() => {
    const b = window.__probe.find.button('Press me');
    const r = b.getBoundingClientRect();
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: r.left + 5, clientY: r.top + 5, pointerId: 7 }));
  }));
  pair('press', press, { fade: true });
  check(`${tag} press: ${reduced ? 'dims to 0.7' : 'scales'}`, press.some((a) => a.props.includes(reduced ? 'opacity' : 'transform')), JSON.stringify(press));
  await realm.evaluate(() => window.__probe.find.button('Press me').dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7 })));
  await settle(realm);
}

/** M15 selection: checkbox stroke, stepper digits (WAAPI); colour fades stay */
async function selection({ tag, reduced, realm, pair }) {
  // ── M15 selection: checkbox stroke, stepper digits (WAAPI); colour fades stay ─
  const checkbox = await realm.evaluate(() => window.__probe.started(() => window.__probe.find.role('checkbox').click()));
  pair('checkbox', checkbox, { fade: true });
  if (!reduced) check(`${tag} checkbox: the check's stroke draws`, checkbox.some((a) => a.props.some((p) => /dashoffset/i.test(p))), JSON.stringify(checkbox));
  await settle(realm);
  const stepper = await realm.evaluate(() => window.__probe.started(() => window.__probe.find.label('Increase').click()));
  pair('stepper digits', stepper);
  await settle(realm);
}

/** M15 selection on the rAF spring: the element is drawn off its place, then springs */
async function springs({ tag, reduced, page, realm }) {
  // ── M15 selection on the rAF spring: the element is drawn off its place, then springs ─
  const drifts = {};
  drifts.switch = await realm.evaluate(() => window.__probe.drift(
    () => window.__probe.find.role('switch').click(),
    () => window.__probe.find.role('switch').lastElementChild.firstElementChild,
  ));
  drifts.segment = await realm.evaluate(() => window.__probe.drift(
    () => window.__probe.find.role('radio', 'Fast').click(),
    () => window.__probe.find.role('radiogroup').children[1],
  ));
  const box = await realm.locator('[role="slider"]').boundingBox();
  await realm.evaluate(() => window.__probe.mark());
  await page.mouse.move(box.x + box.width - 20, box.y + box.height / 2);
  await page.mouse.down();
  drifts.slider = await realm.evaluate(() => window.__probe.drift(() => undefined, () => document.querySelector('[role="slider"]').firstElementChild.lastElementChild));
  await page.mouse.up();
  for (const [name, translate] of Object.entries(drifts)) {
    const off = translate !== 'none' && translate !== '' && Number.parseFloat(translate) !== 0;
    check(`${tag} ${name}: ${reduced ? 'is at its place at once' : 'springs from where it was'} (translate ${translate})`, reduced ? !off : off, translate);
  }
  await sleep(600);
  await settle(realm);
}

/** M24 progress */
async function progressMoment({ realm, pair }) {
  // ── M24 progress ────────────────────────────────────────────────────────────
  const progress = await realm.evaluate(() => window.__probe.started(() => window.__probe.find.button('Progress').click()));
  pair('progress', progress);
  await settle(realm);
}

/** M24 keyed list: enter, leave, gap; an index-keyed list stays still */
async function keyedList({ tag, reduced, page, realm, pair }) {
  // ── M24 keyed list: enter, leave, gap; an index-keyed list stays still ───────
  const add = await realm.evaluate(() => window.__probe.started(() => window.__probe.find.button('Add').click()));
  pair('list enter', add, { fade: true });
  check(`${tag} list enter: only the new row`, add.length > 0 && add.every((a) => a.text.includes('Delta')), JSON.stringify(add));
  await settle(realm);
  await realm.evaluate(() => window.__probe.mark());
  const leave = await realm.evaluate(() => window.__probe.started(() => window.__probe.find.button('Remove B').click()));
  check(`${tag} list leave: only the removed row fades out`, leave.length > 0 && leave.every((a) => a.text.includes('Beta') && a.props.includes('opacity') && !a.moving), JSON.stringify(leave));
  await until(() => realm.evaluate(() => !window.__probe.find.text('Beta')), 2000);
  const gap = (await realm.evaluate(() => window.__probe.sinceMark())).filter((a) => !a.text.includes('Beta') && !a.props.includes('transitionProperty'));
  const gapMoves = gap.filter((a) => a.props.includes('translate'));
  if (reduced) check(`${tag} list gap: closes at once`, gapMoves.length === 0, JSON.stringify(gap));
  else check(`${tag} list gap: the rows below close it, from where they were`, gapMoves.length > 0 && gapMoves.every((a) => /Gamma|Delta/.test(a.text)), JSON.stringify(gap));
  check(`${tag} list leave: the row is gone afterwards`, !(await realm.evaluate(() => window.__probe.find.text('Beta'))), 'Beta still on the page');
  await settle(realm);
  const plain = await realm.evaluate(() => window.__probe.started(() => window.__probe.find.button('Add plain').click()));
  check(`${tag} index-keyed list: no motion at all`, plain.every((a) => !a.inOffList), JSON.stringify(plain));
  await settle(realm);
}

/** M14 toast */
async function toastMoment({ realm, pair }) {
  // ── M14 toast ───────────────────────────────────────────────────────────────
  const toast = await realm.evaluate(() => window.__probe.started(() => window.__probe.find.button('Toast').click()));
  pair('toast', toast, { fade: true });
  await settle(realm);
}

/** M11 sheet: present and dismiss */
async function sheet({ tag, realm, pair }) {
  // ── M11 sheet: present and dismiss ──────────────────────────────────────────
  const present = await realm.evaluate(() => window.__probe.started(() => window.__probe.find.button('Open sheet').click()));
  pair('sheet present', present, { fade: true });
  await settle(realm);
  // Asked in one go: the exit is short, and a busy machine can take longer than that to ask again.
  const { dismiss, drawn } = await realm.evaluate(async () => ({
    dismiss: await window.__probe.started(() => window.__probe.find.label('Close').click()),
    drawn: Boolean(document.querySelector('[role="dialog"]')),
  }));
  pair('sheet dismiss', dismiss, { fade: true });
  check(`${tag} sheet dismiss: drawn until it is gone`, drawn, 'unmounted at once');
  await until(() => realm.evaluate(() => !document.querySelector('[role="dialog"]')), 2000);
  check(`${tag} sheet dismiss: then gone`, await realm.evaluate(() => !document.querySelector('[role="dialog"]')), 'still mounted');
  // An app that clears what the sheet shows as it closes it: the sheet leaves with it still there.
  await realm.evaluate(() => window.__probe.find.button('Pick').click());
  await settle(realm);
  const leaving = await realm.evaluate(async () => {
    window.__probe.find.label('Close').click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return document.querySelector('[role="dialog"]')?.textContent ?? 'unmounted';
  });
  check(`${tag} sheet dismiss: leaves with what it showed, though the app has cleared it`, /Alpha.*About Alpha/.test(leaving), leaving);
  await settle(realm);
}

/** M11 sheet drag: 1:1 after the slop, back when it won't reach, away on a fling */
async function sheetDrag({ tag, page, realm }) {
  // ── M11 sheet drag: 1:1 after the slop, back when it won't reach, away on a fling ─
  await realm.evaluate(() => window.__probe.find.button('Open sheet').click());
  await settle(realm);
  const grab = await realm.locator('[role="dialog"] h2').boundingBox();
  const sheetY = () => realm.evaluate(() => new DOMMatrix(getComputedStyle(document.querySelector('[role="dialog"]')).transform).m42);
  await page.mouse.move(grab.x + 10, grab.y + 5);
  await page.mouse.down();
  await page.mouse.move(grab.x + 10, grab.y + 45, { steps: 8 });
  const held = await sheetY();
  check(`${tag} sheet drag: follows the finger 1:1 after the slop (${held.toFixed(1)} px for 40)`, Math.abs(held - 30) < 2, String(held));
  await sleep(250);
  await page.mouse.up();
  await sleep(700);
  check(`${tag} sheet drag: a slow short drag puts it back`, await realm.evaluate(() => Boolean(document.querySelector('[role="dialog"]'))) && Math.abs(await sheetY()) < 0.5, String(await sheetY()));
  await page.mouse.move(grab.x + 10, grab.y + 5);
  await page.mouse.down();
  for (let i = 1; i <= 4; i++) await page.mouse.move(grab.x + 10, grab.y + 5 + i * 20);
  await page.mouse.up();
  await until(() => realm.evaluate(() => !document.querySelector('[role="dialog"]')), 2000);
  check(`${tag} sheet drag: a fling dismisses it through onClose`, await realm.evaluate(() => !document.querySelector('[role="dialog"]')), 'still open');
}

/** M24 push and pop */
async function pushPop({ tag, realm, pair }) {
  // ── M24 push and pop ────────────────────────────────────────────────────────
  const push = await realm.evaluate(() => window.__probe.started(() => window.__probe.find.button('Push').click()));
  pair('push', push, { fade: true });
  check(`${tag} push: both screens are drawn while it moves`, await realm.evaluate(() => window.__probe.find.text('Pushed') && window.__probe.find.text('Press me')), 'one screen only');
  await until(() => realm.evaluate(() => !window.__probe.find.text('Press me')), 2000);
  check(`${tag} push: the covered screen goes when it ends`, !(await realm.evaluate(() => window.__probe.find.text('Press me'))), 'still mounted');
  const pop = await realm.evaluate(() => window.__probe.started(() => window.__probe.find.label('Back').click()));
  pair('pop', pop, { fade: true });
  await until(() => realm.evaluate(() => !window.__probe.find.text('Pushed')), 2000);
  check(`${tag} pop: back on the first screen`, await realm.evaluate(() => window.__probe.find.text('Press me') && !window.__probe.find.text('Pushed')), 'wrong screen');
}

const TIPS = { name: 'Tip Splitter', app: TIP_SPLITTER, ready: 'Per person', labels: ['10%', '15%', '20%', '25%'], value: '20%' };
const PARTS = { name: 'long labels', app: DAY_PARTS, ready: 'Day part', labels: ['Morning', 'Afternoon', 'Evening'], value: 'Evening' };

/** An app's segmented control on a 360-wide Android phone at `fontScale` (issues #200, #208;
 *  system.md §6): every label inside its own segment, no segment over another, and each one a full
 *  target that selects with a real tap and moves the thumb to it on the spring. The options share one
 *  line below 135% text and take a line each from there. */
async function segmentsAtScale(browser, fontScale, { name, app, ready, labels, value }) {
  const tag = `android/light/${Math.round(fontScale * 100)}% segmented control (${name}):`;
  const theme = { platform: 'android', scheme: 'light', reduceMotion: false, tint: 'purple', fontScale, increaseContrast: false };
  const { page, realm, errors } = await openRealm(browser, theme, { app, ready, viewport: { width: 360, height: 1600 } });
  const layout = () => realm.evaluate(() => {
    const edges = (r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    const group = document.querySelector('[role="radiogroup"]');
    const segments = [...group.querySelectorAll('[role="radio"]')].map((radio) => {
      const range = document.createRange();
      range.selectNodeContents(radio);
      return { label: radio.textContent, checked: radio.getAttribute('aria-checked') === 'true', box: edges(radio.getBoundingClientRect()), text: edges(range.getBoundingClientRect()) };
    });
    return { segments, group: edges(group.getBoundingClientRect()), thumb: edges(group.children[1].getBoundingClientRect()) };
  });
  const within = (inner, outer) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5 && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;
  const overlap = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;

  const before = await layout();
  const { segments } = before;
  check(`${tag} one radio per option, the app's value checked`, JSON.stringify(segments.map((s) => s.label)) === JSON.stringify(labels) && segments.filter((s) => s.checked).map((s) => s.label).join() === value, JSON.stringify(segments));
  const spilled = segments.filter((s) => !within(s.text, s.box));
  check(`${tag} every label is drawn inside its own segment`, spilled.length === 0, JSON.stringify(spilled));
  const outside = segments.filter((s) => !within(s.box, before.group) || s.box.right > 360);
  check(`${tag} every segment is inside the control and on screen`, outside.length === 0, JSON.stringify({ group: before.group, outside }));
  const crossed = segments.flatMap((a, i) => segments.slice(i + 1).filter((b) => overlap(a.box, b.box)).map((b) => `${a.label}/${b.label}`));
  check(`${tag} no segment lies over another`, crossed.length === 0, crossed.join(', '));
  const small = segments.filter((s) => s.box.bottom - s.box.top < 48 || s.box.right - s.box.left < 48);
  check(`${tag} every segment is a 48 target`, small.length === 0, JSON.stringify(small));
  const stacked = fontScale >= 1.35;
  if (stacked) {
    const lines = segments.every((s, i) => s.box.left === segments[0].box.left && (i === 0 || s.box.top >= segments[i - 1].box.bottom - 0.5));
    check(`${tag} the options take a line each, in order`, lines, JSON.stringify(segments));
  } else check(`${tag} the options share one line`, segments.every((s) => s.box.top === segments[0].box.top), JSON.stringify(segments));
  const [first] = labels;
  check(`${tag} the thumb starts under the checked option`, within(before.thumb, segments.find((s) => s.checked).box), JSON.stringify(before.thumb));

  await realm.getByRole('radio', { name: first }).click();
  const translate = await realm.evaluate(() => getComputedStyle(document.querySelector('[role="radiogroup"]').children[1]).translate);
  // It comes from the last option, so its offset is along the control's own axis and only there.
  const offsets = [0, 1].map((i) => Number.parseFloat(translate.split(' ')[i] ?? '0'));
  check(`${tag} a tap springs the thumb from where it was (translate ${translate})`, /\d/.test(translate) && offsets[stacked ? 1 : 0] > 0 && offsets[stacked ? 0 : 1] === 0, translate);
  await sleep(600);
  await settle(realm);
  const after = await layout();
  const picked = after.segments.find((s) => s.label === first);
  check(`${tag} the tapped option is the checked one`, after.segments.filter((s) => s.checked).map((s) => s.label).join() === first, JSON.stringify(after.segments));
  check(`${tag} and the thumb rests under it`, within(after.thumb, picked.box), JSON.stringify({ thumb: after.thumb, picked }));
  check(`${tag} no page error`, errors.length === 0, errors.join('; '));
  await page.close();
}

/** Buttons paired in a Row or a Grid sit side by side below 135% text and one above the other from
 *  there, each across the whole layout; a Grid of anything else keeps its columns (issue #250). */
async function buttonPairsAtScale(browser, fontScale) {
  const tag = `android/light/${Math.round(fontScale * 100)}% paired buttons:`;
  const theme = { platform: 'android', scheme: 'light', reduceMotion: false, tint: 'purple', fontScale, increaseContrast: false };
  const { page, realm, errors } = await openRealm(browser, theme, { app: BUTTON_PAIRS, ready: 'Pairs', viewport: { width: 360, height: 1200 } });
  const boxes = await realm.evaluate(() => {
    const box = (el) => {
      const r = el.getBoundingClientRect();
      const p = el.parentElement.getBoundingClientRect();
      return { left: r.left, top: r.top, bottom: r.bottom, whole: Math.abs(r.width - p.width) < 1 };
    };
    const named = Object.fromEntries([...document.querySelectorAll('button')].map((b) => [b.textContent.trim(), box(b)]));
    for (const span of document.querySelectorAll('span')) if (/card$/.test(span.textContent)) named[span.textContent] = box(span.parentElement);
    return named;
  });
  for (const [a, b] of [['Edit', 'Share'], ['Add a walk', 'Remove last'], ['Good', 'Easy']]) {
    const [one, two] = [boxes[a], boxes[b]];
    if (fontScale >= 1.35) check(`${tag} ${a} is above ${b}, each a whole line`, one.whole && two.whole && two.top >= one.bottom, JSON.stringify({ one, two }));
    else check(`${tag} ${a} is beside ${b}`, one.top === two.top && one.left < two.left, JSON.stringify({ one, two }));
  }
  const [left, right] = [boxes['Left card'], boxes['Right card']];
  check(`${tag} a Grid of cards keeps its columns`, left.top === right.top && left.left < right.left, JSON.stringify({ left, right }));
  check(`${tag} no page error`, errors.length === 0, errors.join('; '));
  await page.close();
}

/** A bar chart's category labels as drawn (issue #251; system.md §7.2): whole words, on two lines at
 *  most, clear of each other, and every n-th one when they don't all fit. `shown` is, per chart, the
 *  positions expected on screen. */
async function chartLabelsAtScale(browser, { fontScale, width, shown, resizedFrom = width }) {
  const tag = `ios/light/${Math.round(fontScale * 100)}% ${width} px chart labels:`;
  const theme = { platform: 'ios', scheme: 'light', reduceMotion: false, tint: 'purple', fontScale, increaseContrast: false };
  const { page, realm, errors } = await openRealm(browser, theme, { app: LABELLED_CHARTS, ready: 'Charts', viewport: { width: resizedFrom, height: 1200 } });
  if (resizedFrom !== width) {
    await page.setViewportSize({ width, height: 1200 });
    await sleep(200);
  }
  /** Each label's words: where their glyphs are, how many lines they take, and whether all of it shows. */
  const drawn = await realm.evaluate((charts) => {
    const read = (label) => {
      const el = [...document.querySelectorAll('div, span')].find((e) => e.textContent === label);
      const words = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        for (const m of walker.currentNode.data.matchAll(/\S+/g)) {
          const range = document.createRange();
          range.setStart(walker.currentNode, m.index);
          range.setEnd(walker.currentNode, m.index + m[0].length);
          words.push([...range.getClientRects()].map((r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom })));
        }
      }
      let visible = true;
      let clipped = false;
      const box = words.flat();
      for (let e = el; e && e.id !== 'whim-root'; e = e.parentElement) {
        const style = getComputedStyle(e);
        if (style.visibility === 'hidden' || style.opacity === '0') visible = false;
        const clip = e.getBoundingClientRect();
        if (style.overflowX !== 'visible' && box.some((r) => r.left < clip.left - 0.5 || r.right > clip.right + 0.5 || r.bottom > clip.bottom + 0.5)) clipped = true;
      }
      const xs = box.flatMap((r) => [r.left, r.right]);
      return { label, visible, clipped, broken: words.some((w) => w.length !== 1), lines: new Set(box.map((r) => Math.round(r.top))).size, left: Math.min(...xs), right: Math.max(...xs) };
    };
    return Object.fromEntries(Object.entries(charts).map(([name, labels]) => [name, labels.map(read)]));
  }, CHART_LABELS);
  for (const [name, labels] of Object.entries(drawn)) {
    const visible = labels.filter((l) => l.visible);
    check(`${tag} ${name}: labels ${shown[name].join(', ')} show`, labels.flatMap((l, i) => (l.visible ? [i] : [])).join() === shown[name].join(), JSON.stringify(visible.map((l) => l.label)));
    const cut = visible.filter((l) => l.clipped || l.broken || l.lines > 2 || l.left < 0 || l.right > width);
    check(`${tag} ${name}: every shown label is whole, on two lines at most`, cut.length === 0, JSON.stringify(cut));
    const touching = visible.filter((l, i) => i > 0 && l.left < visible[i - 1].right + 2);
    check(`${tag} ${name}: no two labels touch`, touching.length === 0, JSON.stringify(visible));
  }
  check(`${tag} no page error`, errors.length === 0, errors.join('; '));
  await page.close();
  return drawn;
}

const ORB_FOOTPRINT = 76;
/** Fixture, what it shows once up, and the text sizes at which its first screen is shorter than the phone. */
const FITTING = [
  ['water-counter', 'Water Counter', [1, 2]],
  ['style-gallery', 'Style Gallery', [1]],
  ['tip-splitter', 'Tip Splitter', [1]],
  ['reading-list', 'Reading List', [1, 2]],
  ['pour-over-timer', 'Pour', [1, 2]],
];

/** Whatever an app renders, scrolled to its end its last row is whole and clear of the orb, with no
 *  more room under it than its own container keeps (issue #327; sandbox-rendering). */
async function clearsTheOrb(browser, fontScale) {
  const theme = { platform: 'android', scheme: 'light', reduceMotion: false, tint: 'purple', fontScale, increaseContrast: false, chromeInsetBottom: ORB_FOOTPRINT };
  const viewport = { width: 360, height: 760 };
  for (const { name, home, gap } of LONG_LISTS) {
    const tag = `android/light/${Math.round(fontScale * 100)}% orb: ${name}`;
    const { page, realm, errors } = await openRealm(browser, theme, { app: await longList(home), ready: 'Book 14', viewport });
    await settle(realm);
    const row = await realm.evaluate(() => {
      const title = [...document.querySelectorAll('span')].find((e) => e.textContent === 'Book 14');
      let el = title;
      while (!el.textContent.includes('12 Dec') || getComputedStyle(el).paddingBottom === '0px') el = el.parentElement;
      document.scrollingElement.scrollTop = 1e6;
      let shownTo = Infinity;
      for (let e = el.parentElement; e; e = e.parentElement) {
        const { overflowY } = getComputedStyle(e);
        if (overflowY === 'auto' || overflowY === 'scroll') e.scrollTop = 1e6;
        if (overflowY !== 'visible') shownTo = Math.min(shownTo, e.getBoundingClientRect().bottom);
      }
      return { bottom: el.getBoundingClientRect().bottom, shownTo };
    });
    check(`${tag}: the last row is whole`, row.bottom <= row.shownTo + 0.5, JSON.stringify(row));
    const clear = viewport.height - ORB_FOOTPRINT - row.bottom;
    check(`${tag}: it ends ${gap} px above the orb's footprint (${clear.toFixed(1)})`, Math.abs(clear - gap) < 1.5, JSON.stringify(row));
    check(`${tag}: no page error`, errors.length === 0, errors.join('; '));
    await page.close();
  }
  const { page, realm } = await openRealm(browser, theme, { app: SHORT_SCREEN, ready: 'Books', viewport });
  const height = await realm.evaluate(() => document.scrollingElement.scrollHeight);
  check(`android/light/${Math.round(fontScale * 100)}% orb: a short Screen doesn't scroll`, height === viewport.height, String(height));
  await page.close();
}

/** One finger on the page, through the browser's own gesture recognition, so it picks what the drag
 *  scrolls as it does for a person: down at the first y, along the others, and up. Answers with where
 *  the app and the page around it were just before the finger lifted. */
async function drag(finger, page, realm, ...ys) {
  const touch = (type, y) => finger.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: 20, y }] });
  await touch('touchStart', ys[0]);
  for (let i = 1; i < ys.length; i++) {
    for (let step = 1; step <= 15; step++) {
      await touch('touchMove', ys[i - 1] + ((ys[i] - ys[i - 1]) * step) / 15);
      await sleep(8); // a finger's pace: sent all at once, the moves are merged and the first direction is lost
    }
  }
  await sleep(60);
  const at = {
    app: await realm.evaluate(() => Math.round(globalThis.scrollY)),
    sheet: await realm.evaluate(() => Math.round(document.querySelector('[role="dialog"]')?.lastElementChild.scrollTop ?? 0)),
    page: await page.evaluate(() => Math.round(globalThis.scrollY + globalThis.visualViewport.offsetTop)),
  };
  await touch('touchEnd');
  await sleep(60);
  return at;
}

const DRAG_THEME = { platform: 'android', scheme: 'light', reduceMotion: false, tint: 'purple', fontScale: 1, increaseContrast: false, chromeInsetBottom: ORB_FOOTPRINT };
const DRAG_PHONE = { width: 360, height: 760 };

/** A two-finger pinch; answers with the page's scale. Zoomed 2.5 times, the page shows 1/2.5 of itself,
 *  and a drag's points are in page px inside that part. */
async function zoom(finger, page, scaleFactor) {
  await finger.send('Input.synthesizePinchGesture', { x: 100, y: 200, scaleFactor, relativeSpeed: 1600, gestureSourceType: 'touch' });
  await sleep(150);
  return page.evaluate(() => globalThis.visualViewport.scale);
}

/** The same drag until there is surely nothing left to scroll that way. */
async function toEdge(finger, page, realm, from, to) {
  let at;
  for (let i = 0; i < 12; i++) at = await drag(finger, page, realm, from, to);
  return at;
}

const toTop = async (realm) => {
  await realm.evaluate(() => globalThis.scrollTo(0, 0));
  await sleep(100); // the compositor, which routes the touch, hears of it a frame later
};
const appEnd = (realm) => realm.evaluate(() => document.scrollingElement.scrollHeight - globalThis.innerHeight);

/** The rule on both elements the viewport may take it from: `html`, or, before Chromium 140, `body`.
 *  Read with the app's own styles on both, which must not undo it. One engine only ever shows half of a
 *  mistake here, so this is checked besides the drags. */
async function ruleOnBoth(realm, want) {
  const seen = await realm.evaluate(() => [document.documentElement, document.body].map((el) => {
    const own = el.style.cssText;
    el.style.overscrollBehavior = 'contain';
    const { overscrollBehaviorX, overscrollBehaviorY } = getComputedStyle(el);
    el.style.cssText = own;
    return `${overscrollBehaviorX} ${overscrollBehaviorY}`;
  }));
  check(`drag: overscroll-behavior is ${want} on html and on body alike, whatever the app sets`, seen.every((v) => v === `${want} ${want}`), JSON.stringify(seen));
}

/** A drag moves the app, whichever way it began, and never the page around it; a person who zoomed in
 *  still reaches every edge of it, since then the page takes over where the app ends (issue #342). */
async function dragsTheApp(browser) {
  const theme = DRAG_THEME;
  const app = await longList(LONG_LISTS[0].home);
  const { page, realm, errors } = await openRealm(browser, theme, { app, ready: 'Book 14', viewport: DRAG_PHONE, touch: true });
  const finger = await page.context().newCDPSession(page);
  const end = await appEnd(realm);

  await ruleOnBoth(realm, 'none');
  const turned = await drag(finger, page, realm, 300, 500, 200);
  check('drag: one that first goes down scrolls a tall app as soon as it turns back up, without lifting', turned.app > 250 && turned.page === 0, JSON.stringify(turned));
  await toTop(realm);
  const up = await drag(finger, page, realm, 500, 300);
  check('drag: a finger moving up scrolls it', up.app > 150 && up.page === 0, JSON.stringify(up));

  await toTop(realm);
  const scale = await zoom(finger, page, 2.5);
  check('zoom: a pinch zooms the page', scale > 2, String(scale));
  await ruleOnBoth(realm, 'auto');
  const hidden = await page.evaluate(() => Math.round(globalThis.innerHeight - globalThis.visualViewport.height));
  const bottom = await toEdge(finger, page, realm, 280, 20);
  check('zoom: dragging up reaches the end of the app and of the page around it', bottom.app >= end - 1 && Math.abs(bottom.page - hidden) <= 1, JSON.stringify({ bottom, end, hidden }));
  const start = await toEdge(finger, page, realm, 20, 280);
  check('zoom: dragging down reaches the top of both', start.app === 0 && start.page === 0, JSON.stringify(start));

  // An app put in the frame while the page is zoomed (a change in use) is told so too.
  await page.evaluate(({ src, th }) => globalThis.__whimControl.reinject({ reset: true, bundle: 'motion-check', bundleSource: src, generation: 3, theme: th }), { src: app, th: theme });
  const next = () => page.frames().find((f) => f !== page.mainFrame());
  await until(async () => (await next()?.evaluate(() => document.body.textContent.includes('Book 14')).catch(() => false)) === true);
  const replaced = await toEdge(finger, page, next(), 280, 20);
  check('zoom: an app opened while zoomed reaches the end of both too', replaced.app >= end - 1 && Math.abs(replaced.page - hidden) <= 1, JSON.stringify({ replaced, end, hidden }));

  await zoom(finger, page, 0.2);
  // Chromium 130 now and then leaves that pinch at 1.01 for good: the last of it is set.
  await finger.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
  await sleep(150);
  const out = await page.evaluate(() => globalThis.visualViewport.scale);
  await toTop(next());
  const again = await drag(finger, page, next(), 300, 500, 200);
  check('zoom: zoomed back out, a drag that turns scrolls the app again', out === 1 && again.app > 250 && again.page === 0, JSON.stringify({ out, again }));
  check('drag: no page error', errors.length === 0, errors.join('; '));
  await page.close();
}

/** An open sheet keeps its drags from the app under it, and zoomed in, like the app's own page, it lets
 *  the page around it take over at its edges. */
async function dragsTheSheet(browser) {
  for (const [under, markup] of [['an app that fits', ''], ['a tall app', '<Rows />']]) {
    const { page, realm } = await openRealm(browser, DRAG_THEME, { app: await sheetOver(markup), ready: 'Book 14', viewport: DRAG_PHONE, touch: true });
    const finger = await page.context().newCDPSession(page);
    await settle(realm);
    const end = await realm.evaluate(() => { const el = document.querySelector('[role="dialog"]').lastElementChild; return el.scrollHeight - el.clientHeight; });
    const kept = await toEdge(finger, page, realm, 600, 200);
    check(`sheet over ${under}: dragged past its end, it moves nothing else`, kept.sheet >= end - 1 && kept.app === 0 && kept.page === 0, JSON.stringify({ kept, end }));
    await zoom(finger, page, 2.5);
    const hidden = await page.evaluate(() => Math.round(globalThis.innerHeight - globalThis.visualViewport.height));
    const bottom = await toEdge(finger, page, realm, 280, 20);
    check(`sheet over ${under}: zoomed, dragging up reaches the end of the page`, bottom.sheet >= end - 1 && Math.abs(bottom.page - hidden) <= 1, JSON.stringify({ bottom, end, hidden }));
    await page.close();
  }
}

/** `TWO_SHEETS` scrolled some way by a finger: where the app is then, and what the checks below ask of it. */
async function overAScrolledApp(browser) {
  const { page, realm, errors } = await openRealm(browser, DRAG_THEME, { app: TWO_SHEETS, ready: 'Book 24', viewport: DRAG_PHONE, touch: true });
  const finger = await page.context().newCDPSession(page);
  await settle(realm);
  await drag(finger, page, realm, 500, 300);
  const scrolled = () => realm.evaluate(() => Math.round(globalThis.scrollY));
  let was;
  // Until what the lift left of the scroll has run out.
  await until(async () => { was = await scrolled(); await sleep(250); return was === await scrolled(); });
  check('sheet hold: the app is scrolled some way before the sheet opens', was > 100 && was < await appEnd(realm) - 100, String(was));
  const sheetTop = () => realm.evaluate(() => Math.round(document.querySelector('[role="dialog"]')?.getBoundingClientRect().top ?? -1));
  /** Opens the short sheet from a row, or swaps it for the tall one; answers with the sheet's top. */
  const open = async (size) => {
    await realm.evaluate((words) => [...document.querySelectorAll('*')].filter((el) => el.textContent === words).pop().click(), size === 'tall' ? 'More' : 'Book 7');
    await sleep(100);
    await settle(realm);
    return sheetTop();
  };
  return { page, realm, errors, finger, was, scrolled, sheetTop, open };
}

/** An open sheet, short or tall, holds the app under it where it was: no drag on its scrim or its body
 *  moves it. The sheet itself still scrolls, brings a focused field into view and is dragged away, and
 *  then the app scrolls on from there. */
async function holdsTheAppUnderTheSheet(browser) {
  const { page, realm, errors, finger, was, scrolled, sheetTop, open } = await overAScrolledApp(browser);
  for (const size of ['short', 'tall']) {
    const top = await open(size);
    const body = top + 90;
    const drags = {
      'up on the scrim': [top - 15, 0],
      'down on the scrim': [10, 400],
      'down on the body': [body, 750],
      'up on the body': [740, body],
      'down and up on the body': [body + 40, body + 120, 20],
    };
    const moved = {};
    for (const [way, ys] of Object.entries(drags)) {
      const at = await drag(finger, page, realm, ...ys);
      if (at.app !== was || at.page !== 0 || await sheetTop() !== top) moved[way] = at;
    }
    check(`${size} sheet hold: no drag on it or its scrim moves the app, the page or the sheet`, Object.keys(moved).length === 0, JSON.stringify({ was, moved }));
  }

  const field = await realm.evaluate(async () => {
    const input = document.querySelector('[role="dialog"] input');
    input.closest('[role="dialog"]').lastElementChild.scrollTop = 0;
    const before = input.getBoundingClientRect().bottom;
    input.focus();
    await new Promise((done) => setTimeout(done, 400));
    const { top, bottom } = input.getBoundingClientRect();
    return { before, top, bottom, window: globalThis.innerHeight, app: Math.round(globalThis.scrollY) };
  });
  check('tall sheet hold: a field at its end, focused, scrolls into view in it, and the app stays',
    field.before > field.window && field.top > 0 && field.bottom <= field.window && field.app === was, JSON.stringify({ was, field }));

  const from = await sheetTop() + 20;
  await drag(finger, page, realm, from, from + 450);
  const gone = await until(() => realm.evaluate(() => document.querySelector('[role="dialog"]') === null), 3000);
  const left = await scrolled();
  check('sheet hold: dragged away by its top, it leaves the app where it was', gone && left === was, JSON.stringify({ gone, was, left }));
  await sleep(100); // the compositor hears of it a frame later
  const on = await drag(finger, page, realm, 500, 300);
  check('sheet hold: and the app scrolls again', on.app > was + 150 && on.page === 0, JSON.stringify({ was, on }));
  check('sheet hold: no page error', errors.length === 0, errors.join('; '));
  await page.close();
}

/** Zoomed in, the same drags pan the page to its edges, and the app under the sheet still stays. */
async function pansAroundTheHeldApp(browser) {
  const { page, realm, finger, was, open } = await overAScrolledApp(browser);
  const scale = await zoom(finger, page, 2.5);
  const hidden = await page.evaluate(() => Math.round(globalThis.innerHeight - globalThis.visualViewport.height));
  for (const size of ['short', 'tall']) {
    const top = await open(size);
    /** Drags by `by` until nothing is left to pan that way, never from the sheet's top, which drags the sheet. */
    const panned = async (by, spots) => {
      let at;
      for (let i = 0; i < 12; i++) {
        const above = await page.evaluate(() => globalThis.visualViewport.offsetTop);
        const y = spots.find((spot) => above + spot < top || above + spot > top + 70);
        at = await drag(finger, page, realm, y, y + by);
      }
      return at;
    };
    const low = await panned(-180, [280, 200]);
    const high = await panned(180, [20, 100]);
    check(`${size} sheet hold: zoomed, the drags pan the page to its end and back to its top, and the app stays`,
      scale > 2 && Math.abs(low.page - hidden) <= 1 && high.page === 0 && low.app === was && high.app === was, JSON.stringify({ scale, was, hidden, low, high }));
  }
  await page.close();
}

/** A finger drags a sheet from anywhere on its top strip: the grabber itself, beside it, and the title. */
async function dragsTheSheetByItsTop(browser) {
  const theme = { platform: 'android', scheme: 'light', reduceMotion: false, tint: 'purple', fontScale: 1, increaseContrast: false };
  const { page, realm, errors } = await openRealm(browser, theme, { app: SHEET, ready: 'Inside', viewport: { width: 360, height: 760 }, touch: true });
  const finger = await page.context().newCDPSession(page);
  await settle(realm);
  const place = () => realm.evaluate(() => {
    const at = document.querySelector('[role="dialog"]').getBoundingClientRect();
    return { left: at.left, top: at.top, width: at.width, height: at.height };
  });
  const rest = await place();
  const middle = rest.left + rest.width / 2;
  const spots = { 'the grabber': [middle, 8], 'the grabber’s end': [middle + 16, 9], 'above the grabber': [middle, 2], 'beside the grabber': [middle - 60, 8], 'under the grabber': [middle, 16], 'the title': [rest.left + 40, 30] };
  for (const [name, [x, down]] of Object.entries(spots)) {
    const y = rest.top + down;
    const touch = (type, by) => finger.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: y + by }] });
    await touch('touchStart', 0);
    for (let by = 5; by <= 50; by += 5) {
      await touch('touchMove', by);
      await sleep(8);
    }
    await sleep(250); // at rest before it lifts, so the sheet goes back
    const moved = (await place()).top - rest.top;
    await touch('touchEnd');
    check(`sheet: a finger on ${name} drags it (${moved.toFixed(1)} px for 50, less the slop)`, moved > 30 && moved <= 45, String(moved));
    await sleep(700);
  }
  // Pulled above its place, and springing back past it, it is painted down to the bottom of the screen.
  const painted = await realm.evaluate(() => getComputedStyle(document.querySelector('[role="dialog"]')).backgroundColor);
  const under = () => realm.evaluate((paint) => {
    const dialog = document.querySelector('[role="dialog"]');
    const el = document.elementFromPoint(globalThis.innerWidth / 2, globalThis.innerHeight - 1);
    return { above: globalThis.innerHeight - dialog.getBoundingClientRect().bottom, paint: dialog.contains(el) && (el === dialog || getComputedStyle(el).backgroundColor === paint) };
  }, painted);
  const touchAt = (type, by) => finger.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: middle - 60, y: rest.top + 20 + by }] });
  await touchAt('touchStart', 0);
  for (let by = -10; by >= -200; by -= 10) await touchAt('touchMove', by);
  await sleep(50);
  const pulled = await under();
  check(`sheet: pulled up ${pulled.above.toFixed(0)} px, it is painted down to the bottom of the screen`, pulled.above > 30 && pulled.paint, JSON.stringify(pulled));
  await touchAt('touchEnd');
  await settle(realm);
  const reach = await page.evaluate(() => [document.scrollingElement.scrollHeight - globalThis.innerHeight]).then(async (outer) => outer.concat(await realm.evaluate(() => document.scrollingElement.scrollHeight - globalThis.innerHeight)));
  check('sheet: the paint under it adds nothing to scroll to', reach.every((more) => more <= 0), JSON.stringify(reach));
  check('sheet: dragged by its top, no page error', errors.length === 0, errors.join('; '));
  await page.close();
}

/** iOS's keyboard covers the page without resizing it, and the page is panned to what is under the
 *  keyboard. Chromium has no such keyboard; here the phone's window gets shorter while the app keeps its
 *  height, which leaves the page around it the same way to go. */
async function yieldsUnderTheKeyboard(browser) {
  const theme = { ...DRAG_THEME, platform: 'ios' };
  const KEYBOARD = 336;
  for (const [what, app] of [['a tall app', await longList(LONG_LISTS[0].home)], ['a sheet', await sheetOver('')]]) {
    // A fraction taller than the phone, as a page can be: that is no keyboard.
    const { page, realm } = await openRealm(browser, theme, { app, ready: 'Book 14', viewport: DRAG_PHONE, touch: true, height: DRAG_PHONE.height + 0.6 });
    const finger = await page.context().newCDPSession(page);
    await settle(realm);
    const keyboard = async (height) => {
      await page.setViewportSize({ ...DRAG_PHONE, height: DRAG_PHONE.height - height });
      await sleep(150);
    };
    await keyboard(KEYBOARD);
    const last = await toEdge(finger, page, realm, 400, 100);
    const below = await realm.evaluate(() => [...document.querySelectorAll('*')].filter((el) => el.textContent === 'Book 14').pop().getBoundingClientRect().bottom);
    const shown = { ...last, last: Math.round(below - last.page), window: DRAG_PHONE.height - KEYBOARD };
    check(`keyboard: dragging ${what} to its end brings its last row above the keyboard`, Math.abs(last.page - KEYBOARD) <= 1 && shown.last < shown.window, JSON.stringify(shown));
    await keyboard(0);
    if (what === 'a tall app') {
      await page.evaluate(() => globalThis.scrollTo(0, 0));
      await toTop(realm);
      const turned = await drag(finger, page, realm, 300, 500, 200);
      check('keyboard: once it is gone, a drag that turns scrolls the app again', turned.app > 250 && turned.page <= 1, JSON.stringify(turned));
    }
    await page.close();
  }
}

/** A `true` sent to a frame just before its app said hello arrives after the page stopped being pannable:
 *  the answer to hello always says which it is. */
async function helloTellsThePan(browser) {
  const { page, realm } = await openRealm(browser, DRAG_THEME, {
    app: await longList(LONG_LISTS[0].home), ready: 'Book 14', viewport: DRAG_PHONE, touch: true,
    prepare: () => {
      if (window.top !== window) return;
      window.addEventListener('message', (ev) => {
        if (String(ev.data).includes('"kind":"hello"')) ev.source.postMessage('{"__whimPan":true}', '*');
      });
    },
  });
  const finger = await page.context().newCDPSession(page);
  const turned = await drag(finger, page, realm, 300, 500, 200);
  check('drag: a stale "the page can be panned" from before hello does not last', turned.app > 250 && turned.page === 0, JSON.stringify(turned));
  await page.close();
}

/** What each control of `TAPS` is found by; the last two are in its sheet. */
const TAPPED = {
  button: '#whim-root button', card: '[data-tap="card"]', row: '[data-tap="row"]', switch: '[role="switch"]', checkbox: '[role="checkbox"]',
  segment: '[role="radio"]:not([aria-checked="true"])', save: '[role="dialog"] [data-tap="save"]', close: '[data-tap="scrim"]',
};

/** Installed in the realm of `TAPS`. Names its parts, and plays a touch as WebKit does where nothing scrolls:
 *  moves and all, then a click of its own after up to 45 px, unless the end of the touch was refused. */
function installTouches() {
  const text = (t) => [...document.querySelectorAll('button, span')].find((el) => el.textContent === t);
  const send = (el, type, props, init = { bubbles: true, cancelable: true }) => {
    const e = Object.assign(new Event(type, init), props);
    el.dispatchEvent(e);
    return e;
  };
  const point = (identifier, [clientX, clientY]) => ({ identifier, clientX, clientY });
  globalThis.__touches = {
    name() {
      text('Card').parentElement.dataset.tap = 'card';
      text('Row').closest('[style*="cursor"]').dataset.tap = 'row';
      const dialog = document.querySelector('[role="dialog"]');
      if (!dialog) return;
      text('Save').closest('button').dataset.tap = 'save';
      dialog.previousElementSibling.dataset.tap = 'scrim';
    },
    /** `path`: the px from where the finger landed at each move. Answers with the hits it made. */
    play(selector, path, { cancelled = false, second = false, whileDown = () => undefined } = {}) {
      const el = document.querySelector(selector);
      const r = el.getBoundingClientRect();
      const at = ([dx, dy]) => [r.left + Math.min(40, r.width / 2) + dx, r.top + Math.min(20, r.height / 2) + dy];
      const before = { ...globalThis.__hits };
      const still = point(9, [5, 5]);
      let now = point(1, at([0, 0]));
      const touches = () => (second ? [still, now] : [now]);
      if (second) send(document.body, 'touchstart', { touches: [still], changedTouches: [still] });
      send(el, 'pointerdown', { clientX: now.clientX, clientY: now.clientY, pointerId: 1, pointerType: 'touch' });
      send(el, 'touchstart', { touches: touches(), changedTouches: [now] });
      for (const step of path) {
        now = point(1, at(step));
        send(el, 'pointermove', { clientX: now.clientX, clientY: now.clientY, pointerId: 1, pointerType: 'touch' });
        send(el, 'touchmove', { touches: touches(), changedTouches: [now] }, { bubbles: true, cancelable: false });
      }
      const seen = whileDown(el);
      const far = Math.max(0, ...path.slice(-1).map(([x, y]) => Math.hypot(x, y)));
      send(el, cancelled ? 'pointercancel' : 'pointerup', { pointerId: 1, pointerType: 'touch' });
      const end = send(el, cancelled ? 'touchcancel' : 'touchend', { touches: second ? [still] : [], changedTouches: [now] });
      if (!cancelled && !end.defaultPrevented && far <= 45) send(el, 'click', { detail: 1 });
      if (second) send(document.body, 'touchend', { touches: [], changedTouches: [still] });
      const hits = Object.keys(globalThis.__hits).filter((k) => globalThis.__hits[k] !== before[k]);
      return { hits: hits.join(), seen };
    },
    /** The same on `el`, which a render takes out of the page once the finger is down; the click is on `control`. */
    async playOnGone(el, control, path) {
      let now = point(1, [60, 60]);
      send(el, 'touchstart', { touches: [now], changedTouches: [now] });
      globalThis.__renew();
      await new Promise((resolve) => setTimeout(resolve, 50));
      for (const [dx, dy] of path) {
        now = point(1, [60 + dx, 60 + dy]);
        send(el, 'touchmove', { touches: [now], changedTouches: [now] }, { bubbles: true, cancelable: false });
      }
      if (!send(el, 'touchend', { touches: [], changedTouches: [now] }).defaultPrevented) send(control, 'click', { detail: 1 });
      return !el.isConnected;
    },
  };
}

/** A finger that moved more than 10 px dragged and didn't tap (system.md §4.3 rule 5), whatever it was on.
 *  Chromium drops such a tap itself and desktop WebKit makes no click of a touch that moved, so iOS's sequence is
 *  played in the page, on either engine. */
async function dragsDontTap(browser, engine) {
  const tag = `drag or tap (${engine}):`;
  const { page, realm, errors } = await openRealm(browser, { ...DRAG_THEME, platform: 'ios' }, { app: TAPS, ready: 'Sheet', viewport: DRAG_PHONE, touch: true });
  await realm.evaluate(installTouches);
  const play = (name, path, how) => realm.evaluate(([selector, p, h]) => globalThis.__touches.play(selector, p, h), [TAPPED[name], path, how]);
  const ways = { down: [0, 1], up: [0, -1], sideways: [1, 0], across: [Math.SQRT1_2, Math.SQRT1_2] };
  const each = async (names) => {
    await realm.evaluate(() => globalThis.__touches.name());
    for (const name of names) {
      const wrong = [];
      for (const [way, [x, y]] of Object.entries(ways)) {
        for (const far of [0, 5, 8, 12, 15, 30, 44]) {
          const { hits } = await play(name, [[(x * far) / 2, (y * far) / 2], [x * far, y * far]]);
          if (hits !== (far > 10 ? '' : name)) wrong.push(`${far} ${way}: ${hits || 'nothing'}`);
        }
      }
      check(`${tag} on the ${name}, up to 8 px is a tap and from 12 px is not, any way`, wrong.length === 0, wrong.join('; '));
    }
  };
  await each(['button', 'card', 'row', 'switch', 'checkbox', 'segment']);

  check(`${tag} a finger that comes back to where it landed has dragged all the same`, (await play('button', [[0, 30], [0, 0]])).hits === '', 'tapped');
  check(`${tag} a cancelled touch taps nothing, and the tap after it lands`, (await play('button', [[0, 30]], { cancelled: true })).hits === '' && (await play('button', [])).hits === 'button', 'wrong');
  check(`${tag} a drag beside a resting finger is a drag`, (await play('button', [[0, 30]], { second: true })).hits === '', 'tapped');
  const click = await realm.evaluate(() => {
    const b = document.querySelector('#whim-root button');
    const before = globalThis.__hits.button;
    globalThis.__touches.play('#whim-root button', [[0, 30]], { whileDown: (el) => el.click() });
    b.click();
    return globalThis.__hits.button - before;
  });
  check(`${tag} a click no touch made (a screen reader's, a keyboard's) lands during a drag and right after it`, click === 2, String(click));
  const stepped = await realm.evaluate(async () => {
    const before = globalThis.__hits.stepper ?? 0;
    const el = document.querySelector('[aria-label="Increase"]');
    const shape = (x) => ({ touches: [x], changedTouches: [x] });
    const fire = (type, props) => el.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), props));
    fire('pointerdown', { clientX: 300, clientY: 400 });
    fire('touchstart', shape({ identifier: 1, clientX: 300, clientY: 400 }));
    fire('touchmove', shape({ identifier: 1, clientX: 300, clientY: 430 }));
    await new Promise((resolve) => setTimeout(resolve, 900));
    fire('pointerup', {});
    fire('touchend', { touches: [], changedTouches: [{ identifier: 1, clientX: 300, clientY: 430 }] });
    return (globalThis.__hits.stepper ?? 0) - before;
  });
  check(`${tag} a finger dragging off a stepper doesn't go on stepping`, stepped === 0, String(stepped));

  const opener = realm.getByRole('button', { name: 'Sheet' });
  await opener.tap();
  await until(() => realm.evaluate(() => Boolean(document.querySelector('[role="dialog"]'))));
  await settle(realm);
  await each(['save', 'close']);
  const real = realErrors(errors);
  check(`${tag} no page error`, real.length === 0, real.join('; '));
  await page.close();
}

/** The same with real touches: what the browser makes of each, and what the press shows meanwhile. */
async function realDragsDontTap(browser) {
  const tag = 'drag or tap (real touches):';
  const open = () => openRealm(browser, { ...DRAG_THEME, platform: 'ios' }, { app: TAPS, ready: 'Sheet', viewport: DRAG_PHONE, touch: true });
  const { page, realm, errors } = await open();
  const finger = await page.context().newCDPSession(page);
  const send = (type, x, y) => finger.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  // As on iOS, where nothing scrolls: the browser takes no finger over, so nothing but the SDK lets a press go.
  await realm.evaluate(() => {
    document.documentElement.style.touchAction = 'none';
  });
  const button = realm.getByRole('button', { name: 'Press' });
  const box = await button.boundingBox();
  const [x, y] = [box.x + 60, box.y + box.height / 2];
  const pressed = async () => {
    await sleep(400);
    return button.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a < 0.98);
  };
  const taps = async () => {
    await sleep(50);
    return realm.evaluate(() => globalThis.__hits.button ?? 0);
  };

  await send('touchStart', x, y);
  await send('touchMove', x + 6, y);
  check(`${tag} a finger that trembles keeps the press`, await pressed(), 'let go');
  await send('touchEnd');
  check(`${tag} and taps`, (await taps()) === 1, 'no tap');

  await send('touchStart', x, y);
  const held = await pressed();
  for (const dx of [8, 16, 30]) await send('touchMove', x + dx, y);
  const away = await pressed();
  await send('touchMove', x, y);
  const back = await pressed();
  await send('touchEnd');
  check(`${tag} a finger that drags inside a wide button lets the press go, for good`, held && !away && !back, JSON.stringify({ held, away, back }));
  check(`${tag} and doesn't tap`, (await taps()) === 1, 'tapped');

  await page.mouse.click(x, y);
  await button.focus();
  await page.keyboard.press('Enter');
  const others = await taps();
  check(`${tag} a mouse and a keyboard click right after a drag`, others === 3, String(others));

  const thumb = await realm.getByRole('slider').boundingBox();
  await send('touchStart', thumb.x + thumb.width / 2, thumb.y + 20);
  for (const dx of [10, 20, 40]) await send('touchMove', thumb.x + thumb.width / 2 + dx, thumb.y + 20);
  await send('touchEnd');
  check(`${tag} a slider still follows the finger`, await realm.evaluate(() => globalThis.__hits.slider >= 2), 'did not move');
  await realm.getByRole('textbox').tap();
  check(`${tag} a tap on a field still puts the caret in it`, await realm.evaluate(() => document.activeElement?.tagName === 'INPUT'), 'no focus');

  // Another app is put in the frame while a finger drags: nothing in it is tapped, and the next tap lands.
  await send('touchStart', x, y);
  for (const dx of [8, 16]) await send('touchMove', x + dx, y);
  await page.evaluate(({ src, th }) => globalThis.__whimControl.reinject({ reset: true, bundle: 'motion-check', bundleSource: src, generation: 3, theme: th }), { src: TAPS, th: { ...DRAG_THEME, platform: 'ios' } });
  const next = () => page.frames().find((f) => f !== page.mainFrame());
  await until(async () => (await next()?.evaluate(() => document.body.textContent.includes('Sheet')).catch(() => false)) === true);
  await send('touchEnd');
  await sleep(100);
  const unseen = await next().evaluate(() => globalThis.__hits.button ?? 0);
  await next().getByRole('button', { name: 'Press' }).tap();
  const seen = await next().evaluate(() => globalThis.__hits.button ?? 0);
  check(`${tag} an app swapped in under a dragging finger isn't tapped by it, and then can be`, unseen === 0 && seen === 1, JSON.stringify({ unseen, seen }));
  check(`${tag} no page error`, errors.length === 0, errors.join('; '));
  await page.close();
}

/** `timestamp`, in seconds: when it happened, for a speed that a busy machine doesn't change. */
async function chromiumFinger(page) {
  const finger = await page.context().newCDPSession(page);
  return (type, x, y, timestamp) => finger.send('Input.dispatchTouchEvent', { type, timestamp, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x, y }] });
}

/** The same for WebKit, which times its touches itself. Playwright has a finger that moves for Chromium only, so this
 *  one is reached behind its API. */
function webkitFinger(page) {
  const session = page._connection.toImpl(page).delegate._pageProxySession;
  let last;
  return (type, x, y) => {
    if (x !== undefined) last = { x: Math.round(x), y: Math.round(y), id: 1 };
    return session.send('Input.dispatchTouchEvent', { type, touchPoints: [last] });
  };
}

/** `SLIDES` under one real finger, which a caller moves with `send`, or with `swipe` along points 8 ms apart. */
async function underAFinger(browser, theme) {
  const opened = await openRealm(browser, { ...DRAG_THEME, ...theme }, { app: SLIDES, ready: 'Laps', viewport: DRAG_PHONE, touch: true });
  const { page, realm } = opened;
  const send = browser.browserType().name() === 'webkit' ? webkitFinger(page) : await chromiumFinger(page);
  const swipe = async (points) => {
    for (const [i, [x, y]] of points.entries()) {
      await send(i === 0 ? 'touchStart' : 'touchMove', x, y);
      await sleep(8);
    }
  };
  return {
    ...opened,
    send,
    swipe,
    logged: () => realm.evaluate(() => JSON.stringify(globalThis.__log.splice(0))),
    /** A finger that lands at `x`, `y` and goes up; answers how far the page scrolled. */
    async scrollsFrom(x, y) {
      await toTop(realm);
      await swipe(Array.from({ length: 19 }, (_, i) => [x + (i > 0 ? 3 : 0), y - 5 * i]));
      await send('touchEnd');
      await sleep(100);
      const far = await realm.evaluate(() => Math.round(globalThis.scrollY));
      await toTop(realm);
      return far;
    },
  };
}

/** Where the knobs of `SLIDES` are, and a finger on them. */
function knobsOf({ realm, swipe }, theme) {
  /** Where a switch's knob is drawn: its middle, from where it is when off. */
  const knob = (name) => realm.evaluate(([label, off]) => {
    const track = document.querySelector(`[aria-label="${label}"]`).lastElementChild;
    const [t, k] = [track, track.firstElementChild].map((el) => el.getBoundingClientRect());
    return Math.round((k.left + k.width / 2 - t.left - off) * 10) / 10;
  }, [name, theme.platform === 'ios' ? 14 : 16]);
  const at = async (name) => {
    const r = await realm.evaluate((label) => {
      const k = document.querySelector(`[aria-label="${label}"]`).lastElementChild.firstElementChild.getBoundingClientRect();
      return { x: k.left + k.width / 2, y: k.top + k.height / 2 };
    }, name);
    return [Math.round(r.x), Math.round(r.y)];
  };
  /** A finger on `name`'s knob that goes `dx` slowly and rests there. */
  const slide = async (name, dx) => {
    const [x, y] = await at(name);
    await swipe(Array.from({ length: Math.abs(dx) + 1 }, (_, i) => [x + Math.sign(dx) * i, y]));
    await sleep(150);
  };
  return { knob, at, slide };
}

/** A switch's knob is slid by a finger, as on both platforms (system.md §7.2). */
async function slidesAKnob(browser, theme) {
  const tag = `${theme.platform}/${theme.reduceMotion ? 'reduced' : 'full'} slide:`;
  const opened = await underAFinger(browser, theme);
  const { page, realm, errors, send, swipe, logged, scrollsFrom } = opened;
  const { knob, at, slide } = knobsOf(opened, theme);
  const checked = () => realm.evaluate(() => document.querySelector('[aria-label="Remind"]').getAttribute('aria-checked'));
  const near = (a, b) => Math.abs(a - b) <= 0.6;

  await slide('Remind', 18);
  const short = await knob('Remind');
  await send('touchEnd');
  // Under Reduce Motion it is back at once.
  await sleep(theme.reduceMotion ? 0 : 700);
  const back = await knob('Remind');
  const none = await logged();
  check(`${tag} the knob follows the finger from 10 px on, and let go before the middle goes back, changing nothing`, near(short, 8) && back === 0 && none === '[]', JSON.stringify({ short, back, none }));

  await slide('Remind', 24);
  const past = [await knob('Remind'), await logged(), await checked()];
  await send('touchEnd');
  await sleep(700);
  const on = [await knob('Remind'), await logged(), await checked()];
  check(`${tag} let go past the middle it is on, changed once and only then`, near(past[0], 14) && past[1] === '[]' && past[2] === 'false' && on.join() === '20,[["remind",true]],true', JSON.stringify({ past, on }));

  await slide('Remind', 40);
  const beyond = await knob('Remind');
  await send('touchEnd');
  check(`${tag} a knob at its end stays there under a finger that goes on`, beyond === 20 && (await logged()) === '[]', String(beyond));

  const [x, y] = await at('Remind');
  const began = Date.now() / 1000;
  await send('touchStart', x, y, began);
  await send('touchMove', x - 16, y, began + 0.02);
  await send('touchMove', x - 18, y, began + 0.03);
  await send('touchEnd', undefined, undefined, began + 0.035);
  await sleep(700);
  const flicked = [await knob('Remind'), await logged()];
  check(`${tag} a flick sets the side it goes to, short of the middle`, flicked.join() === '0,[["remind",false]]', JSON.stringify(flicked));

  await slide('Remind', 24);
  const before = await knob('Remind');
  await realm.evaluate(() => globalThis.__setRemind(true));
  await sleep(200);
  const under = await knob('Remind');
  await send('touchEnd');
  await sleep(700);
  const kept = [await knob('Remind'), await logged()];
  check(`${tag} a value that changes under the finger doesn't move the knob from it`, near(before, 14) && near(under, 14) && kept.join() === '20,[]', JSON.stringify({ before, under, kept }));

  await slide('Remind', -24);
  await send('touchCancel');
  await sleep(700);
  const taken = [await knob('Remind'), await logged()];
  check(`${tag} a touch that is taken away changes nothing`, taken.join() === '20,[]', JSON.stringify(taken));

  await slide('Locked', 34);
  const far = await knob('Locked');
  await send('touchEnd');
  // The app gets its time to answer, then the knob its way back.
  await sleep(1400);
  const refused = [await knob('Locked'), await logged()];
  check(`${tag} a change the app refuses springs back`, far === 20 && refused.join() === '0,[["locked",true]]', JSON.stringify({ far, refused }));

  await realm.getByRole('switch', { name: 'Remind' }).tap();
  const tapped = await logged();
  await realm.getByRole('switch', { name: 'Remind' }).focus();
  await page.keyboard.press('Space');
  const typed = await logged();
  await sleep(700);
  check(`${tag} a tap and a key toggle once`, tapped === '[["remind",false]]' && typed === '[["remind",true]]', JSON.stringify({ tapped, typed }));

  const left = await realm.evaluate(() => document.querySelector('[aria-label="Remind"]').getBoundingClientRect().left + 20);
  await swipe(Array.from({ length: 16 }, (_, i) => [left + 4 * i, y]));
  await send('touchEnd');
  check(`${tag} a swipe along the label is no slide`, (await logged()) === '[]', 'changed');

  const [sx, sy] = await at('Remind');
  const scrolled = await scrollsFrom(sx, sy);
  const still = [await knob('Remind'), await logged()];
  check(`${tag} a finger that goes up from the switch scrolls the page and changes nothing`, scrolled > 40 && still.join() === '20,[]', JSON.stringify({ scrolled, still }));
  check(`${tag} no page error`, errors.length === 0, errors.join('; '));
  await page.close();
}

/** Installed in the realm of `SLIDES`: what the switch `Slow` shows on each frame from `start()` to `stop()`. */
function installTrace(off) {
  let frames = null;
  const look = () => {
    const control = document.querySelector('[aria-label="Slow"]');
    if (!control) return null;
    const [t, k] = [control.lastElementChild, control.lastElementChild.firstElementChild].map((el) => el.getBoundingClientRect());
    const { backgroundColor } = getComputedStyle(control.lastElementChild);
    return { x: Math.round((k.left + k.width / 2 - t.left - off) * 10) / 10, value: control.getAttribute('aria-checked'), colour: backgroundColor };
  };
  globalThis.__trace = {
    start() {
      const mine = [];
      frames = mine;
      const from = performance.now();
      const frame = () => {
        if (frames !== mine) return;
        mine.push({ t: Math.round(performance.now() - from), ...look() });
        requestAnimationFrame(frame);
      };
      frame();
    },
    stop() {
      const seen = frames;
      frames = null;
      return seen;
    },
  };
}

/** A knob waits where it was sent while the app answers, which may save before it sets its state (system.md §7.2). */
async function waitsForTheApp(browser, theme) {
  const tag = `${browser.browserType().name()} ${theme.platform}/${theme.reduceMotion ? 'reduced' : 'full'} slow app:`;
  const opened = await underAFinger(browser, theme);
  const { page, realm, errors, send, logged } = opened;
  const { knob, at, slide } = knobsOf(opened, theme);
  await realm.evaluate(installTrace, theme.platform === 'ios' ? 14 : 16);
  /** From an off switch at rest, with an app that answers `ms` after each change (never: null). */
  const answersIn = async (ms) => {
    await realm.evaluate((wait) => {
      globalThis.__setSlow(false);
      globalThis.__answerIn = wait;
    }, ms);
    await sleep(700);
    await logged();
  };
  const start = () => realm.evaluate(() => globalThis.__trace.start());
  const stop = () => realm.evaluate(() => globalThis.__trace.stop());
  const button = realm.getByRole('switch', { name: 'Slow' });
  /** A quick slide back from wherever the knob is, short of a tap's time. */
  const flickBack = async () => {
    const [x, y] = await at('Slow');
    const began = Date.now() / 1000;
    await send('touchStart', x, y, began);
    await send('touchMove', x - 16, y, began + 0.02);
    await send('touchMove', x - 28, y, began + 0.03);
    await send('touchEnd', undefined, undefined, began + 0.035);
  };
  const wayOf = (frames) => frames.map((f) => f.x).filter((x, i, all) => x !== all[i - 1]).join(' ');
  const neverBack = (frames, way) => frames.every((f, i) => i === 0 || (f.x - frames[i - 1].x) * way >= -0.1);

  for (const [how, go] of [['let go of', async () => {
    await slide('Slow', 24);
    await start();
    await send('touchEnd');
  }], ['tapped', async () => {
    await start();
    await button.tap();
  }]]) {
    await answersIn(150);
    await go();
    await sleep(1100);
    const frames = await stop();
    const log = await logged();
    const answered = frames.findIndex((f) => f.value === 'true');
    const before = frames.slice(0, answered);
    check(`${tag} a knob ${how} goes to its side before the app has answered and never moves back`,
      neverBack(frames, 1) && before.at(-1)?.x > 14 && frames.at(-1).x === 20 && log === '[["slow",true]]', JSON.stringify({ log, answered, way: wayOf(frames) }));
    check(`${tag} the colour of a knob ${how} goes with it, and aria-checked tells the app's value`,
      answered > 0 && before.at(-1).colour !== before[0].colour && frames.slice(answered).every((f) => f.value === 'true'), JSON.stringify({ answered, before: before.at(-1) }));
  }

  for (const [how, go] of [['slid', async () => {
    await slide('Slow', 24);
    await start();
    await send('touchEnd');
    // Some frames apart, as a person's are, and the app's two answers with them.
    await sleep(80);
    await flickBack();
  }], ['tapped', async () => {
    await start();
    await button.tap();
    await button.tap();
  }]]) {
    await answersIn(500);
    await go();
    await sleep(1800);
    const frames = await stop();
    const log = await logged();
    // It turns round once, and has by the time the first answer comes.
    const turn = frames.findLastIndex((f) => f.x === Math.max(...frames.map((g) => g.x)));
    const on = frames.findIndex((f) => f.value === 'true');
    check(`${tag} ${how} on then off before the app answers, it ends off and stays there through the late "on"`,
      log === '[["slow",true],["slow",false]]' && on > turn && frames.at(-1).value === 'false' && frames.at(-1).x === 0 && neverBack(frames.slice(turn), -1),
      JSON.stringify({ log, turn: frames[turn].t, on: frames[on]?.t, last: frames.at(-1), way: wayOf(frames) }));
  }

  await answersIn(null);
  await slide('Slow', 24);
  await start();
  await send('touchEnd');
  await sleep(1700);
  const refused = await stop();
  const top = refused.findIndex((f) => f.x === 20);
  const turned = refused.find((f, i) => top >= 0 && i > top && f.x < 20);
  const asked = await logged();
  check(`${tag} refused, the knob waits 300 ms to 1 s and springs back`,
    turned?.t >= 300 && turned.t <= 1000 && refused.at(-1).x === 0 && refused.at(-1).colour === (await offColour(realm)) && refused.every((f) => f.value === 'false') && asked === '[["slow",true]]',
    JSON.stringify({ asked, turned, last: refused.at(-1), way: wayOf(refused) }));

  await answersIn(1100);
  await slide('Slow', 24);
  await start();
  await send('touchEnd');
  await sleep(2000);
  const late = await stop();
  const answer = late.findIndex((f) => f.value === 'true');
  const gaveUp = late.slice(0, answer).at(-1)?.x;
  check(`${tag} an answer after the wait still moves the knob`, answer > 0 && gaveUp === 0 && late.at(-1).x === 20 && (await logged()) === '[["slow",true]]', JSON.stringify({ gaveUp, way: wayOf(late) }));

  // The app takes the change, then takes it back (its save failed): that isn't waited for.
  await answersIn(null);
  await slide('Slow', 24);
  await send('touchEnd');
  const undone = await realm.evaluate(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    globalThis.__setSlow(true);
    await wait(50);
    globalThis.__trace.start();
    globalThis.__setSlow(false);
    await wait(300);
    return globalThis.__trace.stop();
  });
  check(`${tag} a value the app takes back takes the knob at once`, undone.at(-1).x < 6, wayOf(undone));

  // A second slide that outlasts the wait for the first is still from what was last asked for.
  await answersIn(null);
  await slide('Slow', 24);
  await send('touchEnd');
  const [x, y] = await at('Slow');
  await send('touchStart', x, y);
  for (const dx of [8, 16, 24, 32]) await send('touchMove', x - dx, y);
  await sleep(1300);
  const under = await knob('Slow');
  await send('touchEnd');
  await sleep(1300);
  const held = [under, await knob('Slow'), await logged()];
  check(`${tag} a slide back that takes its time is asked for too`, held.join() === '0,0,[["slow",true],["slow",false]]', JSON.stringify(held));

  await slide('Slow', 24);
  await send('touchEnd');
  await realm.evaluate(() => globalThis.__hideSlow(true));
  await sleep(1000);
  await realm.evaluate(() => globalThis.__hideSlow(false));
  await sleep(100);
  check(`${tag} gone while it waits, it comes back as the app has it`, (await knob('Slow')) === 0, String(await knob('Slow')));
  const real = realErrors(errors);
  check(`${tag} no page error`, real.length === 0, real.join('; '));
  await page.close();
}

/** The off colour of a switch nothing has touched. */
function offColour(realm) {
  return realm.evaluate(() => getComputedStyle(document.querySelector('[aria-label="Locked"]').lastElementChild).backgroundColor);
}

/** A flick whose very first move is past the slop: the knob's own event must come before the touch's that calls it a drag. */
async function flicksAKnob(browser, engine) {
  const tag = `flick (${engine}):`;
  const opened = await underAFinger(browser, { platform: 'ios' });
  const { page, realm, send, logged } = opened;
  const { knob, at } = knobsOf(opened, { platform: 'ios' });
  await realm.evaluate(() => {
    globalThis.__order = [];
    for (const type of ['pointermove', 'touchmove']) globalThis.addEventListener(type, () => globalThis.__order.push(type), true);
  });
  const [x, y] = await at('Remind');
  const began = Date.now() / 1000;
  await send('touchStart', x, y, began);
  await send('touchMove', x + 16, y, began + 0.02);
  await sleep(10);
  await send('touchMove', x + 18, y, began + 0.03);
  await send('touchEnd', undefined, undefined, began + 0.035);
  await sleep(700);
  const order = await realm.evaluate(() => globalThis.__order.join());
  const flicked = [await knob('Remind'), await logged()];
  check(`${tag} a flick whose first move is already past 10 px sets the switch`, order.startsWith('pointermove,touchmove') && flicked.join() === '20,[["remind",true]]', JSON.stringify({ order, flicked }));
  await page.close();
}

/** A stepper steps as a tap ends, or while it is held (system.md §7.2). */
async function stepsAsATapEnds(browser) {
  const tag = 'stepper:';
  const { page, realm, errors, send, logged, scrollsFrom } = await underAFinger(browser, { platform: 'android' });
  const plus = await realm.getByRole('button', { name: 'Increase' }).boundingBox();
  const [px, py] = [plus.x + plus.width / 2, plus.y + plus.height / 2];
  const from = await scrollsFrom(px, py);
  const swiped = await logged();
  check(`${tag} a finger that scrolls the page from a stepper steps nothing`, from > 40 && swiped === '[]', JSON.stringify({ from, swiped }));
  await send('touchStart', px, py);
  await sleep(120);
  const down = await logged();
  await send('touchEnd');
  await sleep(60);
  const up = await logged();
  check(`${tag} a tap on a stepper steps once, as it ends`, down === '[]' && up === '[["laps",1]]', JSON.stringify({ down, up }));
  for (let i = 0; i < 5; i++) {
    await send('touchStart', px, py);
    await sleep(30);
    await send('touchEnd');
    await sleep(40);
  }
  await sleep(60);
  const quick = await logged();
  check(`${tag} five quick taps are five steps`, JSON.parse(quick).length === 5, quick);
  await send('touchStart', px, py);
  await sleep(730);
  await send('touchEnd');
  const during = JSON.parse(await logged());
  await sleep(300);
  const after = await logged();
  check(`${tag} a held stepper steps on by itself, and letting go adds none`, during.length >= 2 && during.length <= 4 && after === '[]', JSON.stringify({ during, after }));
  check(`${tag} no page error`, errors.length === 0, errors.join('; '));
  await page.close();
}

/** What a finger landed on is rendered anew before it moves: the swipe is a drag all the same, though the page no
 *  longer hears of it, and a finger that stays still taps what is there now. */
async function dragsWhatIsGone(browser, engine) {
  const { page, realm } = await openRealm(browser, { ...DRAG_THEME, platform: 'ios' }, { app: SLIDES, ready: 'Laps', viewport: DRAG_PHONE, touch: true });
  await realm.evaluate(installTouches);
  const play = (path) => realm.evaluate(async (p) => {
    const words = [...document.querySelectorAll('span')].find((el) => el.textContent === 'Fresh');
    const card = words.parentElement;
    globalThis.__log.length = 0;
    const gone = await globalThis.__touches.playOnGone(words, card, p);
    return { gone, hits: globalThis.__log.length };
  }, path);
  const [swiped, still] = [await play([[0, 8], [0, 20]]), await play([])];
  check(`drag or tap (${engine}): a swipe on what a render takes away mid-touch taps nothing; a still finger does`, swiped.gone && still.gone && swiped.hits === 0 && still.hits === 1, JSON.stringify({ swiped, still }));
  await page.close();
}

/** The app under a sheet scrolls again however the sheet went, and not while another is up. */
async function letsGoOfTheApp(browser) {
  const { page, realm, errors } = await openRealm(browser, DRAG_THEME, { app: HELD_BY_SHEETS, ready: 'Home', viewport: DRAG_PHONE });
  const up = async (next) => {
    await realm.evaluate((n) => globalThis.__up(n), next);
    await sleep(50);
    return realm.evaluate(() => document.documentElement.style.overflow);
  };
  const go = async (way) => {
    await realm.evaluate((w) => (w === 'back' ? globalThis.__nav.back() : globalThis.__nav.navigate(w)), way);
    await sleep(900);
    return realm.evaluate(() => `${document.documentElement.style.overflow}|${document.querySelector('h1, [role="heading"]')?.textContent ?? ''}|${document.querySelectorAll('[role="dialog"]').length}`);
  };
  const seen = { up: await up({ one: true }), unmounted: await up({ there: false }) };
  check('sheet hold: a sheet taken out while it is up lets go of the app', seen.up === 'hidden' && seen.unmounted === '', JSON.stringify(seen));
  await up({ one: false, there: true });
  const two = [await up({ one: true }), await up({ two: true }), await up({ one: false }), await up({ two: false })];
  check('sheet hold: of two sheets, the last to go lets go of it', two.join() === 'hidden,hidden,hidden,', JSON.stringify(two));
  const both = [await up({ one: true, two: true }), await up({ there: false })];
  check('sheet hold: and two taken out at once do', both.join() === 'hidden,', JSON.stringify(both));
  const pushed = [await up({ one: true, two: false, there: true }), await go('Next')];
  check('sheet hold: a screen pushed over an open sheet scrolls', pushed[0] === 'hidden' && pushed[1].startsWith('|') && pushed[1].endsWith('|0'), JSON.stringify(pushed));
  const back = [await up({ one: true }), await go('back')];
  check('sheet hold: and so does the one a person goes back to from under one', back[0] === 'hidden' && back[1].startsWith('|') && back[1].endsWith('|0'), JSON.stringify(back));
  check('sheet hold: no page error as sheets go', errors.length === 0, errors.join('; '));
  await page.close();
}

/** An app shorter than the phone has nowhere to scroll, not by a pixel: the examples and two more
 *  apps, on a whole-pixel phone and on one whose height is a fraction of a CSS pixel. Layout only: a
 *  WebView that bounces moves such an app all the same, which mini-app-host-ui's props and a phone check. */
async function fitsExactly(browser) {
  for (const [file, ready, scales] of FITTING) {
    const app = await bundleSource(await readFile(join(ROOT, `fixtures/${file}.app.tsx`), 'utf8'));
    for (const fontScale of scales) {
      for (const height of [812, 811.43]) {
        const theme = { platform: 'ios', scheme: 'light', reduceMotion: false, tint: 'purple', fontScale, increaseContrast: false, chromeInsetBottom: ORB_FOOTPRINT };
        const { page, realm } = await openRealm(browser, theme, { app, ready, viewport: { width: 402, height: 812 }, height });
        await settle(realm);
        const room = async (frame) => frame.evaluate(() => {
          const el = document.scrollingElement;
          return [el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight];
        });
        const rooms = { app: await room(realm), page: await room(page) };
        check(`fits (layout only, not whether a WebView bounces): ${file} at ${Math.round(fontScale * 100)}% on a ${height} px tall phone has no overflow`, [...rooms.app, ...rooms.page].every((px) => px === 0), JSON.stringify(rooms));
        await page.close();
      }
    }
  }
}

/** Buttons in a Grid of three or more columns are a keypad: they keep its columns at every text size,
 *  each a full target with its label inside it. */
async function keypadAtScale(browser, fontScale) {
  const tag = `android/light/${Math.round(fontScale * 100)}% keypad:`;
  const theme = { platform: 'android', scheme: 'light', reduceMotion: false, tint: 'purple', fontScale, increaseContrast: false };
  const { page, realm, errors } = await openRealm(browser, theme, { app: KEYPAD, ready: 'Calculator', viewport: { width: 360, height: 1200 } });
  const keys = await realm.evaluate(() => Object.fromEntries([...document.querySelectorAll('button')].map((button) => {
    const box = button.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(button);
    const label = text.getBoundingClientRect();
    const inside = label.left >= box.left && label.right <= box.right && label.top >= box.top && label.bottom <= box.bottom;
    return [button.textContent.trim(), { left: Math.round(box.left), top: Math.round(box.top), bottom: Math.round(box.bottom), inside, target: box.width >= 48 && box.height >= 48 }];
  })));
  for (const [labels, columns] of [[KEYS, 4], [DICE, 3]]) {
    const boxes = labels.map((label) => keys[label]);
    const inPlace = boxes.every((box, i) => box.top === boxes[i - (i % columns)].top && box.left === boxes[i % columns].left && (i < columns || box.top >= boxes[i - columns].bottom));
    check(`${tag} ${labels.length} buttons keep their ${columns} columns`, inPlace && new Set(boxes.map((box) => box.left)).size === columns, JSON.stringify(boxes));
    check(`${tag} each of the ${labels.length} is a full target with its label inside`, boxes.every((box) => box.inside && box.target), JSON.stringify(labels.filter((label) => !keys[label].inside || !keys[label].target)));
  }
  const stacked = keys.Clear.top >= keys.Save.bottom;
  check(`${tag} a pair in a two-column Grid inside one of three ${fontScale >= 1.35 ? 'stacks' : 'sits side by side'}`, stacked === fontScale >= 1.35, JSON.stringify({ save: keys.Save, clear: keys.Clear }));
  check(`${tag} no page error`, errors.length === 0, errors.join('; '));
  if (process.env.WHIM_SDK_SHOTS) await page.screenshot({ path: join(process.env.WHIM_SDK_SHOTS, `keypad-${Math.round(fontScale * 100)}.png`) });
  await page.close();
}

/** An icon in a Row stays beside the words after it, which wrap in what it leaves of the line; a
 *  Stepper's value keeps the capsule's fill above and below it, and its label its place beside the
 *  capsule while both fit (system.md §7.2). */
async function largeTextAtScale(browser, fontScale) {
  const tag = `ios/light/${Math.round(fontScale * 100)}%:`;
  const theme = { platform: 'ios', scheme: 'light', reduceMotion: false, tint: 'purple', fontScale, increaseContrast: false };
  const { page, realm, errors } = await openRealm(browser, theme, { app: LARGE_TEXT, ready: 'Large text', viewport: { width: 360, height: 1400 } });
  if (process.env.WHIM_SDK_SHOTS) await page.screenshot({ path: join(process.env.WHIM_SDK_SHOTS, `large-text-${Math.round(fontScale * 100)}.png`) });
  const { lines, short, steppers } = await realm.evaluate((words) => {
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    };
    const span = (text) => [...document.querySelectorAll('span')].find((el) => el.textContent === text);
    const beside = (text) => {
      let item = span(text);
      while (item.previousElementSibling?.tagName !== 'svg') item = item.parentElement;
      const row = getComputedStyle(item.parentElement);
      const icons = [];
      for (let at = item.previousElementSibling; at?.tagName === 'svg'; at = at.previousElementSibling) icons.push(box(at));
      return { icons, words: box(item), gap: Number.parseFloat(row.columnGap), row: box(item.parentElement) };
    };
    return {
      lines: Object.fromEntries(Object.entries(words).map(([name, text]) => [name, beside(text)])),
      short: { ...beside('Tea'), line: Number.parseFloat(getComputedStyle(span('Tea')).lineHeight) },
      steppers: [...document.querySelectorAll('[role="spinbutton"]')].map((group) => {
        const label = group.parentElement.firstElementChild;
        const range = document.createRange();
        range.selectNodeContents(label);
        const value = [...group.children].find((el) => el.tagName === 'SPAN');
        return { capsule: box(group.firstElementChild), group: box(group), value: box(value), label: box(range), text: label.textContent, row: box(group.parentElement) };
      }),
    };
  }, ICON_LINES);
  for (const [name, { icons, words, gap, row }] of Object.entries({ ...lines, short })) {
    const near = Math.abs(words.left - icons[0].right - gap) < 0.1;
    const level = icons.every((icon) => icon.top >= words.top - 0.1 && icon.bottom <= words.bottom + 0.1);
    check(`${tag} the words after an icon are beside it, inside their row (${name})`, near && level && words.right <= row.right + 0.1, JSON.stringify({ icons, words, row }));
  }
  check(`${tag} a word that fits is on one line`, Math.abs(short.words.bottom - short.words.top - short.line) < 0.1, JSON.stringify(short));
  for (const { capsule, group, value, label, text, row } of steppers) {
    const room = [value.top - capsule.top, capsule.bottom - value.bottom];
    check(`${tag} the stepper of ${text}: 5.5 px of its capsule above and below the value's line, inside its target`, room.every((side) => Math.abs(side - 5.5) < 0.1) && group.top <= capsule.top && group.bottom >= capsule.bottom && group.bottom - group.top >= 44, JSON.stringify({ capsule, group, value }));
    const beside = label.right <= group.left && label.top < group.bottom && label.bottom > group.top;
    const fits = text !== 'Glasses of water today' || fontScale < 1.35;
    check(`${tag} the stepper of ${text}: its label is ${fits ? 'beside' : 'above'} it`, fits ? beside && Math.abs(group.right - row.right) < 0.1 : label.bottom <= group.top && Math.abs(group.left - row.left) < 0.1, JSON.stringify({ label, group, row }));
  }
  check(`${tag} no page error`, errors.length === 0, errors.join('; '));
  await page.close();
}

/** Words with no space to wrap at end their line at its edge and go on under it, wherever they show;
 *  a word that fits a line is never broken. */
async function longWordsAtScale(browser, fontScale) {
  const tag = `android/light/${Math.round(fontScale * 100)}%:`;
  const theme = { platform: 'android', scheme: 'light', reduceMotion: false, tint: 'purple', fontScale, increaseContrast: false };
  const { page, realm, errors } = await openRealm(browser, theme, { app: LONG_WORDS, ready: 'Wednesday', viewport: { width: 360, height: 5200 } });
  if (process.env.WHIM_SDK_SHOTS) await page.screenshot({ path: join(process.env.WHIM_SDK_SHOTS, `long-words-${Math.round(fontScale * 100)}.png`) });
  const { long, whole, wide, rows, beside } = await realm.evaluate(([unbroken, trailed]) => {
    const linesOf = (text) => [...document.querySelectorAll('*')].filter((el) => el.children.length === 0 && el.textContent === text).map((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const lines = [...range.getClientRects()];
      return { left: Math.min(...lines.map((line) => line.left)), right: Math.max(...lines.map((line) => line.right)), lines: lines.length };
    });
    const box = (text) => {
      const el = [...document.querySelectorAll('span')].find((span) => span.children.length === 0 && span.textContent === text);
      const range = document.createRange();
      range.selectNodeContents(el);
      const { left, right, top, bottom } = range.getBoundingClientRect();
      const node = el.firstChild;
      // A word drawn on two lines is a broken word.
      const broken = [...text.matchAll(/\S+/g)].filter((word) => {
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        return new Set([...range.getClientRects()].map((line) => Math.round(line.top))).size > 1;
      }).map((word) => word[0]);
      return { left, right, top, bottom, broken, lines: linesOf(text)[0].lines };
    };
    return {
      long: linesOf(unbroken),
      whole: ['Total', 'Wednesday', '12'].flatMap(linesOf),
      wide: document.scrollingElement.scrollWidth,
      rows: trailed.map((row) => ({ title: box(row.title), trailing: box(row.trailing) })),
      beside: box('Internationalisation'),
    };
  }, [UNBROKEN, TRAILED]);
  check(`${tag} words with no space stay on the screen, on as many lines as they need (Text, Heading, Row, Grid, ListItem, its trailing text, a control's label)`, long.length === 12 && long.every((text) => text.left >= 0 && text.right <= 360 && text.lines > 1), JSON.stringify(long));
  check(`${tag} the page does not scroll sideways for them`, wide <= 360, String(wide));
  check(`${tag} a word that fits a line stays whole beside them`, whole.length === 4 && whole.every((text) => text.lines === 1), JSON.stringify(whole));
  TRAILED.forEach(({ title, trailing, at, lines }, i) => {
    const row = rows[i];
    const under = fontScale >= 1.35 || at === 'under';
    check(`${tag} "${title}" beside "${trailing}": no word is broken, all of it on the screen`, [row.title, row.trailing].every((text) => text.broken.length === 0 && text.left >= 16 && text.right <= 344), JSON.stringify(row));
    const placed = under ? row.trailing.top >= row.title.bottom && Math.abs(row.trailing.left - row.title.left) < 1 : row.trailing.left >= row.title.right && row.trailing.top < row.title.bottom && row.trailing.bottom > row.title.top;
    check(`${tag} "${title}": "${trailing}" is ${under ? 'under' : 'beside'} it`, placed && (under || (row.title.lines === (lines ?? 1) && row.trailing.lines === 1)), JSON.stringify(row));
  });
  check(`${tag} a stepper's label is not broken for its capsule`, beside.broken.length === 0 && beside.right <= 344, JSON.stringify(beside));
  check(`${tag} no page error`, errors.length === 0, errors.join('; '));
  await page.close();
}

/** One theme: every moment, and the facts about this realm. */
async function runTheme(browser, theme) {
  const tag = `${theme.platform}/${theme.scheme}/${theme.reduceMotion ? 'reduced' : 'full'}`;
  const reduced = theme.reduceMotion;
  const { page, realm, errors } = await openRealm(browser, theme);
  const before = await realm.evaluate(() => ({ sheets: window.__probe.sheets(), scripts: window.__probe.scripts() }));
  const easings = [];
  const pair = (name, anims, { fade = false } = {}) => {
    easings.push(...anims.map((a) => a.easing));
    const moving = anims.filter((a) => a.moving);
    if (!reduced) {
      check(`${tag} ${name}: moves`, moving.length > 0, JSON.stringify(anims));
      return;
    }
    const fades = anims.filter((a) => a.props.includes('opacity') || a.props.some((p) => /color/i.test(p)));
    check(`${tag} ${name}: no motion under Reduce Motion${fade ? ', a fade instead' : ''}`, moving.length === 0 && (!fade || fades.length > 0), JSON.stringify(anims));
  };
  const c = { tag, reduced, page, realm, pair, theme };
  await offTracks(c);
  await pressMoment(c);
  await selection(c);
  await springs(c);
  await progressMoment(c);
  await keyedList(c);
  await toastMoment(c);
  await sheet(c);
  await sheetDrag(c);
  await pushPop(c);

  // ── Nothing beyond the sandbox's own surface ────────────────────────────────
  const after = await realm.evaluate(() => ({ sheets: window.__probe.sheets(), scripts: window.__probe.scripts(), violations: window.__probe.violations }));
  check(`${tag} no CSP violation, style sheet or script added`, after.violations.length === 0 && after.sheets === before.sheets && after.scripts === before.scripts, JSON.stringify({ before, after }));
  check(`${tag} no page error`, errors.length === 0, errors.join('; '));
  if (!reduced) {
    check(`${tag} springs play as sampled linear() curves`, easings.some((e) => e.startsWith('linear(')), easings.join(' | '));
  }
  await page.close();
}

// The app's frame shares the page's process, as it does in Android's WebView. In a process of its own (the
// desktop default) Chromium 130 scrolls the page back and forth under a drag it took over from the frame.
const browser = await chromium.launch({
  args: ['--disable-site-isolation-trials'],
  ...(process.env.WHIM_MOTION_CHROMIUM ? { executablePath: process.env.WHIM_MOTION_CHROMIUM } : {}),
});
console.log(`Chromium ${browser.version()}`);
try {
  for (const theme of [
    { platform: 'ios', scheme: 'light', reduceMotion: false },
    { platform: 'ios', scheme: 'dark', reduceMotion: true },
    { platform: 'android', scheme: 'dark', reduceMotion: false },
    { platform: 'android', scheme: 'light', reduceMotion: true },
  ]) {
    await runTheme(browser, { ...theme, tint: 'purple', fontScale: 1, increaseContrast: false });
  }
  for (const fontScale of [1, 1.35, 2]) await segmentsAtScale(browser, fontScale, TIPS);
  for (const fontScale of [1, 1.35, 2]) await segmentsAtScale(browser, fontScale, PARTS);
  for (const fontScale of [1.3, 1.35, 2]) await buttonPairsAtScale(browser, fontScale);
  for (const fontScale of [1, 1.35, 2]) await keypadAtScale(browser, fontScale);
  for (const fontScale of [1, 1.35, 2]) await largeTextAtScale(browser, fontScale);
  for (const fontScale of [1, 1.35, 2]) await longWordsAtScale(browser, fontScale);
  for (const fontScale of [1, 2]) await clearsTheOrb(browser, fontScale);
  await dragsTheApp(browser);
  await dragsTheSheet(browser);
  await holdsTheAppUnderTheSheet(browser);
  await pansAroundTheHeldApp(browser);
  await dragsTheSheetByItsTop(browser);
  await yieldsUnderTheKeyboard(browser);
  await helloTellsThePan(browser);
  await fitsExactly(browser);
  await dragsDontTap(browser, 'Chromium');
  await realDragsDontTap(browser);
  await dragsWhatIsGone(browser, 'Chromium');
  for (const platform of ['ios', 'android']) {
    for (const reduceMotion of [false, true]) await slidesAKnob(browser, { platform, reduceMotion });
  }
  for (const platform of ['ios', 'android']) {
    for (const reduceMotion of [false, true]) await waitsForTheApp(browser, { platform, reduceMotion });
  }
  await flicksAKnob(browser, 'Chromium');
  await stepsAsATapEnds(browser);
  await letsGoOfTheApp(browser);
  const all = (name) => CHART_LABELS[name].map((_, i) => i);
  const narrow = { short: all('short'), phrases: all('phrases'), words: [0, 2, 4] };
  const phone = await chartLabelsAtScale(browser, { fontScale: 1, width: 360, shown: narrow });
  check('chart labels: a phrase wraps before any label is left out', phone.phrases.some((l) => l.lines === 2), JSON.stringify(phone.phrases));
  await chartLabelsAtScale(browser, { fontScale: 1, width: 600, shown: { short: all('short'), phrases: all('phrases'), words: all('words') } });
  await chartLabelsAtScale(browser, { fontScale: 1, width: 360, resizedFrom: 600, shown: narrow });
  await chartLabelsAtScale(browser, { fontScale: 2, width: 360, shown: { short: [0, 2, 4, 6], phrases: [0, 2, 4], words: [0, 4] } });
} finally {
  await browser.close();
}

/** WebKit: the one named, this Playwright's own, or else the newest other build installed that starts. */
async function launchWebkit() {
  const named = process.env.WHIM_MOTION_WEBKIT;
  if (named) return webkit.launch({ executablePath: named });
  const own = webkit.executablePath();
  const builds = dirname(dirname(own));
  const number = (build) => Number(build.split('-')[1]);
  const others = (existsSync(builds) ? readdirSync(builds) : []).filter((build) => /^webkit-\d+$/.test(build)).sort((a, b) => number(b) - number(a));
  for (const path of [own, ...others.map((build) => join(builds, build, basename(own)))]) {
    if (!existsSync(path)) continue;
    try {
      return await webkit.launch({ executablePath: path });
    } catch (e) {
      console.log(`${path} does not start: ${String(e?.message ?? e).split('\n')[0]}`);
    }
  }
  return null;
}

const safari = await launchWebkit();
if (safari) {
  const engine = `WebKit ${safari.version()}`;
  console.log(engine);
  try {
    await dragsDontTap(safari, engine);
    await dragsWhatIsGone(safari, engine);
    await flicksAKnob(safari, engine);
    for (const reduceMotion of [false, true]) await waitsForTheApp(safari, { platform: 'ios', reduceMotion });
  } finally {
    await safari.close();
  }
}
await rm(dir, { recursive: true, force: true });

if (failures.length > 0) {
  console.error(`\n❌ SDK motion: ${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\n✅ SDK motion: every moment moves with full motion and only fades under Reduce Motion, inside the unchanged sandbox.');
if (!safari) console.log('⚠️  NOT CHECKED on WebKit, which iOS runs: no build of it is installed, so whether a drag taps there is unknown (npx playwright install webkit, or WHIM_MOTION_WEBKIT=<path to a pw_run.sh>).');
