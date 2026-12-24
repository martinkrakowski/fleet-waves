// @generated adapter scaffold — implemented for migration step 2 (local transactional store).
/**
 * AttemptRepositoryAdapter implements AttemptRepositoryPort
 * (local-transactional-store). A fresh attempt identity is created per dispatch
 * and per fix round; saving over an existing attempt refuses any mutation of
 * immutable identity fields. Records live in memory by default and persist as
 * JSON via atomic temp-file-then-rename writes under an exclusive lock when `stateDir` is configured.
 * With `readOnly` the store never writes: an unreadable file is a read
 * error with no quarantine copy, and every save is refused.
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import type { AttemptRecord, AttemptRunnerRecord, RunnerKind } from '../../domain/execution-records.js';
import { ATTEMPT_RECORD_SCHEMA_VERSION, readAttemptHandoff } from '../../domain/execution-records.js';
import { readStoredAgyRunFields, readStoredSeatSelection } from '../../domain/execution-record-readers.js';
import {
  AttemptRevisionConflictError,
  type AttemptRepositoryPort,
} from '../../application/ports/out/AttemptRepositoryPort.out-port.js';
import type { ChangeSignal, ChangeSignalPort } from '../../application/ports/out/ChangeSignalPort.out-port.js';
import { NoopChangeSignalAdapter } from './NoopChangeSignalAdapter.adapter.js';
import {
  assertStoreWritable,
  assertValidSchemaVersionPolicy,
  inspectVersionedRecordListBytes,
  readBoundedStoreBytes,
  readStoreRecordSchemaVersion,
  rejectUnreadableStateFile,
  StateFileUnknownVersionError,
  StateFileUnreadableError,
  StateFileUnreadableReadOnlyError,
  withFileLock,
  writeBytesAtomically,
  type VersionedRecordParseResult,
} from './file-store.js';
import { ATTEMPT_OUTCOMES } from '../../domain/value-objects/AttemptOutcome.vo.js';
import { ATTEMPT_STATES } from '../../domain/value-objects/AttemptState.vo.js';
import { noteStateRead, timeLockWait, timeStateWrite } from './PassPhaseRecorder.adapter.js';

/** The schema-version policy of `attempts.json` (Q5a, D6). */
export const ATTEMPT_STORE_VERSION_POLICY = assertValidSchemaVersionPolicy('attempts.json', {
  writerVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
  acceptedVersions: [1],
});

/**
 * The most bytes of `attempts.json` this store reads or writes (256 MiB, the run journal's own limit). The file
 * grows with every attempt, so the limit stands far above its normal size. `fleet-v2 state compact` shrinks it, but
 * only while it is at most 64 MiB.
 */
export const ATTEMPT_STORE_MAX_BYTES = 256 * 1024 * 1024;

export interface AttemptRepositoryAdapterOptions {
  /** Directory for file-backed JSON persistence; in-memory only when omitted. */
  readonly stateDir?: string;
  /** Emitter for post-save change signals; defaults to a no-op adapter. */
  readonly changeSignal?: ChangeSignalPort;
  /**
   * Read-only (telemetry plan §3.3): an unreadable file is a read error with no quarantine copy
   * (`StateFileUnreadableReadOnlyError`), and every write throws `ReadOnlyStateStoreError`.
   */
  readonly readOnly?: boolean;
  /** The most bytes of `attempts.json` to read or write; defaults to `ATTEMPT_STORE_MAX_BYTES`. */
  readonly maxBytes?: number;
}

/** Identity established at dispatch time; lifecycle fields may change, these may not. */
const immutableAttemptIdentityFields = [
  'workOrderId',
  'kind',
  'fixNumber',
  'priorAttemptId',
  'worktreePath',
  'baseCommit',
] as const;

const RESERVED_RECORD_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

const isString = (value: unknown): boolean => typeof value === 'string';
const isStringOrNull = (value: unknown): boolean => value === null || typeof value === 'string';

/** The keys every writer stamps, each with the rule its stored value must meet. */
const REQUIRED_ATTEMPT_KEY_RULES: ReadonlyArray<readonly [string, (value: unknown) => boolean]> = [
  ['id', isString],
  ['workOrderId', isString],
  ['kind', (value) => value === 'initial' || value === 'fix'],
  ['fixNumber', (value) => Number.isSafeInteger(value) && (value as number) >= 0],
  ['priorAttemptId', isStringOrNull],
  ['worktreePath', isString],
  ['baseCommit', isString],
  ['state', (value) => (ATTEMPT_STATES as readonly unknown[]).includes(value)],
  ['outcome', (value) => value === null || (ATTEMPT_OUTCOMES as readonly unknown[]).includes(value)],
  ['createdAtIso', isString],
  ['updatedAtIso', isString],
];

/** Keys checked only when present; an unknown key is kept so an older build can read a newer one's records. */
const OPTIONAL_ATTEMPT_KEY_RULES: ReadonlyArray<readonly [string, (value: unknown) => boolean]> = [
  ['sessionId', isStringOrNull],
  ['briefDigest', isStringOrNull],
  ['briefPackagePath', isStringOrNull],
  ['dispatchRevision', (value) => Number.isSafeInteger(value) && (value as number) >= 0],
];

function isAttemptRecord(value: unknown): value is AttemptRecord {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (RESERVED_RECORD_KEYS.some((key) => Object.hasOwn(candidate, key))) return false;
  const requiredHold = REQUIRED_ATTEMPT_KEY_RULES.every(
    ([key, holds]) => Object.hasOwn(candidate, key) && holds(candidate[key]),
  );
  return (
    requiredHold &&
    OPTIONAL_ATTEMPT_KEY_RULES.every(([key, holds]) => !Object.hasOwn(candidate, key) || holds(candidate[key]))
  );
}

/**
 * Records persisted before lane O14c1 carry no runner `kind` and always had
 * an opencode port. Reading them normalizes to `kind: 'opencode'` and a
 * `remotePort` of `null` when absent, so downstream code never sees a record
 * without a kind and never crashes on a missing port.
 *
 * Records persisted before the host name existed (lane H3a) normalize the
 * same way: `hostName: null`. Those are legacy records whose ssh alias lives in
 * `host`, and after-dispatch actions apply the legacy rule to them.
 */
/**
 * Normalize a legacy runner block to the canonical shape: absent or unknown
 * `kind` reads as `'opencode'`, absent `remotePort` reads as `null`, and a
 * blank or absent `hostName` reads as `null`.
 */
function normalizeRunner(runner: AttemptRunnerRecord): AttemptRunnerRecord {
  const raw = runner as AttemptRunnerRecord & { kind?: RunnerKind; hostName?: string | null };
  const kind: RunnerKind = raw.kind === 'agy' ? 'agy' : 'opencode';
  const hostName = typeof raw.hostName === 'string' && raw.hostName.trim() !== '' ? raw.hostName : null;
  if (kind === runner.kind && runner.remotePort !== undefined && runner.hostName === hostName) {
    return runner;
  }
  return {
    ...runner,
    kind,
    remotePort: runner.remotePort ?? null,
    hostName,
  };
}

/**
 * Copies the handoff and its nested lane host so a stored record never shares
 * a mutable reference with a caller. Cost: one small fixed-shape object.
 */
function copyHandoff(record: AttemptRecord): AttemptRecord {
  const handoff = record.handoff;
  if (handoff === undefined || handoff === null) {
    return record;
  }
  return { ...record, handoff: { ...handoff, laneHost: { ...handoff.laneHost } } };
}

/**
 * Runs a record's handoff through the reader before anything is written, so a
 * save never persists a value the next read would refuse (and quarantine the
 * store for). The handoff is judged on its JSON form, which is what the store
 * writes: a key holding `undefined` is dropped there, so it is not a reason to
 * refuse. `laneHost.hostName` is a required key of the stored shape, so a
 * missing one is normalised to `null` on save (the reader itself refuses it).
 */
function validateHandoffForSave(record: AttemptRecord): AttemptRecord {
  const handoff = record.handoff;
  if (handoff === undefined || handoff === null) {
    return record;
  }
  let candidate: unknown;
  try {
    candidate = JSON.parse(JSON.stringify(handoff));
  } catch {
    throw new Error(`Invalid handoff on attempt ${record.id}: the record was not saved`);
  }
  if (typeof candidate === 'object' && candidate !== null) {
    const laneHost: unknown = (candidate as { laneHost?: unknown }).laneHost;
    if (typeof laneHost === 'object' && laneHost !== null && !Array.isArray(laneHost)) {
      const host = laneHost as { hostName?: unknown };
      host.hostName = host.hostName ?? null;
    }
  }
  const read = readAttemptHandoff(candidate);
  if (read.kind !== 'valid') {
    throw new Error(`Invalid handoff on attempt ${record.id}: the record was not saved`);
  }
  return { ...record, handoff: read.handoff };
}

/**
 * The same rule for the seat selection: it is judged on its JSON form, and a value the next read would refuse
 * is never saved.
 */
function validateSeatSelectionForSave(record: AttemptRecord): AttemptRecord {
  const selection = record.seatSelection;
  if (selection === undefined || selection === null) {
    return record;
  }
  let candidate: unknown;
  try {
    candidate = JSON.parse(JSON.stringify(selection));
  } catch {
    throw new Error(`Invalid seat selection on attempt ${record.id}: the record was not saved`);
  }
  const read = readStoredSeatSelection(candidate);
  if (!read.ok) {
    throw new Error(`Invalid seat selection on attempt ${record.id}: the record was not saved`);
  }
  return { ...record, seatSelection: read.selection };
}

function normalizeRecord(record: AttemptRecord): AttemptRecord {
  return copyHandoff(normalizeRecordBody(record));
}

function normalizeRecordBody(record: AttemptRecord): AttemptRecord {
  // A missing or non-integer revision reads as 0, so every record coming out
  // of the repository carries an integer revision. Every writer stamps
  // `schemaVersion` (Q5a, D6).
  const revision = Number.isInteger(record.revision) ? record.revision! : 0;
  const stamped: AttemptRecord = { ...record, schemaVersion: ATTEMPT_STORE_VERSION_POLICY.writerVersion };
  const runner = record.runner;
  if (runner === undefined || runner === null) {
    return revision === record.revision ? stamped : { ...stamped, revision };
  }
  const normalizedRunner = normalizeRunner(runner);
  if (normalizedRunner === runner) {
    return revision === record.revision ? stamped : { ...stamped, revision };
  }
  return { ...stamped, revision, runner: normalizedRunner };
}

/**
 * The versioned reader's record parser, shared with `fleet-v2 state check`:
 * the `schemaVersion` check runs first, then the body's identity check.
 */
export function parseVersionedAttemptStateRecord(raw: unknown): VersionedRecordParseResult<AttemptRecord> {
  const versionCheck = readStoreRecordSchemaVersion(raw, ATTEMPT_STORE_VERSION_POLICY);
  if (versionCheck.status !== 'ok') {
    return versionCheck;
  }
  if (!isAttemptRecord(raw)) {
    return { status: 'invalid' };
  }
  // A stored handoff goes through the same reader as `readAttemptRecord`; an
  // invalid value refuses the record rather than being carried through.
  let record: AttemptRecord = raw;
  if (raw.handoff !== undefined) {
    const handoff = readAttemptHandoff(raw.handoff);
    if (handoff.kind === 'invalid') {
      return { status: 'invalid' };
    }
    record = { ...raw, handoff: handoff.kind === 'valid' ? handoff.handoff : null };
  }
  if (raw.seatSelection !== undefined) {
    const seat = readStoredSeatSelection(raw.seatSelection);
    if (!seat.ok) {
      return { status: 'invalid' };
    }
    record = { ...record, seatSelection: seat.selection };
  }
  record = readStoredAgyRunFields(record);
  return { status: 'ok', record: normalizeRecord(record), schemaVersion: versionCheck.schemaVersion };
}

/** The reader's record parser, shared with `fleet-v2 state check`. */
export function parseAttemptStateRecord(raw: unknown): AttemptRecord | undefined {
  const parsed = parseVersionedAttemptStateRecord(raw);
  return parsed.status === 'ok' ? parsed.record : undefined;
}

/** A file's identity: device, inode, size and the nanosecond change and modification times. */
interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

/**
 * A file whose modification and change times were both older than this when it was read is "settled": a read
 * that finds the same identity (device, inode, size, both times to the nanosecond) may use the cached parse
 * without reading the file. Every writer replaces the file by rename, which gives it a new inode and times after
 * this read. A file changed more recently is never trusted by identity (timestamp granularity could hide a second
 * rewrite); it is read and compared byte for byte instead. A read under the write lock never takes the identity
 * shortcut: it always reads the file and compares bytes, because a save rewrites the whole file from what it read.
 */
const SETTLED_AFTER_MS = 2_000;

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

interface ParsedSnapshot {
  readonly bytes: Buffer;
  /** The identity the bytes were read under, and whether the file was old enough to trust it alone. */
  identity?: FileIdentity;
  settled?: boolean;
  readonly records: Map<string, AttemptRecord>;
  /** Each record's JSON text, made on first use, so a copy is one small parse. */
  readonly texts: Map<string, string>;
}
/**
 * The last parsed `attempts.json` per file, keyed by the exact bytes it was parsed from. The map is shared and never
 * handed out or mutated: callers get copies. At most a few files are kept.
 */
const PARSED_SNAPSHOTS = new Map<string, ParsedSnapshot>();
const PARSED_SNAPSHOT_LIMIT = 4;

/** A copy a caller may mutate without reaching the shared snapshot. */
function detach(snapshot: ParsedSnapshot, record: AttemptRecord): AttemptRecord {
  let text = snapshot.texts.get(record.id);
  if (text === undefined) {
    text = JSON.stringify(record);
    snapshot.texts.set(record.id, text);
  }
  return JSON.parse(text) as AttemptRecord;
}

export class AttemptRepositoryAdapter implements AttemptRepositoryPort {
  private readonly inMemoryRecords = new Map<string, AttemptRecord>();
  private readonly changeSignal: ChangeSignalPort;
  private readonly maxBytes: number;
  private signalEmitFailuresCount = 0;

  constructor(private readonly options?: AttemptRepositoryAdapterOptions) {
    this.changeSignal = options?.changeSignal ?? new NoopChangeSignalAdapter();
    this.maxBytes = options?.maxBytes ?? ATTEMPT_STORE_MAX_BYTES;
  }

  get signalEmitFailures(): number {
    return this.signalEmitFailuresCount;
  }

  private signal(sig: ChangeSignal): void {
    try {
      this.changeSignal.emit(sig);
    } catch {
      this.signalEmitFailuresCount += 1;
    }
  }

  async saveAttempt(input: AttemptRecord): Promise<void> {
    assertStoreWritable(this.options?.readOnly === true, 'AttemptRepositoryAdapter');
    const record = validateSeatSelectionForSave(validateHandoffForSave(input));
    const stateDir = this.options?.stateDir;
    const guardExisting = (existing: AttemptRecord): void => {
      // Immutable identity fields are guarded first: a stale revision must
      // never mask an identity mutation.
      const changed = immutableAttemptIdentityFields.filter(
        (field) => existing[field] !== record[field],
      );
      if (changed.length > 0) {
        throw new Error(
          `Immutable attempt identity changed for ${record.id}: ${changed.join(', ')}`,
        );
      }
      // Compare-and-swap: the writer must build on exactly the stored
      // revision, so its revision is stored + 1. Missing revisions on either
      // side count as 0.
      const expected = existing.revision ?? 0;
      const actual = record.revision ?? 0;
      if (actual !== expected + 1) {
        throw new AttemptRevisionConflictError(record.id, expected, actual);
      }
    };

    if (stateDir === undefined) {
      const existing = this.inMemoryRecords.get(record.id);
      if (existing !== undefined) {
        guardExisting(existing);
      }
      this.inMemoryRecords.set(record.id, normalizeRecord(record));
      this.signal({ kind: 'attempt', id: record.id, stateFile: null, before: null, written: null });
      return;
    }

    const target = path.join(stateDir, 'attempts.json');
    const lockPath = path.join(stateDir, 'attempts.json.lock');

    let before: ChangeSignal['before'] = null;
    let written: ChangeSignal['written'] = null;

    await timeLockWait('attempts', (acquired) => withFileLock(lockPath, async () => {
      acquired();
      try {
        const stat = await fs.stat(target);
        before = { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
      } catch {
        before = null;
      }
      const records = new Map((await this.readRecordsFromDisk(target, 'exact')).records);
      const existing = records.get(record.id);
      if (existing !== undefined) {
        guardExisting(existing);
      }
      records.set(record.id, normalizeRecord(record));
      const bytes = Buffer.from(`${JSON.stringify([...records.values()], null, 2)}\n`, 'utf8');
      if (bytes.length > this.maxBytes) {
        throw new Error(`attempts.json would exceed ${this.maxBytes} bytes: attempt ${record.id} was not saved`);
      }
      await timeStateWrite('attempts', () => writeBytesAtomically(target, bytes));
      try {
        const stat = await fs.stat(target);
        written = { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
      } catch {
        written = null;
      }
    }));

    this.signal({
      kind: 'attempt',
      id: record.id,
      stateFile: path.resolve(target),
      before,
      written,
    });
  }

  async findAttemptById(attemptId: string): Promise<AttemptRecord | null> {
    const stateDir = this.options?.stateDir;
    if (stateDir === undefined) {
      const stored = this.inMemoryRecords.get(attemptId);
      return stored === undefined ? null : copyHandoff(stored);
    }
    const target = path.join(stateDir, 'attempts.json');
    const snapshot = await this.readRecordsFromDisk(target);
    const found = snapshot.records.get(attemptId);
    return found === undefined ? null : detach(snapshot, found);
  }

  async listAttemptsByWorkOrder(workOrderId: string): Promise<readonly AttemptRecord[]> {
    const stateDir = this.options?.stateDir;
    if (stateDir === undefined) {
      return [...this.inMemoryRecords.values()]
        .filter((record) => record.workOrderId === workOrderId)
        .map(copyHandoff)
        .sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso));
    }
    const target = path.join(stateDir, 'attempts.json');
    const snapshot = await this.readRecordsFromDisk(target);
    return [...snapshot.records.values()]
      .filter((record) => record.workOrderId === workOrderId)
      .map((record) => detach(snapshot, record))
      .sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso));
  }

  async listAllAttempts(): Promise<readonly AttemptRecord[]> {
    const stateDir = this.options?.stateDir;
    if (stateDir === undefined) {
      return [...this.inMemoryRecords.values()].map(copyHandoff).sort((a, b) =>
        b.updatedAtIso.localeCompare(a.updatedAtIso),
      );
    }
    const target = path.join(stateDir, 'attempts.json');
    const snapshot = await this.readRecordsFromDisk(target);
    return [...snapshot.records.values()].map((record) => detach(snapshot, record)).sort((a, b) =>
      b.updatedAtIso.localeCompare(a.updatedAtIso),
    );
  }

  /** A file that was not read at all: no quarantine copy is made of it, and nothing overwrites it. */
  private refuseUnread(target: string, detail: string): never {
    if (this.options?.readOnly === true) {
      throw new StateFileUnreadableReadOnlyError(target, detail);
    }
    throw new StateFileUnreadableError(target, null, detail, undefined, undefined, false);
  }

  /** `exact`: always read the file and compare its bytes (the read under the write lock). */
  private async readRecordsFromDisk(target: string, mode: 'cached' | 'exact' = 'cached'): Promise<ParsedSnapshot> {
    const map = new Map<string, AttemptRecord>();
    const finishRead = noteStateRead('attempts');
    try {
      let buffer: Buffer;
      let identity: FileIdentity | undefined;
      let settled = false;
      try {
        const statAtMs = Date.now();
        const stat = await fs.stat(target, { bigint: true });
        identity = { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs };
        settled = statAtMs - Number((stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs) / 1_000_000n) > SETTLED_AFTER_MS;
        const trusted = PARSED_SNAPSHOTS.get(target);
        if (mode === 'cached' && trusted?.settled === true && trusted.identity !== undefined && sameIdentity(trusted.identity, identity)) {
          return trusted;
        }
        const read = await readBoundedStoreBytes(target, this.maxBytes);
        if (read.status === 'missing') {
          return { bytes: Buffer.alloc(0), records: map, texts: new Map() };
        }
        if (read.status !== 'ok') {
          return this.refuseUnread(
            target,
            read.status === 'too-large' ? `exceeds ${this.maxBytes} bytes` : 'not a regular file',
          );
        }
        buffer = read.bytes;
      } catch (error: unknown) {
        if (
          typeof error === 'object' &&
          error !== null &&
          (error as { code?: string }).code === 'ENOENT'
        ) {
          return { bytes: Buffer.alloc(0), records: map, texts: new Map() };
        }
        throw error;
      }
      const snapshot = PARSED_SNAPSHOTS.get(target);
      if (snapshot !== undefined && snapshot.bytes.equals(buffer)) {
        snapshot.identity = identity;
        snapshot.settled = settled;
        return snapshot;
      }
      const inspection = inspectVersionedRecordListBytes(buffer, parseVersionedAttemptStateRecord);
      if (inspection.status === 'unknown-version') {
        throw new StateFileUnknownVersionError(target, inspection.recordIndex);
      }
      if (inspection.status === 'unreadable') {
        return rejectUnreadableStateFile(target, inspection.detail, buffer, this.options?.readOnly === true);
      }
      for (const item of inspection.records) {
        map.set(item.id, item);
      }
      const parsed: ParsedSnapshot = { bytes: buffer, identity, settled, records: map, texts: new Map() };
      PARSED_SNAPSHOTS.delete(target);
      PARSED_SNAPSHOTS.set(target, parsed);
      while (PARSED_SNAPSHOTS.size > PARSED_SNAPSHOT_LIMIT) {
        const oldest = PARSED_SNAPSHOTS.keys().next().value;
        if (oldest === undefined) break;
        PARSED_SNAPSHOTS.delete(oldest);
      }
      return parsed;
    } finally {
      finishRead();
    }
  }
}
