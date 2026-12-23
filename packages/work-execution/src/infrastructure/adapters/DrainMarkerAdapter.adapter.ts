// @generated adapter scaffold — refined for lane LCY2A24B.
/**
 * DrainMarkerAdapter implements DrainMarkerPort over the drain marker of a
 * state directory: one record in `<stateDir>/drain-marker.json`, optionally in
 * memory only, written under the shared exclusive lock with an atomic rename,
 * the exact bytes quarantined when the file is unreadable. It never shares
 * another store's file.
 *
 * An unreadable marker is a drain (fail closed): `read` returns `unknown` and
 * `clear` refuses `marker-unreadable`; `set` replaces the file only after the
 * unreadable bytes have a verified quarantine copy. An oversized or non-regular
 * marker is refused unchanged. A read-only store never quarantines or writes
 * and rejects every mutation.
 */

import { join } from 'node:path';
import { types } from 'node:util';

import {
  DRAIN_MARKER_RECORD_VERSION,
  readDrainMarkerRecord,
  type DrainMarkerRecord,
  type DrainMarkerState,
} from '../../domain/drain-marker.js';
import type {
  DrainMarkerClearResult,
  DrainMarkerPort,
  DrainMarkerSetResult,
} from '../../application/ports/out/DrainMarkerPort.out-port.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import {
  StateFileUnreadableError,
  StateFileUnreadableReadOnlyError,
  assertStoreWritable,
  inspectRecordListBytes,
  readBoundedStoreBytes,
  rejectUnreadableStateFile,
  STORE_FILE_MAX_BYTES,
  withFileLock,
  writeJsonAtomically,
} from './file-store.js';

export interface DrainMarkerAdapterOptions {
  /** When set, the drain marker persists here and reloads on first use. */
  readonly stateDir?: string;
  readonly fileName?: string;
  /** Read-only mode: an unreadable marker reads as `unknown` without quarantining or writing. */
  readonly readOnly?: boolean;
}

const DEFAULT_FILE_NAME = 'drain-marker.json';
/**
 * The other state stores own their own files; never those or their side files.
 * This mirrors `LifecycleOperationRepositoryAdapter`'s list (the whole state
 * directory, not only `WORK_EXECUTION_STATE_FILES`), with this store's own
 * `drain-marker.json` removed and `lifecycle-operations.json` (that adapter's
 * own store) added, so a configured file name can never overwrite another
 * store with a drain marker.
 */
const OTHER_STORE_FILE_NAMES: ReadonlySet<string> = new Set(
  `admission.lock
archive-bundles.jsonl
assessments.json
assessments.json.delta
attempts.json
authority-events.jsonl
brief-reads.json
conductor-driver-lease.json
conductor-halt.json
conductor-pass-metrics.prom
conductor-passes.json
context-selections.json
coordination-requests.json
cutover-journal.json
cutover-shadow-attestations.json
cutover-shadow.json
cutover.json
doctor.lock
findings.jsonl
forge-installations.json
held-work-orders.json
incidents.index.json
incidents.jsonl
invariant-journal.jsonl
journal.json
journal.jsonl
keepers-shelf.json
killall-drill.json
killall-halt.json
killall-train-pause.json
knowledge-entries.json
land-adoptions
lane-declarations.json
lane-plans.json
lane-runs.json
lane-usage.jsonl
lifecycle-operations.json
link-conflicts.json
membership.json
merge-queue.json
merge-records.json
organizations.json
orchestrator-requests.json
owner-questions.json
project-profiles.json
projects.json
pull-request-links.json
quarantine
relaunch-plans.json
reservations.json
run-journal.json
run-journal.json.tail
scorecard.jsonl
seat-observations.json
seat-tickets.json
shadow-intake-journal.json
shadow-park-journal.json
start-incomplete.json
telemetry-dispositions.json
ticks.lock
work-orders.json`.split('\n'),
);
/** A lock file belongs to the store it locks, never to this adapter. */
const LOCK_FILE_SUFFIX = '.lock';
/** A configured file name may not escape the state directory it belongs to. */
const SAFE_FILE_NAME = /^[A-Za-z0-9._-]{1,128}$/;
const REQUEST_KEYS: readonly string[] = ['scope', 'operationId', 'nowIso', 'reason'];

/** A Node filesystem failure carries a stable error code; other failures must not be hidden. */
function isFileSystemError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { readonly code?: unknown }).code === 'string'
  );
}

/** Reject any configured name that would collide with another store, its lock, or escape the directory. */
function assertSafeFileName(name: string): void {
  if (OTHER_STORE_FILE_NAMES.has(name) || name.endsWith(LOCK_FILE_SUFFIX)) {
    throw new Error('DrainMarkerAdapter refuses a fileName that collides with another store');
  }
  if (!SAFE_FILE_NAME.test(name) || name === '.' || name === '..') {
    throw new Error('DrainMarkerAdapter refuses unsafe state file name');
  }
}

/**
 * The reader's record parser, shared with `fleet-v2 state check`. Never throws:
 * any malformed entry is `undefined`, which makes the file unreadable so the
 * exact bytes are quarantined instead of silently dropped.
 */
export function parseDrainMarkerStateRecord(raw: unknown): DrainMarkerRecord | undefined {
  try {
    const result = readDrainMarkerRecord(raw, types.isProxy);
    if (!result.ok) {
      return undefined;
    }
    return result.record;
  } catch {
    return undefined;
  }
}

/** A fresh copy so callers cannot mutate the stored or parsed record. */
function copyRecord(record: DrainMarkerRecord): DrainMarkerRecord {
  return {
    version: record.version,
    scope: record.scope,
    operationId: record.operationId,
    writtenAtIso: record.writtenAtIso,
    reason: record.reason,
  };
}

/** The current marker of a list: the last record; an empty list is none. */
function currentRecordOf(records: readonly DrainMarkerRecord[]): DrainMarkerRecord | null {
  if (records.length === 0) {
    return null;
  }
  return records[records.length - 1];
}

/** The stored record's state: a record is draining, none is clear. */
function stateOfRecord(record: DrainMarkerRecord | null): DrainMarkerState {
  if (record === null) {
    return { state: 'clear', record: null };
  }
  return { state: 'draining', record: copyRecord(record) };
}

export class DrainMarkerAdapter implements DrainMarkerPort {
  private inMemoryRecord: DrainMarkerRecord | null = null;

  constructor(private readonly options: DrainMarkerAdapterOptions = {}) {
    const { fileName } = options;
    if (fileName !== undefined) {
      assertSafeFileName(fileName);
    }
  }

  async read(): Promise<DrainMarkerState> {
    const target = this.statePath;
    if (target === null) {
      return stateOfRecord(this.inMemoryRecord);
    }
    try {
      return stateOfRecord(currentRecordOf(await this.readRecordsFromDisk(target)));
    } catch (error: unknown) {
      if (
        error instanceof StateFileUnreadableError ||
        error instanceof StateFileUnreadableReadOnlyError ||
        isFileSystemError(error)
      ) {
        return { state: 'unknown' };
      }
      throw error;
    }
  }

  async set(request: {
    readonly scope: DrainMarkerRecord['scope'];
    readonly operationId: string;
    readonly nowIso: string;
    readonly reason: string;
  }): Promise<DrainMarkerSetResult> {
    // A Proxy is refused before any trap-touching read, including the
    // snapshot's own reflection.
    if (types.isProxy(request)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    assertStoreWritable(this.options?.readOnly === true, 'DrainMarkerAdapter');
    let snapshot: Record<string, unknown> | null;
    try {
      snapshot = snapshotPlainDataRecord(request);
    } catch {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    if (
      snapshot === null ||
      Object.keys(snapshot).length !== REQUEST_KEYS.length ||
      !REQUEST_KEYS.every((key) => Object.hasOwn(snapshot, key))
    ) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const parsed = readDrainMarkerRecord(
      {
        version: DRAIN_MARKER_RECORD_VERSION,
        scope: snapshot.scope,
        operationId: snapshot.operationId,
        writtenAtIso: snapshot.nowIso,
        reason: snapshot.reason,
      },
      types.isProxy,
    );
    if (!parsed.ok) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const record = parsed.record;
    const target = this.statePath;
    if (target === null) {
      this.inMemoryRecord = copyRecord(record);
      return { outcome: 'changed', record: copyRecord(record) };
    }
    return this.mutateOnDisk(target, record);
  }

  async clear(): Promise<DrainMarkerClearResult> {
    assertStoreWritable(this.options?.readOnly === true, 'DrainMarkerAdapter');
    const target = this.statePath;
    if (target === null) {
      if (this.inMemoryRecord === null) {
        return { outcome: 'unchanged' };
      }
      this.inMemoryRecord = null;
      return { outcome: 'changed' };
    }
    return withFileLock(`${target}.lock`, async () => {
      let records: readonly DrainMarkerRecord[];
      try {
        records = await this.readRecordsFromDisk(target);
      } catch (error: unknown) {
        if (error instanceof StateFileUnreadableError) {
          return { outcome: 'refused', reason: 'marker-unreadable' } as const;
        }
        throw error;
      }
      if (records.length === 0) {
        return { outcome: 'unchanged' };
      }
      await writeJsonAtomically(target, []);
      return { outcome: 'changed' };
    });
  }

  /**
   * File mode: under the store's lock. The new record replaces an unreadable
   * file only after the read verified a quarantine copy for its exact bytes.
   */
  private async mutateOnDisk(
    target: string,
    record: DrainMarkerRecord,
  ): Promise<DrainMarkerSetResult> {
    return withFileLock(`${target}.lock`, async () => {
      try {
        await this.readRecordsFromDisk(target);
      } catch (error: unknown) {
        // Replacement is safe only after the unreadable bytes have a verified
        // quarantine copy. An oversized or non-regular marker has no such copy;
        // rethrow so the original bytes remain untouched.
        if (!(error instanceof StateFileUnreadableError) || error.quarantinePath === null) {
          throw error;
        }
      }
      await writeJsonAtomically(target, [record]);
      return { outcome: 'changed', record: copyRecord(record) };
    });
  }

  private get statePath(): string | null {
    const { stateDir, fileName } = this.options;
    if (stateDir === undefined || stateDir.trim().length === 0) {
      return null;
    }
    const name = fileName ?? DEFAULT_FILE_NAME;
    assertSafeFileName(name);
    return join(stateDir, name);
  }

  private async readRecordsFromDisk(target: string): Promise<readonly DrainMarkerRecord[]> {
    // The shared reader checks the size before reading, never follows a
    // symlink, never opens a non-regular file, and caps the bytes read if the
    // file grows. Cost is therefore bounded by STORE_FILE_MAX_BYTES rather than
    // by the file's size.
    const readOnly = this.options?.readOnly === true;
    const read = await readBoundedStoreBytes(target, STORE_FILE_MAX_BYTES);
    if (read.status === 'missing') {
      return [];
    }
    if (read.status !== 'ok') {
      const detail =
        read.status === 'too-large' ? `exceeds ${STORE_FILE_MAX_BYTES} bytes` : 'not a regular file';
      if (readOnly) {
        throw new StateFileUnreadableReadOnlyError(target, detail);
      }
      // There are no bounded bytes to quarantine for an oversized or
      // non-regular file; refuse it without copying or modifying it.
      throw new StateFileUnreadableError(target, null, detail, undefined, undefined, false);
    }
    const buffer = read.bytes;
    const inspection = inspectRecordListBytes(buffer, parseDrainMarkerStateRecord);
    if (inspection.status === 'unreadable') {
      return rejectUnreadableStateFile(target, inspection.detail, buffer, readOnly);
    }
    // The store holds at most one marker record and every reader of it returns
    // that one record; a list holding several (for example records for
    // different scopes) can never be represented, so it is unreadable (fail
    // closed) instead of silently returning only the last record.
    if (inspection.records.length > 1) {
      return rejectUnreadableStateFile(target, 'expects at most one record', buffer, readOnly);
    }
    return inspection.records;
  }
}
