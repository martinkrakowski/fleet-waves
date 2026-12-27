/**
 * Moves a switched attempt store back to `attempts.json`: under the lock of that
 * file the rows are exported and the database row is set to `shadow` in one
 * transaction, then the file replaces the store marker.
 *
 * The row keeps the marker's generation. A marker beside a `shadow` row of its
 * own generation is therefore an interrupted rollback, and a rerun completes it:
 * nothing can save a record while the store is in that state.
 *
 * The marker, the lease and the rows come from disk and pass the stores' own
 * bounded readers and parsers. Results carry reason codes and counts, never a
 * path or record text.
 */

import { lstatSync } from 'node:fs';
import * as path from 'node:path';

import { isLeaseLapsed } from '../../domain/lane-run-lease.js';
import {
  ATTEMPT_STORE_MAX_BYTES,
  ATTEMPT_STORE_VERSION_POLICY,
  parseVersionedAttemptStateRecord,
} from '../adapters/AttemptRepositoryAdapter.adapter.js';
import { ConductorDriverLeaseAdapter } from '../adapters/ConductorDriverLeaseAdapter.adapter.js';
import {
  FileLockTimeoutError,
  inspectVersionedRecordListBytes,
  readBoundedStoreBytes,
  StateFileUnknownVersionError,
  StateFileUnreadableError,
  withFileLock,
  writeBytesAtomically,
} from '../adapters/file-store.js';
import { StateDatabaseRefusedError } from './open-state-connection.js';
import { readAllAttemptRows, type AttemptRowSource } from './sqlite-attempt-rows.js';
import { openStateDatabase, type StateDatabase, type StateStatements } from './state-database.js';
import { readStoreMarker, STATE_DATABASE_FILE_NAME, STORE_MARKER_MAX_BYTES } from './store-marker.js';
import { ensureWorkExecutionSchema, StateSchemaRefusedError } from './work-execution-schema.js';

export interface RollbackAttemptStoreOptions {
  /** The time the driver lease is judged at and the row is stamped with; defaults to now. */
  readonly nowIso?: string;
  /** The most bytes of `attempts.json` to write; at most, and by default, `ATTEMPT_STORE_MAX_BYTES`. */
  readonly maxBytes?: number;
  /**
   * The holder whose live driver lease is accepted: when set, a live lease held
   * by exactly this holder does not refuse the rollback. Any other live lease does.
   */
  readonly heldByHolderId?: string;
  /** Test seam: runs last inside the transaction. A throw from any seam stands for a crash there. */
  readonly beforeDatabaseCommit?: () => void;
  /** Test seam: runs between the database update and the write of the file. */
  readonly afterDatabaseUpdate?: () => void;
  /** Test seam: runs after the write of the file. */
  readonly afterFileWrite?: () => void;
}

export type AttemptRollbackResult =
  | { readonly ok: true; readonly records: number }
  | { readonly ok: false; readonly reason: string };

const SELECT_STATE =
  'SELECT substr(mode, 1, 16) AS mode, generation, changed_at FROM store_state WHERE store = ?';
const UPDATE_STATE = 'UPDATE store_state SET mode = ?, generation = ?, changed_at = ? WHERE store = ?';

class Refused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

interface Rollback {
  readonly stateDir: string;
  readonly nowIso: string;
  readonly maxBytes: number;
  readonly options: RollbackAttemptStoreOptions;
}

interface Exported {
  readonly bytes: Buffer;
  readonly records: number;
  /** When the row was last changed before this rollback. */
  readonly changedAt: unknown;
}

const attemptsPath = (stateDir: string): string => path.join(stateDir, 'attempts.json');
const databasePath = (stateDir: string): string => path.resolve(stateDir, STATE_DATABASE_FILE_NAME);

async function assertDriverStopped(
  stateDir: string,
  nowIso: string,
  heldByHolderId?: string,
): Promise<void> {
  const lease = await new ConductorDriverLeaseAdapter({ stateDir, readOnly: true }).read().catch(() => {
    throw new Refused('lease-unreadable');
  });
  if (isLeaseLapsed(lease, nowIso)) return;
  // A malformed time also reads as not lapsed, even without a lease; no holder makes it acceptable.
  const isTimeValid = isLeaseLapsed(null, nowIso);
  const isHeld = heldByHolderId !== undefined && lease?.holderId === heldByHolderId;
  if (!isTimeValid || !isHeld) throw new Refused('driver-live');
}

/** The generation the marker in `attempts.json` names. */
async function markerGeneration(stateDir: string): Promise<string> {
  const read = await readBoundedStoreBytes(attemptsPath(stateDir), STORE_MARKER_MAX_BYTES).catch(() => {
    throw new Refused('not-switched');
  });
  const marker = read.status === 'ok' ? readStoreMarker(read.bytes, 'attempts') : undefined;
  if (marker?.kind !== 'marker') throw new Refused('not-switched');
  return marker.generation;
}

/** Opens the database the marker points at; a missing or empty one is never written. */
function openSwitchedDatabase(stateDir: string): StateDatabase {
  const status = lstatSync(databasePath(stateDir), { throwIfNoEntry: false });
  if (status === undefined) throw new Refused('database-missing');
  if (status.isFile() && status.size === 0) throw new Refused('database-empty');
  const database = openStateDatabase({ filePath: databasePath(stateDir), create: false });
  try {
    const version = database.read((statements) => statements.get('PRAGMA user_version'));
    if ((version as { user_version?: unknown } | undefined)?.user_version === 0) {
      throw new Refused('database-empty');
    }
    ensureWorkExecutionSchema(database);
  } catch (error) {
    database.close();
    throw error;
  }
  return database;
}

/** The row's last change, if it belongs to the marker: switched, or left by an interrupted rollback. */
function changedAtOf(statements: StateStatements, generation: string): unknown {
  const row = statements.get(SELECT_STATE, 'attempts') as
    | { mode?: unknown; generation?: unknown; changed_at?: unknown }
    | undefined;
  if (row?.mode !== 'database' && row?.mode !== 'shadow') throw new Refused('not-switched');
  if (row.generation !== generation) throw new Refused('generation-differs');
  return row.changed_at;
}

/** Every row as the bytes of `attempts.json`, refused unless the store's own reader takes them. */
function fileBytesOf(statements: StateStatements, rollback: Rollback): { bytes: Buffer; records: number } {
  const source: AttemptRowSource = {
    parse: parseVersionedAttemptStateRecord,
    filePath: databasePath(rollback.stateDir),
  };
  const records = readAllAttemptRows(statements, source).map((record) => ({
    ...record,
    schemaVersion: ATTEMPT_STORE_VERSION_POLICY.writerVersion,
  }));
  const bytes = Buffer.from(`${JSON.stringify(records, null, 2)}\n`, 'utf8');
  if (bytes.length > rollback.maxBytes) throw new Refused('file-too-large');
  if (inspectVersionedRecordListBytes(bytes, parseVersionedAttemptStateRecord).status !== 'ok') {
    throw new Refused('row-unreadable');
  }
  return { bytes, records: records.length };
}

/** Exports the rows and leaves database mode in one transaction, so no save falls between the two. */
function exportRows(database: StateDatabase, generation: string, rollback: Rollback): Exported {
  return database.write((statements) => {
    const changedAt = changedAtOf(statements, generation);
    const exported = fileBytesOf(statements, rollback);
    statements.run(UPDATE_STATE, 'shadow', generation, rollback.nowIso, 'attempts');
    rollback.options.beforeDatabaseCommit?.();
    return { ...exported, changedAt };
  });
}

/** True when the file holds exactly these bytes; any doubt is `false`. */
async function isFileInPlace(target: string, bytes: Buffer): Promise<boolean> {
  try {
    const read = await readBoundedStoreBytes(target, bytes.length);
    return read.status === 'ok' && read.bytes.equals(bytes);
  } catch {
    return false;
  }
}

/** Best effort: if this write does not land, a rerun resumes from the `shadow` row. */
function restoreDatabaseMode(database: StateDatabase, generation: string, changedAt: unknown): void {
  try {
    database.write((statements) => {
      statements.run(UPDATE_STATE, 'database', generation, changedAt, 'attempts');
    });
  } catch {
    // The caller already refuses.
  }
}

async function writeFile(
  database: StateDatabase,
  generation: string,
  exported: Exported,
  stateDir: string,
): Promise<void> {
  const target = attemptsPath(stateDir);
  try {
    await writeBytesAtomically(target, exported.bytes);
  } catch {
    // The write can fail after its rename; the file then stands and the row must stay `shadow`.
    if (await isFileInPlace(target, exported.bytes)) return;
    restoreDatabaseMode(database, generation, exported.changedAt);
    throw new Refused('file-write-failed');
  }
  // The marker has been replaced, so the row stays `shadow` whatever the file now holds.
  if (!(await isFileInPlace(target, exported.bytes))) throw new Refused('file-write-failed');
}

/** The whole rollback, while the caller holds the lock of `attempts.json`. */
async function rollbackUnderLock(rollback: Rollback): Promise<AttemptRollbackResult> {
  await assertDriverStopped(rollback.stateDir, rollback.nowIso, rollback.options.heldByHolderId);
  const generation = await markerGeneration(rollback.stateDir);
  const database = openSwitchedDatabase(rollback.stateDir);
  try {
    const exported = exportRows(database, generation, rollback);
    rollback.options.afterDatabaseUpdate?.();
    await writeFile(database, generation, exported, rollback.stateDir);
    rollback.options.afterFileWrite?.();
    return { ok: true, records: exported.records };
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
 * Rolls a switched attempt store back to `attempts.json`. It refuses while the
 * conductor driver lease is live and unless the file holds the marker of the
 * database's own generation. Running it again completes an interrupted run.
 */
export async function rollbackAttemptStoreToFile(
  stateDir: string,
  options: RollbackAttemptStoreOptions = {},
): Promise<AttemptRollbackResult> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const maxBytes = options.maxBytes ?? ATTEMPT_STORE_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > ATTEMPT_STORE_MAX_BYTES) {
    return { ok: false, reason: 'invalid-options' };
  }
  try {
    // Both are asked before the lock is taken, because taking it would create a missing directory.
    await assertDriverStopped(stateDir, nowIso, options.heldByHolderId);
    if (lstatSync(attemptsPath(stateDir), { throwIfNoEntry: false }) === undefined) {
      return { ok: false, reason: 'not-switched' };
    }
    return await withFileLock(path.join(stateDir, 'attempts.json.lock'), () =>
      rollbackUnderLock({ stateDir, nowIso, maxBytes, options }),
    );
  } catch (error) {
    return { ok: false, reason: reasonOf(error) };
  }
}
