import { snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';

/**
 * Gate sequence: one host-side supervisor runs an ordered list of gate commands, each as its own detached job.
 *
 * The supervisor lives in a directory named `<keyHash>-c900` under the gate job state root. Each command keeps the
 * job directory the per-command path uses (`<keyHash>-c<i>`: `meta`, `pid`, `exit` written by rename with the MAC,
 * `stdout`, `stderr`, `timed-out`), so each command has its own recorded result, log, limit and slot use. The
 * supervisor's own end marker is a file named `ended`, never `exit`.
 *
 * The supervisor advances only on its own wait status of the command's wrapper: status 0 continues, any non-zero
 * status ends the sequence. It reads no stderr and no `exit` file, so a forged or pre-created `exit` cannot advance
 * it, and it interprets no status (the conductor classifies exit 75). The supervisor's `meta` keeps the three fields
 * every job directory has (`<start> <deadline> <runid>`), so every listing reads it; the count and the worktree are in a
 * separate `plan` file (`<n> <worktree>`, the worktree last so a path with spaces reads whole).
 *
 * Keys: one per command, on the start script's STDIN only. The start script reads them all, checks them, and hands
 * them to the supervisor's pipe with the `printf` builtin. The supervisor reads all of them at once, before any command starts,
 * and closes its stdin and every descriptor above 2 (the supervisor is also started without the feeder's descriptor),
 * so no descriptor that carries a key outlives the start. The keys then live in the supervisor's own non-exported
 * variables, memory a descendant cannot read while the ptrace scope is 1 or more (every job checks it), and each is
 * unset as soon as its command has been started; the wrapper closes descriptors above 2 as well. No heredoc, temp
 * file, argv or trace; core dumps are off. The per-command MAC is HMAC-SHA256(key, ref|code|ended), verified by the
 * conductor.
 *
 * The start refuses with one typed word and starts nothing; there is no probe mode. Stopping a live sequence is not
 * part of this file's start path yet.
 */

/**
 * The shell functions every script that reads a job directory or a marker goes through: one opens a job directory,
 * one reads a marker, and two test for a marker's presence. Shared by every script that reads job state.
 */
export const JOB_READ_FUNCTIONS = String.raw`# One function opens a job directory and one reads a marker; every read below goes through them, so no read can
# forget the checks: a job directory is a real directory (never a link) under an own name pattern, and a marker is a
# real file (never a link, never a FIFO or device) of at most 4096 bytes.
job_ok() { printf %s "$1" | grep -Eq '^[0-9a-f]{24}-(c[0-9]{1,6}|install)$' && [ -d "$root/$1" ] && [ ! -L "$root/$1" ]; }
# rjob_ok NAME: job_ok for the scripts that read a job as an ordinary job: a directory that holds anything called plan
# (a file, a link or a FIFO) belongs to a sequence and is never read this way; only the supervisor's own name is exempt.
rjob_ok() { job_ok "$1" || return 1; case $1 in *-c900) return 0;; esac; [ ! -e "$root/$1/plan" ] && [ ! -L "$root/$1/plan" ]; }
marker() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  _ms=$(wc -c < "$1" 2>/dev/null) || return 1
  [ "$_ms" -le 4096 ] 2>/dev/null || return 1
  _mc=$(cat "$1" 2>/dev/null) || return 1
  # Exactly one line with exactly one newline at its end: the substitution above strips trailing newlines, so the
  # byte count of the file is compared with the content and one newline.
  [ "$(printf '%s\n' "$_mc" | wc -c)" = "$_ms" ] && [ "$(printf %s "$_mc" | wc -l)" -eq 0 ] || return 1
  printf '%s\n' "$_mc"
}
# start_ok START NOW: a stored start time is a number that is not in the future (2 s of clock difference allowed). A
# start in the future never counts as running and never as a grace.
start_ok() { case $1$2 in ''|*[!0-9]*) return 1;; esac; [ "$1" -le $(($2 + 2)) ]; }
# in_grace START NOW: the 10 s after a start that is not in the future.
in_grace() { start_ok "$1" "$2" && [ "$2" -lt $(($1 + 10)) ]; }
# seq_state DIR: the one function that decides what a supervisor directory says. It reads the meta, the plan, the pid
# and the ended marker through marker, each against its whole grammar (the meta: <start> <deadline> <run id> with the
# deadline after the start; the plan: <n> <head> <run id> <worktree> with the run id of the meta; the pid: digits; ended:
# the word, a time and one or two counts), and sets SS to bad (any violation), ended, live, grace or notrun, with
# SS_START, SS_DEAD, SS_N, SS_HEAD and SS_WT. Every caller maps bad to its fail-closed answer.
seq_state() {
  _qd=$1; SS=bad; SS_START=; SS_DEAD=; SS_N=; SS_HEAD=; SS_WT=
  for _qf in meta plan pid ended stop; do odd "$_qd/$_qf" && return 0; done
  _qm=$(marker "$_qd/meta") || return 0
  set -f; set -- $_qm; set +f
  [ "$#" -eq 3 ] || return 0
  printf %s "$1" | grep -Eq '^[0-9]{1,12}$' || return 0
  printf %s "$2" | grep -Eq '^[0-9]{1,12}$' || return 0
  printf %s "$3" | grep -Eq '^[0-9a-f]{64}$' || return 0
  [ "$2" -gt "$1" ] || return 0
  _qs=$1; _qe=$2; _qr=$3
  plan_read "$_qd/plan" || return 0
  [ "$PR" = "$_qr" ] || return 0
  _qp=
  if has "$_qd/pid"; then
    _qp=$(marker "$_qd/pid") || return 0
    printf %s "$_qp" | grep -Eq '^[0-9]{1,10}$' || return 0
  fi
  if has "$_qd/ended"; then
    _qx=$(marker "$_qd/ended") || return 0
    printf %s "$_qx" | grep -Eq '^(done|stopped|failed|head-moved|refused) [0-9]{1,12} [0-9]{1,3}( [0-9]{1,3})?$' || return 0
  fi
  SS_START=$_qs; SS_DEAD=$_qe; SS_N=$PN; SS_HEAD=$PH; SS_WT=$PW
  if has "$_qd/ended"; then SS=ended; return 0; fi
  if any "$_qd/stop"; then SS=notrun; return 0; fi
  _qn=$(date +%s); SS=notrun
  if start_ok "$_qs" "$_qn" && [ -n "$_qp" ] && kill -0 "$_qp" 2>/dev/null && holds "$_qp" "$_qd" fleet-gate-seq; then SS=live
  elif [ -z "$_qp" ] && in_grace "$_qs" "$_qn"; then SS=grace; fi
}
odd() { [ -L "$1" ] || { [ -e "$1" ] && [ ! -f "$1" ]; }; }
has() { [ -f "$1" ] && [ ! -L "$1" ]; }
# marker_is FILE TEXT: the file is a real file whose bytes are exactly TEXT and one newline (no substitution, so no
# trailing newline is lost).
marker_is() { has "$1" || return 1; _mw=$(printf '%s\n' "$2" | wc -c); _mz=$(wc -c < "$1" 2>/dev/null) || return 1; [ "$_mw" = "$_mz" ] || return 1; printf '%s\n' "$2" | cmp -s - "$1"; }
any() { [ -e "$1" ] || [ -L "$1" ]; }
# holds PID DIR ROLE: the process is one of ours started with exactly this shape: argv[3] is the role name (fleet-gate-job or
# fleet-gate-seq) and argv[4] is the directory (the shell, -c, the script text, the role name, the directory, ...). The
# command line is split at its NUL bytes; a text that merely mentions the directory never matches.
holds() {
  [ -r "/proc/$1/cmdline" ] || return 1
  _hx=$(tr '\n\000' '\002\001' < "/proc/$1/cmdline" | cut -d "$(printf '\001')" -f4,5)
  [ "$_hx" = "$(printf '%s\001%s' "$3" "$2")" ]
}
# plan_read FILE: the whole shape of a plan, one line "<n> <head> <runid> <worktree>" (n 1 to 20, hex head, a run id,
# a worktree); sets PN, PH, PR and PW. Anything else, including a count alone, is refused.
plan_read() {
  _pp=$(marker "$1") || return 1
  [ -n "$_pp" ] && [ "$(printf %s "$_pp" | wc -l)" -eq 0 ] || return 1
  set -f; set -- $_pp; set +f
  [ "$#" -ge 4 ] || return 1
  case $1 in ''|*[!0-9]*) return 1;; esac
  [ "$1" -ge 1 ] && [ "$1" -le 20 ] || return 1
  printf %s "$2" | grep -Eq '^[0-9a-f]{40}$' || return 1
  printf %s "$3" | grep -Eq '^[0-9a-f]{64}$' || return 1
  case $4 in /*) ;; *) return 1;; esac
  PN=$1; PH=$2; PR=$3; PW=$(printf %s "$_pp" | cut -d' ' -f4-)
}
`;

/**
 * Every name the sequence scripts assign. Each script starts by unsetting all of them and switching the shell's
 * export-all option off. A test collects the assigned names from the script texts and compares them with this list.
 */
export const CLEANED_NAMES: readonly string[] = [
  'CMDPID',
  'KILLED',
  'LEFT',
  'METAFAIL',
  'MISMATCH',
  'PH',
  'PN',
  'PR',
  'PW',
  'SS',
  'SS_DEAD',
  'SS_HEAD',
  'SS_N',
  'SS_START',
  'SS_WT',
  'SUM',
  'TOTLEFT',
  'WT',
  '_argc',
  '_c',
  '_cnt',
  '_d',
  '_dir',
  '_dl',
  '_h',
  '_hh',
  '_hx',
  '_i',
  '_id',
  '_k',
  '_key',
  '_ks',
  '_ld',
  '_lp',
  '_m',
  '_mc',
  '_ms',
  '_mw',
  '_mz',
  '_n',
  '_now',
  '_p',
  '_pn',
  '_pp',
  '_qd',
  '_qe',
  '_qf',
  '_qm',
  '_qn',
  '_qp',
  '_qr',
  '_qs',
  '_qx',
  '_r',
  '_ref',
  '_rest',
  '_run',
  '_s',
  '_sd',
  '_secs',
  '_sp',
  '_st',
  '_sup',
  '_v',
  'age',
  'ans',
  'argc',
  'base',
  'bs',
  'capped',
  'code',
  'count',
  'cur',
  'd',
  'deadline',
  'dir',
  'dirs',
  'dl',
  'dm',
  'dry',
  'ended',
  'enforce',
  'ex',
  'fallback',
  'git',
  'hasexit',
  'hash',
  'head',
  'i',
  'id',
  'idx',
  'j',
  'k',
  'keep',
  'keepit',
  'key',
  'kk',
  'live',
  'lm',
  'm',
  'mac',
  'max',
  'mcount',
  'mdead',
  'mf',
  'mm',
  'mode',
  'mrun',
  'mstart',
  'myhash',
  'n',
  'noexit',
  'now',
  'o',
  'oh',
  'oid',
  'owt',
  'p',
  'pf',
  'pfile',
  'pid',
  'pl',
  'prefix',
  'ps',
  'py',
  'py3',
  'rc',
  'ref',
  'refused',
  'rf',
  'rmd',
  'rmnoexit',
  'root',
  'run',
  'runid',
  'sdead',
  'sdir',
  'secs',
  'seq',
  'sh',
  'si',
  'sn',
  'sp',
  'sstart',
  'st',
  'start',
  'state',
  'sup',
  'sword',
  't',
  'tail',
  'tmo',
  'want',
  'wl',
  'worktree',
  'wrapper',
  'xx',
  'young',
];

/** The unset line of every script: all names above, then the numbered key names. */
export const CLEAN_VARIABLES =
  `unset ${CLEANED_NAMES.join(' ')}\nset +a\n` +
  String.raw`_v=0; while [ "$_v" -lt 21 ]; do eval "unset k$_v"; _v=$((_v + 1)); done; unset _v
`;

/** The reserved job role of the supervisor; the existing job-reference patterns match it. */
export const SEQUENCE_SUPERVISOR_ROLE = 'c900';

/** The directories the trusted tools are looked up in; the only ones a conductor installation uses. */
export const SEQUENCE_TRUSTED_TOOL_DIRS: readonly string[] = ['/usr/bin', '/bin'];

/** The most commands one sequence carries. */
export const SEQUENCE_MAX_COMMANDS = 20;

/** The longest limit of one command, in seconds. */
export const SEQUENCE_MAX_LIMIT_SECONDS = 7200;

/** Slack added to the supervisor's deadline over the sum of the command limits. */
export const SEQUENCE_DEADLINE_SLACK_SECONDS = 60;

/**
 * The per-command wrapper of a sequence. Same contract as the detached job wrapper, with exit statuses the
 * supervisor can wait on: the command's own status, 126 when it cannot run, and 70 when the `exit` file cannot be
 * installed. Arguments: job directory, limit seconds, deadline, job ref, ptrace-scope file, the MAC script, python3,
 * timeout, then the command.
 */
export const SEQUENCE_WRAPPER_SCRIPT = String.raw`${CLEAN_VARIABLES}d=$1; secs=$2; dl=$3; id=$4; pf=$5; py=$6; py3=$7; tmo=$8; shift 8
exec 3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&-
read key
exec </dev/null
ulimit -c 0
fin() { echo "$1 $(date +%s) $2" >"$d/exit.tmp" && mv "$d/exit.tmp" "$d/exit"; }
if ! { echo $$ >"$d/pid.tmp" && mv "$d/pid.tmp" "$d/pid"; }; then fin 126 ""; exit 126; fi
ps=0; if [ -r "$pf" ]; then read ps < "$pf"; fi
case $ps in 1|2|3) ;; *) fin 126 ""; exit 126;; esac
"$tmo" -s KILL "$secs" "$@" >"$d/stdout" 2>"$d/stderr" </dev/null; rc=$?
ended=$(date +%s)
if [ "$rc" -eq 137 ] && [ "$ended" -ge "$dl" ]; then : > "$d/timed-out"; fi
mac=$(printf "%s\n%s" "$key" "$id|$rc|$ended" | "$py3" -I -c "$py")
if ! { echo "$rc $ended $mac" >"$d/exit.tmp" && mv "$d/exit.tmp" "$d/exit"; }; then exit 70; fi
exit "$rc"`;

/**
 * The supervisor. Arguments: its directory, state root, its ref, run id, expected HEAD, n, ptrace-scope file, timeout,
 * python3, git, the wrapper text, then n times (ref, limit seconds, argument count, arguments) and last the worktree.
 * The n keys arrive on stdin, one per line. The supervisor reads all of them at once, before any command starts,
 * and closes its stdin and every other descriptor above 2, so no descriptor that carries a key outlives the start;
 * the keys then live only in the supervisor's own non-exported variables (memory a descendant cannot read while
 * the ptrace scope is 1 or more) and each is unset as soon as its command has been started.
 */
export const SEQUENCE_SUPERVISOR_SCRIPT = String.raw`${CLEAN_VARIABLES}sdir=$1; root=$2; seq=$3; runid=$4; head=$5; n=$6; pfile=$7; tmo=$8; py3=$9
shift 9; git=$1; wrapper=$2; shift 2
exec 3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&-
ulimit -c 0
${JOB_READ_FUNCTIONS}py='import sys,hmac,hashlib;k,m=sys.stdin.read().split("\n",1);print(hmac.new(k.encode(),m.encode(),hashlib.sha256).hexdigest())'
if ! { echo $$ >"$sdir/pid.tmp" && mv "$sdir/pid.tmp" "$sdir/pid"; }; then exit 1; fi
end() { printf '%s %s %s\n' "$1" "$(date +%s)" "$2" >"$sdir/ended.tmp" && mv "$sdir/ended.tmp" "$sdir/ended"; }
i=0
while [ "$i" -lt "$n" ]; do
  read k || { end refused 0; exit 0; }
  eval "k$i=\$k"
  i=$((i + 1))
done
unset k
exec </dev/null
lastarg() { _n=$1; shift; _i=0
  while [ "$_i" -lt "$_n" ]; do _c=$3; shift 3; while [ "$_c" -gt 0 ]; do shift; _c=$((_c - 1)); done; _i=$((_i + 1)); done
  WT=$1; }
METAFAIL=0; CMDPID=
# launch REF SECS KEY ARGC then the remaining arguments of this and every later command: the first ARGC are this
# command's own. They are rotated to the end and the rest is shifted away, so exactly the command's own ARGC
# arguments remain (whatever the later commands' counts are).
launch() { _ref=$1; _secs=$2; _key=$3; _argc=$4; shift 4
  _cnt=$#; _k=0
  while [ "$_k" -lt "$_argc" ]; do set -- "$@" "$1"; shift; _k=$((_k + 1)); done
  shift $((_cnt - _argc))
  _s=$(date +%s); _dl=$((_s + _secs)); _dir=$root/$_ref
  if ! { printf '%s %s %s\n' "$_s" "$_dl" "$runid" >"$_dir/meta.tmp" && mv "$_dir/meta.tmp" "$_dir/meta"; }; then METAFAIL=1; return 1; fi
  printf '%s\n' "$_key" | setsid sh -c "$wrapper" fleet-gate-job "$_dir" "$_secs" "$_dl" "$_ref" "$pfile" "$py" "$py3" "$tmo" "$@" 3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&- &
  CMDPID=$!
  return 0
}
lastarg "$n" "$@"
worktree=$WT
i=0
while [ "$i" -lt "$n" ]; do
  ref=$1; secs=$2; argc=$3; shift 3
  if any "$sdir/stop"; then end stopped "$i"; exit 0; fi
  cur=$("$git" -C "$worktree" rev-parse HEAD 2>/dev/null)
  if [ "$cur" != "$head" ]; then end head-moved "$i"; exit 0; fi
  if ! mkdir -m 700 -- "$root/$ref" 2>/dev/null; then end refused "$i"; exit 0; fi
  eval "key=\$k$i"
  if ! launch "$ref" "$secs" "$key" "$argc" "$@"; then unset key _key; end refused "$i"; exit 0; fi
  unset key _key
  eval "unset k$i"
  wait "$CMDPID"; st=$?
  if [ "$st" -ne 0 ]; then end failed "$i $st"; exit 0; fi
  shift "$argc"
  i=$((i + 1))
done
end done "$n"
exit 0`;

/**
 * Shell functions shared by the start script (previous-run stop) and the stop script. A pid is signalled only after
 * its `/proc/<pid>/cmdline` has been verified to hold the job's own directory as an argument; the pid is read once
 * and that value is used for the check and the signal. A job that has already finished (an `exit` or `ended` file)
 * is not stopped and never counted as a mismatch. A running job is killed through its whole session, found by
 * scanning /proc (no helper program is needed), so the command, `timeout` and their children die with it.
 * Counters: KILLED (sessions signalled), MISMATCH (a live pid that does not hold the directory), LEFT (a job that
 * still runs, or has no pid yet, after the bounded re-scans).
 */
const SEQUENCE_STOP_FUNCTIONS = String.raw`MISMATCH=0; KILLED=0; LEFT=0; TOTLEFT=0
cmdline_holds() { case $2 in *-c900) _r=fleet-gate-seq;; *) _r=fleet-gate-job;; esac; holds "$1" "$2" "$_r"; }
live_dir() { _ld=$1
  has "$_ld/pid" || return 1
  _lp=$(marker "$_ld/pid") || return 1
  case $_lp in ''|0*|*[!0-9]*) return 1;; esac
  kill -0 "$_lp" 2>/dev/null || return 1
  cmdline_holds "$_lp" "$_ld"
}
kill_session() { _ks=$1
  for _p in /proc/[0-9]*; do
    _pn=$(basename "$_p")
    _st=$(cat "$_p/stat" 2>/dev/null) || continue
    _rest=$(printf %s "$_st" | sed 's/^.*) //')
    set -- $_rest
    if [ "$4" = "$_ks" ]; then kill -s KILL "$_pn" 2>/dev/null; fi
  done
}
finished_dir() { has "$1/exit" || has "$1/ended" || has "$1/timed-out"; }
stop_dir() { _sd=$1
  has "$_sd/pid" || return 0
  finished_dir "$_sd" && return 0
  _sp=$(marker "$_sd/pid") || return 0
  case $_sp in ''|0*|*[!0-9]*) return 0;; esac
  kill -0 "$_sp" 2>/dev/null || return 0
  if ! cmdline_holds "$_sp" "$_sd"; then MISMATCH=1; return 0; fi
  kill_session "$_sp"
  kill -s KILL "$_sp" 2>/dev/null
  KILLED=$((KILLED + 1))
}
stop_pass() { _h=$1; _sup=$root/$_h-c900
  if job_ok "$_h-c900"; then
    # The marker is created only when nothing is there (never through a symlink, never opening a FIFO).
    if ! any "$_sup/stop"; then : > "$_sup/stop" 2>/dev/null; fi
    stop_dir "$_sup"
  fi
  for _d in "$root"/"$_h"-*; do
    _id=$(basename -- "$_d")
    job_ok "$_id" || continue
    [ "$_d" = "$_sup" ] && continue
    stop_dir "$_d"
  done
}
count_left() { _h=$1; LEFT=0; _now=$(date +%s)
  for _d in "$root"/"$_h"-*; do
    _id=$(basename -- "$_d")
    job_ok "$_id" || continue
    finished_dir "$_d" && continue
    if any "$_d/pid"; then
      # A pid file that is not a regular file names nothing that can be stopped; it is not counted.
      if live_dir "$_d"; then LEFT=$((LEFT + 1)); fi
    else
      _m=$(stat -c %Y -- "$_d" 2>/dev/null); case $_m in ''|*[!0-9]*) _m=0;; esac
      if [ $((_now - _m)) -lt 5 ]; then LEFT=$((LEFT + 1)); fi
    fi
  done
}
stop_hash() { _hh=$1; _i=0
  while [ "$_i" -lt 8 ]; do
    stop_pass "$_hh"
    count_left "$_hh"
    [ "$LEFT" -eq 0 ] && return 0
    sleep 0.25
    _i=$((_i + 1))
  done
  TOTLEFT=$((TOTLEFT + LEFT))
}
`;

/** The stop script: state root (empty: default), then the 24-hex key hash. Prints `STOP <killed> <mismatch> <left>`. */
export const SEQUENCE_STOP_SCRIPT = CLEAN_VARIABLES + JOB_READ_FUNCTIONS + SEQUENCE_STOP_FUNCTIONS + String.raw`root=$1; hash=$2
if [ -z "$root" ]; then
  if [ -n "$XDG_STATE_HOME" ]; then base=$XDG_STATE_HOME; else base=$HOME/.local/state; fi
  root=$base/fleet-v2/gate-jobs
fi
[ -d "$root" ] && [ ! -L "$root" ] || { echo "STOP 0 0 0"; exit 0; }
stop_hash "$hash"
echo "STOP $KILLED $MISMATCH $TOTLEFT"`;

/**
 * The start script. Arguments: state root (empty: default), supervisor ref, run id, expected HEAD, n, ptrace-scope
 * file, the trusted tool directories (space separated), the supervisor text, the wrapper text, then n times (ref,
 * limit seconds, argument count, arguments) and last the worktree. The n keys arrive on stdin. The start script reads
 * and counts all of them and checks their shape BEFORE it creates anything: a short, empty, malformed or too long
 * stream answers `KEYS` and leaves no directory. It holds them in non-exported variables only until the supervisor has
 * been started (or on a refusal or re-attach, until it answers), passes them on through a pipe with the `printf`
 * builtin, and unsets them on every path. Prints one line: `RUNNING <start> <deadline>`, `ENDED <start> <deadline>`
 * (a re-attach to a sequence that already ended), or one refusal word.
 */
export const SEQUENCE_START_SCRIPT = CLEAN_VARIABLES + SEQUENCE_STOP_FUNCTIONS + String.raw`root=$1; seq=$2; runid=$3; head=$4; n=$5; pfile=$6; dirs=$7; sup=$8; wrapper=$9
shift 9
if [ -z "$root" ]; then
  if [ -n "$XDG_STATE_HOME" ]; then base=$XDG_STATE_HOME; else base=$HOME/.local/state; fi
  root=$base/fleet-v2/gate-jobs
fi
now=$(date +%s)
${JOB_READ_FUNCTIONS}tmo=; py3=; git=
for d in $dirs; do [ -z "$tmo" ] && [ -x "$d/timeout" ] && tmo=$d/timeout; done
for d in $dirs; do [ -z "$py3" ] && [ -x "$d/python3" ] && py3=$d/python3; done
for d in $dirs; do [ -z "$git" ] && [ -x "$d/git" ] && git=$d/git; done
[ -n "$tmo" ] && [ -n "$py3" ] && [ -n "$git" ] || { echo NOTOOLS; exit 0; }
ps=0; if [ -r "$pfile" ]; then read ps < "$pfile"; fi
case $ps in 1|2|3) ;; *) echo NOPTRACE; exit 0;; esac
ulimit -c 0
i=0
while [ "$i" -lt "$n" ]; do
  IFS= read -r k || { echo KEYS; exit 0; }
  case $k in ''|*[!0-9a-f]*) echo KEYS; exit 0;; esac
  [ "$(printf %s "$k" | wc -c)" -eq 64 ] || { echo KEYS; exit 0; }
  eval "k$i=\$k"
  i=$((i + 1))
done
unset k
# Only a real end of input counts as complete: more data (counted in bytes, so a NUL byte counts), or a stream still
# open after 15 s, refuses. A normal start ends at the real end of input and waits for nothing.
tail=$("$tmo" 15 sh -c 'dd bs=1 count=1 2>/dev/null | wc -c'; echo "rc$?")
want=$(printf '0\nrc0')
[ "$tail" = "$want" ] || { echo KEYS; exit 0; }
unset tail want
{ (umask 077; mkdir -p -- "$root") 2>/dev/null && [ -d "$root" ] && [ -w "$root" ]; } || { echo ROOT; exit 0; }
walk() { _n=$1; shift; SUM=0; _i=0
  while [ "$_i" -lt "$_n" ]; do _s=$2; _c=$3; shift 3; SUM=$((SUM + _s)); while [ "$_c" -gt 0 ]; do shift; _c=$((_c - 1)); done; _i=$((_i + 1)); done
  WT=$1; }
walk "$n" "$@"
sdir=$root/$seq
myhash=$(printf %s "$seq" | cut -c1-24)
# One start per worktree at a time: the lock is an exclusive directory; one older than two minutes is a crashed start's.
wl="$root/.wt-$(printf %s "$WT" | cksum | cut -d' ' -f1)"
if ! mkdir -m 700 -- "$wl" 2>/dev/null; then
  lm=$(stat -c %Y -- "$wl" 2>/dev/null); now=$(date +%s); case $lm in ''|*[!0-9]*) lm=$now;; esac
  if [ $((now - lm)) -lt 120 ]; then echo BUSY; exit 0; fi
  rmdir -- "$wl" 2>/dev/null; mkdir -m 700 -- "$wl" 2>/dev/null || { echo BUSY; exit 0; }
fi
trap 'rmdir -- "$wl" 2>/dev/null' EXIT
for o in "$root"/*-c900; do
  oid=$(basename -- "$o")
  job_ok "$oid" || continue
  oh=$(printf %s "$oid" | cut -c1-24)
  [ "$oh" != "$myhash" ] || continue
  # A sequence directory that cannot be read whole cannot be told apart from one of this worktree: not started beside.
  seq_state "$o"
  [ "$SS" != bad ] || { echo BUSY; exit 0; }
  [ "$SS_WT" = "$WT" ] || continue
  stop_hash "$oh"
done
if [ "$MISMATCH" -ne 0 ] || [ "$TOTLEFT" -ne 0 ]; then echo BUSY; exit 0; fi
# The time is taken again here, after the keys were read and the previous sequences stopped (both can take a while).
now=$(date +%s)
deadline=$((now + SUM + 60))
if mkdir -m 700 -- "$sdir" 2>/dev/null; then
  if ! { printf '%s %s %s\n' "$now" "$deadline" "$runid" >"$sdir/meta.tmp" && mv "$sdir/meta.tmp" "$sdir/meta"; } ||
     ! { printf '%s %s %s %s\n' "$n" "$head" "$runid" "$WT" >"$sdir/plan.tmp" && mv "$sdir/plan.tmp" "$sdir/plan"; }; then
    rm -rf -- "$sdir"; echo ERROR; exit 0
  fi
  {
    i=0
    while [ "$i" -lt "$n" ]; do eval "kk=\$k$i"; printf '%s\n' "$kk"; i=$((i + 1)); done
  } |
    setsid sh -c "$sup" fleet-gate-seq "$sdir" "$root" "$seq" "$runid" "$head" "$n" "$pfile" "$tmo" "$py3" "$git" "$wrapper" "$@" >/dev/null 2>&1 &
  i=0; while [ "$i" -lt "$n" ]; do eval "unset k$i"; i=$((i + 1)); done; unset kk
  echo "RUNNING $now $deadline"
  exit 0
fi
i=0; while [ "$i" -lt "$n" ]; do eval "unset k$i"; i=$((i + 1)); done
# Re-attach (the directory exists). RUNNING only when this run's own readable meta AND plan are there and the supervisor
# is alive and verified (its command line holds the directory), or the start is inside the 10 s grace measured from
# the meta's own start time; ENDED when it ended; EXISTS for a foreign, linked or odd directory; anything else
# NOTRUNNING, which leaves the decision to the caller (a leftover is cleared by the stop, never started beside).
job_ok "$seq" || { echo EXISTS; exit 0; }
j=0; while ! marker "$sdir/meta" >/dev/null && [ "$j" -lt 10 ]; do sleep 0.2; j=$((j + 1)); done
seq_state "$sdir"
[ "$SS" != bad ] || { echo EXISTS; exit 0; }
mstart=$SS_START; mdead=$SS_DEAD
mm=$(marker "$sdir/meta"); set -f; set -- $mm; set +f
[ "$3" = "$runid" ] || { echo EXISTS; exit 0; }
# The meta and the plan are exactly this request's (the plan byte for byte); then ended; then live; then the grace.
want=$(printf '%s %s %s %s' "$n" "$head" "$runid" "$WT")
marker_is "$sdir/plan" "$want" || { echo "NOTRUNNING $mstart $mdead"; exit 0; }
case $SS in
  ended) echo "ENDED $mstart $mdead";;
  live|grace) echo "RUNNING $mstart $mdead";;
  *) echo "NOTRUNNING $mstart $mdead";;
esac`;

const JOB_REF = /^[0-9a-f]{24}-c(0|[1-9][0-9]{0,2})$/;
const SEQUENCE_REF = new RegExp('^[0-9a-f]{24}-' + SEQUENCE_SUPERVISOR_ROLE + '$');

/** One command of a sequence. `argv` is the trusted-wrapper argv the gate adapter already builds. */
export interface SequenceCommand {
  /** `<keyHash>-c<i>`, with `i` the command's index in the sequence. */
  readonly ref: string;
  /** The command's limit in seconds, 1 to 7200. */
  readonly timeoutSeconds: number;
  readonly argv: readonly string[];
  /** The per-command key (64 hex); sent on stdin only. */
  readonly key: string;
}

export interface SequenceStartRequest {
  /** The 24-hex key hash the references share. */
  readonly keyHash: string;
  /** The gate run id (64 hex), recorded in the supervisor's meta so a restart re-attaches to its own sequence. */
  readonly runId: string;
  /** The 40-hex HEAD the worktree is expected to stay at (an advisory check). */
  readonly headSha: string;
  /** The absolute worktree path. */
  readonly worktree: string;
  readonly commands: readonly SequenceCommand[];
}

export type SequenceStartRefusal =
  | 'sequence-invalid'
  | 'no-trusted-tools'
  | 'ptrace-scope'
  | 'state-root-unwritable'
  | 'sequence-exists-other-run';

export type SequenceStartResult =
  | { readonly ok: true; readonly startedAtMs: number; readonly deadlineMs: number }
  | { readonly ok: false; readonly reason: SequenceStartRefusal }
  /**
   * Another sequence for the same worktree is still running and could not be stopped, or another start for the
   * worktree is in progress. Nothing was started. It clears when that sequence ends (its own command limits, at most
   * two hours), when it is stopped by key hash, or after the start lock's two minutes.
   */
  | { readonly ok: false; readonly reason: 'previous-sequence-running' }
  /** A repeated start found this run's directory but nothing alive behind it; nothing was started (the stop clears leftovers). */
  | { readonly ok: false; readonly reason: 'sequence-not-running' }
  /** A repeated start of a sequence that already ended: the read states say what ran; nothing was started. */
  | { readonly ok: false; readonly reason: 'sequence-ended' }
  | { readonly ok: false; readonly reason: 'host-unreachable' };

/** The supervisor reference of a key hash. */
export function sequenceSupervisorRef(keyHash: string): string {
  return keyHash + '-' + SEQUENCE_SUPERVISOR_ROLE;
}

const REQUEST_KEYS: readonly string[] = ['keyHash', 'runId', 'headSha', 'worktree', 'commands'];
const COMMAND_KEYS: readonly string[] = ['ref', 'timeoutSeconds', 'argv', 'key'];
const REQUEST_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 8,
  maxArrayLength: 256,
  maxNodes: 8192,
  maxStringLength: 16_384,
});

function exactKeys(value: object, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => keys.includes(key));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The ONE read of a start request. `snapshotPlainData` copies it into frozen, dense, plain data without running a
 * getter or a Proxy trap and refuses accessors, Proxies, holes, symbol keys and non-enumerable properties; every check
 * and the argument building then read only that frozen copy, with plain index loops. Returns the copy, or null when
 * anything is wrong. Never throws.
 */
export function snapshotSequenceStart(input: unknown, isProxy: IsProxy): SequenceStartRequest | null {
  try {
    const snapshot = snapshotPlainData(input, isProxy, REQUEST_LIMITS);
    if (!snapshot.ok) {
      return null;
    }
    const request = snapshot.value;
    if (!isPlainRecord(request) || !exactKeys(request, REQUEST_KEYS)) {
      return null;
    }
    const { keyHash, runId, headSha, worktree, commands } = request;
    if (
      typeof keyHash !== 'string' ||
      typeof runId !== 'string' ||
      typeof headSha !== 'string' ||
      typeof worktree !== 'string' ||
      !/^[0-9a-f]{24}$/.test(keyHash) ||
      !/^[0-9a-f]{64}$/.test(runId) ||
      !/^[0-9a-f]{40}$/.test(headSha) ||
      !worktree.startsWith('/') ||
      /[\0\n\r]/.test(worktree) ||
      !Array.isArray(commands) ||
      commands.length < 2 ||
      commands.length > SEQUENCE_MAX_COMMANDS
    ) {
      return null;
    }
    for (let index = 0; index < commands.length; index += 1) {
      if (!validCommand(commands[index], keyHash, index)) {
        return null;
      }
    }
    return request as unknown as SequenceStartRequest;
  } catch {
    return null;
  }
}

function validCommand(command: unknown, keyHash: string, index: number): boolean {
  if (!isPlainRecord(command) || !exactKeys(command, COMMAND_KEYS)) {
    return false;
  }
  const { ref, timeoutSeconds, key, argv } = command;
  if (
    typeof ref !== 'string' ||
    typeof key !== 'string' ||
    typeof timeoutSeconds !== 'number' ||
    !Array.isArray(argv) ||
    !JOB_REF.test(ref) ||
    ref !== keyHash + '-c' + String(index) ||
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > SEQUENCE_MAX_LIMIT_SECONDS ||
    !/^[0-9a-f]{64}$/.test(key) ||
    argv.length < 1
  ) {
    return false;
  }
  for (let position = 0; position < argv.length; position += 1) {
    const entry = argv[position];
    if (typeof entry !== 'string' || entry.includes('\0')) {
      return false;
    }
  }
  return true;
}

/** The snapshot of a key-hash-only request (`stopByKeyHash`): exactly one own string, 24 hex. Never throws. */
export function snapshotKeyHashRequest(input: unknown, isProxy: IsProxy): string | null {
  try {
    const snapshot = snapshotPlainData(input, isProxy, REQUEST_LIMITS);
    if (!snapshot.ok || !isPlainRecord(snapshot.value) || !exactKeys(snapshot.value, ['keyHash'])) {
      return null;
    }
    const { keyHash } = snapshot.value;
    return typeof keyHash === 'string' && /^[0-9a-f]{24}$/.test(keyHash) ? keyHash : null;
  } catch {
    return null;
  }
}

/** The argv and stdin of one sequence start. Only called with the copy `snapshotSequenceStart` returned. */
export function sequenceStartArgs(
  request: SequenceStartRequest,
  root: string,
  ptraceScopeFile: string,
  toolDirs: readonly string[] = SEQUENCE_TRUSTED_TOOL_DIRS,
): { readonly argv: readonly string[]; readonly input: string } {
  const spec: string[] = [];
  for (const command of request.commands) {
    spec.push(command.ref, String(command.timeoutSeconds), String(command.argv.length), ...command.argv);
  }
  return {
    argv: [
      'sh',
      '-c',
      SEQUENCE_START_SCRIPT,
      'fleet-gate-seq-start',
      root,
      sequenceSupervisorRef(request.keyHash),
      request.runId,
      request.headSha,
      String(request.commands.length),
      ptraceScopeFile,
      toolDirs.join(' '),
      SEQUENCE_SUPERVISOR_SCRIPT,
      SEQUENCE_WRAPPER_SCRIPT,
      ...spec,
      request.worktree,
    ],
    input: request.commands.map((command) => command.key).join('\n') + '\n',
  };
}

/** One answer line of the start script, or null for anything unrecognised. */
export type ParsedSequenceStart =
  | { readonly kind: 'RUNNING'; readonly startedAtMs: number; readonly deadlineMs: number }
  | { readonly kind: 'ENDED'; readonly startedAtMs: number; readonly deadlineMs: number }
  | { readonly kind: 'NOTRUNNING' }
  | { readonly kind: 'NOTOOLS' | 'NOPTRACE' | 'ROOT' | 'EXISTS' | 'KEYS' | 'BUSY' | 'ERROR' };

export function parseSequenceStartLine(stdout: string): ParsedSequenceStart | null {
  const line = stdout.trim();
  const running = /^RUNNING (\d{1,12}) (\d{1,12})$/.exec(line);
  if (running !== null && Number(running[2]) > Number(running[1])) {
    return { kind: 'RUNNING', startedAtMs: Number(running[1]) * 1000, deadlineMs: Number(running[2]) * 1000 };
  }
  if (/^NOTRUNNING \d{1,12} \d{1,12}$/.test(line)) {
    return { kind: 'NOTRUNNING' };
  }
  const ended = /^ENDED (\d{1,12}) (\d{1,12})$/.exec(line);
  if (ended !== null && Number(ended[2]) > Number(ended[1])) {
    return { kind: 'ENDED', startedAtMs: Number(ended[1]) * 1000, deadlineMs: Number(ended[2]) * 1000 };
  }
  if (line === 'NOTOOLS' || line === 'NOPTRACE' || line === 'ROOT' || line === 'EXISTS' || line === 'KEYS' || line === 'BUSY' || line === 'ERROR') {
    return { kind: line };
  }
  return null;
}

/** Maps a parsed start answer onto the typed result; `ERROR` and anything unparsed are an unreachable host. */
export function sequenceStartResult(parsed: ParsedSequenceStart | null): SequenceStartResult {
  if (parsed === null || parsed.kind === 'ERROR') {
    return { ok: false, reason: 'host-unreachable' };
  }
  switch (parsed.kind) {
    case 'RUNNING':
      return { ok: true, startedAtMs: parsed.startedAtMs, deadlineMs: parsed.deadlineMs };
    case 'NOTOOLS':
      return { ok: false, reason: 'no-trusted-tools' };
    case 'NOPTRACE':
      return { ok: false, reason: 'ptrace-scope' };
    case 'ROOT':
      return { ok: false, reason: 'state-root-unwritable' };
    case 'EXISTS':
      return { ok: false, reason: 'sequence-exists-other-run' };
    case 'KEYS':
      return { ok: false, reason: 'sequence-invalid' };
    case 'BUSY':
      return { ok: false, reason: 'previous-sequence-running' };
    case 'ENDED':
      return { ok: false, reason: 'sequence-ended' };
    case 'NOTRUNNING':
      return { ok: false, reason: 'sequence-not-running' };
  }
}

/** Whether a name is the reserved supervisor reference of some key hash. */
export function isSequenceSupervisorRef(ref: string): boolean {
  return SEQUENCE_REF.test(ref);
}

export type SequenceStopResult =
  | { readonly ok: true; readonly outcome: 'stopped' | 'nothing-to-stop'; readonly killed: number }
  | {
      readonly ok: false;
      readonly reason: 'stop-pid-mismatch' | 'stop-incomplete' | 'stop-host-unreachable' | 'sequence-invalid';
      /** Sessions that were killed before the answer; a mismatch or a leftover never hides them. */
      readonly killed: number;
    };

/** The argv of one stop by key hash. Only called with a 24-hex key hash. */
export function sequenceStopArgs(root: string, keyHash: string): readonly string[] {
  return ['sh', '-c', SEQUENCE_STOP_SCRIPT, 'fleet-gate-stop', root, keyHash];
}

/** Maps the stop script's one answer line onto the typed result; anything else is an unreachable host. */
export function parseSequenceStopLine(stdout: string): SequenceStopResult {
  const match = /^STOP (\d{1,6}) (\d{1,6}) (\d{1,6})$/.exec(stdout.trim());
  if (match === null) {
    return { ok: false, reason: 'stop-host-unreachable', killed: 0 };
  }
  const killed = Number(match[1]);
  if (Number(match[2]) > 0) {
    return { ok: false, reason: 'stop-pid-mismatch', killed };
  }
  if (Number(match[3]) > 0) {
    return { ok: false, reason: 'stop-incomplete', killed };
  }
  return { ok: true, outcome: killed > 0 ? 'stopped' : 'nothing-to-stop', killed };
}
