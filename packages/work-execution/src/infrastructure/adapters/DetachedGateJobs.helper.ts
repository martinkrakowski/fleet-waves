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
 * A start in mode `on` of a host agent executor (with the repository, the driver fence and the start target
 * configured) goes over the `gate.start` verb with the driver fence as the epoch; it is never repeated over ssh.
 *
 * States: running; finished (authenticated); timeout; died (no exit and the
 * process is gone); lost (the caller journalled the job but its directory is
 * gone). Terminal states map onto the `CommandRunResult` the gate adapter
 * already classifies. Output only comes back as a bounded tail.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { types } from 'node:util';

import { decodeGateStartArgs, type JsonObject } from '@fleet/hostd-protocol';
import type { IsProxy } from '@fleet/shared';

import {
  listGateJobsOverVerb,
  pollGateJobOverVerb,
  startGateJobOverVerb,
  type GatePollVerbOutcome,
} from './GateJobVerb.helper.js';
import {
  snapshotSequenceStart,
  parseSequenceStartLine,
  sequenceStartArgs,
  sequenceStartResult,
  type SequenceStartRequest,
  type SequenceStartResult,
} from './GateSequence.helper.js';
import { hostVerbsOf } from './HostVerbs.helper.js';
import { noteShadowMismatch, noteVerbFallback } from './PassPhaseRecorder.adapter.js';
import type {
  CommandExecutorPort,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';

const DEFAULT_PTRACE_FILE = '/proc/sys/kernel/yama/ptrace_scope';

/**
 * Every variable name the single job script and its wrapper assign. Both scripts start from a clean set of
 * variables: each of these names is unset first and the shell's export-all option is switched off. A test collects
 * the assigned names from the script text and compares them with this list.
 */
export const SINGLE_JOB_CLEANED_NAMES: readonly string[] = [
  '_run',
  'base',
  'code',
  'd',
  'deadline',
  'dir',
  'dl',
  'ended',
  'gone',
  'id',
  'key',
  'mac',
  'mdead',
  'mode',
  'mrun',
  'mstart',
  'n',
  'now',
  'pf',
  'pfile',
  'pid',
  'ps',
  'py',
  'py3',
  'rc',
  'root',
  'runid',
  'secs',
  'shown',
  'start',
  't',
  'tmo',
  'wrapper',
];

/**
 * How long past its deadline a job whose process cannot be identified still reads as running. The job's own `timeout`
 * ends its command at the deadline, so a job that is there records its exit well within this time.
 */
const UNKNOWN_PROCESS_GRACE_SECONDS = 120;

/**
 * `presence` tells by its status what the process `$pid` is to the job directory `$dir`:
 *  - 0: it is there and names the directory as one of its arguments;
 *  - 1: no such process (also no recorded pid), one that has ended, or another process that got the pid;
 *  - 2: unknown. The pid answers but its arguments cannot be read, or the recorded pid is not one a job can have.
 *
 * Nothing is signalled or called ended on 2. No dollar-brace sequence: the scripts are template literals.
 */
const PRESENCE_FUNCTION = String.raw`presence() {
  case $pid in '') return 1;; 0*|1|*[!0-9]*|???????????*) return 2;; esac
  kill -0 "$pid" 2>/dev/null || return 1
  shown=$(tr "\000" "\n" 2>/dev/null < "/proc/$pid/cmdline"; printf x)
  if [ "$shown" != x ]; then
    printf "%s\n" "$shown" | grep -qxF -- "$dir" 2>/dev/null
    case $? in 0) return 0;; 1) return 1;; *) return 2;; esac
  fi
  case $(sed -n '$s/.*) //p' "/proc/$pid/stat" 2>/dev/null) in [ZXx]*) return 1;; esac
  kill -0 "$pid" 2>/dev/null || return 1
  return 2
}
`;

const CLEAN_SINGLE_JOB = `unset ${SINGLE_JOB_CLEANED_NAMES.join(' ')}\nset +a\n`;

/**
 * The remote POSIX script. Arguments: state root (empty: default), job ref,
 * mode (`start` | `read`), timeout seconds, ptrace-scope file, run id (empty: none), then the job's
 * own argv. The key arrives on stdin in `start` mode. Prints one status line.
 *
 * Past its deadline a job is killed only when its process is identified. One that cannot be identified reads as
 * running for `UNKNOWN_PROCESS_GRACE_SECONDS` more and then as timed out, without a signal.
 */
export const POLL_SCRIPT = CLEAN_SINGLE_JOB + String.raw`root=$1; id=$2; mode=$3; secs=$4; pfile=$5; runid=$6; shift 6
if [ -z "$root" ]; then
  if [ -n "$XDG_STATE_HOME" ]; then base=$XDG_STATE_HOME; else base=$HOME/.local/state; fi
  root=$base/fleet-v2/gate-jobs
fi
dir=$root/$id
now=$(date +%s)
` + PRESENCE_FUNCTION + String.raw`py='import sys,hmac,hashlib;k,m=sys.stdin.read().split("\n",1);print(hmac.new(k.encode(),m.encode(),hashlib.sha256).hexdigest())'
wrapper='${CLEAN_SINGLE_JOB}d=$1; secs=$2; dl=$3; id=$4; pf=$5; py=$6; py3=$7; tmo=$8; shift 8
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
  presence
  case $? in
    0) kill -s KILL -- "-$pid" 2>/dev/null;;
    2) if [ "$now" -lt $((deadline + ${String(UNKNOWN_PROCESS_GRACE_SECONDS)})) ]; then echo "RUNNING $start $deadline"; exit 0; fi;;
  esac
  : > "$dir/timed-out"
  echo "TIMEOUT $start $deadline"; exit 0
fi
gone=
if [ -n "$pid" ]; then presence; if [ $? -eq 1 ]; then gone=yes; fi; fi
if [ -n "$gone" ]; then
  [ -f "$dir/timed-out" ] || [ -f "$dir/exit" ] || sleep 0.2
  if [ -f "$dir/timed-out" ]; then echo "TIMEOUT $start $deadline"; exit 0; fi
  if [ -f "$dir/exit" ]; then read code ended mac < "$dir/exit"; echo "FINISHED $start $deadline $code $ended $mac"; exit 0; fi
  echo "DIED $start $deadline"; exit 0
fi
echo "RUNNING $start $deadline"`;

/**
 * The remote read-only listing script. Arguments: state root (empty: default). Prints one
 * `JOB <jobRef> <state> <startedAtSec> <deadlineSec> <runId>` line per job directory (`-` when the job
 * carries no run id), and nothing when the root does not exist. It writes, signals and reads nothing but
 * each job's `meta`, `timed-out`, `exit` and `pid` entries; the key is never read. A job past its
 * deadline is `timed-out` even while its process is still there; a deadline that is not a plain decimal
 * number is not compared and the process check decides.
 */
const LIST_SCRIPT = String.raw`root=$1
if [ -z "$root" ]; then
  if [ -n "$XDG_STATE_HOME" ]; then base=$XDG_STATE_HOME; else base=$HOME/.local/state; fi
  root=$base/fleet-v2/gate-jobs
fi
[ -d "$root" ] || exit 0
now=$(date +%s)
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
    state=
    case $deadline in
      ''|*[!0-9]*|[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]*) ;;
      *) [ "$now" -ge "$deadline" ] && state=timed-out ;;
    esac
    if [ -z "$state" ]; then
      pid=$(cat "$dir/pid" 2>/dev/null)
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then state=running; else state=died; fi
    fi
  fi
  echo "JOB $id $state $start $deadline $run"
done
done`;

/**
 * The read-only batched status script. Arguments: state root (empty: default), then the 24-hex key-hash
 * prefixes to read. For every matching directory `$root/<prefix>-*` it emits one
 * `J <ref> RUNNING|TIMEDOUT|DIED|UNKNOWN <startSec> <deadlineSec>` line, or
 * `J <ref> FINISHED <startSec> <deadlineSec> <exitCode> <endedSec> <mac>` when the job's own exit record
 * is readable, then `END <n>`. It signals nothing (the `kill -0` liveness probe only), writes nothing and
 * never verifies a MAC; the caller keeps the per-job authenticated `poll`. A 1025th job emits a malformed
 * sentinel line and no `END`, so the whole batch is refused instead of being silently cut at 1024.
 *
 * A process that cannot be identified is neither alive nor ended: the job then reports `UNKNOWN`, and the caller
 * falls through to the per-job `poll`, which bounds how long that may last.
 * An `exit` entry that is there but cannot be read as a record (empty, cut off, no permission, not a regular
 * file, a dangling symbolic link) reports `DIED` too, whatever its process does, unless the job is timed out.
 */
const STATUS_SCRIPT = String.raw`root=$1; shift
if [ -z "$root" ]; then
  if [ -n "$XDG_STATE_HOME" ]; then base=$XDG_STATE_HOME; else base=$HOME/.local/state; fi
  root=$base/fleet-v2/gate-jobs
fi
[ -d "$root" ] || exit 0
now=$(date +%s)
` + PRESENCE_FUNCTION + String.raw`n=0
for prefix in "$@"; do
for dir in "$root"/$prefix-*/; do
  [ -d "$dir" ] || continue
  if [ "$n" -ge 1024 ]; then echo "J 0 0 0 0"; exit 0; fi
  id=$(basename -- "$dir")
  dir=$root/$id
  if ! { read start deadline _meta < "$dir/meta" 2>/dev/null; }; then
    echo "J $id DIED 0 0"; n=$((n + 1)); continue
  fi
  case "$start$deadline" in ''|*[!0-9]*) echo "J $id DIED 0 0"; n=$((n + 1)); continue;; esac
  if [ -f "$dir/exit" ] && read code ended mac < "$dir/exit" 2>/dev/null; then
    echo "J $id FINISHED $start $deadline $code $ended $mac"
  elif [ -f "$dir/timed-out" ] || [ "$now" -ge "$deadline" ]; then
    echo "J $id TIMEDOUT $start $deadline"
  elif [ -e "$dir/exit" ] || [ -L "$dir/exit" ]; then
    echo "J $id DIED $start $deadline"
  else
    pid=$(cat "$dir/pid" 2>/dev/null)
    presence
    case $? in 0) state=RUNNING;; 1) state=DIED;; *) state=UNKNOWN;; esac
    echo "J $id $state $start $deadline"
  fi
  n=$((n + 1))
done
done
echo "END $n"
`;

/**
 * The remote sweep program (python3, the trusted interpreter a job start already requires). Arguments: time
 * budget in milliseconds, state root (empty: default), retention seconds, removal bound, dry run (`1` removes and
 * writes nothing), enforce-runs (`1`: this installation's run ids arrive on stdin, one per line), then the live
 * key-hash prefixes to keep. It removes only a real (never symlinked) directory named `<24 hex>-c<N>` or
 * `<24 hex>-install` (the two job roles) that matches no live prefix and is one of:
 *  - a job with a real `exit` file older than the retention; or
 *  - a job with no `exit` file whose `pid` is not alive and whose `meta` deadline is past the retention (the
 *    directory's own mtime at twice the retention when `meta` has no readable deadline — an unknown-owner
 *    directory is held for three times the retention in either case). A job whose `pid`
 *    is alive is never removed, whatever its age; a `pid` file that exists but is damaged is refused.
 * An `exit` entry that is neither a regular file nor a link is refused. A directory whose `meta` run id (field 3) names a run unknown to this installation is never removed
 * (refused); a directory with no run id recorded (`-`, empty, or no `meta` on a finished job) is kept
 * for three times the retention. Any failure on one entry refuses that entry and the pass goes on.
 *
 * One listing of the root, one process. A run ends at the removal bound or the time budget (after at least one
 * entry), answers `capped`, and records the last name it handled in `.sweep-cursor` inside the root; the next run
 * starts after that name and wraps around, so kept entries never hold the rest back. A complete pass removes the
 * record. A missing record only means the pass starts at the first name. A run that removes first proves the
 * record can be written; when it cannot (or the last write fails) the answer ends with `UNSAVED`, and a pass whose
 * record cannot be written starts at a random name, so no kept block holds the rest back for ever.
 *
 * Counts only, never a path or a run id, for the entries THIS run handled:
 * `SWEEP <examined> <removed> <live> <young> <noexit> <refused> <capped> <removedNoExit>[ UNSAVED]`.
 *
 * The program is passed inside single quotes: it must never contain one, nor a dollar-brace sequence.
 */
const SWEEP_PROGRAM = String.raw`
import bisect, os, random, re, shutil, stat, sys, time

started = time.monotonic()
budget = int(sys.argv[1]) / 1000.0
root, keep, most, dry, enforce = sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), sys.argv[5] == "1", sys.argv[6] == "1"
live_hashes = set(sys.argv[7:])
known = set(sys.stdin.buffer.read().decode("latin-1").split("\n")) if enforce else None
if not root:
    state = os.environ.get("XDG_STATE_HOME") or os.environ.get("HOME", "") + "/.local/state"
    root = state + "/fleet-v2/gate-jobs"

count = dict.fromkeys(("examined", "removed", "live", "young", "noexit", "refused", "capped", "removednoexit", "unsaved"), 0)

def answer():
    line = "SWEEP %(examined)d %(removed)d %(live)d %(young)d %(noexit)d %(refused)d %(capped)d %(removednoexit)d" % count
    print(line + (" UNSAVED" if count["unsaved"] else ""))
    sys.exit(0)

if os.path.islink(root):
    count["refused"] = 1
    answer()
if not os.path.isdir(root):
    answer()

JOB = re.compile(r"[0-9a-f]{24}-(?:c[0-9]{1,9}|install)")
CURSOR = os.path.join(root, ".sweep-cursor")

def entry(path):
    try:
        return os.lstat(path)
    except FileNotFoundError:
        return None

def head(path, size):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError("not a regular file")
        return os.read(fd, size).decode("latin-1")
    finally:
        os.close(fd)

def one(name):
    path = root + "/" + name
    own = entry(path)
    if own is None:
        return
    if stat.S_ISLNK(own.st_mode):
        count["refused"] += 1
        return
    if not stat.S_ISDIR(own.st_mode):
        return
    count["examined"] += 1
    if name[:24] in live_hashes:
        count["live"] += 1
        return
    done = entry(path + "/exit")
    if done is not None and stat.S_ISLNK(done.st_mode):
        count["noexit"] += 1
        return
    if done is not None and not stat.S_ISREG(done.st_mode):
        count["refused"] += 1
        return
    finished = done is not None
    fallback = False
    age = 0
    if finished:
        age = int(time.time()) - int(done.st_mtime)
        if age < keep:
            count["young"] += 1
            return
    else:
        holder = entry(path + "/pid")
        if holder is not None:
            if not stat.S_ISREG(holder.st_mode):
                count["refused"] += 1
                return
            pid = head(path + "/pid", 32).rstrip("\n")
            if not re.fullmatch(r"[1-9][0-9]{0,9}", pid) or int(pid) > 2147483647:
                count["refused"] += 1
                return
            try:
                os.kill(int(pid), 0)
                alive = True
            except ProcessLookupError:
                alive = False
            except PermissionError:
                alive = True
            if alive:
                count["noexit"] += 1
                return
    meta = entry(path + "/meta")
    if meta is not None and stat.S_ISLNK(meta.st_mode):
        count["refused"] += 1
        return
    dead = run = ""
    if meta is not None and stat.S_ISREG(meta.st_mode):
        text = head(path + "/meta", 4096)
        line, newline, _ = text.partition("\n")
        if not newline and len(text) >= 4096:
            count["refused"] += 1
            return
        fields = [field for field in re.split(r"[ \t]+", line) if field]
        dead = fields[1] if len(fields) > 1 else ""
        run = fields[2] if len(fields) > 2 else ""
    if run and not re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", run):
        count["refused"] += 1
        return
    if not re.fullmatch(r"[0-9]+", dead):
        dead = ""
    else:
        dead = dead.lstrip("0") or "0"
    if not finished:
        if dead:
            if len(dead) >= 19:
                count["young"] += 1
                return
            age = int(time.time()) - int(dead)
            if age < keep:
                count["young"] += 1
                return
        else:
            fallback = True
            age = int(time.time()) - int(own.st_mtime)
            if age < keep * 2:
                count["noexit"] += 1
                return
    if run in ("", "-"):
        if age < keep * 3:
            count["noexit" if fallback else "young"] += 1
            return
    elif enforce and run not in known:
        count["refused"] += 1
        return
    if count["removed"] >= most:
        count["capped"] = 1
        return
    if not dry:
        shutil.rmtree(path)
    count["removed"] += 1
    if not finished:
        count["removednoexit"] += 1

def save(value):
    temp = "%s.%d" % (CURSOR, os.getpid())
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            os.write(fd, (value + "\n").encode("latin-1"))
        finally:
            os.close(fd)
        os.replace(temp, CURSOR)
        return True
    except OSError:
        try:
            os.unlink(temp)
        except OSError:
            pass
        return False

names = sorted(name for name in os.listdir(root) if JOB.fullmatch(name))
try:
    after = head(CURSOR, 64).strip()
except OSError:
    after = ""
if not JOB.fullmatch(after):
    after = ""
start = bisect.bisect_right(names, after) if after else 0
if not dry and not save(after):
    count["unsaved"] = 1
    start = random.randrange(len(names)) if names else 0
names = names[start:] + names[:start]

last = ""
for name in names:
    if last and time.monotonic() - started >= budget:
        count["capped"] = 1
        break
    try:
        one(name)
    except Exception:
        count["refused"] += 1
    if count["capped"]:
        break
    last = name

if not dry:
    if not count["capped"]:
        try:
            os.unlink(CURSOR)
        except FileNotFoundError:
            pass
        except OSError:
            count["unsaved"] = 1
    elif last and not save(last):
        count["unsaved"] = 1
answer()
`;

/** Runs the sweep program with the python3 at a trusted absolute path; a host without one fails the call. */
const SWEEP_SCRIPT = `for py in /usr/bin/python3 /bin/python3; do [ -x "$py" ] && exec "$py" -I -c '${SWEEP_PROGRAM}' "$@"; done
exit 127`;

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
  | { readonly ok: true; readonly jobs: readonly GateJobListing[]; readonly skipped?: number }
  | { readonly ok: false };

export type GateJobSweepResult =
  | {
      readonly ok: true;
      readonly examined: number;
      /** Removed, or (dry run) would be removed. */
      readonly removed: number;
      /** Of `removed`: directories that had no `exit` file (a dead, orphaned job). */
      readonly removedNoExit: number;
      readonly keptLive: number;
      readonly keptYoung: number;
      readonly keptNoExit: number;
      readonly refused: number;
      readonly capped: boolean;
      /** Set when the host could not keep its resume record: the pass is not clean. */
      readonly cursorUnsaved?: true;
    }
  | { readonly ok: false };

/** The eighth field (`removedNoExit`) is optional so a legacy 7-field line still parses, with 0. */
const SWEEP_LINE = /^SWEEP (\d{1,9}) (\d{1,9}) (\d{1,9}) (\d{1,9}) (\d{1,9}) (\d{1,9}) ([01])(?: (\d{1,9})( UNSAVED)?)?$/;
const SWEEP_MAX_LIVE_HASHES = 4000;
/**
 * The most known run ids a sweep takes; over it the sweep is refused, never cut short. They go to the host on
 * stdin, one per line: 13 MB at this bound for the 64-character ids, 26 MB at the longest id allowed.
 */
export const SWEEP_MAX_KNOWN_RUN_IDS = 200_000;
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const LIST_LINE = /^JOB ([0-9A-Za-z._-]{1,128}) (running|finished|timed-out|died|lost) (\d{1,12}) (\d{1,12}) ([0-9a-f]{64}|-)$/;
const LIST_MAX_JOBS = 512;
const LIST_MAX_BYTES = 256 * 1024;

/** A batched status line: the job ref is the directory name `<24 hex hash>-<role>` of a gate job only. */
const BATCH_J_POLLABLE = /^J ([0-9a-f]{24}-(?:c[0-9]{1,6}|install)) (RUNNING|TIMEDOUT|DIED|UNKNOWN) (\d{1,12}) (\d{1,12})$/;
const BATCH_J_FINISHED = /^J ([0-9a-f]{24}-(?:c[0-9]{1,6}|install)) FINISHED (\d{1,12}) (\d{1,12}) (\d{1,3}) (\d{1,12}) ([0-9a-f]{64})$/;
/** The same shape the batched status lines carry: `<24 hex hash>-<role>` of a gate job. */
const JOB_REF_PATTERN = /^[0-9a-f]{24}-(?:c[0-9]{1,6}|install)$/;

function isValidJobRef(value: unknown): value is string {
  return typeof value === 'string' && JOB_REF_PATTERN.test(value);
}

const BATCH_END = /^END (\d{1,4})$/;
const BATCH_MAX_ENTRIES = 1024;
const BATCH_MAX_HASHES = 128;
const BATCH_MAX_BYTES = 256 * 1024;

export type BatchJobState = 'RUNNING' | 'TIMEDOUT' | 'DIED' | 'UNKNOWN' | 'FINISHED';

/** One job's read-only status from the batched script. The MAC is never verified here. */
export interface BatchJobStatus {
  readonly jobRef: string;
  readonly state: BatchJobState;
  readonly startSec: number;
  readonly deadlineSec: number;
  readonly exitCode: number | null;
  readonly endedSec: number | null;
  readonly mac: string | null;
}

export type BatchJobStatusResult =
  | { readonly ok: true; readonly statuses: ReadonlyMap<string, BatchJobStatus> }
  /** The batch read failed or its answer was malformed: nothing is known about any job. */
  | { readonly ok: false };

export interface DetachedGateJobsOptions {
  /** State root on the host; default `$XDG_STATE_HOME` or `~/.local/state`, then `fleet-v2/gate-jobs`. */
  readonly root?: string;
  /** The ptrace-scope file the wrapper requires to read 1 or more; default the kernel's Yama file. */
  readonly ptraceScopeFile?: string;
  /** The directories gate sequences look their trusted tools up in; default `/usr/bin` and `/bin`. Tests only. */
  readonly sequenceToolDirs?: readonly string[];
  /** The Proxy detector the sequence entry points use to refuse a hostile request; default `util.types.isProxy`. */
  readonly isProxy?: IsProxy;
  /** The clock for the overdue check of a verb answer; default `Date.now`. */
  readonly nowMs?: () => number;
  /** The repository name the host agent knows; a start goes over the `gate.start` verb only when it is set. */
  readonly repository?: string;
  /** The conductor driver fence, sent as the epoch of a `gate.start` call; read once per start. */
  readonly driverFence?: () => number;
  /** How often a job read as died is read again before that is accepted; 0 to 10, default 3. */
  readonly diedRetryCount?: number;
  /** The wait before each of those reads in milliseconds; 0 to 2000, default 250. */
  readonly diedRetryDelayMs?: number;
}

/** One status read of a job: a result to hand back, or an ended status whose output is still to be read. */
type JobRead = DetachedPollResult | { readonly state: 'ended'; readonly parsed: ParsedStatus };

/** The most that the re-reads of one job may take together, the waits and the reads included. */
const DIED_REREAD_BOUND_MS = 5000;

function isDied(read: JobRead): boolean {
  return read.state === 'ended' && read.parsed.kind === 'DIED';
}

/** The work's answer, or the fallback when it fails or is not there within the bound. Never rejects. */
async function answerWithin<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([work, late]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

function boundedOption(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(0, Math.trunc(value)));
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
  /** What the `gate.start` verb needs beyond the request: the worktree and the registered command name. */
  readonly verbStart?: { readonly worktree: string; readonly command: string };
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

/**
 * A dense array of strings: a real array whose every index is an own data property carrying a string. A
 * hole, an index getter and a non-array are all refused, so nothing later reaches the executor as
 * `undefined` or a hostile value. The length is checked BEFORE any index is walked.
 */
function isDenseStringArray(value: unknown, maxLength: number): value is readonly string[] {
  if (!Array.isArray(value) || value.length > maxLength) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (descriptor === undefined || typeof descriptor.value !== 'string') {
      return false;
    }
  }
  return true;
}

/**
 * The batched answer, parsed strictly: every line is a well-formed `J` line (whose 24-hex prefix was
 * requested, at most 1024 of them, no duplicate ref) followed by one `END <n>` whose count matches and
 * which ends the output. Anything else — a missing or mismatched `END`, a trailing line, an unrequested
 * or duplicated ref, a bad field — refuses the WHOLE batch, never a partial map. Never throws.
 */
function parseBatchStatuses(stdout: string, requested: ReadonlySet<string>): BatchJobStatusResult {
  const refused: BatchJobStatusResult = { ok: false };
  const lines = stdout.split('\n');
  if (lines.pop() !== '') {
    return refused;
  }
  const statuses = new Map<string, BatchJobStatus>();
  let count = 0;
  let ended = false;
  for (const line of lines) {
    if (ended) {
      return refused;
    }
    const pollable = BATCH_J_POLLABLE.exec(line);
    if (pollable !== null) {
      const ref = pollable[1] as string;
      if (statuses.size >= BATCH_MAX_ENTRIES || statuses.has(ref) || !requested.has(ref.slice(0, 24))) {
        return refused;
      }
      const startSec = Number(pollable[3]);
      const deadlineSec = Number(pollable[4]);
      if (!Number.isSafeInteger(startSec) || !Number.isSafeInteger(deadlineSec)) {
        return refused;
      }
      statuses.set(ref, {
        jobRef: ref,
        state: pollable[2] as BatchJobState,
        startSec,
        deadlineSec,
        exitCode: null,
        endedSec: null,
        mac: null,
      });
      count += 1;
      continue;
    }
    const finished = BATCH_J_FINISHED.exec(line);
    if (finished !== null) {
      const ref = finished[1] as string;
      if (statuses.size >= BATCH_MAX_ENTRIES || statuses.has(ref) || !requested.has(ref.slice(0, 24))) {
        return refused;
      }
      const startSec = Number(finished[2]);
      const deadlineSec = Number(finished[3]);
      const exitCode = Number(finished[4]);
      const endedSec = Number(finished[5]);
      if (
        !Number.isSafeInteger(startSec) || !Number.isSafeInteger(deadlineSec) ||
        !Number.isSafeInteger(exitCode) || exitCode < 0 || exitCode > 255 || !Number.isSafeInteger(endedSec)
      ) {
        return refused;
      }
      statuses.set(ref, {
        jobRef: ref,
        state: 'FINISHED',
        startSec,
        deadlineSec,
        exitCode,
        endedSec,
        mac: finished[6] as string,
      });
      count += 1;
      continue;
    }
    const end = BATCH_END.exec(line);
    if (end !== null) {
      if (Number(end[1]) !== count) {
        return refused;
      }
      ended = true;
      continue;
    }
    return refused;
  }
  return ended ? { ok: true, statuses } : refused;
}

/** True when `mac` is the HMAC-SHA256 the wrapper would write for this result. */
export function gateResultMacValid(key: string, jobRef: string, code: number, ended: number, mac: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(key) || !/^[0-9a-f]{64}$/.test(mac)) {
    return false;
  }
  const expected = createHmac('sha256', key).update(`${jobRef}|${code}|${ended}`).digest();
  return timingSafeEqual(expected, Buffer.from(mac, 'hex'));
}

function sameListing(a: GateJobListResult, b: GateJobListResult): boolean {
  if (!a.ok || !b.ok) return a.ok === b.ok;
  if (a.jobs.length !== b.jobs.length) return false;
  const byRef = (x: GateJobListing, y: GateJobListing): number => (x.jobRef < y.jobRef ? -1 : x.jobRef > y.jobRef ? 1 : 0);
  const left = [...a.jobs].sort(byRef);
  const right = [...b.jobs].sort(byRef);
  return left.every((job, i) => {
    const other = right[i] as GateJobListing;
    return (
      job.jobRef === other.jobRef &&
      job.state === other.state &&
      job.startedAtSec === other.startedAtSec &&
      job.deadlineSec === other.deadlineSec &&
      job.runId === other.runId
    );
  });
}

/** At most this many shadow comparisons run at once; a further one is skipped, never queued. */
const MAX_SHADOW_IN_FLIGHT = 4;

/** The coarse outcome of an ssh poll, for the shadow comparison. */
function sshPollClass(result: DetachedPollResult): string {
  if (result.state !== 'done') return result.state;
  const error = result.run.error ?? '';
  if (error.includes('exceeded its deadline')) return 'TIMEOUT';
  if (error.includes('without an exit code')) return 'DIED';
  if (error.includes('record is gone')) return 'LOST';
  if (result.run.exitCode !== null || error.includes('not authenticated') || result.run.errorCode === 'max-buffer') {
    return 'FINISHED';
  }
  return 'other';
}

/** The same classes, from a verb answer. */
function verbPollClass(outcome: GatePollVerbOutcome): string {
  if (outcome.kind !== 'ok') return `verb-${outcome.kind}`;
  const { state } = outcome.result;
  if (state === 'RUNNING') return 'running';
  if (state === 'ERROR') return 'unreachable';
  if (state === 'EXISTS' || state === 'NOTOOLS') return 'other';
  return state;
}

/** The answer of one tail read. `overran`: the executor cut it off, and a second read would be cut off again. */
interface TailOutput {
  readonly text: string;
  readonly readable: boolean;
  readonly overran?: boolean;
}

/**
 * The tail of one output file: its text, and whether the read itself worked. It worked only when the tail ran to
 * its own end: exit code zero, no signal, and no error of the executor (a spawn failure, a timeout, an overrun).
 * After any other answer (also a missing file or a refused read) the job's output is unknown, never empty.
 */
function decodeTailOutput(out: unknown): TailOutput {
  if (typeof out !== 'object' || out === null) {
    return { text: '', readable: false };
  }
  const result = out as Partial<CommandRunResult>;
  if (result.errorCode === 'max-buffer') {
    return { text: '', readable: false, overran: true };
  }
  if (result.exitCode !== 0 || typeof result.stdout !== 'string') {
    return { text: '', readable: false };
  }
  const failure = result.error ?? result.errorCode ?? result.signal ?? null;
  return { text: result.stdout, readable: failure === null };
}

/** What an executor counts for one byte that is not UTF-8: it is decoded to U+FFFD, three bytes long. */
const DECODED_BYTES_PER_BYTE = 3;
/** Room beside the tail itself, for what the transport prints. */
const TAIL_RESERVE_BYTES = 4096;

/** Prints the sizes in bytes of a job's two output files. Arguments: state root (empty: default), job ref. */
const OUTPUT_SIZES_SCRIPT = String.raw`r=$1
if [ -z "$r" ]; then
  if [ -n "$XDG_STATE_HOME" ]; then b=$XDG_STATE_HOME; else b=$HOME/.local/state; fi
  r=$b/fleet-v2/gate-jobs
fi
wc -c < "$r/$2/stdout" && wc -c < "$r/$2/stderr"`;

export class DetachedGateJobs {
  private shadowInFlight = 0;

  constructor(
    private readonly executor: CommandExecutorPort,
    private readonly options: DetachedGateJobsOptions = {},
  ) {}

  /**
   * Runs one shadow comparison; callers do not wait for it. A comparison beyond the in-flight budget is skipped.
   * Never rejects and answers nothing: the ssh answer never depends on the verb.
   */
  private async runShadow(start: () => Promise<void>): Promise<void> {
    if (this.shadowInFlight >= MAX_SHADOW_IN_FLIGHT) return;
    this.shadowInFlight += 1;
    try {
      await start();
    } catch {
      // a failed comparison is only lost
    } finally {
      this.shadowInFlight -= 1;
    }
  }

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
      if (hashes !== undefined && (hashes.length > LIST_MAX_JOBS || !hashes.every((hash) => /^[0-9a-f]{24}$/.test(hash)))) {
        return { ok: false };
      }
      const verbs = this.options.root === undefined ? hostVerbsOf(this.executor) : undefined;
      if (verbs === undefined) return await this.listOverSsh(hashes, timeoutMs, maxBufferBytes);
      const prefixes = hashes ?? [];
      if (verbs.mode === 'on') {
        const outcome = await listGateJobsOverVerb(verbs, prefixes);
        if (outcome.kind === 'ok') return outcome.skipped > 0 ? { ok: true, jobs: outcome.jobs, skipped: outcome.skipped } : { ok: true, jobs: outcome.jobs };
        if (outcome.kind === 'refusal') return { ok: false };
        noteVerbFallback();
        return await this.listOverSsh(hashes, timeoutMs, maxBufferBytes);
      }
      const viaSsh = await this.listOverSsh(hashes, timeoutMs, maxBufferBytes);
      void this.runShadow(async () => {
        const outcome = await listGateJobsOverVerb(verbs, prefixes);
        if (!sameListing(viaSsh, outcome.kind === 'ok' ? { ok: true, jobs: outcome.jobs } : { ok: false })) {
          noteShadowMismatch();
        }
      });
      return viaSsh;
    } catch {
      return { ok: false };
    }
  }

  private async listOverSsh(
    hashes: readonly string[] | undefined,
    timeoutMs: number,
    maxBufferBytes: number,
  ): Promise<GateJobListResult> {
    try {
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
   * The read-only status of every job of the given key hashes in ONE bounded script run, for a single
   * conductor pass. Strictly read-only: it never signals (the `kill -0` liveness probe only), never
   * writes, and never verifies a MAC — a finished job's authentication stays with the per-job `poll`,
   * which alone reads the tails, kills and marks a timeout and decides from the exit code. The input is
   * a dense array of at most 128 well-formed 24-hex hashes; a hole, an index getter, a non-array, an
   * oversized list or a bad hash refuses without running anything. A failed run, a signal, a spawn
   * error, an empty answer or any malformed line refuses the WHOLE batch, never a partial map. Never
   * throws.
   */
  async readStatuses(keyHashes: readonly string[]): Promise<BatchJobStatusResult> {
    try {
      if (!isDenseStringArray(keyHashes, BATCH_MAX_HASHES)) {
        return { ok: false };
      }
      if (!keyHashes.every((hash) => /^[0-9a-f]{24}$/.test(hash))) {
        return { ok: false };
      }
      if (keyHashes.length === 0) {
        return { ok: true, statuses: new Map() };
      }
      const result = await this.executor.run(
        ['sh', '-c', STATUS_SCRIPT, 'fleet-gate-status', this.options.root ?? '', ...keyHashes],
        { timeoutMs: 30_000, maxBufferBytes: BATCH_MAX_BYTES },
      );
      if (
        result === null ||
        typeof result !== 'object' ||
        result.exitCode !== 0 ||
        result.signal !== null ||
        result.error !== undefined ||
        typeof result.stdout !== 'string' ||
        result.stdout === ''
      ) {
        return { ok: false };
      }
      return parseBatchStatuses(result.stdout, new Set(keyHashes));
    } catch {
      return { ok: false };
    }
  }

  /**
   * Remove finished job directories older than `retentionSeconds` that match no live key hash, at most
   * `maxRemovals`, and dead no-exit directories (no live `pid`, `meta` deadline past the retention);
   * `dryRun` removes nothing and counts what it would. Counts only, never a path.
   *
   * `knownRunIds`, when given, are the run ids of THIS installation: a directory whose `meta` run id is not
   * among them belongs to another installation sharing the host and is never removed. A list over
   * `SWEEP_MAX_KNOWN_RUN_IDS`, a hole, a getter or a malformed id refuses without running anything. The ids
   * travel on stdin. Omitted: no foreign-installation guard. A transport failure, a signal or a malformed
   * answer is `{ ok: false }`. Never throws.
   */
  async sweepFinished(options: {
    readonly retentionSeconds: number;
    readonly maxRemovals: number;
    readonly dryRun: boolean;
    readonly liveKeyHashes: readonly string[];
    readonly knownRunIds?: readonly string[];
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
      const knownRunIds = options.knownRunIds;
      if (
        knownRunIds !== undefined &&
        (!isDenseStringArray(knownRunIds, SWEEP_MAX_KNOWN_RUN_IDS) || !knownRunIds.every((id) => RUN_ID_PATTERN.test(id)))
      ) {
        return { ok: false };
      }
      const timeoutMs = options.timeoutMs ?? 60_000;
      // The host ends its own pass at half the call budget, so a partial count comes back before the call is cut.
      const budgetMs = String(Math.max(1, Math.floor(timeoutMs / 2)));
      const result = await this.executor.run(
        [
          'sh', '-c', SWEEP_SCRIPT.replace('"$@"', () => `${budgetMs} "$@"`), 'fleet-gate-sweep', this.options.root ?? '',
          String(retentionSeconds), String(maxRemovals), options.dryRun ? '1' : '0',
          knownRunIds === undefined ? '0' : '1', ...liveKeyHashes,
        ],
        {
          timeoutMs,
          maxBufferBytes: 4096,
          ...(knownRunIds === undefined ? {} : { input: knownRunIds.join('\n') + (knownRunIds.length > 0 ? '\n' : '') }),
        },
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
        removedNoExit: match[8] === undefined ? 0 : n(8),
        ...(match[9] === undefined ? {} : { cursorUnsaved: true as const }),
      };
    } catch {
      return { ok: false };
    }
  }

  /**
   * Starts one gate sequence: a host-side supervisor that runs the commands in order, each as its own job. The keys
   * go on stdin only. A refusal word of the host is a typed refusal and nothing is started; a transport failure or
   * an answer that cannot be read is `host-unreachable`, never a refusal, because the start may have happened
   * (a repeated start with the same run id re-attaches). Never throws.
   */
  async startSequence(request: SequenceStartRequest): Promise<SequenceStartResult> {
    try {
      // The request is read exactly once, into a frozen copy; everything after reads only the copy.
      const copy = snapshotSequenceStart(request, this.options.isProxy ?? types.isProxy);
      if (copy === null) {
        return { ok: false, reason: 'sequence-invalid' };
      }
      const { argv, input } = sequenceStartArgs(
        copy,
        this.options.root ?? '',
        this.options.ptraceScopeFile ?? DEFAULT_PTRACE_FILE,
        this.options.sequenceToolDirs,
      );
      const status = await this.executor.run(argv, { timeoutMs: 60_000, maxBufferBytes: 64 * 1024, input });
      if (status === null || typeof status !== 'object' || status.exitCode !== 0 || status.error !== undefined) {
        return { ok: false, reason: 'host-unreachable' };
      }
      return sequenceStartResult(parseSequenceStartLine(String(status.stdout)));
    } catch {
      return { ok: false, reason: 'host-unreachable' };
    }
  }

  /** One idempotent step of a job: start it (mode `start`, absent directory only) or read its state. Never throws. */
  async poll(request: DetachedPollRequest): Promise<DetachedPollResult> {
    if (!isValidJobRef(request.jobRef)) {
      return { state: 'done', run: failedRun('invalid gate job reference', 'spawn-error'), elapsedMs: 0 };
    }
    if (request.mode === 'start') {
      const startVerbs = this.startVerbsOf(request);
      if (startVerbs !== undefined) {
        try {
          return await this.startOverVerb(request, startVerbs);
        } catch {
          return { state: 'unreachable', run: failedRun('gate job start did not complete', 'spawn-error') };
        }
      }
    }
    const verbs = request.mode === 'read' && this.options.root === undefined ? hostVerbsOf(this.executor) : undefined;
    if (verbs === undefined) return this.pollOverSsh(request);
    try {
      if (verbs.mode === 'on') return await this.answerPollFromVerb(request, await pollGateJobOverVerb(verbs, request.jobRef));
      // Shadow: the ssh answer is read first and is returned; a stalled agent only loses its comparison.
      const viaSsh = await this.pollOverSsh(request);
      void this.runShadow(async () => {
        const outcome = await pollGateJobOverVerb(verbs, request.jobRef);
        if (verbPollClass(outcome) !== sshPollClass(viaSsh)) noteShadowMismatch();
      });
      return viaSsh;
    } catch {
      return { state: 'unreachable', run: failedRun('gate job poll did not complete', 'spawn-error') };
    }
  }

  /** The verbs for a start, only in mode `on` with every start option present; otherwise the ssh start. */
  private startVerbsOf(request: DetachedPollRequest): ReturnType<typeof hostVerbsOf> {
    try {
      if (
        this.options.root !== undefined ||
        request.verbStart === undefined ||
        this.options.repository === undefined ||
        this.options.driverFence === undefined
      ) {
        return undefined;
      }
      const verbs = hostVerbsOf(this.executor);
      return verbs !== undefined && verbs.mode === 'on' ? verbs : undefined;
    } catch {
      return undefined;
    }
  }

  /** One `gate.start` call; every outcome is decided from its answer alone, never by an ssh start. */
  private async startOverVerb(request: DetachedPollRequest, verbs: NonNullable<ReturnType<typeof hostVerbsOf>>): Promise<DetachedPollResult> {
    const refused = (error: string): DetachedPollResult => ({ state: 'done', run: failedRun(error, 'spawn-error'), elapsedMs: 0 });
    const pending: DetachedPollResult = { state: 'unreachable', run: failedRun('gate job start did not complete', 'spawn-error') };
    let fence: unknown;
    try {
      fence = (this.options.driverFence as () => number)();
    } catch {
      return refused('gate job start has no usable driver fence');
    }
    if (typeof fence !== 'number' || !Number.isSafeInteger(fence) || fence < 0) {
      return refused('gate job start has no usable driver fence');
    }
    const ownString = (target: object, name: string): string | undefined => {
      const descriptor = Object.getOwnPropertyDescriptor(target, name);
      return descriptor !== undefined && 'value' in descriptor && typeof descriptor.value === 'string' ? descriptor.value : undefined;
    };
    const target: unknown = request.verbStart;
    if (target === null || typeof target !== 'object') return refused('gate job start arguments refused');
    const worktree = ownString(target, 'worktree');
    const command = ownString(target, 'command');
    const args = {
      repository: this.options.repository,
      worktree,
      command,
      jobRef: request.jobRef,
      runId: request.runId,
      timeoutSeconds: Math.max(1, Math.ceil(request.timeoutMs / 1000)),
      key: request.key,
    };
    if (worktree === undefined || command === undefined || !decodeGateStartArgs(args).ok) {
      return refused('gate job start arguments refused');
    }
    const outcome = await startGateJobOverVerb(verbs, args as JsonObject, fence);
    if (outcome.kind === 'transport') return pending;
    if (outcome.kind === 'refusal') {
      // `internal` may mean the start partly happened; the next poll reads the job.
      if (outcome.code === 'internal') return pending;
      return refused(`gate job start refused by host agent: ${outcome.code}`);
    }
    const { state, start, deadline } = outcome.result;
    if (state === 'EXISTS') return refused('gate job directory already exists; refused');
    if (state === 'NOTOOLS') return refused('gate host lacks timeout or python3; no job started');
    if (state === 'RUNNING' && start !== null && deadline !== null) {
      return { state: 'running', startedAtMs: start * 1000, deadlineMs: deadline * 1000 };
    }
    return pending;
  }

  /**
   * A wrapper can be gone before its exit file is visible, so a `died` read is read again, a bounded number of
   * times and for a bounded time. Any other readable status wins; else the first `died` status stands. The output
   * is read once, after the status is settled.
   */
  private async settle(
    request: DetachedPollRequest,
    first: JobRead,
    again: (read: DetachedPollRequest) => Promise<JobRead>,
  ): Promise<DetachedPollResult> {
    const count = boundedOption(this.options.diedRetryCount, 3, 10);
    const delayMs = boundedOption(this.options.diedRetryDelayMs, 250, 2000);
    let over = false;
    const reread = async (): Promise<JobRead> => {
      for (let attempt = 0; attempt < count; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (over) break;
        const next = await again({ ...request, mode: 'read' });
        if (next.state === 'unreachable') break;
        if (!isDied(next)) return next;
      }
      return first;
    };
    const latest = isDied(first) ? await answerWithin(reread(), DIED_REREAD_BOUND_MS, first) : first;
    over = true;
    return latest.state === 'ended' ? this.finishPoll(request, latest.parsed) : latest;
  }

  private async answerPollFromVerb(request: DetachedPollRequest, outcome: GatePollVerbOutcome): Promise<DetachedPollResult> {
    // Once the verb has failed to answer, every later read of this poll goes over ssh.
    let verbFailed = outcome.kind !== 'ok';
    return this.settle(request, await this.readVerbAnswer(request, outcome), async (read) => {
      const verbs = verbFailed ? undefined : hostVerbsOf(this.executor);
      if (verbs === undefined) return this.readOverSsh(read, DIED_REREAD_BOUND_MS);
      const next = await pollGateJobOverVerb(verbs, read.jobRef);
      verbFailed = next.kind !== 'ok';
      return this.readVerbAnswer(read, next, DIED_REREAD_BOUND_MS);
    });
  }

  private async readVerbAnswer(
    request: DetachedPollRequest,
    outcome: GatePollVerbOutcome,
    sshTimeoutMs?: number,
  ): Promise<JobRead> {
    if (outcome.kind === 'transport') {
      noteVerbFallback();
      return this.readOverSsh(request, sshTimeoutMs);
    }
    if (outcome.kind === 'refusal') {
      // `internal` is a job the agent cannot read (for example a ptrace-refused job); ssh answers that at once.
      if (outcome.code === 'internal') return this.readOverSsh(request, sshTimeoutMs);
      return { state: 'unreachable', run: failedRun(`gate job poll refused by host agent: ${outcome.code}`, 'spawn-error') };
    }
    const { state, start, deadline, code, ended, mac } = outcome.result;
    // An overdue job is handed to ssh, which kills it and writes `timed-out`; the agent only reads.
    if (state === 'TIMEOUT') return this.readOverSsh(request, sshTimeoutMs);
    if (state === 'LOST') {
      return { state: 'done', run: failedRun('gate job record is gone from the host', 'spawn-error'), elapsedMs: 0 };
    }
    if (state === 'ERROR' || state === 'EXISTS' || state === 'NOTOOLS' || start === null || deadline === null) {
      return { state: 'unreachable', run: failedRun('gate job poll did not complete', 'spawn-error') };
    }
    if (state === 'RUNNING') {
      const nowMs = this.options.nowMs ?? Date.now;
      if (deadline * 1000 <= nowMs()) return this.readOverSsh(request, sshTimeoutMs);
      return { state: 'running', startedAtMs: start * 1000, deadlineMs: deadline * 1000 };
    }
    if (state === 'FINISHED' && (code === null || ended === null)) {
      return { state: 'unreachable', run: failedRun('gate job poll did not complete', 'spawn-error') };
    }
    const parsed: ParsedStatus = {
      kind: state,
      startedAtMs: start * 1000,
      deadlineMs: deadline * 1000,
      exitCode: code,
      endedSeconds: ended ?? 0,
      mac: mac ?? '',
      elapsedMs: state === 'FINISHED' ? Math.max(0, (ended ?? 0) - start) * 1000 : Math.max(0, deadline - start) * 1000,
    };
    return { state: 'ended', parsed };
  }

  private async pollOverSsh(request: DetachedPollRequest): Promise<DetachedPollResult> {
    return this.settle(request, await this.readOverSsh(request), (read) => this.readOverSsh(read, DIED_REREAD_BOUND_MS));
  }

  private async readOverSsh(request: DetachedPollRequest, timeoutMs = 60_000): Promise<JobRead> {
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
        { timeoutMs, maxBufferBytes: 64 * 1024, ...(request.mode === 'start' ? { input: request.key + '\n' } : {}) },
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
    return { state: 'ended', parsed };
  }

  /** The terminal states, with the output tails read over ssh and the MAC checked. */
  private async finishPoll(request: DetachedPollRequest, parsed: ParsedStatus): Promise<DetachedPollResult> {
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
    const overrun = await this.outputOverran(request, tails);
    if (overrun === null) {
      return { state: 'unreachable', run: failedRun('gate job output could not be read', 'spawn-error') };
    }
    if (overrun) {
      return { state: 'done', run: { ...tails.run, exitCode: null, error: 'gate job output exceeded its cap', errorCode: 'max-buffer' }, elapsedMs: parsed.elapsedMs };
    }
    return { state: 'done', run: { ...tails.run, exitCode: parsed.exitCode }, elapsedMs: parsed.elapsedMs };
  }

  /**
   * Whether the job wrote more than its cap, or null when its output could not be read. The cap is on the bytes the
   * job wrote. Decoded text is never shorter than those, and longer only where bytes were not UTF-8, so the sizes of
   * the files are asked for only when the text is over the cap and holds a replacement character.
   */
  private async outputOverran(
    request: DetachedPollRequest,
    tails: { readonly stdout: TailOutput; readonly stderr: TailOutput },
  ): Promise<boolean | null> {
    const { stdout, stderr } = tails;
    if (stdout.overran === true || stderr.overran === true) return true;
    if (!stdout.readable || !stderr.readable) return null;
    if (Buffer.byteLength(stdout.text) + Buffer.byteLength(stderr.text) <= request.maxOutputBytes) return false;
    if (!stdout.text.includes('\uFFFD') && !stderr.text.includes('\uFFFD')) return true;
    try {
      const sizes = decodeTailOutput(
        await this.executor.run(
          ['sh', '-c', OUTPUT_SIZES_SCRIPT, 'fleet-gate-sizes', this.options.root ?? '', request.jobRef],
          { timeoutMs: 60_000, maxBufferBytes: TAIL_RESERVE_BYTES },
        ),
      );
      const match = sizes.readable ? /^\s*(\d{1,15})\s+(\d{1,15})\s*$/.exec(sizes.text) : null;
      return match === null ? null : Number(match[1]) + Number(match[2]) > request.maxOutputBytes;
    } catch {
      return null;
    }
  }

  private async readTails(
    request: DetachedPollRequest,
  ): Promise<{ run: CommandRunResult; stdout: TailOutput; stderr: TailOutput }> {
    const cap = request.maxOutputBytes;
    const root = this.options.root;
    const read = async (name: string): Promise<TailOutput> => {
      try {
        const out = await this.executor.run(
          root !== undefined
            ? ['tail', '-c', String(cap + 1), '--', `${root}/${request.jobRef}/${name}`]
            : [
                'sh', '-c',
                'if [ -n "$XDG_STATE_HOME" ]; then b=$XDG_STATE_HOME; else b=$HOME/.local/state; fi; exec tail -c "$1" -- "$b/fleet-v2/gate-jobs/$2/$3"',
                'fleet-gate-tail', String(cap + 1), request.jobRef, name,
              ],
          { timeoutMs: 60_000, maxBufferBytes: DECODED_BYTES_PER_BYTE * (cap + 1) + TAIL_RESERVE_BYTES },
        );
        return decodeTailOutput(out);
      } catch {
        return { text: '', readable: false };
      }
    };
    const [stdout, stderr] = await Promise.all([read('stdout'), read('stderr')]);
    return {
      run: { exitCode: null, signal: null, stdout: stdout.text.slice(-cap), stderr: stderr.text.slice(-cap) },
      stdout,
      stderr,
    };
  }
}
