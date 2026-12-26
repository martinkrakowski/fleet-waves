/**
 * Starts the shadow copy of the attempt store in the state database and compares
 * the two. `attempts.json` stays the truth: it is only read here, under its own
 * lock, so no save lands between the two sides.
 *
 * The file and the rows come from disk and pass the store's own parser. Results
 * carry reason codes, counts and ids, never a path or record text.
 */

import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import * as path from 'node:path';

import type { AttemptRecord } from '../../domain/execution-records.js';
import {
  ATTEMPT_STORE_MAX_BYTES,
  parseVersionedAttemptStateRecord,
} from '../adapters/AttemptRepositoryAdapter.adapter.js';
import {
  FileLockTimeoutError,
  inspectVersionedRecordListBytes,
  readBoundedStoreBytes,
  StateFileUnknownVersionError,
  StateFileUnreadableError,
  withFileLock,
} from '../adapters/file-store.js';
import { SHADOW_ERROR_FILE_MAX_BYTES, SHADOW_ERROR_FILE_NAME } from './attempt-shadow-writer.js';
import { StateDatabaseRefusedError } from './open-state-connection.js';
import { readAllAttemptRows, writeAttemptRow, type AttemptRowSource } from './sqlite-attempt-rows.js';
import { openStateDatabase, type StateDatabase, type StateStatements } from './state-database.js';
import { readStoreMarker, STATE_DATABASE_FILE_NAME } from './store-marker.js';
import { ensureWorkExecutionSchema, StateSchemaRefusedError } from './work-execution-schema.js';

/** The most ids of one kind that a comparison names. */
const COMPARE_ID_LIMIT = 50;

/** A named refusal: one of the codes below, or the reason of the database or its schema. */
export interface AttemptMigrationRefusal {
  readonly ok: false;
  readonly reason: string;
}

export type AttemptShadowStart = { readonly ok: true; readonly records: number } | AttemptMigrationRefusal;

/** How many ids differ in one way, and the first of them. */
export interface AttemptIdSet {
  readonly count: number;
  readonly ids: readonly string[];
}

export type AttemptStoreComparison =
  | {
      readonly ok: true;
      readonly equal: number;
      readonly differing: AttemptIdSet;
      readonly onlyInFile: AttemptIdSet;
      readonly onlyInDatabase: AttemptIdSet;
      /** True when there was no `attempts.json` to read, so the file side is empty. */
      readonly fileMissing: boolean;
      /** Lines in the shadow error file, or `null` when that file cannot be read. */
      readonly shadowErrorLines: number | null;
    }
  | AttemptMigrationRefusal;

export interface StartAttemptShadowOptions {
  /** Test seam: runs between the commit of the import and the read back. */
  readonly afterImport?: () => void;
}

const SELECT_MODE = 'SELECT substr(mode, 1, 16) AS mode FROM store_state WHERE store = ?';
const DELETE_ROWS = 'DELETE FROM attempt';
const UPSERT_STATE =
  'INSERT INTO store_state (store, mode, generation, changed_at) VALUES (?, ?, ?, ?) ' +
  'ON CONFLICT(store) DO UPDATE SET mode = excluded.mode, generation = excluded.generation, ' +
  'changed_at = excluded.changed_at';

class Refused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

const databasePath = (stateDir: string): string => path.resolve(stateDir, STATE_DATABASE_FILE_NAME);

function rowSource(stateDir: string): AttemptRowSource {
  return { parse: parseVersionedAttemptStateRecord, filePath: databasePath(stateDir) };
}

function byId(records: readonly AttemptRecord[]): Map<string, AttemptRecord> {
  const map = new Map<string, AttemptRecord>();
  for (const record of records) {
    if (map.has(record.id)) throw new Refused('duplicate-id');
    map.set(record.id, record);
  }
  return map;
}

interface FileRecords {
  readonly records: Map<string, AttemptRecord>;
  readonly missing: boolean;
}

/** The records of `attempts.json`; a missing file is an empty list. Any other failure to read it is a refusal. */
async function readFileRecords(stateDir: string): Promise<FileRecords> {
  const target = path.join(stateDir, 'attempts.json');
  const read = await readBoundedStoreBytes(target, ATTEMPT_STORE_MAX_BYTES).catch(() => {
    throw new Refused('file-unreadable');
  });
  if (read.status === 'missing') return { records: new Map(), missing: true };
  if (read.status !== 'ok') throw new Refused('file-unreadable');
  if (readStoreMarker(read.bytes, 'attempts').kind === 'marker') throw new Refused('already-switched');
  const inspection = inspectVersionedRecordListBytes(read.bytes, parseVersionedAttemptStateRecord);
  if (inspection.status === 'unknown-version') throw new Refused('unknown-version');
  if (inspection.status !== 'ok') throw new Refused('file-unreadable');
  return { records: byId(inspection.records), missing: false };
}

function modeOf(statements: StateStatements): unknown {
  const row = statements.get(SELECT_MODE, 'attempts') as { mode?: unknown } | undefined;
  return row?.mode;
}

function refuseSwitched(mode: unknown): void {
  if (mode === 'database') throw new Refused('already-switched');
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

/** Runs `step` while holding the lock of the JSON file; every failure comes back as a reason code. */
async function underFileLock<T>(stateDir: string, step: () => Promise<T>): Promise<T | AttemptMigrationRefusal> {
  try {
    return await withFileLock(path.join(stateDir, 'attempts.json.lock'), step);
  } catch (error) {
    return { ok: false, reason: reasonOf(error) };
  }
}

/** Replaces every row and puts the store into shadow, in the caller's one transaction. */
function importRecords(statements: StateStatements, records: Iterable<AttemptRecord>): void {
  refuseSwitched(modeOf(statements));
  statements.run(DELETE_ROWS);
  for (const record of records) writeAttemptRow(statements, record);
  statements.run(UPSERT_STATE, 'attempts', 'shadow', randomBytes(16).toString('hex'), new Date().toISOString());
}

/** A record as text with sorted keys, so that only the values decide equality. */
function sortedForm(record: AttemptRecord): string {
  return JSON.stringify(record, (_key, value: unknown) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));
  });
}

interface Differences {
  readonly equal: number;
  readonly differing: readonly string[];
  readonly onlyInFile: readonly string[];
  readonly onlyInDatabase: readonly string[];
}

function differencesOf(file: Map<string, AttemptRecord>, rows: Map<string, AttemptRecord>): Differences {
  let equal = 0;
  const differing: string[] = [];
  const onlyInFile: string[] = [];
  for (const [id, record] of file) {
    const row = rows.get(id);
    if (row === undefined) onlyInFile.push(id);
    else if (sortedForm(row) === sortedForm(record)) equal += 1;
    else differing.push(id);
  }
  const onlyInDatabase = [...rows.keys()].filter((id) => !file.has(id));
  return { equal, differing, onlyInFile, onlyInDatabase };
}

/** Reads every row back and refuses unless it is exactly what the file held. */
function assertReadBack(database: StateDatabase, stateDir: string, file: Map<string, AttemptRecord>): void {
  let found: Differences;
  try {
    const rows = database.read((statements) => readAllAttemptRows(statements, rowSource(stateDir)));
    found = differencesOf(file, byId(rows));
  } catch {
    throw new Refused('read-back-differs');
  }
  const { differing, onlyInFile, onlyInDatabase } = found;
  if (differing.length + onlyInFile.length + onlyInDatabase.length > 0) throw new Refused('read-back-differs');
}

/** Imports every attempt from the file and puts the store into shadow; running it again imports again. */
export async function startAttemptShadow(
  stateDir: string,
  options: StartAttemptShadowOptions = {},
): Promise<AttemptShadowStart> {
  return underFileLock(stateDir, async () => {
    const { records: file } = await readFileRecords(stateDir);
    const database = openStateDatabase({ filePath: databasePath(stateDir), create: true });
    try {
      ensureWorkExecutionSchema(database);
      database.write((statements) => importRecords(statements, file.values()));
      options.afterImport?.();
      assertReadBack(database, stateDir, file);
    } finally {
      database.close();
    }
    return { ok: true as const, records: file.size };
  });
}

/** True when there is a database file that could hold a row; an empty one would be written by opening it. */
function hasDatabaseFile(stateDir: string): boolean {
  const status = lstatSync(databasePath(stateDir), { throwIfNoEntry: false });
  return status !== undefined && !(status.isFile() && status.size === 0);
}

/** The rows of a store that has a `store_state` row; no table is ever created. */
function readShadowRows(stateDir: string): Map<string, AttemptRecord> {
  const database = openStateDatabase({ filePath: databasePath(stateDir), create: false });
  try {
    const version = database.read((statements) => statements.get('PRAGMA user_version'));
    if ((version as { user_version?: unknown } | undefined)?.user_version === 0) throw new Refused('no-shadow');
    ensureWorkExecutionSchema(database);
    const rows = database.read((statements) => {
      const mode = modeOf(statements);
      if (mode === undefined) throw new Refused('no-shadow');
      refuseSwitched(mode);
      return readAllAttemptRows(statements, rowSource(stateDir));
    });
    return byId(rows);
  } finally {
    database.close();
  }
}

async function shadowErrorLines(stateDir: string): Promise<number | null> {
  // The writer stops appending at its limit; twice that leaves room for the line that crossed it.
  const limit = 2 * SHADOW_ERROR_FILE_MAX_BYTES;
  try {
    const read = await readBoundedStoreBytes(path.join(stateDir, SHADOW_ERROR_FILE_NAME), limit);
    if (read.status === 'missing') return 0;
    if (read.status !== 'ok') return null;
    // An unfinished last line counts too: a switch refuses on any byte of this file.
    const lines = read.bytes.toString('utf8').split('\n');
    return lines.at(-1) === '' ? lines.length - 1 : lines.length;
  } catch {
    return null;
  }
}

const idSet = (ids: readonly string[]): AttemptIdSet => ({ count: ids.length, ids: ids.slice(0, COMPARE_ID_LIMIT) });

/** Compares the file and the database in both directions and changes no record. */
export async function compareAttemptStores(stateDir: string): Promise<AttemptStoreComparison> {
  // Asked before the lock is taken, because taking it would create a missing state directory.
  try {
    if (!hasDatabaseFile(stateDir)) return { ok: false, reason: 'no-shadow' };
  } catch {
    return { ok: false, reason: 'file-unreadable' };
  }
  return underFileLock(stateDir, async () => {
    const file = await readFileRecords(stateDir);
    const found = differencesOf(file.records, readShadowRows(stateDir));
    return {
      ok: true as const,
      equal: found.equal,
      differing: idSet(found.differing),
      onlyInFile: idSet(found.onlyInFile),
      onlyInDatabase: idSet(found.onlyInDatabase),
      fileMissing: file.missing,
      shadowErrorLines: await shadowErrorLines(stateDir),
    };
  });
}
