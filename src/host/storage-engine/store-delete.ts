/**
 * Deleting a store on the device, sidecar files included (app-data-copy: an unfinished copy leaves
 * nothing behind).
 *
 * op-sqlite's `delete()` closes the connection and removes only the `.db` file. A copy that was
 * killed or ran out of room can leave a `-journal` beside it, which op-sqlite has no call to remove.
 * SQLite does: the first read of a database with no pages deletes a journal or write-ahead log of
 * the same name, whatever is in it, as a remnant of the file that was there before. So the store is
 * deleted, a new empty one is opened in its place and read once, and that one is deleted too.
 *
 * Reading the old store before deleting it would not do: SQLite leaves a journal it does not find
 * worth replaying, and refuses a half-written database outright.
 */

/** The slice of an op-sqlite database handle a delete uses. */
export interface DeletableDb {
  executeSync(sql: string, params?: never[]): unknown;
  /** Closes the connection and removes the `.db` file alone. */
  delete(): void;
}

/** Delete the store `open` connects to. A store that does not exist is a no-op: `open` creates the
 *  file it is asked for. Throws when it cannot finish; doing it again finishes it. */
export function deleteStore(open: () => DeletableDb): void {
  open().delete();
  const empty = open();
  try {
    empty.executeSync('SELECT count(*) FROM sqlite_master', []);
  } finally {
    empty.delete();
  }
}
