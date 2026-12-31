/**
 * The device's store delete over a stand-in for op-sqlite that is faithful where it matters here:
 * real SQLite on real files, `open` creating the file it is asked for, and `delete()` closing the
 * connection and removing the `.db` file alone (cpp/OPBridge.cpp, `opsqlite_remove`). Run from
 * `acceptance.ts`.
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

import { storeFileName } from '../copy';
import { deleteStore, type DeletableDb } from '../store-delete';

import type { CopySuiteHelpers } from './copy.suite';

function opSqliteOver(dir: string, appId: string): () => DeletableDb {
  const file = path.join(dir, storeFileName(appId));
  return () => {
    const db = new DatabaseSync(file);
    return {
      executeSync: (sql) => db.prepare(sql).all(),
      delete: () => {
        db.close();
        fs.rmSync(file);
      },
    };
  };
}

/** The files a process killed mid-write leaves under `as`: a database and the journal of its open
 *  transaction, copied from under a live connection. `synced` is whether the journal's header had
 *  reached the disk, which is what makes SQLite replay it or leave it alone. */
function interruptedWrite(dir: string, as: string, synced: boolean): void {
  const source = path.join(dir, storeFileName(`${as}-writer`));
  const db = new DatabaseSync(source);
  db.exec('CREATE TABLE t (x TEXT)');
  db.exec("INSERT INTO t WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500) SELECT hex(randomblob(200)) FROM n");
  if (synced) db.exec('PRAGMA cache_size = 1');
  db.exec('BEGIN');
  db.exec("UPDATE t SET x = x || 'changed'");
  for (const suffix of ['', '-journal']) fs.copyFileSync(source + suffix, path.join(dir, storeFileName(as) + suffix));
  db.exec('ROLLBACK');
  db.close();
  fs.rmSync(source);
}

export function runStoreDeleteTests(root: string, h: CopySuiteHelpers): void {
  const { ok, eq } = h;
  const dir = path.join(root, 'store-delete');
  fs.mkdirSync(dir, { recursive: true });
  const kept = path.join(dir, storeFileName('kept'));
  fs.writeFileSync(kept, 'another store');
  const others = [storeFileName('kept')];

  for (const synced of [true, false]) {
    const what = synced ? 'a journal SQLite would replay' : 'a journal SQLite would leave alone';
    interruptedWrite(dir, 'copy', synced);
    const journal = fs.readFileSync(path.join(dir, `${storeFileName('copy')}-journal`));
    ok((journal[0] !== 0) === synced && journal.length > 0, `§J delete: precondition: ${what} was left beside the store`);
    deleteStore(opSqliteOver(dir, 'copy'));
    eq(fs.readdirSync(dir), others, `§J delete: with ${what}, the store and its journal are gone and other stores are not`);
  }

  interruptedWrite(dir, 'copy', false);
  fs.rmSync(path.join(dir, storeFileName('copy')));
  deleteStore(opSqliteOver(dir, 'copy'));
  eq(fs.readdirSync(dir), others, '§J delete: a journal an earlier delete left without its store goes too');

  fs.writeFileSync(path.join(dir, storeFileName('copy')), 'not a database');
  deleteStore(opSqliteOver(dir, 'copy'));
  eq(fs.readdirSync(dir), others, '§J delete: a half-written file SQLite cannot open as a database is still deleted');

  deleteStore(opSqliteOver(dir, 'never-made'));
  eq(fs.readdirSync(dir), others, '§J delete: a store that never existed leaves nothing behind');
}
