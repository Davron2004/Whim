/**
 * VersionStore — the host-side, per-mini-app snapshot store (Sections 2, 3, 6).
 *
 * A thin product-verb API over a subset of isomorphic-git. The git vocabulary stays
 * STRICTLY internal (Decision #36 D3 / spec "git is never exposed"): callers pass app
 * ids, opaque snapshot ids (`g1`, `g2`, …), user labels, and lineage ids — never a
 * hash, ref, or git command. The verb→mechanism mapping:
 *
 *   snapshot  → commit (message = the structured prompt) + a tracked prompt.md + a snap tag
 *   history   → log (capped/paginated)
 *   diff      → walk + compare (isomorphic-git has no git.diff)
 *   rollback  → write the version's files, then move the lineage's ref (non-destructive: later snaps stay tagged)
 *   pin       → tag (user label)
 *   fork      → write the version's files, then branch (TWO calls — the #36 gotcha)
 *
 * The store is content-agnostic (D6): `snapshot` versions whatever files it is handed
 * plus prompt.md. A future `schema` artifact is tracked like any other file, for free.
 * It enforces the code/data boundary (D2): it holds NO handle to any user-data store
 * and only ever materializes code artifacts into the working tree.
 */

import '../platform/hermes-polyfills';
import * as git from 'isomorphic-git';
import { MemoryFs } from './fs/memory-fs';
import { VersionStoreConfig, resolveConfig } from './config';
import { compactRepo, CompactionResult } from './compaction';

/** A file map: filename → text content. Code artifacts only — never user data. */
export type Artifacts = Record<string, string>;

/** The typical Tier-0 code-artifact set (task 2.2). Documentation only — the store is
 *  content-agnostic and tracks whatever it is handed (D6), so this is NOT enforced. */
export const TYPICAL_CODE_ARTIFACTS = ['bundle.js', 'manifest.json', 'LEARNED.md', 'prompt.md'];

export interface Snapshot {
  id: string; // opaque snapshot id, e.g. "g3" — NOT a git hash
  prompt: string; // the structured prompt that produced it
  createdAt: number; // epoch ms
}

export interface SnapshotContent extends Snapshot {
  artifacts: Artifacts; // the full materialized code-artifact set at this snapshot
}

/** What a snapshot declares about itself: the text of its `manifest.json` and `schema.json`,
 *  `null` for a file the snapshot does not hold. Nothing else of the snapshot is read. */
export interface Declaration {
  manifest: string | null;
  schema: string | null;
}

/** The files `declarationOf` reads, by the key it returns each under. */
const DECLARATION_FILES = { manifest: 'manifest.json', schema: 'schema.json' } as const;

export type ChangeStatus = 'added' | 'removed' | 'modified';

export interface FileChange {
  file: string;
  status: ChangeStatus;
  before?: string;
  after?: string;
}

export interface Pin {
  label: string;
  snapshotId: string | null;
}

const SNAP_TAG = (id: string) => `whim/snap/${id}`;
const PIN_TAG = (label: string) => `whim/pin/${label}`;
/** Where a lineage begins: the snapshot it was forked from. Every snapshot up to it is the lineage's own
 *  past, whichever one the lineage is on. */
const LINEAGE_START = (lineageId: string) => `refs/whim/start/${lineageId}`;
const AUTHOR = { name: 'Whim', email: 'whim@local' };

/** Sentinel delimiting the lineage trailer appended to a commit message (design D1/D2).
 *  ASCII Record Separator (0x1E) — a control character no user prompt can plausibly
 *  type, so splitting on it never collides with prose that merely LOOKS like a
 *  trailer. Internal only: never surfaces in `Snapshot.prompt` or any error. */
const LINEAGE_SENTINEL = '\x1e';

/** A pre-fix, un-stamped commit belongs to lineage 'main' — every seed path installs
 *  on main (design D4), and this is a pure runtime fallback with no backfill. */
const LEGACY_LINEAGE = 'main';

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}

function stripTrailingNewline(s: string): string {
  let out = s;
  while (out.endsWith('\n')) out = out.slice(0, -1);
  return out;
}

/**
 * Split a raw commit message into its user-facing prompt and the stamped creating
 * lineage (design D1/D2). A message with no trailer (pre-fix history, D4) yields the
 * legacy fallback lineage untouched. The sentinel is a control character that cannot
 * occur in ordinary prompt text, so a prompt that itself contains a trailer-shaped
 * LINE of prose round-trips byte-identically — only our sentinel byte is ever split on.
 */
function splitLineageTrailer(message: string): { prompt: string; lineage: string } {
  const idx = message.indexOf(LINEAGE_SENTINEL);
  if (idx === -1) return { prompt: stripTrailingNewline(message), lineage: LEGACY_LINEAGE };
  return {
    prompt: message.slice(0, idx),
    lineage: stripTrailingNewline(message.slice(idx + LINEAGE_SENTINEL.length)),
  };
}

/** What the store reads of one commit. `parent` is the snapshot it was made on (none for the first; two
 *  lineages never merge, so there is never a second). */
interface CommitRead {
  message: string;
  timestamp: number;
  parent?: string;
}

/** A snapshot id's place in the order snapshots were made (`g7` → 7). `nextSnapId` hands
 *  out one more than the largest id in the repo, and a version can only be made after the
 *  version it builds on exists, so every version's number is above every version on its
 *  chain before it: sorting by this number follows the chain, whatever the clock said. */
function snapSequence(id: string): number {
  return Number(id.slice(1));
}

/** Classifies a diff() entry from its before/after oids. Missing-before wins over
 *  missing-after (matches the prior nested-ternary precedence exactly). */
function changeStatusOf(aOid: string | undefined, bOid: string | undefined): ChangeStatus {
  if (!aOid) return 'added';
  if (!bOid) return 'removed';
  return 'modified';
}

export interface VersionStoreOptions {
  backend: MemoryFs;
  config?: Partial<VersionStoreConfig>;
}

export class VersionStore {
  private readonly backend: MemoryFs;
  private readonly client: { promises: MemoryFs };
  private readonly config: VersionStoreConfig;

  constructor(options: VersionStoreOptions) {
    // Code/data boundary guard (task 2.3 / D2): the store accepts ONLY an FS backend.
    // It must never be handed a user-data store; reject anything that smells like one.
    for (const forbidden of ['dataStore', 'data', 'database', 'db']) {
      if (forbidden in (options as unknown as Record<string, unknown>)) {
        throw new Error(`VersionStore holds no handle to user data — refusing "${forbidden}" option`);
      }
    }
    this.backend = options.backend;
    this.client = { promises: options.backend };
    this.config = resolveConfig(options.config);
  }

  // --- paths ---------------------------------------------------------------

  private paths(appId: string): { dir: string; gitdir: string } {
    if (!/^[A-Za-z0-9._-]+$/.test(appId)) throw new Error(`invalid app id: ${appId}`);
    const dir = `${this.config.rootDir}/${appId}`;
    return { dir, gitdir: `${dir}/.git` };
  }

  private async exists(path: string): Promise<boolean> {
    try {
      await this.backend.stat(path);
      return true;
    // eslint-disable-next-line no-restricted-syntax -- intentional: stat throwing means the path doesn't exist, which is what this predicate reports
    } catch {
      return false;
    }
  }

  private async mkdirp(dir: string): Promise<void> {
    const parts = dir.split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      cur += '/' + p;
      if (!(await this.exists(cur))) await this.backend.mkdir(cur);
    }
  }

  /** Init the per-app repo on first use (task 2.1 — one repo per mini-app). */
  private async ensureRepo(appId: string): Promise<{ dir: string; gitdir: string }> {
    const { dir, gitdir } = this.paths(appId);
    if (!(await this.exists(`${gitdir}/HEAD`))) {
      await this.mkdirp(dir);
      await git.init({ fs: this.client, dir, gitdir, defaultBranch: 'main' });
    }
    return { dir, gitdir };
  }

  // --- snapshot-id ↔ oid mapping (kept off the user-facing surface) --------

  private async nextSnapId(gitdir: string): Promise<string> {
    let max = 0;
    for (const tag of await git.listTags({ fs: this.client, gitdir })) {
      const m = /^whim\/snap\/g(\d+)$/.exec(tag);
      if (m) max = Math.max(max, Number(m[1]));
    }
    return `g${max + 1}`;
  }

  private async resolveSnap(gitdir: string, snapshotId: string): Promise<string> {
    try {
      return await git.resolveRef({ fs: this.client, gitdir, ref: `refs/tags/${SNAP_TAG(snapshotId)}` });
    } catch {
      throw new Error(`unknown snapshot: ${snapshotId}`);
    }
  }

  private async oidToId(gitdir: string): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const snapTags: Array<{ tag: string; id: string }> = [];
    for (const tag of await git.listTags({ fs: this.client, gitdir })) {
      const m = /^whim\/snap\/(g\d+)$/.exec(tag);
      if (m) snapTags.push({ tag, id: m[1] });
    }
    const oids = await Promise.all(
      snapTags.map(({ tag }) => git.resolveRef({ fs: this.client, gitdir, ref: `refs/tags/${tag}` })),
    );
    snapTags.forEach(({ id }, i) => map.set(oids[i], id));
    return map;
  }

  // --- working-tree helpers ------------------------------------------------

  private async writeWork(dir: string, name: string, content: string): Promise<void> {
    const full = `${dir}/${name}`;
    await this.mkdirp(full.slice(0, full.lastIndexOf('/')));
    await this.backend.writeFile(full, content);
  }

  /** Read every tracked file at a commit/tree oid (used by getSnapshot / pins). */
  private async readContentAt(gitdir: string, oid: string): Promise<Artifacts> {
    const artifacts: Artifacts = {};
    await git.walk({
      fs: this.client,
      gitdir,
      trees: [git.TREE({ ref: oid })],
      map: async (filepath, [entry]) => {
        if (filepath === '.' || !entry) return undefined;
        if ((await entry.type()) === 'blob') {
          const content = await entry.content();
          if (content) artifacts[filepath] = decodeUtf8(content as Uint8Array);
        }
        return undefined;
      },
    });
    return artifacts;
  }

  /** Write the working files of the commit `oid`, leaving every ref and HEAD where they are. It reads
   *  every file the current version does not share with it, so a version that cannot be read rejects
   *  here, before a verb has moved anything. */
  private async materialize(dir: string, gitdir: string, oid: string): Promise<void> {
    await git.checkout({ fs: this.client, dir, gitdir, ref: oid, noUpdateHead: true, force: true });
  }

  // === product verbs =======================================================

  /** snapshot(appId, artifacts, prompt) → commit + tracked prompt.md (task 3.1), made on the current
   *  snapshot, or on `after`, one of the same line (`rollback` says which), when the app has moved off
   *  it. The app moves last, in one write, so a save that fails leaves it on the snapshot it was on. */
  async snapshot(appId: string, artifacts: Artifacts, prompt: string, opts?: { after?: string }): Promise<Snapshot> {
    const { dir, gitdir } = await this.ensureRepo(appId);
    const lineage = (await git.currentBranch({ fs: this.client, gitdir, fullname: false })) || LEGACY_LINEAGE;
    const tip = await this.tipOf(gitdir, lineage);
    const parent = opts?.after === undefined ? tip : await this.onLine(gitdir, lineage, opts.after);
    const files: Artifacts = { ...artifacts, 'prompt.md': prompt };

    for (const [name, content] of Object.entries(files)) {
      await this.writeWork(dir, name, content);
      await git.add({ fs: this.client, dir, gitdir, filepath: name });
    }
    // Drop any previously-tracked file no longer in the set (content-agnostic).
    for (const tracked of await git.listFiles({ fs: this.client, dir, gitdir })) {
      if (!(tracked in files)) {
        const full = `${dir}/${tracked}`;
        if (await this.exists(full)) await this.backend.unlink(full);
        await git.remove({ fs: this.client, dir, gitdir, filepath: tracked });
      }
    }

    const ts = Math.floor(this.config.now() / 1000);
    const oid = await git.commit({
      fs: this.client,
      dir,
      gitdir,
      message: `${prompt}${LINEAGE_SENTINEL}${lineage}`,
      author: { ...AUTHOR, timestamp: ts, timezoneOffset: 0 },
      parent: parent === undefined ? [] : [parent],
      noUpdateBranch: true,
    });
    const id = await this.nextSnapId(gitdir);
    await git.tag({ fs: this.client, gitdir, ref: SNAP_TAG(id), object: oid });
    try {
      await this.moveTo(gitdir, lineage, oid);
    } catch (err) {
      // A snapshot the app never reached is not one of its versions. When that cannot be written either,
      // the app is still where it was, and the snapshot is listed after it.
      await git.deleteRef({ fs: this.client, gitdir, ref: `refs/tags/${SNAP_TAG(id)}` }).catch(() => undefined);
      throw err;
    }

    if (this.config.autoCompact && this.backend.countLooseObjects(gitdir) > this.config.compactionThreshold) {
      try {
        await compactRepo(this.client, this.backend, dir, gitdir);
      // eslint-disable-next-line no-restricted-syntax -- intentional: the snapshot already committed; a compaction failure must not fail the caller's snapshot() call
      } catch {
        // Auto-compaction is best-effort. The snapshot (commit + tag) is already
        // durable; a compaction failure must NOT surface to the caller as a rejection.
      }
    }
    return { id, prompt, createdAt: ts * 1000 };
  }

  /** history(appId, {limit, from}) → log, paginated, no git terms in the shape (task 3.2): the current
   *  snapshot, or `from`, and everything it was built on, newest first. */
  async history(appId: string, opts?: { limit?: number; from?: string }): Promise<Snapshot[]> {
    const { gitdir } = this.paths(appId);
    if (!(await this.exists(`${gitdir}/HEAD`))) return [];
    const limit = opts?.limit ?? this.config.historyLimit;
    const start = opts?.from === undefined ? 'HEAD' : await this.resolveSnap(gitdir, opts.from);
    let commits: Awaited<ReturnType<typeof git.log>>;
    try {
      commits = await git.log({ fs: this.client, gitdir, ref: start, depth: limit });
    } catch (err) {
      if (err instanceof git.Errors.NotFoundError) return []; // unborn HEAD (repo exists, no commits)
      throw err;
    }
    const map = await this.oidToId(gitdir);
    return commits.map(c => {
      const id = map.get(c.oid);
      if (id === undefined) throw new Error(`invariant: commit ${c.oid} has no snap tag`);
      return {
        id,
        prompt: splitLineageTrailer(c.commit.message).prompt,
        createdAt: c.commit.author.timestamp * 1000,
      };
    });
  }

  /**
   * timeline(appId, {limit}) → same-line enumeration that survives rollback (design D2),
   * now lineage-correct (design D3, see lineOf): a sibling fork's commits, or
   * the original's commits made after this lineage forked away, are never enumerated
   * even though they are DAG descendants of a shared ancestor. Newest-first by the
   * version chain (`snapSequence`), never by commit time: commit times are whole
   * seconds and a device clock can step backwards (#126). Capped like history(). Same
   * Snapshot shape; no git vocabulary or lineage id crosses.
   */
  async timeline(appId: string, opts?: { limit?: number }): Promise<Snapshot[]> {
    const { gitdir } = this.paths(appId);
    if (!(await this.exists(`${gitdir}/HEAD`))) return [];
    const limit = opts?.limit ?? this.config.historyLimit;
    let tip: string;
    try {
      tip = await git.resolveRef({ fs: this.client, gitdir, ref: 'HEAD' });
    } catch (err) {
      if (err instanceof git.Errors.NotFoundError) return []; // unborn HEAD (repo exists, no commits)
      throw err;
    }
    const lineage = (await git.currentBranch({ fs: this.client, gitdir, fullname: false })) || LEGACY_LINEAGE;
    const map = await this.oidToId(gitdir);
    const snaps: Snapshot[] = [];
    for (const [oid, { message, timestamp }] of await this.lineOf(gitdir, lineage, tip, map.keys())) {
      const id = map.get(oid);
      if (id !== undefined) snaps.push({ id, prompt: splitLineageTrailer(message).prompt, createdAt: timestamp * 1000 });
    }
    snaps.sort((a, b) => snapSequence(b.id) - snapSequence(a.id));
    return snaps.slice(0, limit);
  }

  /** diff(appId, a, b) → walk + compare, per-file change (task 3.3). */
  async diff(appId: string, fromId: string, toId: string): Promise<FileChange[]> {
    const { gitdir } = this.paths(appId);
    const a = await this.resolveSnap(gitdir, fromId);
    const b = await this.resolveSnap(gitdir, toId);
    const changes: FileChange[] = [];
    await git.walk({
      fs: this.client,
      gitdir,
      trees: [git.TREE({ ref: a }), git.TREE({ ref: b })],
      map: async (filepath, [A, B]) => {
        if (filepath === '.') return undefined;
        const aType = A && (await A.type());
        const bType = B && (await B.type());
        if (aType === 'tree' || bType === 'tree') return undefined; // descend
        const aOid = A ? await A.oid() : undefined;
        const bOid = B ? await B.oid() : undefined;
        if (aOid === bOid) return null;
        const status = changeStatusOf(aOid, bOid);
        const beforeBytes = A ? await A.content() : undefined;
        const afterBytes = B ? await B.content() : undefined;
        const before = beforeBytes ? decodeUtf8(beforeBytes as Uint8Array) : undefined;
        const after = afterBytes ? decodeUtf8(afterBytes as Uint8Array) : undefined;
        changes.push({ file: filepath, status, before, after });
        return null;
      },
    });
    return changes;
  }

  /**
   * The line of `lineage`, whose current snapshot is `tip`: each commit on it and what it says. `snaps` is
   * every snapshot of the app. A lineage holds, whichever of them it is on (design D3):
   *   - `tip` and everything it was built on;
   *   - the snapshot it was forked from (`LINEAGE_START`) and everything that one was built on: its past,
   *     which its later rollbacks never take away. The original has none, nor has a fork made before
   *     forks recorded it, until it first moves (`moveTo`);
   *   - what was made on this lineage after `tip` (the roll-forward targets), told by the lineage stamped
   *     on each commit, with everything those were built on. A sibling fork's commit, or the original's
   *     made after this lineage forked away, can follow `tip` too without being a part of THIS line.
   */
  private async lineOf(gitdir: string, lineage: string, tip: string, snaps: Iterable<string>): Promise<Map<string, CommitRead>> {
    const commits = new Map<string, CommitRead>();
    for (const snap of [tip, ...snaps]) {
      for (let at: string | undefined = snap; at !== undefined && !commits.has(at); at = commits.get(at)?.parent) {
        const { commit } = await git.readCommit({ fs: this.client, gitdir, oid: at });
        commits.set(at, { message: commit.message, timestamp: commit.author.timestamp, parent: commit.parent[0] });
      }
    }
    const line = new Map<string, CommitRead>();
    const addWithPast = (oid: string): void => {
      for (let at: string | undefined = oid; at !== undefined && !line.has(at); at = commits.get(at)?.parent) line.set(at, commits.get(at)!);
    };
    /** Whether each commit asked about so far was built on `tip`. */
    const known = new Map([[tip, true]]);
    const followsTip = (oid: string): boolean => {
      const path: string[] = [];
      let at: string | undefined = oid;
      for (; at !== undefined && !known.has(at); at = commits.get(at)?.parent) path.push(at);
      const follows = at !== undefined && known.get(at) === true;
      for (const passed of path) known.set(passed, follows);
      return follows;
    };
    addWithPast(tip);
    const start = await this.lineageStart(gitdir, lineage);
    if (start !== undefined) addWithPast(start);
    for (const [oid, { message }] of commits) {
      if (splitLineageTrailer(message).lineage === lineage && followsTip(oid)) addWithPast(oid);
    }
    return line;
  }

  /** The snapshot `lineage` was forked from; none for the original, or while none is recorded. */
  private lineageStart(gitdir: string, lineage: string): Promise<string | undefined> {
    return this.readRef(gitdir, LINEAGE_START(lineage));
  }

  private async readRef(gitdir: string, ref: string): Promise<string | undefined> {
    try {
      return await git.resolveRef({ fs: this.client, gitdir, ref });
    } catch (err) {
      if (err instanceof git.Errors.NotFoundError) return undefined;
      throw err;
    }
  }

  private async recordLineageStart(gitdir: string, lineage: string, oid: string): Promise<void> {
    await git.writeRef({ fs: this.client, gitdir, ref: LINEAGE_START(lineage), value: oid, force: true });
  }

  /** rollback(appId, snapshotId) → the version's files, then the lineage ref; non-destructive (task
   *  3.4). The ref moves last, so a version that cannot be read leaves the app where it was.
   *  Gated identically to timeline() (design D3, see lineOf): a DAG-reachable
   *  snapshot that was stamped as created on a different lineage is refused even though
   *  pure ancestry would allow it. */
  async rollback(appId: string, snapshotId: string): Promise<{ activeId: string }> {
    const { dir, gitdir } = this.paths(appId);
    const lineage = (await git.currentBranch({ fs: this.client, gitdir, fullname: false })) || LEGACY_LINEAGE;
    const oid = await this.onLine(gitdir, lineage, snapshotId);
    await this.materialize(dir, gitdir, oid);
    await this.moveTo(gitdir, lineage, oid);
    return { activeId: snapshotId };
  }

  /** The commit of `snapshotId`, refused when it is not on the line of `lineage`. */
  private async onLine(gitdir: string, lineage: string, snapshotId: string): Promise<string> {
    const oid = await this.resolveSnap(gitdir, snapshotId);
    const tip = await this.tipOf(gitdir, lineage);
    if (tip === undefined || !(await this.lineOf(gitdir, lineage, tip, (await this.oidToId(gitdir)).keys())).has(oid)) {
      throw new Error(
        `snapshot ${snapshotId} is not in the active lineage — use fork or switchLineage to reach another lineage's history`,
      );
    }
    return oid;
  }

  /** The commit `lineage` is on; none before its first snapshot. */
  private tipOf(gitdir: string, lineage: string): Promise<string | undefined> {
    return this.readRef(gitdir, `refs/heads/${lineage}`);
  }

  /** Puts `lineage` on `oid`. A fork made before forks recorded where they start gets the snapshot it is
   *  on written down as that first: its start or a later one of its own, unless an earlier build had
   *  already taken it back, which nothing in the store can tell. */
  private async moveTo(gitdir: string, lineage: string, oid: string): Promise<void> {
    const tip = await this.tipOf(gitdir, lineage);
    if (lineage !== LEGACY_LINEAGE && tip !== undefined && (await this.lineageStart(gitdir, lineage)) === undefined) {
      await this.recordLineageStart(gitdir, lineage, tip);
    }
    await git.writeRef({ fs: this.client, gitdir, ref: `refs/heads/${lineage}`, value: oid, force: true });
  }

  /** pin(appId, snapshotId, label) → tag, retrievable by label (task 3.5). */
  async pin(appId: string, snapshotId: string, label: string): Promise<Pin> {
    const { gitdir } = this.paths(appId);
    const oid = await this.resolveSnap(gitdir, snapshotId);
    if (!/^[A-Za-z0-9._-]+$/.test(label)) throw new Error(`invalid pin label: ${label}`);
    await git.tag({ fs: this.client, gitdir, ref: PIN_TAG(label), object: oid, force: true });
    return { label, snapshotId };
  }

  async listPins(appId: string): Promise<Pin[]> {
    const { gitdir } = this.paths(appId);
    if (!(await this.exists(`${gitdir}/HEAD`))) return [];
    const map = await this.oidToId(gitdir);
    const pinTags: Array<{ tag: string; label: string }> = [];
    for (const tag of await git.listTags({ fs: this.client, gitdir })) {
      const m = /^whim\/pin\/(.+)$/.exec(tag);
      if (m) pinTags.push({ tag, label: m[1] });
    }
    return Promise.all(
      pinTags.map(async ({ tag, label }) => {
        const oid = await git.resolveRef({ fs: this.client, gitdir, ref: `refs/tags/${tag}` });
        return { label, snapshotId: map.get(oid) ?? null };
      }),
    );
  }

  /** Retrieve a pinned snapshot's full content by its label (spec: survives later gens). */
  async getPinned(appId: string, label: string): Promise<SnapshotContent> {
    const { gitdir } = this.paths(appId);
    let oid: string;
    try {
      oid = await git.resolveRef({ fs: this.client, gitdir, ref: `refs/tags/${PIN_TAG(label)}` });
    } catch {
      throw new Error(`unknown pin: ${label}`);
    }
    return this.snapshotContent(gitdir, oid);
  }

  /** fork(appId, snapshotId) → the version's files, THEN the branch — TWO calls (task 3.6 / #36
   *  gotcha), with where the lineage starts recorded in between, so no lineage exists without it. A
   *  version that cannot be read makes no lineage. */
  async fork(appId: string, snapshotId: string): Promise<{ lineageId: string }> {
    const { dir, gitdir } = this.paths(appId);
    const oid = await this.resolveSnap(gitdir, snapshotId);
    const branches = await git.listBranches({ fs: this.client, gitdir });
    let n = 1;
    while (branches.includes(`fork-${n}`)) n++;
    const lineageId = `fork-${n}`;
    // branch({checkout:true}) moves HEAD but does NOT materialize the working tree — so
    // it is TWO calls: write the files, then create the branch and move HEAD to it.
    await this.materialize(dir, gitdir, oid);
    await this.recordLineageStart(gitdir, lineageId, oid);
    await git.branch({ fs: this.client, gitdir, ref: lineageId, object: oid, checkout: true });
    return { lineageId };
  }

  /** The lineages (independent histories) of an app — the original is "main". */
  async lineages(appId: string): Promise<string[]> {
    const { gitdir } = this.paths(appId);
    if (!(await this.exists(`${gitdir}/HEAD`))) return [];
    return git.listBranches({ fs: this.client, gitdir });
  }

  /** Switch the active lineage so subsequent snapshots build on it (both stay usable). */
  async switchLineage(appId: string, lineageId: string): Promise<{ activeId: string | null }> {
    const { dir, gitdir } = this.paths(appId);
    await git.checkout({ fs: this.client, dir, gitdir, ref: lineageId, force: true });
    return { activeId: await this.activeId(gitdir) };
  }

  /** Full content of a snapshot by its id (used to assert bundle bytes; multi-file). */
  async getSnapshot(appId: string, snapshotId: string): Promise<SnapshotContent> {
    const { gitdir } = this.paths(appId);
    const oid = await this.resolveSnap(gitdir, snapshotId);
    return this.snapshotContent(gitdir, oid, snapshotId);
  }

  /**
   * declarationOf(appId, snapshotId) → the snapshot's manifest and schema only (copy-app-data
   * ruling 41): one lookup of the snapshot's top-level file list, then a read of just those two
   * files, so its code and sources are never loaded. A file the snapshot does not hold is `null`.
   * An unknown snapshot rejects as `getSnapshot` does.
   */
  async declarationOf(appId: string, snapshotId: string): Promise<Declaration> {
    const { gitdir } = this.paths(appId);
    const oid = await this.resolveSnap(gitdir, snapshotId);
    const { tree } = await git.readTree({ fs: this.client, gitdir, oid });
    const read = async (name: string): Promise<string | null> => {
      const entry = tree.find((e) => e.path === name && e.type === 'blob');
      if (entry == null) return null;
      const { blob } = await git.readBlob({ fs: this.client, gitdir, oid: entry.oid });
      return decodeUtf8(blob);
    };
    return { manifest: await read(DECLARATION_FILES.manifest), schema: await read(DECLARATION_FILES.schema) };
  }

  /** The currently-active snapshot (HEAD) with its content. */
  async active(appId: string): Promise<SnapshotContent | null> {
    const { gitdir } = this.paths(appId);
    if (!(await this.exists(`${gitdir}/HEAD`))) return null;
    let oid: string;
    try {
      oid = await git.resolveRef({ fs: this.client, gitdir, ref: 'HEAD' });
    // eslint-disable-next-line no-restricted-syntax -- intentional: no resolvable HEAD means no active snapshot to return
    } catch {
      return null;
    }
    return this.snapshotContent(gitdir, oid);
  }

  /**
   * remove(appId) → drop an app's entire version history (additive product verb; launcher-shell
   * / #5 D2). The launcher calls this when no installed entry references the repo any longer.
   * KvBackedFs deletes by key prefix, so this collapses every KV key for the repo (one repo ==
   * one prefix). Idempotent: removing an unknown app is a clean no-op. No git vocabulary crosses
   * the surface — the return is a plain product-verb shape.
   */
  remove(appId: string): Promise<{ removed: boolean }> {
    return new Promise((resolve) => {
      const { dir } = this.paths(appId);
      resolve({ removed: this.backend.removeTree(dir) > 0 });
    });
  }

  /** Manually compact a repo (Section 4); also runs automatically past the threshold. */
  async compact(appId: string): Promise<CompactionResult> {
    const { dir, gitdir } = this.paths(appId);
    return compactRepo(this.client, this.backend, dir, gitdir);
  }

  /** Loose-object count for a repo (test/measurement hook). */
  looseObjectCount(appId: string): number {
    const { gitdir } = this.paths(appId);
    return this.backend.countLooseObjects(gitdir);
  }

  // --- internal ------------------------------------------------------------

  private async activeId(gitdir: string): Promise<string | null> {
    try {
      const oid = await git.resolveRef({ fs: this.client, gitdir, ref: 'HEAD' });
      return (await this.oidToId(gitdir)).get(oid) ?? null;
    // eslint-disable-next-line no-restricted-syntax -- intentional: no resolvable HEAD (e.g. unborn repo) means no active snapshot, which is correctly null
    } catch {
      return null;
    }
  }

  private async snapshotContent(gitdir: string, oid: string, knownId?: string): Promise<SnapshotContent> {
    const artifacts = await this.readContentAt(gitdir, oid);
    const { commit } = await git.readCommit({ fs: this.client, gitdir, oid });
    const id = knownId ?? (await this.oidToId(gitdir)).get(oid);
    if (id === undefined) throw new Error(`invariant: commit ${oid} has no snap tag`);
    return {
      id,
      prompt: splitLineageTrailer(commit.message).prompt,
      createdAt: commit.author.timestamp * 1000,
      artifacts,
    };
  }
}
