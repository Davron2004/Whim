/**
 * The Node major this repo runs on, read from `.nvmrc`, the one statement of it that code reads.
 * Whatever has to state it again (engines, Dockerfiles, deploy.sh) is held to this file by
 * `checks/test/repo/node-major.suite.ts`.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * @param {string} [root]  the checkout root (default: the cwd, which `npm run` sets to it)
 * @returns {number}
 */
export function nodeMajor(root = process.cwd()) {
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
