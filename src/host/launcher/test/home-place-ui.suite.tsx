/** Home comes back where it was left (app-launcher, same name): over a phone that scrolls. Home's scroll
 *  view, its grid and each tile's plate measure as a phone lays them out, rows with a wrapped name taller,
 *  and a tile is found where the offset puts it, the one `contentOffset` mounts the view at included. A
 *  `scrollTo` comes late, as on a phone: until the scroll view has carried it out and reported it, every view
 *  measures where it was (`Phone.land`). */
import React from 'react';
import TestRenderer from 'react-test-renderer';
import { Harness } from './harness';
import HomeScreen, { type HomeScreenProps } from '../HomeScreen';
import LauncherRoot from '../LauncherRoot';
import MiniAppView from '../MiniAppView';
import { HomeScroll, homeTop } from '../HomeScroll';
import { AppIndex, type InstalledApp } from '../app-index';
import { StoreAccess } from '../store-access';
import { SEED_VERSION } from '../seed';
import { createMmkvBackend } from '../../version-store/fs/mmkv-backend';
import { AppTile, TilePlate, type AppTileProps } from '../../ui/AppTile';
import { appAnchor, SheetAnchors } from '../../ui/SheetAnchor';
import { ToastHost } from '../../ui/Toast';
import { ICON_PATHS } from '../../../design/icons/paths';
import type { TileGlyph } from '../tile-identity';
import { resetNativeStorage } from './native-storage';
import { accessibilitySettings, emitAccessibility, hardwareBack, openLink, windowMetrics } from './native-host';
import { elapse, elapseSprings, holdAnimations, measuring } from './native-reanimated';
import { boundWebView, button, captureTimeouts, hostType, press, renderScreen, unmountScreen } from './react-screen';
import { COPY } from '../copy';
import { appLinkFor } from '../app-link';
import { homeProps } from './home-rig';
import { hasInstalled, resultEvent, settle, waitFor, withLauncher, type sseStream } from './rendered-launcher';
import { startBuild, streamingServer } from './prompt-flow-ui.suite';
import { pageOpacity, paint, seenIn } from './app-morph-ui.suite';

type Tree = TestRenderer.ReactTestRenderer;
type Node = TestRenderer.ReactTestInstance;
type Element = React.ReactElement<Record<string, unknown>>;

const GLYPHS = Object.keys(ICON_PATHS) as TileGlyph[];
const COUNT = 30;
/** Every third app's name wraps. */
const wraps = (name: string) => Number(name.split(' ')[1]) % 3 === 0;
const appAt = (n: number): InstalledApp => ({ id: `a${n}`, name: `App ${n}`, createdAt: COUNT - n, lineageId: 'main', tint: 'ocean', icon: GLYPHS[n], record: { appId: `a${n}`, name: `App ${n}`, manifest: { capabilities: [] } } });
const APPS = Array.from({ length: COUNT }, (_, n) => appAt(n));

const GRID_TOP = 150;
const PLATE = 64;
const ROW = 100;
const WRAPPED = 16;
const PAD = 16;

/** The phone's own side of Home: where its scroll view is, and where everything in it is laid out. */
class Phone {
  /** The room the grid has on the screen. */
  room = 400;
  /** How much higher than it stays the whole of Home is laid out: a phone does so at first. */
  lift = 0;
  offset = 0;
  /** What JS scrolled it to since the last look. */
  scrolls: number[] = [];
  /** Where it was last sent and has not gone yet. A platform carries `scrollTo` out after the commit that
   *  asked for it is on the screen (Android on a later frame), then commits the offset, which is the one
   *  every `measure` reads, and then reports it. */
  private sent: number | null = null;
  private tiles: readonly AppTileProps[] = [];

  /** The grid is laid out again as `tree` has it now. */
  relay(tree: Tree): void {
    this.tiles = tree.root.findAllByType(AppTile).map((n) => n.props as AppTileProps);
  }
  /** Each tile's top in the grid, by glyph, and the grid's height. */
  private layout() {
    const tops = new Map<string, number>();
    let y = PAD;
    for (let i = 0; i < this.tiles.length; i += 4) {
      const row = this.tiles.slice(i, i + 4);
      for (const t of row) tops.set(t.glyph, y);
      y += ROW + (row.some((t) => (t.labelLines ?? 1) > 1) ? WRAPPED : 0);
    }
    return { tops, height: y + PAD };
  }
  /** The phone carries out what it was sent to, and says so; again, if that sends it on. */
  async land(tree: Tree): Promise<void> {
    while (this.sent !== null) {
      const y = this.sent;
      this.sent = null;
      await report(tree, this, y);
    }
  }
  get end(): number {
    return this.layout().height - this.room;
  }
  /** Where `app`'s plate is on the screen, by the layout of this moment. */
  topOf(app: InstalledApp): number {
    return GRID_TOP - this.lift - this.offset + (this.layout().tops.get(app.icon!) ?? NaN);
  }
  readonly rectOf = (node: unknown) => {
    const { element } = node as { element: Element };
    const at = (pageX: number, pageY: number, width: number, height: number) => ({ x: 0, y: 0, width, height, pageX, pageY });
    const kids = React.Children.toArray(element.props.children as React.ReactNode) as Element[];
    if (String(element.type) === 'ScrollView') return at(0, GRID_TOP - this.lift, 390, this.room);
    if (kids.some((kid) => kid.type === AppTile)) return at(0, GRID_TOP - this.lift - this.offset, 390, this.layout().height);
    const plate = kids.find((kid) => kid.type === TilePlate);
    const top = plate && this.layout().tops.get(plate.props.glyph as string);
    if (top !== undefined) return at(112, GRID_TOP - this.lift - this.offset + top, PLATE, PLATE);
    return element.props.collapsable === false && kids.some((kid) => kid.props?.pointerEvents === 'box-none') ? at(0, 20, 390, 824) : undefined;
  };
  readonly mock = (element: React.ReactElement) => {
    const { props } = element as Element;
    const tiles = (React.Children.toArray(props.children as React.ReactNode) as Element[]).filter((kid) => kid.type === AppTile);
    if (tiles.length > 0) this.tiles = tiles.map((kid) => kid.props as unknown as AppTileProps);
    const start = props.contentOffset as { y: number } | undefined;
    if (start) {
      this.offset = start.y;
      this.sent = null;
    }
    const view = { element };
    return {
      ...view,
      measure: (done: (...at: number[]) => void) => {
        const at = this.rectOf(view);
        if (at) done(at.x, at.y, at.width, at.height, at.pageX, at.pageY);
      },
      scrollTo: ({ y }: { y: number }) => {
        this.sent = y;
        this.scrolls.push(y);
      },
    };
  };
}

const scrollOf = (tree: Tree): Node => tree.root.findByType(HomeScroll).findAll((n) => hostType(n) === 'ScrollView')[0];
/** The scroll view reports where it is, as both platforms do after any scroll. */
const report = (tree: Tree, phone: Phone, y = phone.offset) =>
  TestRenderer.act(async () => {
    phone.offset = y;
    scrollOf(tree).props.onScroll({ nativeEvent: { contentOffset: { x: 0, y } } });
  });
async function drag(tree: Tree, phone: Phone, y: number): Promise<void> {
  await TestRenderer.act(async () => scrollOf(tree).props.onScrollBeginDrag());
  await report(tree, phone, y);
}
/** The phone lays the names out, and says how many lines each took. */
async function layNames(tree: Tree, phone: Phone): Promise<void> {
  const names = tree.root.findAll((n) => hostType(n) === 'Text' && typeof n.props.onTextLayout === 'function');
  await TestRenderer.act(async () => {
    for (const n of names) n.props.onTextLayout({ nativeEvent: { lines: wraps(String(n.props.children)) ? [{}, {}] : [{}] } });
  });
  await settle();
  phone.relay(tree);
}
const gridSeen = (tree: Tree) => {
  const [grid] = tree.root.findByType(HomeScroll).findAll((n) => hostType(n) === 'View' && n.props.collapsable === false && n.findAllByType(AppTile).length > 0);
  return !([grid.props.style].flat(9) as ({ opacity?: number } | null)[]).some((s) => s?.opacity === 0);
};

/** Home with `place`, its names laid out if nothing is known of them yet, and where it was scrolled to,
 *  unless the test lets the scroll `land` itself. */
async function homeAt(phone: Phone, over: Partial<HomeScreenProps>, land = true) {
  const wrap = (more: Partial<HomeScreenProps>) => (
    <ToastHost><SheetAnchors><HomeScreen {...homeProps({ apps: APPS, ...over, ...more })} /></SheetAnchors></ToastHost>
  );
  phone.scrolls = [];
  const tree = await renderScreen(wrap({}), { createNodeMock: phone.mock });
  if (land) await phone.land(tree);
  const update = async (more: Partial<HomeScreenProps>) => {
    await TestRenderer.act(async () => tree.update(wrap(more)));
    await phone.land(tree);
  };
  return { tree, update };
}
/** A place the person scrolled to `y`, or to the grid's end, and left. */
async function leftAt(y: number | 'end') {
  const place = homeTop();
  const phone = new Phone();
  const { tree } = await homeAt(phone, { place });
  await layNames(tree, phone);
  await drag(tree, phone, y === 'end' ? phone.end : y);
  await unmountScreen(tree);
  return { place, phone };
}

/** The launcher over `COUNT` apps on a phone, its names laid out, its timers held. */
async function inLauncher(body: (tree: Tree, phone: Phone) => Promise<void>, onRender: (tree: Tree, phone: Phone) => void = () => undefined): Promise<void> {
  resetNativeStorage();
  const index = new AppIndex(createMmkvBackend('whim.launcher'));
  index.markSeeded(SEED_VERSION);
  for (const app of [...APPS].reverse()) index.put(app);
  const { activeLaunch } = StoreAccess.prototype;
  StoreAccess.prototype.activeLaunch = async (target) => ({ app: target, source: `window.__WHIM_APP_MODULE__ = { id: "${target.id}" };`, versionId: 'g1' });
  const phone = new Phone();
  measuring.rectOf = phone.rectOf;
  const clock = captureTimeouts();
  const drawn: { tree?: Tree } = {};
  const tree = await renderScreen(
    <React.Profiler id="launcher" onRender={() => { if (drawn.tree) onRender(drawn.tree, phone); }}><LauncherRoot deviceLocale={() => 'en-US'} /></React.Profiler>,
    { createNodeMock: phone.mock },
  );
  drawn.tree = tree;
  try {
    await waitFor(() => tree.root.findAllByType(AppTile).length === COUNT, 'Home with its apps');
    await layNames(tree, phone);
    await body(tree, phone);
  } finally {
    await unmountScreen(tree);
    clock.restore();
    measuring.rectOf = null;
    StoreAccess.prototype.activeLaunch = activeLaunch;
  }
}
/** The screen, as the app over it is drawn in it. */
const SCREEN = { x: 0, y: 0, w: 390, h: 844 };
const TILE_X = 112;
/** How far the app is, top and bottom, from the one way between the screen and a tile at `top`: none of it
 *  is anywhere but on that way, as far along it as its sides say. */
function offTheWay(tree: Tree, top: number): number {
  const s = seenIn(boundWebView(tree));
  const k = 1 - s.x / TILE_X;
  return Math.max(Math.abs(s.y - top * (1 - k)), Math.abs(s.y + s.h - (top + PLATE + (SCREEN.h - top - PLATE) * k)));
}
const isWhole = (tree: Tree) => {
  const { x, y, w, h } = seenIn(boundWebView(tree));
  return JSON.stringify({ x, y, w, h }) === JSON.stringify(SCREEN) && pageOpacity(tree) === 1;
};

export async function runHomePlaceUiTests(h: Harness): Promise<void> {
  await h.test('M3: an app opened from a scrolled Home goes back into the very tile it came from: Home is mounted again at the offset it was left at, its rows at their heights from the first commit, and nothing scrolls it', async () => {
    let firstBack: { seen: boolean; top: number } | null = null;
    let watching = false;
    await inLauncher(async (tree, phone) => {
      await drag(tree, phone, 300);
      const from = phone.topOf(APPS[17]);
      h.ok(from > GRID_TOP && from < GRID_TOP + phone.room, `the tile is in view (${from})`);
      await TestRenderer.act(async () => tree.root.findAll((n) => hostType(n) === 'Pressable' && n.props.accessibilityLabel === 'App 17')[0].props.onPress());
      await settle();
      h.eq([tree.root.findAllByType(HomeScreen).length, tree.root.findAllByType(MiniAppView).length], [0, 1], 'the app covers the screen and Home has gone');
      phone.offset = 0;
      phone.scrolls = [];
      watching = true;
      const release = holdAnimations();
      await TestRenderer.act(async () => { hardwareBack(); });
      h.eq(firstBack, { seen: true, top: from }, 'the first commit of Home has its tile where it was tapped, and shows it');
      await TestRenderer.act(async () => { elapse(16); elapseSprings(16); });
      h.ok(!isWhole(tree), 'and the app sets out on the first frame: it waits for no scroll');
      for (let i = 0; i < 20; i++) await TestRenderer.act(async () => { elapse(16); elapseSprings(16); });
      await TestRenderer.act(async () => release());
      h.eq([tree.root.findAllByType(MiniAppView).length, phone.topOf(APPS[17]), phone.scrolls], [0, from, []], 'the app has gone into it, and no scroll was made on the way');
    }, (tree, phone) => {
      if (!watching || firstBack !== null || tree.root.findAllByType(HomeScreen).length === 0) return;
      firstBack = { seen: gridSeen(tree), top: phone.topOf(APPS[17]) };
    });
  });

  /** An app opened with no tile over a Home scrolled to `from`, painted, and left. */
  const leaveLinked = async (tree: Tree, phone: Phone, app: InstalledApp, from: number, before: () => void = () => undefined) => {
    await drag(tree, phone, from);
    await TestRenderer.act(async () => openLink(appLinkFor(app.id)));
    await waitFor(() => tree.root.findAllByType(MiniAppView).length === 1, 'the app');
    await paint(tree);
    phone.scrolls = [];
    const release = holdAnimations();
    before();
    await TestRenderer.act(async () => { hardwareBack(); });
    return release;
  };
  const frame = () => TestRenderer.act(async () => { elapse(16); elapseSprings(16); });

  await h.test('M3: with its tile out of view, above or below, the app stays whole until the scroll Home makes to it has come through, then goes straight into it; a scroll that never comes is waited for 400 ms', async () => {
    for (const { app, from, late } of [{ app: APPS[1], from: 500, late: 1 }, { app: APPS[1], from: 500, late: 6 }, { app: APPS[29], from: 0, late: 3 }]) {
      await inLauncher(async (tree, phone) => {
        const release = await leaveLinked(tree, phone, app, from);
        const name = `${app.name}, ${late} frames late`;
        for (let i = 0; i < late; i++) {
          await frame();
          h.ok(isWhole(tree), `${name}: the app covers a Home still to be scrolled (frame ${i + 1}: ${JSON.stringify(seenIn(boundWebView(tree)))})`);
        }
        await phone.land(tree);
        const top = phone.topOf(app);
        h.ok(phone.scrolls.length === 1 && top >= GRID_TOP && top + PLATE <= GRID_TOP + phone.room, `${name}: Home has its tile in view, by one scroll (${top}, ${phone.scrolls.join(' ')})`);
        const off: number[] = [];
        let moved = 0;
        for (let i = 0; i < 20; i++) {
          await frame();
          if (!isWhole(tree)) moved += 1;
          off.push(Math.round(offTheWay(tree, top)));
        }
        h.ok(moved >= 19 && Math.max(...off) === 0, `${name}: then it sets out, and no frame is off its way to the tile (${moved} moving; ${off.join(' ')})`);
        await TestRenderer.act(async () => release());
        h.eq(tree.root.findAllByType(MiniAppView).length, 0, `${name}: and is in it`);
      });
    }
    await inLauncher(async (tree, phone) => {
      const release = await leaveLinked(tree, phone, APPS[1], 500);
      let waited = 0;
      while (waited < 60 && isWhole(tree)) {
        await frame();
        waited += 1;
      }
      h.ok(Math.abs(waited * 16 - 400) <= 32, `a scroll that never comes through holds the app ${waited * 16} ms`);
      await TestRenderer.act(async () => release());
      h.eq([tree.root.findAllByType(MiniAppView).length, tree.root.findAllByType(HomeScreen).length], [0, 1], 'and the launch still ends on Home');
    });
  });

  await h.test('M3: Home drawn afresh is laid out higher at first, by a status bar and a navigation bar: the app stays whole until it is where it was, then goes straight into its tile; a Home that has changed its layout for good is not waited for long', async () => {
    await inLauncher(async (tree, phone) => {
      for (const { lift, room, why } of [{ lift: 117, room: 517, why: 'laid out higher at first' }, { lift: 0, room: 340, why: 'changed for good' }]) {
        const release = await leaveLinked(tree, phone, APPS[1], 20, () => { Object.assign(phone, { lift, room }); });
        const top = GRID_TOP - 20 + PAD;
        await frame();
        h.ok(isWhole(tree), `${why}: whole at first (${JSON.stringify(seenIn(boundWebView(tree)))})`);
        if (lift > 0) {
          await frame();
          h.ok(isWhole(tree), `${why}: and until it is in its place`);
          Object.assign(phone, { lift: 0, room: 400 });
          await TestRenderer.act(async () => scrollOf(tree).props.onLayout({}));
        } else {
          await waitFor(() => tree.root.findByType(HomeScroll).props.settled === true, 'a few frames of it');
        }
        const off: number[] = [];
        for (let i = 0; i < 12; i++) {
          await frame();
          off.push(Math.round(offTheWay(tree, top)));
        }
        h.ok(!isWhole(tree) && Math.max(...off) === 0, `${why}: then straight into its tile (${off.join(' ')})`);
        await TestRenderer.act(async () => release());
        h.eq(tree.root.findAllByType(MiniAppView).length, 0, `${why}: and is in it`);
      }
    });
  });

  await h.test('M3: the text size changed while the app was open: the app stays whole until Home’s names are laid out and the scroll to its tile has come through', async () => {
    try {
      await inLauncher(async (tree, phone) => {
        const app = APPS[29];
        await drag(tree, phone, phone.end);
        await TestRenderer.act(async () => tree.root.findAll((n) => hostType(n) === 'Pressable' && n.props.accessibilityLabel === app.name)[0].props.onPress());
        await settle();
        await paint(tree);
        windowMetrics.fontScale = 1.2;
        const release = holdAnimations();
        await TestRenderer.act(async () => { hardwareBack(); });
        const whole: boolean[] = [];
        for (let i = 0; i < 9; i++) {
          await frame();
          whole.push(isWhole(tree));
          if (i === 3) await layNames(tree, phone);
        }
        h.eq(whole.filter((w) => !w).length, 0, 'whole over a Home that is not laid out, and then not scrolled');
        await phone.land(tree);
        const top = phone.topOf(app);
        const off: number[] = [];
        for (let i = 0; i < 10; i++) {
          await frame();
          off.push(Math.round(offTheWay(tree, top)));
        }
        h.ok(!isWhole(tree) && Math.max(...off) === 0, `then straight into its tile (${off.join(' ')})`);
        await TestRenderer.act(async () => release());
      });
    } finally {
      windowMetrics.fontScale = 1;
    }
  });

  await h.test('M3 under Reduce Motion: the app fades only once Home has come to its tile, so no scroll is seen through it', async () => {
    accessibilitySettings.reduceMotion = true;
    try {
      await inLauncher(async (tree, phone) => {
        await TestRenderer.act(async () => emitAccessibility('reduceMotionChanged', true));
        const release = await leaveLinked(tree, phone, APPS[1], 500);
        for (let i = 0; i < 4; i++) await frame();
        h.eq(pageOpacity(tree), 1, 'whole while Home has not scrolled');
        await phone.land(tree);
        for (let i = 0; i < 4; i++) await frame();
        h.ok(pageOpacity(tree) < 1 && pageOpacity(tree) > 0, `then it fades (${pageOpacity(tree).toFixed(2)})`);
        await TestRenderer.act(async () => release());
        h.eq(tree.root.findAllByType(MiniAppView).length, 0, 'and has gone');
      });
    } finally {
      accessibilitySettings.reduceMotion = false;
      await TestRenderer.act(async () => emitAccessibility('reduceMotionChanged', false));
    }
  });

  await h.test('Home left at its end comes back there, though its first frames have more room (no safe area yet) and Android moves it up for them; once the person drags it is theirs', async () => {
    const { place, phone } = await leftAt('end');
    const end = phone.offset;
    h.ok(end > 500 && place.offset === end, `its end is what is kept (${place.offset})`);
    phone.room = 500;
    const { tree } = await homeAt(phone, { place }, false);
    await report(tree, phone, phone.end);
    phone.room = 400;
    await TestRenderer.act(async () => scrollOf(tree).props.onLayout({}));
    await phone.land(tree);
    h.eq([phone.offset, phone.end], [end, end], 'with its own room back, it is at the end again');
    await drag(tree, phone, 120);
    await TestRenderer.act(async () => scrollOf(tree).props.onLayout({}));
    await phone.land(tree);
    h.eq([phone.offset, place.offset], [120, 120], 'a drag is never fought');
    await unmountScreen(tree);
  });

  await h.test('Apps deleted meanwhile: an offset past the grid’s end stops at the end; a grid that fits goes to its top', async () => {
    const { place, phone } = await leftAt(500);
    const fewer = await homeAt(phone, { place, apps: APPS.slice(0, 20) });
    h.ok(phone.end > 0 && phone.offset === phone.end, `at the end (${phone.offset} of ${phone.end})`);
    await unmountScreen(fewer.tree);
    const few = await homeAt(phone, { place, apps: APPS.slice(0, 8) });
    h.eq(phone.offset, 0, 'at the top');
    await unmountScreen(few.tree);
  });

  await h.test('The tile an app goes back into is brought into view when the grid no longer has it there, before anything is drawn; one in view moves nothing', async () => {
    const { place, phone } = await leftAt(500);
    const { tree, update } = await homeAt(phone, { place, show: appAnchor('a1') });
    const top = phone.topOf(APPS[1]);
    h.ok(phone.scrolls.length === 1 && top >= GRID_TOP && top + PLATE <= GRID_TOP + phone.room, `scrolled once, to have it whole (${top})`);
    await report(tree, phone);
    phone.scrolls = [];
    await update({ show: appAnchor('a2') });
    h.eq(phone.scrolls, [], 'its neighbour is there already');
    await update({ show: appAnchor('a28') });
    h.ok(phone.topOf(APPS[28]) + PLATE <= GRID_TOP + phone.room, 'one far down is brought up too');
    await unmountScreen(tree);
  });

  await h.test('A search comes back with Home, its tiles where they were; it ends when it hides the tile Home is to show', async () => {
    const place = homeTop();
    const phone = new Phone();
    const field = (tree: Tree) => tree.root.findAll((n) => hostType(n) === 'TextInput')[0];
    const names = (tree: Tree) => tree.root.findAllByType(AppTile).map((n) => n.props.name as string);
    const first = await homeAt(phone, { place });
    await TestRenderer.act(async () => field(first.tree).props.onChangeText('App 2'));
    const found = names(first.tree);
    await unmountScreen(first.tree);
    const back = await homeAt(phone, { place, show: appAnchor('a22') });
    h.eq([field(back.tree).props.value, names(back.tree)], ['App 2', found], 'the words and what they found');
    await back.update({ show: appAnchor('a7') });
    h.eq([field(back.tree).props.value, names(back.tree).length], ['', COUNT], 'the whole grid, with the tile');
    await unmountScreen(back.tree);
  });

  await h.test('At another text size the rows are others: Home starts at its top', async () => {
    const { place, phone } = await leftAt(500);
    windowMetrics.fontScale = 1.2;
    try {
      const { tree } = await homeAt(phone, { place });
      h.eq([phone.offset, place.offset], [0, 0], 'the old offset is given up');
      await unmountScreen(tree);
    } finally {
      windowMetrics.fontScale = 1;
    }
  });

  await h.test('In the shell, Home has the tile of the run its sheet shows, then of the app it made; and Settings leaves it mounted', async () => {
    const streams: ReturnType<typeof sseStream>[] = [];
    await withLauncher({ server: streamingServer(streams) }, async ({ tree }) => {
      const home = () => tree.root.findByType(HomeScreen);
      const mounted = home().findByType(HomeScroll);
      await press(button(tree, COPY.settingsTitle));
      await TestRenderer.act(async () => { hardwareBack(); });
      h.ok(home().findByType(HomeScroll) === mounted, 'the same grid after Settings');
      h.eq(home().props.show, undefined, 'nothing to show on its own');
      await startBuild(tree, 'A tea timer');
      h.ok(String(home().props.show).startsWith('tile:'), 'the run being made');
      await TestRenderer.act(async () => { streams[0].push(resultEvent('Tea Timer')); streams[0].end(); });
      await waitFor(() => hasInstalled(tree, 'Tea Timer'), 'the app');
      await waitFor(() => String(home().props.show).startsWith('app:'), 'the app it made');
      h.ok(home().props.place !== undefined, 'kept by the shell');
    });
  });
}
