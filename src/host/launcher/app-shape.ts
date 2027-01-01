/**
 * app-shape — the rounded rect an open app is drawn in while it comes out of its tile and goes back
 * into it (system.md §4.3 rule 4, §4.4 M2 and M3), as worklets with no React Native import, so the
 * Node suite reads the geometry directly. `AppClip` draws it.
 *
 * The app is always laid out at the size of the stage and never resized: it is scaled evenly to cover
 * the shape, its top at the shape's top, and cut to it. The cut is two nested boxes, each the size of
 * the stage: the outer one ends where the shape ends, the inner one begins where it begins, and what is
 * in both is the shape. So every frame moves by an even scale, a translation and a corner radius.
 */
import { TILE, TILE_SIDE } from '../ui/AppTile-geometry';

/** Where the app's tile is drawn, from the stage's top-left, and the stage's size, as last measured.
 *  The stage is the screen: the app's area and the status-bar strip over it (`withStrip`), which an open
 *  app's `bg` fills too, so the app covers all of Home and none of its dim is left over the strip. */
export interface TileAt {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly frameWidth: number;
  readonly frameHeight: number;
}

/** A place measured in the app's area, in the stage, whose top is `strip` points higher. */
export const withStrip = (at: TileAt, strip: number): TileAt => {
  'worklet';
  return { ...at, y: at.y + strip, frameHeight: at.frameHeight + strip };
};

export const clamp01 = (v: number) => {
  'worklet';
  return Math.min(1, Math.max(0, v));
};

const lerp = (a: number, b: number, p: number) => {
  'worklet';
  return a + (b - a) * p;
};

/** The shape `k` of the way from the tile `at` (0) to the stage (1) and its corner radius; `full` when
 *  it is the whole stage: grown, with no tile to come from or go to, or under Reduce Motion, where only
 *  its opacity moves. */
export function shapeOf(k: number, at: TileAt | null, reduced: boolean) {
  'worklet';
  if (reduced || at === null || k >= 1) return { full: true, x: 0, y: 0, w: 1, h: 1, r: 0, fw: 1, fh: 1 };
  const p = clamp01(k);
  return {
    full: false,
    x: lerp(at.x, 0, p),
    y: lerp(at.y, 0, p),
    w: lerp(at.width, at.frameWidth, p),
    h: lerp(at.height, at.frameHeight, p),
    r: lerp(TILE.corner * at.width, 0, p),
    fw: at.frameWidth,
    fh: at.frameHeight,
  };
}

/** The two boxes that cut a stage-sized view to the shape (see above), each moved and scaled from its
 *  top-left; the radius is in the boxes' own points. */
export function clipOf(k: number, at: TileAt | null, reduced: boolean) {
  'worklet';
  const s = shapeOf(k, at, reduced);
  const scale = Math.max(s.w / s.fw, s.h / s.fh);
  // What the evenly scaled app has over the shape, on the one side it is longer on.
  const overX = s.fw * scale - s.w;
  const overY = s.fh * scale - s.h;
  return {
    opacity: s.full ? clamp01(k) : 1,
    scale,
    radius: s.r / scale,
    outer: { x: s.x - overX, y: s.y - overY },
    inner: { x: overX / scale, y: overY / scale },
  };
}

/** The stand-in's icon at rest, in the middle of the screen. */
export const STAND_IN_SIDE = TILE_SIDE.hero;

/** Where the stand-in's icon is drawn inside the scaled app, from the middle of the stage, and its
 *  scale: in the middle of what the shape shows, as wide as the shape until it has its own size. So on
 *  the tile it is the tile. */
export function iconIn(k: number, at: TileAt | null, reduced: boolean) {
  'worklet';
  const s = shapeOf(k, at, reduced);
  if (s.full) return { x: 0, y: 0, scale: 1 };
  const scale = Math.max(s.w / s.fw, s.h / s.fh);
  return {
    x: s.w / scale / 2 - s.fw / 2,
    y: s.h / scale / 2 - s.fh / 2,
    scale: Math.min(s.w, STAND_IN_SIDE) / scale / STAND_IN_SIDE,
  };
}

/** How far out of its tile the app is when the stand-in has gone from over it, and when it begins to. */
const HAND_OVER = { from: 0.45, to: 0.12 } as const;

/** How much of the stand-in shows over the app because the shape is near the tile: the whole of it on
 *  the tile, none from `HAND_OVER.from` on. It depends on nothing but where the shape is, so a turn
 *  half-way never jumps. */
export function handOver(k: number, at: TileAt | null, reduced: boolean): number {
  'worklet';
  if (reduced || at === null) return 0;
  return clamp01((HAND_OVER.from - k) / (HAND_OVER.from - HAND_OVER.to));
}

/** Whether a closing app's shape is within `points` of its tile on every side, or, with no tile to go
 *  into or under Reduce Motion, has faded to `opacity`. */
export function closeWithin(k: number, at: TileAt | null, reduced: boolean, points: number, opacity: number): boolean {
  'worklet';
  if (reduced || at === null) return k <= opacity;
  const span = Math.max(Math.abs(at.x), Math.abs(at.y), Math.abs(at.frameWidth - at.x - at.width), Math.abs(at.frameHeight - at.y - at.height));
  return clamp01(k) * span <= points;
}

/** Whether an opening app's shape is within `points` of the whole stage on every side, or, with no tile to
 *  come out of or under Reduce Motion, shows but for `opacity`: the way out, measured as the way in is. */
export function openWithin(k: number, at: TileAt | null, reduced: boolean, points: number, opacity: number): boolean {
  'worklet';
  return closeWithin(1 - k, at, reduced, points, opacity);
}

/** Whether the app going back in is drawn where it lands: every edge within half a point of the tile's,
 *  or faded out. */
export function closeLanded(k: number, at: TileAt | null, reduced: boolean): boolean {
  'worklet';
  return closeWithin(k, at, reduced, 0.5, 1 / 255);
}

/** How much of Home's scrim shows under the app: as far as the app is out of its tile. None with no tile
 *  to come from or go to, or under Reduce Motion: a cross-fade lifts nothing off Home, and a dim under a
 *  half-seen page would only darken it on the way. */
export function homeDim(k: number, at: TileAt | null, reduced: boolean): number {
  'worklet';
  return reduced || at === null ? 0 : clamp01(k);
}
