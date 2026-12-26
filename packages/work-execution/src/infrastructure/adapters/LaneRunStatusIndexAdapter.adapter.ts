/**
 * SB4A1: `LaneRunStatusIndexAdapter` implements `LaneRunStatusIndexPort` on
 * two files in the state directory: `status-events.jsonl` (the event log)
 * and `status-index.json` (the snapshot index). The index is a projection,
 * never a source of truth: `lane-runs.json` and `run-journal.json` are, and
 * neither their locks nor their files are ever taken or touched here.
 */
import { createHash } from 'node:crypto';
import type { Hash } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual, types } from 'node:util';

import type { IsProxy } from '@fleet/shared';

import {
  STATUS_INDEX_MAX_RUNS,
  STATUS_PROJECTION_VERSION,
  STATUS_REDUCE_MAX_EVENTS_PER_CHUNK,
  readStatusEvent,
  readStatusSnapshotIndex,
  reduceStatusEvents,
} from '../../domain/status-projection.js';
import type {
  StatusEventRecord,
  StatusSnapshotIndex,
  StatusValidationReason,
} from '../../domain/status-projection.js';
import type {
  LaneRunStatusAppendResult,
  LaneRunStatusIndexPort,
  LaneRunStatusIndexReadResult,
  LaneRunStatusReplaceResult,
  LaneRunStatusRunReadResult,
} from '../../application/ports/out/LaneRunStatusIndexPort.out-port.js';
import { parseLaneRunStatusRunId, parseStatusEventBatch } from '../../application/ports/out/LaneRunStatusIndexPort.out-port.js';
import {
  FileLockTimeoutError,
  STORE_FILE_MAX_BYTES,
  StateFileUnknownVersionError,
  readBoundedStoreBytes,
  withFileLock,
} from './file-store.js';
import type { VersionedRecordParseResult } from './file-store.js';
import { writeFileDurably } from './journal-segments/manifest.js';
import { parseVersionedLaneRunJournalStateRecord } from './LaneRunJournalAdapter.adapter.js';
import { parseVersionedLaneRunStateRecord } from './LaneRunRepositoryAdapter.adapter.js';
import { readRunJournalTail, relateRunJournalTail } from './run-journal-tail.js';
import type { RunJournalTailRead } from './run-journal-tail.js';
import {
  createStagedStatusPath,
  publishStatusPair,
  settleStatusPublication,
  statusPublicationPending,
} from './StatusPublication.helper.js';
import type { StagedFileIdentity, StatusPairPaths } from './StatusPublication.helper.js';
import {
  STATUS_REBUILD_MAX_ELEMENT_BYTES,
  STATUS_REBUILD_MAX_SOURCE_BYTES,
  StatusRebuildAbort,
  StatusRebuildAccumulator,
  streamJsonArrayElements,
} from './StatusRebuildSource.helper.js';
import type { LaneRunStatusRebuildRefusalReason } from './StatusRebuildSource.helper.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';

/** The event log's file name inside the state directory. */
export const STATUS_EVENTS_FILE_NAME = 'status-events.jsonl';
/** The compact snapshot index's file name inside the state directory. */
export const STATUS_INDEX_FILE_NAME = 'status-index.json';
/** The default wait for the projection's own lock. */
export const STATUS_INDEX_DEFAULT_LOCK_WAIT_MS = 10_000;

/** The header line the event log starts with. */
const STATUS_EVENTS_HEADER = '{"version":1}\n';

/**
 * How much of the log's end is checked for events the index does not hold.
 * Every write folds them in first, so they are only ever the last batches; this
 * covers three batches of the largest size.
 */
const STATUS_EVENTS_TAIL_BYTES = 2 * 1024 * 1024;

const STATUS_EVENTS_READ_CHUNK_BYTES = 64 * 1024;

/** The two stores a rebuild reads; it never writes them or takes their locks. */
const RUNS_STORE_FILE_NAME = 'lane-runs.json';
const JOURNAL_STORE_FILE_NAME = 'run-journal.json';

const EMPTY_STATUS_INDEX: StatusSnapshotIndex = Object.freeze({
  version: STATUS_PROJECTION_VERSION,
  indexRevision: 0,
  updatedAtMs: 0,
  runs: Object.freeze({}),
  removedRevisions: Object.freeze({}),
});

export interface LaneRunStatusIndexAdapterOptions {
  readonly stateDir: string;
  readonly readOnly?: boolean;
  readonly lockTimeoutMs?: number;
  readonly isProxy?: IsProxy;
  /** The time a rebuild records on its events. */
  readonly nowMs?: () => number;
  /** The largest store file a rebuild reads. */
  readonly maxSourceBytes?: number;
}

export type LaneRunStatusRebuildResult =
  | {
      readonly outcome: 'rebuilt';
      readonly indexRevision: number;
      readonly updatedAtMs: number;
      readonly runCount: number;
      readonly eventCount: number;
      /** False when the new pair is in place but the next write still has to remove its marker. */
      readonly markerRemoved: boolean;
    }
  | { readonly outcome: 'refused'; readonly reason: LaneRunStatusRebuildRefusalReason };

/** The new index and the number of events the stores produced. */
interface RebuiltIndex {
  readonly index: StatusSnapshotIndex;
  readonly eventCount: number;
}

/** The event log's state before one append, so a refused pair can put it back. */
interface EventAppendState {
  readonly target: string;
  readonly existed: boolean;
  readonly originalSize: number;
}

type EventAppendResult =
  | { readonly ok: true; readonly state: EventAppendState }
  | { readonly ok: false };

/** The log's events, oldest first; those from `replacedAt` on follow the last replace. */
interface LoggedEvents {
  readonly events: readonly StatusEventRecord[];
  readonly replacedAt: number;
  /** True when the read started past the log's first byte. */
  readonly truncated: boolean;
}

/** What one append knows of its batch's runs; `older` is filled by the whole-log read. */
interface BatchRuns {
  readonly present: Set<string>;
  readonly gone: Set<string>;
  /** Whether older lines of the log were left unread. */
  readonly truncated: boolean;
  older?: ReadonlySet<string>;
}

/** A fold's result; `shed` when tombstones were dropped to make room. */
type FoldResult =
  | { readonly ok: true; readonly value: StatusSnapshotIndex; readonly shed: boolean }
  | { readonly ok: false; readonly reason: StatusValidationReason };

/** One loaded index: the decoded value, whether it was absent, and its exact bytes. */
type LoadedIndex =
  | {
      readonly ok: true;
      readonly index: StatusSnapshotIndex;
      readonly absent: boolean;
      readonly bytes: Buffer | null;
    }
  | { readonly ok: false; readonly reason: 'store-unreadable' | StatusValidationReason };

/** The last `count` of the removals, which are kept oldest first. */
function newestRemovals(removed: readonly [string, number][], count: number): Record<string, number> {
  return Object.fromEntries(removed.slice(Math.max(0, removed.length - Math.max(0, count))));
}

/** The runs `events` remove that have no tombstone in `index` yet. */
function incomingRemovals(index: StatusSnapshotIndex, events: readonly StatusEventRecord[]): number {
  const created = new Set<string>();
  const removing = new Set<string>();
  for (const { runId, kind } of events) {
    if (kind === 'run-created') {
      created.add(runId);
      continue;
    }
    const known = created.has(runId) || Object.hasOwn(index.runs, runId);
    if (kind === 'run-removed' && known && !Object.hasOwn(index.removedRevisions, runId)) {
      removing.add(runId);
    }
  }
  return removing.size;
}

/**
 * Makes room below the cap for the removals in `events` by dropping the oldest
 * tombstones they do not name. Live runs are never dropped. The caller must log
 * a replace mark when `shed`, so no older line brings a dropped run back.
 */
function shedOldestTombstones(
  index: StatusSnapshotIndex,
  events: readonly StatusEventRecord[],
): { readonly index: StatusSnapshotIndex; readonly shed: boolean } {
  const removed = Object.entries(index.removedRevisions);
  let excess = removed.length + incomingRemovals(index, events) - STATUS_INDEX_MAX_RUNS;
  if (excess <= 0) {
    return { index, shed: false };
  }
  const named = new Set(events.map((event) => event.runId));
  const kept = removed.filter(([runId]) => {
    const drop = excess > 0 && !named.has(runId);
    excess -= drop ? 1 : 0;
    return !drop;
  });
  return {
    index: { ...index, removedRevisions: Object.fromEntries(kept) },
    shed: kept.length < removed.length,
  };
}

/** The log line after which earlier lines are not folded again, once the index reaches its revision. */
function replaceMark(revision: number): object {
  return { version: STATUS_PROJECTION_VERSION, replacedAtRevision: revision };
}

function isENOENT(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

/** A rebuild's event log, written beside the old one until the pair is published. */
class StagedEventLog {
  private constructor(
    readonly filePath: string,
    private readonly handle: Awaited<ReturnType<typeof fs.open>>,
    private readonly digest: Hash,
    private size: number,
  ) {}

  /** Opens an owner-only staged log that starts with the header. */
  static async create(target: string): Promise<StagedEventLog> {
    return StagedEventLog.writing(async () => {
      const filePath = await createStagedStatusPath(target);
      const log = new StagedEventLog(filePath, await fs.open(filePath, 'wx', 0o600), createHash('sha256'), 0);
      await log.append(STATUS_EVENTS_HEADER).catch(async (error: unknown) => {
        await log.discard();
        throw error;
      });
      return log;
    });
  }

  /** Any failure to write the staged log is the refusal `write-failed`. */
  private static async writing<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch {
      throw new StatusRebuildAbort('write-failed');
    }
  }

  async add(event: StatusEventRecord): Promise<void> {
    await StagedEventLog.writing(() => this.append(`${JSON.stringify(event)}\n`));
  }

  /** Syncs and closes the log and returns what its bytes are. */
  async seal(): Promise<StagedFileIdentity> {
    await StagedEventLog.writing(async () => {
      await this.handle.sync();
      await this.handle.close();
    });
    return { size: this.size, digest: this.digest.digest('hex') };
  }

  async discard(): Promise<void> {
    await this.handle.close().catch(() => undefined);
    await fs.rm(this.filePath, { force: true }).catch(() => undefined);
  }

  private async append(line: string): Promise<void> {
    const bytes = Buffer.from(line, 'utf8');
    await this.handle.writeFile(bytes);
    this.digest.update(bytes);
    this.size += bytes.length;
  }
}

export class LaneRunStatusIndexAdapter implements LaneRunStatusIndexPort {
  private readonly isProxy: IsProxy;
  private readonly stateDir: string;

  constructor(private readonly options: LaneRunStatusIndexAdapterOptions) {
    if (typeof options.stateDir !== 'string' || options.stateDir.trim().length === 0) {
      throw new Error('LaneRunStatusIndexAdapter requires a state directory');
    }
    this.stateDir = options.stateDir;
    this.isProxy = options.isProxy ?? types.isProxy;
  }

  /**
   * Appends one validated batch under the projection's lock; every event's revision is raised above the run's current one.
   * An interrupted publication is finished first; one that cannot be finished is `store-unreadable`.
   */
  async appendEvents(events: readonly StatusEventRecord[]): Promise<LaneRunStatusAppendResult> {
    if (this.options.readOnly === true) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    const batch = parseStatusEventBatch(events, this.isProxy);
    if (!batch.ok) {
      return { outcome: 'refused', reason: batch.reason };
    }
    try {
      return await withFileLock(
        `${this.indexPath}.lock`,
        () => this.appendLocked(batch.events),
        { timeoutMs: this.options.lockTimeoutMs ?? STATUS_INDEX_DEFAULT_LOCK_WAIT_MS },
      );
    } catch (error: unknown) {
      if (error instanceof FileLockTimeoutError) {
        return { outcome: 'refused', reason: 'lock-busy' };
      }
      throw error;
    }
  }

  private async appendLocked(events: readonly StatusEventRecord[]): Promise<LaneRunStatusAppendResult> {
    if ((await settleStatusPublication(this.publicationPaths)) === 'blocked') {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    const loaded = await this.loadIndex();
    if (!loaded.ok) {
      return { outcome: 'refused', reason: loaded.reason };
    }
    const logged = await this.readLoggedEvents(loaded.absent ? 'all' : 'tail', loaded.index.indexRevision);
    if (logged === null) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    if (loaded.absent && logged.events.length > 0) {
      return { outcome: 'refused', reason: 'index-missing' };
    }
    const base = this.foldLoggedEvents(loaded.index, logged.events.slice(logged.replacedAt));
    if (!base.ok) {
      return { outcome: 'refused', reason: base.reason };
    }
    // The tombstones as loaded: the fold may have shed some.
    const current = await this.dropGoneRunEvents(events, base.value, logged, loaded.index.removedRevisions);
    if (current === null) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    const stamped = this.stampRevisions(current.events, base.value);
    const room = shedOldestTombstones(base.value, stamped);
    // Only events that change the index are logged: an ignored one could
    // apply when the log is folded again, and its revision is not used up.
    const changes: StatusEventRecord[] = [];
    const reduced = reduceStatusEvents(stamped, this.isProxy, room.index, (position) => {
      changes.push(stamped[position] as StatusEventRecord);
    });
    if (!reduced.ok) {
      return { outcome: 'refused', reason: reduced.reason };
    }
    const marks = base.shed || room.shed ? [replaceMark(reduced.value.indexRevision)] : [];
    if (!(await this.writeAppend([...changes, ...marks], reduced.value, loaded.bytes))) {
      return { outcome: 'refused', reason: 'write-failed' };
    }
    return {
      outcome: 'appended',
      applied: reduced.applied,
      ignored: reduced.ignored + current.ignored,
      indexRevision: reduced.value.indexRevision,
      updatedAtMs: reduced.value.updatedAtMs,
    };
  }

  /**
   * The compact snapshot index, read-only; an unreadable store is never an empty index.
   *
   * While a publication is pending this answers `io-error` and writes nothing:
   * the next append, replace or rebuild finishes it. A consumer that only reads
   * gets `io-error` until some writer runs, and falls back to the stores.
   */
  async readIndex(): Promise<LaneRunStatusIndexReadResult> {
    if (await this.publicationPending()) {
      return { outcome: 'unreadable', reason: 'io-error' };
    }
    const loaded = await this.loadIndex();
    if (!loaded.ok) {
      return { outcome: 'unreadable', reason: loaded.reason === 'store-unreadable' ? 'io-error' : loaded.reason };
    }
    if (loaded.absent) {
      return { outcome: 'absent' };
    }
    return { outcome: 'read', index: loaded.index };
  }

  /**
   * One run's snapshot entry, read-only; `runId` is decoded once through the port's parser.
   *
   * While a publication is pending this answers `io-error` and writes nothing,
   * as `readIndex` does; a consumer that only reads falls back to the stores.
   */
  async readRun(runId: string): Promise<LaneRunStatusRunReadResult> {
    const parsed = parseLaneRunStatusRunId(runId, this.isProxy);
    if (!parsed.ok) {
      return { outcome: 'refused', reason: parsed.reason };
    }
    if (await this.publicationPending()) {
      return { outcome: 'unreadable', reason: 'io-error' };
    }
    const loaded = await this.loadIndex();
    if (!loaded.ok) {
      return {
        outcome: 'unreadable',
        reason: loaded.reason === 'store-unreadable' ? 'io-error' : loaded.reason,
      };
    }
    if (loaded.absent) {
      return { outcome: 'absent' };
    }
    const index = loaded.index;
    const entry = Object.hasOwn(index.runs, parsed.runId) ? index.runs[parsed.runId] : undefined;
    if (entry === undefined) {
      return {
        outcome: 'not-found',
        indexRevision: index.indexRevision,
        updatedAtMs: index.updatedAtMs,
      };
    }
    return {
      outcome: 'found',
      entry,
      indexRevision: index.indexRevision,
      updatedAtMs: index.updatedAtMs,
    };
  }

  /** Atomically replaces the snapshot index on rebuild; a failed write leaves the old index in place. */
  async replaceIndex(
    index: StatusSnapshotIndex,
    expectedIndexRevision: number | null,
  ): Promise<LaneRunStatusReplaceResult> {
    if (this.options.readOnly === true) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    const read = readStatusSnapshotIndex(index, this.isProxy);
    if (!read.ok) {
      return { outcome: 'refused', reason: read.reason };
    }
    if (
      expectedIndexRevision !== null &&
      !(Number.isSafeInteger(expectedIndexRevision) && expectedIndexRevision >= 0)
    ) {
      return { outcome: 'refused', reason: 'malformed' };
    }
    try {
      return await withFileLock(
        `${this.indexPath}.lock`,
        () => this.replaceLocked(read.value, expectedIndexRevision),
        { timeoutMs: this.options.lockTimeoutMs ?? STATUS_INDEX_DEFAULT_LOCK_WAIT_MS },
      );
    } catch (error: unknown) {
      if (error instanceof FileLockTimeoutError) {
        return { outcome: 'refused', reason: 'lock-busy' };
      }
      throw error;
    }
  }

  private async replaceLocked(
    next: StatusSnapshotIndex,
    expectedIndexRevision: number | null,
  ): Promise<LaneRunStatusReplaceResult> {
    if ((await settleStatusPublication(this.publicationPaths)) === 'blocked') {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    // The old bytes decide whether a failed write is a clean refusal;
    // an unreadable old index counts as not confirmed.
    const previousBytes = await this.readPreviousIndexBytes();
    // An index that cannot be decoded counts as none: replacing it is the repair.
    const loaded = await this.loadIndex();
    const current = loaded.ok && !loaded.absent ? loaded.index : null;
    const logged = await this.readLoggedEvents(current === null ? 'all' : 'tail', current?.indexRevision);
    if (logged === null) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    // With no readable index there is nothing to fold onto, and a refused
    // fold must not block the replace that repairs the store.
    const folded: FoldResult =
      current === null
        ? { ok: true, value: EMPTY_STATUS_INDEX, shed: false }
        : this.foldLoggedEvents(current, logged.events.slice(logged.replacedAt));
    if (!folded.ok) {
      return { outcome: 'refused', reason: folded.reason };
    }
    if (current !== null && folded.value.indexRevision !== current.indexRevision) {
      // Keep the events the rebuild could not have seen, then make it start again.
      const marks = folded.shed ? [replaceMark(folded.value.indexRevision)] : [];
      const kept = await this.writeAppend(marks, folded.value, previousBytes);
      return { outcome: 'refused', reason: kept ? 'revision-conflict' : 'write-failed' };
    }
    if (
      expectedIndexRevision !== (current?.indexRevision ?? null) ||
      (current !== null && next.indexRevision <= current.indexRevision)
    ) {
      return { outcome: 'refused', reason: 'revision-conflict' };
    }
    const merged = readStatusSnapshotIndex(this.keepRevisionFloors(next, folded.value, logged.events), this.isProxy);
    if (!merged.ok) {
      return { outcome: 'refused', reason: merged.reason };
    }
    const value = merged.value;
    // Lines before this mark are never folded again, so a replace may drop
    // tombstones. It goes first: a mark with no new index loses nothing.
    const marks = logged.events.length > 0 ? [replaceMark(value.indexRevision)] : [];
    if (!(await this.writeAppend(marks, value, previousBytes))) {
      return { outcome: 'refused', reason: 'write-failed' };
    }
    return {
      outcome: 'replaced',
      indexRevision: value.indexRevision,
      updatedAtMs: value.updatedAtMs,
      runCount: Object.keys(value.runs).length,
    };
  }

  /**
   * Makes a new event log and index from `lane-runs.json`, `run-journal.json`
   * and its tail, under the projection's lock, and publishes them as one pair.
   * A publication that cannot be finished is superseded. A refusal leaves the
   * old pair as it was. The removals and run revisions of an old index that can
   * be read are carried over.
   */
  async rebuildFromStores(): Promise<LaneRunStatusRebuildResult> {
    if (this.options.readOnly === true) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    try {
      return await withFileLock(
        `${this.indexPath}.lock`,
        async () => {
          // `blocked` does not stop a rebuild: it needs nothing of the old pair.
          await settleStatusPublication(this.publicationPaths);
          return this.stageAndPublish();
        },
        { timeoutMs: this.options.lockTimeoutMs ?? STATUS_INDEX_DEFAULT_LOCK_WAIT_MS },
      );
    } catch (error: unknown) {
      if (error instanceof FileLockTimeoutError) {
        return { outcome: 'refused', reason: 'lock-busy' };
      }
      if (error instanceof StatusRebuildAbort) {
        return { outcome: 'refused', reason: error.reason };
      }
      throw error;
    }
  }

  private async stageAndPublish(): Promise<LaneRunStatusRebuildResult> {
    const staged = await StagedEventLog.create(this.eventsPath);
    let rebuilt: RebuiltIndex;
    let index: StatusSnapshotIndex;
    let eventsIdentity: StagedFileIdentity;
    try {
      rebuilt = await this.readStores(staged);
      index = await this.carryRevisionFloors(rebuilt.index);
      eventsIdentity = await staged.seal();
    } catch (error: unknown) {
      await staged.discard();
      throw error;
    }
    // From here the publication owns the staged log: it removes or keeps it.
    const published = await publishStatusPair(this.publicationPaths, {
      eventsTemp: staged.filePath,
      eventsIdentity,
      indexText: `${JSON.stringify(index, null, 2)}\n`,
    });
    if (!published.ok) {
      return { outcome: 'refused', reason: published.reason };
    }
    return {
      outcome: 'rebuilt',
      indexRevision: index.indexRevision,
      updatedAtMs: index.updatedAtMs,
      runCount: Object.keys(index.runs).length,
      eventCount: rebuilt.eventCount,
      markerRemoved: published.markerRemoved,
    };
  }

  /**
   * The rebuilt index with what the old one knows and the stores do not: the
   * removed runs and the revision each run had reached. An old index that is
   * missing or cannot be read adds nothing.
   *
   * The oldest removals are shed, as a replace sheds them, to leave room below
   * the cap for every rebuilt run, or one full batch if that is more, to be removed.
   */
  private async carryRevisionFloors(next: StatusSnapshotIndex): Promise<StatusSnapshotIndex> {
    const loaded = await this.loadIndex();
    if (!loaded.ok || loaded.absent) {
      return next;
    }
    // Logged events the old index does not hold yet count too, as in a replace.
    const logged = await this.readLoggedEvents('tail', loaded.index.indexRevision);
    const events = logged?.events ?? [];
    const folded = this.foldLoggedEvents(loaded.index, events.slice(logged?.replacedAt ?? 0));
    const current = folded.ok ? folded.value : loaded.index;
    const removed = Object.entries(current.removedRevisions).filter(([runId]) => !Object.hasOwn(next.runs, runId));
    const limit = STATUS_INDEX_MAX_RUNS - Math.max(Object.keys(next.runs).length, STATUS_REDUCE_MAX_EVENTS_PER_CHUNK);
    // Runs the stores no longer hold are the newest removals: make room for them first.
    const dropped = Object.keys(current.runs).filter((runId) => !Object.hasOwn(next.runs, runId)).length;
    const seeded = { ...next, removedRevisions: newestRemovals(removed, limit - dropped) };
    const kept = this.keepRevisionFloors(seeded, current, events);
    return { ...kept, removedRevisions: newestRemovals(Object.entries(kept.removedRevisions), limit) };
  }

  /** Folds the runs, the journal snapshot and the journal tail, in that order. */
  private async readStores(staged: StagedEventLog): Promise<RebuiltIndex> {
    // The tail is read before the snapshot and again after it.
    const tail = await this.readTail();
    const nowMs = (this.options.nowMs ?? Date.now)();
    const accumulator = new StatusRebuildAccumulator(this.isProxy, nowMs, (event) => staged.add(event));
    await this.readStore(RUNS_STORE_FILE_NAME, parseVersionedLaneRunStateRecord, (record) =>
      accumulator.addRun(record),
    );
    const entryIds: string[] = [];
    await this.readStore(JOURNAL_STORE_FILE_NAME, parseVersionedLaneRunJournalStateRecord, (entry) => {
      entryIds.push(entry.entryId);
      return accumulator.addJournalEntry(entry);
    });
    for (const entry of await this.unconsumedTail(tail, entryIds)) {
      await accumulator.addJournalEntry(entry);
    }
    return { index: accumulator.finish(), eventCount: accumulator.events };
  }

  private async readStore<T>(
    fileName: string,
    parse: (raw: unknown) => VersionedRecordParseResult<T>,
    add: (record: T) => Promise<void>,
  ): Promise<void> {
    const read = await streamJsonArrayElements(
      path.join(this.stateDir, fileName),
      this.options.maxSourceBytes ?? STATUS_REBUILD_MAX_SOURCE_BYTES,
      STATUS_REBUILD_MAX_ELEMENT_BYTES,
      async (element) => {
        const parsed = parse(element);
        if (parsed.status !== 'ok') {
          throw new StatusRebuildAbort(parsed.status === 'unknown-version' ? 'unknown-version' : 'malformed');
        }
        await add(parsed.record);
      },
    );
    if (!read.ok) {
      throw new StatusRebuildAbort(read.reason);
    }
  }

  private async readTail(): Promise<RunJournalTailRead | null> {
    try {
      return await readRunJournalTail(
        path.join(this.stateDir, JOURNAL_STORE_FILE_NAME),
        parseVersionedLaneRunJournalStateRecord,
      );
    } catch (error: unknown) {
      const unknown = error instanceof StateFileUnknownVersionError;
      throw new StatusRebuildAbort(unknown ? 'unknown-version' : 'store-unreadable');
    }
  }

  /** The tail's records that the snapshot does not hold; a tail that moved is refused. */
  private async unconsumedTail(
    before: RunJournalTailRead | null,
    entryIds: readonly string[],
  ): Promise<readonly LaneRunJournalEntryRecord[]> {
    if (!isDeepStrictEqual(before, await this.readTail())) {
      throw new StatusRebuildAbort('store-unreadable');
    }
    if (before === null) {
      return [];
    }
    // Only the length and the entry ids of the snapshot are compared.
    const snapshot = entryIds.map((entryId) => ({ entryId }) as LaneRunJournalEntryRecord);
    const relation = relateRunJournalTail(snapshot, before);
    if (relation === 'mismatch') {
      throw new StatusRebuildAbort('store-unreadable');
    }
    return relation === 'applied' ? before.records : [];
  }

  /** Whether a publication is pending; a marker that cannot be looked at counts as one. */
  private async publicationPending(): Promise<boolean> {
    return statusPublicationPending(this.publicationPaths).catch(() => true);
  }

  private get publicationPaths(): StatusPairPaths {
    return { eventsPath: this.eventsPath, indexPath: this.indexPath };
  }

  private get eventsPath(): string {
    return path.join(this.stateDir, STATUS_EVENTS_FILE_NAME);
  }

  private get indexPath(): string {
    return path.join(this.stateDir, STATUS_INDEX_FILE_NAME);
  }

  /**
   * The log's decodable events, oldest first: all of them, or those in its last
   * STATUS_EVENTS_TAIL_BYTES. A missing log holds none; `null` when the log
   * cannot be read. A mark above `maxMarkRevision` was written for an index that
   * was never committed, and is ignored.
   */
  private async readLoggedEvents(scope: 'all' | 'tail', maxMarkRevision?: number): Promise<LoggedEvents | null> {
    const events: StatusEventRecord[] = [];
    let replacedAt = 0;
    const read = await this.scanEventLog(
      scope,
      (event) => events.push(event),
      (revision) => {
        if (maxMarkRevision === undefined || revision <= maxMarkRevision) {
          replacedAt = events.length;
        }
      },
    );
    return read === null ? null : { events, replacedAt, truncated: read.truncated };
  }

  /** The id of every run the whole log names; the events themselves are not kept. */
  private async readLoggedRunIds(): Promise<ReadonlySet<string> | null> {
    const runIds = new Set<string>();
    const read = await this.scanEventLog('all', (event) => runIds.add(event.runId));
    return read === null ? null : runIds;
  }

  /**
   * Leaves out the events of runs that are gone. A run id is used once and never
   * again, so an event for a gone run, a create included, is always a late one.
   * A run created earlier in the batch is not gone, one removed earlier in it
   * is. `null` when the log cannot be read.
   */
  private async dropGoneRunEvents(
    events: readonly StatusEventRecord[],
    base: StatusSnapshotIndex,
    logged: LoggedEvents,
    loadedRemovals: StatusSnapshotIndex['removedRevisions'],
  ): Promise<{ readonly events: readonly StatusEventRecord[]; readonly ignored: number } | null> {
    const runs: BatchRuns = {
      present: new Set(Object.keys(base.runs)),
      gone: new Set([
        ...Object.keys(loadedRemovals),
        ...Object.keys(base.removedRevisions),
        ...logged.events.map((event) => event.runId),
      ]),
      truncated: logged.truncated,
    };
    const kept: StatusEventRecord[] = [];
    for (const event of events) {
      const late = await this.isLateEvent(event, runs);
      if (late === null) {
        return null;
      }
      if (!late) {
        this.followRun(event, runs);
        kept.push(event);
      }
    }
    return { events: kept, ignored: events.length - kept.length };
  }

  /**
   * Whether the event's run is gone. A run with no entry is gone when it has a
   * tombstone or the lines already read name it, or the whole log names it, read
   * at most once; a create needs that read only when older lines were left
   * unread. An update for a run that nothing names is not late, so that the lost
   * create is refused. `null` when the log cannot be read.
   */
  private async isLateEvent({ runId, kind }: StatusEventRecord, runs: BatchRuns): Promise<boolean | null> {
    if (runs.present.has(runId)) {
      return false;
    }
    if (runs.gone.has(runId)) {
      return true;
    }
    if (kind === 'run-removed' || (kind === 'run-created' && !runs.truncated)) {
      return false;
    }
    runs.older ??= (await this.readLoggedRunIds()) ?? undefined;
    return runs.older === undefined ? null : runs.older.has(runId);
  }

  /** Carries a kept event's create or removal over to the rest of the batch. */
  private followRun({ runId, kind }: StatusEventRecord, runs: BatchRuns): void {
    if (kind === 'run-created') {
      runs.present.add(runId);
    } else if (kind === 'run-removed' && runs.present.delete(runId)) {
      runs.gone.add(runId);
    }
  }

  /**
   * Logs the lines and writes the index. `false` when the write failed and the
   * log and index are as they were.
   */
  private async writeAppend(
    lines: readonly object[],
    index: StatusSnapshotIndex,
    previousBytes: Buffer | null,
  ): Promise<boolean> {
    const eventAppend = lines.length === 0 ? null : await this.appendEventLines(lines);
    if (eventAppend !== null && !eventAppend.ok) {
      return false;
    }
    try {
      await writeFileDurably(this.indexPath, `${JSON.stringify(index, null, 2)}\n`);
    } catch (error: unknown) {
      const indexRestored = await this.indexMatchesPrevious(previousBytes).catch(() => false);
      if (!indexRestored) {
        throw error;
      }
      if (eventAppend !== null) {
        await this.restoreEventAppend(eventAppend.state);
      }
      return false;
    }
    return true;
  }

  /**
   * Passes each decodable event of the log, or of its last
   * STATUS_EVENTS_TAIL_BYTES, to `onEvent` and each replace mark to
   * `onReplaceMark`. A torn or foreign line is skipped. A missing log holds
   * nothing; `null` when the log cannot be read.
   */
  private async scanEventLog(
    scope: 'all' | 'tail',
    onEvent: (event: StatusEventRecord) => void,
    onReplaceMark: (revision: number) => void = () => undefined,
  ): Promise<{ readonly truncated: boolean } | null> {
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(
        this.eventsPath,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
    } catch (error: unknown) {
      return isENOENT(error) ? { truncated: false } : null;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        return null;
      }
      const decode = (line: string): void => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line) as unknown;
        } catch {
          return;
        }
        if (typeof parsed === 'object' && parsed !== null && Object.hasOwn(parsed, 'replacedAtRevision')) {
          const revision = (parsed as { replacedAtRevision: unknown }).replacedAtRevision;
          if (typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0) {
            onReplaceMark(revision);
          }
          return;
        }
        const read = readStatusEvent(parsed, this.isProxy);
        if (read.ok) {
          onEvent(read.value);
        }
      };
      let position = scope === 'all' ? 0 : Math.max(0, stat.size - STATUS_EVENTS_TAIL_BYTES);
      const truncated = position > 0;
      const chunk = Buffer.alloc(STATUS_EVENTS_READ_CHUNK_BYTES);
      let rest = '';
      while (position < stat.size) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) {
          break;
        }
        position += bytesRead;
        // Event lines are ASCII, so a chunk boundary never splits a character in one.
        const lines = (rest + chunk.toString('utf8', 0, bytesRead)).split('\n');
        rest = lines.pop() ?? '';
        lines.forEach(decode);
      }
      decode(rest);
      return { truncated };
    } catch {
      return null;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /** Folds the logged events that are above the index's revisions; the rest are ignored. */
  private foldLoggedEvents(
    base: StatusSnapshotIndex,
    logged: readonly StatusEventRecord[],
  ): FoldResult {
    const known = new Set([...Object.keys(base.runs), ...Object.keys(base.removedRevisions)]);
    // An update for a run nothing created cannot be folded, so it is left out.
    const foldable = logged.filter((event) => {
      // Already covered by a removal, whose tombstone this fold may shed.
      const removedAt = Object.hasOwn(base.removedRevisions, event.runId)
        ? base.removedRevisions[event.runId]
        : undefined;
      if (removedAt !== undefined && event.revision <= removedAt) {
        return false;
      }
      if (event.kind === 'run-created') {
        known.add(event.runId);
      }
      return known.has(event.runId);
    });
    let value = base;
    let shed = false;
    for (let start = 0; start < foldable.length; start += STATUS_REDUCE_MAX_EVENTS_PER_CHUNK) {
      const chunk = foldable.slice(start, start + STATUS_REDUCE_MAX_EVENTS_PER_CHUNK);
      const room = shedOldestTombstones(value, chunk);
      shed ||= room.shed;
      const reduced = reduceStatusEvents(chunk, this.isProxy, room.index);
      if (!reduced.ok) {
        return reduced;
      }
      value = reduced.value;
    }
    return { ok: true, value, shed };
  }

  /**
   * The replacement with no kept run's revision below the one already used. A
   * live run it drops gets a tombstone while there is room; older tombstones it
   * does not carry are shed.
   */
  private keepRevisionFloors(
    next: StatusSnapshotIndex,
    current: StatusSnapshotIndex,
    logged: readonly StatusEventRecord[],
  ): StatusSnapshotIndex {
    const floors = new Map<string, number>(Object.entries(current.removedRevisions));
    for (const entry of Object.values(current.runs)) {
      floors.set(entry.runId, entry.revision);
    }
    for (const event of logged) {
      floors.set(event.runId, Math.max(event.revision, floors.get(event.runId) ?? 0));
    }
    const runs = { ...next.runs };
    const removedRevisions = { ...next.removedRevisions };
    for (const [runId, floor] of floors) {
      const entry = Object.hasOwn(runs, runId) ? runs[runId] : undefined;
      if (entry !== undefined) {
        runs[runId] = { ...entry, revision: Math.max(entry.revision, floor) };
      } else if (Object.hasOwn(removedRevisions, runId)) {
        removedRevisions[runId] = Math.max(removedRevisions[runId] ?? 0, floor);
      }
    }
    let room = STATUS_INDEX_MAX_RUNS - Object.keys(removedRevisions).length;
    for (const runId of Object.keys(current.runs)) {
      if (room > 0 && !Object.hasOwn(runs, runId) && !Object.hasOwn(removedRevisions, runId)) {
        removedRevisions[runId] = floors.get(runId) as number;
        room -= 1;
      }
    }
    return { ...next, runs, removedRevisions };
  }

  /** Raises each event's revision above its run's current one. */
  private stampRevisions(
    events: readonly StatusEventRecord[],
    base: StatusSnapshotIndex,
  ): StatusEventRecord[] {
    const floors = new Map<string, number>();
    return events.map((event) => {
      const entry = Object.hasOwn(base.runs, event.runId) ? base.runs[event.runId] : undefined;
      const tombstone = Object.hasOwn(base.removedRevisions, event.runId)
        ? base.removedRevisions[event.runId]
        : undefined;
      const current = entry?.revision ?? tombstone ?? 0;
      const floor = floors.get(event.runId) ?? current;
      const revision = Math.max(event.revision, floor + 1);
      floors.set(event.runId, revision);
      return Object.freeze({ ...event, revision });
    });
  }

  /** The current index; a missing file is the empty index, an unreadable one is a refusal. */
  private async loadIndex(): Promise<LoadedIndex> {
    const bounded = await this.readIndexBytes();
    if (bounded === null) {
      return { ok: false, reason: 'store-unreadable' };
    }
    if (bounded.status === 'missing') {
      return { ok: true, index: EMPTY_STATUS_INDEX, absent: true, bytes: null };
    }
    if (bounded.status !== 'ok') {
      return { ok: false, reason: 'store-unreadable' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bounded.bytes.toString('utf8')) as unknown;
    } catch {
      return { ok: false, reason: 'malformed' };
    }
    const read = readStatusSnapshotIndex(parsed, this.isProxy);
    if (!read.ok) {
      return { ok: false, reason: read.reason };
    }
    return { ok: true, index: read.value, absent: false, bytes: bounded.bytes };
  }

  /** The bounded index bytes; `null` when the file could not be read at all. */
  private async readIndexBytes(): Promise<Awaited<ReturnType<typeof readBoundedStoreBytes>> | null> {
    try {
      return await readBoundedStoreBytes(this.indexPath, STORE_FILE_MAX_BYTES);
    } catch {
      // For example no read permission: unreadable, never absent.
      return null;
    }
  }

  /** The index's bytes before a replace; `null` when unreadable, so a failed write is not confirmed. */
  private async readPreviousIndexBytes(): Promise<Buffer | null> {
    try {
      const bounded = await readBoundedStoreBytes(this.indexPath, STORE_FILE_MAX_BYTES);
      return bounded.status === 'ok' ? bounded.bytes : null;
    } catch {
      return null;
    }
  }

  /** Whether the index file still holds the exact bytes it held before a write. */
  private async indexMatchesPrevious(bytes: Buffer | null): Promise<boolean> {
    const bounded = await this.readIndexBytes();
    if (bounded === null) {
      return false;
    }
    if (bytes === null) {
      return bounded.status === 'missing';
    }
    return bounded.status === 'ok' && bounded.bytes.equals(bytes);
  }

  /**
   * Appends the log lines and remembers the pre-append size; a failed append
   * is cut back, and a failed cut-back is propagated, never a clean refusal.
   */
  private async appendEventLines(events: readonly object[]): Promise<EventAppendResult> {
    const target = this.eventsPath;
    const opened = await this.openEventLog(target);
    if (opened === null) {
      return { ok: false };
    }
    const { handle, existed } = opened;
    let originalSize = 0;
    let changed = false;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error('the status event log is not a regular file');
      }
      if ((stat.mode & 0o077) !== 0) {
        throw new Error('the status event log is not owner-only');
      }
      originalSize = stat.size;
      changed = true;
      await this.writeEventLines(handle, events, originalSize);
      await handle.sync();
      await handle.close().catch(() => undefined);
      if (!existed) {
        await this.syncStateDirectory();
      }
      return { ok: true, state: { target, existed, originalSize } };
    } catch {
      try {
        await this.recoverEventAppend({ target, existed, originalSize }, changed);
      } finally {
        await handle.close().catch(() => undefined);
      }
      return { ok: false };
    }
  }

  /** Opens the existing event log, or creates an owner-only one when absent. */
  private async openEventLog(target: string): Promise<
    | {
        readonly handle: Awaited<ReturnType<typeof fs.open>>;
        readonly existed: boolean;
      }
    | null
  > {
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
    } catch {
      return null;
    }
    try {
      const handle = await fs.open(
        target,
        fsConstants.O_RDWR | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
      return { handle, existed: true };
    } catch (error: unknown) {
      if (!isENOENT(error)) {
        return null;
      }
      try {
        const handle = await fs.open(
          target,
          fsConstants.O_RDWR |
            fsConstants.O_APPEND |
            fsConstants.O_CREAT |
            fsConstants.O_EXCL |
            fsConstants.O_NOFOLLOW |
            fsConstants.O_NONBLOCK,
          0o600,
        );
        return { handle, existed: false };
      } catch {
        return null;
      }
    }
  }

  /** Writes every event byte, including the header for an empty log. */
  private async writeEventLines(
    handle: Awaited<ReturnType<typeof fs.open>>,
    events: readonly object[],
    originalSize: number,
  ): Promise<void> {
    const parts: Buffer[] = [];
    if (originalSize === 0) {
      parts.push(Buffer.from(STATUS_EVENTS_HEADER, 'utf8'));
    } else {
      const lastByte = Buffer.alloc(1);
      const read = await handle.read(lastByte, 0, 1, originalSize - 1);
      if (read.bytesRead !== 1) {
        throw new Error('the status event log end could not be read');
      }
      if (lastByte[0] !== 0x0a) {
        parts.push(Buffer.from('\n', 'utf8'));
      }
    }
    for (const event of events) {
      parts.push(Buffer.from(`${JSON.stringify(event)}\n`, 'utf8'));
    }
    const payload = Buffer.concat(parts);
    let written = 0;
    while (written < payload.length) {
      const result = await handle.write(payload, written, payload.length - written);
      if (result.bytesWritten <= 0) {
        throw new Error('the status event log write made no progress');
      }
      written += result.bytesWritten;
    }
  }

  /** Puts a failed append back, or removes a log this append created. */
  private async recoverEventAppend(state: EventAppendState, changed: boolean): Promise<void> {
    if (changed) {
      await this.restoreEventAppend(state);
      return;
    }
    if (!state.existed) {
      await fs.rm(state.target, { force: true });
      await this.syncStateDirectory();
    }
  }

  /** Puts the event log back to its pre-append bytes; a log this append created is removed again. */
  private async restoreEventAppend(state: EventAppendState): Promise<void> {
    if (!state.existed) {
      await fs.rm(state.target, { force: true });
      await this.syncStateDirectory();
      return;
    }
    const handle = await fs.open(
      state.target,
      fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error('the status event log is not a regular file');
      }
      await handle.truncate(state.originalSize);
      await handle.sync();
      const restored = await handle.stat();
      if (restored.size !== state.originalSize) {
        throw new Error('the status event log restore did not reproduce its prior size');
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /** Syncs the directory after the event log is removed again. */
  private async syncStateDirectory(): Promise<void> {
    const handle = await fs.open(
      path.dirname(this.eventsPath),
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
    );
    try {
      await handle.sync();
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}
