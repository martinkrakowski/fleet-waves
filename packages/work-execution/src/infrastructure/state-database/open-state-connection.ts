/**
 * One entrypoint for opening a state database with fixed settings and named refusals.
 *
 * The connection returned here belongs to the wrapper introduced by the next unit:
 * no other code may use this connection directly.
 */

import { closeSync, constants as fsConstants, fstatSync, openSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { basename, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

import { installSqliteWarningFilter, loadNodeSqlite, type NodeSqlite } from './node-sqlite.js';

export type StateDatabaseReason =
  | 'sqlite-missing'
  | 'sqlite-too-old'
  | 'file-missing'
  | 'file-not-regular'
  | 'file-permissions'
  | 'file-unreadable'
  | 'file-damaged'
  | 'busy'
  | 'write-failed'
  | 'closed'
  | 'statement-not-allowed'
  | 'transaction-ended';

/** Thrown when a state database cannot be opened; the message never carries SQLite text. */
export class StateDatabaseRefusedError extends Error {
  readonly reason: StateDatabaseReason;
  readonly filePath: string;
  /** The error work threw after its transaction had ended for another reason, which is the `cause`. */
  declare readonly laterError?: unknown;

  constructor(reason: StateDatabaseReason, filePath: string) {
    super(`State database ${basename(filePath)} refused (${reason})`);
    this.name = 'StateDatabaseRefusedError';
    this.reason = reason;
    this.filePath = filePath;
  }
}

const SQLITE_ERROR_CODE = 'ERR_SQLITE_ERROR';
const REQUIRED_MODE = 0o600;
const DEFAULT_BUSY_TIMEOUT_MS = 10_000;
const MAX_BUSY_TIMEOUT_MS = 10_000;
const RETRY_PAUSE_MS = 20;
const MAX_VERSION_LENGTH = 32;
const MINIMUM_VERSION = [3, 51, 3];
const OPEN_NOFOLLOW_FLAGS =
  fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;

/** Extended SQLite codes are masked to their primary code before lookup. */
const REASON_BY_SQLITE_CODE = new Map<number, StateDatabaseReason>([
  [5, 'busy'],
  [6, 'busy'],
  [8, 'write-failed'],
  [10, 'write-failed'],
  [11, 'file-damaged'],
  [13, 'write-failed'],
  [14, 'file-unreadable'],
  [26, 'file-damaged'],
]);

/** Returns the refusal reason for an SQLite error, or `null` for any other error. */
export function stateDatabaseReasonOf(error: unknown): StateDatabaseReason | null {
  if (error === null || typeof error !== 'object') return null;
  const candidate = error as { code?: unknown; errcode?: unknown };
  if (candidate.code !== SQLITE_ERROR_CODE || typeof candidate.errcode !== 'number') return null;
  return REASON_BY_SQLITE_CODE.get(candidate.errcode & 0xff) ?? null;
}

export interface OpenStateConnectionOptions {
  readonly filePath: string;
  readonly create: boolean;
  readonly busyTimeoutMs?: number;
  /** Never writes: the journal mode stays as it is, and a hot rollback journal is refused, not replayed. */
  readonly readOnly?: boolean;
}

/** Optional replacements for the module loader and version reader, for refusal tests only. */
export interface StateDatabaseDeps {
  readonly loadSqlite?: () => NodeSqlite | null;
  readonly readVersion?: (sqlite: NodeSqlite) => unknown;
}

function refuse(reason: StateDatabaseReason, filePath: string): StateDatabaseRefusedError {
  return new StateDatabaseRefusedError(reason, filePath);
}

function toRefusal(error: unknown, filePath: string): unknown {
  const reason = stateDatabaseReasonOf(error);
  return reason === null ? error : refuse(reason, filePath);
}

function hasErrno(error: unknown, code: string): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { code?: unknown }).code === code
  );
}

function assertOptions(options: OpenStateConnectionOptions): number {
  if (typeof options?.filePath !== 'string' || !isAbsolute(options.filePath)) {
    throw new TypeError('filePath must be an absolute path');
  }
  if (typeof options.create !== 'boolean') {
    throw new TypeError('create must be a boolean');
  }
  if (options.readOnly !== undefined && typeof options.readOnly !== 'boolean') {
    throw new TypeError('readOnly must be a boolean');
  }
  if (options.readOnly === true && options.create) {
    throw new TypeError('readOnly cannot be combined with create');
  }
  const timeout = options.busyTimeoutMs === undefined ? DEFAULT_BUSY_TIMEOUT_MS : options.busyTimeoutMs;
  if (!Number.isInteger(timeout) || timeout < 0 || timeout > MAX_BUSY_TIMEOUT_MS) {
    throw new TypeError('busyTimeoutMs must be an integer from 0 to 10000');
  }
  return timeout;
}

function defaultLoadSqlite(): NodeSqlite | null {
  installSqliteWarningFilter();
  return loadNodeSqlite();
}

function readSqliteVersion(sqlite: NodeSqlite): unknown {
  const memory = new sqlite.DatabaseSync(':memory:');
  try {
    return memory.prepare('SELECT sqlite_version() AS version').get();
  } finally {
    memory.close();
  }
}

function versionNumbers(answer: unknown): number[] | null {
  if (answer === null || typeof answer !== 'object') return null;
  const version = (answer as { version?: unknown }).version;
  if (typeof version !== 'string' || version.length === 0 || version.length > MAX_VERSION_LENGTH) {
    return null;
  }
  const parts = version.split('.');
  if (parts.length !== MINIMUM_VERSION.length) return null;
  const numbers: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    numbers.push(Number(part));
  }
  return numbers;
}

function isAtLeast(version: readonly number[], minimum: readonly number[]): boolean {
  for (let i = 0; i < minimum.length; i += 1) {
    if (version[i] !== minimum[i]) return version[i] > minimum[i];
  }
  return true;
}

function checkVersion(sqlite: NodeSqlite, readVersion: (sqlite: NodeSqlite) => unknown, filePath: string): void {
  const numbers = versionNumbers(readVersion(sqlite));
  if (numbers === null || !isAtLeast(numbers, MINIMUM_VERSION)) {
    throw refuse('sqlite-too-old', filePath);
  }
}

function createExclusive(filePath: string): void {
  let descriptor: number;
  try {
    descriptor = openSync(filePath, 'wx', REQUIRED_MODE);
  } catch (error) {
    if (hasErrno(error, 'EEXIST')) return;
    if (hasErrno(error, 'EISDIR')) throw refuse('file-not-regular', filePath);
    throw refuse(hasErrno(error, 'ENOENT') ? 'file-missing' : 'file-unreadable', filePath);
  }
  try {
    closeSync(descriptor);
  } catch {
    throw refuse('file-unreadable', filePath);
  }
}

function inspectHandle(fd: number, filePath: string): void {
  let stats;
  try {
    stats = fstatSync(fd);
  } catch {
    throw refuse('file-unreadable', filePath);
  }
  if (!stats.isFile()) throw refuse('file-not-regular', filePath);
  if ((stats.mode & 0o7777) !== REQUIRED_MODE) throw refuse('file-permissions', filePath);
}

function openNoFollow(filePath: string): number {
  try {
    return openSync(filePath, OPEN_NOFOLLOW_FLAGS);
  } catch (error) {
    if (hasErrno(error, 'ENOENT')) throw refuse('file-missing', filePath);
    if (hasErrno(error, 'ELOOP') || hasErrno(error, 'EISDIR') || hasErrno(error, 'ENXIO')) {
      throw refuse('file-not-regular', filePath);
    }
    throw refuse('file-unreadable', filePath);
  }
}

/** Opens the path once without following a link and returns the descriptor it checked. */
function openCheckedFile(filePath: string, create: boolean): number {
  if (create) createExclusive(filePath);
  const fd = openNoFollow(filePath);
  try {
    inspectHandle(fd, filePath);
    return fd;
  } catch (error) {
    closeFdQuietly(fd);
    throw error;
  }
}

function closeFdQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // The descriptor was already checked; a failed close changes no refusal.
  }
}

function anchoredPath(fd: number): string {
  const directory = process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd';
  return `${directory}/${fd}`;
}

function openConnection(
  sqlite: NodeSqlite,
  filePath: string,
  timeoutMs: number,
  fd: number,
  readOnly: boolean,
): DatabaseSync {
  const url = pathToFileURL(anchoredPath(fd));
  url.search = readOnly ? 'mode=ro' : 'mode=rw';
  try {
    return new sqlite.DatabaseSync(url, { timeout: timeoutMs });
  } catch (error) {
    throw toRefusal(error, filePath);
  }
}

function checkSchemaVersion(connection: DatabaseSync, filePath: string): void {
  const answer = connection.prepare('PRAGMA schema_version').get();
  if (answer === null || typeof answer !== 'object') throw refuse('file-damaged', filePath);
  const version = (answer as { schema_version?: unknown }).schema_version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
    throw refuse('file-damaged', filePath);
  }
}

function journalModeOf(answer: unknown): string | null {
  if (answer === null || typeof answer !== 'object') return null;
  const mode = (answer as { journal_mode?: unknown }).journal_mode;
  return typeof mode === 'string' ? mode : null;
}

/** Switching to WAL can fail with SQLITE_BUSY immediately, without SQLite's own timeout. */
function configureJournal(connection: DatabaseSync, filePath: string, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      const current = journalModeOf(connection.prepare('PRAGMA journal_mode').get());
      if (current !== 'wal') {
        const changed = journalModeOf(connection.prepare('PRAGMA journal_mode = WAL').get());
        if (changed !== 'wal') throw refuse('write-failed', filePath);
      }
      connection.exec('PRAGMA synchronous = FULL');
      return;
    } catch (error) {
      if (stateDatabaseReasonOf(error) !== 'busy') throw toRefusal(error, filePath);
      if (Date.now() >= deadline) throw refuse('busy', filePath);
      Atomics.wait(pause, 0, 0, RETRY_PAUSE_MS);
    }
  }
}

function closeQuietly(connection: DatabaseSync | undefined): void {
  if (connection === undefined) return;
  try {
    connection.close();
  } catch {
    // A failing close must not replace the original refusal.
  }
}

/**
 * Opens one state database with fixed settings: a regular mode-600 file opened as a `file:` URL
 * with `?mode=rw`, WAL journal mode and full synchronisation. With `readOnly` the URL says `?mode=ro`
 * and no journal setting is touched. Throws `StateDatabaseRefusedError` with a `reason` for every
 * named refusal; nothing is repaired, renamed or deleted.
 */
export function openStateConnection(
  options: OpenStateConnectionOptions,
  deps?: StateDatabaseDeps,
): DatabaseSync {
  const timeoutMs = assertOptions(options);
  const { filePath, create, readOnly = false } = options;
  const sqlite = (deps?.loadSqlite ?? defaultLoadSqlite)();
  if (sqlite === null) throw refuse('sqlite-missing', filePath);
  checkVersion(sqlite, deps?.readVersion ?? readSqliteVersion, filePath);

  const fd = openCheckedFile(filePath, create);

  let connection: DatabaseSync;
  try {
    connection = openConnection(sqlite, filePath, timeoutMs, fd, readOnly);
  } catch (error) {
    closeFdQuietly(fd);
    throw error;
  }
  closeFdQuietly(fd);

  try {
    checkSchemaVersion(connection, filePath);
    if (!readOnly) configureJournal(connection, filePath, timeoutMs);
    return connection;
  } catch (error) {
    closeQuietly(connection);
    throw toRefusal(error, filePath);
  }
}
