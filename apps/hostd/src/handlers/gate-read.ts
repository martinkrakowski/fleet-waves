import { lstatSync, opendirSync, readFileSync, statSync, type Dir } from 'node:fs';
import { GATE_JOB_REF_PATTERN, GATE_LIST_MAX_ENTRIES, type JsonObject } from '@fleet/hostd-protocol';
import type { ConfigLoadResult } from '../config.js';
import { resolveConfinedGateJobDir } from '../paths.js';
import type { VerbHandlerOutcome } from '../session.js';
import { ownRecord, ownValue, readOwnStringArray } from './own-args.js';

const HEX_24 = /^[0-9a-f]{24}$/;
const MAX_PREFIXES = GATE_LIST_MAX_ENTRIES;
const MAX_PID = 2 ** 22;
const MAX_EXIT_CODE = 255;

export interface GateReadOptions {
  readonly config: ConfigLoadResult;
}

type Presence = 'present' | 'absent' | 'error';

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT';
}

function readTextFile(filePath: string): { ok: true; text: string } | { ok: false; missing: boolean } {
  try {
    return { ok: true, text: readFileSync(filePath, 'utf8') };
  } catch (error) {
    return { ok: false, missing: isEnoent(error) };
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

function readGateMeta(jobDir: string): { ok: true; meta: GateMeta } | { ok: false; missing: boolean } {
  const read = readTextFile(`${jobDir}/meta`);
  if (!read.ok) return { ok: false, missing: read.missing };
  const tokens = read.text.trim().split(/\s+/);
  if (tokens.length < 2 || tokens.length > 3) return { ok: false, missing: false };
  const start = parseCount(tokens[0]);
  const deadline = parseCount(tokens[1]);
  if (start === null || deadline === null) return { ok: false, missing: false };
  const runToken = tokens.length === 3 ? tokens[2] : undefined;
  const runId = runToken === undefined || runToken === '-' ? null : runToken;
  return { ok: true, meta: { start, deadline, runId } };
}

interface GateExit {
  readonly code: number;
  readonly ended: number;
  readonly mac: string;
}

function readGateExit(jobDir: string): { ok: true; exit: GateExit } | { ok: false; missing: boolean } {
  const read = readTextFile(`${jobDir}/exit`);
  if (!read.ok) return { ok: false, missing: read.missing };
  const tokens = read.text.trim().split(/\s+/);
  if (tokens.length !== 3) return { ok: false, missing: false };
  const code = parseCount(tokens[0]);
  const ended = parseCount(tokens[1]);
  const mac = tokens[2];
  if (code === null || code > MAX_EXIT_CODE || ended === null) return { ok: false, missing: false };
  if (mac.length === 0 || mac.length > 64) return { ok: false, missing: false };
  return { ok: true, exit: { code, ended, mac } };
}

function parsePid(jobDir: string): { ok: true; pid: number | null } | { ok: false } {
  const read = readTextFile(`${jobDir}/pid`);
  if (!read.ok) return read.missing ? { ok: true, pid: null } : { ok: false };
  const pid = parseCount(read.text.trim());
  if (pid === null || pid === 0 || pid > MAX_PID) return { ok: false };
  return { ok: true, pid };
}

function isAlive(pid: number, jobDir: string): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== 'linux') return true;
  // An unreadable cmdline is treated as not alive: without it the job dir
  // check cannot exclude PID reuse, so an unverifiable PID is never a
  // positive match.
  let raw: Buffer;
  try {
    raw = readFileSync(`/proc/${pid}/cmdline`);
  } catch {
    return false;
  }
  return raw.toString('utf8').split('\0').includes(jobDir);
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

/**
 * Read-only `gate.poll`: one job's state from its state directory. Never
 * signals a process, never writes `timed-out`, and returns the stored `mac`
 * unchanged — the key is never read because it is never present on this host.
 */
export function createGatePollHandler(options: GateReadOptions): { handle(args: unknown): Promise<VerbHandlerOutcome> } {
  return {
    handle: async (args: unknown): Promise<VerbHandlerOutcome> => {
      if (!options.config.ok) return { ok: false, code: 'not-registered' };
      const record = ownRecord(args);
      if (record === undefined) return { ok: false, code: 'invalid-args' };
      const jobRef = ownValue(record, 'jobRef');
      if (typeof jobRef !== 'string' || !GATE_JOB_REF_PATTERN.test(jobRef)) {
        return { ok: false, code: 'invalid-args' };
      }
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
        // Read-only: the timed-out side effect stays with the ssh path.
        return { ok: true, result: pollResult('TIMEOUT', meta.meta) };
      }
      const pidRead = parsePid(jobDir);
      if (!pidRead.ok) return refuseInternal();
      if (pidRead.pid === null || isAlive(pidRead.pid, jobDir)) {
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

function listState(jobDir: string): string {
  const timed = presence(`${jobDir}/timed-out`);
  if (timed === 'error') return 'lost';
  if (timed === 'present') return 'timed-out';
  const exit = presence(`${jobDir}/exit`);
  if (exit === 'error') return 'lost';
  if (exit === 'present') return 'finished';
  const pidRead = parsePid(jobDir);
  if (!pidRead.ok) return 'lost';
  if (pidRead.pid !== null && isAlive(pidRead.pid, jobDir)) return 'running';
  return 'died';
}

/**
 * Read-only `gate.list`: bounded scan of the gate state root. The scan stops
 * once `GATE_LIST_MAX_ENTRIES` matching directories are collected — the cap
 * applies during the scan, not after filtering and sorting.
 */
export function createGateListHandler(options: GateReadOptions): { handle(args: unknown): Promise<VerbHandlerOutcome> } {
  return {
    handle: async (args: unknown): Promise<VerbHandlerOutcome> => {
      if (!options.config.ok) return { ok: false, code: 'not-registered' };
      const record = ownRecord(args);
      if (record === undefined) return { ok: false, code: 'invalid-args' };
      const prefixes = readOwnStringArray(ownValue(record, 'prefixes'), MAX_PREFIXES);
      if (prefixes === undefined || !prefixes.every((prefix) => HEX_24.test(prefix))) {
        return { ok: false, code: 'invalid-args' };
      }

      const stateRoot = options.config.config.gateStateDir;
      let rootStat;
      try {
        rootStat = statSync(stateRoot);
      } catch (error) {
        return isEnoent(error) ? { ok: true, result: { entries: [] } } : refuseInternal();
      }
      if (!rootStat.isDirectory()) return refuseInternal();

      const jobs: ListJob[] = [];
      let dir: Dir;
      try {
        dir = opendirSync(stateRoot);
      } catch {
        return refuseInternal();
      }
      try {
        for (let entry = dir.readSync(); entry !== null && jobs.length < GATE_LIST_MAX_ENTRIES; entry = dir.readSync()) {
          const name = entry.name;
          if (!GATE_JOB_REF_PATTERN.test(name)) continue;
          if (prefixes.length > 0 && !prefixes.some((prefix) => name.startsWith(prefix))) continue;
          const jobDir = `${stateRoot}/${name}`;
          let isDirectory = false;
          try {
            // lstat never follows a link, so a symlinked job directory is
            // skipped rather than followed.
            isDirectory = lstatSync(jobDir).isDirectory();
          } catch {
            continue;
          }
          if (!isDirectory) continue;
          const meta = readGateMeta(jobDir);
          if (!meta.ok) {
            jobs.push({ jobRef: name, state: 'lost', start: 0, deadline: 0, runId: null });
            continue;
          }
          jobs.push({ jobRef: name, state: listState(jobDir), start: meta.meta.start, deadline: meta.meta.deadline, runId: meta.meta.runId });
        }
      } catch {
        return refuseInternal();
      } finally {
        dir.closeSync();
      }
      const entries: JsonObject[] = jobs.map((job) => ({
        jobRef: job.jobRef,
        state: job.state,
        start: job.start,
        deadline: job.deadline,
        runId: job.runId,
      }));
      return { ok: true, result: { entries } };
    },
  };
}
