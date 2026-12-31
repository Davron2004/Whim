/**
 * Deleting a store on the phone through the production entry points (`deleteStorage`, and the data
 * copy's clean-up) over the op-sqlite double, whose `delete()` removes the `.db` file alone as
 * op-sqlite's does. A copy that was killed or ran out of room leaves a journal beside its file, and a
 * delete has to take it along (#255). How SQLite itself treats one: the storage suite's `store-delete`.
 */

import { Harness } from './harness';
import { copyStorage, deleteStorage } from '../../storage-engine';
import { databaseFiles, failNativeCopiesWith, leaveJournal, resetNativeStorage, saveUserData } from './native-storage';

export async function runDeviceStoreDeleteTests(h: Harness): Promise<void> {
  await h.test('store delete on the phone: an app’s store goes with the journal beside it, and no other app’s does', () => {
    resetNativeStorage();
    for (const app of ['a', 'b']) {
      saveUserData(app);
      leaveJournal(`${app}.db`);
    }
    h.eq(databaseFiles('a.db'), ['a.db', 'a.db-journal'], 'precondition: a store with a journal beside it');
    deleteStorage({ appId: 'a' });
    h.eq([databaseFiles('a.db'), databaseFiles('b.db')], [[], ['b.db', 'b.db-journal']], 'nothing of it is left, and the other app’s files are as they were');
    leaveJournal('c.db');
    deleteStorage({ appId: 'c' });
    h.eq(databaseFiles('c.db'), [], 'a journal whose store is already gone is removed too');
    resetNativeStorage();
  });

  await h.test('store delete on the phone: a data copy that fails takes its journal along, and leaves the original alone', async () => {
    resetNativeStorage();
    saveUserData('a');
    leaveJournal('copy.db');
    failNativeCopiesWith(new Error('database or disk is full'));
    const failure = await copyStorage({ from: 'a', to: 'copy' }).then(() => undefined, (e: Error) => e);
    h.ok(failure !== undefined, 'precondition: the copy failed');
    h.eq([databaseFiles('copy.db'), databaseFiles('a.db')], [[], ['a.db']], 'nothing of the copy is left, and the original’s store is whole');
    resetNativeStorage();
  });
}
