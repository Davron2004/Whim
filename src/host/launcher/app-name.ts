/**
 * app-name — the name an app gets when nobody gave it one. The wire allows a blank name, and a tile,
 * menu or History page has nothing to show or announce for it, so `StoreAccess` names the app as it
 * is installed or changed, and no screen needs a fallback of its own.
 */

import { COPY } from './copy';

/** The description's first three words without a leading "a", "an" or "the", capitalised; blank when
 *  it has none. */
export function nameFromWords(words: string): string {
  const parts = words.trim().split(/\s+/).filter((w) => w !== '');
  if (parts.length > 1 && /^(?:a|an|the)$/i.test(parts[0])) parts.shift();
  const name = parts.slice(0, 3).join(' ');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** The first of `names` that is not blank, as it is; else one made from `words` (the name its tile had
 *  while it was being made); else "Your app". */
export function appNameFrom(names: readonly string[], words = ''): string {
  return names.find((name) => name.trim() !== '') ?? (nameFromWords(words) || COPY.appUnnamed);
}
