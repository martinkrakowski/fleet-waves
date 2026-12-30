/**
 * The rows of the `attempt` table. Every function takes the statements of an open
 * transaction, so a caller decides what belongs to one transaction.
 *
 * A row is text from a file on disk: it is checked here, once, before any use, and
 * a row that fails the check is an error, never a missing record.
 */

import type { AttemptRecord } from '../../domain/execution-records.js';
import {
  StateFileUnknownVersionError,
  StateFileUnreadableError,
  type VersionedRecordParseResult,
} from '../adapters/file-store.js';
import type { StateDatabase, StateStatements } from './state-database.js';

/** The most characters of one `body` that are loaded or written. */
const ATTEMPT_ROW_MAX_CHARS = 8 * 1024 * 1024;

/** A change token of the attempt table, shaped like a file's stat stamp. */
export interface AttemptStoreStamp {
  readonly mtimeMs: number;
  readonly size: number;
  readonly ino: number;
}

const SELECT_STORE_STAMP =
  'SELECT count(*) AS size, coalesce(sum(revision), 0) AS mtimeMs, coalesce(max(rowid), 0) AS ino FROM attempt';

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** The stamp an answer carries, or null unless all three numbers are non-negative safe integers. */
export function attemptStoreStampOf(answer: unknown): AttemptStoreStamp | null {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) return null;
  const row = answer as { readonly size?: unknown; readonly mtimeMs?: unknown; readonly ino?: unknown };
  if (
    !isNonNegativeSafeInteger(row.size) ||
    !isNonNegativeSafeInteger(row.mtimeMs) ||
    !isNonNegativeSafeInteger(row.ino)
  ) {
    return null;
  }
  return { mtimeMs: row.mtimeMs, size: row.size, ino: row.ino };
}

/** The attempt table's change token, read in the caller's transaction. */
export function readAttemptStoreStamp(statements: StateStatements): AttemptStoreStamp | null {
  return attemptStoreStampOf(statements.get(SELECT_STORE_STAMP));
}

/** The record parser of the attempt store, passed in by the caller. */
export type AttemptRowParser = (raw: unknown) => VersionedRecordParseResult<AttemptRecord>;

/** What a read needs besides the statements; `filePath` is only used in errors. */
export interface AttemptRowSource {
  readonly parse: AttemptRowParser;
  readonly filePath: string;
}

// One character past the limit is enough to tell that a value is too long.
const bounded = (column: string): string => `substr(${column}, 1, ${ATTEMPT_ROW_MAX_CHARS + 1}) AS ${column}`;
const SELECT_ROWS = `SELECT ${['id', 'work_order_id', 'body'].map(bounded).join(', ')} FROM attempt`;

const UPSERT_ROW =
  'INSERT INTO attempt (id, work_order_id, state, revision, created_at, updated_at, body) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET ' +
  'work_order_id = excluded.work_order_id, state = excluded.state, revision = excluded.revision, ' +
  'created_at = excluded.created_at, updated_at = excluded.updated_at, body = excluded.body';

interface StoredRow {
  readonly id?: unknown;
  readonly work_order_id?: unknown;
  readonly body?: unknown;
}

function unreadable(filePath: string, index: number, detail: string): StateFileUnreadableError {
  return new StateFileUnreadableError(filePath, null, `record ${index} ${detail}`, undefined, undefined, false);
}

function parseBody(body: string, parse: AttemptRowParser): ReturnType<AttemptRowParser> {
  try {
    return parse(JSON.parse(body));
  } catch {
    return { status: 'invalid' };
  }
}

function recordOf(row: StoredRow, index: number, source: AttemptRowSource): AttemptRecord {
  const { body } = row;
  if (typeof body !== 'string' || body.length > ATTEMPT_ROW_MAX_CHARS) {
    throw unreadable(source.filePath, index, 'is not text within the size limit');
  }
  const parsed = parseBody(body, source.parse);
  if (parsed.status === 'unknown-version') {
    throw new StateFileUnknownVersionError(source.filePath, index);
  }
  if (parsed.status !== 'ok') {
    throw unreadable(source.filePath, index, 'is not an attempt record');
  }
  if (parsed.record.id !== row.id || parsed.record.workOrderId !== row.work_order_id) {
    throw unreadable(source.filePath, index, 'disagrees with its columns');
  }
  return parsed.record;
}

function recordsOf(rows: readonly unknown[], source: AttemptRowSource): AttemptRecord[] {
  return rows.map((row, index) => recordOf(row as StoredRow, index, source));
}

export function readAttemptRow(
  statements: StateStatements,
  id: string,
  source: AttemptRowSource,
): AttemptRecord | null {
  const row = statements.get(`${SELECT_ROWS} WHERE id = ?`, id);
  return row === undefined ? null : recordOf(row as StoredRow, 0, source);
}

/** Every record, in the order the rows were first written. */
export function readAllAttemptRows(statements: StateStatements, source: AttemptRowSource): AttemptRecord[] {
  return recordsOf(statements.all(`${SELECT_ROWS} ORDER BY rowid`), source);
}

/** The number of a `PRAGMA data_version` answer, or `null` when the answer holds no whole number. */
function dataVersionOf(answer: unknown): number | null {
  const version = (answer as { readonly data_version?: unknown } | null | undefined)?.data_version;
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : null;
}

/** A recorded folder without slashes at its end, the form in which folders are compared. */
export function worktreePathKey(worktreePath: unknown): string | null {
  // An old record can lack the field. It is still listed, and belongs to no folder.
  if (typeof worktreePath !== 'string') return null;
  let end = worktreePath.length;
  while (end > 0 && worktreePath[end - 1] === '/') end -= 1;
  return worktreePath.slice(0, end);
}

/** The last full list of one handle, as text, with the two numbers it was read under. */
interface KeptList {
  readonly dataVersion: number;
  readonly writeCount: number;
  readonly texts: readonly string[];
  /** The folder key of each text, so that a read of one folder parses only its own records. */
  readonly folders: readonly (string | null)[];
}

const KEPT_LISTS = new WeakMap<StateDatabase, KeptList>();

/**
 * The list of every record as text, with the records themselves when the rows had to be read. That happens only after a
 * change: `data_version` moves when another connection commits and `writeCount` when this handle writes. The version is
 * asked in the same transaction as the rows, so both belong to one snapshot. `check` runs first in that transaction,
 * on every call, and refuses the read by throwing.
 */
function currentList(
  handle: StateDatabase,
  source: AttemptRowSource,
  check?: (statements: StateStatements) => void,
): { readonly list: Pick<KeptList, 'texts' | 'folders'>; readonly records: AttemptRecord[] | null } {
  const kept = KEPT_LISTS.get(handle);
  // A read that fails must leave nothing behind.
  KEPT_LISTS.delete(handle);
  const { dataVersion, writeCount, records } = handle.read((statements) => {
    check?.(statements);
    const version = dataVersionOf(statements.get('PRAGMA data_version'));
    const writes = handle.writeCount();
    const unchanged = kept !== undefined && kept.dataVersion === version && kept.writeCount === writes;
    return { dataVersion: version, writeCount: writes, records: unchanged ? null : readAllAttemptRows(statements, source) };
  });
  const lists = records === null
    ? { texts: kept!.texts, folders: kept!.folders }
    : {
        texts: records.map((record) => JSON.stringify(record)),
        folders: records.map((record) => worktreePathKey(record.worktreePath)),
      };
  if (dataVersion !== null) {
    KEPT_LISTS.set(handle, { dataVersion, writeCount, ...lists });
  }
  return { list: lists, records };
}

/** Every record, as `readAllAttemptRows` gives them; the rows are read only after a change. Every caller gets copies. */
export function listAllAttemptRows(
  handle: StateDatabase,
  source: AttemptRowSource,
  check?: (statements: StateStatements) => void,
): AttemptRecord[] {
  const { list, records } = currentList(handle, source, check);
  return records ?? list.texts.map((text) => JSON.parse(text) as AttemptRecord);
}

/** The records of one worktree folder, from the same list. Only these are copied; a row that cannot be read fails it. */
export function listWorktreeAttemptRows(
  handle: StateDatabase,
  worktreePath: string,
  source: AttemptRowSource,
  check?: (statements: StateStatements) => void,
): AttemptRecord[] {
  const { list } = currentList(handle, source, check);
  const key = worktreePathKey(worktreePath);
  return list.texts.filter((_, index) => list.folders[index] === key).map((text) => JSON.parse(text) as AttemptRecord);
}

/** The records of one work order, in the order the rows were first written. */
export function readWorkOrderAttemptRows(
  statements: StateStatements,
  workOrderId: string,
  source: AttemptRowSource,
): AttemptRecord[] {
  return recordsOf(statements.all(`${SELECT_ROWS} WHERE work_order_id = ? ORDER BY rowid`, workOrderId), source);
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** Writes one normalised record; a row that exists keeps its place. */
export function writeAttemptRow(statements: StateStatements, record: AttemptRecord): void {
  const body = JSON.stringify(record);
  if (body.length > ATTEMPT_ROW_MAX_CHARS) {
    throw new Error(
      `The attempt row would exceed ${ATTEMPT_ROW_MAX_CHARS} characters: attempt ${record.id} was not saved`,
    );
  }
  statements.run(
    UPSERT_ROW,
    record.id,
    record.workOrderId,
    textOrNull(record.state),
    record.revision,
    textOrNull(record.createdAtIso),
    textOrNull(record.updatedAtIso),
    body,
  );
}
