/**
 * LegacyDriverProbeAdapter implements LegacyDriverProbePort over an injected
 * CommandExecutorPort. It answers two questions about a legacy conductor
 * driver on a host: is a process of that driver still running, and is its lock
 * file still held.
 *
 * Every command runs as an explicit argv array, so a pattern or a path can
 * never be read as shell syntax; no shell is involved at any point.
 *
 * The process count comes from `pgrep -f -- <pattern>`: exit 1 with no output,
 * also not on stderr, means no process matched, exit 0 means one PID per line, and every
 * non-empty line must be a PID. Any other exit code, a run without an exit
 * code, a timeout or a thrown error is unknown, never "no process".
 *
 * The lock is never taken and never created. `flock` would create a missing
 * lock file and would hold, for a moment, the very lock a live driver asks
 * for, so the adapter reads the lock file's inode with `stat` and asks
 * `/proc/locks` whether a row names that inode. The inode alone decides: a row
 * may name another device for the same inode (another file system, a bind
 * mount), and a wrong match only ever says "held". A row that cannot be read
 * at all is unknown, never "free".
 *
 * What it can see: the processes and the kernel lock rows of the host, the PID
 * namespace and the user the executor's commands run in, and only a lock taken
 * with `flock` or `fcntl`. A driver on another host or in another container, or
 * one hidden from this user, looks like no driver. Whoever wires the adapter
 * has to run it where the legacy driver runs, as the same user. The lock file
 * is always named: its `stat` and the lock table must both be readable, so a
 * command channel that does not work never reads as "no process".
 *
 * Nothing but the count and the flag leaves the adapter: no PID, no path, no
 * command line and no stderr text is returned, logged or printed.
 */

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  LegacyDriverProbePort,
  LegacyDriverProbeResult,
} from '../../application/ports/out/LegacyDriverProbePort.out-port.js';

export interface LegacyDriverProbeAdapterOptions {
  readonly executor: CommandExecutorPort;
  /** The pattern `pgrep -f` matches against; it is passed as one argv word. */
  readonly processPattern: string;
  /** The legacy driver lock file. */
  readonly lockPath: string;
  /** The wall-clock budget of every command of one probe. */
  readonly timeoutMs?: number;
}

/** The closed reasons a probe can be unknown for. */
export type LegacyDriverProbeFailure =
  | 'invalid-pattern'
  | 'unparsable-output'
  | 'probe-failed'
  | 'lock-probe-failed';

/** One step of a probe: a value, or the closed reason it is unknown for. */
type ProbeStep<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: LegacyDriverProbeFailure };

/** A command outcome reduced to what the probe reads: an exit code and stdout. */
interface RawRun {
  readonly exitCode: number | null;
  readonly stdout: string;
  /** Whether the command wrote nothing to stderr; its text is never kept. */
  readonly quiet: boolean;
}

const MAX_PATTERN_LENGTH = 128;
const DEFAULT_TIMEOUT_MS = 5_000;
const PGREP_MAX_BUFFER_BYTES = 64 * 1024;
const STAT_MAX_BUFFER_BYTES = 4 * 1024;
const LOCK_TABLE_MAX_BUFFER_BYTES = 1024 * 1024;
/** A process id line of `pgrep`. */
const PID_LINE = /^\d+$/;
/** The inode line of `stat -c %i`. */
const INODE_LINE = /^\d+$/;
/** One device-and-inode token of a `/proc/locks` row; the inode is group one. */
const LOCK_ROW_TOKEN = /^[0-9a-f]+:[0-9a-f]+:(\d+)$/;

/** A pattern is usable when it is a bounded string without a NUL or a newline. */
function isValidPattern(pattern: unknown): pattern is string {
  if (typeof pattern !== 'string') return false;
  if (pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH) return false;
  return !/[\0\n\r]/.test(pattern);
}

/**
 * The lines of a command output without trimming or dropping padding: only one
 * final newline terminator is ignored, so a whitespace-only or padded line stays
 * visible to the strict validators and fails them.
 */
function outputLines(text: string): string[] {
  if (text === '') return [];
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return body.split('\n');
}

/** The inode a decimal digit string names; null when it names no number. */
function toInode(digits: string): bigint | null {
  try {
    return BigInt(digits);
  } catch {
    return null;
  }
}

/** A command outcome, when it is well formed enough to read; null otherwise. */
function readRun(result: CommandRunResult | null): RawRun | null {
  if (result === null || typeof result !== 'object') return null;
  const exitCode = result.exitCode;
  if (exitCode !== null && typeof exitCode !== 'number') return null;
  if (typeof result.stdout !== 'string') return null;
  return { exitCode, stdout: result.stdout, quiet: result.stderr === '' };
}

/** The count of `pgrep` output lines, when every one of them is a positive PID. */
function countPidLines(stdout: string): ProbeStep<number> {
  const rows = outputLines(stdout);
  if (rows.length === 0) return { ok: false, reason: 'unparsable-output' };
  let count = 0;
  for (const row of rows) {
    if (!PID_LINE.test(row)) return { ok: false, reason: 'unparsable-output' };
    const pid = Number(row);
    if (!Number.isSafeInteger(pid) || pid <= 0) return { ok: false, reason: 'unparsable-output' };
    count += 1;
  }
  return { ok: true, value: count };
}

/**
 * Whether a `/proc/locks` table holds the given inode. A row that carries no
 * device-and-inode token at all is a table this adapter cannot read, which is
 * unknown and never "free".
 */
function lockHeldIn(table: string, inode: bigint): ProbeStep<boolean> {
  let held = false;
  for (const row of outputLines(table)) {
    let sawToken = false;
    let matched = false;
    for (const token of row.split(/\s+/)) {
      const match = LOCK_ROW_TOKEN.exec(token);
      if (match === null) continue;
      sawToken = true;
      const value = toInode(match[1] ?? '');
      if (value !== null && value === inode) matched = true;
    }
    if (!sawToken) return { ok: false, reason: 'lock-probe-failed' };
    if (matched) held = true;
  }
  return { ok: true, value: held };
}

export class LegacyDriverProbeAdapter implements LegacyDriverProbePort {
  constructor(private readonly options: LegacyDriverProbeAdapterOptions) {}

  async probe(): Promise<LegacyDriverProbeResult> {
    if (!isValidPattern(this.options.processPattern)) {
      return { outcome: 'unknown', reason: 'invalid-pattern' };
    }
    const processes = await this.countLiveProcesses();
    if (!processes.ok) return { outcome: 'unknown', reason: processes.reason };
    const lock = await this.probeLock();
    if (!lock.ok) return { outcome: 'unknown', reason: lock.reason };
    return { outcome: 'ok', liveProcessCount: processes.value, lockHeld: lock.value };
  }

  /** How many processes of the legacy driver are running. */
  private async countLiveProcesses(): Promise<ProbeStep<number>> {
    const run = readRun(
      await this.run(['pgrep', '-f', '--', this.options.processPattern], PGREP_MAX_BUFFER_BYTES),
    );
    if (run === null) return { ok: false, reason: 'probe-failed' };
    if (run.exitCode === 1) {
      // `pgrep` reports "no process matched" with exit 1 and no output at all.
      return run.stdout === '' && run.quiet ? { ok: true, value: 0 } : { ok: false, reason: 'unparsable-output' };
    }
    if (run.exitCode !== 0) return { ok: false, reason: 'probe-failed' };
    return countPidLines(run.stdout);
  }

  /** Whether the lock file is held. */
  private async probeLock(): Promise<ProbeStep<boolean>> {
    const inode = await this.readInode(this.options.lockPath);
    if (inode === null) return { ok: false, reason: 'lock-probe-failed' };
    const table = await this.readLockTable();
    if (table === null) return { ok: false, reason: 'lock-probe-failed' };
    return lockHeldIn(table, inode);
  }

  /** The inode of the lock file, or null when it cannot be read. */
  private async readInode(lockPath: string): Promise<bigint | null> {
    const run = readRun(await this.run(['stat', '-L', '-c', '%i', '--', lockPath], STAT_MAX_BUFFER_BYTES));
    if (run === null || run.exitCode !== 0) return null;
    const rows = outputLines(run.stdout);
    if (rows.length !== 1 || !INODE_LINE.test(rows[0] ?? '')) return null;
    return toInode(rows[0] ?? '');
  }

  /** The kernel's lock table, or null when it cannot be read. */
  private async readLockTable(): Promise<string | null> {
    const run = readRun(await this.run(['cat', '/proc/locks'], LOCK_TABLE_MAX_BUFFER_BYTES));
    if (run === null || run.exitCode !== 0) return null;
    return run.stdout;
  }

  /** One command run; a thrown run is no run at all. */
  private async run(argv: readonly string[], maxBufferBytes: number): Promise<CommandRunResult | null> {
    const options: CommandRunOptions = {
      timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBufferBytes,
    };
    try {
      return await this.options.executor.run(argv, options);
    } catch {
      return null;
    }
  }
}
