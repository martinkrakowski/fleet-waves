/**
 * Copies the state database while it is in use, checks the copy and keeps the newest seven.
 *
 * A live database is never copied as a plain file: the newest writes may still be in its side
 * file. The copy is made with SQLite's own backup, under a `.partial` name, and gets its final
 * name only after the check passed. Old copies are removed only after that.
 *
 * `copyStateDatabase` makes one such copy at a path the caller names, for a caller that needs
 * the database beside another file and not in the state directory's own backup folder.
 *
 * That copy reads its source through a read-only connection of its own: a read-write connection
 * would replay a hot rollback journal, and the rollback would rewrite the database and the
 * journal the caller reads. A source that holds such a journal is refused instead.
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  rmSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

import { installSqliteWarningFilter, loadNodeSqlite, type NodeSqlite } from './node-sqlite.js';
import {
  openStateConnection,
  StateDatabaseRefusedError,
  stateDatabaseReasonOf,
  type StateDatabaseReason,
} from './open-state-connection.js';

export const STATE_BACKUP_TIME_LIMIT_MS = 5 * 60 * 1000;

const DATABASE_NAME = 'work-execution.db';
const FOLDER_NAME = 'backups';
const FOLDER_MODE = 0o700;
const COPY_MODE = 0o600;
const PARTIAL_SUFFIX = '.partial';
const SIDE_SUFFIXES = ['-wal', '-shm', '-journal'];
const COPY_PATTERN = /^work-execution-\d{8}T\d{6}Z\.db$/;
const KEPT_COPIES = 7;
const MAX_FOLDER_ENTRIES = 10_000;
const PAGES_PER_STEP = 1000;

export type StateBackupRefusal =
  | StateDatabaseReason
  | 'target-exists'
  | 'copy-failed'
  | 'check-failed'
  | 'backup-folder-invalid';

/** Why one copy of a state database was refused; every refusal is a named code. */
export type StateDatabaseCopyRefusal =
  | StateDatabaseReason
  | 'source-empty'
  | 'source-hot-journal'
  | 'target-exists'
  | 'copy-failed'
  | 'check-failed';

export type StateDatabaseCopyResult =
  | { readonly outcome: 'copied'; readonly records: number }
  | { readonly outcome: 'refused'; readonly reason: StateDatabaseCopyRefusal };

export type StateDatabaseFileCheck =
  | { readonly ok: true; readonly records: number }
  | { readonly ok: false; readonly reason: StateDatabaseReason | 'check-failed' };

interface Retention {
  readonly removed: number;
  readonly notRemoved: number;
  /** `.partial` files left by other runs; never deleted here. */
  readonly unfinished: number;
  /** True when the folder holds too many entries, or cannot be read, so nothing was removed. */
  readonly retentionSkipped: boolean;
}

export type StateBackupResult =
  | { readonly outcome: 'no-database' }
  | { readonly outcome: 'refused'; readonly reason: StateBackupRefusal }
  | ({ readonly outcome: 'backed-up'; readonly name: string; readonly records: number } & Retention);

export interface CheckStateDatabaseDeps {
  /** Replacement for the connection opener, for tests only. */
  readonly open?: typeof openStateConnection;
}

export interface BackupStateDatabaseOptions extends CheckStateDatabaseDeps {
  readonly stateDir: string;
  readonly nowIso: string;
  readonly timeLimitMs?: number;
  readonly nowMs?: () => number;
  readonly loadSqlite?: () => NodeSqlite | null;
  /** Replacement for the delete of one old copy, for tests only. */
  readonly removeOldCopy?: (filePath: string) => void;
}

/** The options one copy needs: the limit and the clock that judges it. */
export interface CopyStateDatabaseOptions extends CheckStateDatabaseDeps {
  /** The longest the copy may take; the default is the backup's own limit. */
  readonly timeLimitMs?: number;
  /** The clock the limit is judged at; the default is the process clock. */
  readonly nowMs?: () => number;
  /** Replacement for the SQLite module loader, for tests only. */
  readonly loadSqlite?: () => NodeSqlite | null;
}

function hasErrno(error: unknown, code: string): boolean {
  return error !== null && typeof error === 'object' && (error as { code?: unknown }).code === code;
}

/** Exactly one row holding the text `ok`. */
function isIntact(rows: unknown): boolean {
  if (!Array.isArray(rows) || rows.length !== 1) return false;
  const row = rows[0] as { integrity_check?: unknown } | null | undefined;
  return row?.integrity_check === 'ok';
}

function recordCountOf(answer: unknown): number | null {
  const records = (answer as { records?: unknown } | null | undefined)?.records;
  return typeof records === 'number' && Number.isInteger(records) && records >= 0 ? records : null;
}

function readCounts(connection: DatabaseSync): StateDatabaseFileCheck {
  // The limit of 2 is enough to tell one `ok` row from anything else.
  if (!isIntact(connection.prepare('PRAGMA integrity_check(2)').all())) {
    return { ok: false, reason: 'check-failed' };
  }
  const records = recordCountOf(connection.prepare('SELECT count(*) AS records FROM attempt').get());
  return records === null ? { ok: false, reason: 'check-failed' } : { ok: true, records };
}

/** Everything was read by the time this runs, so a failed close must not replace the answer. */
function closeQuietly(connection: DatabaseSync | undefined): void {
  try {
    connection?.close();
  } catch {
    // Nothing acts on a failed close.
  }
}

/** Opens one database file, checks its integrity and counts its records. */
export function checkStateDatabaseFile(
  filePath: string,
  deps: CheckStateDatabaseDeps = {},
): StateDatabaseFileCheck {
  let connection: DatabaseSync | undefined;
  try {
    connection = (deps.open ?? openStateConnection)({ filePath: resolve(filePath), create: false });
    return readCounts(connection);
  } catch (error) {
    const reason = error instanceof StateDatabaseRefusedError ? error.reason : 'check-failed';
    return { ok: false, reason };
  } finally {
    closeQuietly(connection);
  }
}

/** `null` when nothing has this name; any other failure to look counts as present. */
function lookUp(filePath: string): Stats | 'unknown' | null {
  try {
    return lstatSync(filePath);
  } catch (error) {
    return hasErrno(error, 'ENOENT') ? null : 'unknown';
  }
}

/** True when a side file has the name one of this database would have, or cannot be looked up. */
function hasSideFiles(target: string): boolean {
  return SIDE_SUFFIXES.some((suffix) => lookUp(`${target}${suffix}`) !== null);
}

function backupFunctionOf(load: () => NodeSqlite | null): NodeSqlite['backup'] | null {
  installSqliteWarningFilter();
  const backup = load()?.backup;
  return typeof backup === 'function' ? backup : null;
}

/** Creates the folder when absent. A link or anything but a folder is refused. */
function prepareFolder(folder: string): StateBackupRefusal | null {
  try {
    mkdirSync(folder, { mode: FOLDER_MODE });
    return null;
  } catch (error) {
    if (!hasErrno(error, 'EEXIST')) return 'copy-failed';
  }
  const found = lookUp(folder);
  return found !== null && found !== 'unknown' && found.isDirectory() ? null : 'backup-folder-invalid';
}

/** Creates one copy file exclusively and privately; `null` when it is there. */
function createExclusiveFile(target: string): 'target-exists' | 'copy-failed' | null {
  try {
    closeSync(openSync(target, 'wx', COPY_MODE));
    return null;
  } catch (error) {
    return hasErrno(error, 'EEXIST') ? 'target-exists' : 'copy-failed';
  }
}

function removeCopyFiles(target: string): void {
  for (const suffix of ['', ...SIDE_SUFFIXES]) {
    try {
      rmSync(`${target}${suffix}`, { force: true });
    } catch {
      // The refusal already stands; a file left here is counted as unfinished later.
    }
  }
}

/**
 * The backup starts again when another process writes to the source and cannot be cancelled from
 * outside, but it rejects when its progress callback throws.
 */
async function copyWithin(
  backup: NodeSqlite['backup'],
  source: DatabaseSync,
  target: string,
  options: CopyStateDatabaseOptions,
): Promise<void> {
  const nowMs = options.nowMs ?? (() => performance.now());
  const deadline = nowMs() + (options.timeLimitMs ?? STATE_BACKUP_TIME_LIMIT_MS);
  await backup(source, target, {
    rate: PAGES_PER_STEP,
    progress: () => {
      if (nowMs() > deadline) throw new Error('time limit passed');
    },
  });
}

function giveFinalName(partial: string, final: string): StateBackupRefusal | null {
  try {
    // A rename would replace an existing file; a hard link refuses it.
    linkSync(partial, final);
  } catch (error) {
    return hasErrno(error, 'EEXIST') ? 'target-exists' : 'copy-failed';
  }
  try {
    unlinkSync(partial);
  } catch {
    // The checked copy has its final name; the other name is counted as unfinished.
  }
  return null;
}

type Copied = { readonly records: number } | { readonly reason: StateBackupRefusal };

/** Fills the partial copy this run created, checks it and names it. */
async function fillAndName(
  backup: NodeSqlite['backup'],
  source: DatabaseSync,
  partial: string,
  final: string,
  options: BackupStateDatabaseOptions,
): Promise<Copied> {
  try {
    await copyWithin(backup, source, partial, options);
  } catch {
    return { reason: 'copy-failed' };
  }
  const check = checkStateDatabaseFile(partial, options);
  if (!check.ok || SIDE_SUFFIXES.some((suffix) => lookUp(`${partial}${suffix}`) !== null)) {
    return { reason: 'check-failed' };
  }
  const reason = giveFinalName(partial, final);
  return reason === null ? { records: check.records } : { reason };
}

async function makeCopy(
  backup: NodeSqlite['backup'],
  databasePath: string,
  final: string,
  options: BackupStateDatabaseOptions,
): Promise<Copied> {
  let source: DatabaseSync;
  try {
    source = (options.open ?? openStateConnection)({ filePath: databasePath, create: false });
  } catch (error) {
    return { reason: error instanceof StateDatabaseRefusedError ? error.reason : 'copy-failed' };
  }
  try {
    // Saves a whole copy; the link in `giveFinalName` still guards a name taken during the run.
    if (lookUp(final) !== null) return { reason: 'target-exists' };
    const partial = `${final}${PARTIAL_SUFFIX}`;
    const refused = createExclusiveFile(partial);
    if (refused !== null) return { reason: refused };
    const copied = await fillAndName(backup, source, partial, final, options);
    if ('reason' in copied) removeCopyFiles(partial);
    return copied;
  } finally {
    closeQuietly(source);
  }
}

interface FolderListing {
  readonly copies: string[];
  readonly unfinished: number;
}

/** `null` when the folder holds more entries than are considered. */
function listFolder(folder: string): FolderListing | null {
  const copies: string[] = [];
  let unfinished = 0;
  let seen = 0;
  const directory = opendirSync(folder);
  try {
    for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
      seen += 1;
      if (seen > MAX_FOLDER_ENTRIES) return null;
      if (entry.name.endsWith(PARTIAL_SUFFIX)) unfinished += 1;
      else if (entry.isFile() && COPY_PATTERN.test(entry.name)) copies.push(entry.name);
    }
  } finally {
    directory.closeSync();
  }
  return { copies, unfinished };
}

const SKIPPED: Retention = { removed: 0, notRemoved: 0, unfinished: 0, retentionSkipped: true };

/** Keeps the copy just made and the newest six others by name. */
function removeOldCopies(folder: string, made: string, remove: (filePath: string) => void): Retention {
  let listing: FolderListing | null;
  try {
    listing = listFolder(folder);
  } catch {
    return SKIPPED;
  }
  if (listing === null) return SKIPPED;
  const old = listing.copies
    .filter((name) => name !== made)
    .sort((left, right) => right.localeCompare(left))
    .slice(KEPT_COPIES - 1);
  let removed = 0;
  for (const name of old) {
    try {
      remove(join(folder, name));
      removed += 1;
    } catch {
      // Counted below; the backup itself is done.
    }
  }
  return { removed, notRemoved: old.length - removed, unfinished: listing.unfinished, retentionSkipped: false };
}

function copyName(nowIso: string): string {
  const utc = new Date(nowIso).toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
  return `work-execution-${utc}.db`;
}

/** Makes one checked copy in `<state dir>/backups` and removes copies beyond the newest seven. */
export async function backupStateDatabase(options: BackupStateDatabaseOptions): Promise<StateBackupResult> {
  const stateDir = resolve(options.stateDir);
  const databasePath = join(stateDir, DATABASE_NAME);
  if (lookUp(databasePath) === null) return { outcome: 'no-database' };

  const backup = backupFunctionOf(options.loadSqlite ?? loadNodeSqlite);
  if (backup === null) return { outcome: 'refused', reason: 'sqlite-missing' };

  const folder = join(stateDir, FOLDER_NAME);
  const folderRefusal = prepareFolder(folder);
  if (folderRefusal !== null) return { outcome: 'refused', reason: folderRefusal };

  const name = copyName(options.nowIso);
  const copied = await makeCopy(backup, databasePath, join(folder, name), options);
  if ('reason' in copied) return { outcome: 'refused', reason: copied.reason };

  const retention = removeOldCopies(folder, name, options.removeOldCopy ?? unlinkSync);
  return { outcome: 'backed-up', name, records: copied.records, ...retention };
}

/** The reason a source cannot be copied, or `null` when it can be opened. */
function sourceRefusal(source: string): StateDatabaseCopyRefusal | null {
  const status = lookUp(source);
  if (status === null) return 'file-missing';
  // An empty file holds no database: opening it would write its header.
  if (status !== 'unknown' && status.isFile() && status.size === 0) return 'source-empty';
  return null;
}

const SOURCE_OPEN_FLAGS =
  fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
const SOURCE_BUSY_TIMEOUT_MS = 10_000;
const REQUIRED_SOURCE_MODE = 0o600;
const SQLITE_ERROR_CODE = 'ERR_SQLITE_ERROR';
/** SQLite's answer when a hot rollback journal would have to be replayed to open the source. */
const SQLITE_READONLY_ROLLBACK = 776;

function closeFdQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // The descriptor was already checked; a failed close changes no refusal.
  }
}

/**
 * True when SQLite refused the source because it holds a hot rollback journal: only a write
 * could replay that journal, and a copy never writes to the source.
 */
function isHotJournalRefusal(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; errcode?: unknown };
  return candidate.code === SQLITE_ERROR_CODE && candidate.errcode === SQLITE_READONLY_ROLLBACK;
}

/**
 * The refusal an SQLite error names, or the error itself when it names none. A hot rollback
 * journal is left as it is: the caller answers that one with its own reason.
 */
function refusalFrom(error: unknown, source: string): unknown {
  if (isHotJournalRefusal(error)) return error;
  const reason = stateDatabaseReasonOf(error);
  return reason === null ? error : new StateDatabaseRefusedError(reason, source);
}

function openSourceFd(source: string): number {
  let fd: number;
  try {
    fd = openSync(source, SOURCE_OPEN_FLAGS);
  } catch (error) {
    if (hasErrno(error, 'ENOENT')) throw new StateDatabaseRefusedError('file-missing', source);
    if (hasErrno(error, 'ELOOP') || hasErrno(error, 'EISDIR') || hasErrno(error, 'ENXIO')) {
      throw new StateDatabaseRefusedError('file-not-regular', source);
    }
    throw new StateDatabaseRefusedError('file-unreadable', source);
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new StateDatabaseRefusedError('file-not-regular', source);
    if ((info.mode & 0o7777) !== REQUIRED_SOURCE_MODE) {
      throw new StateDatabaseRefusedError('file-permissions', source);
    }
    return fd;
  } catch (error) {
    closeFdQuietly(fd);
    throw error;
  }
}

function checkSourceSchema(connection: DatabaseSync, source: string): void {
  const answer = connection.prepare('PRAGMA schema_version').get();
  if (answer === null || typeof answer !== 'object') {
    throw new StateDatabaseRefusedError('file-damaged', source);
  }
  const version = (answer as { schema_version?: unknown }).schema_version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
    throw new StateDatabaseRefusedError('file-damaged', source);
  }
}

/**
 * Opens the source for a copy without writing to it and without switching its journal mode: a
 * DELETE-mode database must stay DELETE mode, and a read-only connection never replays a hot
 * rollback journal, so neither the database nor its journal is changed by the copy.
 */
function openSourceForCopy(sqlite: NodeSqlite, source: string): DatabaseSync {
  const fd = openSourceFd(source);
  let connection: DatabaseSync;
  try {
    const anchored = process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd';
    const url = pathToFileURL(`${anchored}/${fd}`);
    url.search = 'mode=ro';
    connection = new sqlite.DatabaseSync(url, { timeout: SOURCE_BUSY_TIMEOUT_MS });
  } catch (error) {
    closeFdQuietly(fd);
    throw refusalFrom(error, source);
  }
  closeFdQuietly(fd);
  try {
    checkSourceSchema(connection, source);
    return connection;
  } catch (error) {
    closeQuietly(connection);
    throw error instanceof StateDatabaseRefusedError ? error : refusalFrom(error, source);
  }
}

/**
 * Copies one state database to another path with SQLite's own backup, so the rows that are
 * still in the source's side file travel with it. The target is created exclusively and
 * privately, and the copy is checked before it is answered; a refused copy leaves no target
 * behind. The source is only read: its rows never change, and a source that holds a hot
 * rollback journal is refused rather than rolled back.
 */
export async function copyStateDatabase(
  sourcePath: string,
  targetPath: string,
  options: CopyStateDatabaseOptions = {},
): Promise<StateDatabaseCopyResult> {
  const source = resolve(sourcePath);
  const target = resolve(targetPath);

  const refusedSource = sourceRefusal(source);
  if (refusedSource !== null) return { outcome: 'refused', reason: refusedSource };

  installSqliteWarningFilter();
  const sqlite = (options.loadSqlite ?? loadNodeSqlite)();
  if (sqlite === null || typeof sqlite.backup !== 'function') {
    return { outcome: 'refused', reason: 'sqlite-missing' };
  }
  const backup = sqlite.backup;
  const open =
    options.open ?? ((opened: { readonly filePath: string }) => openSourceForCopy(sqlite, opened.filePath));

  let connection: DatabaseSync;
  try {
    connection = open({ filePath: source, create: false });
  } catch (error) {
    if (isHotJournalRefusal(error)) {
      return { outcome: 'refused', reason: 'source-hot-journal' };
    }
    return {
      outcome: 'refused',
      reason: error instanceof StateDatabaseRefusedError ? error.reason : 'copy-failed',
    };
  }
  try {
    // A side file without its database is not this copy's: SQLite would read it into the copy,
    // and the clean-up of a failed copy would delete it.
    if (hasSideFiles(target)) return { outcome: 'refused', reason: 'target-exists' };
    const created = createExclusiveFile(target);
    if (created !== null) return { outcome: 'refused', reason: created };
    try {
      await copyWithin(backup, connection, target, options);
    } catch {
      removeCopyFiles(target);
      return { outcome: 'refused', reason: 'copy-failed' };
    }
    const check = checkStateDatabaseFile(target, options);
    if (!check.ok) {
      removeCopyFiles(target);
      return { outcome: 'refused', reason: check.reason };
    }
    if (hasSideFiles(target)) {
      removeCopyFiles(target);
      return { outcome: 'refused', reason: 'check-failed' };
    }
    return { outcome: 'copied', records: check.records };
  } finally {
    closeQuietly(connection);
  }
}
