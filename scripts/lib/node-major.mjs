/**
 * The Node major this repo runs on, read from `.nvmrc`, the one statement of it that code reads.
 * Whatever has to state it again (engines, Dockerfiles, deploy.sh) is held to this file by
 * `checks/test/repo/node-major.suite.ts`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The checkout this file is in, whatever the cwd: the nearest folder above it with an `.nvmrc`. A
 *  bundle that inlines this file is written deeper inside the checkout, so the path isn't fixed. */
function checkoutRoot() {
  const start = path.dirname(fileURLToPath(import.meta.url));
  let dir = start;
  while (!fs.existsSync(path.join(dir, '.nvmrc'))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`no .nvmrc in ${start} or any folder above it`);
    dir = parent;
  }
  return dir;
}

/**
 * @param {string} [root]  the checkout root (default: the one this code is in)
 * @returns {number}
 */
export function nodeMajor(root = checkoutRoot()) {
  const text = fs.readFileSync(path.join(root, '.nvmrc'), 'utf8').trim();
  const match = /^v?(\d+)(?:\.\d+)*$/.exec(text);
  if (!match) throw new Error(`.nvmrc states no Node version this can read: "${text}"`);
  return Number(match[1]);
}

/**
 * The esbuild target of every bundle of server code.
 *
 * @param {string} [root]  as for `nodeMajor`
 * @returns {string}
 */
export function nodeTarget(root) {
  return `node${nodeMajor(root)}`;
}
