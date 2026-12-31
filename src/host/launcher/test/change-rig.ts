/** Changes of installed apps as the making flow asks for them, and the entries an older Whim left on
 *  phones, for suites that need either without driving the shell. */
import type { MemoryFs } from '../../version-store';
import type { AppIndex, InstalledApp } from '../app-index';
import type { Change, ChangeBase, StoreAccess, UpdateSpec } from '../store-access';

/** A change of `app` asked for on the version it is on now: onto the app, or onto a copy of it. */
export async function changeFrom(access: StoreAccess, app: InstalledApp, copy?: ChangeBase['copy']): Promise<Change> {
  const versionId = (await access.activeId(app)) ?? 'no version';
  return { app, base: { versionId, ...(copy ? { copy } : {}) } };
}

/** `app`'s next version, landed as a change made from the version it is on. */
export async function rebuild(access: StoreAccess, app: InstalledApp, spec: UpdateSpec): Promise<InstalledApp> {
  return access.landChange(await changeFrom(access, app), spec);
}

/** Leaves `app`'s line as a copy made before Whim wrote down which version a copy was made from. */
export async function forgetWhereItWasCopied(files: MemoryFs, app: InstalledApp): Promise<void> {
  await files.unlink(`/whim/apps/${app.storeId}/.git/refs/whim/start/${app.lineageId}`);
}

/** An entry that shares `app`'s saved data, as Whim wrote one until changes stopped making them (#184):
 *  a line of its own from `app`'s active version, in `app`'s storage group. Phones still hold these. */
export async function sharerOf(access: StoreAccess, index: AppIndex, app: InstalledApp): Promise<InstalledApp> {
  const line = await access.fork(app);
  const sharer: InstalledApp = { ...line, storageGroupId: access.engineAppId(app) };
  if (app.dataCopied) sharer.dataCopied = true;
  else delete sharer.dataCopied;
  index.put(sharer);
  return sharer;
}
