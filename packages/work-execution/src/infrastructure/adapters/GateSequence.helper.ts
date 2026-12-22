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
 * The start refuses with one typed word and starts nothing; there is no probe mode.
 *
 * Reading: the supervisor directory has a `meta` and a `pid` and never an `exit`, so the ordinary status scripts report
 * it as running while the supervisor lives and as died once it has ended for any reason. Nothing reads `ended` to
 * decide a verdict; only each command's own authenticated `exit` does.
 */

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
 * Every variable name the start script, the supervisor and the wrapper assign (`k0`.. hold the keys). Each of the three
 * starts by unsetting them all and switching export-all off, so a name the host environment exports never carries a
 * key or an internal value into a gate command. A test collects the assigned names from the script texts.
 */
export const SEQUENCE_CLEANED_NAMES: readonly string[] = [
  'CMDPID', 'METAFAIL', 'SUM', 'WT', '_argc', '_c', '_cnt', '_dir', '_dl', '_i', '_k', '_key', '_n', '_p', '_ref', '_rest',
  '_s', '_secs', 'argc', 'base', 'cur', 'd', 'deadline', 'dirs', 'dl', 'ended', 'git', 'head', 'i', 'id', 'j', 'k',
  'key', 'kk', 'mac', 'mdead', 'mrun', 'mstart', 'n', 'now', 'pf', 'pfile', 'ps', 'py', 'py3', 'rc', 'ref', 'root',
  'runid', 'sdir', 'secs', 'seq', 'st', 'sup', 'tail', 'tmo', 'want', 'worktree', 'wrapper',
  ...Array.from({ length: SEQUENCE_MAX_COMMANDS }, (_, index) => 'k' + String(index)),
];

const CLEAN_SEQUENCE = `unset ${SEQUENCE_CLEANED_NAMES.join(' ')}\nset +a\n`;

/**
 * The per-command wrapper of a sequence. Same contract as the detached job wrapper, with exit statuses the
 * supervisor can wait on: the command's own status, 126 when it cannot run, and 70 when the `exit` file cannot be
 * installed. Arguments: job directory, limit seconds, deadline, job ref, ptrace-scope file, the MAC script, python3,
 * timeout, then the command.
 */
const SEQUENCE_WRAPPER = CLEAN_SEQUENCE + String.raw`d=$1; secs=$2; dl=$3; id=$4; pf=$5; py=$6; py3=$7; tmo=$8; shift 8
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
 * the ptrace scope is 1 or more) and each is unset as soon as its command has been started. It is born with the
 * worktree as its working directory (the start script enters it before it starts anything), so stopping an attempt,
 * which ends every process whose working directory is in its worktree, ends the supervisor together with the running
 * command, and nothing outside that worktree.
 */
const SEQUENCE_SUPERVISOR = CLEAN_SEQUENCE + String.raw`sdir=$1; root=$2; seq=$3; runid=$4; head=$5; n=$6; pfile=$7; tmo=$8; py3=$9
shift 9; git=$1; wrapper=$2; shift 2
exec 3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&-
ulimit -c 0
py='import sys,hmac,hashlib;k,m=sys.stdin.read().split("\n",1);print(hmac.new(k.encode(),m.encode(),hashlib.sha256).hexdigest())'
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
  if [ -e "$sdir/stop" ]; then end stopped "$i"; exit 0; fi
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
 * The start script. Arguments: state root (empty: default), supervisor ref, run id, expected HEAD, n, ptrace-scope
 * file, the trusted tool directories (space separated), the supervisor text, the wrapper text, then n times (ref,
 * limit seconds, argument count, arguments) and last the worktree. The n keys arrive on stdin. The start script reads
 * and counts all of them and checks their shape BEFORE it creates anything: a short, empty, malformed or too long
 * stream answers `KEYS` and leaves no directory. It holds them in non-exported variables only until the supervisor has
 * been started (or on a refusal or re-attach, until it answers), passes them on through a pipe with the `printf`
 * builtin, and unsets them on every path.
 *
 * Order against a stop of the worktree (`kill-worktree-tree` lists the processes once and ends those whose working
 * directory is in it): the start script enters the worktree first, so from then on it and all it starts are found
 * there, and `RUNNING` is answered only after the supervisor is. The keys are held back until the supervisor has
 * written its `pid`. If a stop of this worktree is then in progress (its list may predate the supervisor), or the
 * start script itself has been ended, the keys are never sent, and a supervisor without keys ends before its first
 * command. Prints one line: `RUNNING <start> <deadline>`, `ENDED <start> <deadline>`
 * (a re-attach to a sequence that already ended), or one refusal word.
 */
const SEQUENCE_START = CLEAN_SEQUENCE + String.raw`root=$1; seq=$2; runid=$3; head=$4; n=$5; pfile=$6; dirs=$7; sup=$8; wrapper=$9
shift 9
if [ -z "$root" ]; then
  if [ -n "$XDG_STATE_HOME" ]; then base=$XDG_STATE_HOME; else base=$HOME/.local/state; fi
  root=$base/fleet-v2/gate-jobs
fi
now=$(date +%s)
tmo=; py3=; git=
for d in $dirs; do [ -z "$tmo" ] && [ -x "$d/timeout" ] && tmo=$d/timeout; done
for d in $dirs; do [ -z "$py3" ] && [ -x "$d/python3" ] && py3=$d/python3; done
for d in $dirs; do [ -z "$git" ] && [ -x "$d/git" ] && git=$d/git; done
[ -n "$tmo" ] && [ -n "$py3" ] && [ -n "$git" ] || { echo NOTOOLS; exit 0; }
ps=0; if [ -r "$pfile" ]; then read ps < "$pfile"; fi
case $ps in 1|2|3) ;; *) echo NOPTRACE; exit 0;; esac
case $root in /*) ;; *) root=$PWD/$root;; esac
walk() { _n=$1; shift; SUM=0; _i=0
  while [ "$_i" -lt "$_n" ]; do _s=$2; _c=$3; shift 3; SUM=$((SUM + _s)); while [ "$_c" -gt 0 ]; do shift; _c=$((_c - 1)); done; _i=$((_i + 1)); done
  WT=$1; }
walk "$n" "$@"
cd -- "$WT" 2>/dev/null || { echo WORKTREE; exit 0; }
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
sdir=$root/$seq
deadline=$((now + SUM + 60))
if mkdir -m 700 -- "$sdir" 2>/dev/null; then
  if ! { printf '%s %s %s\n' "$now" "$deadline" "$runid" >"$sdir/meta.tmp" && mv "$sdir/meta.tmp" "$sdir/meta"; } ||
     ! { printf '%s %s\n' "$n" "$WT" >"$sdir/plan.tmp" && mv "$sdir/plan.tmp" "$sdir/plan"; }; then
    rm -rf -- "$sdir"; echo ERROR; exit 0
  fi
  # A stop is recognised by its name (or path) and the worktree, each a whole argument of its own.
  stopping() {
    for _p in $(grep -lzxE -- '(.*/)?kill-worktree-tree' /proc/[0-9]*/cmdline 2>/dev/null); do
      grep -qzxF -- "$WT" "$_p" 2>/dev/null && return 0
    done
    return 1
  }
  # The order of the two checks matters: a stop that is already over has ended this script, so its cwd is unreadable.
  {
    j=0; while [ ! -f "$sdir/pid" ] && [ "$j" -lt 200 ]; do sleep 0.05; j=$((j + 1)); done
    [ -f "$sdir/pid" ] && ! stopping && readlink "/proc/$$/cwd" >/dev/null 2>&1 || exit 0
    i=0
    while [ "$i" -lt "$n" ]; do eval "kk=\$k$i"; printf '%s\n' "$kk"; i=$((i + 1)); done
  } | {
    exec 3<&0
    setsid sh -c "$sup" fleet-gate-seq "$sdir" "$root" "$seq" "$runid" "$head" "$n" "$pfile" "$tmo" "$py3" "$git" "$wrapper" "$@" <&3 3<&- >/dev/null 2>&1 &
  }
  i=0; while [ "$i" -lt "$n" ]; do eval "unset k$i"; i=$((i + 1)); done; unset kk
  echo "RUNNING $now $deadline"
  exit 0
fi
i=0; while [ "$i" -lt "$n" ]; do eval "unset k$i"; i=$((i + 1)); done
# A linked supervisor directory is foreign: refused before any marker in it is read.
if [ -L "$sdir" ] || [ ! -d "$sdir" ]; then echo EXISTS; exit 0; fi
mrun=
j=0; while [ ! -f "$sdir/meta" ] && [ "$j" -lt 10 ]; do sleep 0.2; j=$((j + 1)); done
if [ -f "$sdir/meta" ] && [ ! -L "$sdir/meta" ]; then read mstart mdead mrun _rest < "$sdir/meta"; fi
if [ -n "$mrun" ] && [ "$mrun" = "$runid" ]; then
  if [ -L "$sdir/ended" ] || { [ -e "$sdir/ended" ] && [ ! -f "$sdir/ended" ]; }; then echo ERROR; exit 0; fi
  if [ -f "$sdir/ended" ]; then echo "ENDED $mstart $mdead"; else echo "RUNNING $mstart $mdead"; fi
  exit 0
fi
echo EXISTS`;

const COMMAND_REF = /^[0-9a-f]{24}-c(0|[1-9][0-9]?)$/;

/** One command of a sequence. `argv` is the trusted-wrapper argv the gate adapter already builds. */
export interface SequenceCommand {
  /** `<keyHash>-c<i>`, with `i` the command's index in the gate's list: 0 to 99, ascending, gaps allowed. */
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
  | 'worktree-missing'
  | 'sequence-exists-other-run';

export type SequenceStartResult =
  | { readonly ok: true; readonly startedAtMs: number; readonly deadlineMs: number }
  | { readonly ok: false; readonly reason: SequenceStartRefusal }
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
    let previous = -1;
    for (let position = 0; position < commands.length; position += 1) {
      const index = commandIndex(commands[position], keyHash);
      if (index === null || index <= previous) {
        return null;
      }
      previous = index;
    }
    return request as unknown as SequenceStartRequest;
  } catch {
    return null;
  }
}

/** The list index of a well-formed command, or null. Indexes from 100 belong to slot retries and the supervisor. */
function commandIndex(command: unknown, keyHash: string): number | null {
  if (!isPlainRecord(command) || !exactKeys(command, COMMAND_KEYS)) {
    return null;
  }
  const { ref, timeoutSeconds, key, argv } = command;
  if (
    typeof ref !== 'string' ||
    typeof key !== 'string' ||
    typeof timeoutSeconds !== 'number' ||
    !Array.isArray(argv) ||
    !COMMAND_REF.test(ref) ||
    !ref.startsWith(keyHash + '-c') ||
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > SEQUENCE_MAX_LIMIT_SECONDS ||
    !/^[0-9a-f]{64}$/.test(key) ||
    argv.length < 1
  ) {
    return null;
  }
  for (let position = 0; position < argv.length; position += 1) {
    const entry = argv[position];
    if (typeof entry !== 'string' || entry.includes('\0')) {
      return null;
    }
  }
  return Number(ref.slice(keyHash.length + 2));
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
      SEQUENCE_START,
      'fleet-gate-seq-start',
      root,
      sequenceSupervisorRef(request.keyHash),
      request.runId,
      request.headSha,
      String(request.commands.length),
      ptraceScopeFile,
      toolDirs.join(' '),
      SEQUENCE_SUPERVISOR,
      SEQUENCE_WRAPPER,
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
  | { readonly kind: 'NOTOOLS' | 'NOPTRACE' | 'ROOT' | 'EXISTS' | 'KEYS' | 'WORKTREE' | 'ERROR' };

export function parseSequenceStartLine(stdout: string): ParsedSequenceStart | null {
  const line = stdout.trim();
  const running = /^RUNNING (\d{1,12}) (\d{1,12})$/.exec(line);
  if (running !== null) {
    return { kind: 'RUNNING', startedAtMs: Number(running[1]) * 1000, deadlineMs: Number(running[2]) * 1000 };
  }
  const ended = /^ENDED (\d{1,12}) (\d{1,12})$/.exec(line);
  if (ended !== null) {
    return { kind: 'ENDED', startedAtMs: Number(ended[1]) * 1000, deadlineMs: Number(ended[2]) * 1000 };
  }
  if (line === 'NOTOOLS' || line === 'NOPTRACE' || line === 'ROOT' || line === 'EXISTS' || line === 'KEYS' || line === 'WORKTREE' || line === 'ERROR') {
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
    case 'WORKTREE':
      return { ok: false, reason: 'worktree-missing' };
    case 'EXISTS':
      return { ok: false, reason: 'sequence-exists-other-run' };
    case 'KEYS':
      return { ok: false, reason: 'sequence-invalid' };
    case 'ENDED':
      return { ok: false, reason: 'sequence-ended' };
  }
}
