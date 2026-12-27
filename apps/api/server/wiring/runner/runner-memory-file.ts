// Bounded persistence for what the lease store remembers across a restart: the last grant of each
// job, its cancels, the results of jobs and the late results of starts. The file holds no token and
// no digest of one. It is written whole through a private temporary file, flushed and renamed, and
// decoded once through one schema at the boundary. An unreadable file is moved aside, never deleted.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { readBoundedDenseArray, snapshotPlainDataRecord } from "@fleet/work-execution";

import { RUNNER_ID_PATTERN } from "./runner-credentials.js";
import { JOB_MEMORY_MS, MAX_CANCELLED_JOBS, MAX_EPOCH_MARKS } from "./runner-leases.js";
import { MAX_COMPLETED_OUTCOMES, MAX_OUTCOME_BYTES } from "./runner-limits.js";

export const MEMORY_VERSION = 1;
export const MAX_MEMORY_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_LATE_RESULTS = 256;
export const MAX_LATE_RESULT_BYTES = 8 * 1024;

const DIRECTORY_NAME = "runner-state";
const FILE_NAME = "memory.json";

export interface RunnerMemoryGrant {
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly runnerId: string;
  readonly hostScope: string;
  readonly at: number;
}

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
  readonly grants: readonly RunnerMemoryGrant[];
  readonly cancels: readonly RunnerMemoryCancel[];
  readonly outcomes: readonly RunnerMemoryOutcome[];
  readonly lateResults: readonly RunnerMemoryLateResult[];
}

export type RunnerMemoryLoadResult =
  | { readonly ok: true; readonly memory: RunnerMemory; readonly recovered: boolean }
  | { readonly ok: false };

export interface RunnerMemoryFileOptions {
  readonly stateDir: string;
  readonly now?: () => number;
}

export interface RunnerMemoryFile {
  load(): RunnerMemoryLoadResult;
  save(memory: RunnerMemory): boolean;
}

type FieldCheck = (value: unknown) => boolean;
type FieldTable = Readonly<Record<string, FieldCheck>>;

const RESERVED_IDS = new Set(["__proto__", "constructor", "prototype"]);
const isId = (value: unknown): boolean =>
  typeof value === "string" && !RESERVED_IDS.has(value) && RUNNER_ID_PATTERN.test(value);
const isTime = (value: unknown): boolean =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isBody = (limit: number): FieldCheck =>
  (value): boolean => typeof value === "string" && Buffer.byteLength(value, "utf8") <= limit;
const isTrue = (value: unknown): boolean => value === true;

const GRANT_FIELDS: FieldTable = {
  jobId: isId,
  leaseId: isId,
  epoch: isTime,
  runnerId: isId,
  hostScope: isId,
  at: isTime,
};
const CANCEL_FIELDS: FieldTable = { jobId: isId, at: isTime };
const OUTCOME_BODY_FIELDS: FieldTable = { jobId: isId, at: isTime, body: isBody(MAX_OUTCOME_BYTES) };
const OUTCOME_TOO_LARGE_FIELDS: FieldTable = { jobId: isId, at: isTime, tooLarge: isTrue };
const LATE_RESULT_FIELDS: FieldTable = { jobId: isId, at: isTime, body: isBody(MAX_LATE_RESULT_BYTES) };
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

function readGrant(value: unknown): RunnerMemoryGrant | null {
  const record = readRecord(value, GRANT_FIELDS);
  return record === null ? null : {
    jobId: record.jobId as string,
    leaseId: record.leaseId as string,
    epoch: record.epoch as number,
    runnerId: record.runnerId as string,
    hostScope: record.hostScope as string,
    at: record.at as number,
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
  const grants = readList(root.grants, MAX_EPOCH_MARKS, readGrant);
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

type FileRead = { readonly kind: "missing" } | { readonly kind: "bad" } | { readonly kind: "ok"; readonly bytes: Buffer };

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
    return isMissing(error) ? { kind: "missing" } : { kind: "bad" };
  } finally {
    if (fd !== null) {
      closeQuietly(fd);
    }
  }
}

function recover(filePath: string, now: number): RunnerMemoryLoadResult {
  const aside = `${filePath}.unreadable-${now}-${randomBytes(6).toString("hex")}`;
  try {
    renameSync(filePath, aside);
  } catch {
    return { ok: false };
  }
  return { ok: true, memory: emptyRunnerMemory(), recovered: true };
}

function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(fd, bytes, offset, bytes.length - offset);
  }
}

function prepareDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stats = lstatSync(dir);
  if (
    !stats.isDirectory() ||
    (typeof process.getuid === "function" && stats.uid !== process.getuid()) ||
    (stats.mode & 0o077) !== 0
  ) {
    throw new Error("private directory required");
  }
}

function flushDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeQuietly(fd);
  }
}

/** Create a synchronous, bounded file adapter for one state directory. */
export function createRunnerMemoryFile(options: RunnerMemoryFileOptions): RunnerMemoryFile {
  const stateDir = options.stateDir;
  const now = options.now ?? Date.now;
  const filePath = join(stateDir, DIRECTORY_NAME, FILE_NAME);
  const dir = join(stateDir, DIRECTORY_NAME);

  return {
    load(): RunnerMemoryLoadResult {
      const read = readFileBytes(filePath);
      if (read.kind === "missing") {
        return { ok: true, memory: emptyRunnerMemory(), recovered: false };
      }
      if (read.kind === "bad") {
        return recover(filePath, now());
      }
      const memory = decodeFile(read.bytes);
      if (memory === null) {
        return recover(filePath, now());
      }
      return { ok: true, memory: normalizeMemory(memory, now()), recovered: false };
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
      let tempPath: string | null = null;
      let backupPath: string | null = null;
      let renamed = false;
      let restoreFailed = false;
      let fd: number | null = null;
      try {
        prepareDirectory(dir);
        tempPath = `${filePath}.${process.pid}-${randomBytes(8).toString("hex")}.tmp`;
        fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        writeAll(fd, bytes);
        fsyncSync(fd);
        closeQuietly(fd);
        fd = null;
        backupPath = `${filePath}.${process.pid}-${randomBytes(8).toString("hex")}.bak`;
        try {
          linkSync(filePath, backupPath);
        } catch (error: unknown) {
          if (!isMissing(error)) {
            throw error;
          }
          backupPath = null;
        }
        renameSync(tempPath, filePath);
        tempPath = null;
        renamed = true;
        flushDirectory(dir);
        if (backupPath !== null) {
          rmSync(backupPath, { force: true });
          backupPath = null;
        }
        return true;
      } catch {
        if (renamed) {
          if (backupPath !== null) {
            try {
              renameSync(backupPath, filePath);
              backupPath = null;
            } catch {
              restoreFailed = true;
            }
          } else {
            try {
              rmSync(filePath, { force: true });
            } catch {
              // the old file was absent, so there is none to keep
            }
          }
          try {
            flushDirectory(dir);
          } catch {
            // the result is already decided
          }
        }
        return false;
      } finally {
        if (fd !== null) {
          closeQuietly(fd);
        }
        if (tempPath !== null) {
          try {
            rmSync(tempPath, { force: true });
          } catch {
            // the result is already decided
          }
        }
        if (backupPath !== null && !(renamed && restoreFailed)) {
          try {
            rmSync(backupPath, { force: true });
          } catch {
            // the result is already decided
          }
        }
      }
    },
  };
}
