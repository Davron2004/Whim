/**
 * app-name — the name an app gets when nobody gave it one. The wire allows a blank name, and a tile,
 * menu or History page has nothing to show or announce for it, so `StoreAccess` names the app as it
 * is installed or changed, and no screen needs a fallback of its own.
 */

import { COPY } from './copy';

/** The most a name made from the description holds, in the characters a reader sees. */
export const NAME_FROM_WORDS_MAX = 30;

/** A code point drawn as part of the character before it: a combining mark or variation selector, an
 *  emoji's skin tone or tag, or the joiner that ties emoji together. */
const ATTACHED = /^(?:\p{M}|\u200D|[\u{1F3FB}-\u{1F3FF}]|[\u{E0020}-\u{E007F}])$/u;
/** Half of a flag: two of these make one. */
const HALF_FLAG = /^[\u{1F1E6}-\u{1F1FF}]$/u;

/** `text` as the characters a reader sees, so none is cut in half. (Hermes has no `Intl.Segmenter`.) */
function charactersOf(text: string): string[] {
  const out: string[] = [];
  for (const point of text) {
    const last = out.at(-1) ?? '';
    if (last !== '' && (ATTACHED.test(point) || last.endsWith('\u200D') || (HALF_FLAG.test(point) && HALF_FLAG.test(last)))) {
      out[out.length - 1] = last + point;
    } else {
      out.push(point);
    }
  }
  return out;
}

/** The description's first three words without a leading "a", "an" or "the", capitalised; blank when
 *  it has none. No longer than `NAME_FROM_WORDS_MAX`: fewer words when three are, and the start of the
 *  first when that one is, as a whole description is in a language written without spaces. */
export function nameFromWords(words: string): string {
  const parts = words.trim().split(/\s+/).filter((w) => w !== '');
  if (parts.length > 1 && /^(?:a|an|the)$/i.test(parts[0])) parts.shift();
  const fits = [3, 2].map((count) => parts.slice(0, count).join(' ')).find((name) => charactersOf(name).length <= NAME_FROM_WORDS_MAX);
  const name = fits ?? charactersOf(parts[0]).slice(0, NAME_FROM_WORDS_MAX).join('');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** The first of `names` that is not blank, as it is; else one made from `words` (the name its tile had
 *  while it was being made); else "Your app". */
export function appNameFrom(names: readonly string[], words = ''): string {
  return names.find((name) => name.trim() !== '') ?? (nameFromWords(words) || COPY.appUnnamed);
}
