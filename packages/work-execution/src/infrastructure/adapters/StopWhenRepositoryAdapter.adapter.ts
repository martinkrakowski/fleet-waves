/**
 * StopWhenRepositoryAdapter stores StopWhen rules as a JSON array in
 * `<stateDir>/stop-when.json`. Reads are bounded, never follow a symlink, and
 * refuse a corrupt or invalid file instead of treating it as empty. Writes are
 * serialized with the shared file lock and committed by an atomic temp-file,
 * fsync and rename.
 */

import { join } from 'node:path';

import type {
  StopWhenRepositoryPort,
  StopWhenWriteResult,
} from '../../application/ports/out/StopWhenRepositoryPort.out-port.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import {
  MAX_STOP_WHEN_RECORDS,
  readStopWhenRecord,
  type StopWhenCondition,
  type StopWhenRecord,
  type StopWhenTarget,
} from '../../domain/stop-when-records.js';
import {
  StateFileUnreadableError,
  StateFileUnreadableReadOnlyError,
  inspectRecordListBytes,
  readBoundedStoreBytes,
  rejectUnreadableStateFile,
  withFileLock,
  writeJsonAtomically,
  type BoundedStoreReadResult,
} from './file-store.js';

const STOP_WHEN_FILE = 'stop-when.json';
const STOP_WHEN_MAX_BYTES = 1024 * 1024;

export interface StopWhenRepositoryAdapterOptions {
  readonly stateDir: string;
  readonly readOnly?: boolean;
}

function sameTarget(left: StopWhenTarget, right: StopWhenTarget): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  return left.kind === 'driver' || (right.kind === 'run' && left.runId === right.runId);
}

function sameCondition(left: StopWhenCondition, right: StopWhenCondition): boolean {
  return (
    left.kind === right.kind &&
    left.repository.owner === right.repository.owner &&
    left.repository.repo === right.repository.repo &&
    left.pullRequest === right.pullRequest
  );
}

function parseRecord(raw: unknown): StopWhenRecord | undefined {
  const result = readStopWhenRecord(raw);
  return result.ok ? result.record : undefined;
}

function hasDuplicateIds(records: readonly StopWhenRecord[]): boolean {
  const ids = new Set<string>();
  for (const record of records) {
    if (ids.has(record.id)) {
      return true;
    }
    ids.add(record.id);
  }
  return false;
}

/** The index of the finished record with the oldest createdAtIso, or -1 when none is finished. */
function oldestFinishedIndex(records: readonly StopWhenRecord[]): number {
  let oldestIndex = -1;
  let oldestMs = Number.POSITIVE_INFINITY;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.state === 'pending') {
      continue;
    }
    const createdAtMs = Date.parse(record.createdAtIso);
    if (createdAtMs < oldestMs) {
      oldestMs = createdAtMs;
      oldestIndex = index;
    }
  }
  return oldestIndex;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function applyAdd(
  records: readonly StopWhenRecord[],
  valid: StopWhenRecord,
): { readonly result: StopWhenWriteResult; readonly next?: readonly StopWhenRecord[] } | null {
  const existing = records.find((record) => record.id === valid.id);
  if (existing !== undefined) {
    if (sameTarget(existing.target, valid.target) && sameCondition(existing.condition, valid.condition)) {
      return { result: { outcome: 'duplicate', record: existing } };
    }
    return { result: { outcome: 'refused', reason: 'id-conflict' } };
  }
  if (valid.state !== 'pending') {
    return { result: { outcome: 'refused', reason: 'invalid-record' } };
  }
  if (records.length >= MAX_STOP_WHEN_RECORDS) {
    const dropIndex = oldestFinishedIndex(records);
    if (dropIndex < 0) {
      return { result: { outcome: 'refused', reason: 'store-full' } };
    }
    const kept = records.filter((_record, index) => index !== dropIndex);
    return { result: { outcome: 'saved', record: valid }, next: [...kept, valid] };
  }
  return { result: { outcome: 'saved', record: valid }, next: [...records, valid] };
}

export class StopWhenRepositoryAdapter implements StopWhenRepositoryPort {
  private readonly target: string;
  private readonly readOnly: boolean;

  constructor(options: StopWhenRepositoryAdapterOptions) {
    this.target = join(options.stateDir, STOP_WHEN_FILE);
    this.readOnly = options.readOnly === true;
  }

  async list(): Promise<readonly StopWhenRecord[]> {
    return this.readRecordsFromDisk();
  }

  async add(record: StopWhenRecord): Promise<StopWhenWriteResult> {
    if (this.readOnly) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    const parsed = readStopWhenRecord(record);
    if (!parsed.ok) {
      return { outcome: 'refused', reason: 'invalid-record' };
    }
    const valid = parsed.record;
    return this.withWriteLock(async () => {
      const records = await this.readRecordsFromDisk();
      const applied = applyAdd(records, valid);
      if (applied === null) {
        return { outcome: 'refused', reason: 'invalid-record' };
      }
      if (applied.next !== undefined) {
        await writeJsonAtomically(this.target, applied.next);
      }
      return applied.result;
    });
  }

  async markFired(id: string, firedAtIso: string): Promise<StopWhenWriteResult> {
    if (this.readOnly) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    if (!isZonedIsoDateTime(firedAtIso)) {
      return { outcome: 'refused', reason: 'invalid-record' };
    }
    return this.withWriteLock(async () => {
      const records = await this.readRecordsFromDisk();
      const index = records.findIndex((record) => record.id === id);
      if (index < 0) {
        return { outcome: 'refused', reason: 'not-found' };
      }
      const current = records[index];
      if (current.state !== 'pending') {
        return { outcome: 'refused', reason: 'already-terminal' };
      }
      const updated: StopWhenRecord = { ...current, state: 'fired', firedAtIso };
      const next = records.map((record, position) => (position === index ? updated : record));
      await writeJsonAtomically(this.target, next);
      return { outcome: 'saved', record: updated };
    });
  }

  async cancel(id: string): Promise<StopWhenWriteResult> {
    if (this.readOnly) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    return this.withWriteLock(async () => {
      const records = await this.readRecordsFromDisk();
      const index = records.findIndex((record) => record.id === id);
      if (index < 0) {
        return { outcome: 'refused', reason: 'not-found' };
      }
      const current = records[index];
      if (current.state !== 'pending') {
        return { outcome: 'refused', reason: 'already-terminal' };
      }
      const updated: StopWhenRecord = { ...current, state: 'cancelled' };
      const next = records.map((record, position) => (position === index ? updated : record));
      await writeJsonAtomically(this.target, next);
      return { outcome: 'saved', record: updated };
    });
  }

  private async withWriteLock(fn: () => Promise<StopWhenWriteResult>): Promise<StopWhenWriteResult> {
    return withFileLock(`${this.target}.lock`, fn);
  }

  private async readRecordsFromDisk(): Promise<readonly StopWhenRecord[]> {
    let read: BoundedStoreReadResult;
    try {
      read = await readBoundedStoreBytes(this.target, STOP_WHEN_MAX_BYTES);
    } catch (error: unknown) {
      const code = errorCode(error);
      const detail = code === undefined ? 'read failed' : `read failed (${code})`;
      if (this.readOnly) {
        throw new StateFileUnreadableReadOnlyError(this.target, detail);
      }
      throw new StateFileUnreadableError(this.target, null, detail, error, undefined, false);
    }
    if (read.status === 'missing') {
      return [];
    }
    if (read.status !== 'ok') {
      const detail =
        read.status === 'too-large'
          ? `exceeds ${STOP_WHEN_MAX_BYTES} bytes`
          : 'not a regular file';
      if (this.readOnly) {
        throw new StateFileUnreadableReadOnlyError(this.target, detail);
      }
      throw new StateFileUnreadableError(this.target, null, detail, undefined, undefined, false);
    }
    const buffer = read.bytes;
    let recordsSeen = 0;
    let limitExceeded = false;
    const inspection = inspectRecordListBytes(buffer, (raw) => {
      recordsSeen += 1;
      if (recordsSeen > MAX_STOP_WHEN_RECORDS) {
        limitExceeded = true;
        return undefined;
      }
      return parseRecord(raw);
    });
    if (inspection.status === 'unreadable') {
      const detail = limitExceeded ? 'too many StopWhen records' : inspection.detail;
      return rejectUnreadableStateFile(this.target, detail, buffer, this.readOnly);
    }
    if (hasDuplicateIds(inspection.records)) {
      return rejectUnreadableStateFile(this.target, 'duplicate StopWhen id', buffer, this.readOnly);
    }
    return inspection.records;
  }
}
