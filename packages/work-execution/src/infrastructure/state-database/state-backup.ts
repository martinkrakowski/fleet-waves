/**
 * Copies the state database while it is in use, checks the copy and keeps the newest seven.
 *
 * A live database is never copied as a plain file: the newest writes may still be in its side
 * file. The copy is made with SQLite's own backup, under a `.partial` name, and gets its final
 * name only after the check passed. Old copies are removed only after that.
 *
 * Besides the state database wrapper, this is the one other direct user of the connection that
 * `openStateConnection` returns. It runs no statement of its own on the source.
 */

import {
  closeSync,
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

import { installSqliteWarningFilter, loadNodeSqlite, type NodeSqlite } from './node-sqlite.js';
import {
  openStateConnection,
  StateDatabaseRefusedError,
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

function createPartial(partial: string): StateBackupRefusal | null {
  try {
    closeSync(openSync(partial, 'wx', COPY_MODE));
    return null;
  } catch (error) {
    return hasErrno(error, 'EEXIST') ? 'target-exists' : 'copy-failed';
  }
}

function removePartial(partial: string): void {
  for (const suffix of ['', ...SIDE_SUFFIXES]) {
    try {
      rmSync(`${partial}${suffix}`, { force: true });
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
  options: BackupStateDatabaseOptions,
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
    const refused = createPartial(partial);
    if (refused !== null) return { reason: refused };
    const copied = await fillAndName(backup, source, partial, final, options);
    if ('reason' in copied) removePartial(partial);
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
