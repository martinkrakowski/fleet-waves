/**
 * ASYNC-GATE: detached gate jobs on the gate host, with authenticated results.
 *
 * A long gate command used to hold the conductor pass for its whole run. A
 * detached job starts the same argv on the host under `setsid` and answers at
 * once; every later `poll` is one cheap ssh that reads the job's state. The
 * start is an atomic `mkdir`, so a job never starts twice, and a job directory
 * that already exists when the conductor starts a job is refused (fail closed).
 *
 * Job directories live in a per-host state root outside every worktree
 * (`$XDG_STATE_HOME` or `~/.local/state`, `fleet-v2/gate-jobs/<jobRef>`, mode
 * 0700), never inside code under test.
 *
 * Result integrity: the conductor generates a fresh random key per job and
 * keeps it in its own state (the journalled job record). The key reaches the
 * job wrapper on STDIN only, never argv, environment or a file. The wrapper
 * holds it in a shell variable, runs the gate command, and writes the exit
 * status together with HMAC-SHA256(key, jobRef|code|ended) from its own wait
 * status. The conductor accepts a finished result only when that MAC verifies;
 * a missing or wrong MAC is a failed (unknown) run, never a pass.
 *
 * Assumption: the gate host has `kernel.yama.ptrace_scope >= 1`, so the gate
 * command (a descendant of the wrapper) cannot read the wrapper's memory. The
 * wrapper checks it and fails closed (exit 126, no MAC) when it is 0 or
 * unreadable. A host without `timeout` or `python3` at a trusted absolute path
 * (`/usr/bin`, then `/bin`) refuses to start jobs: neither is looked up through
 * `PATH`. The wrapper closes its own stdin right after reading the key.
 *
 * Remaining residual: a process running as the SAME user as the gate command can
 * still observe or interfere with the wrapper by means other than reading its
 * memory (for instance by replacing files the user owns). The ptrace check and the
 * absolute tool paths narrow this; they do not remove it. Running the gate command
 * under a separate gate uid is the full fix.
 *
 * Re-attach: a job meta records the id of the gate run that started it. A start that
 * finds its directory already present with THIS run's id reads that job instead of
 * refusing (a restart lost the journal record); the key is not recoverable then, so
 * a finished result of such a job is unauthenticated and decides `unknown`. A
 * directory with any other meta stays refused (fail closed).
 *
 * States: running; finished (authenticated); timeout; died (no exit and the
 * process is gone); lost (the caller journalled the job but its directory is
 * gone). Terminal states map onto the `CommandRunResult` the gate adapter
 * already classifies. Output only comes back as a bounded tail.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import type {
  CommandExecutorPort,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';

const DEFAULT_PTRACE_FILE = '/proc/sys/kernel/yama/ptrace_scope';

/**
 * The remote POSIX script. Arguments: state root (empty: default), job ref,
 * mode (`start` | `read`), timeout seconds, ptrace-scope file, run id (empty: none), then the job's
 * own argv. The key arrives on stdin in `start` mode. Prints one status line.
 */
const POLL_SCRIPT = String.raw`root=$1; id=$2; mode=$3; secs=$4; pfile=$5; runid=$6; shift 6
if [ -z "$root" ]; then
  if [ -n "$XDG_STATE_HOME" ]; then base=$XDG_STATE_HOME; else base=$HOME/.local/state; fi
  root=$base/fleet-v2/gate-jobs
fi
dir=$root/$id
now=$(date +%s)
alive() {
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  if [ -r "/proc/$pid/cmdline" ]; then tr "\000" "\n" < "/proc/$pid/cmdline" | grep -qxF -- "$dir"; return $?; fi
  return 0
}
py='import sys,hmac,hashlib;k,m=sys.stdin.read().split("\n",1);print(hmac.new(k.encode(),m.encode(),hashlib.sha256).hexdigest())'
wrapper='d=$1; secs=$2; dl=$3; id=$4; pf=$5; py=$6; py3=$7; tmo=$8; shift 8
read key
exec </dev/null
fin() { echo "$1 $(date +%s) $2" >"$d/exit.tmp" && mv "$d/exit.tmp" "$d/exit"; }
if ! { echo $$ >"$d/pid.tmp" && mv "$d/pid.tmp" "$d/pid"; }; then fin 126 ""; exit 0; fi
ps=0; if [ -r "$pf" ]; then read ps < "$pf"; fi
case $ps in 1|2|3) ;; *) fin 126 ""; exit 0;; esac
"$tmo" -s KILL "$secs" "$@" >"$d/stdout" 2>"$d/stderr" </dev/null; rc=$?
ended=$(date +%s)
if [ "$rc" -eq 137 ] && [ "$ended" -ge "$dl" ]; then : > "$d/timed-out"; fi
mac=$(printf "%s\n%s" "$key" "$id|$rc|$ended" | "$py3" -I -c "$py")
echo "$rc $ended $mac" >"$d/exit.tmp" && mv "$d/exit.tmp" "$d/exit"'
if [ "$mode" = start ]; then
  tmo=; py3=
  for t in /usr/bin/timeout /bin/timeout; do [ -x "$t" ] && { tmo=$t; break; }; done
  for t in /usr/bin/python3 /bin/python3; do [ -x "$t" ] && { py3=$t; break; }; done
  [ -n "$tmo" ] && [ -n "$py3" ] || { echo "NOTOOLS"; exit 0; }
  read key
  [ -n "$key" ] || { echo "ERROR"; exit 0; }
  (umask 077; mkdir -p -- "$root") || { echo "ERROR"; exit 0; }
  if mkdir -m 700 -- "$dir" 2>/dev/null; then
    deadline=$((now + secs))
    if ! { printf "%s %s %s\n" "$now" "$deadline" "$runid" > "$dir/meta.tmp" && mv "$dir/meta.tmp" "$dir/meta"; }; then rm -rf -- "$dir"; echo "ERROR"; exit 0; fi
    printf "%s\n" "$key" | setsid sh -c "$wrapper" fleet-gate-job "$dir" "$secs" "$deadline" "$id" "$pfile" "$py" "$py3" "$tmo" "$@" >/dev/null 2>&1 &
    echo "RUNNING $now $deadline"
    exit 0
  fi
  mrun=
  if [ -n "$runid" ]; then
    n=0; while [ ! -f "$dir/meta" ] && [ "$n" -lt 10 ]; do sleep 0.2; n=$((n + 1)); done
    if [ -f "$dir/meta" ]; then read mstart mdead mrun < "$dir/meta"; fi
  fi
  [ -n "$runid" ] && [ "$mrun" = "$runid" ] || { echo "EXISTS"; exit 0; }
fi
[ -d "$dir" ] || { echo "LOST"; exit 0; }
read start deadline _run < "$dir/meta" || { echo "ERROR"; exit 0; }
pid=$(cat "$dir/pid" 2>/dev/null)
if [ -f "$dir/timed-out" ]; then echo "TIMEOUT $start $deadline"; exit 0; fi
if [ -f "$dir/exit" ]; then read code ended mac < "$dir/exit"; echo "FINISHED $start $deadline $code $ended $mac"; exit 0; fi
if [ "$now" -ge "$deadline" ]; then
  if alive; then kill -s KILL -- "-$pid" 2>/dev/null; fi
  : > "$dir/timed-out"
  echo "TIMEOUT $start $deadline"; exit 0
fi
if [ -n "$pid" ] && ! alive; then
  if [ -f "$dir/exit" ]; then read code ended mac < "$dir/exit"; echo "FINISHED $start $deadline $code $ended $mac"; exit 0; fi
  echo "DIED $start $deadline"; exit 0
fi
echo "RUNNING $start $deadline"`;

/**
 * The remote read-only listing script. Arguments: state root (empty: default). Prints one
 * `JOB <jobRef> <state> <startedAtSec> <deadlineSec> <runId>` line per job directory (`-` when the job
 * carries no run id), and nothing when the root does not exist. It writes, signals and reads nothing but
 * each job's `meta`, `timed-out`, `exit` and `pid` entries; the key is never read.
 */
const LIST_SCRIPT = String.raw`root=$1
if [ -z "$root" ]; then
  if [ -n "$XDG_STATE_HOME" ]; then base=$XDG_STATE_HOME; else base=$HOME/.local/state; fi
  root=$base/fleet-v2/gate-jobs
fi
[ -d "$root" ] || exit 0
shift
if [ "$#" -eq 0 ]; then set -- ''; fi
n=0
for prefix in "$@"; do
if [ -n "$prefix" ]; then p="$prefix-*"; else p="*"; fi
for dir in "$root"/$p/; do
  [ -d "$dir" ] || continue
  n=$((n + 1)); [ "$n" -le 513 ] || break
  id=$(basename -- "$dir")
  start=; deadline=; run=
  read start deadline run < "$dir/meta" 2>/dev/null || { echo "JOB $id lost 0 0 -"; continue; }
  [ -n "$run" ] || run=-
  if [ -f "$dir/timed-out" ]; then state=timed-out
  elif [ -f "$dir/exit" ]; then state=finished
  else
    pid=$(cat "$dir/pid" 2>/dev/null)
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then state=running; else state=died; fi
  fi
  echo "JOB $id $state $start $deadline $run"
done
done`;

/**
 * The remote sweep script. Arguments: state root (empty: default), retention seconds, removal bound, dry run
 * (`1` removes nothing and counts what it would), then the live key-hash prefixes to keep. It removes only a
 * real (never symlinked) directory named `<24 hex>-c<N>` or `<24 hex>-install` (the two job roles) that holds a real `exit` file older than the retention
 * and matches no live prefix; a directory without an `exit` file (a running or dying job) is never touched.
 * Prints one line: `SWEEP <examined> <removed> <live> <young> <noexit> <refused> <capped>`.
 */
const SWEEP_SCRIPT = String.raw`root=$1; keep=$2; max=$3; dry=$4; shift 4
if [ -z "$root" ]; then
  if [ -n "$XDG_STATE_HOME" ]; then base=$XDG_STATE_HOME; else base=$HOME/.local/state; fi
  root=$base/fleet-v2/gate-jobs
fi
if [ -L "$root" ]; then echo "SWEEP 0 0 0 0 0 1 0"; exit 0; fi
[ -d "$root" ] || { echo "SWEEP 0 0 0 0 0 0 0"; exit 0; }
now=$(date +%s)
ex=0; rmd=0; live=0; young=0; noexit=0; refused=0; capped=0
for d in "$root"/*; do
  id=$(basename -- "$d")
  printf "%s" "$id" | grep -Eq '^[0-9a-f]{24}-(c[0-9]{1,9}|install)$' || continue
  if [ -L "$d" ]; then refused=$((refused + 1)); continue; fi
  [ -d "$d" ] || continue
  ex=$((ex + 1))
  keepit=0
  for p in "$@"; do
    case $id in "$p"-*) keepit=1; break;; esac
  done
  if [ "$keepit" -eq 1 ]; then live=$((live + 1)); continue; fi
  if [ -L "$d/exit" ] || [ ! -f "$d/exit" ]; then noexit=$((noexit + 1)); continue; fi
  m=$(stat -c %Y -- "$d/exit" 2>/dev/null)
  case $m in ''|*[!0-9]*) refused=$((refused + 1)); continue;; esac
  if [ $((now - m)) -lt "$keep" ]; then young=$((young + 1)); continue; fi
  if [ "$rmd" -ge "$max" ]; then capped=1; break; fi
  if [ "$dry" -eq 1 ]; then rmd=$((rmd + 1)); continue; fi
  if rm -rf -- "$d"; then rmd=$((rmd + 1)); else refused=$((refused + 1)); fi
done
echo "SWEEP $ex $rmd $live $young $noexit $refused $capped"`;

/** The 24-hex prefix every job reference of one gate key carries (`<prefix>-c<N>` or `<prefix>-install`). */
export function gateJobKeyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

export type GateJobListState = 'running' | 'finished' | 'timed-out' | 'died' | 'lost';

/** One job as listed: references and times only, never output or the key. */
export interface GateJobListing {
  readonly jobRef: string;
  readonly state: GateJobListState;
  readonly startedAtSec: number;
  readonly deadlineSec: number;
  readonly runId: string | null;
}

export type GateJobListResult =
  | { readonly ok: true; readonly jobs: readonly GateJobListing[] }
  | { readonly ok: false };

export type GateJobSweepResult =
  | {
      readonly ok: true;
      readonly examined: number;
      /** Removed, or (dry run) would be removed. */
      readonly removed: number;
      readonly keptLive: number;
      readonly keptYoung: number;
      readonly keptNoExit: number;
      readonly refused: number;
      readonly capped: boolean;
    }
  | { readonly ok: false };

const SWEEP_LINE = /^SWEEP (\d{1,9}) (\d{1,9}) (\d{1,9}) (\d{1,9}) (\d{1,9}) (\d{1,9}) ([01])$/;
const SWEEP_MAX_LIVE_HASHES = 4000;

const LIST_LINE = /^JOB ([0-9A-Za-z._-]{1,128}) (running|finished|timed-out|died|lost) (\d{1,12}) (\d{1,12}) ([0-9a-f]{64}|-)$/;
const LIST_MAX_JOBS = 512;
const LIST_MAX_BYTES = 256 * 1024;

export interface DetachedGateJobsOptions {
  /** State root on the host; default `$XDG_STATE_HOME` or `~/.local/state`, then `fleet-v2/gate-jobs`. */
  readonly root?: string;
  /** The ptrace-scope file the wrapper requires to read 1 or more; default the kernel's Yama file. */
  readonly ptraceScopeFile?: string;
}

export interface DetachedPollRequest {
  /** The job ref: the job directory's name under the state root. */
  readonly jobRef: string;
  /** `start`: create and start the job (an existing directory is refused). `read`: an absent directory is lost. */
  readonly mode: 'start' | 'read';
  /** The conductor's per-job key (64 hex characters); sent on stdin at start, used to verify the result. */
  readonly key: string;
  /** Identifies the gate run in the job's meta, so a restart can re-attach to its own job (never a foreign directory). */
  readonly runId?: string;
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
  readonly kind: 'RUNNING' | 'FINISHED' | 'TIMEOUT' | 'DIED' | 'LOST' | 'ERROR' | 'EXISTS' | 'NOTOOLS';
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly exitCode: number | null;
  readonly endedSeconds: number;
  readonly mac: string;
  /** Wall time the job ran, from the host's own clock. */
  readonly elapsedMs: number;
}

function parseStatus(stdout: string): ParsedStatus | null {
  const line = stdout.trim().split('\n').pop()?.trim() ?? '';
  const parts = line.split(' ');
  const kind = parts[0];
  const none = { startedAtMs: 0, deadlineMs: 0, exitCode: null, endedSeconds: 0, mac: '', elapsedMs: 0 };
  if (kind === 'LOST' || kind === 'ERROR' || kind === 'EXISTS' || kind === 'NOTOOLS') {
    return { kind, ...none };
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
  let endedSeconds = 0;
  let elapsedMs = Math.max(0, deadline - start) * 1000;
  if (kind === 'FINISHED') {
    const code = Number(parts[3]);
    const ended = Number(parts[4]);
    if (!Number.isInteger(code) || code < 0 || code > 255 || !Number.isInteger(ended)) {
      return null;
    }
    exitCode = code;
    endedSeconds = ended;
    elapsedMs = Math.max(0, ended - start) * 1000;
  }
  return {
    kind,
    startedAtMs: start * 1000,
    deadlineMs: deadline * 1000,
    exitCode,
    endedSeconds,
    mac: parts[5] ?? '',
    elapsedMs,
  };
}

function failedRun(error: string, errorCode: 'timeout' | 'max-buffer' | 'spawn-error'): CommandRunResult {
  return { exitCode: null, signal: null, stdout: '', stderr: '', error, errorCode };
}

/** True when `mac` is the HMAC-SHA256 the wrapper would write for this result. */
export function gateResultMacValid(key: string, jobRef: string, code: number, ended: number, mac: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(key) || !/^[0-9a-f]{64}$/.test(mac)) {
    return false;
  }
  const expected = createHmac('sha256', key).update(`${jobRef}|${code}|${ended}`).digest();
  return timingSafeEqual(expected, Buffer.from(mac, 'hex'));
}

export class DetachedGateJobs {
  constructor(
    private readonly executor: CommandExecutorPort,
    private readonly options: DetachedGateJobsOptions = {},
  ) {}

  /**
   * Every job on the host, read-only: one bounded script run. A root that does not exist is a host with no
   * jobs (`ok`, empty). A failed run, a signal, a spawn error, an over-long listing or any malformed line is
   * `{ ok: false }`, never a partial list. Never throws.
   */
  async listJobs(
    options: { readonly timeoutMs?: number; readonly maxBufferBytes?: number; readonly keyHashes?: readonly string[] } = {},
  ): Promise<GateJobListResult> {
    try {
      const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs as number) > 0 ? (options.timeoutMs as number) : 30_000;
      const maxBufferBytes =
        Number.isFinite(options.maxBufferBytes) && (options.maxBufferBytes as number) > 0
          ? Math.min(options.maxBufferBytes as number, LIST_MAX_BYTES)
          : LIST_MAX_BYTES;
      const hashes = options.keyHashes;
      if (hashes !== undefined && hashes.length === 0) {
        return { ok: true, jobs: [] };
      }
      // The script emits one line more than LIST_MAX_JOBS, so a listing cut at the cap is refused below, never trusted.
      if (hashes !== undefined && (hashes.length > 64 || !hashes.every((hash) => /^[0-9a-f]{24}$/.test(hash)))) {
        return { ok: false };
      }
      const result = await this.executor.run(['sh', '-c', LIST_SCRIPT, 'fleet-gate-list', this.options.root ?? '', ...(hashes ?? [])], {
        timeoutMs,
        maxBufferBytes,
      });
      if (
        result === null ||
        typeof result !== 'object' ||
        result.exitCode !== 0 ||
        result.signal !== null ||
        result.error !== undefined ||
        typeof result.stdout !== 'string'
      ) {
        return { ok: false };
      }
      const jobs: GateJobListing[] = [];
      for (const line of result.stdout.split('\n')) {
        if (line === '') {
          continue;
        }
        const match = LIST_LINE.exec(line);
        if (match === null || jobs.length >= LIST_MAX_JOBS) {
          return { ok: false };
        }
        jobs.push({
          jobRef: match[1] as string,
          state: match[2] as GateJobListState,
          startedAtSec: Number(match[3]),
          deadlineSec: Number(match[4]),
          runId: match[5] === '-' ? null : (match[5] as string),
        });
      }
      return { ok: true, jobs };
    } catch {
      return { ok: false };
    }
  }

  /**
   * Remove finished job directories older than `retentionSeconds` that match no live key hash, at most
   * `maxRemovals`; `dryRun` removes nothing and counts what it would. Counts only, never a path. A transport
   * failure, a signal or a malformed answer is `{ ok: false }`. Never throws.
   */
  async sweepFinished(options: {
    readonly retentionSeconds: number;
    readonly maxRemovals: number;
    readonly dryRun: boolean;
    readonly liveKeyHashes: readonly string[];
    readonly timeoutMs?: number;
  }): Promise<GateJobSweepResult> {
    try {
      const { retentionSeconds, maxRemovals, liveKeyHashes } = options;
      if (
        !Number.isInteger(retentionSeconds) || retentionSeconds < 3600 || retentionSeconds > 366 * 86400 ||
        !Number.isInteger(maxRemovals) || maxRemovals < 1 || maxRemovals > 5000 ||
        liveKeyHashes.length > SWEEP_MAX_LIVE_HASHES ||
        !liveKeyHashes.every((hash) => /^[0-9a-f]{24}$/.test(hash))
      ) {
        return { ok: false };
      }
      const result = await this.executor.run(
        [
          'sh', '-c', SWEEP_SCRIPT, 'fleet-gate-sweep', this.options.root ?? '',
          String(retentionSeconds), String(maxRemovals), options.dryRun ? '1' : '0', ...liveKeyHashes,
        ],
        { timeoutMs: options.timeoutMs ?? 60_000, maxBufferBytes: 4096 },
      );
      if (
        result === null || typeof result !== 'object' || result.exitCode !== 0 || result.signal !== null ||
        result.error !== undefined || typeof result.stdout !== 'string'
      ) {
        return { ok: false };
      }
      const match = SWEEP_LINE.exec(result.stdout.trim());
      if (match === null) {
        return { ok: false };
      }
      const n = (index: number): number => Number(match[index]);
      return {
        ok: true,
        examined: n(1), removed: n(2), keptLive: n(3), keptYoung: n(4), keptNoExit: n(5), refused: n(6), capped: n(7) === 1,
      };
    } catch {
      return { ok: false };
    }
  }

  /** One idempotent step of a job: start it (mode `start`, absent directory only) or read its state. Never throws. */
  async poll(request: DetachedPollRequest): Promise<DetachedPollResult> {
    const seconds = Math.max(1, Math.ceil(request.timeoutMs / 1000));
    let status: CommandRunResult;
    try {
      status = await this.executor.run(
        [
          'sh', '-c', POLL_SCRIPT, 'fleet-gate-poll',
          this.options.root ?? '',
          request.jobRef,
          request.mode,
          String(seconds),
          this.options.ptraceScopeFile ?? DEFAULT_PTRACE_FILE,
          /^[0-9a-f]{64}$/.test(request.runId ?? '') ? (request.runId as string) : '',
          ...request.argv,
        ],
        { timeoutMs: 60_000, maxBufferBytes: 64 * 1024, ...(request.mode === 'start' ? { input: request.key + '\n' } : {}) },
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
    if (parsed.kind === 'EXISTS') {
      return { state: 'done', run: failedRun('gate job directory already exists; refused', 'spawn-error'), elapsedMs: 0 };
    }
    if (parsed.kind === 'NOTOOLS') {
      return { state: 'done', run: failedRun('gate host lacks timeout or python3; no job started', 'spawn-error'), elapsedMs: 0 };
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
    if (
      parsed.exitCode === null ||
      !gateResultMacValid(request.key, request.jobRef, parsed.exitCode, parsed.endedSeconds, parsed.mac)
    ) {
      return {
        state: 'done',
        run: { ...tails.run, exitCode: null, error: 'gate job result is not authenticated', errorCode: 'spawn-error' },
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
    const root = this.options.root;
    const read = async (name: string): Promise<string> => {
      try {
        const out = await this.executor.run(
          root !== undefined
            ? ['tail', '-c', String(cap + 1), '--', `${root}/${request.jobRef}/${name}`]
            : [
                'sh', '-c',
                'if [ -n "$XDG_STATE_HOME" ]; then b=$XDG_STATE_HOME; else b=$HOME/.local/state; fi; exec tail -c "$1" -- "$b/fleet-v2/gate-jobs/$2/$3"',
                'fleet-gate-tail', String(cap + 1), request.jobRef, name,
              ],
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
