/**
 * The JSON state stores work-execution owns, described for `fleet-v2 state`
 * (E1b). Each parser is the one the store's reader uses.
 */
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { types } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';

import { checkJsonDuplicateKeys } from '@fleet/evidence-and-acceptance';
import { createCodec } from '@fleet/shared';

import { stateDatabaseOver, type StateStatements } from '../state-database/state-database.js';
import { installSqliteWarningFilter, loadNodeSqlite } from '../state-database/node-sqlite.js';
import { StateDatabaseRefusedError, stateDatabaseReasonOf } from '../state-database/open-state-connection.js';
import { readAllAttemptRows } from '../state-database/sqlite-attempt-rows.js';
import {
  readStoreMarker,
  STATE_DATABASE_FILE_NAME,
  STORE_MARKER_MAX_BYTES,
  StateStoreMovedRefusedError,
} from '../state-database/store-marker.js';
import { ensureWorkExecutionSchema, StateSchemaRefusedError } from '../state-database/work-execution-schema.js';
import {
  describeJsonlProjection,
  describeRecordGlob,
  describeRecordListStore,
  describeSingleRecordStore,
  describeVersionedRecordListStore,
  inspectVersionedRecordListBytes,
  readBoundedStoreBytes,
  restoreRecordListStore,
  type BoundedStoreReadResult,
  type VersionedRecordParseResult,
  StateFileUnknownVersionError,
  StateFileUnreadableReadOnlyError,
  UNKNOWN_SCHEMA_VERSION_REASON,
  type RestoreStateFileOutcome,
  type SingleRecordInspection,
  type StateFileCheck,
  type StateFileDescriptor,
  type StateFileInspection,
} from './file-store.js';
import {
  detectJournalMode,
  JournalModeError,
  JournalSegmentError,
  readSegment,
  type JournalMode,
  type JournalManifest,
  type SealedSegmentRef,
  type SegmentRead,
} from './journal-segments/index.js';
import {
  readDaemonLeaseRecord,
  readDaemonPauseRecord,
  readDaemonStatusRecord,
  type DaemonLeaseRecord,
  type DaemonPauseRecord,
  type DaemonStatusRecord,
} from '../../domain/daemon-tick.js';
import { readDaemonEventLine } from '../../domain/daemon-events.js';
import { parseVersionedConductorPassTraceStateRecord } from '../../domain/conductor-pass-trace.js';
import { parseVersionedAttemptStateRecord } from './AttemptRepositoryAdapter.adapter.js';
import { ATTEMPT_RECORD_SCHEMA_VERSION } from '../../domain/execution-records.js';
import { parseConductorDriverLeaseStateRecord } from './ConductorDriverLeaseAdapter.adapter.js';
import { parseConductorHaltStateRecord } from './ConductorHaltAdapter.adapter.js';
import { parseKillallHaltMarkerStateRecord } from './KillallHaltMarkerAdapter.adapter.js';
import { parseKillallTrainPauseStateRecord } from './KillallTrainPauseAdapter.adapter.js';
import { inspectSingleLandAdoption } from './LandAdoptionFileRepositoryAdapter.adapter.js';
import { inspectSingleCutoverRecord } from './CutoverRecordRepositoryAdapter.adapter.js';
import { inspectSingleShadowLedger } from './ShadowEvidenceAdapter.adapter.js';
import { inspectSingleShadowAttestations } from './ShadowAttestationAdapter.adapter.js';
import {
  parseVersionedJournalEntryStateRecord,
  parseVersionedReservationStateRecord,
} from './ExecutionJournalAdapter.adapter.js';
import { parseWorkOrderStateRecord } from './WorkOrderRepositoryAdapter.adapter.js';
import { parseVersionedLaneRunStateRecord } from './LaneRunRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter, parseVersionedLaneRunJournalStateRecord } from './LaneRunJournalAdapter.adapter.js';
import { runJournalTailPath } from './run-journal-tail.js';
import { parseVersionedLanePlanStateRecord } from './LanePlanRepositoryAdapter.adapter.js';
import { parseVersionedSeatTicketStateRecord } from './SeatTicketRepositoryAdapter.adapter.js';
import {
  HELD_WORK_ORDERS_FILE,
  duplicateHeldWorkOrderKeyError,
  parseVersionedHeldWorkOrderStateRecord,
} from './HeldWorkOrderRepositoryAdapter.adapter.js';
import type { SeatTicketRecord } from '../../domain/execution-records.js';
import { parseVersionedSeatObservationStateRecord } from './SeatObservationRepositoryAdapter.adapter.js';
import { parseTelemetryDispositionStateRecord } from './TelemetryDispositionAdapter.adapter.js';
import {
  duplicateMergeQueueIdentityListError,
  parseMergeQueueStateRecord,
} from './MergeQueueRepositoryAdapter.adapter.js';
import {
  mergeRecordListError,
  parseVersionedMergeRecordStateRecord,
} from './MergeRecordRepositoryAdapter.adapter.js';

/** A single-record inspection that preserves the daemon readers' unknown-version refusal. */
function inspectSingleDaemonStatusRecord(raw: unknown): SingleRecordInspection<DaemonStatusRecord> {
  const read = readDaemonStatusRecord(raw);
  if (read.ok) {
    return { status: 'ok', record: read.record };
  }
  return read.reason === 'unknown-version'
    ? { status: 'unknown-version', detail: read.error }
    : { status: 'unreadable', detail: read.error };
}

/** A single-record inspection for the pause marker, preserving unknown-version. */
function inspectSingleDaemonPauseRecord(raw: unknown): SingleRecordInspection<DaemonPauseRecord> {
  const read = readDaemonPauseRecord(raw);
  if (read.ok) {
    return { status: 'ok', record: read.record };
  }
  return read.reason === 'unknown-version'
    ? { status: 'unknown-version', detail: read.error }
    : { status: 'unreadable', detail: read.error };
}

/** A single-record inspection for one lease file, preserving unknown-version. */
function inspectSingleDaemonLeaseRecord(raw: unknown): SingleRecordInspection<DaemonLeaseRecord> {
  const read = readDaemonLeaseRecord(raw);
  if (read.ok) {
    return { status: 'ok', record: read.record };
  }
  return read.reason === 'unknown-version'
    ? { status: 'unknown-version', detail: read.error }
    : { status: 'unreadable', detail: read.error };
}

/** The seat ticket reader refuses two records for one (project, role); `state check` must agree. */
function duplicateSeatTicketKeyListError(records: readonly SeatTicketRecord[]): string | undefined {
  const seen = new Set<string>();
  for (const record of records) {
    const key = `${record.projectId}\u0000${record.role}`;
    if (seen.has(key)) {
      return 'duplicate seat ticket key';
    }
    seen.add(key);
  }
  return undefined;
}

export type JournalStoreMode =
  | { readonly kind: 'legacy' }
  | { readonly kind: 'segmented'; readonly journalDir: string; readonly manifest: JournalManifest }
  | { readonly kind: 'conflict'; readonly detail: string };

const SEGMENTED_RESTORE_REFUSAL = 'journal is segmented; use state migrate-journal --rollback instead of state restore';
const SEGMENTED_COMPACT_REFUSAL = 'journal is segmented; compaction of segmented journals is not supported';

const PROTOTYPE_POLLUTING_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Read-only: classify the journal of `stateDir`. A `journal/` directory beside a legacy `journal.json`
 * is a conflict, never legacy; so is any refusal of the mode detector, and a `journal/` that cannot
 * be inspected. Never writes, locks, creates or quarantines anything.
 */
export async function classifyJournalStore(stateDir: string): Promise<JournalStoreMode> {
  let mode: JournalMode;
  try {
    mode = await detectJournalMode(stateDir);
  } catch (error: unknown) {
    if (error instanceof JournalModeError) {
      return { kind: 'conflict', detail: `journal mode refused: ${error.code}` };
    }
    return { kind: 'conflict', detail: 'journal mode could not be read' };
  }
  if (mode.kind === 'segmented') {
    return mode;
  }
  try {
    await fs.lstat(join(stateDir, 'journal'));
    return { kind: 'conflict', detail: 'journal/ sits beside a legacy journal.json' };
  } catch (error: unknown) {
    const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
    if (code === 'ENOENT') {
      return { kind: 'legacy' };
    }
    return { kind: 'conflict', detail: 'journal/ could not be inspected' };
  }
}

/** True when any object or array inside a parsed JSON value has an own key that would pollute a prototype. */
function hasPrototypePollutingKey(root: unknown): boolean {
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null) {
      continue;
    }
    for (const key of Object.keys(value)) {
      if (PROTOTYPE_POLLUTING_KEYS.has(key)) {
        return true;
      }
      pending.push((value as Record<string, unknown>)[key]);
    }
  }
  return false;
}

interface SegmentTally {
  count: number;
  readonly versions: Set<number>;
}

/** Validate one segment's raw records in order; a failure names the record's index in the whole journal. */
function tallySegmentEntries(entries: readonly unknown[], tally: SegmentTally): StateFileInspection | null {
  for (const raw of entries) {
    const index = tally.count;
    if (hasPrototypePollutingKey(raw)) {
      return { status: 'unreadable', detail: 'record has a prototype-polluting key', recordIndex: index };
    }
    const parsed = parseVersionedJournalEntryStateRecord(raw);
    if (parsed.status === 'unknown-version') {
      return {
        status: 'unknown-version',
        detail: `record ${index} has an unsupported schemaVersion (${UNKNOWN_SCHEMA_VERSION_REASON})`,
        recordIndex: index,
      };
    }
    if (parsed.status === 'invalid') {
      return { status: 'unreadable', detail: `record ${index} failed validation`, recordIndex: index };
    }
    tally.versions.add(parsed.schemaVersion);
    tally.count += 1;
  }
  return null;
}

/** A segment read failure as a typed result: the error's code, never its message or path. */
function segmentReadFailure(error: unknown): StateFileInspection {
  const cause = error instanceof JournalSegmentError ? error.cause : error;
  const causeCode = typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
  if (causeCode === 'ENOENT') {
    return { status: 'unreadable', detail: 'segment is missing', recordIndex: null };
  }
  if (error instanceof JournalSegmentError) {
    return { status: 'unreadable', detail: `segment could not be read (${error.code})`, recordIndex: null };
  }
  return { status: 'unreadable', detail: 'segment could not be read (unknown)', recordIndex: null };
}

/**
 * Read-only: validate the sealed segments in manifest order, then the active segment, in one linear
 * pass over every line. A truncated, malformed, mismatched or unreadable segment refuses as
 * `unreadable`, and an unsupported `schemaVersion` as `unknown-version`.
 */
async function inspectSegmentedJournal(journalDir: string, manifest: JournalManifest): Promise<StateFileInspection> {
  const tally: SegmentTally = { count: 0, versions: new Set<number>() };
  const segments: { readonly path: string; readonly sealed: SealedSegmentRef | null }[] = [
    ...manifest.sealed.map((ref) => ({ path: join(journalDir, ref.file), sealed: ref })),
    { path: join(journalDir, manifest.active), sealed: null },
  ];
  for (const segment of segments) {
    let read: SegmentRead;
    try {
      read = await readSegment(segment.path);
    } catch (error: unknown) {
      return segmentReadFailure(error);
    }
    if (read.tornTailBytes > 0) {
      return { status: 'unreadable', detail: 'segment is truncated', recordIndex: tally.count + read.entries.length };
    }
    if (segment.sealed !== null && (read.scannedBytes !== segment.sealed.byteLength || read.entries.length !== segment.sealed.entryCount)) {
      return { status: 'unreadable', detail: 'sealed segment does not match MANIFEST.json', recordIndex: null };
    }
    const failure = tallySegmentEntries(read.entries, tally);
    if (failure !== null) {
      return failure;
    }
  }
  return {
    status: 'ok',
    recordCount: tally.count,
    schemaVersions: [...tally.versions].sort((left, right) => left - right),
  };
}

const RUN_JOURNAL_TAIL_RESTORE_REFUSAL =
  'run-journal.json has a pending tail; run state compact-run-journal first, then restore';

/**
 * The `run-journal.json` descriptor: the snapshot, plus its pending tail. A tail must relate to the snapshot
 * (the reader's own rule); `restore` refuses while one exists, because a restored snapshot would orphan it.
 */
function describeRunJournalStore(): StateFileDescriptor {
  const base = describeVersionedRecordListStore('run-journal.json', parseVersionedLaneRunJournalStateRecord);
  const hasTail = async (stateDir: string): Promise<boolean> =>
    await fs.lstat(runJournalTailPath(join(stateDir, 'run-journal.json'))).then(
      () => true,
      () => false,
    );
  return {
    ...base,
    check: async (stateDir: string): Promise<StateFileCheck> => {
      const snapshot = await base.check(stateDir);
      if (snapshot.result.status !== 'ok' || !(await hasTail(stateDir))) {
        return snapshot;
      }
      try {
        await new LaneRunJournalAdapter({ stateDir, readOnly: true, readCache: false }).listAll();
        return snapshot;
      } catch (error: unknown) {
        if (error instanceof StateFileUnknownVersionError) {
          return { ...snapshot, result: { status: 'unknown-version', detail: error.detail, recordIndex: error.recordIndex } };
        }
        const detail = error instanceof StateFileUnreadableReadOnlyError ? error.detail : 'the tail could not be read';
        return { ...snapshot, result: { status: 'unreadable', detail: `pending tail: ${detail}`, recordIndex: null } };
      }
    },
    // The no-tail check runs inside the lock restore holds, so no append can create a tail between them.
    restore: async (request): Promise<RestoreStateFileOutcome> =>
      restoreRecordListStore('run-journal.json', base.inspect, request, 'run-journal.json', async () =>
        (await hasTail(request.stateDir)) ? RUN_JOURNAL_TAIL_RESTORE_REFUSAL : null,
      ),
  };
}

/**
 * The `journal.json` descriptor: the legacy record list, plus the segmented layout. Segmented and
 * conflicting journals never report `ok` as a legacy array, and `restore` and `compact` refuse them.
 */
function describeJournalJsonStore(): StateFileDescriptor {
  const legacy = describeVersionedRecordListStore('journal.json', parseVersionedJournalEntryStateRecord);
  const legacyCompact = legacy.compact;
  return {
    ...legacy,
    check: async (stateDir: string): Promise<StateFileCheck> => {
      const base = await legacy.check(stateDir);
      const mode = await classifyJournalStore(stateDir);
      if (mode.kind === 'legacy') {
        return base;
      }
      if (mode.kind === 'conflict') {
        return { ...base, result: { status: 'unreadable', detail: mode.detail, recordIndex: null } };
      }
      return { ...base, result: await inspectSegmentedJournal(mode.journalDir, mode.manifest) };
    },
    restore: async (request): Promise<RestoreStateFileOutcome> => {
      const mode = await classifyJournalStore(request.stateDir);
      return mode.kind === 'legacy' ? legacy.restore(request) : { status: 'refused', reason: SEGMENTED_RESTORE_REFUSAL };
    },
    compact:
      legacyCompact === undefined
        ? undefined
        : async (request) => {
            const mode = await classifyJournalStore(request.stateDir);
            return mode.kind === 'legacy'
              ? legacyCompact(request)
              : { status: 'refused', reason: SEGMENTED_COMPACT_REFUSAL };
          },
  };
}

/**
 * The per-PR adoption directory as a glob store whose directory is lstat-ed first: a symlink or a
 * non-directory reports unreadable and is never listed, so `state check` cannot call a store readable
 * by following a link out of the state directory.
 */
function describeLandAdoptionStore(): StateFileDescriptor {
  const inner = describeRecordGlob('land-adoptions', (raw) => inspectSingleLandAdoption(raw, (value) => types.isProxy(value)));
  return {
    ...inner,
    check: async (stateDir: string) => {
      const dirPath = join(stateDir, 'land-adoptions');
      try {
        if (!(await fs.lstat(dirPath)).isDirectory()) {
          return {
            basename: inner.basename,
            filePath: dirPath,
            result: { status: 'unreadable', detail: 'land-adoptions is not a plain directory', recordIndex: null },
            quarantineCopies: [],
          };
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return {
            basename: inner.basename,
            filePath: dirPath,
            result: { status: 'unreadable', detail: 'land-adoptions cannot be inspected', recordIndex: null },
            quarantineCopies: [],
          };
        }
      }
      if (await containsLinkEntry(dirPath)) {
        return {
          basename: inner.basename,
          filePath: dirPath,
          result: { status: 'unreadable', detail: 'land-adoptions holds a symlinked entry', recordIndex: null },
          quarantineCopies: [],
        };
      }
      return inner.check(stateDir);
    },
  };
}

/** True when an entry of `dirPath`, or of a real directory one level below it, is not a plain file or directory (lstat). */
async function containsLinkEntry(dirPath: string): Promise<boolean> {
  let entries: string[];
  try {
    entries = await fs.readdir(dirPath);
  } catch {
    return false;
  }
  for (const entry of entries) {
    const entryPath = join(dirPath, entry);
    let stat;
    try {
      stat = await fs.lstat(entryPath);
    } catch {
      return true;
    }
    if (stat.isSymbolicLink()) {
      return true;
    }
    if (stat.isDirectory() && (await containsLinkEntry(entryPath))) {
      return true;
    }
  }
  return false;
}

/**
 * The generation named by a marker in `attempts.json`, or `undefined` when the file is not a marker. A file
 * that cannot be read is not one either; the store's own check judges it.
 */
export async function readAttemptStoreMarker(stateDir: string): Promise<string | undefined> {
  try {
    const read = await readBoundedStoreBytes(join(stateDir, 'attempts.json'), STORE_MARKER_MAX_BYTES);
    if (read.status !== 'ok') return undefined;
    const marker = readStoreMarker(read.bytes, 'attempts');
    return marker.kind === 'marker' ? marker.generation : undefined;
  } catch {
    return undefined;
  }
}

/** What `attempts.json` holds with respect to a moved attempt store. */
export type AttemptStoreMarkerInspection =
  | { readonly kind: 'marker'; readonly generation: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'unreadable' };

const ATTEMPT_STORE_NONE: AttemptStoreMarkerInspection = { kind: 'none' };
const ATTEMPT_STORE_UNREADABLE: AttemptStoreMarkerInspection = { kind: 'unreadable' };

/** Rejects reserved keys in any record-list element before its `schemaVersion` is looked at. */
const ATTEMPT_ENTRY_CODEC = createCodec(
  'attempt-store-entry',
  { kind: 'open-object', fields: {} },
  { isProxy: types.isProxy },
);

/** The exact one-element marker shape written by `formatStoreMarker`. */
const ATTEMPT_MARKER_CODEC = createCodec(
  'attempt-store-marker-entry',
  {
    kind: 'object',
    exact: true,
    fields: {
      schemaVersion: { kind: 'literal', value: 'database' },
      database: { kind: 'literal', value: STATE_DATABASE_FILE_NAME },
      store: { kind: 'literal', value: 'attempts' },
      generation: { kind: 'string', maxLength: 32, pattern: '^[0-9a-f]{32}$' },
    },
  },
  { isProxy: types.isProxy },
);

/**
 * A marker is an entry whose own `schemaVersion` is `database`; no other key makes an entry a marker.
 * A record that names a database, a store or a generation under another schema version is a record,
 * so the file that holds it is a record list (`none`) and not a damaged marker (`unreadable`).
 */
function isMarkerLike(record: Record<string, unknown>): boolean {
  return Object.hasOwn(record, 'schemaVersion') && record['schemaVersion'] === 'database';
}

interface AttemptEntryScan {
  entries: number;
  sawMarkerLike: boolean;
  damaged: boolean;
  generation: string | undefined;
}

function scanAttemptEntry(raw: unknown, scan: AttemptEntryScan): VersionedRecordParseResult<unknown> {
  scan.entries += 1;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'ok', record: raw, schemaVersion: 1 };
  }
  const entry = ATTEMPT_ENTRY_CODEC.decode(raw);
  if (!entry.ok) {
    scan.damaged = true;
    return { status: 'invalid' };
  }
  if (!isMarkerLike(raw as Record<string, unknown>)) {
    return { status: 'ok', record: entry.value, schemaVersion: 1 };
  }
  scan.sawMarkerLike = true;
  const marker = ATTEMPT_MARKER_CODEC.decode(raw);
  if (!marker.ok) {
    scan.damaged = true;
    return { status: 'invalid' };
  }
  scan.generation = marker.value.generation;
  return { status: 'ok', record: marker.value, schemaVersion: 1 };
}

function inspectAttemptStoreBytes(bytes: Buffer): AttemptStoreMarkerInspection {
  if (bytes.length === 0) return ATTEMPT_STORE_UNREADABLE;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return ATTEMPT_STORE_UNREADABLE;
  }
  if (!checkJsonDuplicateKeys(text, STORE_MARKER_MAX_BYTES).ok) return ATTEMPT_STORE_UNREADABLE;
  // The store's record-list parser decodes the bytes once; each element is then checked by the codecs above.
  const scan: AttemptEntryScan = { entries: 0, sawMarkerLike: false, damaged: false, generation: undefined };
  const list = inspectVersionedRecordListBytes(bytes, (raw) => scanAttemptEntry(raw, scan));
  if (list.status !== 'ok' || scan.damaged) return ATTEMPT_STORE_UNREADABLE;
  if (!scan.sawMarkerLike) return ATTEMPT_STORE_NONE;
  if (scan.entries !== 1 || scan.generation === undefined) return ATTEMPT_STORE_UNREADABLE;
  return { kind: 'marker', generation: scan.generation };
}

/**
 * Tells an exact marker apart from an ordinary record list and from a file that
 * can be neither. A missing file or a regular file above the marker byte limit
 * is a record list (`none`); a link, a non-regular file, a read failure or any
 * damaged marker-like file is `unreadable` and never read as "no marker".
 */
export async function inspectAttemptStoreMarker(stateDir: string): Promise<AttemptStoreMarkerInspection> {
  let read: BoundedStoreReadResult;
  try {
    read = await readBoundedStoreBytes(join(stateDir, 'attempts.json'), STORE_MARKER_MAX_BYTES);
  } catch {
    return ATTEMPT_STORE_UNREADABLE;
  }
  if (read.status === 'missing') return ATTEMPT_STORE_NONE;
  if (read.status === 'not-regular-file') return ATTEMPT_STORE_UNREADABLE;
  if (read.status === 'too-large') return ATTEMPT_STORE_NONE;
  return inspectAttemptStoreBytes(read.bytes);
}

const MOVED_CHECK_BUSY_TIMEOUT_MS = 5_000;

const SELECT_ATTEMPT_STORE_STATE =
  "SELECT substr(mode, 1, 16) AS mode, substr(generation, 1, 33) AS generation FROM store_state WHERE store = 'attempts'";

/** The database holds the store only while its row says so, under the generation the marker names. */
function assertRowMatches(statements: StateStatements, generation: string): void {
  const row = statements.get(SELECT_ATTEMPT_STORE_STATE) as { mode?: unknown; generation?: unknown } | undefined;
  if (row?.mode !== 'database') throw new StateStoreMovedRefusedError('not-switched');
  if (row.generation !== generation) throw new StateStoreMovedRefusedError('generation-differs');
}

/** Exactly one row holding the text `ok`; the limit of 2 is enough to tell that from anything else. */
function isIntact(connection: DatabaseSync): boolean {
  const rows = connection.prepare('PRAGMA integrity_check(2)').all() as { integrity_check?: unknown }[];
  return rows.length === 1 && rows[0]?.integrity_check === 'ok';
}

/** A read-only connection: it cannot create the file, change its journal mode or write a schema. */
function openReadOnly(filePath: string): DatabaseSync {
  installSqliteWarningFilter();
  const sqlite = loadNodeSqlite();
  if (sqlite === null) throw new StateDatabaseRefusedError('sqlite-missing', filePath);
  return new sqlite.DatabaseSync(filePath, { readOnly: true, timeout: MOVED_CHECK_BUSY_TIMEOUT_MS });
}

/** How many records a moved store holds, every row read through the store's parser. */
function countMovedAttempts(filePath: string, generation: string): number {
  const connection = openReadOnly(filePath);
  try {
    if (!isIntact(connection)) throw new StateDatabaseRefusedError('file-damaged', filePath);
    const database = stateDatabaseOver(connection, filePath);
    const version = database.read((statements) => statements.get('PRAGMA user_version'));
    // Version 0 would ask the schema check to create the tables.
    if ((version as { user_version?: unknown } | undefined)?.user_version === 0) {
      throw new StateSchemaRefusedError('schema-version-unknown');
    }
    // With a version set this only reads.
    ensureWorkExecutionSchema(database);
    return database.read((statements) => {
      assertRowMatches(statements, generation);
      return readAllAttemptRows(statements, { parse: parseVersionedAttemptStateRecord, filePath }).length;
    });
  } finally {
    connection.close();
  }
}

/** The named reason a moved store was refused, or `null` when its rows are what failed. */
function movedRefusalOf(error: unknown): string | null {
  const named =
    error instanceof StateStoreMovedRefusedError ||
    error instanceof StateDatabaseRefusedError ||
    error instanceof StateSchemaRefusedError;
  return named ? error.reason : stateDatabaseReasonOf(error);
}

const unreadableStore = (detail: string): StateFileInspection => ({ status: 'unreadable', detail, recordIndex: null });

/** What a marker's database answers: the record count, or why the moved store cannot be read. Creates no database. */
async function inspectMovedAttempts(stateDir: string, generation: string): Promise<StateFileInspection> {
  const filePath = resolve(stateDir, STATE_DATABASE_FILE_NAME);
  const status = await fs.lstat(filePath).catch(() => null);
  if (status === null) return unreadableStore('the database is missing');
  // Opening an empty file would write to it.
  if (!status.isFile() || status.size === 0) return unreadableStore('the database is empty or not a file');
  if ((status.mode & 0o7777) !== 0o600) return unreadableStore('the database was refused (file-permissions)');
  try {
    const recordCount = countMovedAttempts(filePath, generation);
    return { status: 'ok', recordCount, schemaVersions: recordCount === 0 ? [] : [ATTEMPT_RECORD_SCHEMA_VERSION] };
  } catch (error) {
    const reason = movedRefusalOf(error);
    return unreadableStore(
      reason === null ? 'the database rows could not be read' : `the database was refused (${reason})`,
    );
  }
}

/** The `attempts.json` descriptor: the record list, or the database a marker in it points at. */
function describeAttemptStore(): StateFileDescriptor {
  const base = describeVersionedRecordListStore('attempts.json', parseVersionedAttemptStateRecord);
  return {
    ...base,
    check: async (stateDir: string): Promise<StateFileCheck> => {
      const file = await base.check(stateDir);
      const generation = await readAttemptStoreMarker(stateDir);
      return generation === undefined ? file : { ...file, result: await inspectMovedAttempts(stateDir, generation) };
    },
  };
}

export const WORK_EXECUTION_STATE_FILES: readonly StateFileDescriptor[] = [
  describeRecordListStore('work-orders.json', parseWorkOrderStateRecord),
  describeAttemptStore(),
  describeJournalJsonStore(),
  describeVersionedRecordListStore('reservations.json', parseVersionedReservationStateRecord),
  describeVersionedRecordListStore('lane-runs.json', parseVersionedLaneRunStateRecord),
  describeRecordListStore('conductor-driver-lease.json', parseConductorDriverLeaseStateRecord),
  describeRecordListStore('conductor-halt.json', parseConductorHaltStateRecord),
  describeRunJournalStore(),
  describeVersionedRecordListStore('lane-plans.json', parseVersionedLanePlanStateRecord),
  describeRecordListStore('telemetry-dispositions.json', parseTelemetryDispositionStateRecord),
  describeVersionedRecordListStore('conductor-passes.json', parseVersionedConductorPassTraceStateRecord),
  describeSingleRecordStore('daemon/status.json', inspectSingleDaemonStatusRecord),
  describeSingleRecordStore('daemon/paused.json', inspectSingleDaemonPauseRecord),
  describeRecordGlob('daemon/leases', inspectSingleDaemonLeaseRecord),
  describeJsonlProjection('daemon/events.jsonl', readDaemonEventLine),
  describeRecordListStore('merge-queue.json', parseMergeQueueStateRecord, duplicateMergeQueueIdentityListError),
  describeRecordListStore('killall-halt.json', parseKillallHaltMarkerStateRecord),
  describeRecordListStore('killall-train-pause.json', parseKillallTrainPauseStateRecord),
  describeVersionedRecordListStore(
    'seat-tickets.json',
    parseVersionedSeatTicketStateRecord,
    duplicateSeatTicketKeyListError,
  ),
  describeVersionedRecordListStore('seat-observations.json', parseVersionedSeatObservationStateRecord),
  describeVersionedRecordListStore('merge-records.json', parseVersionedMergeRecordStateRecord, mergeRecordListError),
  describeVersionedRecordListStore(
    HELD_WORK_ORDERS_FILE,
    parseVersionedHeldWorkOrderStateRecord,
    (records) => duplicateHeldWorkOrderKeyError(records) ?? undefined,
  ),
  describeSingleRecordStore('cutover.json', inspectSingleCutoverRecord),
  describeSingleRecordStore('cutover-shadow.json', inspectSingleShadowLedger),
  describeSingleRecordStore('cutover-shadow-attestations.json', inspectSingleShadowAttestations),
  describeLandAdoptionStore(),
];
