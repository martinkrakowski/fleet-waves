/**
 * StopWhenRepositoryAdapter stores StopWhen rules as a JSON array in
 * `<stateDir>/stop-when.json`. Reads are bounded, never follow a symlink, and
 * refuse a corrupt or invalid file instead of treating it as empty. Writes are
 * serialized with the shared file lock and committed by an atomic temp-file,
 * fsync and rename.
 *
 * A rule carries exactly the seven required fields and the optional claim time,
 * so the window a claim holds cannot live in the record itself. The window is
 * remembered beside the rules in `<stateDir>/stop-when-claims.json`: one lease
 * per claimed rule, naming the rule, the moment the claim was taken and the
 * moment it ends and a unique token the holder must present to release it. A
 * rule whose claim carries no lease (a store written before leases existed) is
 * held for the longest window a claim may have, so a retry with a shorter
 * window never takes an active claim over.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import type {
  StopWhenRepositoryPort,
  StopWhenWriteResult,
} from '../../application/ports/out/StopWhenRepositoryPort.out-port.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { readPlainRecordWithOptionalKeys } from '../../domain/plain-record-reads.js';
import {
  DEFAULT_STOP_WHEN_CLAIM_TTL_MS,
  MAX_STOP_WHEN_CLAIM_TTL_MS,
  MAX_STOP_WHEN_RECORDS,
  readStopWhenRecord,
  readStoredStopWhenRecord,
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
const STOP_WHEN_CLAIMS_FILE = 'stop-when-claims.json';
const STOP_WHEN_MAX_BYTES = 1024 * 1024;

/**
 * One remembered claim: the rule it holds, the moment it was taken, the
 * moment it ends and the unique token of that claim. The lease names the same
 * claim time as the rule, so a lease left behind by an earlier claim never
 * covers a newer one. `token` is optional only for older on-disk leases.
 */
interface StopWhenClaimLease {
  readonly id: string;
  readonly claimedAtIso: string;
  readonly expiresAtIso: string;
  readonly token?: string;
}

const LEASE_KEYS = ['id', 'claimedAtIso', 'expiresAtIso'] as const;
const LEASE_OPTIONAL_KEYS = ['token'] as const;
const MAX_LEASE_ID_LENGTH = 128;
const CLAIM_TOKEN = /^[A-Za-z0-9._-]{1,128}$/;

function isClaimToken(value: unknown): value is string {
  return typeof value === 'string' && CLAIM_TOKEN.test(value);
}

/** A claim starts at a zoned time and lasts from one millisecond to the longest window. */
function isClaimWindow(nowIso: string, claimTtlMs: number): boolean {
  return (
    isZonedIsoDateTime(nowIso) &&
    Number.isSafeInteger(claimTtlMs) &&
    claimTtlMs >= 1 &&
    claimTtlMs <= MAX_STOP_WHEN_CLAIM_TTL_MS
  );
}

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
  const result = readStoredStopWhenRecord(raw);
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

/** A lease is exact: the rule it holds, its window and an optional valid token. */
function parseClaimLease(raw: unknown): StopWhenClaimLease | undefined {
  const exact = readPlainRecordWithOptionalKeys(raw, LEASE_KEYS, LEASE_OPTIONAL_KEYS);
  if (exact === null) {
    return undefined;
  }
  const { id, claimedAtIso, expiresAtIso } = exact;
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_LEASE_ID_LENGTH) {
    return undefined;
  }
  if (!isZonedIsoDateTime(claimedAtIso) || !isZonedIsoDateTime(expiresAtIso)) {
    return undefined;
  }
  // A lease holds for at least one millisecond: a window of zero or less would
  // let the next evaluator take an active claim over at once.
  if (Date.parse(expiresAtIso) <= Date.parse(claimedAtIso)) {
    return undefined;
  }
  if (Object.hasOwn(exact, 'token') && !isClaimToken(exact.token)) {
    return undefined;
  }
  return {
    id,
    claimedAtIso,
    expiresAtIso,
    ...(Object.hasOwn(exact, 'token') ? { token: exact.token as string } : {}),
  };
}

/** The lease of one rule, but only while it still covers the claim the rule carries. */
function leaseFor(
  leases: readonly StopWhenClaimLease[],
  record: StopWhenRecord,
): StopWhenClaimLease | undefined {
  const lease = leases.find((entry) => entry.id === record.id);
  if (lease === undefined || lease.claimedAtIso !== record.claimedAtIso) {
    return undefined;
  }
  return lease;
}

/**
 * True when the claim of `record` may be taken over at `nowMs`: a remembered
 * lease ends at its own expiry, and a claim whose window is unknown is held
 * for the longest window a claim may have, so a retry that asks for a shorter
 * window never takes an active claim over.
 *
 * An end that lies too far ahead does not hold either. Every write sets an end at
 * most one longest window after its own clock, so an end more than two longest
 * windows ahead was written by a clock that has since been set back. The second
 * window is the room for a clock that was set back a little: an active claim is
 * not taken over for that.
 */
function claimMayBeTakenOver(
  record: StopWhenRecord,
  lease: StopWhenClaimLease | undefined,
  nowMs: number,
): boolean {
  const claimedAtIso = record.claimedAtIso;
  if (claimedAtIso == null) {
    return true;
  }
  const endMs =
    lease !== undefined
      ? Date.parse(lease.expiresAtIso)
      : Date.parse(claimedAtIso) + MAX_STOP_WHEN_CLAIM_TTL_MS;
  return nowMs >= endMs || endMs - nowMs > 2 * MAX_STOP_WHEN_CLAIM_TTL_MS;
}

/** Orders leases by the plain character codes of their ids, independent of any locale. */
function compareLeaseIds(left: StopWhenClaimLease, right: StopWhenClaimLease): number {
  if (left.id < right.id) {
    return -1;
  }
  if (left.id > right.id) {
    return 1;
  }
  return 0;
}

/** The leases of the rules that still exist, in a stable order. */
function leasesOf(
  records: readonly StopWhenRecord[],
  leases: readonly StopWhenClaimLease[],
): readonly StopWhenClaimLease[] {
  const ids = new Set(records.map((record) => record.id));
  return leases
    .filter((lease) => ids.has(lease.id))
    .sort(compareLeaseIds);
}

/** True when two lease lists name the same claims with the same windows. */
function sameLeases(
  left: readonly StopWhenClaimLease[],
  right: readonly StopWhenClaimLease[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every(
    (lease, index) =>
      lease.id === right[index]?.id &&
      lease.claimedAtIso === right[index]?.claimedAtIso &&
      lease.expiresAtIso === right[index]?.expiresAtIso &&
      lease.token === right[index]?.token,
  );
}

function hasDuplicateIds(records: readonly StopWhenRecord[]): boolean {
  return hasDuplicateId(records, (record) => record.id);
}

function hasDuplicateLeaseIds(leases: readonly StopWhenClaimLease[]): boolean {
  return hasDuplicateId(leases, (lease) => lease.id);
}

/** True when two entries of a list share one id. */
function hasDuplicateId<T>(entries: readonly T[], idOf: (entry: T) => string): boolean {
  const ids = new Set<string>();
  for (const entry of entries) {
    const id = idOf(entry);
    if (ids.has(id)) {
      return true;
    }
    ids.add(id);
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
  private readonly claimsTarget: string;
  private readonly readOnly: boolean;

  constructor(options: StopWhenRepositoryAdapterOptions) {
    this.target = join(options.stateDir, STOP_WHEN_FILE);
    this.claimsTarget = join(options.stateDir, STOP_WHEN_CLAIMS_FILE);
    this.readOnly = options.readOnly === true;
  }

  async list(): Promise<readonly StopWhenRecord[]> {
    const records = await this.readRecordsFromDisk();
    // Fail closed on a corrupt claims sidecar as well as on corrupt rules.
    await this.readLeasesFromDisk();
    return records;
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
      const leases = await this.readLeasesFromDisk();
      const applied = applyAdd(records, valid);
      if (applied === null) {
        return { outcome: 'refused', reason: 'invalid-record' };
      }
      const nextRecords = applied.next ?? records;
      // A rule that the store dropped takes its lease with it.
      await this.writeLeases(leasesOf(nextRecords, leases), leases);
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
    if (!isClaimWindow(nowIso, claimTtlMs)) {
      return { outcome: 'refused', reason: 'invalid-record' };
    }
    const nowMs = Date.parse(nowIso);
    return this.transitionPending(id, (current, leases) => {
      // The claim is taken over only when the window it was given has passed,
      // never when the retry asks for a shorter one.
      if (!claimMayBeTakenOver(current, leaseFor(leases, current), nowMs)) {
        return { refusal: 'already-claimed' };
      }
      const expiresAtIso = new Date(nowMs + claimTtlMs).toISOString();
      const token = randomUUID();
      return {
        updated: { ...current, claimedAtIso: nowIso },
        leases: [
          ...leases.filter((lease) => lease.id !== id),
          { id, claimedAtIso: nowIso, expiresAtIso, token },
        ],
        claimToken: token,
      };
    });
  }

  async renewClaim(
    id: string,
    claimToken: string,
    nowIso: string,
    claimTtlMs: number = DEFAULT_STOP_WHEN_CLAIM_TTL_MS,
  ): Promise<StopWhenWriteResult> {
    if (this.readOnly) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    if (!isClaimToken(claimToken) || !isClaimWindow(nowIso, claimTtlMs)) {
      return { outcome: 'refused', reason: 'invalid-record' };
    }
    const nowMs = Date.parse(nowIso);
    return this.transitionPending(id, (current, leases) => {
      const lease = leaseFor(leases, current);
      if (lease?.token !== claimToken || nowMs >= Date.parse(lease.expiresAtIso)) {
        return { refusal: 'already-claimed' };
      }
      const proposedExpiresAtMs = nowMs + claimTtlMs;
      const expiresAtIso = new Date(
        Math.max(Date.parse(lease.expiresAtIso), proposedExpiresAtMs),
      ).toISOString();
      return {
        updated: current,
        leases: [
          ...leases.filter((entry) => entry.id !== id),
          { id, claimedAtIso: lease.claimedAtIso, expiresAtIso, token: claimToken },
        ],
        claimToken,
      };
    });
  }

  async releaseClaim(id: string, claimToken: string): Promise<StopWhenWriteResult> {
    if (this.readOnly) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    if (!isClaimToken(claimToken)) {
      return { outcome: 'refused', reason: 'invalid-record' };
    }
    return this.transitionPending(id, (current, leases) => {
      const lease = leaseFor(leases, current);
      if (lease?.token !== claimToken) {
        return { refusal: 'already-claimed' };
      }
      return {
        updated: withoutClaimKey(current),
        leases: leases.filter((lease) => lease.id !== id),
      };
    });
  }

  async markFired(id: string, firedAtIso: string): Promise<StopWhenWriteResult> {
    if (this.readOnly) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    if (!isZonedIsoDateTime(firedAtIso)) {
      return { outcome: 'refused', reason: 'invalid-record' };
    }
    return this.transitionPending(id, (current, leases) => ({
      updated: withoutClaimKey({ ...current, state: 'fired', firedAtIso }),
      leases: leases.filter((lease) => lease.id !== id),
    }));
  }

  async cancel(id: string, nowIso?: string): Promise<StopWhenWriteResult> {
    if (this.readOnly) {
      return { outcome: 'refused', reason: 'read-only' };
    }
    if (nowIso !== undefined && !isZonedIsoDateTime(nowIso)) {
      return { outcome: 'refused', reason: 'invalid-record' };
    }
    return this.transitionPending(id, (current, leases) => {
      if (current.claimedAtIso != null) {
        if (
          nowIso === undefined ||
          !claimMayBeTakenOver(current, leaseFor(leases, current), Date.parse(nowIso))
        ) {
          return { refusal: 'already-claimed' };
        }
      }
      return {
        updated: withoutClaimKey({ ...current, state: 'cancelled' }),
        leases: leases.filter((lease) => lease.id !== id),
      };
    });
  }

  /**
   * The one locked pending-record transition all writes share: an unknown id is
   * `not-found`, a record that already fired or was cancelled is
   * `already-terminal`, a refused transition writes nothing, and any saved
   * record and its remembered claim window are committed under the lock.
   */
  private async transitionPending(
    id: string,
    next: (
      current: StopWhenRecord,
      leases: readonly StopWhenClaimLease[],
    ) =>
      | {
          readonly updated: StopWhenRecord;
          readonly leases?: readonly StopWhenClaimLease[];
          readonly claimToken?: string;
        }
      | { readonly refusal: 'already-claimed' },
  ): Promise<StopWhenWriteResult> {
    return this.withWriteLock(async () => {
      const records = await this.readRecordsFromDisk();
      const leases = await this.readLeasesFromDisk();
      const index = records.findIndex((record) => record.id === id);
      if (index < 0) {
        return { outcome: 'refused', reason: 'not-found' };
      }
      const current = records[index];
      if (current.state !== 'pending') {
        return { outcome: 'refused', reason: 'already-terminal' };
      }
      const applied = next(current, leases);
      if ('refusal' in applied) {
        return { outcome: 'refused', reason: applied.refusal };
      }
      const nextRecords = records.map((record, position) =>
        position === index ? applied.updated : record,
      );
      // The leases are written first: a lease without its rule is inert, while a
      // rule whose claim was never remembered would hold the claim for the
      // longest window instead of the one it was given.
      await this.writeLeases(leasesOf(nextRecords, applied.leases ?? leases), leases);
      await writeJsonAtomically(this.target, nextRecords);
      return {
        outcome: 'saved',
        record: applied.updated,
        ...(applied.claimToken !== undefined ? { claimToken: applied.claimToken } : {}),
      };
    });
  }

  private async withWriteLock(fn: () => Promise<StopWhenWriteResult>): Promise<StopWhenWriteResult> {
    return withFileLock(`${this.target}.lock`, fn);
  }

  /** Write the remembered claim windows when they changed; a store without claims keeps no file. */
  private async writeLeases(
    next: readonly StopWhenClaimLease[],
    current: readonly StopWhenClaimLease[],
  ): Promise<void> {
    if (sameLeases(next, current)) {
      return;
    }
    await writeJsonAtomically(this.claimsTarget, next);
  }

  private async readRecordsFromDisk(): Promise<readonly StopWhenRecord[]> {
    let recordsSeen = 0;
    let limitExceeded = false;
    return this.readBoundedList(
      this.target,
      (raw) => {
        recordsSeen += 1;
        if (recordsSeen > MAX_STOP_WHEN_RECORDS) {
          limitExceeded = true;
          return undefined;
        }
        return parseRecord(raw);
      },
      {
        detail: (detail) => (limitExceeded ? 'too many StopWhen records' : detail),
        findListError: (records) =>
          hasDuplicateIds(records) ? 'duplicate StopWhen id' : undefined,
      },
    );
  }

  private async readLeasesFromDisk(): Promise<readonly StopWhenClaimLease[]> {
    return this.readBoundedList(this.claimsTarget, parseClaimLease, {
      findListError: (leases) =>
        hasDuplicateLeaseIds(leases) ? 'duplicate StopWhen claim id' : undefined,
    });
  }

  /**
   * Read one bounded JSON record list: a missing file is empty, and a corrupt
   * or unreadable file is refused instead of treated as empty.
   */
  private async readBoundedList<T>(
    target: string,
    parse: (raw: unknown) => T | undefined,
    options?: {
      readonly detail?: (inspectionDetail: string) => string;
      readonly findListError?: (records: readonly T[]) => string | undefined;
    },
  ): Promise<readonly T[]> {
    let read: BoundedStoreReadResult;
    try {
      read = await readBoundedStoreBytes(target, STOP_WHEN_MAX_BYTES);
    } catch (error: unknown) {
      const code = errorCode(error);
      const detailText = code === undefined ? 'read failed' : `read failed (${code})`;
      if (this.readOnly) {
        throw new StateFileUnreadableReadOnlyError(target, detailText);
      }
      throw new StateFileUnreadableError(target, null, detailText, error, undefined, false);
    }
    if (read.status === 'missing') {
      return [];
    }
    if (read.status !== 'ok') {
      const detailText =
        read.status === 'too-large'
          ? `exceeds ${STOP_WHEN_MAX_BYTES} bytes`
          : 'not a regular file';
      if (this.readOnly) {
        throw new StateFileUnreadableReadOnlyError(target, detailText);
      }
      throw new StateFileUnreadableError(target, null, detailText, undefined, undefined, false);
    }
    const buffer = read.bytes;
    const inspection = inspectRecordListBytes(buffer, parse);
    if (inspection.status === 'unreadable') {
      const detailText = options?.detail?.(inspection.detail) ?? inspection.detail;
      return rejectUnreadableStateFile(target, detailText, buffer, this.readOnly);
    }
    const listError = options?.findListError?.(inspection.records);
    if (listError !== undefined) {
      return rejectUnreadableStateFile(target, listError, buffer, this.readOnly);
    }
    return inspection.records;
  }
}
