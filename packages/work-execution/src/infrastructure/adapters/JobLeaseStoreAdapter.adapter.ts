// @generated adapter stub — edit freely
/**
 * JobLeaseStoreAdapter implements JobLeaseStorePort: one lease row per job id in
 * the single table `<stateDir>/job-leases.json`, locked at
 * `<stateDir>/job-leases.json.lock`. Every mutation reads and decides under the
 * table lock, appends the intent journal entry, writes the table atomically and
 * only then appends the result entry, so the journal stays the single source of
 * truth and a refused call writes nothing at all. A released row is never
 * deleted and keeps its epoch, so a replay stays refusable, and a malformed
 * table file is never treated as empty and never rewritten.
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { types } from 'node:util';
import * as path from 'node:path';

import { MAX_JOB_ID_LENGTH, MAX_LEASE_ID_LENGTH, MAX_TTL_MS } from '@fleet/hostd-protocol';
import { snapshotPlainData } from '@fleet/shared';

import type {
  JobLeaseGrantRequest,
  JobLeaseMutationResult,
  JobLeaseReadResult,
  JobLeaseRecord,
  JobLeaseRefusalReason,
  JobLeaseReleaseRequest,
  JobLeaseRenewRequest,
  JobLeaseResultKind,
  JobLeaseStorePort,
  JobLeaseSubject,
} from '../../application/ports/out/JobLeaseStorePort.out-port.js';
import type { ExecutionJournalPort } from '../../application/ports/out/ExecutionJournalPort.out-port.js';
import type { ActionJournalEntryRecord } from '../../domain/execution-records.js';
import {
  FileLockTimeoutError,
  readBoundedStoreBytes,
  withFileLock,
  writeJsonAtomically,
} from './file-store.js';

export interface JobLeaseStoreAdapterOptions {
  /** Directory holding `job-leases.json`. */
  readonly stateDir: string;
  /** The journal is the single source of truth for lease intent and result. */
  readonly journal: ExecutionJournalPort;
  /** Injected clock; defaults to `Date.now`. */
  readonly nowMs?: () => number;
  /** Maximum wait for the table lock, clamped to 1..120000. */
  readonly lockTimeoutMs?: number;
  /** Maximum number of rows, clamped to at most 10000. */
  readonly maxLeases?: number;
}

const SCHEMA_VERSION = 1;
const MAX_TABLE_BYTES = 4 * 1024 * 1024;
const MAX_LEASES_CAP = 10_000;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const MAX_LOCK_TIMEOUT_MS = 120_000;
const SUBJECT_STRING_MAX = 256;

const ID_PATTERN = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,${MAX_JOB_ID_LENGTH - 1}}$`);
const LEASE_ID_PATTERN = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,${MAX_LEASE_ID_LENGTH - 1}}$`);

const ROW_KEYS = [
  'jobId',
  'leaseId',
  'epoch',
  'runnerId',
  'grantedAtMs',
  'expiresAtMs',
  'renewals',
  'state',
  'result',
  'subject',
] as const;

const SUBJECT_KEYS = ['attemptId', 'workOrderId', 'baseCommit'] as const;

const GRANT_KEYS = ['jobId', 'runnerId', 'ttlMs', 'subject'] as const;
const RENEW_KEYS = ['jobId', 'leaseId', 'epoch', 'runnerId', 'ttlMs'] as const;
const RELEASE_KEYS = ['jobId', 'leaseId', 'epoch', 'runnerId', 'result'] as const;

const RESULT_KINDS: readonly JobLeaseResultKind[] = ['succeeded', 'failed', 'cancelled'];

type TableLoad =
  | { readonly outcome: 'ok'; readonly rows: readonly JobLeaseRecord[] }
  | { readonly outcome: 'refused'; readonly reason: 'store-unreadable' | 'store-unknown-version' };

type LeaseOp = 'grant' | 'renew' | 'release';

interface Refusal {
  readonly outcome: 'refused';
  readonly reason: JobLeaseRefusalReason;
}

function refused(reason: JobLeaseRefusalReason): Refusal {
  return { outcome: 'refused', reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownStringKeys(record: Record<string, unknown>): string[] {
  return Reflect.ownKeys(record).filter((key): key is string => typeof key === 'string');
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = ownStringKeys(record);
  if (own.length !== keys.length) return false;
  const expected = new Set(keys);
  for (const key of own) {
    if (!expected.has(key)) return false;
  }
  return true;
}

function isIdString(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function isSubject(value: unknown): value is JobLeaseSubject {
  if (!isRecord(value) || !hasExactKeys(value, SUBJECT_KEYS)) return false;
  return SUBJECT_KEYS.every(
    (key) =>
      typeof value[key] === 'string' &&
      (value[key] as string).length >= 1 &&
      (value[key] as string).length <= SUBJECT_STRING_MAX,
  );
}

function leaseIdFor(jobId: string, epoch: number): string {
  return `l-${createHash('sha256').update(`${jobId}:${epoch}`).digest('hex').slice(0, 32)}`;
}

function isExpired(row: JobLeaseRecord, nowMs: number): boolean {
  return nowMs >= row.expiresAtMs;
}

/** Grant decision: no row grants epoch 1; an expired held row re-grants at epoch + 1. */
function decideGrant(
  rows: readonly JobLeaseRecord[],
  request: JobLeaseGrantRequest,
  nowMs: number,
  maxLeases: number,
): { outcome: 'apply'; row: JobLeaseRecord; isNewRow: boolean } | Refusal {
  const existing = rows.find((row) => row.jobId === request.jobId);
  if (existing === undefined) {
    if (rows.length >= maxLeases) return refused('table-full');
    return {
      outcome: 'apply',
      isNewRow: true,
      row: {
        jobId: request.jobId,
        leaseId: leaseIdFor(request.jobId, 1),
        epoch: 1,
        runnerId: request.runnerId,
        grantedAtMs: nowMs,
        expiresAtMs: nowMs + request.ttlMs,
        renewals: 0,
        state: 'held',
        result: null,
        subject: request.subject,
      },
    };
  }
  if (existing.state === 'released') return refused('already-released');
  if (!isExpired(existing, nowMs)) return refused('held-by-another');
  const epoch = existing.epoch + 1;
  return {
    outcome: 'apply',
    isNewRow: false,
    row: {
      ...existing,
      leaseId: leaseIdFor(request.jobId, epoch),
      epoch,
      runnerId: request.runnerId,
      grantedAtMs: nowMs,
      expiresAtMs: nowMs + request.ttlMs,
      renewals: 0,
      state: 'held',
      result: null,
      subject: request.subject,
    },
  };
}

/** Shared renew/release checks, in the fixed order. */
function decideOnRow(
  row: JobLeaseRecord,
  request: { leaseId: string; epoch: number; runnerId: string },
  nowMs: number,
): Refusal | null {
  if (request.runnerId !== row.runnerId) return refused('wrong-holder');
  if (request.epoch !== row.epoch) return refused('stale-epoch');
  if (request.leaseId !== row.leaseId) return refused('wrong-lease-id');
  if (row.state === 'released') return refused('already-released');
  if (isExpired(row, nowMs)) return refused('lease-expired');
  return null;
}

/** Validates one stored row; any violation makes the whole table unreadable. */
function parseStoredRow(value: unknown): JobLeaseRecord | null {
  if (!isRecord(value) || !hasExactKeys(value, ROW_KEYS)) return null;
  const { jobId, leaseId, epoch, runnerId, grantedAtMs, expiresAtMs, renewals, state, result, subject } =
    value;
  if (!isIdString(jobId, ID_PATTERN)) return null;
  if (!isIdString(leaseId, LEASE_ID_PATTERN)) return null;
  if (!isIdString(runnerId, ID_PATTERN)) return null;
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) return null;
  if (typeof grantedAtMs !== 'number' || !Number.isSafeInteger(grantedAtMs) || grantedAtMs < 0)
    return null;
  if (typeof expiresAtMs !== 'number' || !Number.isSafeInteger(expiresAtMs) || expiresAtMs < 0)
    return null;
  if (typeof renewals !== 'number' || !Number.isSafeInteger(renewals) || renewals < 0) return null;
  if (state !== 'held' && state !== 'released') return null;
  if (state === 'held' && result !== null) return null;
  if (state === 'released' && !(typeof result === 'string' && (RESULT_KINDS as readonly string[]).includes(result)))
    return null;
  if (!isSubject(subject)) return null;
  return {
    jobId,
    leaseId,
    epoch,
    runnerId,
    grantedAtMs,
    expiresAtMs,
    renewals,
    state,
    result: result as JobLeaseResultKind | null,
    subject,
  };
}

/**
 * A numeric option that is not a finite number (NaN, Infinity, a string) falls
 * back to the default; a finite one is truncated to an integer and clamped.
 */
function clampOption(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(Math.trunc(value), max));
}

/** The largest time value a Date can hold, so `toISOString` cannot throw. */
const MAX_TIME_MS = 8.64e15;

export class JobLeaseStoreAdapter implements JobLeaseStorePort {
  private readonly tablePath: string;
  private readonly lockPath: string;
  private readonly journal: ExecutionJournalPort;
  private readonly nowMs: () => number;
  private readonly lockTimeoutMs: number;
  private readonly maxLeases: number;

  constructor(options: JobLeaseStoreAdapterOptions) {
    if (typeof options?.stateDir !== 'string' || options.stateDir.trim().length === 0) {
      throw new TypeError('JobLeaseStoreAdapter requires a non-blank stateDir string');
    }
    if (
      options?.journal === null ||
      typeof options?.journal !== 'object' ||
      typeof (options.journal as ExecutionJournalPort).appendJournalEntry !== 'function'
    ) {
      throw new TypeError('JobLeaseStoreAdapter requires a journal with appendJournalEntry');
    }
    this.tablePath = path.join(options.stateDir, 'job-leases.json');
    this.lockPath = path.join(options.stateDir, 'job-leases.json.lock');
    this.journal = options.journal;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.lockTimeoutMs = clampOption(
      options.lockTimeoutMs,
      DEFAULT_LOCK_TIMEOUT_MS,
      1,
      MAX_LOCK_TIMEOUT_MS,
    );
    this.maxLeases = clampOption(options.maxLeases, MAX_LEASES_CAP, 1, MAX_LEASES_CAP);
  }

  async grant(request: unknown): Promise<JobLeaseMutationResult> {
    const parsed = this.readGrantRequest(request);
    if (parsed === null) return refused('invalid-request');
    return this.mutate('grant', parsed.jobId, (rows, nowMs) =>
      decideGrant(rows, parsed, nowMs, this.maxLeases),
    );
  }

  async renew(request: unknown): Promise<JobLeaseMutationResult> {
    const parsed = this.readRenewRequest(request);
    if (parsed === null) return refused('invalid-request');
    return this.mutate('renew', parsed.jobId, (rows, nowMs) => {
      const row = rows.find((candidate) => candidate.jobId === parsed.jobId);
      if (row === undefined) return refused('not-granted');
      const refusal = decideOnRow(row, parsed, nowMs);
      if (refusal !== null) return refusal;
      return {
        outcome: 'apply' as const,
        isNewRow: false,
        row: {
          ...row,
          expiresAtMs: nowMs + parsed.ttlMs,
          renewals: row.renewals + 1,
        },
      };
    });
  }

  async release(request: unknown): Promise<JobLeaseMutationResult> {
    const parsed = this.readReleaseRequest(request);
    if (parsed === null) return refused('invalid-request');
    return this.mutate('release', parsed.jobId, (rows, nowMs) => {
      const row = rows.find((candidate) => candidate.jobId === parsed.jobId);
      if (row === undefined) return refused('not-granted');
      const refusal = decideOnRow(row, parsed, nowMs);
      if (refusal !== null) return refusal;
      return {
        outcome: 'apply' as const,
        isNewRow: false,
        row: {
          ...row,
          state: 'released' as const,
          result: parsed.result,
        },
      };
    });
  }

  async read(jobId: unknown): Promise<JobLeaseReadResult> {
    const snapshot = snapshotPlainData(jobId, types.isProxy);
    if (!snapshot.ok || !isIdString(snapshot.value, ID_PATTERN)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const load = await this.loadTable();
    if (load.outcome === 'refused') return { outcome: 'refused', reason: load.reason };
    const row = load.rows.find((candidate) => candidate.jobId === snapshot.value);
    if (row === undefined) return { outcome: 'absent' };
    return { outcome: 'found', lease: row };
  }

  private readGrantRequest(request: unknown): JobLeaseGrantRequest | null {
    const record = this.readRequestRecord(request, GRANT_KEYS);
    if (record === null) return null;
    const { jobId, runnerId, ttlMs, subject } = record;
    if (!isIdString(jobId, ID_PATTERN)) return null;
    if (!isIdString(runnerId, ID_PATTERN)) return null;
    if (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS)
      return null;
    if (!isSubject(subject)) return null;
    return { jobId, runnerId, ttlMs, subject };
  }

  private readRenewRequest(request: unknown): JobLeaseRenewRequest | null {
    const record = this.readRequestRecord(request, RENEW_KEYS);
    if (record === null) return null;
    const { jobId, leaseId, epoch, runnerId, ttlMs } = record;
    if (!isIdString(jobId, ID_PATTERN)) return null;
    if (!isIdString(leaseId, LEASE_ID_PATTERN)) return null;
    if (!isIdString(runnerId, ID_PATTERN)) return null;
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) return null;
    if (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS)
      return null;
    return { jobId, leaseId, epoch, runnerId, ttlMs };
  }

  private readReleaseRequest(request: unknown): JobLeaseReleaseRequest | null {
    const record = this.readRequestRecord(request, RELEASE_KEYS);
    if (record === null) return null;
    const { jobId, leaseId, epoch, runnerId, result } = record;
    if (!isIdString(jobId, ID_PATTERN)) return null;
    if (!isIdString(leaseId, LEASE_ID_PATTERN)) return null;
    if (!isIdString(runnerId, ID_PATTERN)) return null;
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) return null;
    if (!(typeof result === 'string' && (RESULT_KINDS as readonly string[]).includes(result)))
      return null;
    return { jobId, leaseId, epoch, runnerId, result: result as JobLeaseResultKind };
  }

  /**
   * Reads the request once through `snapshotPlainData` and uses only the
   * snapshot afterwards; a refused snapshot, a non-record, a missing or extra
   * key, a forbidden own key or a wrong shape is an `invalid-request`.
   */
  private readRequestRecord(
    request: unknown,
    keys: readonly string[],
  ): Record<string, unknown> | null {
    const snapshot = snapshotPlainData(request, types.isProxy);
    if (!snapshot.ok) return null;
    const record = snapshot.value;
    if (!isRecord(record)) return null;
    if (!hasExactKeys(record, keys)) return null;
    return record;
  }

  private async readNowMs(): Promise<{ ok: true; nowMs: number } | Refusal> {
    let nowMs: number;
    try {
      nowMs = this.nowMs();
    } catch {
      return refused('clock-invalid');
    }
    if (typeof nowMs !== 'number' || !Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > MAX_TIME_MS) {
      return refused('clock-invalid');
    }
    return { ok: true, nowMs };
  }

  /**
   * Reads the table without taking the lock. Only a missing file is an empty
   * table; every other failure makes the whole file `store-unreadable` (or
   * `store-unknown-version`), and a malformed file is never rewritten.
   */
  private async loadTable(): Promise<TableLoad> {
    let bounded: Awaited<ReturnType<typeof readBoundedStoreBytes>>;
    try {
      bounded = await readBoundedStoreBytes(this.tablePath, MAX_TABLE_BYTES);
    } catch {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    if (bounded.status === 'missing') return { outcome: 'ok', rows: [] };
    if (bounded.status !== 'ok') return { outcome: 'refused', reason: 'store-unreadable' };
    let raw: unknown;
    try {
      raw = JSON.parse(bounded.bytes.toString('utf8'));
    } catch {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    const snapshot = snapshotPlainData(raw, types.isProxy, {
      maxArrayLength: 10_000,
      maxNodes: 200_000,
    });
    if (!snapshot.ok) return { outcome: 'refused', reason: 'store-unreadable' };
    const root: unknown = snapshot.value;
    if (!isRecord(root) || !hasExactKeys(root, ['schemaVersion', 'leases'])) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    const schemaVersion = root.schemaVersion;
    if (typeof schemaVersion !== 'number' || !Number.isSafeInteger(schemaVersion)) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    if (schemaVersion !== SCHEMA_VERSION) {
      return { outcome: 'refused', reason: 'store-unknown-version' };
    }
    const leases = root.leases;
    if (!Array.isArray(leases)) return { outcome: 'refused', reason: 'store-unreadable' };
    const rows: JobLeaseRecord[] = [];
    const seenJobIds = new Set<string>();
    for (const item of leases) {
      const row = parseStoredRow(item);
      if (row === null) return { outcome: 'refused', reason: 'store-unreadable' };
      if (seenJobIds.has(row.jobId)) return { outcome: 'refused', reason: 'store-unreadable' };
      seenJobIds.add(row.jobId);
      rows.push(row);
    }
    return { outcome: 'ok', rows };
  }

  /**
   * The fixed mutation order: under the table lock read and decide; on a
   * refusal return it and write nothing; on a pass append the intent entry,
   * write the table atomically, then append the result entry.
   */
  private async mutate(
    op: LeaseOp,
    jobId: string,
    decide: (
      rows: readonly JobLeaseRecord[],
      nowMs: number,
    ) => { outcome: 'apply'; row: JobLeaseRecord; isNewRow: boolean } | Refusal,
  ): Promise<JobLeaseMutationResult> {
    try {
      await fs.mkdir(path.dirname(this.tablePath), { recursive: true });
    } catch {
      return refused('store-unreadable');
    }
    try {
      return await withFileLock(
        this.lockPath,
        () => this.mutateLocked(op, jobId, decide),
        { timeoutMs: this.lockTimeoutMs },
      );
    } catch (error) {
      if (error instanceof FileLockTimeoutError) return refused('lock-timeout');
      return refused('store-unreadable');
    }
  }

  private async mutateLocked(
    op: LeaseOp,
    jobId: string,
    decide: (
      rows: readonly JobLeaseRecord[],
      nowMs: number,
    ) => { outcome: 'apply'; row: JobLeaseRecord; isNewRow: boolean } | Refusal,
  ): Promise<JobLeaseMutationResult> {
    // Sampled only now that the table lock is held, so time spent waiting for
    // the lock can never leave a freshly granted lease already expired.
    const clock = await this.readNowMs();
    if (!('nowMs' in clock)) return clock;
    const nowMs = clock.nowMs;
    const load = await this.loadTable();
    if (load.outcome === 'refused') return refused(load.reason);
    const decision = decide(load.rows, nowMs);
    if (decision.outcome === 'refused') return decision;
    const row = decision.row;
    // A computed expiry beyond the Date range would make the table unreadable on
    // the next read; refuse before any journal entry or write. Closest code: clock-invalid.
    if (!Number.isSafeInteger(row.expiresAtMs) || row.expiresAtMs > MAX_TIME_MS) {
      return refused('clock-invalid');
    }
    const nextRows = decision.isNewRow
      ? [...load.rows, row]
      : load.rows.map((existing) => (existing.jobId === jobId ? row : existing));
    const nextTable = { schemaVersion: SCHEMA_VERSION, leases: nextRows };
    // `writeJsonAtomically` writes indented JSON plus a trailing newline; measure
    // those exact bytes, or a table could pass here and be refused as over-limit
    // (store-unreadable) on the next read.
    if (
      Buffer.byteLength(`${JSON.stringify(nextTable, null, 2)}\n`, 'utf8') >
      MAX_TABLE_BYTES
    ) {
      return refused('table-full');
    }
    const intentEntry = this.journalEntry(op, 'intent', row, nowMs);
    try {
      await this.journal.appendJournalEntry(intentEntry);
    } catch {
      return refused('journal-unavailable');
    }
    try {
      await writeJsonAtomically(this.tablePath, nextTable);
    } catch {
      return this.settleFailedWrite(op, row, nowMs);
    }
    const resultEntry = this.journalEntry(op, 'result', row, nowMs);
    try {
      await this.journal.appendJournalEntry(resultEntry);
    } catch {
      return { outcome: 'unknown', reason: 'result-unjournaled' };
    }
    return {
      outcome: op === 'grant' ? 'granted' : op === 'renew' ? 'renewed' : 'released',
      lease: row,
    };
  }

  /**
   * A write error can leave the new row visible (the rename lands before the
   * directory sync). Still holding the table lock, re-read the table and journal
   * the actual outcome; the caller always gets the typed write-failed result
   * because the write was not confirmed.
   */
  private async settleFailedWrite(
    op: LeaseOp,
    row: JobLeaseRecord,
    nowMs: number,
  ): Promise<JobLeaseMutationResult> {
    const reload = await this.loadTable();
    let outcome: 'landed' | 'absent' | 'ambiguous';
    if (reload.outcome === 'refused') {
      outcome = 'ambiguous';
    } else {
      const visible = reload.rows.find((candidate) => candidate.jobId === row.jobId);
      outcome =
        visible !== undefined && JSON.stringify(visible) === JSON.stringify(row)
          ? 'landed'
          : 'absent';
    }
    try {
      await this.journal.appendJournalEntry(
        outcome === 'landed'
          ? this.journalEntry(op, 'result', row, nowMs)
          : this.journalEntry(op, 'result', row, nowMs, outcome === 'ambiguous' ? 'ambiguous' : 'refused'),
      );
    } catch {
      // The intent entry already stands as evidence.
    }
    return { outcome: 'unknown', reason: 'write-failed' };
  }

  private journalEntry(
    op: LeaseOp,
    phase: 'intent' | 'result',
    row: JobLeaseRecord,
    nowMs: number,
    failure: 'refused' | 'ambiguous' | null = null,
  ): ActionJournalEntryRecord {
    const detail =
      `job-lease ${op} ${phase} epoch=${row.epoch} job=${row.jobId} runner=${row.runnerId}` +
      (failure !== null
        ? ` failed=write-failed outcome=${failure}`
        : op === 'release' && phase === 'result' && row.result !== null
          ? ` result=${row.result}`
          : '');
    return {
      id: `job-lease:${row.jobId}:${row.epoch}:${op}:${row.renewals}:${nowMs}:${phase}${failure !== null ? ':failed' : ''}`,
      attemptId: row.subject.attemptId,
      workOrderId: row.subject.workOrderId,
      action: 'job-lease',
      baseCommit: row.subject.baseCommit,
      recordedAtIso: new Date(nowMs).toISOString(),
      status: phase === 'intent' ? 'intent-recorded' : failure ?? 'completed',
      sessionId: null,
      detail,
    };
  }
}
