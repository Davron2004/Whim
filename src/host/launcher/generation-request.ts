/**
 * generation-request — builds the edit-flow's `GenerateRequest.app` (#52-D5, design D13).
 * Kept separate from `LauncherRoot.tsx` so it is directly Node-testable (mirrors
 * `history-logic.ts`'s split): `LauncherRoot` pulls in `react-native`/
 * `react-native-safe-area-context` and cannot be imported (only read) under Node.
 *
 * `@whim/contract` is a TYPE-ONLY import — importing the zod schema VALUES here would pull zod
 * into the Metro bundle graph (the same discipline `generation-client.ts` documents).
 */
import type { Clarification, DeclaredField, GenerateRequest, RewriteRequest } from '@whim/contract';
import { diffSchemas, emptyApplied, type AppliedCollection, type AppliedSchema } from '../storage-engine/schema';
import type { SchemaArtifact } from '../storage-engine/contract';
import type { InstalledApp } from './app-index';
import type { Change, StoreAccess } from './store-access';
import { log } from '../logging';
import { CHANNELS } from '../logging/channels';
import { messageOf } from '../logging/message-of';

/**
 * Reads a storage group's LIVE, accumulated applied-schema union for `appId` (always called
 * with `access.engineAppId(entry)`) — side-effect-free: applies no artifact, runs no DDL,
 * returns `emptyApplied()` for a database that has never been created. Injected so this module
 * stays op-sqlite-free: `LauncherRoot` supplies the device peek (`peekAppliedSchema` from
 * `../storage-engine`); the Node suite supplies a file-backed one built the same way
 * `shared-storage.suite.ts` builds its file-backed engine factory.
 */
export type AppliedSchemaReader = (appId: string) => AppliedSchema;

/** The most entries `declaredFields` may have (the contract's `MAX_DECLARED_FIELDS`, whose value cannot be
 *  imported here): the server refuses a request with more, so an app over it could never be changed
 *  again. What stays behind is the oldest, whose ids are the least likely to be allocated again. */
export const DECLARED_FIELDS_MAX = 512;

/**
 * `GenerateRequest.app` for the edit flow (design D5/D13). `undefined` for the new-app flow
 * (`change` absent), which sends no `app` at all — unchanged from before this change.
 *
 * For an edit, the request describes the version the change is made from (`Change.base`), whichever
 * version is active by now, because the change will follow that version (`StoreAccess.landChange`):
 * its code and the manifest and schema it runs with are read together, never the code from the store
 * and the record from the caller's `change.app`, which can be older than an Undo. `source` is included ONLY when that
 * version has a genuine `source.ts` artifact — omitted entirely for a legacy snapshot, never
 * substituted with compiled bundle text. `appliedSchema` is ALWAYS sourced from `readApplied` for
 * `access.engineAppId(entry)` — the storage group's live accumulated union — NEVER from the
 * version's declared schema (`schema`; the two can legitimately differ for a grouped entry). On a copy
 * with the app's data it is the app's too, which the copy will begin as. A copy that starts fresh has a
 * store of its own that only its own versions ever open: the one the change is made from and those
 * before it. So its change is checked against the store that version makes (`madeBy`), and declares
 * what those before it add; nothing from the app's store or its later versions, which it never meets.
 *
 * `declaredFields` carries the fields saved versions declare that the store has not created yet
 * (`fieldsNotHeld`, decision #82): burned ids the server counts in the floor and keeps the type of,
 * while still asking a default of a change that names one — the store has no column for it. They
 * are never folded into `appliedSchema`, where a reuse would read as a rollback across a tombstone
 * and need no default, and a server that predates the field (it strips it) checks the true store.
 *
 * `clarifications` carries the clarify exchange's answers by value (the server holds no state
 * between that exchange and the request that follows it). An empty list is sent as no field at
 * all: absent and empty both mean "the user answered nothing", which is the common case. `name` is a new
 * app's, from its plan; a change sends none, because the app keeps its own.
 */
export async function buildGenerateRequest(
  access: StoreAccess,
  readApplied: AppliedSchemaReader,
  change: Change | undefined,
  prompt: string,
  clarifications: readonly Clarification[] = [],
  name?: string,
): Promise<GenerateRequest> {
  const answers = clarifications.length > 0 ? { clarifications: [...clarifications] } : {};
  if (!change) return { prompt, ...answers, ...(name === undefined ? {} : { name }) };
  const { versionId, copy } = change.base;
  const fresh = copy === 'fresh';
  const { app, source } = await access.versionEdit(change.app, versionId);
  const declared = await access.declaredSchemas(app, fresh ? versionId : undefined).catch((e: unknown) => {
    log.warn(CHANNELS.gen, 'saved versions could not be read for the burned-ID floor', { detail: messageOf(e) });
    return [];
  });
  const appliedSchema = fresh ? madeBy(app.record.schemaArtifact) : readApplied(access.engineAppId(app));
  const notHeld = fieldsNotHeld(appliedSchema, declared);
  const declaredFields = notHeld.slice(0, DECLARED_FIELDS_MAX);
  if (declaredFields.length < notHeld.length) {
    log.warn(CHANNELS.gen, 'more declared fields than a request may carry, so the oldest stay behind', { found: notHeld.length, sent: declaredFields.length });
  }
  return {
    prompt,
    ...answers,
    app: {
      ...(source != null ? { source } : {}),
      manifest: app.record.manifest as unknown as Record<string, unknown>,
      schema: (app.record.schemaArtifact ?? {}) as unknown as Record<string, unknown>,
      appliedSchema,
      ...(declaredFields.length > 0 ? { declaredFields } : {}),
    },
  };
}

/**
 * The collections and fields a change was written knowing of: everything its request told the server is
 * stored or declared. Kept on the attempt (`PendingBuildRecord.knownSchema`), because the app goes on
 * being used while the change is made: a field it gains meanwhile can have the id the change gave to one
 * of its own, which matters when the change lands on a copy of the app's data (decision #95).
 */
export function knownSchemaOf(app: NonNullable<GenerateRequest['app']>): AppliedSchema {
  const known = new Map<string, AppliedCollection>();
  const collection = (id: string): AppliedCollection => {
    const into = known.get(id) ?? { id, active: [], retired: [] };
    known.set(id, into);
    return into;
  };
  for (const { id, active, retired } of (app.appliedSchema as AppliedSchema | undefined)?.collections ?? []) known.set(id, { id, active: [...active], retired: [...retired] });
  const schema = app.schema as Partial<SchemaArtifact>;
  const declared = [
    ...Object.values(schema.collections ?? {}).flatMap((c) => {
      collection(c.id); // known even when every field of it is retired
      return Object.values(c.fields).map((f) => ({ collection: c.id, id: f.id, type: f.type }));
    }),
    ...(app.declaredFields ?? []),
  ];
  for (const { collection: id, ...field } of declared) {
    const { active, retired } = collection(id);
    if (![...active, ...retired].some((held) => held.id === field.id)) retired.push(field);
  }
  return { collections: [...known.values()] };
}

/** What an empty store holds once a version declaring `schema` has opened it, by the engine's own diff. */
function madeBy(schema: SchemaArtifact | undefined): AppliedSchema {
  const opened = schema && diffSchemas(emptyApplied(), schema);
  return opened && opened.kind !== 'conflict' ? opened.nextApplied : emptyApplied();
}

/**
 * Every field a saved version declares that `applied` does not hold — a version delivered and never
 * opened, or one a rollback left behind — once per collection and id, the first declaration's type
 * kept (a burned id's type never changes, so later ones agree). Collections the store does not hold
 * yet are included: their ids are burned the same way. Newest first: `declared` is each app's versions
 * from the newest back, and within one a higher id is a newer field, since ids only ever count up.
 */
function fieldsNotHeld(applied: AppliedSchema, declared: readonly SchemaArtifact[]): DeclaredField[] {
  const held = new Set(applied.collections.flatMap((c) => [...c.active, ...c.retired].map((f) => `${c.id}/${f.id}`)));
  const fields: DeclaredField[] = [];
  for (const schema of declared) {
    for (const collection of Object.values(schema.collections)) {
      for (const field of Object.values(collection.fields).sort((a, b) => ordinal(b.id) - ordinal(a.id))) {
        const key = `${collection.id}/${field.id}`;
        if (held.has(key)) continue;
        held.add(key);
        fields.push({ collection: collection.id, id: field.id, type: field.type });
      }
    }
  }
  return fields;
}

/** The number in a burned id: `f12` is 12. */
function ordinal(burnedId: string): number {
  return Number(burnedId.slice(1));
}

/** The rewrite turn's view of the app a re-prompt is changing: `RewriteRequest.app`, named so
 *  callers (the shell, `rewritePrompt`) need no inline `NonNullable<...>` gymnastics. Byte-for-byte
 *  the same shape `ClarifyRequest.app` carries — both are `AppContext` — so this one builder feeds
 *  both wire calls (`generation-client.ts#clarifyPrompt`/`#rewritePrompt`). */
export type RewriteAppContext = NonNullable<RewriteRequest['app']>;

/** `AppContext.description`'s wire cap: long past what a clarify/rewrite turn needs to know what
 *  an app currently is, and short enough that a pasted novel of a prompt cannot balloon the
 *  request. Enforced HERE (the wire boundary) as well as where the description is first resolved
 *  (`LauncherRoot.tsx#openCompose`) — a cap enforced only on the read side is not a cap. */
export const APP_CONTEXT_DESCRIPTION_MAX_CHARS = 1200;

/**
 * `RewriteRequest.app` / `ClarifyRequest.app` for the edit flow (spec "A rewrite for an edit
 * carries the app it is changing"; the clarify exchange carries the identical context so it never
 * asks what kind of app it is talking to). `undefined` when nothing is being edited — composing a
 * new app sends no `app` at all, which is exactly how the server tells the two apart.
 *
 * DISPLAY NAMES ONLY, by construction: the name the grid shows for this app, the collection/field
 * names its schema artifact is KEYED by, and an optional plain-words `description` of what the app
 * currently does (the prompt that produced its current version). The shell passes the app and the
 * words `StoreAccess#activeEdit` read together, so the schema names are the active version's, and
 * the caller's own copy only until that read lands.
 * The burned ids those keys map to (`CollectionSpec.id`, `FieldSpec.id`), the source, the bundle
 * and the user's rows are never read here — the rewrite/clarify turns write and read a product
 * description, not code, so they get the vocabulary the user would use and nothing else. A
 * collection whose fields were all retired still counts as a concept the app keeps, so it is
 * listed with an empty field list rather than dropped. `description` is trimmed to
 * `APP_CONTEXT_DESCRIPTION_MAX_CHARS` and omitted entirely when absent or empty — a best-effort
 * read that failed is a legitimate state, never a blocking one.
 *
 * Pure and synchronous — no store, no engine, no `await` — so the shell can call it inline while
 * opening compose or the plan step, and a Node suite can exercise it with a plain record.
 */
export function buildRewriteAppContext(
  editing: InstalledApp | undefined,
  description?: string,
): RewriteAppContext | undefined {
  if (!editing) return undefined;
  const collections = Object.entries(editing.record.schemaArtifact?.collections ?? {}).map(
    ([name, spec]) => ({ name, fields: Object.keys(spec.fields) }),
  );
  const trimmedDescription =
    description != null && description.length > 0
      ? description.slice(0, APP_CONTEXT_DESCRIPTION_MAX_CHARS)
      : undefined;
  // `entry.name`, NOT `entry.record.name`: the spec's "current display name" is the name the
  // user sees on the grid, and the two legitimately diverge. `StoreAccess.update` deliberately
  // never refreshes `entry.name` from the wire record on a rebuild (store-access.ts §update),
  // so after a model renamed the app unprompted, the tile still reads the user's name while
  // `record.name` reads the model's. Presenting the tile's name is what lets the next rewrite
  // heal that: the model is told the app is called what the user calls it, and keeps it.
  return {
    name: editing.name,
    ...(collections.length > 0 ? { collections } : {}),
    ...(trimmedDescription != null ? { description: trimmedDescription } : {}),
  };
}
