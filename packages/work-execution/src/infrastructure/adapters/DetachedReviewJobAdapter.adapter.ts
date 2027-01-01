// Adapter scaffold — implemented for PASSTIME-A.
/**
 * DetachedReviewJobAdapter implements ReviewJobPort over an injected CommandExecutorPort, in the pattern of
 * the detached gate job (atomic `mkdir`, `setsid sh -c ... &`, pid plus `/proc/<pid>/cmdline` liveness,
 * `timeout -s KILL` from `/usr/bin` or `/bin`). A job's state is NEVER a review result: only the receipt for
 * the same request id, attempt id and head decides.
 *
 * Job directories live under the injected absolute `root` (0700). `meta` and `pid` are written by the start
 * script; `exit` (kind, reason, detail) only by the job's own process, never with reply text. The request
 * reaches the job on stdin, staged in a 0600 file that is unlinked when the job opens it; argv carries its
 * SHA-256 so the job detects tampering.
 *
 * A reviewer leads a process group of its own, so it can outlive its job. The job writes `reviewers` (pid and
 * start time per line); a job found dead has those groups sent TERM, then KILL after a grace (`term-<pid>` holds
 * when TERM was sent), and is alive for as long as one remains, at most until a fixed grace after its deadline.
 *
 * With a launcher (`systemd-run --user --scope` in the composition) a job runs in a process scope of its own, so
 * a restart of the service that started it does not end it. A launcher that does not work is left out.
 *
 * `<root>/slots` bounds how many jobs run at once. `ticket-<request id>` is a reservation, moved into the job
 * directory when the job starts; `queue-<request id>` is the place of a review that was refused. Both hold
 * `<seconds> <digest of the seat key> <request id>` and nothing else.
 */

import { createHash } from 'node:crypto';

import { REVIEW_KINDS } from '@fleet/evidence-and-acceptance';

import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import {
  DETACHED_REVIEW_MAX_PER_SEAT,
  DETACHED_REVIEW_MAX_TOTAL,
  DETACHED_REVIEW_QUEUE_MAX_AGE_SECONDS,
  DETACHED_REVIEW_TICKET_SECONDS,
  REVIEW_JOB_DEADLINE_MAX_SECONDS,
  REVIEW_JOB_DEADLINE_MIN_SECONDS,
  REVIEW_JOB_EXIT_DETAIL_PATTERN,
  REVIEW_JOB_EXIT_KINDS,
  REVIEW_JOB_EXIT_ERROR_REASONS,
  REVIEW_JOB_REQUEST_ID_PATTERN,
  type ReviewJob,
  type ReviewJobExit,
  type ReviewJobExitKind,
  type ReviewJobExitReason,
  type ReviewJobPort,
  type ReviewJobRefusal,
  type ReviewJobReserveRequest,
  type ReviewJobReserveResult,
  type ReviewJobStartResult,
  type ReviewJobStatusRequest,
  type ReviewJobStatusResult,
} from '../../application/ports/out/ReviewJobPort.out-port.js';
import { REVIEW_NO_RECEIPT_REASONS, REVIEW_REQUEST_REFUSALS } from '../../application/ports/out/ReviewRequestPort.out-port.js';
import { NAMES_ARGUMENT_FUNCTION } from './ProcessArguments.helper.js';

const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEAD_PATTERN = /^[0-9a-f]{40}$/;
const START_GRACE_SECONDS = 30;
/**
 * A job that comes up later than this after its recorded start runs nothing. It is shorter than the start grace,
 * after which a job without a pid reads as died: the margin keeps a job that was given up from beginning.
 */
const JOB_START_LIMIT_SECONDS = 20;
/** How long a reviewer left by a dead job has after TERM: `ocm-run` aborts its server-side session in it. */
const REVIEWER_TERM_GRACE_SECONDS = 15;
/** How long after its deadline a dead job still counts as running for a reviewer group that remains. */
const REVIEWER_REMAINS_GRACE_SECONDS = 120;
/** How long the launcher may take to run `true` before a job starts without it. */
const LAUNCHER_PROBE_SECONDS = 5;
const SECONDS_PATTERN = /^\d{1,12}$/;
export const REVIEW_JOB_MAX_REQUEST_BYTES = 512 * 1024;
const KINDS: readonly string[] = REVIEW_KINDS;
const EXIT_KINDS: readonly string[] = REVIEW_JOB_EXIT_KINDS;

/** Shell functions shared by the scripts below. No dollar-brace sequence: these are template literals. */
/** `rd FILE` reads one line of at most 4096 bytes into `data`. */
const READ_LINE = String.raw`rd() { data=$(head -c 4097 -- "$1" 2>/dev/null) || return 1; [ "$(printf %s "$data" | wc -c)" -le 4096 ] || return 1; case $data in *"
"*) return 1;; esac; }
`;

/** `trusted DIR`: a real directory of this user, closed to group and other. */
const TRUSTED_DIR = String.raw`trusted() {
  if [ -L "$1" ] || [ ! -d "$1" ] || [ ! -O "$1" ] || [ ! -w "$1" ]; then return 1; fi
  case $(stat -c %a -- "$1" 2>/dev/null) in *[!0-7]*) return 1;; *00) return 0;; *) return 1;; esac
}
`;

/** `entry FILE` reads a ticket or queue file into `at`, `seat_of` and `who`. */
const READ_ENTRY = String.raw`entry() {
  if [ -L "$1" ] || [ ! -f "$1" ] || [ ! -O "$1" ]; then return 1; fi
  rd "$1" || return 1
  read -r at seat_of who more <<EOF
$data
EOF
  case $at in ''|0*|*[!0-9]*|?????????????*) return 1;; esac
  case $seat_of in ''|*[!0-9a-f]*) return 1;; esac
  [ -n "$who" ] && [ -z "$more" ]
}
`;

/**
 * `pid_state DIR` sets `state` to alive, dead or none (not up yet: no pid file, or a process that shows no
 * arguments). A pid is alive only when its `/proc/<pid>/cmdline` holds the job directory as an argument, so a
 * dead or reused pid never is. The job records its pid and then becomes `timeout`, and in between it shows no
 * arguments: that is `none` within the start grace, as before the pid file, and dead after it. The caller sets
 * `now`, `start` and `deadline`.
 *
 * For a dead job it then reads `reviewers`: a group that remains keeps the job alive until it is gone, or until
 * the grace after the job's deadline is over (it is still signalled then, but nothing waits for it). When its
 * leader has the recorded start time, the first look sends TERM, and a look after the grace sends KILL. A leader with another start time is a reused pid,
 * which the kernel gives out only once the recorded group is empty. A group without its leader cannot be
 * told apart, so it is waited for and not signalled.
 */
/** `end_group MARKER PGID`: TERM once, noting when in MARKER; KILL once the grace since then is over. */
const END_GROUP = `end_group() {
  if (set -C; echo "$now" > "$1") 2>/dev/null; then kill -15 "-$2" 2>/dev/null; return 0; fi
  since=$(head -c 13 -- "$1" 2>/dev/null)
  case $since in ''|0*|*[!0-9]*|?????????????*) return 0;; esac
  if [ $((now - since)) -ge ${String(REVIEWER_TERM_GRACE_SECONDS)} ]; then kill -9 "-$2" 2>/dev/null; fi
}
`;

const PID_STATE = END_GROUP + NAMES_ARGUMENT_FUNCTION + String.raw`pid_state() {
  state=none
  if [ ! -f "$1/pid" ] || [ -L "$1/pid" ]; then return 0; fi
  state=dead
  pid=$(head -c 12 -- "$1/pid" 2>/dev/null)
  case $pid in ''|0*|*[!0-9]*|???????????*) return 0;; esac
  if kill -0 "$pid" 2>/dev/null; then
    names_argument "$pid" "$1"
    case $? in
      0) state=alive; return 0;;
      2) case $start in ''|0*|*[!0-9]*|?????????????*) ;; *) if [ "$now" -lt $((start + ${String(START_GRACE_SECONDS)})) ]; then state=none; return 0; fi;; esac;;
    esac
  fi
  if [ ! -f "$1/reviewers" ] || [ -L "$1/reviewers" ]; then return 0; fi
  remains=alive
  case $deadline in ''|0*|*[!0-9]*|?????????????*) ;; *) if [ "$now" -ge $((deadline + ${String(REVIEWER_REMAINS_GRACE_SECONDS)})) ]; then remains=dead; fi;; esac
  while read -r group born; do
    case $group in ''|0*|1|*[!0-9]*|???????????*) continue;; esac
    kill -0 "-$group" 2>/dev/null || continue
    if [ -r "/proc/$group/stat" ]; then
      [ "$(sed -n '$s/.*) //p' "/proc/$group/stat" 2>/dev/null | cut -d' ' -f20)" = "$born" ] || continue
      end_group "$1/term-$group" "$group"
    fi
    state=$remains
  done < "$1/reviewers"
}
`;

/**
 * Start script. Arguments: root, request id, deadline seconds, attempt, head, kind, ticket seconds, the launcher's words
 * (split at spaces; empty for none), then the job's argv. The
 * request on stdin is read to its end BEFORE the job is backgrounded (this shell exits once it has answered
 * and an unread request would be cut). A new job moves its ticket into its directory first, so the ticket is
 * used once. Before a new job is launched the launcher has to run `true`; one that fails or hangs is left out, which
 * the empty file `no-launcher` records. The job looks at its recorded start before and after it writes its pid, and
 * a late one removes the pid and the request and ends (see `JOB_START_LIMIT_SECONDS`).
 *
 * `own` is set only once this process has made the directory itself, and the one EXIT trap removes the directory only
 * then, once, as the last act: every refusal answers first and leaves the removal to it. A signal ends the script with
 * 128 plus its number, so nothing is launched and nothing is answered after it. A signal between the `mkdir` and the
 * record of who made the directory is only noted, and ends the script right after it. Before the launch `own` is
 * emptied: from then on the directory belongs to the job. The job itself never sees
 * the two variables the launcher finds the user's service manager with. Prints `RUNNING|EXISTS <start> <deadline>`, `OTHER`, `NOTOOLS`, `NOTICKET` or `ERROR`.
 */
const START_SCRIPT = READ_LINE + TRUSTED_DIR + READ_ENTRY + String.raw`umask 077
root=$1; id=$2; secs=$3; attempt=$4; head=$5; kind=$6; tsecs=$7; launcher=$8; shift 8
dir=$root/$id
own=; got=
now=$(date +%s)
fail() { cat >/dev/null 2>&1; echo "$1"; exit 0; }
wrapper='d=$1; secs=$2; tmo=$3; shift 3
unset XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS
trap '"'"'rm -f -- "$d/request" "$d/request.tmp"'"'"' EXIT
fresh() { read -r at rest <"$d/meta" && [ "$(date +%s)" -lt $((at + ${String(JOB_START_LIMIT_SECONDS)})) ]; }
fresh || exit 1
{ echo $$ >"$d/pid.tmp" && mv "$d/pid.tmp" "$d/pid"; } || exit 1
fresh || { rm -f -- "$d/pid"; exit 1; }
exec <"$d/request" || exit 1
rm -f -- "$d/request"
exec "$tmo" -s KILL "$secs" "$@"'
tmo=
for t in /usr/bin/timeout /bin/timeout; do [ -x "$t" ] && { tmo=$t; break; }; done
[ -n "$tmo" ] || fail NOTOOLS
mkdir -p -- "$root" 2>/dev/null || fail ERROR
trusted "$root" || fail ERROR
trap 'if [ -n "$own" ]; then rm -rf -- "$dir"; fi' EXIT
trap 'got=129' HUP; trap 'got=130' INT; trap 'got=143' TERM
if mkdir -m 700 -- "$dir" 2>/dev/null; then own=yes; fi
trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM
if [ -n "$got" ]; then exit "$got"; fi
if [ -n "$own" ]; then
  mv -- "$root/slots/ticket-$id" "$dir/ticket" 2>/dev/null || fail NOTICKET
  entry "$dir/ticket" && [ "$who" = "$id" ] && [ $((now - at)) -le "$tsecs" ] || fail NOTICKET
  deadline=$((now + secs))
  if ! { printf "%s %s %s %s %s %s\n" "$now" "$deadline" "$id" "$attempt" "$head" "$kind" > "$dir/meta.tmp" && mv "$dir/meta.tmp" "$dir/meta"; }; then
    fail ERROR
  fi
  if ! { cat > "$dir/request.tmp" && mv "$dir/request.tmp" "$dir/request"; }; then
    echo ERROR; exit 0
  fi
  if [ -n "$launcher" ] && ! "$tmo" -s KILL ${String(LAUNCHER_PROBE_SECONDS)} $launcher true >/dev/null 2>&1 </dev/null; then
    launcher=; : > "$dir/no-launcher"
  fi
  own=
  trap - EXIT INT TERM HUP
  setsid $launcher sh -c "$wrapper" fleet-review-job "$dir" "$secs" "$tmo" "$@" >/dev/null 2>&1 </dev/null &
  echo "RUNNING $now $deadline"
  exit 0
fi
n=0; while [ ! -f "$dir/meta" ] && [ "$n" -lt 10 ]; do sleep 0.2; n=$((n + 1)); done
[ -d "$dir" ] && [ ! -L "$dir" ] && [ -f "$dir/meta" ] && [ ! -L "$dir/meta" ] || fail OTHER
rd "$dir/meta" || fail OTHER
read mstart mdead mid matt mhead mkind mextra <<EOF
$data
EOF
if [ -z "$mextra" ] && [ "$mid" = "$id" ] && [ "$matt" = "$attempt" ] && [ "$mhead" = "$head" ] && [ "$mkind" = "$kind" ]; then
  fail "EXISTS $mstart $mdead"
fi
fail OTHER`;

/**
 * Status script (one snapshot; it writes only to remove a leftover request file of an ended job, and signals (noting when) only the reviewer a dead job left). Arguments: root, request id. Prints `NOW <sec>`, then `LOST`,
 * `UNKNOWN`, or `META ...` followed by `EXIT ...` or `PID alive|dead|none`.
 */
const STATUS_SCRIPT = READ_LINE + PID_STATE + String.raw`root=$1; id=$2
dir=$root/$id
now=$(date +%s)
tidy() { rm -f -- "$dir/request" "$dir/request.tmp"; }
echo "NOW $now"
if [ -L "$root" ]; then echo UNKNOWN; exit 0; fi
if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then echo LOST; exit 0; fi
if [ -L "$dir" ] || [ ! -d "$dir" ] || [ -L "$dir/meta" ] || [ ! -f "$dir/meta" ]; then echo UNKNOWN; exit 0; fi
rd "$dir/meta" || { echo UNKNOWN; exit 0; }
read start deadline mid matt mhead mkind mextra <<EOF
$data
EOF
echo "META $start $deadline $mid $matt $mhead $mkind $mextra"
if [ -e "$dir/exit" ] || [ -L "$dir/exit" ]; then
  if [ -f "$dir/exit" ] && [ ! -L "$dir/exit" ] && rd "$dir/exit"; then
    read ek er ed ex <<EOF
$data
EOF
    tidy
    echo "EXIT $ek $er $ed $ex"
  else
    echo UNKNOWN
  fi
  exit 0
fi
pid_state "$dir"
case $start in ''|*[!0-9]*) ;; *) if [ "$state" = dead ] || { [ "$state" = none ] && [ "$now" -ge $((start + ${String(START_GRACE_SECONDS)})) ]; }; then tidy; fi;; esac
echo "PID $state"`;

/**
 * Reserve script. Arguments: root, request id, seat digest, total bound, seat bound, ticket seconds, queue
 * seconds, longest job seconds, start grace seconds. Prints `RESERVED` or `FULL`; every doubt is `FULL`.
 *
 * The lock `slots/lock` is held while it is not empty: it holds one directory named after its holder, so it is
 * taken by renaming a directory with that one empty directory in it over the empty lock, and released by
 * removing the inner one. A holder that is gone is removed by its own name, never the next holder. A slot is held by a live ticket, by a job that is running, and by
 * anything that cannot be read. Tickets are read before jobs, so one that is being consumed is not missed.
 *
 * The free slots then go to the waiting reviews in the order they were first refused, a new one last; a
 * review whose seat is full is passed over and keeps its place. The caller is granted only its own turn.
 *
 * A waiting review whose run does not ask at the moment (a gate runs, the run is parked) takes no slot from one
 * that does. The modification time of a queue file is the last ask of its review. A pass visits every run once, so
 * an older review that has not asked since the caller's own last ask is passed over, and keeps its place. A
 * caller without an earlier ask passes over nobody. A caller that still holds a live ticket keeps its slot.
 */
const RESERVE_SCRIPT = READ_LINE + TRUSTED_DIR + READ_ENTRY + PID_STATE + String.raw`umask 077
LC_ALL=C; export LC_ALL
root=$1; id=$2; seat=$3; max=$4; per=$5; tsecs=$6; qsecs=$7; jobsecs=$8; grace=$9
full() { echo FULL; exit 0; }
mkdir -p -- "$root" 2>/dev/null
trusted "$root" || full
slots=$root/slots
mkdir -- "$slots" 2>/dev/null
trusted "$slots" && cd -- "$slots" || full
now=$(date +%s)
case $now in ''|*[!0-9]*) full;; esac
token=$now-$$-$id
trap 'rmdir -- "lock/$token" ".$token/$token" ".$token" 2>/dev/null' EXIT
trap 'exit 1' INT TERM HUP
mkdir -- ".$token" ".$token/$token" 2>/dev/null || full
n=0
until mv -fT -- ".$token" lock 2>/dev/null; do
  for held in lock/*; do
    since=$(basename -- "$held" | cut -d- -f1)
    case $since in ''|0*|*[!0-9]*) continue;; esac
    if [ $(($(date +%s) - since)) -gt "$tsecs" ]; then rmdir -- "$held" 2>/dev/null; fi
  done
  n=$((n + 1)); [ "$n" -lt 25 ] || full
  sleep 0.2
done
now=$(date +%s)
facts=; queued=; mine=
fact() { facts="$facts$1
"; }
for f in ticket-*; do
  if [ ! -e "$f" ] && [ ! -L "$f" ]; then continue; fi
  if ! entry "$f" || [ "ticket-$who" != "$f" ]; then
    [ "$f" != "ticket-$id" ] || full
    fact "A 0 $f -"
  elif [ $((now - at)) -gt "$tsecs" ]; then rm -f -- "$f"
  elif [ "$who" != "$id" ]; then fact "A 0 $who $seat_of"
  else mine=yes; fi
done
# asked FILE sets last to the time of the last ask, or to now when it cannot be read.
asked() { last=$(stat -c %Y -- "$1" 2>/dev/null); case $last in ''|*[!0-9]*) last=$now;; esac; }
before=0
if [ -f "queue-$id" ] && [ ! -L "queue-$id" ]; then asked "queue-$id"; before=$last; fi
# Sets held to yes unless the job of directory $1 is known to have ended. Its process decides, not its exit record.
job_held() {
  held=yes
  if [ -L "$1" ] || [ ! -d "$1" ] || [ -L "$1/meta" ] || [ ! -f "$1/meta" ] || ! rd "$1/meta"; then return 0; fi
  read -r start deadline rest <<EOF
$data
EOF
  case $start in ''|0*|*[!0-9]*|?????????????*) return 0;; esac
  case $deadline in ''|0*|*[!0-9]*|?????????????*) return 0;; esac
  pid_state "$1"
  if [ "$state" = none ] && [ "$now" -lt $((start + grace)) ]; then return 0; fi
  if [ "$state" != alive ]; then held=no; fi
}
# Every job is killed at its deadline, so a directory two minutes older than that cannot hold a slot.
jobs=$(find "$root" -mindepth 1 -maxdepth 1 -name 'review-*' -mmin -$((jobsecs / 60 + 2)) 2>/dev/null) || full
while IFS= read -r dir; do
  [ -n "$dir" ] || continue
  job_held "$dir"
  [ "$held" = yes ] || continue
  if entry "$dir/ticket" && [ "$root/$who" = "$dir" ]; then fact "A 0 $who $seat_of"; else fact "A 0 $(basename -- "$dir" | tr -c 'A-Za-z0-9\n-' _) -"; fi
done <<EOF
$jobs
EOF
for f in queue-*; do
  if [ ! -e "$f" ] && [ ! -L "$f" ]; then continue; fi
  if ! entry "$f" || [ "queue-$who" != "$f" ]; then fact "A 0 $f -"
  elif [ $((now - at)) -gt "$qsecs" ] || [ -d "$root/$who" ]; then rm -f -- "$f"
  elif asked "$f"; [ "$who" = "$id" ] || [ "$last" -ge "$before" ]; then
    fact "B $at $who $seat_of"
    if [ "$who" = "$id" ]; then queued=yes; fi
  fi
done
[ -n "$queued" ] || fact "C $now $id $seat"
turn=$(printf %s "$facts" | sort -k1,1 -k2,2n -k3,3 | awk -v id="$id" -v max="$max" -v per="$per" '
  $1 == "A" { if (!($3 in seen)) { seen[$3] = 1; used++; of[$4]++ } next }
  used < max && of[$4] < per { used++; of[$4]++; if ($3 == id) print "yes" }')
if [ -n "$mine" ]; then turn=yes; fi
[ -d "lock/$token" ] || full
note() { printf '%s %s %s\n' "$now" "$seat" "$id" > ".$1" && mv -f -- ".$1" "$1"; }
if [ "$turn" = yes ]; then
  note "ticket-$id" 2>/dev/null || full
  if [ -n "$queued" ]; then rm -f -- "queue-$id"; fi
  echo RESERVED
  exit 0
fi
if [ -z "$queued" ] && [ ! -e "queue-$id" ] && [ ! -L "queue-$id" ]; then note "queue-$id" 2>/dev/null
elif [ -f "queue-$id" ] && [ ! -L "queue-$id" ]; then touch -c -- "queue-$id" 2>/dev/null; fi
full`;

export function formatReviewJobExit(exit: ReviewJobExit): string {
  return `${exit.kind} ${exit.reason ?? '-'} ${exit.detail ?? '-'}\n`;
}

const REASONS_OF_KIND: Readonly<Record<ReviewJobExitKind, readonly string[]>> = {
  receipt: [],
  'no-receipt': REVIEW_NO_RECEIPT_REASONS,
  refused: REVIEW_REQUEST_REFUSALS,
  error: REVIEW_JOB_EXIT_ERROR_REASONS,
};

export function parseReviewJobExitFields(kind: string, reason: string, detail: string): ReviewJobExit | null {
  if (!EXIT_KINDS.includes(kind)) {
    return null;
  }
  const exitKind = kind as ReviewJobExitKind;
  const allowed = REASONS_OF_KIND[exitKind];
  if (allowed.length === 0 ? reason !== '-' : !allowed.includes(reason)) {
    return null;
  }
  if (detail !== '-' && (exitKind === 'receipt' || !REVIEW_JOB_EXIT_DETAIL_PATTERN.test(detail))) {
    return null;
  }
  return {
    kind: exitKind,
    reason: reason === '-' ? null : (reason as ReviewJobExitReason),
    detail: detail === '-' ? null : detail,
  };
}

export interface DetachedReviewJobAdapterOptions {
  readonly root: string;
  readonly cliArgv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  /** Gives a job a process scope of its own, as words without spaces or shell patterns; absent, none. */
  readonly launcherArgv?: readonly string[];
}

const LAUNCHER_WORD_PATTERN = /^[A-Za-z0-9/._=:@%+,-]+$/;

/** The launcher as the start script splits it; null when a word would not survive the split. */
function launcherWords(launcherArgv: readonly string[] | undefined): string | null {
  const words = launcherArgv ?? [];
  return words.every((word) => LAUNCHER_WORD_PATTERN.test(word)) ? words.join(' ') : null;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function safeAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' && value.startsWith('/') && value.length > 1 && value.length <= 4096 &&
    !value.endsWith('/') && !hasControlCharacter(value) && !value.split('/').includes('..') && !value.includes('//')
  );
}

function validCliArgv(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.length >= 1 && value.length <= 16 &&
    safeAbsolutePath(value[0]) &&
    value.every((part) => typeof part === 'string' && part.length > 0 && part.length <= 4096 && !hasControlCharacter(part))
  );
}

interface CheckedJob {
  readonly job: ReviewJob;
  readonly input: string;
}

function checkedJob(raw: unknown): CheckedJob | ReviewJobRefusal {
  const record = snapshotPlainDataRecord(raw);
  const request = snapshotPlainDataRecord(record?.request);
  if (record === null || request === null) {
    return 'invalid-job';
  }
  const { requestId, attemptId, candidateHeadSha, kind, deadlineSeconds } = record;
  if (
    typeof requestId !== 'string' || !REVIEW_JOB_REQUEST_ID_PATTERN.test(requestId) ||
    typeof attemptId !== 'string' || !ATTEMPT_ID_PATTERN.test(attemptId) ||
    typeof candidateHeadSha !== 'string' || !HEAD_PATTERN.test(candidateHeadSha) ||
    typeof kind !== 'string' || !KINDS.includes(kind) ||
    typeof deadlineSeconds !== 'number' || !Number.isInteger(deadlineSeconds) ||
    request.requestId !== requestId || request.attemptId !== attemptId ||
    request.candidateHeadSha !== candidateHeadSha || request.kind !== kind
  ) {
    return 'invalid-job';
  }
  if (deadlineSeconds < REVIEW_JOB_DEADLINE_MIN_SECONDS || deadlineSeconds > REVIEW_JOB_DEADLINE_MAX_SECONDS) {
    return 'deadline-out-of-range';
  }
  const input = JSON.stringify(record.request);
  if (typeof input !== 'string' || Buffer.byteLength(input, 'utf8') > REVIEW_JOB_MAX_REQUEST_BYTES) {
    return 'invalid-job';
  }
  return { job: record as unknown as ReviewJob, input };
}

function parseStartLine(stdout: string): ReviewJobStartResult {
  const refused = (reason: ReviewJobRefusal): ReviewJobStartResult => ({ outcome: 'refused', reason });
  const parts = stdout.trim().split(' ');
  const [word, start, deadline] = parts;
  if (word === 'OTHER' && parts.length === 1) return refused('job-dir-exists-other-head');
  if (word === 'NOTOOLS' && parts.length === 1) return refused('no-trusted-timeout');
  if (word === 'NOTICKET' && parts.length === 1) return refused('no-reservation');
  if ((word === 'RUNNING' || word === 'EXISTS') && parts.length === 3 && SECONDS_PATTERN.test(start ?? '') && SECONDS_PATTERN.test(deadline ?? '')) {
    const startedAtSec = Number(start);
    const deadlineSec = Number(deadline);
    return word === 'RUNNING' ? { outcome: 'started', startedAtSec, deadlineSec } : { outcome: 'already-running', startedAtSec, deadlineSec };
  }
  return refused('job-dir-unwritable');
}

interface ParsedMeta {
  readonly startedAtSec: number;
  readonly deadlineSec: number;
}

function parseMeta(line: string | undefined, requestId: string): ParsedMeta | null {
  const parts = (line ?? '').split(' ');
  if (parts.length !== 8 || parts[0] !== 'META' || parts[7] !== '') {
    return null;
  }
  const [, start, deadline, id, attempt, head, kind] = parts;
  if (
    !SECONDS_PATTERN.test(start ?? '') || !SECONDS_PATTERN.test(deadline ?? '') || id !== requestId ||
    !ATTEMPT_ID_PATTERN.test(attempt ?? '') || !HEAD_PATTERN.test(head ?? '') || !KINDS.includes(kind ?? '')
  ) {
    return null;
  }
  const startedAtSec = Number(start);
  const deadlineSec = Number(deadline);
  const span = deadlineSec - startedAtSec;
  return span >= REVIEW_JOB_DEADLINE_MIN_SECONDS && span <= REVIEW_JOB_DEADLINE_MAX_SECONDS ? { startedAtSec, deadlineSec } : null;
}

function stateWithoutExit(meta: ParsedMeta, pid: string, now: number): ReviewJobStatusResult {
  const base = { startedAtSec: meta.startedAtSec, deadlineSec: meta.deadlineSec };
  const starting = pid === 'none' && now < meta.startedAtSec + START_GRACE_SECONDS;
  // A live process past the deadline is about to be killed: until it is gone the review has not ended.
  if (pid === 'alive' || (now < meta.deadlineSec && starting)) {
    return { state: 'running', ...base };
  }
  return { state: now >= meta.deadlineSec ? 'timeout' : 'died', ...base };
}

function parseStatus(stdout: string, requestId: string): ReviewJobStatusResult {
  const unknown: ReviewJobStatusResult = { state: 'unknown' };
  const lines = stdout.split('\n');
  if (lines.pop() !== '') return unknown;
  const nowMatch = /^NOW (\d{1,12})$/.exec(lines[0] ?? '');
  if (nowMatch === null) return unknown;
  const now = Number(nowMatch[1]);
  if (lines.length === 2 && lines[1] === 'LOST') return { state: 'lost' };
  const meta = lines.length === 3 ? parseMeta(lines[1], requestId) : null;
  if (meta === null) return unknown;
  const last = (lines[2] ?? '').split(' ');
  if (last.length === 5 && last[0] === 'EXIT' && last[4] === '') {
    const exit = parseReviewJobExitFields(last[1] ?? '', last[2] ?? '', last[3] ?? '');
    return exit === null ? unknown : { state: 'finished', ...meta, exit };
  }
  if (last.length === 2 && last[0] === 'PID' && ['alive', 'dead', 'none'].includes(last[1] ?? '')) {
    return stateWithoutExit(meta, last[1] as string, now);
  }
  return unknown;
}

export class DetachedReviewJobAdapter implements ReviewJobPort {
  constructor(
    private readonly executor: CommandExecutorPort,
    private readonly options: DetachedReviewJobAdapterOptions,
  ) {}

  private dirOf(requestId: unknown): string | null {
    if (typeof requestId !== 'string' || !REVIEW_JOB_REQUEST_ID_PATTERN.test(requestId)) return null;
    return safeAbsolutePath(this.options.root) ? `${this.options.root}/${requestId}` : null;
  }

  async reserve(request: ReviewJobReserveRequest): Promise<ReviewJobReserveResult> {
    try {
      const { seatKey, requestId } = snapshotPlainDataRecord(request) ?? {};
      if (this.dirOf(requestId) === null || typeof seatKey !== 'string' || seatKey === '') return { outcome: 'full' };
      const result = await this.executor.run(
        [
          'sh', '-c', RESERVE_SCRIPT, 'fleet-review-job-reserve', this.options.root, requestId as string,
          createHash('sha256').update(seatKey).digest('hex').slice(0, 16),
          ...[
            DETACHED_REVIEW_MAX_TOTAL,
            DETACHED_REVIEW_MAX_PER_SEAT,
            DETACHED_REVIEW_TICKET_SECONDS,
            DETACHED_REVIEW_QUEUE_MAX_AGE_SECONDS,
            REVIEW_JOB_DEADLINE_MAX_SECONDS,
            START_GRACE_SECONDS,
          ].map(String),
        ],
        {
          timeoutMs: this.options.timeoutMs ?? 30_000,
          maxBufferBytes: 4096,
          ...(this.options.env === undefined ? {} : { env: this.options.env }),
        },
      );
      const granted = result.exitCode === 0 && result.signal === null && result.error === undefined && result.stdout === 'RESERVED\n';
      return { outcome: granted ? 'reserved' : 'full' };
    } catch {
      return { outcome: 'full' };
    }
  }

  async start(job: ReviewJob): Promise<ReviewJobStartResult> {
    try {
      const checked = checkedJob(job);
      if (typeof checked === 'string') return { outcome: 'refused', reason: checked };
      const dir = this.dirOf(checked.job.requestId);
      const launcher = launcherWords(this.options.launcherArgv);
      if (dir === null || launcher === null || !validCliArgv(this.options.cliArgv)) return { outcome: 'refused', reason: 'invalid-job' };
      const { requestId, attemptId, candidateHeadSha, kind, deadlineSeconds } = checked.job;
      const result = await this.executor.run(
        [
          'sh', '-c', START_SCRIPT, 'fleet-review-job-start', this.options.root, requestId, String(deadlineSeconds),
          attemptId, candidateHeadSha, kind, String(DETACHED_REVIEW_TICKET_SECONDS), launcher, ...this.options.cliArgv,
          'conductor', 'review-job', 'run', '--job', dir, '--request-id', requestId, '--attempt', attemptId,
          '--head', candidateHeadSha, '--kind', kind,
          '--digest', createHash('sha256').update(checked.input).digest('hex'),
        ],
        {
          input: checked.input,
          timeoutMs: this.options.timeoutMs ?? 30_000,
          maxBufferBytes: 4096,
          ...(this.options.env === undefined ? {} : { env: this.options.env }),
        },
      );
      if (result.exitCode !== 0 || result.signal !== null || result.error !== undefined) {
        return { outcome: 'refused', reason: 'job-dir-unwritable' };
      }
      const answer = parseStartLine(result.stdout);
      if (answer.outcome === 'already-running') await this.status({ requestId });
      return answer;
    } catch {
      return { outcome: 'refused', reason: 'job-dir-unwritable' };
    }
  }

  async status(request: ReviewJobStatusRequest): Promise<ReviewJobStatusResult> {
    try {
      const requestId: unknown = Object.getOwnPropertyDescriptor(request, 'requestId')?.value;
      const dir = this.dirOf(requestId);
      if (dir === null || typeof requestId !== 'string') return { state: 'unknown' };
      const result = await this.executor.run(
        ['sh', '-c', STATUS_SCRIPT, 'fleet-review-job-status', this.options.root, requestId],
        {
          timeoutMs: this.options.timeoutMs ?? 30_000,
          maxBufferBytes: 4096,
          ...(this.options.env === undefined ? {} : { env: this.options.env }),
        },
      );
      if (result.exitCode !== 0 || result.signal !== null || result.error !== undefined) return { state: 'unknown' };
      return parseStatus(result.stdout, requestId);
    } catch {
      return { state: 'unknown' };
    }
  }
}
