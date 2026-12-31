/**
 * One-time copy of an app's whole user-data store into a new store (copy-app-data, design D1).
 *
 * The copy is a single `VACUUM INTO` run on a connection to the source: one read transaction, so
 * it captures one committed state of every table — each collection with its retired columns,
 * `kv`, `_meta` byte for byte — and keeps every row id (`INTEGER PRIMARY KEY`). It writes a new
 * file and runs no statement that writes the source. The new file is then opened and verified
 * (`PRAGMA quick_check` is `ok`, and its `_meta` holds every identity of the source's accumulated
 * schema read just before the snapshot) before the copy resolves. Any failure deletes the file
 * the copy wrote and rejects with a `DataCopyError`.
 *
 * This module is the only place in `src/` that may contain the SQL keyword for that statement, or one
 * that removes a table or a column (the storage suite scans for both). The engine's two-DDL-forms rule
 * is about what the engine runs against a live store. What is removed here is removed from a store no
 * code has ever opened, and from no other: only `NewStore` can do it, and only the statement above,
 * which refuses a target that holds anything, makes a `NewStore`.
 *
 * Pure over an injected opener: `copy-device.ts` (op-sqlite) and `copy-node.ts` (node:sqlite).
 */

import { BUSY_TIMEOUT_MS } from './busy-timeout';
import { BURNED_ID_RE } from './contract';
import { APPLIED_KEY, META_TABLE, readAppliedSchema } from './engine';
import { SqlBindValue } from './marshal';
import { AppliedCollection, AppliedSchema } from './schema';
import { SqlExecutor } from './sql-executor';
import { messageOf } from '../logging/message-of';
import { CopyReport, CopyStorage, DataCopyError, DataCopyErrorKind, isSupersetSchema, splitByKnown } from './copy-contract';

/** One connection to one store file. */
export interface CopyConnection {
  /** Synchronous statements: reads and per-connection pragmas. */
  readonly sql: SqlExecutor;
  /** The directory holding this connection's file; a copy is written beside its source. */
  readonly dir: string;
  /** Run one statement, off the JS thread where the binding can (op-sqlite's async `execute`). */
  runAsync(statement: string, params: SqlBindValue[]): Promise<void>;
}

export interface CopyOpener {
  /** Connect to appId's store. Throws when the store cannot be opened. */
  open(appId: string): CopyConnection;
  /** Delete appId's store file and any sidecar beside it. A store that does not exist is a no-op. */
  remove(appId: string): void;
}

/** The file name a store has in the storage directory; both bindings use this form. */
export function storeFileName(appId: string): string {
  return `${appId}.db`;
}

// SQLite primary result codes the classification reads (sqlite3.h).
const SQLITE_CORRUPT = 11;
const SQLITE_FULL = 13;
const SQLITE_NOTADB = 26;

/** SQLite's own message for each code (`sqlite3ErrStr`), for an error that carries no code. */
const ERRSTR_CODES: ReadonlyArray<[string, number]> = [
  ['database or disk is full', SQLITE_FULL],
  ['database disk image is malformed', SQLITE_CORRUPT],
  ['file is not a database', SQLITE_NOTADB],
];

/** SQLite's message when `VACUUM INTO` finds a non-empty file at its target. */
const TARGET_EXISTS = 'output file already exists';

/** The SQLite primary result code an error reports. node:sqlite puts it in `errcode`, op-sqlite (since
 *  19) in `code` and `extendedCode`; any of them may hold an extended code, whose low byte is the
 *  primary one. The message is read only when none is there: its wording is the binding's to change. */
function sqliteCode(err: unknown): number | undefined {
  const { errcode, code, extendedCode } = (err ?? {}) as { errcode?: unknown; code?: unknown; extendedCode?: unknown };
  const reported = [errcode, code, extendedCode].find((c): c is number => typeof c === 'number' && c > 0);
  if (reported !== undefined) return reported % 256;
  const message = messageOf(err);
  return ERRSTR_CODES.find(([text]) => message.includes(text))?.[1];
}

type Phase = 'source' | 'snapshot' | 'verify';

/** The kind a failure in `phase` reports. Running out of space is `no_space` wherever it happens;
 *  a source found corrupt while it is being read is `source_unreadable`. */
function classify(err: unknown, phase: Phase): DataCopyError {
  if (err instanceof DataCopyError) return err;
  const code = sqliteCode(err);
  let kind: DataCopyErrorKind;
  if (code === SQLITE_FULL) kind = 'no_space';
  else if (phase === 'source') kind = 'source_unreadable';
  else if (phase === 'verify') kind = 'verify_failed';
  else if (code === SQLITE_CORRUPT || code === SQLITE_NOTADB) kind = 'source_unreadable';
  else kind = 'io';
  return new DataCopyError(kind, `data copy failed (${phase}): ${messageOf(err)}`, err);
}

/** A store id becomes a file name: it must not be able to name another directory. */
function assertStoreId(appId: string): void {
  if (!appId || appId === '.' || appId === '..' || /[/\\\0]/.test(appId)) {
    throw new DataCopyError('io', `data copy refused: "${appId}" is not a store id`);
  }
}

function firstValue(sql: SqlExecutor, statement: string): string | number | bigint | null | undefined {
  const row = sql.execute(statement).rows[0] ?? {};
  return row[Object.keys(row)[0]] as string | number | bigint | null | undefined;
}

/** Delete what a failed copy wrote, keeping the failure that caused it as the rejection. */
function removeQuietly(opener: CopyOpener, appId: string): void {
  try {
    opener.remove(appId);
  // eslint-disable-next-line no-restricted-syntax -- intentional: the copy's own failure is the error to report; a leftover file is still deleted by the launcher's copy-journal sweep
  } catch {
    /* the original failure is what matters */
  }
}

function checkFile(sql: SqlExecutor): void {
  const check = firstValue(sql, 'PRAGMA quick_check');
  if (check !== 'ok') throw new DataCopyError('verify_failed', `data copy failed verification: quick_check returned ${String(check)}`);
}

/** A burned id as an SQL name. */
function named(id: string): string {
  if (!BURNED_ID_RE.test(id)) throw new DataCopyError('verify_failed', `data copy failed verification: "${id}" is not a burned id`);
  return `"${id}"`;
}

/** The columns a collection's table has: the engine's own record id, then its fields. None: no table. */
function columnsOf(sql: SqlExecutor, collection: string): Set<string> {
  return new Set(sql.execute(`PRAGMA table_info(${named(collection)})`).rows.map(row => String(row.name)));
}

/**
 * The store one copy has just written. `write` is the only way to have one, and it takes a file that did
 * not exist or was empty: no app has opened what it holds, and none can before the copy resolves, since
 * no entry names it yet. That is what allows `finish` to take something out of it. A source, or a store
 * an app has run on, can never be one.
 */
class NewStore {
  private constructor(
    private readonly opener: CopyOpener,
    private readonly appId: string,
  ) {}

  static async write(opener: CopyOpener, source: CopyConnection, appId: string): Promise<NewStore> {
    await source.runAsync('VACUUM INTO ?', [`${source.dir}/${storeFileName(appId)}`]);
    return new NewStore(opener, appId);
  }

  /** Open the copy, check it holds everything `sourceSchema` names, leave in it only what `known` names
   *  (when given), and close it; returns its size in bytes. */
  async finish(sourceSchema: AppliedSchema, known: AppliedSchema | undefined): Promise<number> {
    const target = this.opener.open(this.appId);
    try {
      checkFile(target.sql);
      if (!isSupersetSchema(readAppliedSchema(target.sql), sourceSchema)) {
        throw new DataCopyError('verify_failed', 'data copy failed verification: the copy lacks part of the source schema');
      }
      if (known) await this.keepOnly(target, known);
      return Number(firstValue(target.sql, 'PRAGMA page_count')) * Number(firstValue(target.sql, 'PRAGMA page_size'));
    } finally {
      target.sql.close();
    }
  }

  /** No transaction holds the statements together: a copy cut short here is one whose file is deleted. */
  private async keepOnly(target: CopyConnection, known: AppliedSchema): Promise<void> {
    const { kept, gained } = splitByKnown(readAppliedSchema(target.sql), known);
    if (gained.collections.length === 0 && gained.fields.length === 0) return;
    target.sql.execute('PRAGMA synchronous = FULL');
    for (const collection of gained.collections) await target.runAsync(`DROP TABLE ${named(collection)}`, []);
    for (const { collection, id } of gained.fields) await target.runAsync(`ALTER TABLE ${named(collection)} DROP COLUMN ${named(id)}`, []);
    await target.runAsync(`UPDATE "${META_TABLE}" SET v = ? WHERE k = ?`, [JSON.stringify(kept), APPLIED_KEY]);
    checkFile(target.sql);
    const agrees = ({ id, active, retired }: AppliedCollection): boolean => {
      const columns = columnsOf(target.sql, id);
      return columns.size === 1 + active.length + retired.length && [...active, ...retired].every(f => columns.has(f.id));
    };
    if (!kept.collections.every(agrees) || gained.collections.some(c => columnsOf(target.sql, c).size > 0)) {
      throw new DataCopyError('verify_failed', 'data copy failed verification: the copy’s tables and its schema disagree');
    }
  }
}

/**
 * Copy store `from` into a new store `to`, without what `known` does not name when it is given. A target that already holds data is refused with `io`
 * and left as it is. Every other failure deletes whatever the copy wrote before rejecting.
 */
export async function copyStore(opener: CopyOpener, args: Parameters<CopyStorage>[0]): Promise<CopyReport> {
  const started = Date.now();
  assertStoreId(args.from);
  assertStoreId(args.to);
  if (args.from === args.to) throw new DataCopyError('io', 'data copy refused: source and target are the same store');

  let source: CopyConnection;
  let sourceSchema: AppliedSchema;
  try {
    source = opener.open(args.from);
  } catch (err) {
    throw classify(err, 'source');
  }

  let wroteTarget = false;
  try {
    try {
      // A read that throws for an unreadable file (readAppliedSchema treats any failure as "no
      // schema yet", which would hide a corrupt source).
      firstValue(source.sql, 'SELECT count(*) FROM sqlite_master');
      sourceSchema = readAppliedSchema(source.sql);
    } catch (err) {
      throw classify(err, 'source');
    }

    // Connection settings only; neither writes the source. FULL syncs the copy before the
    // statement returns (design D2, Durability); the timeout rides out a writer's brief commit.
    source.sql.execute('PRAGMA synchronous = FULL');
    source.sql.execute(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);

    wroteTarget = true;
    let written: NewStore;
    try {
      written = await NewStore.write(opener, source, args.to);
    } catch (err) {
      if (messageOf(err).includes(TARGET_EXISTS)) {
        wroteTarget = false;
        throw new DataCopyError('io', `data copy refused: a store already exists under "${args.to}"`, err);
      }
      throw classify(err, 'snapshot');
    }

    let bytes: number;
    try {
      bytes = await written.finish(sourceSchema, args.known);
    } catch (err) {
      throw classify(err, 'verify');
    }
    return { bytes, ms: Date.now() - started };
  } catch (err) {
    if (wroteTarget) removeQuietly(opener, args.to);
    throw err instanceof DataCopyError ? err : classify(err, 'snapshot');
  } finally {
    source.sql.close();
  }
}
