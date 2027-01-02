/**
 * HomeScreen — "Your apps" (app-launcher "The home grid orders and lays out apps for every text
 * size", "Tiles show their state", "Tile menus follow the tile's state"; system.md §3.2, §9;
 * design-system-v1 tasks 15.1–15.5). The title and the settings button, the grid of tiles (four
 * columns of 64 pt tiles, three from 135% text, a list of rows from 200%), a search field from 13
 * apps, the live offline notice, and the composer bar at the bottom.
 *
 * What the grid holds and in what order is `grid-composition.ts`; the rows a long-press offers are
 * `tile-menus.ts`; this file draws them and routes what the person chooses. Delete and Discard hide
 * at once and offer Undo (`soft-delete.ts` owns the windows, `LauncherRoot` the stores). "Make a copy"
 * asks `CopyQuestionSheet` only when the copy can copy data and the app has saved some. Share link
 * opens the platform share sheet with the app's link. No native alert anywhere. The grid's motion (system.md §4.4): its first
 * appearance after launch rises in, staggered (M17); a deleted tile leaves and its neighbours reflow,
 * and Undo plays it back (M18); a delivered ghost turning into its tile (M4) is the tile's own.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Share, useWindowDimensions, View } from 'react-native';
import type { ViewInstance } from 'react-native';
import { LAYOUT, SPACE } from '../../design/tokens';
import { haptics } from '../haptics';
import { log } from '../logging';
import { CHANNELS } from '../logging/channels';
import { messageOf } from '../logging/message-of';
import { ContextMenu, type MenuAnchor, type MenuRow } from '../ui/ContextMenu';
import { AppTile, type TileEntrance, type TilePresence } from '../ui/AppTile';
import { drawsName, gridLayout, LABEL_MEASURE_BUDGET_MS, labelsMeasured, rowLabelLines, type GridLayout, type LabelCell, type MeasuredLabels } from '../ui/AppTile-geometry';
import { Chip } from '../ui/Chip';
import { Ember, RESTING_ACTIVITY } from '../ui/Ember';
import { Notice } from '../ui/Notice';
import { Text } from '../ui/Text';
import { TextField } from '../ui/TextField';
import { useToast } from '../ui/Toast';
import { useTokens } from '../ui/tokens';
import { makeStyles, staggerDelay } from '../ui/tokens-pure';
import type { InstalledApp } from './app-index';
import type { FlickerPulse } from './home-live';
import { isAppBusy, type AppBusyMap } from './app-busy';
import { appLinkFor } from './app-link';
import { ComposerBar } from './ComposerBar';
import { appAnchor, tileAnchor } from '../ui/SheetAnchor';
import { COPY, deletedToast, discardedManyToast, tileOlderLine } from './copy';
import { CopyQuestionSheet, useQuestionGone } from './CopyQuestionSheet';
import { CustomizeTileSheet } from './CustomizeTileSheet';
import { copyFailure } from './fork-op';
import { sharesDataWith } from './history-logic';
import { cellKey, cellName, composeGrid, searchCells, SEARCH_FROM_APPS, type GridCell } from './grid-composition';
import { PROTOCOL_LEVEL } from './wire-headers';
import { HomeHeader } from './HomeHeader';
import { homeTop, HomeScroll, keepPlace, placeAt, type GridSize, type HomePlace } from './HomeScroll';
import { OlderAttemptsSheet } from './OlderAttemptsSheet';
import type { PendingBuildRecord } from './pending-builds';
import type { PendingPurgeStore } from './pending-purge';
import { EDGE_FADE_HEIGHT, ScrollEdgeFade } from './ScrollEdgeFade';
import type { ForkOptions } from './store-access';
import { menuFor, type MenuAction } from './tile-menus';
import { tileOf, type TileIdentity } from './tile-identity';

export interface HomeScreenProps {
  apps: InstalledApp[];
  /** Every in-flight, failed or stopped attempt, NEWEST FIRST, straight from `PendingBuildStore.list()`.
   *  A record with `editingAppId` is a change in flight on that app and decorates its tile. */
  pending?: readonly PendingBuildRecord[];
  /** The armed purges: an app or an attempt with one is waiting out its Undo window and is not shown
   *  (an attempt only the run its Discard named: a later run of the same id shows). */
  purges?: Pick<PendingPurgeStore, 'has' | 'hidesAttempt'>;
  /** Which apps have an open or copy running right now (`app-busy.ts`), by app id. Such a tile reads
   *  busy and opens no menu. Omitted = nothing is in flight. */
  appBusy?: AppBusyMap;
  /** The session says the server cannot be reached: the live notice shows. False while unknown. */
  offline?: boolean;
  /** Ids of attempts waiting for a free spot, which show "Waiting…" instead of "Making…". */
  queued?: ReadonlySet<string>;
  /** The stream's activity, 0–1, per attempt id: the ember on a tile being made or changed follows it. */
  activity?: Readonly<Record<string, number>>;
  /** The attempts whose stream stalled (no progress event for 40 s): their tile's light is stuck. */
  stalled?: ReadonlySet<string>;
  /** Each attempt's arrival pulse: its tile's light flickers with it. */
  flicker?: Readonly<Record<string, FlickerPulse>>;
  /** Whether "Make a copy" can copy the data (`StoreAccess.canCopyData`). When false the copy is made
   *  fresh at once and no question is asked. */
  canCopyData?: boolean;
  /** Whether the app has saved any data (`StoreAccess.hasSavedData`), asked before the copy question
   *  when the copy can copy data: an app with nothing saved is copied fresh at once, unasked
   *  (copy-app-data ruling 3). Resolves `null` when the app is busy and nothing should happen.
   *  Omitted = it has, so the question is asked. */
  hasSavedData?: (app: InstalledApp) => Promise<boolean | null>;
  /** The description typed so far in the describe sheet, shown in the composer bar. */
  draft?: string;
  /** Opens the app; `fromTile` when its tile was tapped (or its menu's Open chosen), which it grows
   *  out of (M2). */
  onOpen: (app: InstalledApp, fromTile?: boolean) => void;
  /** Makes the copy. Resolves the new entry; resolves `null` when a copy of this app is already
   *  running; rejects when the copy could not be made (nothing was created). */
  onFork: (app: InstalledApp, opts: ForkOptions) => Promise<InstalledApp | null>;
  /** Delete: hide the app and arm its purge. The toast's Undo calls `onUndoDelete`, which answers
   *  whether the app was restored; the toast ending (however) calls `onSettleDelete`, which
   *  completes the purge. Throws when it could not be armed: nothing is hidden, and Home says so. */
  onDelete: (app: InstalledApp) => void;
  onUndoDelete: (app: InstalledApp) => boolean;
  onSettleDelete: (app: InstalledApp) => void;
  /** Discard: hide these attempts and arm their purges, all or none; Undo, the toast's end and a
   *  failure as for Delete. */
  onDiscard: (recs: readonly PendingBuildRecord[]) => void;
  onUndoDiscard: (recs: readonly PendingBuildRecord[]) => boolean;
  onSettleDiscard: (recs: readonly PendingBuildRecord[]) => void;
  /** Opens the app's History. */
  onHistory: (app: InstalledApp) => void;
  /** "Change it": opens the describe sheet scoped to this app. */
  onPromptAgain: (app: InstalledApp) => void;
  /** The composer bar, or an idea chip (its words): opens the describe sheet. */
  onCreate: (idea?: string) => void;
  onSettings: () => void;
  /** __DEV__ entry: long-press the title to reach the containment/bridge probe surface. */
  onOpenDevProbe?: () => void;
  /** A tile being made, failed or stopped: its page. Details, What happened and Update Whim use it too. */
  onOpenPending?: (rec: PendingBuildRecord) => void;
  /** Stop: aborts the run and ends the record. */
  onCancelPending?: (rec: PendingBuildRecord) => void;
  /** Try again on a failed or stopped attempt. */
  onRetryPending?: (rec: PendingBuildRecord) => void;
  /** "Customize tile": store this tile as the app's override. */
  onCustomizeTile: (app: InstalledApp, tile: TileIdentity) => void;
  /** "Use the original tile": drop the override. */
  onResetTile: (app: InstalledApp) => void;
  /** M17: this is the grid's first appearance since the shell started. Once the grid shows, its tiles
   *  rise in, staggered, and `onAppeared` tells the shell, which passes false from then on. Omitted:
   *  the grid is simply there. */
  firstAppearance?: boolean;
  onAppeared?: () => void;
  /** Where Home was left, kept by the shell while Home is not drawn: it comes back there. Omitted: it
   *  starts at its top, and nothing is kept. */
  place?: HomePlace;
  /** The place (`SheetAnchor`) Home is to have in view: the tile an app goes back into, or the one a run's
   *  sheet does. Home scrolls to it, at once, when the grid no longer has it in view, and a search that
   *  hides it ends. */
  show?: string;
  /** The native launch screen still covers Home: a first appearance waits until it has gone. */
  covered?: boolean;
}

const styles = makeStyles((t) => ({
  root: { flex: 1, backgroundColor: t.colors.bg },
  gutter: { paddingHorizontal: LAYOUT.gutter, paddingBottom: SPACE[3] },
  listArea: { flex: 1 },
  grid: { flexDirection: 'row' as const, flexWrap: 'wrap' as const },
  list: { flexDirection: 'column' as const },
  gridEnd: { paddingBottom: SPACE[4] },
  empty: { flexGrow: 1, alignItems: 'center' as const, justifyContent: 'center' as const, paddingHorizontal: LAYOUT.gutter, gap: SPACE[3] },
  chips: { alignItems: 'center' as const, gap: SPACE[2], marginTop: SPACE[2] },
  centred: { textAlign: 'center' as const },
  unmeasured: { opacity: 0 },
}));

/** The lines each grid name took at one text size, and whether every name the grid first held has
 *  reported, after which the grid shows. */
interface LabelLines {
  fontScale: number;
  lines: MeasuredLabels;
  shown: boolean;
  /** Lines reported once the grid shows that change a row's block: they wait for one commit drawn with
   *  the tiles' reflow off, so the correction lands at once rather than riding a reflow. */
  waiting: MeasuredLabels | null;
  /** How many of those corrections have landed at this text size. */
  corrections: number;
}

const freshLabels = (fontScale: number): LabelLines => ({ fontScale, lines: {}, shown: false, waiting: null, corrections: 0 });

const sameRows = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((n, i) => n === b[i]);

/** M17, the grid's first appearance: waiting for the grid to show, its tiles (by key) rising in, or
 *  done — every tile risen, or a touch finished it. */
type Entrance = { phase: 'hold' } | { phase: 'rising'; keys: ReadonlySet<string> } | { phase: 'done' };

/** M18: an app's tile still leaving after Delete, or coming back after an Undo that came once it had gone. */
type Departure = 'leaving' | 'returning';

interface OpenMenu {
  cell: GridCell;
  anchor: MenuAnchor;
  open: boolean;
}

/** `hasSavedData` when none is given: not knowing means asking. */
const savedUnknown = (): Promise<boolean> => Promise.resolve(true);

/** The name a cell's tile draws: the older cell has none of its own. */
const tileName = (cell: GridCell) => (cell.kind === 'older' ? '' : cellName(cell));

/** The attempt a menu action acts on: the cell's own, or the change in flight on an app. */
function attemptOf(cell: GridCell): PendingBuildRecord | undefined {
  if (cell.kind === 'attempt') return cell.rec;
  return cell.kind === 'app' ? cell.rebuild : undefined;
}

/** The places a cell's tile is registered as (`SheetAnchor`): its app's, which the app grows out of
 *  and goes back into (M2, M3), and the run in flight's, whose making sheet does (M5). */
function placesOf(cell: GridCell, live: PendingBuildRecord | undefined): readonly string[] {
  const places = cell.kind === 'app' ? [appAnchor(cell.app.id)] : [];
  return live ? [...places, tileAnchor(live.id)] : places;
}

/**
 * The name block under each plate is as many lines as the longest name of its row (#218): a row with
 * no wrapped name has no empty line, and one that has gives every name the same block, so the state
 * lines sit level. The lines are measured, so a text size starts again with none; until every name
 * has reported once the grid is laid out but not `shown`, so no row's state lines, nor the rows
 * under it, move in view. A cell that arrives later settles its row as it appears, at once: a name
 * reporting once the grid shows that changes its row's block waits for a commit drawn with the tiles'
 * reflow off (`quiet`), then lands, so only an arrival or a departure itself moves the tiles. The lines
 * known when Home was last taken down hold from the first frame (`HomePlace`). A name that never
 * reports holds the grid back for `LABEL_MEASURE_BUDGET_MS` at most, then it shows anyway.
 */
function useRowLabels(cells: readonly GridCell[], layout: GridLayout, size: GridSize, place: HomePlace) {
  const { fontScale } = size;
  const labelCells: LabelCell[] = cells.map((cell) => ({ key: cellKey(cell), named: drawsName(tileName(cell)) }));
  const [labels, setLabels] = useState<LabelLines>(() => {
    const { lines } = placeAt(place, size);
    return { ...freshLabels(fontScale), lines, shown: labelsMeasured(labelCells, lines) };
  });
  const measured = labels.fontScale === fontScale ? labels.lines : {};
  const measure = (key: string, lines: number) =>
    setLabels((was) => {
      const current = was.fontScale === fontScale ? was : freshLabels(fontScale);
      const known = current.waiting ?? current.lines;
      if (known[key] === lines) return current;
      const next = { ...known, [key]: lines };
      const moves = layout.kind === 'grid' && !sameRows(rowLabelLines(labelCells, layout.columns, current.lines), rowLabelLines(labelCells, layout.columns, next));
      if (current.waiting !== null || (current.shown && moves)) return { ...current, waiting: next };
      return { ...current, lines: next, shown: current.shown || labelsMeasured(labelCells, next) };
    });
  useEffect(() => {
    if (labels.fontScale === fontScale) keepPlace(place, size, { lines: labels.waiting ?? labels.lines });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [labels, place, fontScale, size.width]);
  const quiet = labels.fontScale === fontScale && labels.waiting !== null;
  // The commit with the reflow off has been drawn: the waiting lines land.
  useEffect(() => {
    if (!quiet) return;
    setLabels((was) => (was.waiting === null ? was : { ...was, lines: was.waiting, waiting: null, corrections: was.corrections + 1 }));
  }, [quiet]);
  const settles = `${fontScale}:${labels.fontScale === fontScale ? labels.corrections : 0}`;
  const shown = layout.kind === 'list' || (labels.fontScale === fontScale && labels.shown) || labelsMeasured(labelCells, measured);
  useEffect(() => {
    if (shown) return undefined;
    const budget = setTimeout(
      () => setLabels((was) => ({ ...(was.fontScale === fontScale ? was : freshLabels(fontScale)), shown: true })),
      LABEL_MEASURE_BUDGET_MS,
    );
    return () => clearTimeout(budget);
  }, [shown, fontScale]);
  if (layout.kind === 'list') return { lineCounts: [], shown, measure, quiet, settles };
  return { lineCounts: rowLabelLines(labelCells, layout.columns, measured), shown, measure, quiet, settles };
}

/** Frames the grid's layout holds still, once its names are laid out, before a change of a tile's
 *  place moves it (M18's reflow). */
const GRID_SETTLE_FRAMES = 3;

/**
 * Whether the grid's tiles reflow (`AppTileProps.reflows`). A row whose names are not all measured yet (on
 * Home's first appearance, at a new text size, for an app that came while Home was not drawn) is laid out
 * with one-line names, then corrected if one wraps (`useRowLabels`): with the tiles' reflow on, that
 * correction would play as a reflow of its own (tiles sliding, or rows cross-fading under Reduce Motion).
 * The reflow comes on only once the names are laid out and `GRID_SETTLE_FRAMES` frames have
 * drawn that layout (`settles` names it: the text size and the corrections landed), never in the commit
 * that corrects it; it goes off while a late correction waits (`quiet`).
 */
function useGridReflows({ shown, settles, quiet }: Readonly<{ shown: boolean; settles: string; quiet: boolean }>): boolean {
  const [settledAt, setSettledAt] = useState<string | null>(null);
  const settled = settledAt === settles;
  useEffect(() => {
    if (!shown || settled) return undefined;
    let frames = 0;
    let frame = requestAnimationFrame(function tick() {
      frames += 1;
      if (frames >= GRID_SETTLE_FRAMES) setSettledAt(settles);
      else frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [shown, settled, settles]);
  return shown && settled && !quiet;
}

/** M17, the grid's first appearance (`HomeScreenProps.firstAppearance`): until the grid is `shown`
 *  (its names laid out) and no longer `covered` by the launch screen its tiles hold out of sight; then each tile it holds rises in after its place's stagger delay. A touch
 *  ends it, as does every one of those tiles having risen; a tile that comes later is simply there. */
function useGridEntrance({ first, shown, covered, keys, reduceMotion, onAppeared }: {
  first: boolean;
  shown: boolean;
  covered: boolean;
  keys: readonly string[];
  reduceMotion: boolean;
  onAppeared: (() => void) | undefined;
}) {
  const [entrance, setEntrance] = useState<Entrance>(first ? { phase: 'hold' } : { phase: 'done' });
  const risen = useRef(new Set<string>());
  useEffect(() => {
    if (entrance.phase !== 'hold' || !shown || covered) return;
    onAppeared?.();
    setEntrance(keys.length === 0 ? { phase: 'done' } : { phase: 'rising', keys: new Set(keys) });
  }, [entrance.phase, shown, covered, keys, onAppeared]);
  const finish = () => setEntrance((was) => (was.phase === 'done' ? was : { phase: 'done' }));
  return {
    /** What a touch on Home does: finish the appearance, while there is one. */
    onTouchStart: entrance.phase === 'done' ? undefined : finish,
    risen: (key: string) => {
      risen.current.add(key);
      setEntrance((was) => (was.phase === 'rising' && [...was.keys].every((k) => risen.current.has(k)) ? { phase: 'done' } : was));
    },
    of: (key: string, index: number): TileEntrance => {
      if (entrance.phase === 'hold') return 'hold';
      return entrance.phase === 'rising' && entrance.keys.has(key) ? staggerDelay(index, reduceMotion) : 'done';
    },
  };
}

/** M18, by app id: the tiles still leaving after Delete, and those coming back after an Undo that
 *  came once they had gone. */
function useDepartures() {
  const [departures, setDepartures] = useState<ReadonlyMap<string, Departure>>(() => new Map());
  const set = (id: string, how: Departure | null) =>
    setDepartures((was) => {
      if ((was.get(id) ?? null) === how) return was;
      const next = new Map(was);
      if (how === null) next.delete(id);
      else next.set(id, how);
      return next;
    });
  return {
    /** The apps Delete hides: armed, and not still leaving. */
    hidden: (apps: readonly InstalledApp[], purges: HomeScreenProps['purges']) =>
      new Set(apps.filter((a) => purges?.has('app', a.id) && departures.get(a.id) !== 'leaving').map((a) => a.id)),
    presenceOf: (cell: GridCell): TilePresence => (cell.kind === 'app' ? departures.get(cell.app.id) : undefined) ?? 'shown',
    leave: (id: string) => set(id, 'leaving'),
    /** An Undo that `restored` the app: a tile still leaving turns back where it is; one gone comes back. */
    undone: (id: string, restored: boolean) => {
      if (restored) set(id, 'returning');
    },
    /** A cell's leave or return has come to rest. */
    settled: (cell: GridCell) => {
      if (cell.kind === 'app') set(cell.app.id, null);
    },
  };
}

/** The search over the grid, from 13 apps, and the cells it leaves. Its words come back with Home
 *  (`HomePlace`), so the tile an app was opened from is where it was; they go when they hide the one
 *  Home is to `show`, and with the field. */
function useGridSearch(all: GridCell[], place: HomePlace, show: string | undefined) {
  const [query, setQuery] = useState(place.query);
  useEffect(() => {
    place.query = query;
  }, [place, query]);
  const searching = all.filter((c) => c.kind === 'app').length >= SEARCH_FROM_APPS;
  const found = searching ? searchCells(all, query) : all;
  const holdsShown = (cell: GridCell) => show !== undefined && placesOf(cell, attemptOf(cell)).includes(show);
  const hidesShown = all.some(holdsShown) && !found.some(holdsShown);
  if (hidesShown || (!searching && query !== '')) setQuery('');
  return { searching, query, setQuery, cells: hidesShown ? all : found };
}

export default function HomeScreen({
  apps,
  pending,
  purges,
  appBusy,
  offline,
  queued,
  activity,
  stalled,
  flicker,
  canCopyData = false,
  hasSavedData = savedUnknown,
  draft,
  onOpen,
  onFork,
  onDelete,
  onUndoDelete,
  onSettleDelete,
  onDiscard,
  onUndoDiscard,
  onSettleDiscard,
  onHistory,
  onPromptAgain,
  onCreate,
  onSettings,
  onOpenDevProbe,
  onOpenPending,
  onCancelPending,
  onRetryPending,
  onCustomizeTile,
  onResetTile,
  firstAppearance = false,
  onAppeared,
  covered = false,
  place: kept,
  show,
}: Readonly<HomeScreenProps>) {
  const t = useTokens();
  const s = styles(t);
  const toast = useToast();
  const { width, fontScale } = useWindowDimensions();
  const layout = gridLayout(width, t);
  const [ownPlace] = useState(homeTop);
  const place = kept ?? ownPlace;
  const size: GridSize = { width, fontScale };
  const grid = useRef<ViewInstance>(null);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const [copying, setCopying] = useState<{ app: InstalledApp; open: boolean } | null>(null);
  const [customizing, setCustomizing] = useState<{ id: string; open: boolean } | null>(null);
  const [olderOpen, setOlderOpen] = useState(false);
  const departures = useDepartures();
  const question = useQuestionGone(copying?.open === true);

  // A deleted app's tile keeps its cell while it leaves; its neighbours reflow once it has gone.
  const all = composeGrid(pending ?? [], apps, {
    now: Date.now(),
    protocolLevel: PROTOCOL_LEVEL,
    queued,
    deletedApps: departures.hidden(apps, purges),
    discardedAttempts: new Set((pending ?? []).filter((r) => purges?.hidesAttempt(r)).map((r) => r.id)),
  });
  const { searching, query, setQuery, cells } = useGridSearch(all, place, show);
  const olderRecs = all.flatMap((c) => (c.kind === 'older' ? c.recs : []));
  const customized = customizing ? (apps.find((a) => a.id === customizing.id) ?? null) : null;

  const labels = useRowLabels(cells, layout, size, place);
  const reflows = useGridReflows(labels);
  const entrance = useGridEntrance({ first: firstAppearance, shown: labels.shown, covered, keys: cells.map(cellKey), reduceMotion: t.reduceMotion, onAppeared });

  const closeMenu = () => setMenu((m) => (m ? { ...m, open: false } : m));

  /** An Undo that could not restore everything is said, never silent. */
  const undone = (restored: boolean) => {
    if (!restored) toast.show({ message: COPY.undoTooLateToast });
  };

  /** Arms a delete or a discard, and answers whether it is: one that could not be written down leaves
   *  everything as it was, and is said. */
  const armed = (operation: 'delete' | 'discard', arm: () => void): boolean => {
    try {
      arm();
      return true;
    } catch (e) {
      log.warn(CHANNELS.app, 'delete or discard could not be armed', { operation, detail: messageOf(e) });
      haptics.play('failure');
      toast.show({ message: COPY.removeFailed });
      return false;
    }
  };

  const discard = (recs: readonly PendingBuildRecord[]) => {
    if (!armed('discard', () => onDiscard(recs))) return;
    haptics.play('warning');
    toast.show({
      message: recs.length === 1 ? COPY.discardedToast : discardedManyToast(recs.length),
      action: { label: COPY.toastUndo, onPress: () => undone(onUndoDiscard(recs)) },
      onEnd: () => onSettleDiscard(recs),
    });
  };

  // M18: the tile leaves; Undo turns it back while it still leaves, or plays its return once gone.
  const remove = (app: InstalledApp) => {
    if (!armed('delete', () => onDelete(app))) return;
    departures.leave(app.id);
    haptics.play('warning');
    const undo = () => {
      const restored = onUndoDelete(app);
      departures.undone(app.id, restored);
      undone(restored);
    };
    toast.show({
      message: deletedToast(app.name),
      undo: true,
      action: { label: COPY.toastUndo, onPress: undo },
      onEnd: () => onSettleDelete(app),
    });
  };

  const makeCopy = async (app: InstalledApp, data: ForkOptions['data']) => {
    try {
      const made = await onFork(app, { data });
      if (!made) return;
      await question.gone();
      haptics.play('success');
      toast.show({ message: COPY.copyMadeToast, action: { label: COPY.actionOpen, onPress: () => onOpen(made) } });
    } catch (e) {
      log.warn(CHANNELS.app, 'copy did not complete', { appId: app.id, detail: e instanceof Error ? e.message : String(e) });
      await question.gone();
      haptics.play('failure');
      const failure = copyFailure(e, data);
      toast.show({
        message: failure.message,
        ...(failure.startFresh ? { action: { label: COPY.copyQuestionFresh, onPress: () => makeCopy(app, 'fresh') } } : {}),
      });
    }
  };

  const askCopy = async (app: InstalledApp) => {
    const saved = canCopyData ? await hasSavedData(app) : false;
    if (saved === null) return;
    if (saved) setCopying({ app, open: true });
    else await makeCopy(app, 'fresh');
  };

  const answerCopy = (data: ForkOptions['data']) => {
    const app = copying?.app;
    setCopying((c) => (c ? { ...c, open: false } : c));
    if (app) makeCopy(app, data).catch((e) => log.warn(CHANNELS.app, 'copy did not complete', { appId: app.id, detail: e instanceof Error ? e.message : String(e) }));
  };

  const share = (app: InstalledApp) => {
    Share.share({ message: appLinkFor(app.id) }).catch(() => undefined);
  };

  const perform = (action: MenuAction, cell: GridCell) => {
    const rec = attemptOf(cell);
    const app = cell.kind === 'app' ? cell.app : undefined;
    const actions: Record<MenuAction, () => void> = {
      open: () => app && onOpen(app, true),
      change: () => app && onPromptAgain(app),
      history: () => app && onHistory(app),
      copy: () => app && askCopy(app),
      customize: () => app && setCustomizing({ id: app.id, open: true }),
      share: () => app && share(app),
      delete: () => app && remove(app),
      details: () => rec && onOpenPending?.(rec),
      stop: () => rec && onCancelPending?.(rec),
      'stop-change': () => rec && onCancelPending?.(rec),
      'what-happened': () => rec && onOpenPending?.(rec),
      'try-again': () => rec && onRetryPending?.(rec),
      discard: () => rec && discard([rec]),
      'discard-change': () => rec && discard([rec]),
      update: () => rec && onOpenPending?.(rec),
      'discard-all': () => cell.kind === 'older' && discard(cell.recs),
    };
    actions[action]();
  };

  const press = (cell: GridCell) => {
    if (cell.kind === 'older') setOlderOpen(true);
    else if (cell.kind === 'app') onOpen(cell.app, true);
    else onOpenPending?.(cell.rec);
  };

  const menuRows = (cell: GridCell): MenuRow[] =>
    menuFor(cell).map((item) => ({
      key: item.action,
      label: item.label,
      icon: item.icon,
      destructive: item.destructive,
      onPress: () => perform(item.action, cell),
    }));

  const menuTitle = (cell: GridCell) => (cell.kind === 'older' ? tileOlderLine(cell.recs.length) : cellName(cell));

  const tileOfCell = (cell: GridCell) => {
    if (cell.kind === 'app') return tileOf(cell.app);
    return { tint: 'slate' as const, icon: 'circle' as const };
  };

  const renderCell = (cell: GridCell, index: number) => {
    const { tint, icon } = tileOfCell(cell);
    const live = attemptOf(cell);
    const busy = cell.kind === 'app' && isAppBusy(appBusy, cell.app.id);
    const key = cellKey(cell);
    return (
      <AppTile
        key={key}
        layout={layout}
        name={tileName(cell)}
        state={cell.kind === 'older' ? 'older' : cell.state}
        tint={tint}
        glyph={icon}
        example={cell.kind === 'app' && cell.app.example === true}
        copy={cell.kind === 'app' && cell.app.forkedFrom !== undefined}
        sharesData={cell.kind === 'app' && sharesDataWith(cell.app, apps).length > 0}
        count={cell.kind === 'older' ? cell.recs.length : undefined}
        activity={live ? activity?.[live.id] : undefined}
        flicker={live ? flicker?.[live.id] : undefined}
        stuck={live ? stalled?.has(live.id) === true && queued?.has(live.id) !== true : undefined}
        busy={busy}
        lifted={menu?.open === true && cellKey(menu.cell) === cellKey(cell)}
        labelLines={labels.lineCounts[index]}
        onLabelLines={(lines) => labels.measure(cellKey(cell), lines)}
        onPress={() => press(cell)}
        onLongPress={(anchor) => {
          if (!busy) setMenu({ cell, anchor, open: true });
        }}
        entrance={entrance.of(key, index)}
        onRisen={() => entrance.risen(key)}
        presence={departures.presenceOf(cell)}
        onPresenceSettled={() => departures.settled(cell)}
        reflows={reflows}
        anchor={placesOf(cell, live)}
      />
    );
  };

  const empty = all.length === 0;
  // The first row starts below the top fade: the fade only ever covers what has scrolled under it.
  const gridFrame = { paddingHorizontal: layout.gutter, paddingTop: EDGE_FADE_HEIGHT, rowGap: layout.kind === 'grid' ? layout.rowGap : 0 };
  const ideas = [COPY.homeIdeaTimer, COPY.homeIdeaTracker, COPY.homeIdeaDice];

  return (
    <View style={s.root} onTouchStart={entrance.onTouchStart}>
      {/* Keyed by the text size, as a sheet's frame is: iOS keeps every text measured at the size it
          was first laid out at, so a size changed while Home shows left the composer's words cut in
          half and the title in a box too small for it. Built again, each text fits the new size.
          Home's own state is above this and survives (the search words, an open menu or sheet); the
          grid's scroll position, whose rows are others now, and the search field's focus start again. */}
      <React.Fragment key={fontScale}>
        <HomeHeader onSettings={onSettings} onOpenDevProbe={onOpenDevProbe} />
        {offline ? (
          <View style={s.gutter}>
            <Notice message={COPY.homeOfflineNotice} />
          </View>
        ) : null}
        {searching ? (
          <View style={s.gutter}>
            <TextField value={query} onChangeText={setQuery} accessibilityLabel={COPY.homeSearchLabel} placeholder={COPY.homeSearchLabel} autoCorrect={false} autoCapitalize="none" returnKeyType="search" />
          </View>
        ) : null}
        <View style={s.listArea}>
          <HomeScroll place={place} size={size} show={show} grid={grid} shown={labels.shown} settled={reflows} contentContainerStyle={empty ? s.empty : undefined}>
            {empty ? (
              <>
                <Ember size={128} state="working" activity={RESTING_ACTIVITY} />
                <Text type="title1" style={s.centred}>
                  {COPY.homeEmptyTitle}
                </Text>
                <Text type="callout" color="text-2" style={s.centred}>
                  {COPY.homeEmptyLine}
                </Text>
                <View style={s.chips}>
                  {ideas.map((idea) => (
                    <Chip key={idea} kind="suggestion" label={idea} onPress={() => onCreate(idea)} />
                  ))}
                </View>
              </>
            ) : (
              <View ref={grid} collapsable={false} style={[layout.kind === 'grid' ? s.grid : s.list, s.gridEnd, gridFrame, labels.shown ? null : s.unmeasured]}>
                {cells.map((cell, index) => renderCell(cell, index))}
                {cells.length === 0 ? (
                  <Text type="callout" color="text-2">
                    {COPY.homeSearchEmpty}
                  </Text>
                ) : null}
              </View>
            )}
          </HomeScroll>
          <ScrollEdgeFade edge="top" />
          <ScrollEdgeFade edge="bottom" />
        </View>
        <ComposerBar draft={draft} onPress={() => onCreate()} />
      </React.Fragment>

      <ContextMenu
        visible={menu?.open === true}
        title={menu ? menuTitle(menu.cell) : ''}
        anchor={menu?.anchor ?? null}
        rows={menu ? menuRows(menu.cell) : []}
        onClose={closeMenu}
      />
      <CopyQuestionSheet
        visible={copying?.open === true}
        appName={copying?.app.name ?? ''}
        onCopyData={() => answerCopy('copy')}
        onStartFresh={() => answerCopy('fresh')}
        onClose={() => setCopying((c) => (c ? { ...c, open: false } : c))}
        onClosed={question.onClosed}
      />
      <CustomizeTileSheet
        visible={customizing?.open === true}
        app={customized}
        onChoose={(tile) => customized && onCustomizeTile(customized, tile)}
        onReset={() => customized && onResetTile(customized)}
        onClose={() => setCustomizing((c) => (c ? { ...c, open: false } : c))}
      />
      <OlderAttemptsSheet
        attempts={olderRecs}
        visible={olderOpen}
        onOpen={(rec) => {
          setOlderOpen(false);
          onOpenPending?.(rec);
        }}
        onClose={() => setOlderOpen(false)}
      />
    </View>
  );
}

