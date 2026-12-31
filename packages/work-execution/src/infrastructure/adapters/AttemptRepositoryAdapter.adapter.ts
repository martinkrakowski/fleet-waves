// @generated adapter scaffold — implemented for migration step 2 (local transactional store).
/**
 * AttemptRepositoryAdapter implements AttemptRepositoryPort
 * (local-transactional-store). A fresh attempt identity is created per dispatch
 * and per fix round; saving over an existing attempt refuses any mutation of
 * immutable identity fields. Records live in memory by default and persist as
 * JSON via atomic temp-file-then-rename writes under an exclusive lock when `stateDir` is configured.
 * With `readOnly` the store never writes: an unreadable file is a read
 * error with no quarantine copy, and every save is refused.
 * With `database` the records live in the `attempt` table of a state database
 * instead, under the same rules.
 * A marker in `attempts.json` (see `store-marker.ts`) says the same of the
 * state directory: the records are in its `work-execution.db`. The file alone
 * decides, on every read and save.
 * While the database's row says shadow, the file stays the truth and each saved
 * record is also written to the database (see `attempt-shadow-writer.ts`).
 */

import { promises as fs, lstatSync, statSync } from 'node:fs';
import * as path from 'node:path';

import type { AttemptKind, AttemptRecord, AttemptRunnerRecord, RunnerKind } from '../../domain/execution-records.js';
import { ATTEMPT_RECORD_SCHEMA_VERSION, laneFolderFormOf, readAttemptHandoff, resumedHeadOf } from '../../domain/execution-records.js';
import { isStoredLaneFolder, readStoredAgyRunFields, readStoredSeatSelection } from '../../domain/execution-record-readers.js';
import {
  AttemptRevisionConflictError,
  type AttemptRepositoryPort,
} from '../../application/ports/out/AttemptRepositoryPort.out-port.js';
import { ATTEMPT_OUTCOMES } from '../../domain/value-objects/AttemptOutcome.vo.js';
import { ATTEMPT_STATES } from '../../domain/value-objects/AttemptState.vo.js';
import { STOP_REASONS } from '../../domain/value-objects/StopReason.vo.js';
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
import {
  listAllAttemptRows,
  listWorktreeAttemptRows,
  readAttemptRow,
  readAttemptStoreStamp,
  readWorkOrderAttemptRows,
  worktreePathKey,
  writeAttemptRow,
  type AttemptRowSource,
  type AttemptStoreStamp,
} from '../state-database/sqlite-attempt-rows.js';
import { writeAttemptShadow } from '../state-database/attempt-shadow-writer.js';
import { StateDatabaseRefusedError } from '../state-database/open-state-connection.js';
import { openStateDatabase, type StateDatabase, type StateStatements } from '../state-database/state-database.js';
import {
  readStoreMarker,
  STATE_DATABASE_FILE_NAME,
  StateStoreMovedRefusedError,
  STORE_MARKER_MAX_BYTES,
} from '../state-database/store-marker.js';
import { ensureWorkExecutionSchema } from '../state-database/work-execution-schema.js';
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
  /**
   * Keep the records in this state database instead of a file; the caller has already prepared
   * its schema, and `filePath` is only used in errors. Cannot be combined with `stateDir`.
   */
  readonly database?: { readonly handle: StateDatabase; readonly filePath: string };
}

/** Identity established at dispatch time; lifecycle fields may change, these may not. */
const immutableAttemptIdentityFields = [
  'workOrderId',
  'kind',
  'fixNumber',
  'priorAttemptId',
  'resumedFromHead',
  'worktreePath',
  'baseCommit',
  'laneFolder',
] as const;

type AttemptIdentityField = (typeof immutableAttemptIdentityFields)[number];

/**
 * The value of one identity field, read as the record carries it. The resumed
 * head is an own key of the record: a record without one carries no head. Of the
 * lane folder only the form is fixed; its commits move on as the lane works.
 */
function identityValue(record: AttemptRecord, field: AttemptIdentityField): unknown {
  if (field === 'resumedFromHead') {
    return resumedHeadOf(record);
  }
  if (field === 'laneFolder') {
    return laneFolderFormOf(record);
  }
  return record[field];
}

type AttemptDatabase = NonNullable<AttemptRepositoryAdapterOptions['database']> & {
  /** Runs first in every transaction and refuses it by throwing. */
  readonly check?: (statements: StateStatements) => void;
};

const SELECT_STORE_STATE =
  'SELECT substr(mode, 1, 16) AS mode, substr(generation, 1, 33) AS generation FROM store_state WHERE store = ?';

/** The database is the truth only while its own row says so, under the generation the marker names. */
function assertSwitched(statements: StateStatements, generation: string): void {
  const row = statements.get(SELECT_STORE_STATE, 'attempts') as { mode?: unknown; generation?: unknown } | undefined;
  if (row?.mode !== 'database') {
    throw new StateStoreMovedRefusedError('not-switched');
  }
  if (row.generation !== generation) {
    throw new StateStoreMovedRefusedError('generation-differs');
  }
}

/** Opens an existing database that already holds a schema; a reader never creates a file or a table. */
function openMovedDatabase(filePath: string, readOnly: boolean): StateDatabase {
  // An empty file is refused before it is opened, because opening it would write its header.
  if (statSync(filePath, { throwIfNoEntry: false })?.size === 0) {
    throw new StateStoreMovedRefusedError('database-empty');
  }
  let handle: StateDatabase;
  try {
    handle = openStateDatabase({ filePath, create: false, readOnly });
  } catch (error) {
    if (error instanceof StateDatabaseRefusedError && error.reason === 'file-missing') {
      throw new StateStoreMovedRefusedError('database-missing');
    }
    throw error;
  }
  try {
    const answer = handle.read((statements) => statements.get('PRAGMA user_version'));
    if ((answer as { user_version?: unknown } | undefined)?.user_version === 0) {
      throw new StateStoreMovedRefusedError('database-empty');
    }
    ensureWorkExecutionSchema(handle);
  } catch (error) {
    handle.close();
    throw error;
  }
  return handle;
}

/**
 * One handle per state directory, generation and access, shared by every adapter of the process with that
 * access: a read-only adapter never reads through a writable handle.
 */
const MOVED_DATABASES = new Map<string, { readonly identity: string; readonly handle: StateDatabase }>();

/**
 * The kept handle, as long as the path still names the file it was opened on. A removed file is refused and a
 * replaced one is opened again: a save through the old handle would reach a file that nothing reads.
 */
function liveHandle(filePath: string, generation: string, readOnly: boolean): StateDatabase {
  const key = JSON.stringify([filePath, generation, readOnly]);
  const status = lstatSync(filePath, { throwIfNoEntry: false, bigint: true });
  const identity = `${status?.dev}:${status?.ino}`;
  const kept = MOVED_DATABASES.get(key);
  if (kept?.identity === identity) return kept.handle;
  MOVED_DATABASES.delete(key);
  kept?.handle.close();
  const handle = openMovedDatabase(filePath, readOnly);
  MOVED_DATABASES.set(key, { identity, handle });
  return handle;
}

function movedDatabase(stateDir: string, generation: string, readOnly: boolean): AttemptDatabase {
  const filePath = path.resolve(stateDir, STATE_DATABASE_FILE_NAME);
  return {
    filePath,
    check: (statements) => assertSwitched(statements, generation),
    // Resolved at each use, so that no `await` lies between looking at the file and the transaction.
    get handle() {
      return liveHandle(filePath, generation, readOnly);
    },
  };
}

/**
 * The generation a marker at `target` names. Anything else, a failed read included, is `undefined`: the file
 * path then reads the file again and judges it.
 */
async function markerGenerationAt(target: string): Promise<string | undefined> {
  try {
    const read = await readBoundedStoreBytes(target, STORE_MARKER_MAX_BYTES);
    if (read.status !== 'ok') return undefined;
    const marker = readStoreMarker(read.bytes, 'attempts');
    return marker.kind === 'marker' ? marker.generation : undefined;
  } catch {
    return undefined;
  }
}

function rowSource(database: AttemptDatabase): AttemptRowSource {
  return { parse: parseVersionedAttemptStateRecord, filePath: database.filePath };
}

export type AttemptStoreStampResult = AttemptStoreStamp | null | undefined;

/** The time one `attemptStoreStamp` call has for opening and reading together. */
const STAMP_BUSY_TIMEOUT_MS = 250;

/**
 * The attempt table's change token when `attempts.json` is a marker, `undefined` when it is not,
 * and `null` when the marker names a database that cannot be read or was not read in time. A dedicated
 * read-only connection keeps the wait for a lock within the tick's budget: it waits only for what is left of it.
 */
export async function attemptStoreStamp(stateDir: string): Promise<AttemptStoreStampResult> {
  const generation = await markerGenerationAt(path.join(stateDir, 'attempts.json'));
  if (generation === undefined) return undefined;
  const filePath = path.resolve(stateDir, STATE_DATABASE_FILE_NAME);
  const deadlineAtMs = Date.now() + STAMP_BUSY_TIMEOUT_MS;
  let handle: StateDatabase | undefined;
  try {
    const status = lstatSync(filePath, { throwIfNoEntry: false });
    if (status === undefined || !status.isFile() || status.size === 0) return null;
    const remaining = deadlineAtMs - Date.now();
    if (remaining <= 0) return null;
    handle = openStateDatabase({ filePath, create: false, readOnly: true, busyTimeoutMs: remaining });
    if (Date.now() >= deadlineAtMs) return null;
    return handle.read((statements) => readAttemptStoreStamp(statements));
  } catch {
    return null;
  } finally {
    try {
      handle?.close();
    } catch {
      // A failed close changes neither the stamp nor the refusal path.
    }
  }
}

interface AttemptStoreTokens {
  readonly before: AttemptStoreStamp | null;
  readonly written: AttemptStoreStamp | null;
}

/** One transaction: the stored row is read, checked by `guardExisting` and written. */
function saveToDatabase(
  database: AttemptDatabase,
  record: AttemptRecord,
  guardExisting: (existing: AttemptRecord) => void,
): AttemptStoreTokens {
  let before: AttemptStoreStamp | null = null;
  let written: AttemptStoreStamp | null = null;
  database.handle.write((statements) => {
    database.check?.(statements);
    before = readAttemptStoreStamp(statements);
    const existing = readAttemptRow(statements, record.id, rowSource(database));
    if (existing !== null) {
      guardExisting(existing);
    }
    writeAttemptRow(statements, normalizeRecord(record));
    written = readAttemptStoreStamp(statements);
  });
  return { before, written };
}

const byCreation = (a: AttemptRecord, b: AttemptRecord): number => a.createdAtIso.localeCompare(b.createdAtIso);
const byNewestUpdate = (a: AttemptRecord, b: AttemptRecord): number => b.updatedAtIso.localeCompare(a.updatedAtIso);

type FieldRule = (value: unknown) => boolean;

const RESERVED_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const REQUIRED_KEYS = ['id', 'workOrderId'] as const;
const ATTEMPT_KINDS: readonly AttemptKind[] = ['initial', 'fix'];

const isString: FieldRule = (value) => typeof value === 'string';
const isStringOrNull: FieldRule = (value) => value === null || isString(value);
const isHex40: FieldRule = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const isCount: FieldRule = (value) => Number.isSafeInteger(value) && (value as number) >= 0;
const isObjectOrNull: FieldRule = (value) => typeof value === 'object' && !Array.isArray(value);
const oneOf = (known: readonly unknown[]): FieldRule => (value) => known.includes(value);

/** The keys that may be absent, each with the rule its value meets when the key is there. */
const OPTIONAL_KEY_RULES: readonly (readonly [string, FieldRule])[] = [
  ['kind', oneOf(ATTEMPT_KINDS)],
  ['state', oneOf(ATTEMPT_STATES)],
  ['outcome', oneOf([null, ...ATTEMPT_OUTCOMES])],
  ['stopReason', oneOf(STOP_REASONS)],
  ['worktreePath', isString],
  ['baseCommit', isString],
  ['createdAtIso', isString],
  ['updatedAtIso', isString],
  ['priorAttemptId', isStringOrNull],
  ['resumedFromHead', isHex40],
  ['sessionId', isStringOrNull],
  ['briefDigest', isStringOrNull],
  ['briefPackagePath', isStringOrNull],
  ['fixNumber', isCount],
  ['dispatchRevision', isCount],
  ['completionReceipt', isObjectOrNull],
  ['artifacts', isObjectOrNull],
  ['usage', isObjectOrNull],
  ['runner', isObjectOrNull],
  ['laneFolder', isStoredLaneFolder],
];

/** The identity rule coupling `resumedFromHead` to a fix attempt with a null prior. */
function brokenAttemptIdentity(candidate: Record<string, unknown>): string | undefined {
  if (Object.hasOwn(candidate, 'resumedFromHead') && candidate.kind !== 'fix') {
    return 'resumedFromHead';
  }
  if (
    candidate.kind === 'fix' &&
    candidate.priorAttemptId === null &&
    !Object.hasOwn(candidate, 'resumedFromHead')
  ) {
    return 'priorAttemptId';
  }
  return undefined;
}

/**
 * The first key of a parsed JSON object that breaks a rule, or `undefined` when none does. Only `id` and
 * `workOrderId` are required; an unknown key is kept, so that an older build can read what a newer one wrote.
 */
function brokenField(candidate: Record<string, unknown>): string | undefined {
  return (
    RESERVED_KEYS.find((key) => Object.hasOwn(candidate, key)) ??
    REQUIRED_KEYS.find((key) => !Object.hasOwn(candidate, key) || !isString(candidate[key])) ??
    brokenAttemptIdentity(candidate) ??
    OPTIONAL_KEY_RULES.find(([key, holds]) => Object.hasOwn(candidate, key) && !holds(candidate[key]))?.[0]
  );
}

function isAttemptRecord(value: unknown): value is AttemptRecord {
  if (typeof value !== 'object' || value === null) return false;
  return brokenField(value as Record<string, unknown>) === undefined;
}

/** A save refused for one field. It names the attempt and the field, never the value. */
class AttemptRecordFieldError extends Error {
  constructor(field: string, attemptId: string | null) {
    const attempt = attemptId === null ? '' : ` on attempt ${attemptId}`;
    super(`Invalid field ${field}${attempt}: the record was not saved`);
    this.name = 'AttemptRecordFieldError';
  }
}

/** A store gives an id back unchanged only when it is non-empty, well-formed text without a NUL character. */
function isStorableId(id: string): boolean {
  return id !== '' && !id.includes('\u0000') && !/\p{Surrogate}/u.test(id);
}

/** The JSON form of a record, which is what the stores write. */
function jsonForm(record: AttemptRecord): Record<string, unknown> {
  return JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
}

/** The read rules applied to what a save would write, so that no save writes what the next read refuses. */
function assertFieldsForSave(record: AttemptRecord): void {
  const written = jsonForm(record);
  const { id, workOrderId } = written;
  if (typeof id !== 'string' || !isStorableId(id)) {
    throw new AttemptRecordFieldError('id', null);
  }
  if (typeof workOrderId !== 'string' || !isStorableId(workOrderId)) {
    throw new AttemptRecordFieldError('workOrderId', id);
  }
  // JSON drops an own `undefined`, so the written form no longer shows it; the readers refuse it as a head.
  if (Object.hasOwn(record, 'resumedFromHead') && record.resumedFromHead === undefined) {
    throw new AttemptRecordFieldError('resumedFromHead', id);
  }
  const field = brokenField(written);
  if (field !== undefined) {
    throw new AttemptRecordFieldError(field, id);
  }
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
 * the `schemaVersion` check runs first, then the body's field rules.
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
  /** Set when the file is a marker: the records are in the database of this generation, and none are here. */
  readonly movedTo?: string;
  /** Each record's JSON text, made on first use, so a copy is one small parse. */
  readonly texts: Map<string, string>;
  /**
   * The snapshot of the bytes the file held before these. A read that began before a save and ends after it holds
   * those older bytes: it uses their snapshot, neither parsing them again nor dropping the newer one. One step only.
   */
  previous?: ParsedSnapshot;
}
/**
 * The last parsed `attempts.json` per file, keyed by the exact bytes it was parsed from. The map is shared and never
 * handed out or mutated: callers get copies. At most a few files are kept.
 */
const PARSED_SNAPSHOTS = new Map<string, ParsedSnapshot>();
const PARSED_SNAPSHOT_LIMIT = 4;

/**
 * Keeps `snapshot` as the last parsed one of `target`, with the one before it, and drops the oldest files past the
 * limit.
 */
function keepSnapshot(target: string, snapshot: ParsedSnapshot): void {
  const previous = PARSED_SNAPSHOTS.get(target);
  if (previous !== undefined) {
    delete previous.previous;
    snapshot.previous = previous;
  }
  PARSED_SNAPSHOTS.delete(target);
  PARSED_SNAPSHOTS.set(target, snapshot);
  while (PARSED_SNAPSHOTS.size > PARSED_SNAPSHOT_LIMIT) {
    const oldest = PARSED_SNAPSHOTS.keys().next().value;
    if (oldest === undefined) break;
    PARSED_SNAPSHOTS.delete(oldest);
  }
}

/** The kept snapshot of exactly these bytes, or `undefined`. */
function snapshotOf(target: string, bytes: Buffer): ParsedSnapshot | undefined {
  const last = PARSED_SNAPSHOTS.get(target);
  return [last, last?.previous].find((snapshot) => snapshot?.bytes.equals(bytes) === true);
}

/**
 * Keeps what a save wrote as the parsed snapshot of exactly those bytes, so the next read does not parse the whole
 * file again. Only the saved record changed, so only it goes through the reader. It carries no file identity: the
 * next read still reads the file and compares every byte, and a write of any other process is parsed as before.
 */
function keepSavedSnapshot(
  target: string,
  bytes: Buffer,
  previous: ParsedSnapshot,
  records: Map<string, AttemptRecord>,
  saved: AttemptRecord,
): void {
  const read = parseVersionedAttemptStateRecord(jsonForm(saved));
  if (read.status !== 'ok') return;
  records.set(saved.id, read.record);
  const texts = new Map(previous.texts);
  texts.delete(saved.id);
  keepSnapshot(target, { bytes, records, texts });
}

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
  private shadowFailuresCount = 0;

  constructor(private readonly options?: AttemptRepositoryAdapterOptions) {
    if (options?.database !== undefined && options.stateDir !== undefined) {
      throw new Error('AttemptRepositoryAdapter takes either a database or a state directory, not both');
    }
    this.changeSignal = options?.changeSignal ?? new NoopChangeSignalAdapter();
    this.maxBytes = options?.maxBytes ?? ATTEMPT_STORE_MAX_BYTES;
  }

  get signalEmitFailures(): number {
    return this.signalEmitFailuresCount;
  }

  /** Saves that reached the file but not the shadow database. */
  get shadowFailures(): number {
    return this.shadowFailuresCount;
  }

  private shadow(stateDir: string, record: AttemptRecord): void {
    if (writeAttemptShadow(stateDir, record).kind === 'failed') {
      this.shadowFailuresCount += 1;
    }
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
    assertFieldsForSave(record);
    const stateDir = this.options?.stateDir;
    const guardExisting = (existing: AttemptRecord): void => {
      // Immutable identity fields are guarded first: a stale revision must
      // never mask an identity mutation.
      const changed = immutableAttemptIdentityFields.filter(
        (field) => identityValue(existing, field) !== identityValue(record, field),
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
      this.saveWithoutFile(record, guardExisting);
      this.signal({ kind: 'attempt', id: record.id, stateFile: null, before: null, written: null });
      return;
    }

    const target = path.join(stateDir, 'attempts.json');
    const lockPath = path.join(stateDir, 'attempts.json.lock');

    const stateFile = path.resolve(target);
    const saveToMoved = (generation: string): AttemptStoreTokens =>
      saveToDatabase(movedDatabase(stateDir, generation, false), record, guardExisting);
    const movedBeforeLock = await markerGenerationAt(target);
    if (movedBeforeLock !== undefined) {
      const moved = saveToMoved(movedBeforeLock);
      this.signal({
        kind: 'attempt',
        id: record.id,
        stateFile,
        before: moved.before,
        written: moved.written,
      });
      return;
    }
    let movedUnderLock: AttemptStoreTokens | undefined;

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
      const current = await this.readRecordsFromDisk(target, 'exact');
      if (current.movedTo !== undefined) {
        movedUnderLock = saveToMoved(current.movedTo);
        return;
      }
      const records = new Map(current.records);
      const existing = records.get(record.id);
      if (existing !== undefined) {
        guardExisting(existing);
      }
      const saved = normalizeRecord(record);
      records.set(record.id, saved);
      const bytes = Buffer.from(`${JSON.stringify([...records.values()], null, 2)}\n`, 'utf8');
      if (bytes.length > this.maxBytes) {
        throw new Error(`attempts.json would exceed ${this.maxBytes} bytes: attempt ${record.id} was not saved`);
      }
      await timeStateWrite('attempts', () => writeBytesAtomically(target, bytes));
      keepSavedSnapshot(target, bytes, current, records, saved);
      try {
        const stat = await fs.stat(target);
        written = { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
      } catch {
        written = null;
      }
      this.shadow(stateDir, saved);
    }));

    if (movedUnderLock !== undefined) {
      this.signal({
        kind: 'attempt',
        id: record.id,
        stateFile,
        before: movedUnderLock.before,
        written: movedUnderLock.written,
      });
      return;
    }
    this.signal({
      kind: 'attempt',
      id: record.id,
      stateFile,
      before,
      written,
    });
  }

  /** The stores with no state file: the database when one is given, else memory. */
  private saveWithoutFile(record: AttemptRecord, guardExisting: (existing: AttemptRecord) => void): void {
    const database = this.options?.database;
    if (database !== undefined) {
      saveToDatabase(database, record, guardExisting);
      return;
    }
    const existing = this.inMemoryRecords.get(record.id);
    if (existing !== undefined) {
      guardExisting(existing);
    }
    this.inMemoryRecords.set(record.id, normalizeRecord(record));
  }

  /** Where this call reads from: a database, the parsed state file, or (neither) memory. */
  private async readSource(): Promise<{ database?: AttemptDatabase; snapshot?: ParsedSnapshot }> {
    const stateDir = this.options?.stateDir;
    if (stateDir === undefined) {
      return { database: this.options?.database };
    }
    const snapshot = await this.readRecordsFromDisk(path.join(stateDir, 'attempts.json'));
    if (snapshot.movedTo === undefined) return { snapshot };
    return { database: movedDatabase(stateDir, snapshot.movedTo, this.options?.readOnly === true) };
  }

  async findAttemptById(attemptId: string): Promise<AttemptRecord | null> {
    const { database, snapshot } = await this.readSource();
    if (database !== undefined) {
      return database.handle.read((statements) => {
        database.check?.(statements);
        return readAttemptRow(statements, attemptId, rowSource(database));
      });
    }
    if (snapshot === undefined) {
      const stored = this.inMemoryRecords.get(attemptId);
      return stored === undefined ? null : copyHandoff(stored);
    }
    const found = snapshot.records.get(attemptId);
    return found === undefined ? null : detach(snapshot, found);
  }

  async listAttemptsByWorkOrder(workOrderId: string): Promise<readonly AttemptRecord[]> {
    const { database, snapshot } = await this.readSource();
    if (database !== undefined) {
      return database.handle
        .read((statements) => {
          database.check?.(statements);
          return readWorkOrderAttemptRows(statements, workOrderId, rowSource(database));
        })
        .sort(byCreation);
    }
    if (snapshot === undefined) {
      return [...this.inMemoryRecords.values()]
        .filter((record) => record.workOrderId === workOrderId)
        .map(copyHandoff)
        .sort(byCreation);
    }
    return [...snapshot.records.values()]
      .filter((record) => record.workOrderId === workOrderId)
      .map((record) => detach(snapshot, record))
      .sort(byCreation);
  }

  /** The attempts recorded for one worktree folder, newest state first. Only these are copied, never the whole store. */
  async listAttemptsByWorktreePath(worktreePath: string): Promise<readonly AttemptRecord[]> {
    const { database, snapshot } = await this.readSource();
    if (database !== undefined) {
      return listWorktreeAttemptRows(database.handle, worktreePath, rowSource(database), database.check).sort(byNewestUpdate);
    }
    const key = worktreePathKey(worktreePath);
    const matches = [...(snapshot?.records ?? this.inMemoryRecords).values()].filter(
      (record) => worktreePathKey(record.worktreePath) === key,
    );
    return matches.map((record) => (snapshot === undefined ? copyHandoff(record) : detach(snapshot, record))).sort(byNewestUpdate);
  }

  async listAllAttempts(): Promise<readonly AttemptRecord[]> {
    const { database, snapshot } = await this.readSource();
    if (database !== undefined) {
      return listAllAttemptRows(database.handle, rowSource(database), database.check).sort(byNewestUpdate);
    }
    if (snapshot === undefined) {
      return [...this.inMemoryRecords.values()].map(copyHandoff).sort(byNewestUpdate);
    }
    return [...snapshot.records.values()].map((record) => detach(snapshot, record)).sort(byNewestUpdate);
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
      const marker = readStoreMarker(buffer, 'attempts');
      if (marker.kind === 'marker') {
        return { bytes: buffer, records: map, texts: new Map(), movedTo: marker.generation };
      }
      const snapshot = snapshotOf(target, buffer);
      if (snapshot !== undefined) {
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
      keepSnapshot(target, parsed);
      return parsed;
    } finally {
      finishRead();
    }
  }
}
