// @generated adapter scaffold — refined for lane K7-1.
/**
 * ConductorHaltAdapter implements ConductorHaltPort over the conductor's halt
 * marker of a state directory (plan §3.7, owner decision K7-D2): one record
 * in `<stateDir>/conductor-halt.json`, optionally in memory only, written
 * under the shared exclusive lock with an atomic rename, the exact bytes
 * quarantined when the file is unreadable. It never shares another store's
 * file.
 *
 * An unreadable marker is a halt; halting never fails on a bad file; lifting
 * does. Setting `halted: true` quarantines the unreadable bytes and replaces
 * the file; setting `halted: false` refuses until a readable marker exists.
 * The file joins `fleet-v2 state check` and `state restore`.
 */

import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import {
  CONDUCTOR_HALT_RECORD_VERSION,
  isZonedIsoDateTime,
  readConductorHaltRecord,
  type ConductorHaltRecord,
  type ConductorHaltState,
} from '../../domain/conductor-halt.js';
import type {
  ConductorHaltCompareAndLiftPort,
  ConductorHaltLiftIfResult,
} from '../../application/ports/out/ConductorHaltCompareAndLiftPort.out-port.js';
import type {
  ConductorHaltPort,
  ConductorHaltSetResult,
} from '../../application/ports/out/ConductorHaltPort.out-port.js';
import {
  StateFileUnreadableError,
  StateFileUnreadableReadOnlyError,
  assertStoreWritable,
  inspectRecordListBytes,
  rejectUnreadableStateFile,
  withFileLock,
  writeJsonAtomically,
} from './file-store.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';

export interface ConductorHaltAdapterOptions {
  /** When set, the halt marker persists here and reloads on first use. */
  readonly stateDir?: string;
  readonly fileName?: string;
  /** Read-only mode: an unreadable marker reads as `unreadable` without quarantining or writing. */
  readonly readOnly?: boolean;
}

const DEFAULT_FILE_NAME = 'conductor-halt.json';
/** The other work-execution stores own their own files; never those. */
const OTHER_STORE_FILE_NAMES = [
  'cutover-shadow-attestations.json',
  'work-orders.json',
  'attempts.json',
  'journal.json',
  'reservations.json',
  'run-journal.json',
  'lane-runs.json',
  'conductor-driver-lease.json',
  'killall-halt.json',
  'killall-train-pause.json',
];
/** A configured file name may not escape the state directory it belongs to. */
const SAFE_FILE_NAME = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * The reader's record parser, shared with `fleet-v2 state check`. Never throws:
 * any malformed entry is `undefined`, which makes the file unreadable so the
 * exact bytes are quarantined instead of silently dropped.
 */
export function parseConductorHaltStateRecord(raw: unknown): ConductorHaltRecord | undefined {
  try {
    const result = readConductorHaltRecord(raw);
    if (!result.ok) {
      return undefined;
    }
    return result.record;
  } catch {
    return undefined;
  }
}

/** The current marker of a list: the last record; an empty list is none. */
function currentRecordOf(records: readonly ConductorHaltRecord[]): ConductorHaltRecord | null {
  if (records.length === 0) {
    return null;
  }
  return records[records.length - 1];
}

/** The stored record's state: a halted record is a halt, any other is clear. */
function stateOfRecord(record: ConductorHaltRecord | null): ConductorHaltState {
  if (record === null) {
    return { state: 'clear', record: null };
  }
  return record.halted ? { state: 'halted', record } : { state: 'clear', record };
}

export class ConductorHaltAdapter implements ConductorHaltPort, ConductorHaltCompareAndLiftPort {
  private inMemoryRecord: ConductorHaltRecord | null = null;

  constructor(private readonly options: ConductorHaltAdapterOptions = {}) {
    const { fileName } = options;
    if (fileName !== undefined) {
      if (OTHER_STORE_FILE_NAMES.includes(fileName)) {
        throw new Error('ConductorHaltAdapter refuses a fileName that collides with another store');
      }
      if (!SAFE_FILE_NAME.test(fileName) || fileName === '.' || fileName === '..') {
        throw new Error('ConductorHaltAdapter refuses unsafe state file name');
      }
    }
  }

  async read(): Promise<ConductorHaltState> {
    const target = this.statePath;
    if (target === null) {
      return stateOfRecord(this.inMemoryRecord);
    }
    try {
      return stateOfRecord(currentRecordOf(await this.readRecordsFromDisk(target)));
    } catch (error: unknown) {
      if (
        error instanceof StateFileUnreadableError ||
        error instanceof StateFileUnreadableReadOnlyError
      ) {
        return { state: 'unreadable' };
      }
      throw error;
    }
  }

  async set(request: { readonly halted: boolean; readonly nowIso: string }): Promise<ConductorHaltSetResult> {
    assertStoreWritable(this.options?.readOnly === true, 'ConductorHaltAdapter');
    // F96: snapshot and validate every field before any state is read or
    // written, so a malformed input never touches memory or disk and never
    // echoes a caller string.
    let snapshot: Record<string, unknown> | null;
    try {
      snapshot = snapshotPlainDataRecord(request);
    } catch {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    if (
      snapshot === null ||
      Object.keys(snapshot).length !== 2 ||
      !Object.hasOwn(snapshot, 'halted') ||
      !Object.hasOwn(snapshot, 'nowIso') ||
      typeof snapshot.halted !== 'boolean' ||
      typeof snapshot.nowIso !== 'string' ||
      snapshot.nowIso.length > 64 ||
      !isZonedIsoDateTime(snapshot.nowIso)
    ) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const valid = { halted: snapshot.halted, nowIso: snapshot.nowIso };
    const target = this.statePath;
    if (target === null) {
      return this.mutateInMemory(valid);
    }
    return this.mutateOnDisk(target, valid);
  }

  /** Memory mode: one field; nothing stored and `halted: false` still writes the record. */
  private mutateInMemory(request: { readonly halted: boolean; readonly nowIso: string }): ConductorHaltSetResult {
    const current = this.inMemoryRecord;
    if (current !== null && current.halted === request.halted) {
      return { outcome: 'unchanged', record: current };
    }
    const record = recordFor(request, current);
    this.inMemoryRecord = record;
    return { outcome: 'changed', record };
  }

  /**
   * File mode: under the store's lock. An unreadable file is quarantined by
   * the read; halting over it writes anyway, lifting refuses it.
   */
  private async mutateOnDisk(
    target: string,
    request: { readonly halted: boolean; readonly nowIso: string },
  ): Promise<ConductorHaltSetResult> {
    return withFileLock(`${target}.lock`, async () => {
      let current: ConductorHaltRecord | null;
      try {
        current = currentRecordOf(await this.readRecordsFromDisk(target));
      } catch (error: unknown) {
        if (!(error instanceof StateFileUnreadableError)) {
          throw error;
        }
        if (!request.halted) {
          return { outcome: 'refused', reason: 'marker-unreadable' };
        }
        current = null;
      }
      if (current !== null && current.halted === request.halted) {
        return { outcome: 'unchanged', record: current };
      }
      const record = recordFor(request, current);
      await writeJsonAtomically(target, [record]);
      return { outcome: 'changed', record };
    });
  }

  /** Compare-and-lift: lifts the halt only while its stamp is the caller's; one critical section with `set`. */
  async liftIfChangedAt(request: {
    readonly expectedChangedAtIso: string;
    readonly nowIso: string;
  }): Promise<ConductorHaltLiftIfResult> {
    assertStoreWritable(this.options?.readOnly === true, 'ConductorHaltAdapter');
    let snapshot: Record<string, unknown> | null;
    try {
      snapshot = snapshotPlainDataRecord(request);
    } catch {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    if (
      snapshot === null ||
      Object.keys(snapshot).length !== 2 ||
      !Object.hasOwn(snapshot, 'expectedChangedAtIso') ||
      !Object.hasOwn(snapshot, 'nowIso') ||
      typeof snapshot.expectedChangedAtIso !== 'string' ||
      typeof snapshot.nowIso !== 'string' ||
      snapshot.expectedChangedAtIso.length > 64 ||
      snapshot.nowIso.length > 64 ||
      !isZonedIsoDateTime(snapshot.expectedChangedAtIso) ||
      !isZonedIsoDateTime(snapshot.nowIso)
    ) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const expectedMs = Date.parse(snapshot.expectedChangedAtIso);
    const valid = { halted: false, nowIso: snapshot.nowIso };
    const target = this.statePath;
    if (target === null) {
      return this.compareAndLift(this.inMemoryRecord, expectedMs, valid, (record) => {
        this.inMemoryRecord = record;
      });
    }
    return withFileLock(`${target}.lock`, async () => {
      let current: ConductorHaltRecord | null;
      try {
        current = currentRecordOf(await this.readRecordsFromDisk(target));
      } catch (error: unknown) {
        if (error instanceof StateFileUnreadableError) {
          return { outcome: 'refused', reason: 'marker-unreadable' } as const;
        }
        throw error;
      }
      const decided = this.compareAndLift(current, expectedMs, valid, () => {});
      if (decided.outcome === 'lifted') {
        await writeJsonAtomically(target, [decided.record]);
      }
      return decided;
    });
  }

  /** Pure decision shared by both modes; `store` runs only for a lift (memory mode). */
  private compareAndLift(
    current: ConductorHaltRecord | null,
    expectedMs: number,
    request: { readonly halted: boolean; readonly nowIso: string },
    store: (record: ConductorHaltRecord) => void,
  ): ConductorHaltLiftIfResult {
    if (current === null || !current.halted) {
      return { outcome: 'already-clear' };
    }
    if (Date.parse(current.changedAtIso) !== expectedMs) {
      return { outcome: 'halt-not-ours', record: current };
    }
    const record = recordFor(request, current);
    store(record);
    return { outcome: 'lifted', record };
  }

  private get statePath(): string | null {
    const { stateDir, fileName } = this.options;
    if (stateDir === undefined || stateDir.trim().length === 0) {
      return null;
    }
    const name = fileName ?? DEFAULT_FILE_NAME;
    if (OTHER_STORE_FILE_NAMES.includes(name)) {
      throw new Error('ConductorHaltAdapter refuses a fileName that collides with another store');
    }
    if (!SAFE_FILE_NAME.test(name) || name === '.' || name === '..') {
      throw new Error('ConductorHaltAdapter refuses unsafe state file name');
    }
    return join(stateDir, name);
  }

  private async readRecordsFromDisk(target: string): Promise<readonly ConductorHaltRecord[]> {
    let buffer: Buffer;
    try {
      if (this.options?.readOnly === true) {
        // A symlink (dangling or not) or a non-regular file is unreadable, never absent.
        const info = await fs.lstat(target);
        if (!info.isFile()) throw new StateFileUnreadableReadOnlyError(target, 'not a regular file');
      }
      buffer = await fs.readFile(target);
    } catch (error: unknown) {
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: string }).code === 'ENOENT'
      ) {
        return [];
      }
      throw error;
    }
    const inspection = inspectRecordListBytes(buffer, parseConductorHaltStateRecord);
    if (inspection.status === 'unreadable') {
      return rejectUnreadableStateFile(target, inspection.detail, buffer, this.options?.readOnly === true);
    }
    return inspection.records;
  }
}

/**
 * The stored record normalises the request's zoned time with `toISOString`, and its stamp is strictly later
 * than the record it replaces (max of now and the previous stamp + 1 ms), so two writes never share a stamp
 * and a stamp identifies one change.
 */
function recordFor(
  request: { readonly halted: boolean; readonly nowIso: string },
  previous: ConductorHaltRecord | null,
): ConductorHaltRecord {
  const requested = Date.parse(request.nowIso);
  const floor = previous === null ? Number.NEGATIVE_INFINITY : Date.parse(previous.changedAtIso) + 1;
  return {
    version: CONDUCTOR_HALT_RECORD_VERSION,
    halted: request.halted,
    changedAtIso: new Date(Math.max(requested, floor)).toISOString(),
  };
}
