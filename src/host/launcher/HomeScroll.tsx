/**
 * HomeScroll — the grid's scroll view, and the place in it Home comes back to (app-launcher "Home comes
 * back where it was left"). Home is taken down once an app covers it, so what it looked like is kept
 * beside it (`HomePlace`), by the shell, for the life of the process: how far it was scrolled, the words
 * searched for, and the lines each name took, without which a grid drawn again is first laid out with
 * other row heights, out of sight, and every offset means another row.
 *
 * The offset goes in as `contentOffset`, which React Native puts in the shadow tree's first state as well
 * as on the view, so the first frame is drawn there and a tile is measured there. Then it is checked
 * against what was laid out (`put`): never past the grid's end, and with the tile an app goes back into
 * in view. Both are measured in the commit that lays them out, before it is drawn.
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ScrollView } from 'react-native';
import type { NativeScrollEvent, NativeSyntheticEvent, ScrollViewInstance, StyleProp, ViewInstance, ViewStyle } from 'react-native';
import type { MeasuredLabels } from '../ui/AppTile-geometry';
import { usePlaceView } from '../ui/SheetAnchor';
import { EDGE_FADE_HEIGHT } from './ScrollEdgeFade';

/** What the grid is laid out for: at another width or text size its rows are others. */
export interface GridSize {
  readonly width: number;
  readonly fontScale: number;
}

/** Where the person left Home. `offset` and `lines` hold for the `size` they were read at only. */
export interface HomePlace {
  size: GridSize | null;
  offset: number;
  lines: MeasuredLabels;
  query: string;
}

export const homeTop = (): HomePlace => ({ size: null, offset: 0, lines: {}, query: '' });

const fits = ({ size }: HomePlace, { width, fontScale }: GridSize) => size?.width === width && size.fontScale === fontScale;

/** What `place` holds of a grid of this `size`: nothing when it was read at another. */
export const placeAt = (place: HomePlace, size: GridSize): Pick<HomePlace, 'offset' | 'lines'> => (fits(place, size) ? place : { offset: 0, lines: {} });

/** Writes what was read of a grid of this `size`; what another size left goes. */
export function keepPlace(place: HomePlace, size: GridSize, read: Partial<Pick<HomePlace, 'offset' | 'lines'>>): void {
  Object.assign(place, placeAt(place, size), { size }, read);
}

/** Two offsets nobody can tell apart. */
const SAME = 0.5;

/** A view's height and top on the screen, as the newest commit lays it out: Fabric answers `measure` at
 *  once. `null` for none. */
function boxOf(view: Pick<ViewInstance, 'measure'> | null): { top: number; height: number } | null {
  let box: { top: number; height: number } | null = null;
  view?.measure((_x, _y, _width, height, _pageX, pageY) => {
    box = { top: pageY, height };
  });
  return box;
}

interface HomeScrollProps {
  place: HomePlace;
  size: GridSize;
  /** The place (`SheetAnchor`) that has to be in view; the grid scrolls to it, at once, when its tile is not. */
  show: string | undefined;
  /** The grid's view, as tall as what there is to scroll; `null` while there is none. */
  grid: React.RefObject<ViewInstance | null>;
  /** The grid's names are laid out, so its rows are where they stay. */
  shown: boolean;
  /** It has been drawn so for a few frames. */
  settled: boolean;
  contentContainerStyle: StyleProp<ViewStyle>;
  children: React.ReactNode;
}

export function HomeScroll({ place, size, show, grid, shown, settled, contentContainerStyle, children }: Readonly<HomeScrollProps>) {
  const scroll = useRef<ScrollViewInstance>(null);
  const placeView = usePlaceView();
  // The same object for the view's whole life: a new one would scroll it again.
  const [start] = useState(() => ({ x: 0, y: placeAt(place, size).offset }));
  /** Where the scroll view is, as last told or heard. */
  const at = useRef(start.y);
  /** Where it should be: where it was left, until the person scrolls or the layout has settled; then where
   *  it is. Until then the scroll view reports clamps of its own: the first frames can be taller than the
   *  screen has room for (no safe area yet), which ends the grid sooner, and Android then moves it up. */
  const wanted = useRef(start.y);
  const held = useRef(true);

  const keep = (offset: number) => {
    wanted.current = offset;
    keepPlace(place, size, { offset });
  };
  const release = () => {
    if (!held.current) return;
    held.current = false;
    keep(at.current);
  };
  const put = () => {
    const box = boxOf(scroll.current as ViewInstance | null);
    const all = boxOf(grid.current);
    if (!shown || box === null || all === null || box.height === 0 || all.height === 0) return;
    const inGrid = (y: number) => Math.min(Math.max(0, y), Math.max(0, all.height - box.height));
    let to = inGrid(wanted.current);
    const tile = show === undefined ? null : boxOf(placeView(show));
    if (tile !== null && tile.height > 0) {
      const top = tile.top - all.top;
      const seen = top + tile.height > to + EDGE_FADE_HEIGHT && top < to + box.height - EDGE_FADE_HEIGHT;
      if (!seen) to = inGrid(top + (tile.height - box.height) / 2);
    }
    if (Math.abs(to - at.current) < SAME) return;
    at.current = to;
    scroll.current?.scrollTo({ y: to, animated: false });
  };
  const putWhileHeld = () => {
    if (held.current) put();
  };

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(put, [shown, show]);
  useEffect(() => {
    if (settled) release();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled]);
  // A window of another width lays the same scroll view out again, where it is.
  useEffect(() => {
    if (!held.current) keep(at.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size.width]);

  return (
    <ScrollView
      ref={scroll}
      contentOffset={start}
      contentContainerStyle={contentContainerStyle}
      keyboardShouldPersistTaps="handled"
      scrollEventThrottle={16}
      onLayout={putWhileHeld}
      onContentSizeChange={putWhileHeld}
      onScrollBeginDrag={release}
      onScroll={({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
        at.current = nativeEvent.contentOffset.y;
        if (held.current) put();
        else keep(at.current);
      }}
    >
      {children}
    </ScrollView>
  );
}
