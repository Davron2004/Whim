/**
 * whim-prose types — the Whim Syntax vocabulary (docs/design/system.md §2.7 "Whim Syntax,
 * simplified"; `app-launcher` "Shell prose renders through one Whim Syntax renderer with simplified
 * channels").
 *
 * Shell-side ONLY. This vocabulary is never exported from `vc-sdk`: the marks describe what the
 * PRODUCT is telling the user about a change, and its status colours do not carry that meaning
 * inside a mini-app's own UI.
 */

/** The six classes, each on one channel (§2.7): `app` its tint text colour, `chg` weight 600,
 *  `yours` italic in `text`, `measure` tabular figures, `state` `positive-text`/`danger-text`,
 *  `hedge` `text-2`. */
export type WhimClass = 'app' | 'chg' | 'yours' | 'measure' | 'state' | 'hedge';

/** The outcome a `state` span reports, which picks its colour. */
type ProseOutcome = 'ready' | 'failed';

/** A producer-supplied mark: half-open `[start, end)` character offsets into the same `text` the
 *  renderer is given. The device NEVER infers these classes. `chg` and `hedge` arrive on the run's
 *  summary and match the wire contract's summary mark, deliberately redeclared here so the shell
 *  renderer never imports the generation contract. `state` names the outcome it reports, because
 *  the words alone don't say it. */
export type Mark =
  | { cls: 'chg' | 'hedge'; start: number; end: number }
  | { cls: 'state'; outcome: ProseOutcome; start: number; end: number };

/** One lexed or marked run of text, `[start, end)`. `color` is set only for `app` spans (that
 *  app's tint text colour, as the caller resolved it), `outcome` only for `state` spans. */
export interface Span {
  cls: WhimClass;
  start: number;
  end: number;
  color?: string;
  outcome?: ProseOutcome;
}

/** An installed app as the lexer sees it: its display name and its tint's text colour for the
 *  current scheme (`TINTS[tint][scheme]`, the tint the tile draws), so a tile and every prose
 *  mention of it always agree. */
export interface ProseApp {
  name: string;
  color: string;
}

/** A contiguous piece of rendered prose. `cls === null` means flat text. Concatenating every
 *  segment's `text` reproduces the input exactly: a dropped mark loses its CHANNEL, never its
 *  words. */
export interface ProseSegment {
  text: string;
  cls: WhimClass | null;
  color?: string;
}
