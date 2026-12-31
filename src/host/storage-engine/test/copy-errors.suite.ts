/**
 * How a failed data copy reports a thrown value that is not an Error: a native binding may reject
 * with a plain object, and the copy must still classify it and carry its text. Run from
 * `acceptance.ts`.
 */

import fs from 'node:fs';
import path from 'node:path';

import { createEngine } from '../engine';
import { createNodeSqlExecutor } from '../bindings/node-sqlite';
import { SchemaArtifact } from '../contract';
import { messageOf } from '../../logging/message-of';
import { CopyOpener, copyStore, storeFileName } from '../copy';
import { createNodeCopyOpener } from '../copy-node';
import { DataCopyError } from '../copy-contract';

import type { CopySuiteHelpers } from './copy.suite';

const notes: SchemaArtifact = {
  schemaVersion: 1,
  collections: { Notes: { id: 'c1', tombstones: [], fields: { title: { id: 'f1', type: 'text' } } } },
};

/** The node opener whose snapshot statement rejects with `thrown`. */
function rejectingSnapshot(dir: string, thrown: unknown): CopyOpener {
  const base = createNodeCopyOpener(dir);
  return {
    ...base,
    open(appId) {
      return { ...base.open(appId), runAsync: () => Promise.reject(thrown) };
    },
  };
}

export async function runCopyErrorTests(root: string, h: CopySuiteHelpers): Promise<void> {
  const { ok, eq, fail } = h;

  const dir = path.join(root, 'copy-errors');
  fs.mkdirSync(dir, { recursive: true });
  const store = createEngine(createNodeSqlExecutor(path.join(dir, storeFileName('src'))));
  store.open(notes);
  store.records.append('Notes', { title: 'one' });
  store.close();

  try {
    await copyStore(rejectingSnapshot(dir, { message: 'database or disk is full' }), { from: 'src', to: 'dst' });
    fail('§H copy: a plain-object rejection: expected a rejection, but the copy resolved');
  } catch (err) {
    ok(err instanceof DataCopyError, '§H copy: a plain-object rejection surfaces as a DataCopyError');
    if (err instanceof DataCopyError) {
      eq(err.kind, 'no_space', '§H copy: a plain-object "database or disk is full" is classified no_space');
      ok(err.message.includes('database or disk is full'), `§H copy: the object's message reaches the error text (got "${err.message}")`);
    }
  }

  // The kind comes from the code a binding reports, whatever its message says. op-sqlite 19 throws an
  // Error with a numeric `code` and `extendedCode` (`create_js_error`); node:sqlite sets `errcode`.
  const opSqliteError = (message: string, code: number, extendedCode: number): Error => Object.assign(new Error(message), { code, extendedCode });
  const kindOf = async (thrown: unknown): Promise<string> => {
    try {
      await copyStore(rejectingSnapshot(dir, thrown), { from: 'src', to: 'dst' });
      return 'the copy resolved';
    } catch (err) {
      return err instanceof DataCopyError ? err.kind : 'not a DataCopyError';
    }
  };
  eq(await kindOf(opSqliteError('[op-sqlite] reworded', 13, 13)), 'no_space', '§H copy: op-sqlite code 13 (FULL) is no_space, whatever the message says');
  eq(await kindOf(opSqliteError('[op-sqlite] reworded', 11, 267)), 'source_unreadable', '§H copy: op-sqlite code 11 (CORRUPT) is source_unreadable');
  eq(await kindOf(opSqliteError('[op-sqlite] reworded', 26, 26)), 'source_unreadable', '§H copy: op-sqlite code 26 (NOTADB) is source_unreadable');
  eq(await kindOf(Object.assign(new Error('reworded'), { extendedCode: 267 })), 'source_unreadable', '§H copy: an extended code alone is read by its primary code');
  eq(await kindOf(opSqliteError('disk I/O error near "database or disk is full"', 10, 4874)), 'io', '§H copy: a reported code wins over what the message happens to say');
  eq(await kindOf(Object.assign(new Error('reworded'), { code: 'ERR_SQLITE_ERROR', errcode: 13 })), 'no_space', "§H copy: node:sqlite's errcode is still read past its string code");
  eq(await kindOf(new Error('[op-sqlite] database disk image is malformed')), 'source_unreadable', '§H copy: without a code the message still classifies');

  eq(messageOf(new Error('boom')), 'boom', '§H copy: an Error reports its message');
  eq(messageOf('plain'), 'plain', '§H copy: a string reports itself');
  eq(messageOf(42), '42', '§H copy: a number is stringified');
  eq(messageOf({ message: 'obj' }), 'obj', '§H copy: an object with a message reports it');
  eq(messageOf({ code: 1 }), '{"code":1}', '§H copy: an object without a message is its JSON, never "[object Object]"');
  eq(messageOf(null), 'null', '§H copy: null is named');
}
