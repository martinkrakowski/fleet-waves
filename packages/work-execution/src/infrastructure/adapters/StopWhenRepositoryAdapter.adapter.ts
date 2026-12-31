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
  DEFAULT_STOP_WHEN_CLAIM_TTL_MS,
  MAX_STOP_WHEN_CLAIM_TTL_MS,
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

/** A copy with the optional claim keys absent, keeping the v1 stored format. */
function withoutClaimKey(record: StopWhenRecord): StopWhenRecord {
  return {
    version: record.version,
    id: record.id,
    target: record.target,
    condition: record.condition,
    state: record.state,
    createdAtIso: record.createdAtIso,
    firedAtIso: record.firedAtIso,
  };
}

/** A record without a live claim is stored without any claim key. */
function withoutNullClaim(record: StopWhenRecord): StopWhenRecord {
  return typeof record.claimedAtIso === 'string' ? record : withoutClaimKey(record);
}

/** Hide the internal claim expiry from values returned to callers. */
function publicRecord(record: StopWhenRecord): StopWhenRecord {
  if (record.claimExpiresAtIso === undefined) {
    return record;
  }
  return {
    version: record.version,
    id: record.id,
    target: record.target,
    condition: record.condition,
    state: record.state,
    createdAtIso: record.createdAtIso,
    firedAtIso: record.firedAtIso,
    ...(record.claimedAtIso !== undefined ? { claimedAtIso: record.claimedAtIso } : {}),
  };
}

/** Milliseconds a claim holds: its stored expiry, or the fallback TTL for legacy records. */
function claimHoldMs(record: StopWhenRecord, fallbackTtlMs: number): number {
  if (record.claimExpiresAtIso !== undefined && record.claimedAtIso != null) {
    return Math.max(0, Date.parse(record.claimExpiresAtIso) - Date.parse(record.claimedAtIso));
  }
  return fallbackTtlMs;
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
    const records = await this.readRecordsFromDisk();
    return records.map(publicRecord);
  }

  async add(record: StopWhenRecord): Promise<StopWhenWriteResult> {
    if (this.readOnly) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    const parsed = readStopWhenRecord(record);
    if (!parsed.ok) {
      return { outcome: 'refused', reason: 'invalid-record' };
    }
    const valid = withoutNullClaim(parsed.record);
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

  async claim(
    id: string,
    nowIso: string,
    claimTtlMs: number = DEFAULT_STOP_WHEN_CLAIM_TTL_MS,
  ): Promise<StopWhenWriteResult> {
    if (this.readOnly) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    if (
      !isZonedIsoDateTime(nowIso) ||
      !Number.isSafeInteger(claimTtlMs) ||
      claimTtlMs < 1 ||
      claimTtlMs > MAX_STOP_WHEN_CLAIM_TTL_MS
    ) {
      return { outcome: 'refused', reason: 'invalid-record' };
    }
    return this.transitionPending(id, (current) => {
      const claimedAtIso = current.claimedAtIso;
      if (claimedAtIso != null) {
        const holdMs = claimHoldMs(current, claimTtlMs);
        if (Date.parse(nowIso) - Date.parse(claimedAtIso) < holdMs) {
          return { refusal: 'already-claimed' };
        }
      }
      const claimExpiresAtIso = new Date(Date.parse(nowIso) + claimTtlMs).toISOString();
      return { updated: { ...current, claimedAtIso: nowIso, claimExpiresAtIso } };
    });
  }

  async releaseClaim(id: string, claimedAtIso: string): Promise<StopWhenWriteResult> {
    if (this.readOnly) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    return this.transitionPending(id, (current) => {
      if (current.claimedAtIso !== claimedAtIso) {
        return { refusal: 'already-claimed' };
      }
      return { updated: withoutClaimKey(current) };
    });
  }

  async markFired(id: string, firedAtIso: string): Promise<StopWhenWriteResult> {
    if (this.readOnly) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    if (!isZonedIsoDateTime(firedAtIso)) {
      return { outcome: 'refused', reason: 'invalid-record' };
    }
    return this.transitionPending(id, (current) => ({
      updated: withoutClaimKey({ ...current, state: 'fired', firedAtIso }),
    }));
  }

  async cancel(id: string, nowIso?: string): Promise<StopWhenWriteResult> {
    if (this.readOnly) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    if (nowIso !== undefined && !isZonedIsoDateTime(nowIso)) {
      return { outcome: 'refused', reason: 'invalid-record' };
    }
    return this.transitionPending(id, (current) => {
      const claimedAtIso = current.claimedAtIso;
      if (claimedAtIso != null) {
        const holdMs = Math.max(
          DEFAULT_STOP_WHEN_CLAIM_TTL_MS,
          claimHoldMs(current, DEFAULT_STOP_WHEN_CLAIM_TTL_MS),
        );
        if (
          nowIso === undefined ||
          Date.parse(nowIso) - Date.parse(claimedAtIso) < holdMs
        ) {
          return { refusal: 'already-claimed' };
        }
      }
      return { updated: withoutClaimKey({ ...current, state: 'cancelled' }) };
    });
  }

  /**
   * The one locked pending-record transition all writes share: an unknown id is
   * `not-found`, a record that already fired or was cancelled is
   * `already-terminal`, a refused transition writes nothing, and any saved
   * record is committed under the lock.
   */
  private async transitionPending(
    id: string,
    next: (current: StopWhenRecord) =>
      | { readonly updated: StopWhenRecord }
      | { readonly refusal: 'already-claimed' },
  ): Promise<StopWhenWriteResult> {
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
      const applied = next(current);
      if ('refusal' in applied) {
        return { outcome: 'refused', reason: applied.refusal };
      }
      const nextRecords = records.map((record, position) =>
        position === index ? applied.updated : record,
      );
      await writeJsonAtomically(this.target, nextRecords);
      return { outcome: 'saved', record: publicRecord(applied.updated) };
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
