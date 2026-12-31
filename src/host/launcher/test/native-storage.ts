/** MMKV-shaped memory store and an op-sqlite-shaped database over `node:sqlite`: the production
 *  backend adapters and the real storage engine still run above them. */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const stores = new Map<string, Map<string, string>>();
type WriteFailure = (input: Readonly<{ id: string; key: string; value: string }>) => boolean;
let writeFailure: WriteFailure | undefined;
type RemovalFailure = (input: Readonly<{ id: string; key: string }>) => 'throw' | 'return-false' | undefined;
let removalFailure: RemovalFailure | undefined;

/** Test-only fault injection for every MMKV-shaped adapter over the shared named store. */
export function failNativeStorageWritesWhen(predicate: WriteFailure): () => void {
  const previous = writeFailure;
  writeFailure = predicate;
  return () => { writeFailure = previous; };
}

/** Test-only removal faults are independent from set faults and retain the key on either failure. */
export function failNativeStorageRemovalsWhen(predicate: RemovalFailure): () => void {
  const previous = removalFailure;
  removalFailure = predicate;
  return () => { removalFailure = previous; };
}

export function createMMKV({ id }: { id: string }) {
  if (!stores.has(id)) stores.set(id, new Map());
  const data = stores.get(id)!;
  return {
    getString: (key: string) => data.get(key),
    set: (key: string, value: string) => {
      if (writeFailure?.({ id, key, value })) throw new Error('native storage write failed');
      data.set(key, value);
    },
    remove: (key: string) => {
      const fault = removalFailure?.({ id, key });
      if (fault === 'throw') throw new Error('native storage removal failed');
      if (fault === 'return-false') return false;
      return data.delete(key);
    },
    getAllKeys: () => [...data.keys()],
  };
}

/** One in-memory SQLite database per op-sqlite name, surviving close/reopen like a file would. */
const databases = new Map<string, DatabaseSync>();
/** The databases with a rollback journal beside them, as a write that was killed or ran out of room leaves one. */
const journals = new Set<string>();
/** How many times each named database was closed — a leaked handle is one never closed. */
export const closedDatabases = new Map<string, number>();

export function resetNativeStorage(): void {
  stores.clear();
  writeFailure = undefined;
  removalFailure = undefined;
  copyFailure = undefined;
  for (const db of databases.values()) db.close();
  databases.clear();
  journals.clear();
  closedDatabases.clear();
}

/** Whether a database file named `name` exists, as a directory listing would say. */
export function hasDatabase(name: string): boolean {
  return databases.has(name);
}

/** Leaves a journal beside the database file `name`, as a write cut short does. */
export function leaveJournal(name: string): void {
  journals.add(name);
}

/** The files stored for `name`, sidecars included, as a directory listing would say. */
export function databaseFiles(name: string): string[] {
  return [...(databases.has(name) ? [name] : []), ...(journals.has(name) ? [`${name}-journal`] : [])];
}

/** The value of the kv row `saveUserData` writes, or `undefined` when `appId`'s store holds none. */
export function savedUserData(appId: string): unknown {
  if (!hasDatabase(`${appId}.db`)) return undefined;
  const db = open({ name: `${appId}.db` });
  if (db.executeSync("SELECT 1 FROM sqlite_master WHERE name = 'kv'").rows.length === 0) return undefined;
  return db.executeSync("SELECT value FROM kv WHERE key = 'count'").rows[0]?.value;
}

/** Gives `appId`'s user-data store one kv row, as a mini-app's first save would. */
export function saveUserData(appId: string): void {
  const db = open({ name: `${appId}.db` });
  db.executeSync('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.executeSync("INSERT OR REPLACE INTO kv (key, value) VALUES ('count', '1')");
}

let copyFailure: Error | undefined;

/** Test-only: every data copy from now on fails as SQLite would report `error`, until it is cleared. */
export function failNativeCopiesWith(error: Error | undefined): void {
  copyFailure = error;
}

/** A data copy's one statement (`sql`, `storage-engine/copy.ts`'s) writes the file it is given; a store
 *  here is a database by name. The file is written, read back into the store its name stands for, and
 *  removed. */
function copyInto(db: DatabaseSync, sql: string, target: string): void {
  if (copyFailure) throw copyFailure;
  const name = path.basename(target);
  const existing = databases.get(name);
  if (existing && existing.prepare('SELECT count(*) AS n FROM sqlite_master').get()?.n !== 0) throw new Error('output file already exists');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-native-storage-'));
  try {
    const file = path.join(dir, 'copy.db');
    db.prepare(sql).run(file);
    const copy = new DatabaseSync(':memory:');
    copy.exec(`ATTACH '${file}' AS written`);
    const objects = copy.prepare('SELECT name, sql FROM written.sqlite_master WHERE type = ? AND name NOT LIKE ?').all('table', 'sqlite_%') as { name: string; sql: string }[];
    for (const table of objects) {
      copy.exec(table.sql);
      copy.exec(`INSERT INTO main."${table.name}" SELECT * FROM written."${table.name}"`);
    }
    copy.exec('DETACH written');
    existing?.close();
    databases.set(name, copy);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const READS = /^\s*(SELECT|PRAGMA|WITH)\b/i;

/** As op-sqlite 19 resolves it (cpp/OPSqlite.cpp:88-96, cpp/OPBridge.cpp:117-119): only
 *  `location: ':memory:'` opens a fresh in-memory database and creates no file; any other open,
 *  including `name: ':memory:'` without that location, is the named file under the storage base. */
export function open({ name, location }: { name: string; location?: string }) {
  const inMemory = location === ':memory:';
  if (!inMemory && !databases.has(name)) databases.set(name, new DatabaseSync(':memory:'));
  const db = inMemory ? new DatabaseSync(':memory:') : databases.get(name)!;
  return {
    executeSync(sql: string, params: unknown[] = []) {
      if (READS.test(sql)) {
        const rows = db.prepare(sql).all(...(params as never[]));
        // SQLite removes the journal of a database with no pages the first time that is read; any
        // other journal it finds no reason to replay is left where it is.
        if (!inMemory && db.prepare('PRAGMA page_count').get()?.page_count === 0) journals.delete(name);
        return { rows, insertId: 0, rowsAffected: 0 };
      }
      if (params.length === 0 && !/\?/.test(sql)) {
        db.exec(sql);
        return { rows: [], insertId: 0, rowsAffected: 0 };
      }
      const result = db.prepare(sql).run(...(params as never[]));
      return { rows: [], insertId: Number(result.lastInsertRowid), rowsAffected: Number(result.changes) };
    },
    getDbPath: () => `/storage/${name}`,
    /** Only a data copy runs statements off the JS thread: the one that writes the copy, and those that
     *  leave out of it what its code does not know. */
    async execute(sql: string, params: unknown[]): Promise<unknown> {
      if (/^(ALTER|DROP|UPDATE)\b/.test(sql)) return this.executeSync(sql, params);
      copyInto(db, sql, String(params[0]));
      return { rows: [], insertId: 0, rowsAffected: 0 };
    },
    close() {
      if (inMemory) {
        db.close();
        return;
      }
      closedDatabases.set(name, (closedDatabases.get(name) ?? 0) + 1);
    },
    /** Removes the `.db` file alone (`opsqlite_remove`): a journal beside it stays.
     *  An in-memory database has no file, so deleting it never touches the persistent one of that name. */
    delete() {
      if (inMemory) return;
      databases.get(name)?.close();
      databases.delete(name);
    },
  };
}
