import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, statSync, writeFileSync, type Dir } from 'node:fs';
import { GATE_JOB_REF_PATTERN, GATE_LIST_MAX_ENTRIES, GATE_LIST_MAX_SKIPPED, decodeGateListArgs, decodeGatePollArgs, type JsonObject } from '@fleet/hostd-protocol';
import type { ConfigLoadResult } from '../config.js';
import { listWorktreeJobs, unregisterWorktreeJob } from '../worktree-index.js';
import { resolveConfinedGateJobDir } from '../paths.js';
import type { VerbHandlerOutcome } from '../session.js';
import { SYSTEM_PROCESS_READER, processPresence, type ProcessReader } from './process-presence.js';

const MAX_PID = 2 ** 22;
const MAX_EXIT_CODE = 255;
const MAX_STATE_FILE_BYTES = 64 * 1024;
const MAX_RUN_ID_LENGTH = 128;
/** Time after a job's end that its supervisor gets to write its own record. */
const RECORD_GRACE_SECONDS = 10;

/**
 * Bound on every name the `gate.list` scan reads, matching or not: an answer
 * that read more is `truncated`, and exactly this many is still complete.
 */
export const GATE_LIST_MAX_TOTAL_ENTRIES = 8192;

/** The caps one `gate.list` scan runs under. */
export interface GateListLimits {
  readonly maxEntries: number;
  readonly maxTotalEntries: number;
}

export interface GateReadOptions {
  readonly config: ConfigLoadResult;
  /** Lower limits for tests; the default is the full bound of each. */
  readonly listLimits?: Partial<GateListLimits>;
  /** The process table reads; tests replace them. */
  readonly processReader?: ProcessReader;
}

type Presence = 'present' | 'absent' | 'error';

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT';
}

type TextRead = { ok: true; text: string } | { ok: false; missing: boolean; refused: boolean };

/**
 * Reads a small regular file without following a link or blocking: the path
 * must be a regular file by lstat, is opened non-blocking with no-follow, is
 * re-checked by fstat and is size-capped. Anything else is refused.
 */
function readTextFile(filePath: string): TextRead {
  let fd: number | null = null;
  try {
    const before = lstatSync(filePath);
    if (!before.isFile() || before.size > MAX_STATE_FILE_BYTES) return { ok: false, missing: false, refused: true };
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const after = fstatSync(fd);
    if (!after.isFile() || after.size > MAX_STATE_FILE_BYTES) return { ok: false, missing: false, refused: true };
    const buffer = Buffer.alloc(MAX_STATE_FILE_BYTES + 1);
    let total = 0;
    for (;;) {
      const count = readSync(fd, buffer, total, buffer.length - total, null);
      if (count === 0) break;
      total += count;
      if (total > MAX_STATE_FILE_BYTES) return { ok: false, missing: false, refused: true };
    }
    return { ok: true, text: buffer.subarray(0, total).toString('utf8') };
  } catch (error) {
    return { ok: false, missing: isEnoent(error), refused: false };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function presence(filePath: string): Presence {
  try {
    lstatSync(filePath);
    return 'present';
  } catch (error) {
    return isEnoent(error) ? 'absent' : 'error';
  }
}

function parseCount(token: string | undefined): number | null {
  if (token === undefined || !/^[0-9]{1,15}$/.test(token)) return null;
  const value = Number(token);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

interface GateMeta {
  readonly start: number;
  readonly deadline: number;
  readonly runId: string | null;
}

function readGateMeta(jobDir: string): { ok: true; meta: GateMeta } | { ok: false; missing: boolean; refused: boolean } {
  const read = readTextFile(`${jobDir}/meta`);
  if (!read.ok) return { ok: false, missing: read.missing, refused: read.refused };
  const tokens = read.text.trim().split(/\s+/);
  if (tokens.length < 2 || tokens.length > 3) return { ok: false, missing: false, refused: false };
  const start = parseCount(tokens[0]);
  const deadline = parseCount(tokens[1]);
  if (start === null || deadline === null) return { ok: false, missing: false, refused: false };
  const runToken = tokens.length === 3 ? tokens[2] : undefined;
  if (runToken !== undefined && runToken.length > MAX_RUN_ID_LENGTH) return { ok: false, missing: false, refused: true };
  const runId = runToken === undefined || runToken === '-' ? null : runToken;
  return { ok: true, meta: { start, deadline, runId } };
}

interface GateExit {
  readonly code: number;
  readonly ended: number;
  readonly mac: string | null;
}

function readGateExit(jobDir: string): { ok: true; exit: GateExit } | { ok: false; missing: boolean } {
  const read = readTextFile(`${jobDir}/exit`);
  if (!read.ok) return { ok: false, missing: read.missing };
  const tokens = read.text.trim().split(/\s+/);
  if (tokens.length === 2) {
    const code = parseCount(tokens[0]);
    const ended = parseCount(tokens[1]);
    if (code === null || (code !== 126 && code !== 127) || ended === null) return { ok: false, missing: false };
    return { ok: true, exit: { code, ended, mac: null } };
  }
  if (tokens.length !== 3) return { ok: false, missing: false };
  const code = parseCount(tokens[0]);
  const ended = parseCount(tokens[1]);
  const mac = tokens[2];
  if (code === null || code > MAX_EXIT_CODE || ended === null) return { ok: false, missing: false };
  if (mac.length === 0 || mac.length > 64) return { ok: false, missing: false };
  return { ok: true, exit: { code, ended, mac } };
}

function parsePid(jobDir: string): { ok: true; pid: number | null } | { ok: false; refused: boolean } {
  const read = readTextFile(`${jobDir}/pid`);
  if (!read.ok) return read.missing ? { ok: true, pid: null } : { ok: false, refused: read.refused };
  const pid = parseCount(read.text.trim());
  if (pid === null || pid === 0 || pid > MAX_PID) return { ok: false, refused: false };
  return { ok: true, pid };
}

function pollResult(state: string, meta: GateMeta, exit?: GateExit): JsonObject {
  return {
    state,
    start: meta.start,
    deadline: meta.deadline,
    code: exit?.code ?? null,
    ended: exit?.ended ?? null,
    mac: exit?.mac ?? null,
  };
}

function refuseInternal(): VerbHandlerOutcome {
  return { ok: false, code: 'internal' };
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === code;
}

/** True while a process group led by `pid` still has at least one member. */
function groupHasMember(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    // Any error other than ESRCH leaves the group's existence unknown, so it
    // is treated as present rather than as gone.
    return !hasErrorCode(error, 'ESRCH');
  }
}

/**
 * True within the grace time after the deadline unless the job's supervisor is known to be gone. The
 * grace time bounds an `unknown` one, and nothing is signalled on this answer.
 */
function supervisorMayStillRecord(jobDir: string, meta: GateMeta, reader: ProcessReader): boolean {
  if (Date.now() / 1000 >= meta.deadline + RECORD_GRACE_SECONDS) return false;
  const pidRead = parsePid(jobDir);
  return pidRead.ok && pidRead.pid !== null && processPresence(pidRead.pid, jobDir, reader) !== 'gone';
}

function expireOverdueJob(jobDir: string, meta: GateMeta, reader: ProcessReader): VerbHandlerOutcome {
  const pidRead = parsePid(jobDir);
  if (!pidRead.ok) return refuseInternal();
  // No published pid means no process is live, so nothing is signalled and the
  // marker is written below.
  const pid = pidRead.pid;
  if (pid === null) {
    // fall through to the marker write
  } else if (processPresence(pid, jobDir, reader) === 'alive') {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      // ESRCH means the whole group is already gone.
      if (!hasErrorCode(error, 'ESRCH')) return refuseInternal();
    }
  } else if (groupHasMember(pid)) {
    // The recorded leader is gone or cannot be identified, and its group still
    // has a member: the leader may be starting a program, it may have exited
    // while descendants remain, or its pid may have been reused. These cannot be told apart here, so the poll refuses rather
    // than signalling an unverified group or reporting TIMEOUT while work may
    // still be running.
    return refuseInternal();
  }
  try {
    writeFileSync(`${jobDir}/timed-out`, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (!hasErrorCode(error, 'EEXIST')) return refuseInternal();
  }
  return { ok: true, result: pollResult('TIMEOUT', meta) };
}

/**
 * `gate.poll`: one job's state from its state directory. A poll shortly after the deadline answers
 * `TIMEOUT` and leaves a supervisor that is still there to finish. A later one, or one that finds it
 * gone, kills the verified process group and writes `timed-out`, while still
 * returning the stored `mac` unchanged. When the job's process state cannot be
 * verified — a malformed pid file, or a dead or unidentified leader whose group still has members —
 * the poll refuses as `internal` without writing the marker, so a later poll
 * retries. Before the deadline an unidentified process reads `RUNNING`: only a known end reads `DIED`.
 * A missing pid file means no process is live: the marker is written. The key is never read because it is never present on this host.
 */
export function createGatePollHandler(options: GateReadOptions): { handle(args: unknown): Promise<VerbHandlerOutcome> } {
  const reader = options.processReader ?? SYSTEM_PROCESS_READER;
  return {
    handle: async (args: unknown): Promise<VerbHandlerOutcome> => {
      if (!options.config.ok) return { ok: false, code: 'not-registered' };
      const decoded = decodeGatePollArgs(args);
      if (!decoded.ok) return { ok: false, code: 'invalid-args' };
      const { jobRef } = decoded.value;
      const confined = resolveConfinedGateJobDir(options.config.config.gateStateDir, jobRef);
      if (!confined.ok) return { ok: false, code: confined.code };
      if (confined.jobDir === null) {
        return {
          ok: true,
          result: { state: 'LOST', start: null, deadline: null, code: null, ended: null, mac: null },
        };
      }
      const jobDir = confined.jobDir;
      const meta = readGateMeta(jobDir);
      if (!meta.ok) return refuseInternal();
      const timed = presence(`${jobDir}/timed-out`);
      if (timed === 'error') return refuseInternal();
      if (timed === 'present') return { ok: true, result: pollResult('TIMEOUT', meta.meta) };
      const exitRead = readGateExit(jobDir);
      if (!exitRead.ok && !exitRead.missing) return refuseInternal();
      if (exitRead.ok) return { ok: true, result: pollResult('FINISHED', meta.meta, exitRead.exit) };
      if (Date.now() / 1000 >= meta.meta.deadline) {
        if (supervisorMayStillRecord(jobDir, meta.meta, reader)) return { ok: true, result: pollResult('TIMEOUT', meta.meta) };
        return expireOverdueJob(jobDir, meta.meta, reader);
      }
      const pidRead = parsePid(jobDir);
      if (!pidRead.ok) return refuseInternal();
      if (pidRead.pid === null || processPresence(pidRead.pid, jobDir, reader) !== 'gone') {
        return { ok: true, result: pollResult('RUNNING', meta.meta) };
      }
      const recheck = readGateExit(jobDir);
      if (!recheck.ok && !recheck.missing) return refuseInternal();
      if (recheck.ok) return { ok: true, result: pollResult('FINISHED', meta.meta, recheck.exit) };
      return { ok: true, result: pollResult('DIED', meta.meta) };
    },
  };
}

interface ListJob {
  readonly jobRef: string;
  readonly state: string;
  readonly start: number;
  readonly deadline: number;
  readonly runId: string | null;
}

/**
 * The listed state, or `null` when a state file is refused (the entry is skipped).
 *
 * The deadline is applied as the poll applies it: a job that is past its deadline is `timed-out` even
 * while its process is still there. The listing only reads: it never writes the `timed-out` marker and
 * never signals a process.
 */
function listState(jobDir: string, meta: GateMeta, reader: ProcessReader): string | null {
  const timed = presence(`${jobDir}/timed-out`);
  if (timed === 'error') return 'lost';
  if (timed === 'present') return 'timed-out';
  const exit = presence(`${jobDir}/exit`);
  if (exit === 'error') return 'lost';
  if (exit === 'present') return 'finished';
  const pidRead = parsePid(jobDir);
  if (!pidRead.ok) return pidRead.refused ? null : 'lost';
  if (Date.now() / 1000 >= meta.deadline) return 'timed-out';
  if (pidRead.pid !== null && processPresence(pidRead.pid, jobDir, reader) !== 'gone') return 'running';
  return 'died';
}

/** A matching name as a job directory; a link is never followed. */
function isJobDirectory(jobDir: string): boolean {
  try {
    return lstatSync(jobDir).isDirectory();
  } catch {
    return false;
  }
}

/** The listed job, or `null` when it has no readable record and is left out. */
function readListJob(jobRef: string, jobDir: string, reader: ProcessReader): ListJob | null {
  const meta = readGateMeta(jobDir);
  if (!meta.ok) return meta.refused ? null : { jobRef, state: 'lost', start: 0, deadline: 0, runId: null };
  const state = listState(jobDir, meta.meta, reader);
  if (state === null) return null;
  return { jobRef, state, start: meta.meta.start, deadline: meta.meta.deadline, runId: meta.meta.runId };
}

function isListedName(name: string, prefixes: readonly string[]): boolean {
  if (!GATE_JOB_REF_PATTERN.test(name)) return false;
  return prefixes.length === 0 || prefixes.some((prefix) => name.startsWith(prefix));
}

interface ListScan {
  readonly jobs: ListJob[];
  readonly truncated: boolean;
  readonly skipped: number;
}

function scanJobs(
  dir: Dir, stateRoot: string, prefixes: readonly string[], limits: GateListLimits, reader: ProcessReader,
): ListScan {
  const jobs: ListJob[] = [];
  let examined = 0;
  let skipped = 0;
  let read = 0;
  for (;;) {
    const entry = dir.readSync();
    if (entry === null) break;
    read += 1;
    if (read > limits.maxTotalEntries) return { jobs, truncated: true, skipped };
    if (!isListedName(entry.name, prefixes)) continue;
    const jobDir = `${stateRoot}/${entry.name}`;
    let job: ListJob | null = null;
    if (isJobDirectory(jobDir)) {
      if (examined >= limits.maxEntries) return { jobs, truncated: true, skipped };
      examined += 1;
      job = readListJob(entry.name, jobDir, reader);
    }
    if (job === null) skipped = Math.min(skipped + 1, GATE_LIST_MAX_SKIPPED);
    else jobs.push(job);
  }
  return { jobs, truncated: false, skipped };
}

/**
 * Read-only `gate.list`: bounded scan of the gate state root. The scan stops
 * once `GATE_LIST_MAX_ENTRIES` matching directories have been examined
 * (listed or skipped) — the cap applies during the scan, not after filtering
 * and sorting — and also once more than `GATE_LIST_MAX_TOTAL_ENTRIES` names
 * of any kind have been read. `truncated` says that a further entry was left
 * unread, `skipped` counts the matching names left out. A job past its
 * deadline is listed as `timed-out`, as the poll reports it.
 */
export function createGateListHandler(options: GateReadOptions): { handle(args: unknown): Promise<VerbHandlerOutcome> } {
  const limits: GateListLimits = {
    maxEntries: options.listLimits?.maxEntries ?? GATE_LIST_MAX_ENTRIES,
    maxTotalEntries: options.listLimits?.maxTotalEntries ?? GATE_LIST_MAX_TOTAL_ENTRIES,
  };
  const reader = options.processReader ?? SYSTEM_PROCESS_READER;
  return {
    handle: async (args: unknown): Promise<VerbHandlerOutcome> => {
      if (!options.config.ok) return { ok: false, code: 'not-registered' };
      const decoded = decodeGateListArgs(args);
      if (!decoded.ok) return { ok: false, code: 'invalid-args' };
      const { prefixes } = decoded.value;

      const stateRoot = options.config.config.gateStateDir;
      let rootStat;
      try {
        rootStat = statSync(stateRoot);
      } catch (error) {
        return isEnoent(error) ? { ok: true, result: { entries: [], truncated: false, skipped: 0 } } : refuseInternal();
      }
      if (!rootStat.isDirectory()) return refuseInternal();

      let dir: Dir;
      try {
        dir = opendirSync(stateRoot);
      } catch {
        return refuseInternal();
      }
      let scan: ListScan;
      try {
        scan = scanJobs(dir, stateRoot, prefixes, limits, reader);
      } catch {
        return refuseInternal();
      } finally {
        dir.closeSync();
      }
      const { jobs, truncated, skipped } = scan;
      jobs.sort((a, b) => (a.jobRef < b.jobRef ? -1 : a.jobRef > b.jobRef ? 1 : 0));
      const entries: JsonObject[] = jobs.map((job) => ({
        jobRef: job.jobRef,
        state: job.state,
        start: job.start,
        deadline: job.deadline,
        runId: job.runId,
      }));
      return { ok: true, result: { entries, truncated, skipped } };
    },
  };
}

/**
 * When the job's command has ended by its own `timeout`: the deadline, or later when the supervisor
 * published its pid (and so launched the command) after the recorded start.
 */
function commandEndSeconds(jobDir: string, meta: GateMeta): number | null {
  try {
    const published = lstatSync(`${jobDir}/pid`).mtimeMs / 1000;
    return Math.max(meta.deadline, published + (meta.deadline - meta.start));
  } catch (error) {
    return isEnoent(error) ? meta.deadline : null;
  }
}

/**
 * A job without an exit record: `clean` once a poll marked it `timed-out`, the recorded supervisor and
 * its group are gone and the grace time after the command's end has passed. The command runs in its own
 * group, which is not recorded: its end rests on its `timeout` and that time alone. A supervisor leads
 * its own group, so one whose arguments cannot be told is still found by its group.
 */
function expiredJobState(jobDir: string, reader: ProcessReader): 'clean' | 'running' | 'unknown' {
  const timed = presence(`${jobDir}/timed-out`);
  if (timed === 'error') return 'unknown';
  if (timed === 'absent') return 'running';
  const meta = readGateMeta(jobDir);
  const pidRead = parsePid(jobDir);
  if (!meta.ok || !pidRead.ok) return 'unknown';
  const end = commandEndSeconds(jobDir, meta.meta);
  if (end === null) return 'unknown';
  const { pid } = pidRead;
  if (pid !== null && (processPresence(pid, jobDir, reader) === 'alive' || groupHasMember(pid))) return 'running';
  return Date.now() / 1000 >= end + RECORD_GRACE_SECONDS ? 'clean' : 'running';
}

/**
 * The job's end as the start path reads it: `clean` (an exit record, or an expired job as above, and no
 * `group-not-empty`), `dirty` (the group was not emptied: still active), `running` (no end yet) or
 * `unknown` (a record cannot be read).
 */
export function jobEndState(jobDir: string, reader: ProcessReader = SYSTEM_PROCESS_READER): 'clean' | 'dirty' | 'running' | 'unknown' {
  const exit = exitRecordState(`${jobDir}/exit`);
  if (exit === 'unknown') return 'unknown';
  if (exit === 'absent') {
    const expired = expiredJobState(jobDir, reader);
    if (expired !== 'clean') return expired;
  }
  const dirty = exitRecordState(`${jobDir}/group-not-empty`);
  if (dirty === 'unknown') return 'unknown';
  return dirty === 'present' ? 'dirty' : 'clean';
}

/**
 * GAR1: a new gate on a worktree marks every earlier job of the same worktree that has not
 * ended as superseded, by writing a `superseded` marker into that job's own directory. No
 * process is signalled here: each job's own supervisor reads its marker and stops its own
 * child. Only the worktree's own index directory is read (never the whole jobs root). An entry
 * whose job dir is missing, or which ended cleanly, is deleted (self-healing). Returns the job
 * dirs the caller must wait for, `'unreadable'` when the index or a job's state cannot be read
 * or a marker cannot be written, or `'blocked'` when an earlier job ended without emptying its
 * group (it is still active and is never cleaned up).
 */
export function markSupersededWorktreeJobs(
  stateRoot: string, worktree: string, exceptJobDir: string,
): { readonly waitFor: readonly string[] } | 'unreadable' | 'blocked' {
  const waitFor: string[] = [];
  const names = listWorktreeJobs(stateRoot, worktree);
  if (names === null) return 'unreadable';
  for (const name of names) {
    if (!GATE_JOB_REF_PATTERN.test(name)) continue;
    const jobDir = `${stateRoot}/${name}`;
    if (jobDir === exceptJobDir) continue;
    let isDirectory = false;
    try {
      isDirectory = lstatSync(jobDir).isDirectory();
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) return 'unreadable';
    }
    const state = isDirectory ? jobEndState(jobDir) : 'clean';
    if (state === 'unknown') return 'unreadable';
    if (state === 'dirty') return 'blocked';
    if (state === 'clean') {
      unregisterWorktreeJob(stateRoot, worktree, name);
      continue;
    }
    try {
      writeFileSync(`${jobDir}/superseded`, '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      // An existing marker means it was already superseded. Any other failure (EACCES, ENOSPC, ...)
      // leaves a running job unmarked, so the caller must refuse the start.
      if (!isEexist(error)) return 'unreadable';
    }
    waitFor.push(jobDir);
  }
  return { waitFor };
}

function isEexist(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'EEXIST';
}

/** `unknown` for any lstat error other than ENOENT: the start is then refused. */
function exitRecordState(file: string): 'present' | 'absent' | 'unknown' {
  try {
    lstatSync(file);
    return 'present';
  } catch (error) {
    return hasErrorCode(error, 'ENOENT') ? 'absent' : 'unknown';
  }
}
