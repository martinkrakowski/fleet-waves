/**
 * WaitingStartPassAdapter implements WaitingStartPassPort in the state
 * directory: the start lock in `waiting-starts.start.lock` and the last pass
 * report in `waiting-starts-last-pass.json`. The report is bounded before
 * parsing and must have exactly the report keys, else it is `unreadable`.
 */
import * as path from 'node:path';

import type {
  StartLockResult,
  WaitingStartPassEntry,
  WaitingStartPassPort,
  WaitingStartPassReadResult,
  WaitingStartPassReport,
  WaitingStartPassSaveResult,
} from '../../application/ports/out/WaitingStartPassPort.out-port.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { FileLockTimeoutError, readBoundedStoreBytes, withFileLock, writeBytesAtomically } from './file-store.js';

const LOCK_FILE = 'waiting-starts.start.lock';
const REPORT_FILE = 'waiting-starts-last-pass.json';
const MAX_REPORT_BYTES = 256 * 1024;
const MAX_ENTRIES = 1000;
/** The most entries a report handed to `saveReport` may hold before it is cut. */
const MAX_INPUT_ENTRIES = 100_000;
const MAX_TIME_LENGTH = 64;
const TRUNCATED = 'report-truncated';
const CODE = /^[A-Za-z0-9._-]{1,128}$/;
const REPORT_KEYS = ['atIso', 'outcome', 'reason', 'entries'] as const;
const ENTRY_KEYS = ['workOrderId', 'code'] as const;

const isCode = (value: unknown): value is string => typeof value === 'string' && CODE.test(value);

const isTime = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_TIME_LENGTH && Number.isFinite(Date.parse(value));

/** A plain data record with exactly `keys`; `null` for anything else. */
function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  const snapshot = snapshotPlainDataRecord(value);
  if (snapshot === null || Object.keys(snapshot).length !== keys.length) return null;
  return keys.every((key) => key in snapshot) ? snapshot : null;
}

function parseEntry(raw: unknown): WaitingStartPassEntry | null {
  const record = exactRecord(raw, ENTRY_KEYS);
  if (record === null || !isCode(record.workOrderId) || !isCode(record.code)) return null;
  return { workOrderId: record.workOrderId, code: record.code };
}

function parseEntries(raw: unknown, cap: number): WaitingStartPassEntry[] | null {
  const list = readBoundedDenseArray(raw, cap);
  if (list === null) return null;
  const entries: WaitingStartPassEntry[] = [];
  for (const item of list.array) {
    const entry = parseEntry(item);
    if (entry === null) return null;
    entries.push(entry);
  }
  return entries;
}

/** A report read from untrusted data, with at most `cap` entries; `null` when it is not one. */
function parseReport(raw: unknown, cap: number): WaitingStartPassReport | null {
  const record = exactRecord(raw, REPORT_KEYS);
  if (record === null) return null;
  const { atIso, outcome, reason } = record;
  if (!isTime(atIso) || (outcome !== 'ran' && outcome !== 'unreadable')) return null;
  if (reason !== null && !isCode(reason)) return null;
  const entries = parseEntries(record.entries, cap);
  return entries === null ? null : { atIso, outcome, reason, entries };
}

const serialise = (report: WaitingStartPassReport): Buffer => Buffer.from(JSON.stringify(report), 'utf8');

/** How many of the first entries fit a truncated report of this shape within the byte limit. */
function fittingCount(report: WaitingStartPassReport): number {
  let size = serialise({ ...report, reason: TRUNCATED, entries: [] }).length;
  let count = 0;
  for (const entry of report.entries) {
    // One byte more for the comma between entries.
    size += Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
    if (size > MAX_REPORT_BYTES) break;
    count += 1;
  }
  return count;
}

/** The report as it is stored: cut to the entry and byte limits, and marked when cut. */
function bounded(report: WaitingStartPassReport): WaitingStartPassReport {
  const entries = report.entries.slice(0, MAX_ENTRIES);
  const whole = { ...report, entries };
  const cut = entries.length < report.entries.length;
  if (!cut && serialise(whole).length <= MAX_REPORT_BYTES) return whole;
  return { ...report, reason: TRUNCATED, entries: entries.slice(0, fittingCount(whole)) };
}

export interface WaitingStartPassAdapterOptions {
  /** The state directory; must be non-blank. */
  readonly stateDir: string;
}

export class WaitingStartPassAdapter implements WaitingStartPassPort {
  private readonly lockPath: string;
  private readonly reportPath: string;

  constructor(options: WaitingStartPassAdapterOptions) {
    if (typeof options?.stateDir !== 'string' || options.stateDir.trim().length === 0) {
      throw new TypeError('WaitingStartPassAdapter requires a non-blank stateDir string');
    }
    this.lockPath = path.join(options.stateDir, LOCK_FILE);
    this.reportPath = path.join(options.stateDir, REPORT_FILE);
  }

  async withStartLock<T>(fn: () => Promise<T>): Promise<StartLockResult<T>> {
    // Once `fn` has been entered every error is its own, a lock timeout of another store included.
    let entered = false;
    const guarded = (): Promise<T> => {
      entered = true;
      return fn();
    };
    try {
      return { outcome: 'ran', value: await withFileLock(this.lockPath, guarded, { timeoutMs: 0 }) };
    } catch (error: unknown) {
      if (entered) throw error;
      if (!(error instanceof FileLockTimeoutError)) return { outcome: 'unavailable', reason: 'start-lock-unavailable' };
      const reason = error.reason === 'stale-takeover-guard' ? 'start-lock-stale-guard' : 'start-lock-busy';
      return { outcome: 'busy', reason };
    }
  }

  async saveReport(report: WaitingStartPassReport): Promise<WaitingStartPassSaveResult> {
    try {
      const checked = parseReport(report, MAX_INPUT_ENTRIES);
      if (checked === null) return { outcome: 'invalid-report' };
      await writeBytesAtomically(this.reportPath, serialise(bounded(checked)));
      return { outcome: 'saved' };
    } catch {
      return { outcome: 'unavailable' };
    }
  }

  async readReport(): Promise<WaitingStartPassReadResult> {
    try {
      const read = await readBoundedStoreBytes(this.reportPath, MAX_REPORT_BYTES);
      if (read.status === 'missing') return { outcome: 'none' };
      if (read.status !== 'ok') return { outcome: 'unreadable' };
      const report = parseReport(JSON.parse(read.bytes.toString('utf8')), MAX_ENTRIES);
      return report === null ? { outcome: 'unreadable' } : { outcome: 'ok', report };
    } catch {
      return { outcome: 'unreadable' };
    }
  }
}
