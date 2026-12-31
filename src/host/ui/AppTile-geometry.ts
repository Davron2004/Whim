/**
 * AppTile geometry — the numbers a tile and the home grid are drawn with (system.md §3.2 Tiles,
 * §7.1 App tile; design-system-v1 task 11.4), exported so the home skeleton draws exactly the cells
 * the grid will. No React Native import: Node suites and the skeleton read it directly. Tile states
 * are not here.
 */

import { LAYOUT, SHAPE, SPACE, TYPE_SCALE, type TypeToken } from '../../design/tokens';
import type { ShellTokens } from './tokens-pure';

export type TileSize = 'inline' | 'menu' | 'grid' | 'hero';

/** A tile's side per use: 24 inline, 40 in sheets, headers and the menu, 64 on the grid, 96 hero
 *  (Ready, History). No others. */
export const TILE_SIDE: Readonly<Record<TileSize, number>> = { inline: 24, menu: 40, grid: 64, hero: 96 };

export const TILE = {
  /** The squircle's corner, as a share of the side. */
  corner: SHAPE.tileCorner,
  /** The glyph's share of the side, centred, stroke 2 on the 24 grid. */
  glyph: 0.5,
  glyphStroke: 2,
  /** The badge at the top-trailing corner (failed, change failed). */
  badge: 18,
} as const;

export const GRID = {
  columns: 4,
  /** From 135% text. */
  largeTextColumns: 3,
  /** From 135% text the grid has 3 columns; from 200% it is a list of rows with the 40 tile. */
  largeTextFrom: 1.35,
  listFrom: 2,
  /** Between the tile and its label. */
  labelGap: SPACE[1],
  /** The label's two lines and side padding. */
  labelLines: 2,
  labelSidePadding: SPACE[1],
  /** Between a label and the next tile below. */
  rowGap: SPACE[5],
  /** The smallest touch area a cell gives. */
  minTouch: { width: 64, height: 84 },
} as const;

export type GridLayout =
  | { kind: 'grid'; columns: number; columnWidth: number; tile: number; cellHeight: number; labelLine: number; rowGap: number; gutter: number }
  | { kind: 'list'; tile: number; rowHeight: number; gutter: number };

/** The side padding of a list-mode cell, on each side; the loading skeleton draws the same. */
export function listRowPadding(largeText: boolean): number {
  return largeText ? SPACE[4] : SPACE[5];
}

/** The home grid for a screen `width` wide at the text size of `t`: four columns of
 *  `⌊(width − 40) / 4⌋` (rounded down, so a row of cells never outgrows the gutters and a last cell
 *  cannot drop to its own row; a width that leaves no room, or is not a number, gets the 64 pt touch
 *  minimum rather than a zero or NaN cell) with the 64 tile
 *  and a two-line `caption` label; three from 135%; a list of rows with the 40 tile from 200%.
 *  Heights grow with the label's text size; `labelLine` is one line of the label at this size. */
export function gridLayout(width: number, t: Pick<ShellTokens, 'fontScale' | 'lines'>): GridLayout {
  // Text under the default size leaves the cells as they are.
  const line = (type: TypeToken) => Math.max(TYPE_SCALE[type].lineHeight, t.lines[type]);
  if (t.fontScale >= GRID.listFrom) {
    // Every row is as tall as one that says its state under its name, so the rhythm does not change
    // with which apps have a state line. Its padding keeps two rows' text apart.
    const lines = line('body') + line('caption');
    return { kind: 'list', tile: TILE_SIDE.menu, rowHeight: Math.max(LAYOUT.listRowMinHeight, lines + 2 * LAYOUT.listRowPaddingVertical), gutter: LAYOUT.gutter };
  }
  const columns = t.fontScale >= GRID.largeTextFrom ? GRID.largeTextColumns : GRID.columns;
  const label = GRID.labelLines * line('caption');
  const cellHeight = Math.max(GRID.minTouch.height, TILE_SIDE.grid + GRID.labelGap + label);
  const fitted = Math.floor((width - 2 * LAYOUT.gutter) / columns);
  return {
    kind: 'grid',
    columns,
    columnWidth: Number.isFinite(fitted) && fitted > 0 ? fitted : GRID.minTouch.width,
    tile: TILE_SIDE.grid,
    cellHeight,
    labelLine: line('caption'),
    rowGap: GRID.rowGap,
    gutter: LAYOUT.gutter,
  };
}

/** Whether a tile draws a name under its plate: the one rule the tile and the label alignment share,
 *  so the grid never waits on a name no tile draws (the older cell's, or an app's empty name). */
export function drawsName(name: string): boolean {
  return name !== '';
}

/** How long the grid waits for its names to report before it shows anyway, in ms (about six frames):
 *  a platform that never lays out a name cannot keep Home blank. */
export const LABEL_MEASURE_BUDGET_MS = 100;

/** A grid cell as the label alignment sees it: its key, and whether it has a name under its plate
 *  (`drawsName`). */
export interface LabelCell {
  key: string;
  named: boolean;
}

/** How many lines each laid-out name took (`onTextLayout`), by cell key. */
export type MeasuredLabels = Readonly<Record<string, number>>;

/**
 * The line count of the name block under each cell's plate, by cell index: the most lines any
 * measured name in the cell's row of `columns` took, capped at the label's two, and one while no name
 * in the row is measured. A row with no wrapped name has no empty line under any name; a row where
 * one name wraps gives every name in it the same block, so the state lines under them sit level.
 */
export function rowLabelLines(cells: readonly LabelCell[], columns: number, measured: MeasuredLabels): number[] {
  const perRow = Math.max(1, Math.floor(columns));
  return cells.map((_, index) => {
    const start = index - (index % perRow);
    let lines = 1;
    for (const cell of cells.slice(start, start + perRow)) {
      const took = cell.named ? measured[cell.key] : undefined;
      if (took !== undefined) lines = Math.max(lines, Math.min(GRID.labelLines, took));
    }
    return lines;
  });
}

/** Every named cell's name has been laid out once: the rows' name blocks are final. */
export function labelsMeasured(cells: readonly LabelCell[], measured: MeasuredLabels): boolean {
  return cells.every((cell) => !cell.named || measured[cell.key] !== undefined);
}
