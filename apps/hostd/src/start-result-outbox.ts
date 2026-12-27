// Keeps the answer of a lane start on disk until it is confirmed, and remembers which starts are still in progress.
//
// The outbox never removes a result the reader has not taken: neither the age of an entry nor the number of
// stored entries removes one. A reader that comes back after a day still finds the session id of the start it
// asks about. The bound on the number of entries is kept by refusing a new result while the outbox is full,
// and that refusal is reported, so a result never goes missing unnoticed.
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
  /** `stored` when the entry is on disk, `exists` when the job already has one, `failed` when it was not stored. */
  readonly state: PutState;
  /** The number of results this call did not keep: one when the entry was not stored. */
  readonly dropped: number;
}

export interface QuarantineAnswer {
  readonly ok: boolean;
  /** The number of quarantined entries that were removed to keep the bound of the set aside entries. */
  readonly dropped: number;
}

export interface StartResultOutbox {
  /** Stores the answer of a start; the first answer of a job stays and a second one is refused as `exists`. */
  put(input: StartResultInput): Promise<PutAnswer>;
  /** Every stored answer, oldest first. Nothing is removed: an answer stays until the reader confirms it. */
  list(): Promise<readonly StartResultEntry[]>;
  /** The confirmation of the reader: the answer is taken and its file goes. */
  remove(jobId: string): Promise<boolean>;
  /** Sets an answer aside: it stays on disk, is never listed and does not count towards the bound of the entries. */
  quarantine(jobId: string): Promise<QuarantineAnswer>;
}

export interface StartResultOutboxOptions {
  readonly directory: string;
  readonly now?: () => number;
}

export interface RecordingLauncher extends LaneRunnerLauncher {
  /** Resolves when no start is in progress, and at once when there is none. */
  settled(): Promise<void>;
}

const ENTRY_KEYS: readonly string[] = ['v', 'jobId', 'leaseId', 'epoch', 'at', 'result'];
const RESERVED_NAMES: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const MAX_ENTRY_BYTES = 32 * 1024;
/** The number of answers the outbox keeps; a further answer is refused, never traded for an older one. */
const MAX_ENTRIES = 256;
const MAX_QUARANTINED = 64;
const CONFLICT_SUFFIX = '.conflict';
const ENTRY_NAME = /^[0-9a-f]{64}$/;
const CONFLICT_NAME = /^[0-9a-f]{64}\.conflict$/;
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const START_INDEX = /^(?:0|[1-9][0-9]{0,15})$/;

function refuse(reason: StartResultRefusal): StartResultDecode {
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

function decodeEntryText(text: string): StartResultDecode {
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

/** Decodes text the way a stored file is decoded: a typed refusal, never an error. */
export function decodeStartResultText(text: string): StartResultDecode {
  return decodeEntryText(text);
}

export function createStartResultOutbox({ directory, now = Date.now }: StartResultOutboxOptions): StartResultOutbox {
  const entryPath = (jobId: string): string =>
    path.join(directory, createHash('sha256').update(jobId).digest('hex'));

  const readNames = async (): Promise<readonly string[]> => {
    try {
      return await readdir(directory);
    } catch {
      return [];
    }
  };

  const readEntryFile = async (filePath: string): Promise<StartResultDecode> => {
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
      return decodeEntryText(buffer.subarray(0, total).toString('utf8'));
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

  const syncDirectory = async (): Promise<void> => {
    const handle = await open(directory, 'r');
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
    } catch {
      return false;
    }
  };

  const loadEntries = async (): Promise<StartResultEntry[]> => {
    const loaded: StartResultEntry[] = [];
    for (const name of await readNames()) {
      if (!ENTRY_NAME.test(name)) continue;
      const decoded = await readEntryFile(path.join(directory, name));
      if (!decoded.ok) continue;
      const expectedName = createHash('sha256').update(decoded.value.jobId).digest('hex');
      if (name !== expectedName) continue;
      loaded.push(decoded.value);
    }
    loaded.sort((left, right) => left.at - right.at || left.jobId.localeCompare(right.jobId));
    return loaded;
  };

  const removeOldest = async (items: ReadonlyArray<{ filePath: string }>, excess: number): Promise<number> => {
    let removed = 0;
    for (const item of items.slice(0, excess)) {
      try {
        await unlink(item.filePath);
        removed += 1;
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
    }
    if (removed > 0) await syncDirectory();
    return removed;
  };

  /** The number of answers the outbox holds; every one of them waits for the reader. */
  const storedCount = async (): Promise<number> => {
    const names = await readNames();
    // A file that does not hold a readable answer counts too: the bound is on the directory, and a file
    // that is not an answer never takes the place of an answer.
    return names.filter((name) => ENTRY_NAME.test(name)).length;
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

  const pruneConflicts = async (): Promise<number> => {
    const names = (await readNames()).filter((name) => CONFLICT_NAME.test(name));
    if (names.length <= MAX_QUARANTINED) return 0;
    // The set aside entries are the reader's own: it asked for them to be kept apart, and the ones that
    // do not fit are reported as dropped.
    const conflicts: Array<{ age: number; filePath: string }> = [];
    for (const name of names) {
      const filePath = path.join(directory, name);
      conflicts.push({ age: await conflictAge(filePath), filePath });
    }
    conflicts.sort((left, right) => left.age - right.age || left.filePath.localeCompare(right.filePath));
    return removeOldest(conflicts, conflicts.length - MAX_QUARANTINED);
  };

  const makeEntry = (input: StartResultInput): StartResultEntry => ({
    v: 1,
    jobId: input.jobId,
    leaseId: input.leaseId,
    epoch: input.epoch,
    at: now(),
    result: { outcome: input.result.outcome, sessionId: input.result.sessionId, reason: input.result.reason },
  });

  const writeTemp = async (tempPath: string, entry: StartResultEntry): Promise<void> => {
    const handle = await open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(entry)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
  };

  const put = async (input: StartResultInput): Promise<PutAnswer> => {
    let tempPath: string | undefined;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await chmod(directory, 0o700);
      const finalPath = entryPath(input.jobId);
      if (await pathExists(`${finalPath}${CONFLICT_SUFFIX}`)) return { state: 'exists', dropped: 0 };
      // The outbox is full: the new answer is refused, because an answer the reader has not taken is never removed.
      if ((await storedCount()) >= MAX_ENTRIES) return { state: 'failed', dropped: 1 };
      tempPath = path.join(directory, `.tmp-${randomBytes(12).toString('hex')}`);
      await writeTemp(tempPath, makeEntry(input));
      try {
        await link(tempPath, finalPath);
      } catch (error) {
        if (errorCode(error) === 'EEXIST') return { state: 'exists', dropped: 0 };
        throw error;
      }
      await syncDirectory();
      return { state: 'stored', dropped: 0 };
    } catch {
      return { state: 'failed', dropped: 1 };
    } finally {
      if (tempPath !== undefined) {
        try {
          await unlink(tempPath);
        } catch {
          // The temporary file is already gone or could not be removed; the answer stands.
        }
      }
    }
  };

  const list = async (): Promise<readonly StartResultEntry[]> => {
    try {
      // Nothing is removed here: an answer stays on disk until the reader confirms it, so a reader that
      // comes back late still finds the session id of the start it asks about.
      return await loadEntries();
    } catch {
      return [];
    }
  };

  const remove = async (jobId: string): Promise<boolean> => {
    const finalPath = entryPath(jobId);
    let removed = false;
    for (const filePath of [finalPath, `${finalPath}${CONFLICT_SUFFIX}`]) {
      try {
        await unlink(filePath);
        removed = true;
      } catch {
        // Missing or unremovable: the boolean reports it.
      }
    }
    if (removed) {
      try {
        await syncDirectory();
      } catch {
        // The file is already removed.
      }
    }
    return removed;
  };

  const quarantine = async (jobId: string): Promise<QuarantineAnswer> => {
    try {
      const finalPath = entryPath(jobId);
      try {
        await rename(finalPath, `${finalPath}${CONFLICT_SUFFIX}`);
      } catch {
        return { ok: false, dropped: 0 };
      }
      await syncDirectory();
      return { ok: true, dropped: await pruneConflicts() };
    } catch {
      return { ok: false, dropped: 0 };
    }
  };

  return { put, list, remove, quarantine };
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

/**
 * Wraps a launcher: every real start's answer is put in the outbox before the answer is returned, and `settled`
 * waits until no start is in progress. `onDropped` is called once, without a value, when an answer was not kept.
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

  const launch = async (request: LaneDispatchLaunchRequest): Promise<LaneDispatchLaunchOutcome> => {
    active += 1;
    try {
      const answer = await inner.launch(request);
      if (isStartJob(request)) {
        try {
          const stored = await outbox.put({
            jobId: request.jobId,
            leaseId: request.leaseId,
            epoch: request.epoch,
            result: answer,
          });
          if (stored.dropped > 0) notifyDropped(onDropped);
        } catch {
          // A write that fails changes nothing for the start.
        }
      }
      return answer;
    } finally {
      active -= 1;
      if (active === 0) {
        const pending = waiters;
        waiters = [];
        for (const resolve of pending) resolve();
      }
    }
  };

  return { launch, settled };
}
