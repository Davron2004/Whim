/**
 * proposed-name — reads the name the plan proposes for a new app (`prompt-flow` "The plan proposes the
 * app's name"). The one rule for every place such a name comes in: the model's reply on the server, the
 * request that sends it back, the rewrite response on the phone and the person's own edit of it. No
 * runtime imports, so the contract can use it as it uses the storage engine's own vocabulary.
 */

/** The longest name a tile, a menu or a headline is made for (system.md §3.2 Label), in UTF-16 units, as
 *  a text field's `maxLength` counts them. */
export const PROPOSED_NAME_MAX_CHARS = 24;

/** Characters that draw nothing (direction marks and overrides, zero-width spaces, tags, the Hangul
 *  fillers, which count as letters): they can turn the words around them, or make a name nobody can see.
 *  The two joiners and the variation selectors stay: emoji and some scripts are written with them. */
const UNSEEN = /(?![\u200C\u200D\p{Variation_Selector}])[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** A surrogate pair, kept, or a lone surrogate. Not `\p{Cs}`: the app's Babel build compiles the `u` flag
 *  away, and what is left of it matches each half of every pair, so it takes all emoji out. */
const SURROGATES = /([\uD800-\uDBFF][\uDC00-\uDFFF])|[\uD800-\uDFFF]/g;
const DOUBLE_QUOTES = /["“”„‟«»`]/g;
const BREAKS = /[\s\p{Cc}]+/gu;
/** Dropped from the ends only: an apostrophe inside a name is part of it. */
const EDGE_MARKS = " '‘’‚‛";

function withoutEdgeMarks(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && EDGE_MARKS.includes(text[start])) start += 1;
  while (end > start && EDGE_MARKS.includes(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

/**
 * `raw` as an app's name: one line without quotation marks (an apostrophe inside it stays), or
 * `undefined` when it isn't one: not a string, no letter or digit in it, or too long. A long one is
 * refused, not cut: half a name reads as a mistake, and every place that shows one has its own words for
 * an app without a name.
 */
export function proposedNameFrom(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const name = withoutEdgeMarks(raw.replace(SURROGATES, '$1').replace(UNSEEN, '').replace(DOUBLE_QUOTES, '').replace(BREAKS, ' '));
  return name.length <= PROPOSED_NAME_MAX_CHARS && /[\p{L}\p{N}]/u.test(name) ? name : undefined;
}
