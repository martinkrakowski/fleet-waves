// Keeps the answer of a lane start on disk until it is confirmed, and remembers which starts are still in progress.
//
// An entry leaves the outbox when the reader confirms it, a day after it was written (nobody takes it after that) or,
// above the bound, to make room for a newer one; only the last is reported, as `dropped`. The calls of one outbox run
// one after another. A second process on the same directory cannot break the bound either: every `put` counts after
// its own entry is on disk, so the last one to count sees them all.
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, link, lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { decodeLaneDispatchResult, type LaneDispatchResult } from '@fleet/hostd-protocol';
import type { LaneDispatchLaunchOutcome, LaneDispatchLaunchRequest, LaneRunnerLauncher } from './handlers/lane-dispatch.js';
import { RUNNER_ID_PATTERN } from './pull-transport.js';

/** The one stored shape of a start result: six fields, no token, no path and no brief. */
export interface StartResultEntry {
  readonly v: 1;
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly at: number;
  readonly result: LaneDispatchResult;
}

export interface StartResultInput {
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly result: LaneDispatchResult;
}

export type StartResultRefusal =
  | 'unreadable'
  | 'too-large'
  | 'not-regular'
  | 'mode'
  | 'malformed'
  | 'not-an-object'
  | 'unknown-key'
  | 'missing-key'
  | 'wrong-type'
  | 'invalid-field';

export type StartResultDecode =
  | { readonly ok: true; readonly value: StartResultEntry }
  | { readonly ok: false; readonly reason: StartResultRefusal };

export type PutState = 'stored' | 'exists' | 'failed';

export interface PutAnswer {
  /**
   * `stored` when the entry is linked: the flush of the directory after the link may have failed, and the name can
   * still be lost if the host crashes, but a second call answers `exists`. `exists` when the job already has one.
   * `failed` when it is not certain that this call linked the entry.
   */
  readonly state: PutState;
  /** The number of older entries removed to make room for this one. */
  readonly dropped: number;
}

export interface QuarantineAnswer {
  /** Whether the entry is set aside and no longer listed. When false, an entry that was there is still there. */
  readonly ok: boolean;
  /** The number of quarantined entries that were removed to keep the bound of the set aside entries. */
  readonly dropped: number;
}

export interface StartResultOutbox {
  /** Stores the answer of a start; the first answer of a job stays and a second one is refused as `exists`. */
  put(input: StartResultInput): Promise<PutAnswer>;
  /** The stored answers, oldest first; those older than a day are removed and not listed. */
  list(): Promise<readonly StartResultEntry[]>;
  /** The confirmation of the reader: the answer is taken and its file goes. An answer that was set aside stays. */
  remove(jobId: string): Promise<boolean>;
  /** Sets an answer aside: it stays on disk, is never listed and does not count towards the bound of the entries. */
  quarantine(jobId: string): Promise<QuarantineAnswer>;
}

export interface StartResultOutboxOptions {
  readonly directory: string;
  readonly now?: () => number;
  /** The bound of the stored entries, 256 unless a test gives a smaller one. */
  readonly maxEntries?: number;
  /** The bound of the entries set aside, 64 unless a test gives a smaller one. */
  readonly maxQuarantined?: number;
}

/** A stored entry with the identity of the file it was read from. */
interface LoadedEntry {
  readonly value: StartResultEntry;
  readonly dev: number;
  readonly ino: number;
}

/** The reading of one entry file: the answer, or the reason it cannot be used. */
type EntryRead =
  | { readonly ok: true; readonly value: StartResultEntry; readonly dev: number; readonly ino: number }
  | { readonly ok: false; readonly reason: StartResultRefusal };

export interface RecordingLauncher extends LaneRunnerLauncher {
  /** Resolves when no start is in progress, and at once when there is none. */
  settled(): Promise<void>;
}

const ENTRY_KEYS: readonly string[] = ['v', 'jobId', 'leaseId', 'epoch', 'at', 'result'];
const RESERVED_NAMES: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const MAX_ENTRY_BYTES = 32 * 1024;
const MAX_ENTRIES = 256;
const MAX_QUARANTINED = 64;
const ENTRY_TTL_MS = 24 * 60 * 60 * 1000;
const CONFLICT_SUFFIX = '.conflict';
const ENTRY_NAME = /^[0-9a-f]{64}$/;
const CONFLICT_NAME = /^[0-9a-f]{64}\.conflict$/;
/** How long the answer of a start waits for its entry; a store that takes longer goes on by itself. */
const PUT_WAIT_MS = 5_000;
const TEMP_NAME = /^\.tmp-[0-9a-f]{24}$/;
const ASIDE_NAME = /^\.aside-[0-9a-f]{24}$/;
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const START_INDEX = /^(?:0|[1-9][0-9]{0,15})$/;

function refuse(reason: StartResultRefusal): { readonly ok: false; readonly reason: StartResultRefusal } {
  return { ok: false, reason };
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>): StartResultRefusal | null {
  const keys = Object.keys(record);
  if (keys.some((key) => !ENTRY_KEYS.includes(key))) return 'unknown-key';
  if (ENTRY_KEYS.some((key) => !Object.hasOwn(record, key))) return 'missing-key';
  return null;
}

function decodeId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (RESERVED_NAMES.includes(value) || !RUNNER_ID_PATTERN.test(value)) return null;
  return value;
}

/** Decodes text the way a stored file is decoded: a typed refusal, never an error. */
export function decodeStartResultText(text: string): StartResultDecode {
  if (Buffer.byteLength(text, 'utf8') > MAX_ENTRY_BYTES) return refuse('too-large');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return refuse('malformed');
  }
  return decodeStartResultEntry(parsed);
}

function decodeStartResultEntry(input: unknown): StartResultDecode {
  if (!isRecord(input)) return refuse('not-an-object');
  const keyProblem = hasExactKeys(input);
  if (keyProblem !== null) return refuse(keyProblem);
  const version = input['v'];
  if (typeof version !== 'number') return refuse('wrong-type');
  if (version !== 1) return refuse('invalid-field');
  const jobId = decodeId(input['jobId']);
  const leaseId = decodeId(input['leaseId']);
  if (jobId === null || leaseId === null) return refuse('invalid-field');
  const epoch = input['epoch'];
  const at = input['at'];
  if (typeof epoch !== 'number' || typeof at !== 'number') return refuse('wrong-type');
  if (!Number.isSafeInteger(epoch) || epoch < 1 || !Number.isSafeInteger(at) || at < 0) return refuse('invalid-field');
  const result = decodeLaneDispatchResult(input['result']);
  if (!result.ok) return refuse('invalid-field');
  return { ok: true, value: { v: 1, jobId, leaseId, epoch, at, result: result.value } };
}

/** Whether two stored entries are the same answer of the same start. */
function sameEntry(left: StartResultEntry, right: StartResultEntry): boolean {
  return (
    left.v === right.v &&
    left.jobId === right.jobId &&
    left.leaseId === right.leaseId &&
    left.epoch === right.epoch &&
    left.at === right.at &&
    left.result.outcome === right.result.outcome &&
    left.result.sessionId === right.result.sessionId &&
    left.result.reason === right.result.reason
  );
}

/** Runs the given tasks one after another, whatever the ones before them did. */
function createSerial(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const next = tail.then(task);
    tail = next.catch(() => undefined);
    return next;
  };
}

export function createStartResultOutbox({
  directory,
  now = Date.now,
  maxEntries = MAX_ENTRIES,
  maxQuarantined = MAX_QUARANTINED,
}: StartResultOutboxOptions): StartResultOutbox {
  const serial = createSerial();
  const entryName = (jobId: string): string => createHash('sha256').update(jobId).digest('hex');
  const entryPath = (jobId: string): string => path.join(directory, entryName(jobId));

  /** Whether the directory is there and is one itself: a link in its place is not followed. */
  const isRealDirectory = async (): Promise<boolean> => {
    try {
      return (await lstat(directory)).isDirectory();
    } catch {
      return false;
    }
  };

  const readNames = async (): Promise<readonly string[]> => {
    try {
      return (await isRealDirectory()) ? await readdir(directory) : [];
    } catch {
      return [];
    }
  };

  const readEntryFile = async (filePath: string): Promise<EntryRead> => {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(filePath, OPEN_FLAGS);
      const info = await handle.stat();
      if (!info.isFile()) return refuse('not-regular');
      if ((info.mode & 0o777) !== 0o600) return refuse('mode');
      const buffer = Buffer.alloc(MAX_ENTRY_BYTES + 1);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
        if (bytesRead <= 0) break;
        total += bytesRead;
      }
      if (total > MAX_ENTRY_BYTES) return refuse('too-large');
      const decoded = decodeStartResultText(buffer.subarray(0, total).toString('utf8'));
      if (!decoded.ok) return decoded;
      return { ok: true, value: decoded.value, dev: info.dev, ino: info.ino };
    } catch {
      return refuse('unreadable');
    } finally {
      try {
        await handle?.close();
      } catch {
        // A failed close cannot change the answer.
      }
    }
  };

  const syncDirectory = async (target = directory): Promise<void> => {
    const handle = await open(target, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  };

  const pathExists = async (filePath: string): Promise<boolean> => {
    try {
      await lstat(filePath);
      return true;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return false;
      throw error;
    }
  };

  /** The private directory, its own name flushed as well. A link in its place is an error. */
  const ensureDirectory = async (): Promise<void> => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await isRealDirectory())) throw new Error('not a directory');
    await chmod(directory, 0o700);
    await syncDirectory(path.dirname(directory));
  };

  const removeFile = async (filePath: string): Promise<boolean> => {
    try {
      await unlink(filePath);
      return true;
    } catch {
      return false;
    }
  };

  const loadEntries = async (): Promise<LoadedEntry[]> => {
    const loaded: LoadedEntry[] = [];
    for (const name of await readNames()) {
      if (!ENTRY_NAME.test(name)) continue;
      const decoded = await readEntryFile(path.join(directory, name));
      if (!decoded.ok) continue;
      if (name !== entryName(decoded.value.jobId)) continue;
      loaded.push({ value: decoded.value, dev: decoded.dev, ino: decoded.ino });
    }
    loaded.sort(
      (left, right) => left.value.at - right.value.at || left.value.jobId.localeCompare(right.value.jobId),
    );
    return loaded;
  };

  /** Removes the first `excess` files and answers how many went; one that cannot be removed is not counted. */
  const removeOldest = async (filePaths: readonly string[], excess: number): Promise<number> => {
    let removed = 0;
    for (const filePath of filePaths.slice(0, Math.max(0, excess))) {
      if (await removeFile(filePath)) removed += 1;
    }
    if (removed > 0) await syncDirectory().catch(() => undefined);
    return removed;
  };

  /** Keeps the bound. The entry just stored is never the one that goes, also when the clock was set back. */
  const pruneEntries = async (storedJobId: string): Promise<number> => {
    if ((await readNames()).filter((name) => ENTRY_NAME.test(name)).length <= maxEntries) return 0;
    const entries = await loadEntries();
    const older = entries
      .filter((entry) => entry.value.jobId !== storedJobId)
      .map((entry) => entryPath(entry.value.jobId));
    return removeOldest(older, entries.length - maxEntries);
  };

  const conflictAge = async (filePath: string): Promise<number> => {
    const decoded = await readEntryFile(filePath);
    if (decoded.ok) return decoded.value.at;
    try {
      return (await lstat(filePath)).mtimeMs;
    } catch {
      return 0;
    }
  };

  /** Keeps the bound of the entries set aside. The one just set aside is never the one that goes. */
  const pruneConflicts = async (keptPath: string): Promise<number> => {
    const names = (await readNames()).filter((name) => CONFLICT_NAME.test(name));
    if (names.length <= maxQuarantined) return 0;
    const conflicts: Array<{ age: number; filePath: string }> = [];
    for (const name of names) {
      const filePath = path.join(directory, name);
      conflicts.push({ age: await conflictAge(filePath), filePath });
    }
    conflicts.sort((left, right) => left.age - right.age || left.filePath.localeCompare(right.filePath));
    const older = conflicts.map((conflict) => conflict.filePath).filter((filePath) => filePath !== keptPath);
    return removeOldest(older, conflicts.length - maxQuarantined);
  };

  /** The text of an entry. An answer that could not be read back later is an error now, not a silent gap. */
  const entryText = (input: StartResultInput): string => {
    const { outcome, sessionId, reason } = input.result;
    const { jobId, leaseId, epoch } = input;
    const text = `${JSON.stringify({ v: 1, jobId, leaseId, epoch, at: now(), result: { outcome, sessionId, reason } })}\n`;
    if (!decodeStartResultText(text).ok) throw new Error('unusable entry');
    return text;
  };

  /** Removes what a process that ended in the middle of a write left behind. */
  const removeStaleTemps = async (current: number): Promise<void> => {
    for (const name of (await readNames()).filter((candidate) => TEMP_NAME.test(candidate))) {
      const filePath = path.join(directory, name);
      const info = await lstat(filePath).catch(() => undefined);
      if (info !== undefined && current - info.mtimeMs > ENTRY_TTL_MS) await removeFile(filePath);
    }
  };

  const writeTemp = async (tempPath: string, text: string): Promise<void> => {
    const handle = await open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
  };

  const newTempPath = (): string => path.join(directory, `.tmp-${randomBytes(12).toString('hex')}`);

  /** The name of a file that was moved aside to be looked at again; the outbox knows these names. */
  const newAsidePath = (): string => path.join(directory, `.aside-${randomBytes(12).toString('hex')}`);

  /**
   * Whether the file under the job's name is no answer of this job, so that nobody could ever deliver it. A file that
   * cannot be read at this moment may be one, and stays.
   */
  const isForeign = async (jobId: string): Promise<boolean> => {
    const decoded = await readEntryFile(entryPath(jobId));
    if (decoded.ok) return decoded.value.jobId !== jobId;
    return decoded.reason !== 'unreadable';
  };

  /**
   * Links the entry under the job's name. A foreign file there would cost the job its answer: it is moved to the name
   * of a temporary file, which goes after a day, and the link is tried once more.
   */
  const linkEntry = async (tempPath: string, jobId: string): Promise<void> => {
    try {
      await link(tempPath, entryPath(jobId));
    } catch (error) {
      if (errorCode(error) !== 'EEXIST' || !(await isForeign(jobId))) throw error;
      await rename(entryPath(jobId), newTempPath());
      await link(tempPath, entryPath(jobId));
    }
  };

  /** Writes, flushes and links the entry; the link never replaces a file, so the first answer of a job stays. */
  const store = async (input: StartResultInput): Promise<'stored' | 'exists'> => {
    await ensureDirectory();
    if (await pathExists(`${entryPath(input.jobId)}${CONFLICT_SUFFIX}`)) return 'exists';
    const tempPath = newTempPath();
    try {
      await writeTemp(tempPath, entryText(input));
      await linkEntry(tempPath, input.jobId);
    } catch (error) {
      if (errorCode(error) === 'EEXIST') return 'exists';
      throw error;
    } finally {
      await removeFile(tempPath);
    }
    try {
      await syncDirectory();
    } catch {
      // The name is linked, so the answer is there; a flush that fails cannot unlink it, and a crash may still lose it.
    }
    return 'stored';
  };

  /**
   * Puts a file that was moved aside back under its name, unless another file is already there; a link never
   * replaces a file, so an entry stored in the meantime stays. It answers whether the file is back under its name.
   */
  const restoreMoved = async (filePath: string, movedPath: string): Promise<boolean> => {
    try {
      await link(movedPath, filePath);
    } catch {
      return false;
    }
    await removeFile(movedPath);
    return true;
  };

  /**
   * Puts back the answers that were moved aside and left there by a process that ended in between: an answer that is
   * not expired goes back under the name of its job, and an expired one goes, because it was being removed. A file
   * whose name is taken stays where it is and is looked at again later.
   */
  const recoverAside = async (current: number): Promise<void> => {
    for (const name of (await readNames()).filter((candidate) => ASIDE_NAME.test(candidate))) {
      const asidePath = path.join(directory, name);
      const read = await readEntryFile(asidePath);
      if (!read.ok || current - read.value.at > ENTRY_TTL_MS) {
        await removeFile(asidePath);
        continue;
      }
      const target = entryPath(read.value.jobId);
      if (await restoreMoved(target, asidePath)) continue;
      // The name is taken: the file stays, unless the file under that name is this very file.
      const taken = await lstat(target).catch(() => undefined);
      if (taken !== undefined && taken.dev === read.dev && taken.ino === read.ino) await removeFile(asidePath);
    }
  };

  const put = async (input: StartResultInput): Promise<PutAnswer> => {
    await recoverAside(now());
    try {
      const state = await store(input);
      return { state, dropped: state === 'stored' ? await pruneEntries(input.jobId) : 0 };
    } catch {
      return { state: 'failed', dropped: 0 };
    }
  };

  /**
   * Unlinks an expired entry only when the file under its name is still the one that was read: the file is moved to
   * a name of its own first and checked again there, so a file that was replaced or rewritten is put back under its
   * name and stays where it is. The name it is moved to is one the outbox knows, so an answer that is left there by a
   * process that ended in between is put back under its name later.
   */
  const removeExpired = async (filePath: string, loaded: LoadedEntry): Promise<void> => {
    const confirming = await readEntryFile(filePath);
    if (!confirming.ok) return;
    if (confirming.dev !== loaded.dev || confirming.ino !== loaded.ino) return;
    if (!sameEntry(confirming.value, loaded.value)) return;
    const movedPath = newAsidePath();
    try {
      await rename(filePath, movedPath);
    } catch {
      return;
    }
    const moved = await readEntryFile(movedPath);
    if (moved.ok && moved.dev === loaded.dev && moved.ino === loaded.ino && sameEntry(moved.value, loaded.value)) {
      await removeFile(movedPath);
      return;
    }
    await restoreMoved(filePath, movedPath);
  };

  const list = async (): Promise<readonly StartResultEntry[]> => {
    const current = now();
    await removeStaleTemps(current);
    await recoverAside(current);
    const kept: StartResultEntry[] = [];
    for (const loaded of await loadEntries()) {
      // An expired entry that cannot be removed is still not listed.
      if (current - loaded.value.at > ENTRY_TTL_MS) await removeExpired(entryPath(loaded.value.jobId), loaded);
      else kept.push(loaded.value);
    }
    return kept;
  };

  const remove = async (jobId: string): Promise<boolean> =>
    (await isRealDirectory()) && (await removeOldest([entryPath(jobId)], 1)) === 1;

  /** Gives the entry its second name without replacing a file. A second name it already has is as good as a new one. */
  const linkConflict = async (finalPath: string, conflictPath: string): Promise<boolean> => {
    try {
      await link(finalPath, conflictPath);
      return true;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') return false;
      const [entry, conflict] = [await lstat(finalPath), await lstat(conflictPath)];
      return entry.ino === conflict.ino && entry.dev === conflict.dev;
    }
  };

  /**
   * Links the entry to its conflict name, flushes, then removes the first name, so no moment is without the entry.
   * After a crash in between both names are there: `list` still returns the entry, `put` answers `exists`, and the
   * next `quarantine` finishes the work. Another file under the conflict name stays, and so does the entry.
   */
  const setAside = async (finalPath: string, conflictPath: string): Promise<boolean> => {
    if (!(await isRealDirectory()) || !(await linkConflict(finalPath, conflictPath))) return false;
    await syncDirectory();
    await removeFile(finalPath);
    return !(await pathExists(finalPath));
  };

  const quarantine = async (jobId: string): Promise<QuarantineAnswer> => {
    const finalPath = entryPath(jobId);
    const conflictPath = `${finalPath}${CONFLICT_SUFFIX}`;
    if (!(await setAside(finalPath, conflictPath).catch(() => false))) return { ok: false, dropped: 0 };
    // If this flush fails, at worst a crash brings the first name back, and the entry is set aside again.
    await syncDirectory().catch(() => undefined);
    return { ok: true, dropped: await pruneConflicts(conflictPath) };
  };

  return {
    put: (input) => serial(() => put(input)),
    list: () => serial(list),
    remove: (jobId) => serial(() => remove(jobId)),
    quarantine: (jobId) => serial(() => quarantine(jobId)),
  };
}

function isStartJob(request: LaneDispatchLaunchRequest): boolean {
  const prefix = `${request.attemptId}.p`;
  return request.jobId.startsWith(prefix) && START_INDEX.test(request.jobId.slice(prefix.length));
}

function notifyDropped(onDropped: (() => unknown) | undefined): void {
  if (onDropped === undefined) return;
  try {
    const result = onDropped();
    if (result instanceof Promise) void result.catch(() => undefined);
  } catch {
    // An error in the notification changes nothing.
  }
}

/** Waits for the task, which never rejects, but no longer than the bound. */
async function waitAtMost(task: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([task, bound]);
  clearTimeout(timer);
}

/**
 * Wraps a launcher: every real start's answer is put in the outbox before the answer is returned, unless the store
 * takes longer than five seconds: a disk that hangs does not hold the answer back. `settled` waits until no start is
 * in progress and no answer is still being put. `onDropped` is called once, without a value, when older entries had
 * to go to make room.
 */
export function recordingLauncher(
  inner: LaneRunnerLauncher,
  outbox: StartResultOutbox,
  onDropped?: () => unknown,
): RecordingLauncher {
  let active = 0;
  let waiters: Array<() => void> = [];

  const settled = (): Promise<void> =>
    active === 0 ? Promise.resolve() : new Promise<void>((resolve) => waiters.push(resolve));

  const release = (): void => {
    active -= 1;
    if (active > 0) return;
    const pending = waiters;
    waiters = [];
    for (const resolve of pending) resolve();
  };

  /** Stores the answer and then releases the start. A write that fails changes nothing for the start. */
  const keep = async ({ jobId, leaseId, epoch }: LaneDispatchLaunchRequest, result: LaneDispatchResult): Promise<void> => {
    try {
      const stored = await outbox.put({ jobId, leaseId, epoch, result });
      if (stored.dropped > 0) notifyDropped(onDropped);
    } catch {
      // The start has its answer either way.
    } finally {
      release();
    }
  };

  const launch = async (request: LaneDispatchLaunchRequest): Promise<LaneDispatchLaunchOutcome> => {
    if (!isStartJob(request)) return inner.launch(request);
    active += 1;
    let answer: LaneDispatchLaunchOutcome;
    try {
      answer = await inner.launch(request);
    } catch (error) {
      release();
      throw error;
    }
    await waitAtMost(keep(request, answer), PUT_WAIT_MS);
    return answer;
  };

  return { launch, settled };
}
