/**
 * What happens around one run of the release canary: its result is kept for its release, the tries that said nothing
 * about the build are counted, and the token files that a killed canary left behind are removed. A stored result that
 * cannot be read is no result, so that the canary runs. A folder whose processes are not known to be gone keeps its
 * files and is named instead. Nothing here throws, and the content of a token file is never read.
 */

import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { types } from 'node:util';

import { createCodec, type InferSchema, type RootCodecSchema } from '@fleet/shared';

import { RUN_FOLDER_PATTERN, type CanaryRunResult } from './release-canary.js';

const MAX_STORED_BYTES = 64 * 1024;
const MAX_PROCESSES_BYTES = 4 * 1024;
/** After this many runs in a row that could not judge the build, the last of them answers. */
const MAX_UNABLES = 3;
const MAX_NAMED_FOLDERS = 20;
/** Only the full name of a commit names a stored result. */
const STORED_SHA = /^[0-9a-f]{40}$/;
/** Both are on disk only until the API of a canary is ready. */
const TOKEN_FILES = ['api-token', join('state', 'web-login-code.json')] as const;
const BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** `<role> <boot id> <pid> <start time>`; the boot id is checked on its own. */
const PROCESS_LINE = /^(canary|api) ([0-9a-f-]{36}) ([1-9]\d{0,9}) (\d{1,20})$/;

// ---------------------------------------------------------------------------------------------------------------
// The stored result, decoded once at the boundary

const REASONS = [
  'config-invalid', 'state-dir-refused', 'host-unreachable', 'no-free-slot', 'seat-refused',
  'lane-output-wrong', 'time-limit-in-lane', 'interrupted', 'build-incomplete', 'api-not-ready',
  'api-error', 'registration-refused', 'start-refused', 'pass-failed', 'gate-failed', 'review-failed',
  'review-missing', 'stop-unconfirmed', 'time-limit', 'facts-contradict', 'facts-missing',
] as const;

const STORED_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    version: { kind: 'literal', value: 1 },
    sha: { kind: 'string', maxLength: 40, pattern: '[0-9a-f]{40}' },
    result: { kind: 'enum', values: ['pass', 'fail', 'unable'] },
    reason: { kind: 'nullable', of: { kind: 'enum', values: REASONS } },
    review: { kind: 'enum', values: ['pass', 'fail', 'unknown', 'none'] },
    seconds: { kind: 'integer', min: 0 },
    laneCostUsd: { kind: 'nullable', of: { kind: 'number', min: 0 } },
    runFolder: { kind: 'string', maxLength: 4096 },
    leftBehind: { kind: 'array', maxItems: 128, items: { kind: 'string', maxLength: 256 } },
    unables: { kind: 'integer', min: 0, max: MAX_UNABLES },
  },
} as const satisfies RootCodecSchema;

const STORED_CODEC = createCodec('fleet.release-canary.stored-result', STORED_SCHEMA, { isProxy: types.isProxy });

type StoredFields = InferSchema<typeof STORED_SCHEMA>;
type StoredResult = Readonly<Omit<StoredFields, 'leftBehind'>> & { readonly leftBehind: readonly string[] };

/** The rules between the fields, which the schema cannot say. */
function isConsistent(stored: StoredResult): boolean {
  if (stored.result === 'pass') {
    return stored.reason === null && stored.review === 'pass' && stored.leftBehind.length === 0 && stored.unables === 0;
  }
  if (stored.reason === null || stored.reason === 'interrupted') return false;
  return (stored.result === 'unable') === stored.unables > 0;
}

function decodeStored(text: string, sha: string): StoredResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const decoded = STORED_CODEC.decode(parsed);
  return decoded.ok && decoded.value.sha === sha && isConsistent(decoded.value) ? decoded.value : null;
}

/** The text of a regular file of at most `maxBytes`, or `null`. It is opened without following a link or blocking. */
function readSmallFile(path: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > maxBytes) return null;
    // One byte more than allowed, so that a file that grows after the check is seen.
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < buffer.length; length += read) {
      read = readSync(fd, buffer, length, buffer.length - length, null);
    }
    return length > maxBytes ? null : buffer.toString('utf8', 0, length);
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function storedPath(workDir: string, sha: string): string {
  return join(workDir, `result-${sha}.json`);
}

/**
 * The validated state of the marker of one stored result: only an absent name
 * is clear; a file, folder, link or entry that cannot be checked is a mark.
 */
function isMarkedVoid(path: string): boolean {
  return entryAt(`${path}.void`) !== 'absent';
}

/**
 * The stored result of one release, or `null` when there is none that can be used. It writes nothing.
 *
 * The marker is looked for before the result file is opened and once more after
 * it was read: another process may mark a failed replacement while the file is
 * read, and a result that was marked void is never reused.
 */
export function readStoredResult(workDir: string, sha: string): StoredResult | null {
  if (!STORED_SHA.test(sha)) return null;
  const path = storedPath(workDir, sha);
  if (isMarkedVoid(path)) return null;
  const text = readSmallFile(path, MAX_STORED_BYTES);
  if (text === null) return null;
  if (isMarkedVoid(path)) return null;
  return decodeStored(text, sha);
}

/** Removes a file; one that cannot be removed is emptied. True only when it is gone or empty. */
function dropFile(path: string): boolean {
  try {
    rmSync(path, { force: true });
    return true;
  } catch {
    try {
      closeSync(openSync(path, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW | constants.O_NONBLOCK));
      return true;
    } catch {
      return false;
    }
  }
}

/** Marks a stored result void without following a link; an occupied name is already a mark. */
function markVoid(path: string): void {
  try {
    const { O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
    closeSync(openSync(`${path}.void`, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW | O_NONBLOCK, 0o600));
  } catch {
    // EEXIST or ELOOP means the name is occupied; any other error is also left alone.
  }
}

/** Replaces the stored result as a whole. When that fails, no older one is left either. */
function writeStored(workDir: string, stored: StoredResult): boolean {
  if (!STORED_SHA.test(stored.sha)) return false;
  const path = storedPath(workDir, stored.sha);
  const temporary = `${path}.${String(process.pid)}.tmp`;
  try {
    if (decodeStored(JSON.stringify(stored), stored.sha) === null) throw new Error('it would read as none');
    writeFileSync(temporary, `${JSON.stringify(stored)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
    dropFile(`${path}.void`);
    return !isMarkedVoid(path);
  } catch {
    dropFile(temporary);
    if (!dropFile(path)) {
      markVoid(path);
    }
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The document of the canary

/** What the canary says about one release, from a run or from the stored result of an earlier one. */
export interface CanaryDocument extends Omit<CanaryRunResult, 'leftovers'> {
  readonly outcome: 'completed' | 'rejected' | 'unavailable';
  /** Whether this is the stored result of an earlier run. */
  readonly reused: boolean;
  /** Whether the stored file now holds this result. */
  readonly stored: boolean;
  /** The count in the stored file: the runs in a row that could not judge the build; 0 without a stored file. */
  readonly unables: number;
  /** How many folders of earlier runs are in the work folder. */
  readonly leftoverCount: number;
  /**
   * The names of earlier run folders, 20 at most, that still have a token file or where that cannot be told. It is
   * empty when a guard refused, since nothing was looked at then, and absent in a reused document.
   */
  readonly tokensKept?: readonly string[];
}

/** `unable` has an outcome of its own, so that it never reads as a statement about the build. */
const OUTCOMES = { pass: 'completed', fail: 'rejected', unable: 'unavailable' } as const;

/** The document of a stored result that answers without a run, or `null` when the canary has to run. */
export function reusedDocument(stored: StoredResult | null): CanaryDocument | null {
  if (stored === null || (stored.result === 'unable' && stored.unables < MAX_UNABLES)) return null;
  const { sha, result, reason, review, seconds, laneCostUsd, runFolder, leftBehind, unables } = stored;
  const run = { result, reason, review, sha, seconds, laneCostUsd, runFolder, leftBehind, signalExitCode: null };
  return { outcome: OUTCOMES[result], ...run, reused: true, stored: true, unables, leftoverCount: 0 };
}

/** Stores the result of a run that made its folder, and gives what the stored file holds after that. */
function store(run: CanaryRunResult, runFolder: string, previous: StoredResult | null): Pick<CanaryDocument, 'stored' | 'unables'> {
  const { sha, result, reason, review, seconds, laneCostUsd, leftBehind } = run;
  const unables = result === 'unable' ? Math.min((previous?.unables ?? 0) + 1, MAX_UNABLES) : 0;
  // The folder that the guards accepted, and not the name that the caller gave for it.
  const workDir = dirname(runFolder);
  const value = { version: 1, sha, result, reason, review, seconds, laneCostUsd, runFolder, leftBehind, unables } as const;
  if (writeStored(workDir, value)) return { stored: true, unables };
  return { stored: false, unables: readStoredResult(workDir, sha)?.unables ?? 0 };
}

/**
 * Clears the token files of earlier runs, stores the result and gives the document. `previous` is the stored result
 * from before the run. A run that a signal cut short says nothing about the build: it is neither stored nor counted.
 * When a guard refused, the work folder may be a forbidden one, and nothing in it is touched.
 */
export function settleResult(result: CanaryRunResult, previous: StoredResult | null): CanaryDocument {
  const { leftovers, ...run } = result;
  const { runFolder } = run;
  const tokensKept = runFolder === null ? [] : clearLeftTokens(runFolder, leftovers);
  const kept =
    runFolder === null || run.reason === 'interrupted'
      ? { stored: false, unables: previous?.unables ?? 0 }
      : store(result, runFolder, previous);
  return { outcome: OUTCOMES[run.result], ...run, reused: false, ...kept, leftoverCount: leftovers.length, tokensKept };
}

// ---------------------------------------------------------------------------------------------------------------
// The processes of a run

/** The start time of a living process: field 22, counted after the name, which can hold spaces and brackets itself. */
function startTimeOf(pid: string): string {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const startTime = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
  if (!/^\d+$/.test(startTime)) throw new Error('no start time');
  return startTime;
}

function currentBootId(): string {
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!BOOT_ID.test(bootId)) throw new Error('no boot id');
  return bootId;
}

/**
 * Notes a process of the run in its folder, so that a later canary can tell whether it is gone. It writes no line for
 * a process that cannot be read, and a later canary then keeps the files of that folder.
 */
export function recordCanaryProcess(runFolder: string, role: 'canary' | 'api', pid: number): void {
  let fd: number | null = null;
  try {
    const line = `${role} ${currentBootId()} ${String(pid)} ${startTimeOf(String(pid))}\n`;
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = constants;
    fd = openSync(join(runFolder, 'processes'), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
    writeSync(fd, line);
  } catch {
    // Without the line the folder stays in doubt.
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

interface ProcessRecord {
  readonly role: string;
  readonly bootId: string;
  readonly pid: string;
  readonly startTime: string;
}

/** The one `canary` and the one `api` line of a run, or `null` for anything else, a line that was cut off included. */
function parseProcesses(text: string): readonly ProcessRecord[] | null {
  const lines = text.split('\n');
  if (lines.pop() !== '' || lines.length !== 2) return null;
  const records = lines.flatMap((line) => {
    const [, role, bootId, pid, startTime] = PROCESS_LINE.exec(line) ?? [];
    return role && bootId && BOOT_ID.test(bootId) && pid && startTime ? [{ role, bootId, pid, startTime }] : [];
  });
  return new Set(records.map((record) => record.role)).size === 2 ? records : null;
}

function isGone(record: ProcessRecord, bootId: string): boolean {
  if (record.bootId !== bootId) return true;
  try {
    return startTimeOf(record.pid) !== record.startTime;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** Whether no run was started from this folder and both processes of its canary are gone. Every doubt says no. */
function isRunOver(folder: string): boolean {
  // The request is written before the start of a run is tried.
  if (entryAt(join(folder, 'brief-request.json')) !== 'absent') return false;
  const text = readSmallFile(join(folder, 'processes'), MAX_PROCESSES_BYTES);
  const records = text === null ? null : parseProcesses(text);
  if (records === null) return false;
  try {
    const bootId = currentBootId();
    return records.every((record) => isGone(record, bootId));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The token files of earlier runs

/** What has this name, without following a link; `other` is a link too, and whatever cannot be looked at. */
function entryAt(path: string): 'absent' | 'folder' | 'file' | 'other' {
  try {
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (stats === undefined) return 'absent';
    if (stats.isDirectory()) return 'folder';
    return stats.isFile() ? 'file' : 'other';
  } catch {
    return 'other';
  }
}

/** Removes the two token files of one earlier run if it is over. True only when neither is there after that. */
function clearTokens(folder: string): boolean {
  const state = entryAt(join(folder, 'state'));
  if (entryAt(folder) !== 'folder' || (state !== 'folder' && state !== 'absent')) return false;
  const files = TOKEN_FILES.map((name) => join(folder, name));
  if (files.every((file) => entryAt(file) === 'absent')) return true;
  if (!isRunOver(folder)) return false;
  for (const file of files.filter((path) => entryAt(path) === 'file')) {
    try {
      rmSync(file, { force: true });
    } catch {
      // The check below decides.
    }
  }
  return files.every((file) => entryAt(file) === 'absent');
}

/** Clears the earlier run folders beside `runFolder` and names those that may still have a token file. */
function clearLeftTokens(runFolder: string, leftovers: readonly string[]): readonly string[] {
  const isEarlierRun = (path: string): boolean =>
    dirname(path) === dirname(runFolder) && basename(path) !== basename(runFolder) && RUN_FOLDER_PATTERN.test(basename(path));
  const kept = leftovers.filter((path) => !isEarlierRun(path) || !clearTokens(path));
  return kept.slice(0, MAX_NAMED_FOLDERS).map((path) => basename(path));
}
