/**
 * ASYNC-GATE: detached gate jobs on the worktree's host.
 *
 * A long gate command used to hold the conductor pass for its whole run
 * (ssh to the host, gate-slot wait, the command). A detached job starts the
 * same argv on the host under `setsid`, writes its output and exit code to a
 * job directory inside the worktree's ignored `.lane/` tree, and answers at
 * once. Every later `poll` of the same job directory is one cheap ssh that
 * reads that state; it never starts a second run, because the start is an
 * atomic `mkdir` of the job directory.
 *
 * States: `running`; `finished` (the wrapper wrote the exit code); `timeout`
 * (the host clock passed the deadline: the process group is killed once and
 * the state sticks); `died` (no exit code and the process is gone, for
 * example after a host restart); `lost` (the caller journalled the job as
 * started but its directory is gone). The terminal states are mapped onto the
 * `CommandRunResult` the gate adapter already classifies, so every verdict
 * rule stays exactly as for a synchronous run.
 *
 * Output only ever comes back as a bounded tail; a job that wrote more than
 * the cap is reported as the executor reports an overrun.
 */

import type {
  CommandExecutorPort,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';

/** The job directory lives under the worktree's ignored `.lane/` tree (skipped by the lane diff check). */
export const GATE_JOBS_DIR = '.lane/gate-jobs';

/**
 * The remote POSIX script. Arguments: job dir, mode (`start` | `read`),
 * timeout seconds, then the job's own argv. Prints exactly one status line.
 */
const POLL_SCRIPT = [
  'dir=$1; mode=$2; secs=$3; shift 3',
  'now=$(date +%s)',
  'alive() {',
  '  [ -n "$pid" ] || return 1',
  '  kill -0 "$pid" 2>/dev/null || return 1',
  '  if [ -r "/proc/$pid/cmdline" ]; then tr "\\000" "\\n" < "/proc/$pid/cmdline" | grep -qxF -- "$dir"; return $?; fi',
  '  return 0',
  '}',
  // Starts the job in a fresh directory. The directory is the start-once token: `mkdir` fails for a second starter.
  'start_job() {',
  '  mkdir -- "$dir" 2>/dev/null || return 1',
  '  deadline=$((now + secs))',
  '  if ! { printf "%s %s\\n" "$now" "$deadline" > "$dir/meta.tmp" && mv "$dir/meta.tmp" "$dir/meta"; }; then rm -rf -- "$dir"; echo "ERROR"; exit 0; fi',
  // The job enforces its own deadline (coreutils timeout, kill of its whole group) so a hung command ends
  // even when nobody polls again; the poll's deadline branch below is the fallback for a host without it.
  '  setsid sh -c \'d=$1; secs=$2; dl=$3; shift 3; if ! { echo $$ >"$d/pid.tmp" && mv "$d/pid.tmp" "$d/pid"; }; then echo "126 $(date +%s)" >"$d/exit.tmp" && mv "$d/exit.tmp" "$d/exit"; exit 0; fi; t=; if command -v timeout >/dev/null 2>&1; then t="timeout -s KILL $secs"; fi; $t "$@" >"$d/stdout" 2>"$d/stderr" </dev/null; rc=$?; if [ "$rc" -eq 137 ] && [ -n "$t" ] && [ "$(date +%s)" -ge "$dl" ]; then : > "$d/timed-out"; fi; echo "$rc $(date +%s)" >"$d/exit.tmp"; mv "$d/exit.tmp" "$d/exit"\' fleet-gate-job "$dir" "$secs" "$deadline" "$@" >/dev/null 2>&1 </dev/null &',
  '  echo "RUNNING $now $deadline"',
  '  exit 0',
  '}',
  'if [ ! -d "$dir" ]; then',
  '  if [ "$mode" != start ]; then echo "LOST"; exit 0; fi',
  '  mkdir -p -- "$(dirname -- "$dir")" || { echo "ERROR"; exit 0; }',
  '  start_job "$@"',
  'fi',
  // A concurrent starter may still be writing the record: wait for it (up to 5 s) rather than call it an error.
  'i=0; while [ ! -s "$dir/meta" ] && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done',
  // No record and no process after the wait: the starter died before launching anything (the command starts only
  // after the record is written), so the directory is safe to rebuild. One recoverer at a time, under a lock.
  'if [ ! -s "$dir/meta" ]; then',
  '  if [ "$mode" = start ] && [ ! -e "$dir/pid" ] && mkdir -- "$dir.recover" 2>/dev/null; then',
  '    if [ ! -s "$dir/meta" ] && [ ! -e "$dir/pid" ]; then rm -rf -- "$dir"; start_job "$@"; fi',
  '    rmdir -- "$dir.recover" 2>/dev/null',
  '  fi',
  '  echo "ERROR"; exit 0',
  'fi',
  'read start deadline < "$dir/meta" || { echo "ERROR"; exit 0; }',
  'pid=$(cat "$dir/pid" 2>/dev/null)',
  'if [ -f "$dir/timed-out" ]; then echo "TIMEOUT $start $deadline"; exit 0; fi',
  'if [ -f "$dir/exit" ]; then read code ended < "$dir/exit"; echo "FINISHED $start $deadline $code $ended"; exit 0; fi',
  'if [ "$now" -ge "$deadline" ]; then',
  '  if alive; then kill -s KILL -- "-$pid" 2>/dev/null; fi',
  '  : > "$dir/timed-out"',
  '  echo "TIMEOUT $start $deadline"; exit 0',
  'fi',
  'if [ -n "$pid" ] && ! alive; then',
  '  if [ -f "$dir/exit" ]; then read code ended < "$dir/exit"; echo "FINISHED $start $deadline $code $ended"; exit 0; fi',
  '  echo "DIED $start $deadline"; exit 0',
  'fi',
  'echo "RUNNING $start $deadline"',
].join('\n');

export interface DetachedPollRequest {
  /** Absolute job directory on the host. */
  readonly dir: string;
  /** `start`: create and start the job when its directory is absent. `read`: an absent directory is lost. */
  readonly mode: 'start' | 'read';
  readonly timeoutMs: number;
  /** The argv the job runs (already wrapped for the worktree and the gate slot). */
  readonly argv: readonly string[];
  readonly maxOutputBytes: number;
}

export type DetachedPollResult =
  | { readonly state: 'running'; readonly startedAtMs: number; readonly deadlineMs: number }
  | { readonly state: 'done'; readonly run: CommandRunResult; readonly elapsedMs: number }
  /** The poll itself failed (transport); nothing is known about the job. */
  | { readonly state: 'unreachable'; readonly run: CommandRunResult };

interface ParsedStatus {
  readonly kind: 'RUNNING' | 'FINISHED' | 'TIMEOUT' | 'DIED' | 'LOST' | 'ERROR';
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly exitCode: number | null;
  /** Wall time the job ran, from the host's own clock (a finished job: start to exit; otherwise start to deadline or now). */
  readonly elapsedMs: number;
}

function parseStatus(stdout: string): ParsedStatus | null {
  const line = stdout.trim().split('\n').pop()?.trim() ?? '';
  const parts = line.split(' ');
  const kind = parts[0];
  if (kind === 'LOST' || kind === 'ERROR') {
    return { kind, startedAtMs: 0, deadlineMs: 0, exitCode: null, elapsedMs: 0 };
  }
  if (kind !== 'RUNNING' && kind !== 'FINISHED' && kind !== 'TIMEOUT' && kind !== 'DIED') {
    return null;
  }
  const start = Number(parts[1]);
  const deadline = Number(parts[2]);
  if (!Number.isInteger(start) || !Number.isInteger(deadline)) {
    return null;
  }
  let exitCode: number | null = null;
  let elapsedMs = Math.max(0, deadline - start) * 1000;
  if (kind === 'FINISHED') {
    const code = Number(parts[3]);
    const ended = Number(parts[4]);
    if (!Number.isInteger(code) || code < 0 || code > 255 || !Number.isInteger(ended)) {
      return null;
    }
    exitCode = code;
    elapsedMs = Math.max(0, ended - start) * 1000;
  }
  return { kind, startedAtMs: start * 1000, deadlineMs: deadline * 1000, exitCode, elapsedMs };
}

function failedRun(error: string, errorCode: 'timeout' | 'max-buffer' | 'spawn-error'): CommandRunResult {
  return { exitCode: null, signal: null, stdout: '', stderr: '', error, errorCode };
}

export class DetachedGateJobs {
  constructor(private readonly executor: CommandExecutorPort) {}

  /** One idempotent step of a job: start it (mode `start`, absent directory only) or read its state. Never throws. */
  async poll(request: DetachedPollRequest): Promise<DetachedPollResult> {
    const seconds = Math.max(1, Math.ceil(request.timeoutMs / 1000));
    let status: CommandRunResult;
    try {
      status = await this.executor.run(
        ['sh', '-c', POLL_SCRIPT, 'fleet-gate-poll', request.dir, request.mode, String(seconds), ...request.argv],
        { timeoutMs: 60_000, maxBufferBytes: 64 * 1024 },
      );
    } catch {
      return { state: 'unreachable', run: failedRun('gate job poll did not complete', 'spawn-error') };
    }
    const parsed =
      status !== null && typeof status === 'object' && status.exitCode === 0 && status.error === undefined
        ? parseStatus(String(status.stdout))
        : null;
    if (parsed === null || parsed.kind === 'ERROR') {
      return {
        state: 'unreachable',
        run: status !== null && typeof status === 'object' && status.exitCode !== undefined
          ? status
          : failedRun('gate job poll did not complete', 'spawn-error'),
      };
    }
    if (parsed.kind === 'RUNNING') {
      return { state: 'running', startedAtMs: parsed.startedAtMs, deadlineMs: parsed.deadlineMs };
    }
    if (parsed.kind === 'LOST') {
      return { state: 'done', run: failedRun('gate job record is gone from the host', 'spawn-error'), elapsedMs: 0 };
    }
    const tails = await this.readTails(request);
    if (parsed.kind === 'TIMEOUT') {
      return {
        state: 'done',
        run: { ...tails.run, exitCode: null, error: 'gate job exceeded its deadline', errorCode: 'timeout' },
        elapsedMs: parsed.elapsedMs,
      };
    }
    if (parsed.kind === 'DIED') {
      return {
        state: 'done',
        run: { ...tails.run, exitCode: null, error: 'gate job ended without an exit code', errorCode: 'spawn-error' },
        elapsedMs: parsed.elapsedMs,
      };
    }
    if (tails.overrun) {
      return { state: 'done', run: { ...tails.run, exitCode: null, error: 'gate job output exceeded its cap', errorCode: 'max-buffer' }, elapsedMs: parsed.elapsedMs };
    }
    return { state: 'done', run: { ...tails.run, exitCode: parsed.exitCode }, elapsedMs: parsed.elapsedMs };
  }

  private async readTails(request: DetachedPollRequest): Promise<{ run: CommandRunResult; overrun: boolean }> {
    const cap = request.maxOutputBytes;
    const read = async (name: string): Promise<string> => {
      try {
        const out = await this.executor.run(
          ['tail', '-c', String(cap + 1), '--', request.dir + '/' + name],
          { timeoutMs: 60_000, maxBufferBytes: cap + 4096 },
        );
        return out.exitCode === 0 && typeof out.stdout === 'string' ? out.stdout : '';
      } catch {
        return '';
      }
    };
    const [stdout, stderr] = await Promise.all([read('stdout'), read('stderr')]);
    const overrun = Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > cap;
    return {
      run: { exitCode: null, signal: null, stdout: stdout.slice(-cap), stderr: stderr.slice(-cap) },
      overrun,
    };
  }
}
