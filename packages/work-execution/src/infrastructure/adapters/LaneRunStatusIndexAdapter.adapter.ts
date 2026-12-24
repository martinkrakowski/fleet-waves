/**
 * SB4A1: `LaneRunStatusIndexAdapter` implements `LaneRunStatusIndexPort` on
 * two files in the state directory: `status-events.jsonl` (the event log)
 * and `status-index.json` (the snapshot index). The index is a projection,
 * never a source of truth: `lane-runs.json` and `run-journal.json` are, and
 * neither their locks nor their files are ever taken or touched here.
 */
import { constants as fsConstants, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { types } from 'node:util';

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
import { FileLockTimeoutError, STORE_FILE_MAX_BYTES, readBoundedStoreBytes, withFileLock } from './file-store.js';
import { writeFileDurably } from './journal-segments/manifest.js';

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
}

/** What one append knows of its batch's runs; `older` is filled by the whole-log read. */
interface BatchRuns {
  readonly present: Set<string>;
  readonly gone: Set<string>;
  older?: ReadonlySet<string>;
}

/** One loaded index: the decoded value, whether it was absent, and its exact bytes. */
type LoadedIndex =
  | {
      readonly ok: true;
      readonly index: StatusSnapshotIndex;
      readonly absent: boolean;
      readonly bytes: Buffer | null;
    }
  | { readonly ok: false; readonly reason: 'store-unreadable' | StatusValidationReason };

function isENOENT(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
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

  /** Appends one validated batch under the projection's lock; every event's revision is raised above the run's current one. */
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
        async () => {
          const loaded = await this.loadIndex();
          if (!loaded.ok) {
            return { outcome: 'refused' as const, reason: loaded.reason };
          }
          const logged = await this.readLoggedEvents(loaded.absent ? 'all' : 'tail');
          if (logged === null) {
            return { outcome: 'refused' as const, reason: 'store-unreadable' as const };
          }
          if (loaded.absent && logged.events.length > 0) {
            return { outcome: 'refused' as const, reason: 'index-missing' as const };
          }
          const base = this.foldLoggedEvents(loaded.index, logged.events.slice(logged.replacedAt));
          if (!base.ok) {
            return { outcome: 'refused' as const, reason: base.reason };
          }
          const current = await this.dropGoneRunEvents(batch.events, base.value, logged.events);
          if (current === null) {
            return { outcome: 'refused' as const, reason: 'store-unreadable' as const };
          }
          const stamped = this.stampRevisions(current.events, base.value);
          // Only events that change the index are logged: an ignored one could
          // apply when the log is folded again, and its revision is not used up.
          const changes: StatusEventRecord[] = [];
          const reduced = reduceStatusEvents(stamped, this.isProxy, base.value, (position) => {
            changes.push(stamped[position] as StatusEventRecord);
          });
          if (!reduced.ok) {
            return { outcome: 'refused' as const, reason: reduced.reason };
          }
          if (!(await this.writeAppend(changes, reduced.value, loaded.bytes))) {
            return { outcome: 'refused' as const, reason: 'write-failed' as const };
          }
          return {
            outcome: 'appended' as const,
            applied: reduced.applied,
            ignored: reduced.ignored + current.ignored,
            indexRevision: reduced.value.indexRevision,
            updatedAtMs: reduced.value.updatedAtMs,
          };
        },
        { timeoutMs: this.options.lockTimeoutMs ?? STATUS_INDEX_DEFAULT_LOCK_WAIT_MS },
      );
    } catch (error: unknown) {
      if (error instanceof FileLockTimeoutError) {
        return { outcome: 'refused', reason: 'lock-busy' };
      }
      throw error;
    }
  }

  /** The compact snapshot index, read-only; an unreadable store is never an empty index. */
  async readIndex(): Promise<LaneRunStatusIndexReadResult> {
    const loaded = await this.loadIndex();
    if (!loaded.ok) {
      return { outcome: 'unreadable', reason: loaded.reason === 'store-unreadable' ? 'io-error' : loaded.reason };
    }
    if (loaded.absent) {
      return { outcome: 'absent' };
    }
    return { outcome: 'read', index: loaded.index };
  }

  /** One run's snapshot entry, read-only; `runId` is decoded once through the port's parser. */
  async readRun(runId: string): Promise<LaneRunStatusRunReadResult> {
    const parsed = parseLaneRunStatusRunId(runId, this.isProxy);
    if (!parsed.ok) {
      return { outcome: 'refused', reason: parsed.reason };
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
        async () => {
          // The old bytes decide whether a failed write is a clean refusal;
          // an unreadable old index counts as not confirmed.
          const previousBytes = await this.readPreviousIndexBytes();
          // An index that cannot be decoded counts as none: replacing it is the repair.
          const loaded = await this.loadIndex();
          const current = loaded.ok && !loaded.absent ? loaded.index : null;
          const logged = await this.readLoggedEvents(current === null ? 'all' : 'tail');
          if (logged === null) {
            return { outcome: 'refused' as const, reason: 'store-unreadable' as const };
          }
          // With no readable index there is nothing to fold onto, and a refused
          // fold must not block the replace that repairs the store.
          const folded =
            current === null
              ? { ok: true as const, value: EMPTY_STATUS_INDEX }
              : this.foldLoggedEvents(current, logged.events.slice(logged.replacedAt));
          if (!folded.ok) {
            return { outcome: 'refused' as const, reason: folded.reason };
          }
          if (current !== null && folded.value.indexRevision !== current.indexRevision) {
            // Keep the events the rebuild could not have seen, then make it start again.
            try {
              await writeFileDurably(this.indexPath, `${JSON.stringify(folded.value, null, 2)}\n`);
            } catch (error: unknown) {
              const indexRestored = await this.indexMatchesPrevious(previousBytes).catch(() => false);
              if (!indexRestored) {
                throw error;
              }
              return { outcome: 'refused' as const, reason: 'write-failed' as const };
            }
            return { outcome: 'refused' as const, reason: 'revision-conflict' as const };
          }
          if (
            expectedIndexRevision !== (current?.indexRevision ?? null) ||
            (current !== null && read.value.indexRevision <= current.indexRevision)
          ) {
            return { outcome: 'refused' as const, reason: 'revision-conflict' as const };
          }
          const merged = readStatusSnapshotIndex(
            this.keepRevisionFloors(read.value, folded.value, logged.events),
            this.isProxy,
          );
          if (!merged.ok) {
            return { outcome: 'refused' as const, reason: merged.reason };
          }
          const value = merged.value;
          // Lines before this mark are never folded again, so a replace may drop
          // tombstones. It goes first: a mark with no new index loses nothing.
          if (logged.events.length > 0) {
            const marked = await this.appendEventLines([
              { version: STATUS_PROJECTION_VERSION, replacedAtRevision: value.indexRevision },
            ]);
            if (!marked.ok) {
              return { outcome: 'refused' as const, reason: 'write-failed' as const };
            }
          }
          try {
            await writeFileDurably(this.indexPath, `${JSON.stringify(value, null, 2)}\n`);
          } catch (error: unknown) {
            const indexRestored = await this.indexMatchesPrevious(previousBytes).catch(() => false);
            if (!indexRestored) {
              throw error;
            }
            return { outcome: 'refused' as const, reason: 'write-failed' as const };
          }
          return {
            outcome: 'replaced' as const,
            indexRevision: value.indexRevision,
            updatedAtMs: value.updatedAtMs,
            runCount: Object.keys(value.runs).length,
          };
        },
        { timeoutMs: this.options.lockTimeoutMs ?? STATUS_INDEX_DEFAULT_LOCK_WAIT_MS },
      );
    } catch (error: unknown) {
      if (error instanceof FileLockTimeoutError) {
        return { outcome: 'refused', reason: 'lock-busy' };
      }
      throw error;
    }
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
   * cannot be read.
   */
  private async readLoggedEvents(scope: 'all' | 'tail'): Promise<LoggedEvents | null> {
    const events: StatusEventRecord[] = [];
    let replacedAt = 0;
    const read = await this.scanEventLog(
      scope,
      (event) => events.push(event),
      () => {
        replacedAt = events.length;
      },
    );
    return read ? { events, replacedAt } : null;
  }

  /** The id of every run the whole log names; the events themselves are not kept. */
  private async readLoggedRunIds(): Promise<ReadonlySet<string> | null> {
    const runIds = new Set<string>();
    const read = await this.scanEventLog('all', (event) => runIds.add(event.runId));
    return read ? runIds : null;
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
    logged: readonly StatusEventRecord[],
  ): Promise<{ readonly events: readonly StatusEventRecord[]; readonly ignored: number } | null> {
    const runs: BatchRuns = {
      present: new Set(Object.keys(base.runs)),
      gone: new Set([...Object.keys(base.removedRevisions), ...logged.map((event) => event.runId)]),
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
   * tombstone or the lines already read name it; for an update only, also when
   * the whole log names it, read at most once. An update for a run that nothing
   * names is not late, so that the lost create is refused. `null` when the log
   * cannot be read.
   */
  private async isLateEvent({ runId, kind }: StatusEventRecord, runs: BatchRuns): Promise<boolean | null> {
    if (runs.present.has(runId)) {
      return false;
    }
    if (runs.gone.has(runId)) {
      return true;
    }
    if (kind === 'run-created' || kind === 'run-removed') {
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
   * Logs the changes and writes the index. `false` when the write failed and the
   * log and index are as they were.
   */
  private async writeAppend(
    changes: readonly StatusEventRecord[],
    index: StatusSnapshotIndex,
    previousBytes: Buffer | null,
  ): Promise<boolean> {
    const eventAppend = changes.length === 0 ? null : await this.appendEventLines(changes);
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
   * nothing; `false` when the log cannot be read.
   */
  private async scanEventLog(
    scope: 'all' | 'tail',
    onEvent: (event: StatusEventRecord) => void,
    onReplaceMark: () => void = () => undefined,
  ): Promise<boolean> {
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(
        this.eventsPath,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
    } catch (error: unknown) {
      return isENOENT(error);
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        return false;
      }
      const decode = (line: string): void => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line) as unknown;
        } catch {
          return;
        }
        if (typeof parsed === 'object' && parsed !== null && Object.hasOwn(parsed, 'replacedAtRevision')) {
          onReplaceMark();
          return;
        }
        const read = readStatusEvent(parsed, this.isProxy);
        if (read.ok) {
          onEvent(read.value);
        }
      };
      let position = scope === 'all' ? 0 : Math.max(0, stat.size - STATUS_EVENTS_TAIL_BYTES);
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
      return true;
    } catch {
      return false;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /** Folds the logged events that are above the index's revisions; the rest are ignored. */
  private foldLoggedEvents(
    base: StatusSnapshotIndex,
    logged: readonly StatusEventRecord[],
  ):
    | { readonly ok: true; readonly value: StatusSnapshotIndex }
    | { readonly ok: false; readonly reason: StatusValidationReason } {
    const known = new Set([...Object.keys(base.runs), ...Object.keys(base.removedRevisions)]);
    // An update for a run nothing created cannot be folded, so it is left out.
    const foldable = logged.filter((event) => {
      if (event.kind === 'run-created') {
        known.add(event.runId);
      }
      return known.has(event.runId);
    });
    let value = base;
    for (let start = 0; start < foldable.length; start += STATUS_REDUCE_MAX_EVENTS_PER_CHUNK) {
      const chunk = foldable.slice(start, start + STATUS_REDUCE_MAX_EVENTS_PER_CHUNK);
      const reduced = reduceStatusEvents(chunk, this.isProxy, value);
      if (!reduced.ok) {
        return reduced;
      }
      value = reduced.value;
    }
    return { ok: true, value };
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
