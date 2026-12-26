/**
 * Moves an attempt store that is in shadow over to the state database: the two
 * sides are verified under the lock of `attempts.json`, the file's bytes are
 * kept in quarantine, the database row is set to `database` and the file is
 * replaced by the store marker.
 *
 * A switch that stopped between the last two steps leaves a `database` row
 * beside a file that is no marker. The next switch puts the row back to
 * `shadow`, provided the file holds every row at its revision or a later one.
 *
 * The file, the lease, the error lines and the rows come from disk and pass the
 * stores' own bounded readers and parsers. Results carry reason codes and
 * counts, never a path or record text.
 */

import { randomBytes } from 'node:crypto';
import { lstatSync, statSync } from 'node:fs';
import * as path from 'node:path';

import type { AttemptRecord } from '../../domain/execution-records.js';
import { isLeaseLapsed } from '../../domain/lane-run-lease.js';
import {
  ATTEMPT_STORE_MAX_BYTES,
  parseVersionedAttemptStateRecord,
} from '../adapters/AttemptRepositoryAdapter.adapter.js';
import { ConductorDriverLeaseAdapter } from '../adapters/ConductorDriverLeaseAdapter.adapter.js';
import {
  FileLockTimeoutError,
  inspectVersionedRecordListBytes,
  keepQuarantineCopy,
  readBoundedStoreBytes,
  StateFileUnknownVersionError,
  StateFileUnreadableError,
  withFileLock,
  writeBytesAtomically,
} from '../adapters/file-store.js';
import { SHADOW_ERROR_FILE_MAX_BYTES, SHADOW_ERROR_FILE_NAME } from './attempt-shadow-writer.js';
import { StateDatabaseRefusedError } from './open-state-connection.js';
import { readAllAttemptRows, type AttemptRowSource } from './sqlite-attempt-rows.js';
import { openStateDatabase, type StateDatabase, type StateStatements } from './state-database.js';
import {
  formatStoreMarker,
  readStoreMarker,
  STATE_DATABASE_FILE_NAME,
  STORE_MARKER_MAX_BYTES,
} from './store-marker.js';
import { ensureWorkExecutionSchema, StateSchemaRefusedError } from './work-execution-schema.js';

export interface SwitchAttemptStoreOptions {
  /** The time the driver lease is judged at and the row is stamped with; defaults to now. */
  readonly nowIso?: string;
  /** Test seam: runs between the database update and the write of the marker. */
  readonly afterDatabaseUpdate?: () => void;
}

export type AttemptSwitchResult =
  | { readonly ok: true; readonly records: number; readonly generation: string; readonly backupName: string | null }
  | { readonly ok: false; readonly reason: string };

const SELECT_STATE =
  'SELECT substr(mode, 1, 16) AS mode, generation, changed_at FROM store_state WHERE store = ?';
const UPDATE_STATE = 'UPDATE store_state SET mode = ?, generation = ?, changed_at = ? WHERE store = ?';

class Refused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

interface StoreState {
  readonly mode: unknown;
  readonly generation: unknown;
  readonly changed_at: unknown;
}

interface FileSide {
  readonly records: Map<string, AttemptRecord>;
  /** The exact bytes of the file, or `null` when there is none. */
  readonly bytes: Buffer | null;
}

const databasePath = (stateDir: string): string => path.resolve(stateDir, STATE_DATABASE_FILE_NAME);

function byId(records: readonly AttemptRecord[]): Map<string, AttemptRecord> {
  const map = new Map<string, AttemptRecord>();
  for (const record of records) {
    if (map.has(record.id)) throw new Refused('duplicate-id');
    map.set(record.id, record);
  }
  return map;
}

async function readFileSide(stateDir: string): Promise<FileSide> {
  const target = path.join(stateDir, 'attempts.json');
  const read = await readBoundedStoreBytes(target, ATTEMPT_STORE_MAX_BYTES).catch(() => {
    throw new Refused('file-unreadable');
  });
  if (read.status === 'missing') return { records: new Map(), bytes: null };
  if (read.status !== 'ok') throw new Refused('file-unreadable');
  if (readStoreMarker(read.bytes, 'attempts').kind === 'marker') throw new Refused('already-switched');
  const inspection = inspectVersionedRecordListBytes(read.bytes, parseVersionedAttemptStateRecord);
  if (inspection.status === 'unknown-version') throw new Refused('unknown-version');
  if (inspection.status !== 'ok') throw new Refused('file-unreadable');
  return { records: byId(inspection.records), bytes: read.bytes };
}

function stateOf(statements: StateStatements): StoreState {
  const row = statements.get(SELECT_STATE, 'attempts') as StoreState | undefined;
  if (row === undefined) throw new Refused('no-shadow');
  if (row.mode === 'database') throw new Refused('already-switched');
  if (row.mode !== 'shadow') throw new Refused('no-shadow');
  return row;
}

/** True when there is a database file that could hold a row; an empty one would be written by opening it. */
function hasDatabaseFile(stateDir: string): boolean {
  try {
    if (statSync(stateDir, { throwIfNoEntry: false })?.isDirectory() !== true) return false;
    const status = lstatSync(databasePath(stateDir), { throwIfNoEntry: false });
    return status !== undefined && !(status.isFile() && status.size === 0);
  } catch {
    throw new Refused('file-unreadable');
  }
}

/** Refuses a database without the schema; no table is ever created. */
function assertSchema(database: StateDatabase): void {
  const version = database.read((statements) => statements.get('PRAGMA user_version'));
  if ((version as { user_version?: unknown } | undefined)?.user_version === 0) throw new Refused('no-shadow');
  ensureWorkExecutionSchema(database);
}

const rowSource = (stateDir: string): AttemptRowSource => ({
  parse: parseVersionedAttemptStateRecord,
  filePath: databasePath(stateDir),
});

/** The rows of a store whose row is not `database`. */
function readShadowRows(database: StateDatabase, stateDir: string): Map<string, AttemptRecord> {
  const source = rowSource(stateDir);
  const rows = database.read((statements) => {
    stateOf(statements);
    return readAllAttemptRows(statements, source);
  });
  return byId(rows);
}

/** A record as text with sorted keys, so that only the values decide equality. */
function sortedForm(record: AttemptRecord): string {
  return JSON.stringify(record, (_key, value: unknown) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));
  });
}

/** True when both sides hold the same ids and every record is equal. */
function sameRecords(file: Map<string, AttemptRecord>, rows: Map<string, AttemptRecord>): boolean {
  if (file.size !== rows.size) return false;
  return [...file].every(([id, record]) => {
    const row = rows.get(id);
    return row !== undefined && sortedForm(row) === sortedForm(record);
  });
}

/** True when the file's copy of a row is a later revision of it, or the same record. */
function fileCovers(inFile: AttemptRecord | undefined, row: AttemptRecord): boolean {
  if (inFile === undefined) return false;
  const ahead = (inFile.revision ?? 0) - (row.revision ?? 0);
  return ahead > 0 || (ahead === 0 && sortedForm(inFile) === sortedForm(row));
}

/**
 * Called when the file is no marker. A `database` row beside it is a switch that did not finish: it goes back to
 * `shadow` when the file is at least as new as every row, and nothing changes otherwise.
 */
function reopenInterruptedSwitch(
  database: StateDatabase,
  stateDir: string,
  file: Map<string, AttemptRecord>,
  nowIso: string,
): void {
  database.write((statements) => {
    const row = statements.get(SELECT_STATE, 'attempts') as StoreState | undefined;
    if (row?.mode !== 'database') return;
    const rows = readAllAttemptRows(statements, rowSource(stateDir));
    if (!rows.every((entry) => fileCovers(file.get(entry.id), entry))) {
      throw new Refused('interrupted-switch-ambiguous');
    }
    statements.run(UPDATE_STATE, 'shadow', row.generation, nowIso, 'attempts');
  });
}

async function assertNoShadowErrors(stateDir: string): Promise<void> {
  // The writer stops appending at its limit; twice that leaves room for the line that crossed it.
  const limit = 2 * SHADOW_ERROR_FILE_MAX_BYTES;
  const read = await readBoundedStoreBytes(path.join(stateDir, SHADOW_ERROR_FILE_NAME), limit).catch(() => {
    throw new Refused('shadow-errors-present');
  });
  if (read.status === 'missing') return;
  if (read.status !== 'ok' || read.bytes.length > 0) throw new Refused('shadow-errors-present');
}

async function assertDriverStopped(stateDir: string, nowIso: string): Promise<void> {
  const lease = await new ConductorDriverLeaseAdapter({ stateDir, readOnly: true }).read().catch(() => {
    throw new Refused('lease-unreadable');
  });
  if (!isLeaseLapsed(lease, nowIso)) throw new Refused('driver-live');
}

/** Keeps the bytes of the file in the quarantine folder and returns the copy's name. */
async function keepBackup(stateDir: string, bytes: Buffer): Promise<string> {
  try {
    const folder = lstatSync(path.join(stateDir, 'quarantine'), { throwIfNoEntry: false });
    if (folder !== undefined && !folder.isDirectory()) throw new Refused('backup-failed');
    const copy = await keepQuarantineCopy(path.join(stateDir, 'attempts.json'), bytes);
    return path.basename(copy.quarantinePath);
  } catch {
    throw new Refused('backup-failed');
  }
}

/** Sets the row to `database` in one transaction and returns what it held before. */
function markSwitched(database: StateDatabase, generation: string, nowIso: string): StoreState {
  return database.write((statements) => {
    const prior = stateOf(statements);
    statements.run(UPDATE_STATE, 'database', generation, nowIso, 'attempts');
    return prior;
  });
}

/** Best effort: the refusal that follows is reported whether or not this write lands. */
function restoreShadow(database: StateDatabase, prior: StoreState): void {
  try {
    database.write((statements) => {
      statements.run(UPDATE_STATE, 'shadow', prior.generation, prior.changed_at, 'attempts');
    });
  } catch {
    // The caller already refuses.
  }
}

/** True when the file is the marker of this generation; any doubt is `false`. */
async function isMarkerInPlace(target: string, generation: string): Promise<boolean> {
  try {
    const read = await readBoundedStoreBytes(target, STORE_MARKER_MAX_BYTES);
    if (read.status !== 'ok') return false;
    const marker = readStoreMarker(read.bytes, 'attempts');
    return marker.kind === 'marker' && marker.generation === generation;
  } catch {
    return false;
  }
}

async function writeMarker(
  database: StateDatabase,
  stateDir: string,
  nowIso: string,
  afterDatabaseUpdate: (() => void) | undefined,
): Promise<string> {
  const generation = randomBytes(16).toString('hex');
  const prior = markSwitched(database, generation, nowIso);
  const target = path.join(stateDir, 'attempts.json');
  try {
    afterDatabaseUpdate?.();
    await writeBytesAtomically(target, formatStoreMarker('attempts', generation));
  } catch {
    // The write can fail after its rename; the marker then stands and the row must stay `database`.
    if (await isMarkerInPlace(target, generation)) return generation;
    restoreShadow(database, prior);
    throw new Refused('marker-write-failed');
  }
  return generation;
}

/** The whole switch, while the caller holds the lock of `attempts.json`. */
async function switchUnderLock(
  stateDir: string,
  nowIso: string,
  options: SwitchAttemptStoreOptions,
): Promise<AttemptSwitchResult> {
  await assertDriverStopped(stateDir, nowIso);
  const file = await readFileSide(stateDir);
  const database = openStateDatabase({ filePath: databasePath(stateDir), create: false });
  try {
    assertSchema(database);
    reopenInterruptedSwitch(database, stateDir, file.records, nowIso);
    if (!sameRecords(file.records, readShadowRows(database, stateDir))) throw new Refused('stores-differ');
    await assertNoShadowErrors(stateDir);
    const backupName = file.bytes === null ? null : await keepBackup(stateDir, file.bytes);
    const generation = await writeMarker(database, stateDir, nowIso, options.afterDatabaseUpdate);
    return { ok: true, records: file.records.size, generation, backupName };
  } finally {
    database.close();
  }
}

function reasonOf(error: unknown): string {
  if (error instanceof Refused) return error.reason;
  if (error instanceof StateDatabaseRefusedError || error instanceof StateSchemaRefusedError) return error.reason;
  if (error instanceof FileLockTimeoutError) return 'lock-timeout';
  if (error instanceof StateFileUnreadableError || error instanceof StateFileUnknownVersionError) {
    return 'row-unreadable';
  }
  return 'failed';
}

/**
 * Switches a shadow attempt store to the state database. It refuses while the
 * conductor driver lease is live and unless both sides hold the same records
 * with no shadow error line. Running it again recovers an interrupted switch.
 */
export async function switchAttemptStoreToDatabase(
  stateDir: string,
  options: SwitchAttemptStoreOptions = {},
): Promise<AttemptSwitchResult> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  try {
    // Both are asked before the lock is taken, because taking it would create files and a missing directory.
    await assertDriverStopped(stateDir, nowIso);
    if (!hasDatabaseFile(stateDir)) return { ok: false, reason: 'no-shadow' };
    return await withFileLock(path.join(stateDir, 'attempts.json.lock'), () =>
      switchUnderLock(stateDir, nowIso, options),
    );
  } catch (error) {
    return { ok: false, reason: reasonOf(error) };
  }
}
