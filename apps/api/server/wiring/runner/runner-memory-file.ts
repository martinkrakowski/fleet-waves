// Bounded persistence for what the lease store remembers across a restart: the last grant of each
// job, its cancels, the results of jobs and the late results of starts. The file holds no token and
// no digest of one. It is written whole through a private temporary file, flushed and renamed, and
// decoded once through one schema at the boundary. An unreadable file is moved aside, never deleted.
// The file set aside is itself the lasting sign that something was lost: as long as it is recent, every
// load answers `recovered`, whether or not a new file is there by then. Nothing else has to be saved for
// that, and nothing here removes such a file. A file that is gone although the directory was used before
// is a loss as well: an empty file with such a name is put there for it.
//
// What a save promises. Everything that can be done before the rename is done before it, so a failure
// up to and including the rename leaves the old file untouched. The rename is the point of no return.
// Only the flush of the directory comes after it, and when that fails the new file is in place but is
// not known to survive a power loss: the save answers false. No order of file system calls avoids
// this, because the rename can only be flushed once it has happened, and putting the old file back
// would be one more rename that needs the same flush. So `false` means "not confirmed", never "the old
// content is still there": the file is then whole and holds either the old or the new memory. A caller
// must not act on a memory whose save answered false, and must be correct when a later load returns it.
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { readBoundedDenseArray, snapshotPlainDataRecord } from "@fleet/work-execution";

import { RUNNER_ID_PATTERN } from "./runner-credentials.js";
import { JOB_MEMORY_MS, MAX_CANCELLED_JOBS, MAX_EPOCH_MARKS, RESERVED_JOB_IDS } from "./runner-leases.js";
import { MAX_COMPLETED_OUTCOMES, MAX_OUTCOME_BYTES } from "./runner-limits.js";

export const MEMORY_VERSION = 1;
export const MAX_MEMORY_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_LATE_RESULTS = 256;
export const MAX_LATE_RESULT_BYTES = 8 * 1024;

const DIRECTORY_NAME = "runner-state";
const FILE_NAME = "memory.json";
/** The names `save` gives its temporary files, and nothing else. */
const TEMP_NAME = /^memory\.json\.\d+-[0-9a-f]{16}\.tmp$/;
/** The name of a file set aside: this prefix, then the time it was set aside at. */
const ASIDE_PREFIX = `${FILE_NAME}.unreadable-`;
const ASIDE_TIME = /^(\d+)(?:-|$)/;

export interface RunnerMemoryGrant {
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly runnerId: string;
  readonly hostScope: string;
  readonly at: number;
}

/** An epoch that was accepted but not granted: it has no lease and no runner, so nothing can be claimed for it. */
export interface RunnerMemoryPendingEpoch {
  readonly jobId: string;
  readonly epoch: number;
  readonly at: number;
  readonly pending: true;
}

export type RunnerMemoryEpoch = RunnerMemoryGrant | RunnerMemoryPendingEpoch;

export interface RunnerMemoryCancel {
  readonly jobId: string;
  readonly at: number;
}

export interface RunnerMemoryOutcomeBody {
  readonly jobId: string;
  readonly at: number;
  readonly body: string;
}

export interface RunnerMemoryOutcomeTooLarge {
  readonly jobId: string;
  readonly at: number;
  readonly tooLarge: true;
}

export type RunnerMemoryOutcome = RunnerMemoryOutcomeBody | RunnerMemoryOutcomeTooLarge;

export interface RunnerMemoryLateResult {
  readonly jobId: string;
  readonly at: number;
  readonly body: string;
}

/** Every list is oldest first. */
export interface RunnerMemory {
  /** The last epoch of each job, granted or only accepted. */
  readonly grants: readonly RunnerMemoryEpoch[];
  readonly cancels: readonly RunnerMemoryCancel[];
  readonly outcomes: readonly RunnerMemoryOutcome[];
  readonly lateResults: readonly RunnerMemoryLateResult[];
}

/**
 * `recovered` is true when an unreadable file was moved aside, or a missing one noticed, now or less than
 * JOB_MEMORY_MS ago: what the memory does not hold may still have happened, until `recoveredUntil`,
 * JOB_MEMORY_MS after the youngest such loss. `ok: false` means that the file or its directory cannot be used at all: the caller keeps no memory.
 */
export type RunnerMemoryLoadResult =
  | { readonly ok: true; readonly memory: RunnerMemory; readonly recovered: false }
  | { readonly ok: true; readonly memory: RunnerMemory; readonly recovered: true; readonly recoveredUntil: number }
  | { readonly ok: false };

export interface RunnerMemoryFileOptions {
  readonly stateDir: string;
  readonly now?: () => number;
  /** Whether a process kept its memory here before: a file that is missing then was lost. */
  readonly usedBefore?: boolean;
}

export interface RunnerMemoryFile {
  load(): RunnerMemoryLoadResult;
  /**
   * True once the memory is on disk and flushed. False when that is not confirmed: the file is whole
   * and holds the old memory or, when only the last flush failed, the new one.
   */
  save(memory: RunnerMemory): boolean;
}

type FieldCheck = (value: unknown) => boolean;
type FieldTable = Readonly<Record<string, FieldCheck>>;

const isId = (value: unknown): boolean => typeof value === "string" && RUNNER_ID_PATTERN.test(value);
const isJobId = (value: unknown): boolean => isId(value) && !RESERVED_JOB_IDS.has(value);
const isTime = (value: unknown): boolean =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isBody = (limit: number): FieldCheck =>
  (value): boolean => typeof value === "string" && Buffer.byteLength(value, "utf8") <= limit;
const isTrue = (value: unknown): boolean => value === true;

const GRANT_FIELDS: FieldTable = {
  jobId: isJobId,
  leaseId: isId,
  epoch: isTime,
  runnerId: isId,
  hostScope: isId,
  at: isTime,
};
const PENDING_FIELDS: FieldTable = { jobId: isJobId, epoch: isTime, at: isTime, pending: isTrue };
const CANCEL_FIELDS: FieldTable = { jobId: isJobId, at: isTime };
const OUTCOME_BODY_FIELDS: FieldTable = { jobId: isJobId, at: isTime, body: isBody(MAX_OUTCOME_BYTES) };
const OUTCOME_TOO_LARGE_FIELDS: FieldTable = { jobId: isJobId, at: isTime, tooLarge: isTrue };
const LATE_RESULT_FIELDS: FieldTable = { jobId: isJobId, at: isTime, body: isBody(MAX_LATE_RESULT_BYTES) };
const ROOT_KEYS = ["v", "grants", "cancels", "outcomes", "lateResults"] as const;

export function emptyRunnerMemory(): RunnerMemory {
  return { grants: [], cancels: [], outcomes: [], lateResults: [] };
}

/** Decode one plain record with exactly the fields of `table`, each checked by its own field check. */
function readRecord(value: unknown, table: FieldTable): Record<string, unknown> | null {
  const record = snapshotPlainDataRecord(value);
  if (record === null) {
    return null;
  }
  const keys = Object.keys(record);
  if (keys.length !== Object.keys(table).length) {
    return null;
  }
  for (const key of keys) {
    if (!Object.hasOwn(table, key) || !table[key]!(record[key])) {
      return null;
    }
  }
  return record;
}

function readEpoch(value: unknown): RunnerMemoryEpoch | null {
  const record = readRecord(value, GRANT_FIELDS);
  if (record !== null) {
    return {
      jobId: record.jobId as string,
      leaseId: record.leaseId as string,
      epoch: record.epoch as number,
      runnerId: record.runnerId as string,
      hostScope: record.hostScope as string,
      at: record.at as number,
    };
  }
  const pending = readRecord(value, PENDING_FIELDS);
  return pending === null ? null : {
    jobId: pending.jobId as string, epoch: pending.epoch as number, at: pending.at as number, pending: true,
  };
}

function readCancel(value: unknown): RunnerMemoryCancel | null {
  const record = readRecord(value, CANCEL_FIELDS);
  return record === null ? null : { jobId: record.jobId as string, at: record.at as number };
}

function readOutcome(value: unknown): RunnerMemoryOutcome | null {
  const body = readRecord(value, OUTCOME_BODY_FIELDS);
  if (body !== null) {
    return { jobId: body.jobId as string, at: body.at as number, body: body.body as string };
  }
  const large = readRecord(value, OUTCOME_TOO_LARGE_FIELDS);
  return large === null ? null : { jobId: large.jobId as string, at: large.at as number, tooLarge: true };
}

function readLateResult(value: unknown): RunnerMemoryLateResult | null {
  const record = readRecord(value, LATE_RESULT_FIELDS);
  return record === null ? null : { jobId: record.jobId as string, at: record.at as number, body: record.body as string };
}

function readList<T>(value: unknown, cap: number, read: (item: unknown) => T | null): T[] | null {
  const dense = readBoundedDenseArray(value, cap);
  if (dense === null) {
    return null;
  }
  const out: T[] = [];
  for (const item of dense.array) {
    const decoded = read(item);
    if (decoded === null) {
      return null;
    }
    out.push(decoded);
  }
  return out;
}

/** The single schema for the file and for a memory about to be saved; null means unreadable. */
function decodeRoot(value: unknown): RunnerMemory | null {
  const root = snapshotPlainDataRecord(value);
  if (root === null || Object.keys(root).length !== ROOT_KEYS.length || root.v !== MEMORY_VERSION) {
    return null;
  }
  for (const key of ROOT_KEYS) {
    if (!Object.hasOwn(root, key)) {
      return null;
    }
  }
  const grants = readList(root.grants, MAX_EPOCH_MARKS, readEpoch);
  if (grants === null) {
    return null;
  }
  const cancels = readList(root.cancels, MAX_CANCELLED_JOBS, readCancel);
  if (cancels === null) {
    return null;
  }
  const outcomes = readList(root.outcomes, MAX_COMPLETED_OUTCOMES, readOutcome);
  if (outcomes === null) {
    return null;
  }
  const lateResults = readList(root.lateResults, MAX_LATE_RESULTS, readLateResult);
  return lateResults === null ? null : { grants, cancels, outcomes, lateResults };
}

function decodeFile(bytes: Buffer): RunnerMemory | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return decodeRoot(parsed);
}

/** Clamp future times, drop entries past the memory time and keep the last entry of each job. */
function normalize<T extends { readonly jobId: string; readonly at: number }>(entries: readonly T[], now: number): T[] {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (seen.has(entry.jobId) || now - Math.min(entry.at, now) >= JOB_MEMORY_MS) {
      continue;
    }
    seen.add(entry.jobId);
    kept.push(entry.at > now ? { ...entry, at: now } : entry);
  }
  return kept.reverse();
}

function normalizeMemory(memory: RunnerMemory, now: number): RunnerMemory {
  return {
    grants: normalize(memory.grants, now),
    cancels: normalize(memory.cancels, now),
    outcomes: normalize(memory.outcomes, now),
    lateResults: normalize(memory.lateResults, now),
  };
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // the result is already decided
  }
}

function isMissing(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

/** `bad` is a file whose content or kind is wrong; `failed` is an error that tells nothing about the file. */
type FileRead = { readonly kind: "missing" | "bad" | "failed" } | { readonly kind: "ok"; readonly bytes: Buffer };

/** What an error of open or read means: only a path that is there and no regular file, a link for one, is `bad`. */
function readFailure(filePath: string, error: unknown): FileRead {
  if (isMissing(error)) {
    return { kind: "missing" };
  }
  try {
    return { kind: lstatSync(filePath).isFile() ? "failed" : "bad" };
  } catch {
    return { kind: "failed" };
  }
}

function readFileBytes(filePath: string): FileRead {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(fd);
    if (
      !stats.isFile() ||
      (typeof process.getuid === "function" && stats.uid !== process.getuid()) ||
      (stats.mode & 0o177) !== 0 ||
      stats.size > MAX_MEMORY_FILE_BYTES
    ) {
      return { kind: "bad" };
    }
    const buffer = Buffer.alloc(MAX_MEMORY_FILE_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read === 0) {
        break;
      }
      total += read;
    }
    return total > MAX_MEMORY_FILE_BYTES ? { kind: "bad" } : { kind: "ok", bytes: buffer.subarray(0, total) };
  } catch (error: unknown) {
    return readFailure(filePath, error);
  } finally {
    if (fd !== null) {
      closeQuietly(fd);
    }
  }
}

/** The latest time that is taken for a loss: a clock that is wrong by more must not close the store for good. */
function latestLoss(now: number): number {
  return now + JOB_MEMORY_MS;
}

/**
 * When the memory was lost, at the latest: now, or the newest change of the directory or a file in it. Those times keep
 * a clock that was set back from dating the loss before work it follows. Throws when the directory cannot be read.
 */
function lossTime(dir: string, now: number): number {
  const paths = [dir, ...readdirSync(dir).map((name) => join(dir, name))];
  const newest = Math.max(now, ...paths.map((path) => Math.ceil(lstatSync(path).mtimeMs)));
  return Math.min(newest, latestLoss(now));
}

/** Move the unreadable file aside and flush that: only then is it certain that later loads see it. */
function recover(dir: string, filePath: string, now: number): RunnerMemoryLoadResult {
  let lostAt: number;
  try {
    lostAt = lossTime(dir, now);
    renameSync(filePath, join(dir, `${ASIDE_PREFIX}${lostAt}-${randomBytes(6).toString("hex")}`));
    flushDirectory(dir);
  } catch {
    return { ok: false };
  }
  return { ok: true, memory: emptyRunnerMemory(), recovered: true, recoveredUntil: lostAt + JOB_MEMORY_MS };
}

/** The missing file of a directory that was used before: leave an empty file as the sign of the loss, flushed like a file moved aside. */
function noticeMissing(dir: string, now: number): RunnerMemoryLoadResult {
  let lostAt: number;
  try {
    lostAt = lossTime(dir, now);
    closeSync(openSync(join(dir, `${ASIDE_PREFIX}${lostAt}-missing-${randomBytes(6).toString("hex")}`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
    flushDirectory(dir);
  } catch {
    return { ok: false };
  }
  return { ok: true, memory: emptyRunnerMemory(), recovered: true, recoveredUntil: lostAt + JOB_MEMORY_MS };
}

/**
 * JOB_MEMORY_MS after the youngest file was set aside, or 0 without one. A name without a time is judged by the change
 * time of the file; one more than JOB_MEMORY_MS ahead counts as that, a directory that cannot be read as now.
 */
function recoveredUntil(dir: string, now: number): number {
  try {
    const times = readdirSync(dir).filter((name) => name.startsWith(ASIDE_PREFIX)).map((name) => {
      const written = ASIDE_TIME.exec(name.slice(ASIDE_PREFIX.length))?.[1];
      const at = written === undefined ? lstatSync(join(dir, name)).ctimeMs : Number(written);
      return Math.min(at, latestLoss(now)) + JOB_MEMORY_MS;
    });
    return Math.max(0, ...times);
  } catch {
    return now + JOB_MEMORY_MS;
  }
}

function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(fd, bytes, offset, bytes.length - offset);
  }
}

/** Open a directory that is no link, belongs to the own user and gives no rights to others. */
function openPrivateDirectory(dir: string): number {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stats = fstatSync(fd);
    if ((typeof process.getuid === "function" && stats.uid !== process.getuid()) || (stats.mode & 0o077) !== 0) {
      throw new Error("private directory required");
    }
    return fd;
  } catch (error: unknown) {
    closeQuietly(fd);
    throw error;
  }
}

/** Whether the directory can be used, is not there yet, or must be left alone. */
function directoryState(dir: string): "usable" | "missing" | "refused" {
  try {
    closeQuietly(openPrivateDirectory(dir));
    return "usable";
  } catch (error: unknown) {
    return isMissing(error) ? "missing" : "refused";
  }
}

function flushDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeQuietly(fd);
  }
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // a leftover temporary file is never read; the next process tries again
  }
}

/** Remove the temporary files that a process which ended in the middle of a save left behind. */
function removeLeftovers(dir: string): void {
  for (const name of readdirSync(dir)) {
    if (TEMP_NAME.test(name)) {
      removeQuietly(join(dir, name));
    }
  }
}

/** Write the bytes to a new private file, flushed and closed. A failure leaves no file behind. */
function writeTemporary(tempPath: string, bytes: Buffer): void {
  const fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  let open = true;
  try {
    // The umask of the process can take rights away from the mode given to open.
    fchmodSync(fd, 0o600);
    writeAll(fd, bytes);
    fsyncSync(fd);
    open = false;
    closeSync(fd);
  } catch (error: unknown) {
    if (open) {
      closeQuietly(fd);
    }
    removeQuietly(tempPath);
    throw error;
  }
}

/** Put the bytes in place of the file. Throws when that failed or, after the rename, is not confirmed. */
function replaceFile(dir: string, filePath: string, bytes: Buffer): void {
  const dirFd = openPrivateDirectory(dir);
  try {
    const tempPath = `${filePath}.${process.pid}-${randomBytes(8).toString("hex")}.tmp`;
    writeTemporary(tempPath, bytes);
    try {
      renameSync(tempPath, filePath);
    } catch (error: unknown) {
      removeQuietly(tempPath);
      throw error;
    }
    // The point of no return: the new file is in place, whatever the flush answers.
    fsyncSync(dirFd);
  } finally {
    closeQuietly(dirFd);
  }
}

/** Create a synchronous, bounded file adapter for one state directory. */
export function createRunnerMemoryFile(options: RunnerMemoryFileOptions): RunnerMemoryFile {
  const stateDir = options.stateDir;
  const now = options.now ?? Date.now;
  const dir = join(stateDir, DIRECTORY_NAME);
  const filePath = join(dir, FILE_NAME);
  let prepared = false;

  /** Once per process: the directory exists, its own entry is flushed, and no old temporary file is left. */
  function prepareDirectory(): void {
    if (prepared) {
      return;
    }
    const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (created !== undefined) {
      const stats = lstatSync(dir);
      if (
        !stats.isDirectory() ||
        (typeof process.getuid === "function" && stats.uid !== process.getuid()) ||
        (stats.mode & 0o077) !== 0
      ) {
        throw new Error("private directory required");
      }
      chmodSync(dir, 0o700);
    }
    closeQuietly(openPrivateDirectory(dir));
    flushDirectory(stateDir);
    removeLeftovers(dir);
    prepared = true;
  }

  return {
    load(): RunnerMemoryLoadResult {
      const directory = directoryState(dir);
      if (directory === "refused") {
        return { ok: false };
      }
      if (directory === "missing") {
        return { ok: true, memory: emptyRunnerMemory(), recovered: false };
      }
      const read = readFileBytes(filePath);
      if (read.kind === "failed") {
        return { ok: false };
      }
      const memory = read.kind === "ok" ? decodeFile(read.bytes) : null;
      const at = now();
      if (read.kind !== "missing" && memory === null) {
        return recover(dir, filePath, at);
      }
      if (read.kind === "missing" && options.usedBefore === true) {
        return noticeMissing(dir, at);
      }
      const known = memory === null ? emptyRunnerMemory() : normalizeMemory(memory, at);
      const until = recoveredUntil(dir, at);
      return at < until
        ? { ok: true, memory: known, recovered: true, recoveredUntil: until }
        : { ok: true, memory: known, recovered: false };
    },
    save(memory: RunnerMemory): boolean {
      const decoded = decodeRoot({ ...memory, v: MEMORY_VERSION });
      if (decoded === null) {
        return false;
      }
      const bytes = Buffer.from(`${JSON.stringify({ v: MEMORY_VERSION, ...decoded })}\n`, "utf8");
      if (bytes.length > MAX_MEMORY_FILE_BYTES) {
        return false;
      }
      try {
        prepareDirectory();
        replaceFile(dir, filePath, bytes);
        return true;
      } catch {
        return false;
      }
    },
  };
}
