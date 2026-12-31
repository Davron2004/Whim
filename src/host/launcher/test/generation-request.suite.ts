/**
 * generation-request Node suite (task 3.6, #52-D5, generation-loop chain-3): behavioral coverage
 * for `buildGenerateRequest`'s device-seam rules —
 *   - a legacy entry (no `source.ts` snapshot) omits `app.source` entirely
 *   - a grouped entry's `app.appliedSchema` is the whole group's live union, not its own
 *     `record.schemaArtifact`
 *   - a fresh share-data fork inherits the founder's union before it has written anything itself
 *   - a brand-new app (no `editing`) ships no `app` at all
 *
 * `appliedSchema` is exercised against a REAL file-backed storage engine (mirrors
 * `shared-storage.suite.ts`'s file-per-appId convention), so "the union contains both members'
 * fields" is genuine engine behavior, not a stub.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { Harness } from './harness';
import { changeFrom, rebuild, sharerOf } from './change-rig';
import { createMemoryStore, MapKVBackend } from '../../version-store';
import { AppIndex } from '../app-index';
import { StoreAccess } from '../store-access';
import {
  buildGenerateRequest,
  buildRewriteAppContext,
  APP_CONTEXT_DESCRIPTION_MAX_CHARS,
  AppliedSchemaReader,
  DECLARED_FIELDS_MAX,
} from '../generation-request';
import type { InstalledApp } from '../app-index';
import { createEngine } from '../../storage-engine/engine';
import { createNodeSqlExecutor, readAppliedSchemaFromFile } from '../../storage-engine/bindings/node-sqlite';
import { SchemaArtifact } from '../../storage-engine/contract';
import type { AppRecord } from '../../bridge/contract';
import { GenerateRequest, MAX_DECLARED_FIELDS } from '@whim/contract';
import { log } from '../../logging';

const REC = (id: string, schemaArtifact?: SchemaArtifact): AppRecord => ({
  appId: id,
  name: id,
  manifest: { capabilities: ['storage'] },
  ...(schemaArtifact ? { schemaArtifact } : {}),
});

function harnessAccess() {
  const store = createMemoryStore({ autoCompact: false });
  const index = new AppIndex(new MapKVBackend());
  const access = new StoreAccess({ store, index });
  return { index, access };
}

/** A file-backed applied-schema reader: the SAME appId always resolves to the SAME file on
 *  disk, mirroring the device's `storage/<appId>.db` convention and `store-access.ts#engineAppId`. */
function fileAppliedReader(dir: string): AppliedSchemaReader {
  return (appId: string) => readAppliedSchemaFromFile(path.join(dir, `${appId}.db`));
}

/** Opens `schema` against `appId`'s file (real engine, real DDL) and closes it — the live-db
 *  side of a scenario, distinct from the entry's own `record.schemaArtifact`. */
function writeLiveSchema(dir: string, appId: string, schema: SchemaArtifact): void {
  const engine = createEngine(createNodeSqlExecutor(path.join(dir, `${appId}.db`)));
  engine.open(schema);
  engine.close();
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'whim-generation-request-'));
}

const foundersSchema: SchemaArtifact = {
  schemaVersion: 1,
  collections: { Notes: { id: 'c1', tombstones: [], fields: { body: { id: 'f1', type: 'text' } } } },
};

const sharersAddedField: SchemaArtifact = {
  schemaVersion: 1,
  collections: { Notes: { id: 'c1', tombstones: [], fields: { notes: { id: 'f9', type: 'text', default: '' } } } },
};

/** A storage app whose display names differ from the burned ids underneath them, so a context
 *  carrying either can be told apart. */
const habitsSchema: SchemaArtifact = {
  schemaVersion: 1,
  collections: {
    Completions: {
      id: 'c1',
      tombstones: [],
      fields: { Date: { id: 'f1', type: 'date' }, Note: { id: 'f2', type: 'text' } },
    },
  },
};

/** An installed entry with no store behind it — enough for the pure rewrite-context builder.
 *  `recordName` defaults to `name` (the usual case); passing it separately builds the DIVERGENT
 *  state a rebuild leaves behind, where the grid and the stored record disagree. */
function entryFor(id: string, name: string, schemaArtifact?: SchemaArtifact, recordName = name): InstalledApp {
  return {
    id,
    name,
    createdAt: 0,
    lineageId: 'main',
    record: { ...REC(id, schemaArtifact), name: recordName },
  };
}

function fieldIds(applied: unknown, collectionId: string): string[] {
  const collections = (applied as { collections: { id: string; active: { id: string }[] }[] }).collections;
  return collections.find(c => c.id === collectionId)?.active.map(c => c.id) ?? [];
}

export async function runGenerationRequestTests(h: Harness): Promise<void> {
  await h.test('generation-request: a brand-new app (no editing) ships no `app` at all', async () => {
    const { access } = harnessAccess();
    const readApplied: AppliedSchemaReader = () => { throw new Error('must not be called for a new-app request'); };
    const request = await buildGenerateRequest(access, readApplied, undefined, 'make me a timer');
    h.eq(request, { prompt: 'make me a timer' }, 'a new-app request is exactly {prompt}, no app key');
  });

  await h.test('generation-request: a legacy entry (no source.ts) omits app.source entirely', async () => {
    const { access } = harnessAccess();
    const dir = tmpDir();
    try {
      const orig = await access.install({ id: 'legacy', name: 'Legacy', record: REC('legacy'), bundleSource: 'BUNDLE', prompt: 'p1' });
      const request = await buildGenerateRequest(access, fileAppliedReader(dir), await changeFrom(access, orig), 'edit legacy app');
      h.ok(request.app != null, 'an editing request still carries an app section');
      h.ok(!('source' in (request.app as object)), 'app.source key must be absent, not merely undefined-valued, for a legacy entry');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await h.test('generation-request: a non-legacy entry sends its real source.ts, not the bundle', async () => {
    const { access } = harnessAccess();
    const dir = tmpDir();
    try {
      const orig = await access.install({ id: 'fresh', name: 'Fresh', record: REC('fresh'), bundleSource: 'BUNDLE_TEXT', source: 'ORIGINAL_TS', prompt: 'p1' });
      const request = await buildGenerateRequest(access, fileAppliedReader(dir), await changeFrom(access, orig), 'edit fresh app');
      h.eq(request.app?.source, 'ORIGINAL_TS', 'app.source is the genuine source.ts artifact');
      h.ok(request.app?.source !== 'BUNDLE_TEXT', 'app.source is never the compiled bundle text');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await h.test('generation-request: a grouped entry ships the whole group\'s live union, not its own record.schemaArtifact', async () => {
    const { index, access } = harnessAccess();
    const dir = tmpDir();
    try {
      const orig = await access.install({ id: 'wc', name: 'WC', record: REC('wc', foundersSchema), bundleSource: 'V1', prompt: 'p1' });
      writeLiveSchema(dir, 'wc', foundersSchema); // founder's own field lands in the group's live db

      const shared = await sharerOf(access, index, orig);
      writeLiveSchema(dir, access.engineAppId(shared), sharersAddedField); // sharer adds its own field to the SAME group file

      // The sharer's own stored record.schemaArtifact never learned about the founder's field —
      // proving appliedSchema is NOT sourced from it.
      const sharedEntryWithOwnSchema = { ...shared, record: REC(shared.id, sharersAddedField) };
      const request = await buildGenerateRequest(access, fileAppliedReader(dir), await changeFrom(access, sharedEntryWithOwnSchema), 'edit sharer');

      h.eq(access.engineAppId(shared), 'wc', 'sanity: the sharer resolves to the founder\'s group id');
      h.ok(fieldIds(request.app?.appliedSchema, 'c1').includes('f1'), 'appliedSchema includes the FOUNDER\'s field (f1) — absent from the sharer\'s own record.schemaArtifact');
      h.ok(fieldIds(request.app?.appliedSchema, 'c1').includes('f9'), 'appliedSchema includes the SHARER\'s own field (f9) too — the whole group\'s union');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await h.test('generation-request: a fresh share-data fork inherits the founder\'s union before writing anything itself', async () => {
    const { index, access } = harnessAccess();
    const dir = tmpDir();
    try {
      const orig = await access.install({ id: 'wc2', name: 'WC2', record: REC('wc2', foundersSchema), bundleSource: 'V1', prompt: 'p1' });
      writeLiveSchema(dir, 'wc2', foundersSchema); // only the founder has ever written to the group

      const shared = await sharerOf(access, index, orig); // the fork itself never opens the engine
      const request = await buildGenerateRequest(access, fileAppliedReader(dir), await changeFrom(access, shared), 'edit fresh sharer');

      h.ok(fieldIds(request.app?.appliedSchema, 'c1').includes('f1'), 'a fork that has never written anything still sees the founder\'s field via the shared group id');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ── buildRewriteAppContext — what the plan step tells the rewrite about the app it changes
  //    (spec "A rewrite for an edit carries the app it is changing"). Pure: plain entries, no
  //    store, no engine.

  await h.test('rewrite-context: a re-prompt carries the app name and its collections by display name', () => {
    const entry = entryFor('habits', 'Habit Tracker', habitsSchema);
    h.eq(
      buildRewriteAppContext(entry),
      { name: 'Habit Tracker', collections: [{ name: 'Completions', fields: ['Date', 'Note'] }] },
      'the display names the user would use, in artifact order',
    );
  });

  await h.test('rewrite-context: the name is the one the grid shows, not the stored record\'s', () => {
    // A rebuild whose model renamed the app unprompted leaves the two divergent: `StoreAccess`
    // never refreshes `entry.name` from the wire record, so the tile still reads the user's
    // name while `record.name` reads the model's. The re-prompt must present the user's — that
    // is how the next rewrite heals an unprompted rename instead of ratifying it.
    const renamed = entryFor('habits', 'Habit Tracker', habitsSchema, 'Streak Tracker');
    h.eq(renamed.record.name, 'Streak Tracker', 'setup: the stored record carries the model\'s rename');
    h.eq(
      buildRewriteAppContext(renamed)?.name,
      'Habit Tracker',
      'the context carries the user-visible entry name, never record.name',
    );
  });

  await h.test('rewrite-context: display names only — no ids, no source, no records', () => {
    const rendered = JSON.stringify(buildRewriteAppContext(entryFor('habits', 'Habit Tracker', habitsSchema)));
    for (const forbidden of ['c1', 'f1', 'f2', 'schemaVersion', 'tombstones', 'type', 'appId']) {
      h.ok(!rendered.includes(forbidden), `the context carries no "${forbidden}"`);
    }
  });

  await h.test('rewrite-context: composing a new app (no editing) has no context at all', () => {
    h.eq(buildRewriteAppContext(undefined), undefined, 'undefined, so the request sends no app key');
  });

  await h.test('rewrite-context: an app that stores nothing is named with no collections key', () => {
    const context = buildRewriteAppContext(entryFor('tips', 'Tip Splitter'));
    h.eq(context, { name: 'Tip Splitter' }, 'the name alone — absent and empty mean the same thing');
  });

  await h.test('rewrite-context: a collection whose fields were all retired is still a concept it keeps', () => {
    const retired: SchemaArtifact = {
      schemaVersion: 1,
      collections: { Completions: { id: 'c1', tombstones: ['f1'], fields: {} } },
    };
    h.eq(
      buildRewriteAppContext(entryFor('habits', 'Habit Tracker', retired)),
      { name: 'Habit Tracker', collections: [{ name: 'Completions', fields: [] }] },
      'listed with an empty field list rather than dropped',
    );
  });

  // ── buildRewriteAppContext — description (shared by the clarify AND rewrite calls) ───────────

  await h.test('rewrite-context: a supplied description is carried, trimmed of nothing under the cap', () => {
    const entry = entryFor('habits', 'Habit Tracker', habitsSchema);
    h.eq(
      buildRewriteAppContext(entry, 'Tracks daily habits and streaks.'),
      { name: 'Habit Tracker', collections: [{ name: 'Completions', fields: ['Date', 'Note'] }], description: 'Tracks daily habits and streaks.' },
      'the description rides alongside the name and collections',
    );
  });

  await h.test('rewrite-context: an absent or empty description sends no description key at all', () => {
    const entry = entryFor('tips', 'Tip Splitter');
    h.eq(buildRewriteAppContext(entry), { name: 'Tip Splitter' }, 'no description argument at all');
    h.eq(buildRewriteAppContext(entry, undefined), { name: 'Tip Splitter' }, 'explicitly undefined');
    h.eq(buildRewriteAppContext(entry, ''), { name: 'Tip Splitter' }, 'an empty string is the same absence, not a blank key');
  });

  await h.test('rewrite-context: a description is capped at 1200 chars, at the wire boundary', () => {
    const entry = entryFor('tips', 'Tip Splitter');
    const long = 'x'.repeat(APP_CONTEXT_DESCRIPTION_MAX_CHARS + 500);
    const context = buildRewriteAppContext(entry, long);
    h.eq(context?.description?.length, APP_CONTEXT_DESCRIPTION_MAX_CHARS, 'the builder itself re-enforces the cap, regardless of what the caller already trimmed');
    h.eq(context?.description, 'x'.repeat(APP_CONTEXT_DESCRIPTION_MAX_CHARS), 'and keeps the FIRST N characters, not an arbitrary slice');
  });

  await h.test('rewrite-context: composing a new app carries no description either', () => {
    h.eq(buildRewriteAppContext(undefined, 'irrelevant — there is no app to describe'), undefined, 'undefined editing wins regardless of description');
  });

  await h.test('generation-request: an app with more declared fields than the server takes sends the newest ones, so it can still be changed (#213)', async () => {
    h.eq(DECLARED_FIELDS_MAX, MAX_DECLARED_FIELDS, 'the device cuts at the length the contract refuses beyond');
    // `count` fields of one collection, numbered up from `first`, as one version declares them.
    const declaring = (collection: string, first: number, count: number): SchemaArtifact => ({
      schemaVersion: 1,
      collections: {
        [collection]: {
          id: collection,
          tombstones: [],
          fields: Object.fromEntries(Array.from({ length: count }, (_, i) => [`field ${first + i}`, { id: `f${first + i}`, type: 'text' as const, default: '' }])),
        },
      },
    });
    const cases = [
      { what: 'the older version’s field', v1: declaring('c2', 1, 1), v2: declaring('c1', 1, MAX_DECLARED_FIELDS), sent: MAX_DECLARED_FIELDS, left: 'c2/f1' },
      { what: 'the lowest id of a single version', v1: declaring('c1', 1, 1), v2: declaring('c1', 1, MAX_DECLARED_FIELDS + 1), sent: MAX_DECLARED_FIELDS, left: 'c1/f1' },
      { what: 'nothing at the limit', v1: declaring('c1', 1, 1), v2: declaring('c1', 1, MAX_DECLARED_FIELDS), sent: MAX_DECLARED_FIELDS, left: undefined },
    ];
    for (const { what, v1, v2, sent, left } of cases) {
      const { access } = harnessAccess();
      const orig = await access.install({ id: 'grown', name: 'Grown', record: REC('grown', v1), bundleSource: 'V1', prompt: 'p1' });
      const grown = await rebuild(access, orig, { record: REC('grown', v2), bundleSource: 'V2', prompt: 'p2' });
      log.buffer.clear();
      const request = await buildGenerateRequest(access, () => ({ collections: [] }), await changeFrom(access, grown), 'add a field');
      const keys = (request.app?.declaredFields ?? []).map((f) => `${f.collection}/${f.id}`);
      const declared = [v1, v2].flatMap((v) => Object.values(v.collections).flatMap((c) => Object.values(c.fields).map((f) => `${c.id}/${f.id}`)));
      h.eq(keys.length, sent, `${what}: ${sent} fields go out`);
      h.eq([...new Set(declared)].filter((key) => !keys.includes(key)), left === undefined ? [] : [left], `${what}: is what stays behind`);
      h.ok(GenerateRequest.safeParse(request).success, `${what}: the server takes the request`);
      const warnings = log.buffer.snapshot().filter((r) => r.level === 'warn');
      h.eq(warnings.map((r) => r.fields), left === undefined ? [] : [{ found: sent + 1, sent }], `${what}: one warning when something was left, none otherwise`);
    }
  });

  await h.test('generation-request: an ungrouped entry with no live db yet gets the empty applied schema', async () => {
    const { access } = harnessAccess();
    const dir = tmpDir();
    try {
      const orig = await access.install({ id: 'never-opened', name: 'Never Opened', record: REC('never-opened'), bundleSource: 'V1', prompt: 'p1' });
      const request = await buildGenerateRequest(access, fileAppliedReader(dir), await changeFrom(access, orig), 'edit');
      h.eq(request.app?.appliedSchema, { collections: [] }, 'no live db yet -> the empty applied schema, not an error');
      h.ok(GenerateRequest.safeParse(request).success, 'which the server takes');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
