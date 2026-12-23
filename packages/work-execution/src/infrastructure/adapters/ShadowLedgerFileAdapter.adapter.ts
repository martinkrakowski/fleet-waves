/**
 * ShadowLedgerFileAdapter implements ShadowLedgerPort over one append-only JSONL
 * ledger, `<stateDir>/shadow-pull/ledger.jsonl`, guarded by
 * `<stateDir>/shadow-pull/ledger.jsonl.lock`. Every operation takes the lock,
 * validates the whole ledger, and only then appends one fsynced line. A line
 * without its final newline, a non-JSON line or any malformed line makes the
 * ledger refused as `ledger-malformed`, never empty and never truncated; a
 * refused operation writes nothing: the epoch and sequence counters are derived
 * from the ledger, so a refusal can never reset them.
 */

import { constants as fsConstants, promises as fs, type Stats } from 'node:fs';
import * as path from 'node:path';
import { types } from 'node:util';

import { snapshotPlainData } from '@fleet/shared';

import type { ShadowAdmissionRefusalCode } from '../../application/ports/out/ShadowAdmissionPort.out-port.js';
import {
  SHADOW_JOB_STATES,
  type ShadowJobState,
  type ShadowLedgerAppendResult,
  type ShadowLedgerEntry,
  type ShadowLedgerPort,
  type ShadowLedgerEntriesResult,
  type ShadowLedgerRefusalReason,
  type ShadowPendingEntry,
  type ShadowResultEntry,
  type ShadowSeat,
  type ShadowSkippedEntry,
  type ShadowSubmittedEntry,
} from '../../application/ports/out/ShadowLedgerPort.out-port.js';
import { FileLockTimeoutError, readBoundedStoreBytes, withFileLock } from './file-store.js';

export interface ShadowLedgerFileAdapterOptions {
  /** Directory holding the `shadow-pull/` ledger; must be non-blank. */
  readonly stateDir: string;
  /** Maximum wait for the ledger lock, clamped to 1..2000; defaults to 250. */
  readonly lockTimeoutMs?: number;
}

const LEDGER_DIR = 'shadow-pull';
const LEDGER_FILE = 'ledger.jsonl';
const LEDGER_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_LOCK_TIMEOUT_MS = 250;
const MAX_LOCK_TIMEOUT_MS = 2000;
const TEXT_MAX = 256;
const PATH_MAX = 4096;
const TIMESTAMP_MAX = 64;
const OUTCOME_MAX = 128;
const REASON_MAX = 512;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SEQUENCE_PATTERN = /^[1-9][0-9]*$/;

const ADMISSION_REASON_CODES: readonly ShadowAdmissionRefusalCode[] = [
  'runner-not-enrolled',
  'doctor-not-ok',
  'liveness-stale',
  'runner-busy',
  'unavailable',
  'admission-invalid',
  'admission-unavailable',
];

const PENDING_INPUT_KEYS = [
  'attemptId',
  'runId',
  'runnerId',
  'baseCommit',
  'sshSessionId',
  'at',
  'repository',
  'worktree',
  'briefRef',
  'seat',
  'timeoutSeconds',
] as const;
const PENDING_KEYS = ['kind', 'jobId', 'leaseId', 'epoch', ...PENDING_INPUT_KEYS] as const;
const SKIPPED_INPUT_KEYS = ['attemptId', 'reason', 'sshSessionId', 'at'] as const;
const SUBMITTED_INPUT_KEYS = ['jobId', 'leaseId', 'epoch', 'at'] as const;
const RESULT_INPUT_KEYS = ['jobId', 'state', 'outcome', 'reason', 'at'] as const;
const SEAT_KEYS = ['agent', 'model', 'variant'] as const;

type Locked<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: ShadowLedgerRefusalReason; readonly line?: number };

type Snapshot = Record<string, unknown>;

function isRecord(value: unknown): value is Snapshot {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Snapshot, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(record);
  if (own.length !== keys.length) return false;
  for (const key of own) {
    if (typeof key !== 'string' || !keys.includes(key)) return false;
  }
  return true;
}

function snapshotRecord(value: unknown, keys: readonly string[]): Snapshot | null {
  const snapshot = snapshotPlainData(value, types.isProxy);
  if (!snapshot.ok || !isRecord(snapshot.value) || !hasExactKeys(snapshot.value, keys)) return null;
  return snapshot.value;
}

function isBounded(value: unknown, max: number = TEXT_MAX): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= max;
}

/**
 * The identifier grammar every ledger-recorded id must pass. The shadow
 * runner decorator validates its runnerId against the same grammar at
 * construction, so an id the ledger would refuse never reaches an append.
 */
export function isShadowLedgerIdentifier(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function isIdentifier(value: unknown): value is string {
  return isShadowLedgerIdentifier(value);
}

function isJobIdentifier(value: unknown): value is string {
  return typeof value === 'string' && JOB_ID_PATTERN.test(value);
}

function isTimestamp(value: unknown): value is string {
  return isBounded(value, TIMESTAMP_MAX) && !Number.isNaN(Date.parse(value));
}

function isSafePositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isSeat(value: unknown): value is ShadowSeat {
  if (!isRecord(value) || !hasExactKeys(value, SEAT_KEYS)) return false;
  return SEAT_KEYS.every((key) => value[key] === null || isBounded(value[key]));
}

function copySeat(seat: ShadowSeat): ShadowSeat {
  return { agent: seat.agent, model: seat.model, variant: seat.variant };
}

function sequenceOf(attemptId: string, jobId: string): number | null {
  const prefix = `${attemptId}.s`;
  if (!jobId.startsWith(prefix)) return null;
  const digits = jobId.slice(prefix.length);
  if (!SEQUENCE_PATTERN.test(digits)) return null;
  const sequence = Number(digits);
  return Number.isSafeInteger(sequence) ? sequence : null;
}

function isAdmissionCode(value: unknown): value is ShadowAdmissionRefusalCode {
  return typeof value === 'string' && (ADMISSION_REASON_CODES as readonly string[]).includes(value);
}

function isJobState(value: unknown): value is ShadowJobState {
  return typeof value === 'string' && (SHADOW_JOB_STATES as readonly string[]).includes(value);
}

interface PendingFields {
  readonly attemptId: string;
  readonly runId: string;
  readonly runnerId: string;
  readonly baseCommit: string;
  readonly sshSessionId: string;
  readonly at: string;
  readonly repository: string;
  readonly worktree: string;
  readonly briefRef: string;
  readonly seat: ShadowSeat;
  readonly timeoutSeconds: number;
}

function readPendingFields(record: Snapshot): PendingFields | null {
  const { attemptId, runId, runnerId, baseCommit, sshSessionId, at, repository, worktree, briefRef, seat, timeoutSeconds } =
    record;
  if (!isIdentifier(attemptId) || !isIdentifier(runId) || !isIdentifier(runnerId)) return null;
  if (!isBounded(baseCommit) || !isBounded(sshSessionId) || !isTimestamp(at)) return null;
  if (!isBounded(repository) || !isBounded(worktree, PATH_MAX) || !isBounded(briefRef, PATH_MAX)) return null;
  if (!isSeat(seat) || !isSafePositiveInteger(timeoutSeconds)) return null;
  return {
    attemptId,
    runId,
    runnerId,
    baseCommit,
    sshSessionId,
    at,
    repository,
    worktree,
    briefRef,
    seat: copySeat(seat),
    timeoutSeconds,
  };
}

function readSkippedFields(record: Snapshot): Omit<ShadowSkippedEntry, 'kind'> | null {
  const { attemptId, reason, sshSessionId, at } = record;
  if (!isIdentifier(attemptId) || !isAdmissionCode(reason)) return null;
  if (!isBounded(sshSessionId) || !isTimestamp(at)) return null;
  return { attemptId, reason, sshSessionId, at };
}

function readSubmittedFields(record: Snapshot): Omit<ShadowSubmittedEntry, 'kind'> | null {
  const { jobId, leaseId, epoch, at } = record;
  if (!isJobIdentifier(jobId) || !isJobIdentifier(leaseId) || !isSafePositiveInteger(epoch)) return null;
  if (!isTimestamp(at)) return null;
  return { jobId, leaseId, epoch, at };
}

function readResultFields(record: Snapshot): Omit<ShadowResultEntry, 'kind'> | null {
  const { jobId, state, outcome, reason, at } = record;
  if (!isJobIdentifier(jobId) || !isJobState(state)) return null;
  if (!isBounded(outcome, OUTCOME_MAX)) return null;
  if (typeof reason !== 'string' || reason.length > REASON_MAX) return null;
  if (!isTimestamp(at)) return null;
  return { jobId, state, outcome, reason, at };
}

function readPendingInput(value: unknown): PendingFields | null {
  const record = snapshotRecord(value, PENDING_INPUT_KEYS);
  return record === null ? null : readPendingFields(record);
}

function readSkippedInput(value: unknown): Omit<ShadowSkippedEntry, 'kind'> | null {
  const record = snapshotRecord(value, SKIPPED_INPUT_KEYS);
  return record === null ? null : readSkippedFields(record);
}

function readSubmittedInput(value: unknown): Omit<ShadowSubmittedEntry, 'kind'> | null {
  const record = snapshotRecord(value, SUBMITTED_INPUT_KEYS);
  return record === null ? null : readSubmittedFields(record);
}

function readResultInput(value: unknown): Omit<ShadowResultEntry, 'kind'> | null {
  const record = snapshotRecord(value, RESULT_INPUT_KEYS);
  return record === null ? null : readResultFields(record);
}

/** One stored line, validated as strictly as an input. */
function parseStoredEntry(raw: unknown): ShadowLedgerEntry | null {
  if (!isRecord(raw) || typeof raw.kind !== 'string') return null;
  switch (raw.kind) {
    case 'shadow-pending': {
      if (!hasExactKeys(raw, PENDING_KEYS)) return null;
      const fields = readPendingFields(raw);
      if (fields === null || !isSafePositiveInteger(raw.epoch) || !isJobIdentifier(raw.jobId)) return null;
      const { jobId, leaseId, epoch } = raw as { jobId: string; leaseId: unknown; epoch: number };
      if (sequenceOf(fields.attemptId, jobId) === null || leaseId !== `${jobId}.l1`) return null;
      return pendingEntry(fields, jobId, epoch);
    }
    case 'shadow-skipped': {
      if (!hasExactKeys(raw, ['kind', 'attemptId', 'reason', 'sshSessionId', 'at'])) return null;
      const fields = readSkippedFields(raw);
      return fields === null ? null : { kind: 'shadow-skipped', ...fields };
    }
    case 'shadow-submitted': {
      if (!hasExactKeys(raw, ['kind', 'jobId', 'leaseId', 'epoch', 'at'])) return null;
      const fields = readSubmittedFields(raw);
      return fields === null ? null : { kind: 'shadow-submitted', ...fields };
    }
    case 'shadow-result': {
      if (!hasExactKeys(raw, ['kind', 'jobId', 'state', 'outcome', 'reason', 'at'])) return null;
      const fields = readResultFields(raw);
      return fields === null ? null : { kind: 'shadow-result', ...fields };
    }
    default:
      return null;
  }
}

function pendingEntry(fields: PendingFields, jobId: string, epoch: number): ShadowPendingEntry {
  return {
    kind: 'shadow-pending',
    attemptId: fields.attemptId,
    runId: fields.runId,
    jobId,
    leaseId: `${jobId}.l1`,
    epoch,
    runnerId: fields.runnerId,
    baseCommit: fields.baseCommit,
    sshSessionId: fields.sshSessionId,
    at: fields.at,
    repository: fields.repository,
    worktree: fields.worktree,
    briefRef: fields.briefRef,
    seat: fields.seat,
    timeoutSeconds: fields.timeoutSeconds,
  };
}

function maxEpoch(entries: readonly ShadowLedgerEntry[]): number {
  let max = 0;
  for (const entry of entries) {
    if (entry.kind === 'shadow-pending' || entry.kind === 'shadow-submitted') {
      max = Math.max(max, entry.epoch);
    }
  }
  return max;
}

function answersPending(entries: readonly ShadowLedgerEntry[], submitted: Omit<ShadowSubmittedEntry, 'kind'>): boolean {
  return entries.some(
    (entry) =>
      entry.kind === 'shadow-pending' &&
      entry.jobId === submitted.jobId &&
      entry.leaseId === submitted.leaseId &&
      entry.epoch === submitted.epoch,
  );
}

function maxSequence(entries: readonly ShadowLedgerEntry[], attemptId: string): number {
  let max = 0;
  for (const entry of entries) {
    if (entry.kind !== 'shadow-pending' || entry.attemptId !== attemptId) continue;
    const sequence = sequenceOf(attemptId, entry.jobId);
    if (sequence !== null) max = Math.max(max, sequence);
  }
  return max;
}

function clampLockTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_LOCK_TIMEOUT_MS;
  return Math.max(1, Math.min(Math.trunc(value), MAX_LOCK_TIMEOUT_MS));
}

function refused(reason: ShadowLedgerRefusalReason): { readonly ok: false; readonly reason: ShadowLedgerRefusalReason } {
  return { ok: false, reason };
}

interface FileIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

interface LedgerCache extends FileIdentity {
  readonly entries: readonly ShadowLedgerEntry[];
}

function fileIdentity(stat: Stats): FileIdentity {
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
}

function sameFile(stat: Stats, cached: FileIdentity): boolean {
  return (
    stat.isFile() &&
    stat.dev === cached.dev &&
    stat.ino === cached.ino &&
    stat.size === cached.size &&
    stat.mtimeMs === cached.mtimeMs
  );
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (error: unknown) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') return false;
    throw error;
  }
}

export class ShadowLedgerFileAdapter implements ShadowLedgerPort {
  private readonly dirPath: string;
  private readonly ledgerPath: string;
  private readonly lockPath: string;
  private readonly lockTimeoutMs: number;
  private cache: LedgerCache | null = null;

  constructor(options: ShadowLedgerFileAdapterOptions) {
    if (typeof options?.stateDir !== 'string' || options.stateDir.trim().length === 0) {
      throw new TypeError('ShadowLedgerFileAdapter requires a non-blank stateDir string');
    }
    this.dirPath = path.join(options.stateDir, LEDGER_DIR);
    this.ledgerPath = path.join(this.dirPath, LEDGER_FILE);
    this.lockPath = `${this.ledgerPath}.lock`;
    this.lockTimeoutMs = clampLockTimeout(options.lockTimeoutMs);
  }

  async appendPending(input: unknown): Promise<ShadowLedgerAppendResult<ShadowPendingEntry>> {
    const fields = readPendingInput(input);
    if (fields === null) return refused('invalid-request');
    return this.append<ShadowPendingEntry>((entries) => {
      const epoch = maxEpoch(entries) + 1;
      const sequence = maxSequence(entries, fields.attemptId) + 1;
      if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(sequence)) {
        return refused('epoch-exhausted');
      }
      return { ok: true, value: pendingEntry(fields, `${fields.attemptId}.s${sequence}`, epoch) };
    });
  }

  async appendSkipped(input: unknown): Promise<ShadowLedgerAppendResult<ShadowSkippedEntry>> {
    const fields = readSkippedInput(input);
    if (fields === null) return refused('invalid-request');
    return this.append<ShadowSkippedEntry>(() => ({ ok: true, value: { kind: 'shadow-skipped', ...fields } }));
  }

  async appendSubmitted(input: unknown): Promise<ShadowLedgerAppendResult<ShadowSubmittedEntry>> {
    const fields = readSubmittedInput(input);
    if (fields === null) return refused('invalid-request');
    return this.append<ShadowSubmittedEntry>((entries) =>
      answersPending(entries, fields)
        ? { ok: true, value: { kind: 'shadow-submitted', ...fields } }
        : refused('invalid-request'),
    );
  }

  async appendResult(input: unknown): Promise<ShadowLedgerAppendResult<ShadowResultEntry>> {
    const fields = readResultInput(input);
    if (fields === null) return refused('invalid-request');
    return this.append<ShadowResultEntry>(() => ({ ok: true, value: { kind: 'shadow-result', ...fields } }));
  }

  async readEntries(): Promise<ShadowLedgerEntriesResult> {
    let found: boolean;
    try {
      // Reading leaves a state directory without a ledger as it is.
      if (!(await pathExists(this.dirPath))) return { ok: true, entries: [] };
      found = await pathExists(this.ledgerPath);
    } catch {
      return { ok: false, reason: 'ledger-unreadable' };
    }
    // A ledger that was there before the lock and is gone under it was removed during the read; it is not an empty one.
    const outcome = await this.underLock(() => this.loadLocked(found));
    if (outcome.ok) return { ok: true, entries: outcome.value };
    if (outcome.reason === 'ledger-malformed') {
      return { ok: false, reason: 'ledger-malformed', line: outcome.line ?? 0 };
    }
    if (outcome.reason === 'lock-timeout') return { ok: false, reason: 'lock-timeout' };
    return { ok: false, reason: 'ledger-unreadable' };
  }

  private async append<E extends ShadowLedgerEntry>(
    build: (entries: readonly ShadowLedgerEntry[]) => Locked<E> | { readonly ok: false; readonly reason: ShadowLedgerRefusalReason },
  ): Promise<ShadowLedgerAppendResult<E>> {
    const outcome = await this.underLock(async () => {
      const loaded = await this.loadLocked();
      if (!loaded.ok) return loaded;
      const built = build(loaded.value);
      if (!built.ok) return built;
      try {
        const stat = await this.writeLine(built.value, loaded.value.length > 0);
        this.cache = { ...fileIdentity(stat), entries: [...loaded.value, built.value] };
      } catch (error: unknown) {
        this.cache = null;
        // Only a ledger that held entries is opened without creating it: it was removed since it was read.
        if ((error as { code?: unknown } | null)?.code === 'ENOENT' && loaded.value.length > 0) return refused('ledger-unreadable');
        return { ok: false as const, reason: 'write-failed' as const };
      }
      return built;
    });
    if (!outcome.ok) return { ok: false, reason: outcome.reason };
    return { ok: true, entry: outcome.value };
  }

  private async underLock<T>(fn: () => Promise<Locked<T>> | Locked<T>): Promise<Locked<T>> {
    try {
      await fs.mkdir(this.dirPath, { recursive: true });
    } catch {
      return refused('ledger-unreadable');
    }
    try {
      return await withFileLock(this.lockPath, fn, { timeoutMs: this.lockTimeoutMs });
    } catch (error: unknown) {
      if (error instanceof FileLockTimeoutError) return refused('lock-timeout');
      return refused('ledger-unreadable');
    }
  }

  /**
   * Every line must be newline-terminated and parse and validate. A final line
   * without its newline (a truncated or delimiter-less record) is refused as
   * `ledger-malformed` and is never truncated or dropped, so no append can follow
   * data that was not fully validated. A submission must answer an earlier
   * pending entry; one that answers none is malformed too. The validated entries
   * are reused while the file's identity is unchanged, so a writer's own appends
   * never force a full re-read of the whole ledger.
   *
   * A missing ledger is empty only when nothing has seen it: `mustExist` says the
   * caller has, and a file that goes missing after the lookup here is refused too.
   */
  private async loadLocked(mustExist = false): Promise<Locked<readonly ShadowLedgerEntry[]>> {
    let before: Stats;
    try {
      before = await fs.lstat(this.ledgerPath);
    } catch (error: unknown) {
      if ((error as { code?: unknown } | null)?.code !== 'ENOENT') return refused('ledger-unreadable');
      this.cache = null;
      return mustExist ? refused('ledger-unreadable') : { ok: true, value: [] };
    }
    if (this.cache !== null && sameFile(before, this.cache)) return { ok: true, value: this.cache.entries };
    let bounded: Awaited<ReturnType<typeof readBoundedStoreBytes>>;
    try {
      bounded = await readBoundedStoreBytes(this.ledgerPath, LEDGER_MAX_BYTES);
    } catch {
      return refused('ledger-unreadable');
    }
    if (bounded.status !== 'ok') return refused('ledger-unreadable');
    const parsed = parseLedger(bounded.bytes.toString('utf8'));
    if (parsed.ok) this.cache = { ...fileIdentity(before), entries: parsed.value };
    return parsed;
  }

  /**
   * Appends one fsynced line and returns the file's identity after the write.
   * A ledger that held entries is never created again, so a removed one is
   * refused with ENOENT instead of starting over.
   */
  private async writeLine(entry: ShadowLedgerEntry, hadEntries: boolean): Promise<Stats> {
    const handle = await fs.open(
      this.ledgerPath,
      fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW | (hadEntries ? 0 : fsConstants.O_CREAT),
      0o600,
    );
    let stat: Stats;
    try {
      const preSize = (await handle.stat()).size;
      try {
        await handle.writeFile(`${JSON.stringify(entry)}\n`, 'utf8');
        await handle.sync();
        stat = await handle.stat();
      } catch (error: unknown) {
        // A failed write (for example ENOSPC) may have left a torn partial
        // line; roll the file back so no truncated tail survives.
        try {
          await handle.truncate(preSize);
          await handle.sync();
        } catch {
          // Best effort: loadLocked refuses any remaining torn tail as malformed.
        }
        throw error;
      }
    } finally {
      await handle.close();
    }
    if (!hadEntries) {
      const dirHandle = await fs.open(this.dirPath, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
      try {
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
    }
    return stat;
  }
}

function parseLedger(text: string): Locked<readonly ShadowLedgerEntry[]> {
  if (text === '') return { ok: true, value: [] };
  const lines = text.split('\n');
  const terminated = lines.pop() === '';
  if (!terminated) return { ok: false, reason: 'ledger-malformed', line: lines.length + 1 };
  const entries: ShadowLedgerEntry[] = [];
  for (const [index, line] of lines.entries()) {
    const entry = parseLine(line);
    if (entry === null) return { ok: false, reason: 'ledger-malformed', line: index + 1 };
    if (entry.kind === 'shadow-submitted' && !answersPending(entries, entry)) {
      return { ok: false, reason: 'ledger-malformed', line: index + 1 };
    }
    entries.push(entry);
  }
  return { ok: true, value: entries };
}

function parseLine(line: string): ShadowLedgerEntry | null {
  if (line === '') return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  return parseStoredEntry(raw);
}
