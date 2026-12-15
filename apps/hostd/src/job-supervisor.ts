import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import { unregisterWorktreeJob } from './worktree-index.js';

// Detached from the hostd session by setsid, this process outlives the stdio session
// that started the job, so the exit record is written here and not by hostd.

const MAX_KEY_BYTES = 4096;
const MAX_PTRACE_BYTES = 64;
const MAX_COUNT_DIGITS = 15;
const BACKUP_KILL_GRACE_SECONDS = 5;
const SUPERSEDE_POLL_MS = 2000;
const SUPERSEDE_GRACE_MS = 5000;
const KILL_SETTLE_STEP_MS = 50;
const KILL_SETTLE_CAP_MS = 5000;
const ARGS_BEFORE_SEPARATOR = 6;
const COUNT_PATTERN = new RegExp(`^[0-9]{1,${MAX_COUNT_DIGITS}}$`);

interface SupervisorArgs {
  readonly jobDir: string;
  readonly timeoutSeconds: number;
  readonly deadline: number;
  readonly jobRef: string;
  readonly ptraceFile: string;
  readonly timeoutBin: string;
  readonly argv: readonly string[];
}

function parseCount(token: string | undefined, minimum: number): number | undefined {
  if (token === undefined || !COUNT_PATTERN.test(token)) return undefined;
  const value = Number(token);
  return Number.isSafeInteger(value) && value >= minimum ? value : undefined;
}

function parseArgs(args: readonly string[]): SupervisorArgs | undefined {
  if (args.length <= ARGS_BEFORE_SEPARATOR + 1 || args[ARGS_BEFORE_SEPARATOR] !== '--') return undefined;
  const [jobDir, timeoutToken, deadlineToken, jobRef, ptraceFile, timeoutBin] = args;
  const timeoutSeconds = parseCount(timeoutToken, 1);
  const deadline = parseCount(deadlineToken, 0);
  if (jobDir === undefined || !path.isAbsolute(jobDir)) return undefined;
  if (jobRef === undefined || jobRef.length === 0) return undefined;
  if (ptraceFile === undefined || ptraceFile.length === 0) return undefined;
  if (timeoutBin === undefined || !path.isAbsolute(timeoutBin)) return undefined;
  if (timeoutSeconds === undefined || deadline === undefined) return undefined;
  return { jobDir, timeoutSeconds, deadline, jobRef, ptraceFile, timeoutBin, argv: args.slice(ARGS_BEFORE_SEPARATOR + 1) };
}

function readKey(): Promise<string | undefined> {
  return new Promise((resolve) => {
    let buffered = '';
    let settled = false;
    const settle = (key: string | undefined): void => {
      if (settled) return;
      settled = true;
      process.stdin.destroy();
      resolve(key);
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      buffered += chunk;
      const newline = buffered.indexOf('\n');
      if (newline >= 0) {
        settle(buffered.slice(0, newline).trim() || undefined);
      } else if (buffered.length > MAX_KEY_BYTES) {
        settle(undefined);
      }
    });
    process.stdin.once('end', () => settle(buffered.trim() || undefined));
    process.stdin.once('error', () => settle(undefined));
  });
}

function writeAtomic(jobDir: string, name: string, content: string): boolean {
  const tmp = path.join(jobDir, `${name}.tmp`);
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path.join(jobDir, name));
    return true;
  } catch {
    return false;
  }
}

function writePid(jobDir: string, pid: number): boolean {
  return writeAtomic(jobDir, 'pid', `${pid}\n`);
}

/** GAR1: the job removes its own entry from the per-worktree index once its exit record exists. */
function unregisterSelf(jobDir: string): void {
  try {
    const worktree = readFileSync(path.join(jobDir, 'worktree'), 'utf8').trim();
    if (worktree !== '') unregisterWorktreeJob(path.dirname(jobDir), worktree, path.basename(jobDir));
  } catch {
    // No marker or unreadable: the next start for the worktree cleans a leftover entry.
  }
}

/**
 * The index entry is removed ONLY after the exit record was written AND the job's group is
 * empty; if either fails the entry stays, so a later start still sees the job as active.
 */
function writeExitRecord(jobDir: string, code: number, ended: number, mac: string | null, groupEmpty = true): boolean {
  const record = mac === null ? `${code} ${ended}\n` : `${code} ${ended} ${mac}\n`;
  const written = writeAtomic(jobDir, 'exit', record);
  if (written && groupEmpty) unregisterSelf(jobDir);
  return written;
}

function checkPtraceScope(ptraceFile: string): boolean {
  let fd: number | undefined;
  try {
    if (!lstatSync(ptraceFile).isFile()) return false;
    fd = openSync(ptraceFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return false;
    const buffer = Buffer.alloc(MAX_PTRACE_BYTES + 1);
    let total = 0;
    for (;;) {
      const count = readSync(fd, buffer, total, buffer.length - total, null);
      if (count === 0) break;
      total += count;
      if (total > MAX_PTRACE_BYTES) return false;
    }
    return ['1', '2', '3'].includes(buffer.subarray(0, total).toString('utf8').trim());
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function exitWithoutMac(jobDir: string, code: number): never {
  writeExitRecord(jobDir, code, nowSeconds(), null);
  process.exit(0);
}

function spawnTimeout(args: SupervisorArgs): ChildProcess | undefined {
  let stdoutFd: number | undefined;
  let stderrFd: number | undefined;
  try {
    stdoutFd = openSync(path.join(args.jobDir, 'stdout'), 'w', 0o600);
    stderrFd = openSync(path.join(args.jobDir, 'stderr'), 'w', 0o600);
    return spawn(args.timeoutBin, ['-s', 'KILL', String(args.timeoutSeconds), ...args.argv], {
      shell: false,
      // GAR1: its own process group (PGID = its pid, known from this spawn handle), so the
      // supervisor can signal the command and its descendants without any pid read from disk.
      detached: true,
      stdio: ['ignore', stdoutFd, stderrFd],
      env: process.env,
      cwd: process.cwd(),
    });
  } catch {
    return undefined;
  } finally {
    if (stdoutFd !== undefined) closeSync(stdoutFd);
    if (stderrFd !== undefined) closeSync(stderrFd);
  }
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone; nothing left to terminate.
    }
  }
}

function signalOwnGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  if (signal === null) return 126;
  const number = osConstants.signals[signal];
  return number === undefined ? 126 : 128 + number;
}

function runJob(args: SupervisorArgs, key: string): void {
  const child = spawnTimeout(args);
  if (child === undefined) exitWithoutMac(args.jobDir, 126);

  let finished = false;
  const backup = setTimeout(() => killGroup(child), (args.timeoutSeconds + BACKUP_KILL_GRACE_SECONDS) * 1000);
  // GAR1: a later gate on the same worktree writes `superseded` into this job's own directory.
  // The supervisor owns its child by handle, so it stops that child itself (TERM, then KILL
  // after a grace period); no pid read from disk is ever signalled.
  let stopDone = false;
  let groupNotEmpty = false;
  let pendingExit: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
  // The group id is the pid of our own spawned child (detached: its own group leader).
  const pgid = child.pid;
  const groupHasMembers = (): boolean => {
    if (pgid === undefined) return false;
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  };
  let stopStarted = false;
  const beginStop = (): void => {
    if (stopStarted) return;
    stopStarted = true;
    if (groupHasMembers()) signalOwnGroup(child, 'SIGTERM');
    // After the grace period the group is always probed and killed if any member is left: the
    // leader (`timeout`) exiting on TERM must not cancel the kill of a TERM-ignoring command.
    let concluding = false;
    const concludeStop = (): void => {
      clearInterval(early);
      clearTimeout(hard);
      if (concluding) return;
      concluding = true;
      const done = (): void => {
        stopDone = true;
        if (pendingExit !== undefined) finalizeExit(pendingExit.code, pendingExit.signal);
      };
      if (!groupHasMembers()) {
        done();
        return;
      }
      killGroup(child);
      // SIGKILL delivery is asynchronous: keep probing until the group is gone, up to a cap.
      const startedAt = Date.now();
      const settle = setInterval(() => {
        if (!groupHasMembers()) {
          clearInterval(settle);
          done();
        } else if (Date.now() - startedAt >= KILL_SETTLE_CAP_MS) {
          clearInterval(settle);
          groupNotEmpty = true;
          done();
        }
      }, KILL_SETTLE_STEP_MS);
    };
    const hard = setTimeout(concludeStop, SUPERSEDE_GRACE_MS);
    // A group that empties by itself ends the wait early; the probe above still decides.
    const early = setInterval(() => {
      if (pendingExit !== undefined && !groupHasMembers()) concludeStop();
    }, 100);
  };
  // An unreadable marker (any error but ENOENT) counts as present: stopping the job is the safe side.
  const supersedeMarked = (): boolean => {
    try {
      lstatSync(path.join(args.jobDir, 'superseded'));
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  };
  const supersedePoll = setInterval(() => {
    if (finished || stopStarted || !supersedeMarked()) return;
    beginStop();
  }, SUPERSEDE_POLL_MS);
  supersedePoll.unref();
  child.once('error', (error: NodeJS.ErrnoException) => {
    if (finished) return;
    finished = true;
    clearTimeout(backup);
    clearInterval(supersedePoll);
    exitWithoutMac(args.jobDir, error.code === 'ENOENT' ? 127 : 126);
  });
  child.once('exit', (code, signal) => {
    if (finished) return;
    // The exit record is never written while the group has live members: the marker is checked
    // synchronously here (not only on the poll), and a group with members, or a marked job whose
    // stop sequence is still running, waits for the grace-then-SIGKILL sequence first.
    if (!stopDone && (stopStarted || groupHasMembers())) {
      pendingExit = { code, signal };
      beginStop();
      return;
    }
    finalizeExit(code, signal);
  });
  function finalizeExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (finished) return;
    finished = true;
    clearTimeout(backup);
    clearInterval(supersedePoll);
    // A group that could not be emptied is never reported as a clean finish.
    if (groupNotEmpty) writeAtomic(args.jobDir, 'group-not-empty', '');
    const rc = exitCodeOf(code, signal);
    const ended = nowSeconds();
    if (rc === 137 && ended >= args.deadline) writeAtomic(args.jobDir, 'timed-out', '');
    const mac = createHmac('sha256', key).update(`${args.jobRef}|${rc}|${ended}`).digest('hex');
    writeExitRecord(args.jobDir, rc, ended, mac, !groupNotEmpty);
    process.exit(0);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args === undefined) process.exit(2);
  const key = await readKey();
  if (key === undefined) process.exit(2);
  if (!writePid(args.jobDir, process.pid)) exitWithoutMac(args.jobDir, 126);
  if (!checkPtraceScope(args.ptraceFile)) exitWithoutMac(args.jobDir, 126);
  runJob(args, key);
}

void main();
