/**
 * One agy job as a directory on the orchestrator host, in the pattern of the
 * detached review job: an atomic private job directory, the request staged in
 * a 0600 file and read on stdin with its SHA-256 on the command line, and a
 * result written by rename. Nothing calls this yet, by design.
 *
 * Three things differ from the review job. The job runs inside a process
 * scope of its own (the launcher argv, `systemd-run --user --scope` by
 * default), so a restart of the service that started it does not end it. Its
 * ssh files keep every connection of the job private: the job's `PATH` puts
 * the job directory's `bin` first, and a start refuses to launch unless the
 * rendered client answers `controlmaster false`. And a lock per host is held
 * for as long as the job lives (the job inherits the locked descriptor, and
 * the kernel frees it when the job dies), so one job per host runs at a time.
 *
 * A start may remove its own new directory only while nothing was launched.
 * From the launch on the directory belongs to the job, whatever happens to the
 * start: `started` needs the pid file the job writes about itself, and without
 * it the answer is `unknown` and the directory stays, because the job may
 * still come up.
 *
 * A job is killed at its hard limit, never at the lane's own time limit: the
 * run inside still has to end, check its host once more and write its result
 * after the lane's limit. The hard limit belongs to the start, not to the
 * request, whose schema is exact.
 *
 * Every script answer and the result file are decoded once, at this boundary:
 * a script answer through one strict line parser, the result through the
 * domain's bounded JSON codec. Nothing here throws; every refusal is a typed
 * result.
 *
 * The hostile input of this boundary, each with the answer it gets and none of
 * them a named error: a request over 64 KiB is refused before anything starts
 * (`refused`, `request-too-large`); a request that does not decode is refused
 * (`refused`, `invalid-request`); a result over 64 KiB, a script answer over
 * its buffer and every result text that does not parse, misses a field, holds
 * a `null` or a wrong type, carries an unknown key, carries a reserved key
 * (`__proto__`, `constructor`, `prototype`) or gives an array-like object where
 * an array is declared all read as `unknown`, never as `finished`.
 */

import { createHash } from 'node:crypto';
import { types } from 'node:util';

import {
  AGY_LANE_JOB_TEXT_MAX_BYTES,
  agyLaneJobId,
  decodeAgyLaneJobRequest,
  decodeAgyLaneJobResult,
  encodeAgyLaneJobRequest,
  parseAgyLaneJobId,
  type AgyLaneJobRequestInput,
  type AgyLaneJobResult,
} from '../../domain/agy-lane-job.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import type { CommandExecutorPort, CommandRunOptions } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { agyJobSshFiles, agyJobSshIsPrivate, type AgyJobSshFiles } from './AgyJobSsh.helper.js';
import { NAMES_ARGUMENT_FUNCTION } from './ProcessArguments.helper.js';

/** The launcher argv that gives a job a process scope of its own. */
export const AGY_LANE_JOB_DEFAULT_LAUNCHER: readonly string[] = [
  'systemd-run', '--user', '--scope', '--collect', '--quiet', '--',
];

/** A host name as a lock file name may spell it: 1 to 64 characters of `A-Za-z0-9._-`. */
const HOST_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/** The only ssh binaries a job may use. */
const SSH_BINARIES: readonly string[] = ['/usr/bin/ssh', '/bin/ssh'];

/** The only timeout binaries a job may use. */
const TIMEOUT_BINARIES: readonly string[] = ['/usr/bin/timeout', '/bin/timeout'];

/** Ceiling on any one-line script answer. */
const SCRIPT_MAX_BYTES = 4096;

/** A job directory without a pid, or whose process shows no arguments yet, counts as running for this long. */
const START_GRACE_SECONDS = 30;

/** The seconds a lane may run, as the request's own time limit declares them. */
const TIME_LIMIT_MIN_SECONDS = 1;
const TIME_LIMIT_MAX_SECONDS = 604_800;

/**
 * What a start that names no hard limit adds to the lane's time limit. It covers the first host check, the margin
 * of the run and the last check at two minutes each, and up to four minutes of settling; a caller whose
 * installation settles for longer names a hard limit of its own.
 */
export const AGY_LANE_JOB_DEFAULT_HARD_LIMIT_SLACK_SECONDS = 600;
/** The highest hard limit: that of the longest lane with the default slack. */
const HARD_LIMIT_MAX_SECONDS = TIME_LIMIT_MAX_SECONDS + AGY_LANE_JOB_DEFAULT_HARD_LIMIT_SLACK_SECONDS;

/** A start reaps at most this many finished job directories. */
const GC_MAX_DIRECTORIES = 50;
/** A finished job directory older than this many minutes is reaped by a start. */
const GC_MINUTES = 7 * 24 * 60;

const RUN_TIMEOUT_MS = 30_000;

/** A launched job has this many tenths of a second to write its pid file before the start answers without it. */
const SIGN_OF_LIFE_TENTHS = 50;

// The scripts

/** `trusted DIR`: a real directory of this user, closed to group and other. */
const TRUSTED_DIR = String.raw`trusted() {
  if [ -L "$1" ] || [ ! -d "$1" ] || [ ! -O "$1" ] || [ ! -w "$1" ]; then return 1; fi
  case $(stat -c %a -- "$1" 2>/dev/null) in *[!0-7]*) return 1;; *00) return 0;; *) return 1;; esac
}
`;

/** Whether a directory basename is a job id: the rule of the domain's `parseAgyLaneJobId`, safe integers only. */
const JOB_NAME_FUNCTION = String.raw`isjobname() {
  case $1 in agy-job-*-r*) ;; *) return 1;; esac
  rev=${'$'}{1##*-r}
  case $rev in ''|*[!0-9]*|0?*) return 1;; esac
  [ "${'$'}{#rev}" -le 16 ] && [ "$rev" -le ${String(Number.MAX_SAFE_INTEGER)} ] || return 1
  raw=${'$'}{1#agy-job-}
  tail="-r$rev"
  case $raw in *"$tail") ;; *) return 1;; esac
  attempt=${'$'}{raw%"$tail"}
  case $attempt in ''|[!A-Za-z0-9]*|*[!A-Za-z0-9._-]*) return 1;; esac
  [ "${'$'}{#attempt}" -le 128 ]
}
`;

/** `rootok`: the root of the job directory `$dir` is not there yet, or it is as private as a start demands. */
const ROOT_CHECK = TRUSTED_DIR + String.raw`dir=$1; root=${'$'}{dir%/*}
rootok() { if [ -e "$root" ] || [ -L "$root" ]; then trusted "$root"; fi; }
`;

/** `fresh DIR`: the start of this job is not yet so old that a read gives up on a job without a pid. */
const FRESH_FUNCTION = String.raw`fresh() { read -r at rest < "$1/meta" && [ "$(date +%s)" -lt $((at + ${String(START_GRACE_SECONDS)})) ]; }
`;

/**
 * Prepare script. Arguments: root, job id, the ssh binary, the ssh config and
 * ssh wrapper texts, then the launcher argv. Answers `MADE <trusted timeout>`
 * once the job directory exists with its start time and two ssh files, or `EXISTS` (the
 * directory of this job id is already there, or another start of it was
 * faster — both before the lock and every other check), `NOSCOPE` or
 * `REFUSED`. A failure after its own `mkdir` removes that new directory. It
 * also reaps finished job directories whose result is older than seven days,
 * at most fifty, and no other directory.
 */
const PREPARE_SCRIPT = TRUSTED_DIR + JOB_NAME_FUNCTION + String.raw`umask 077
root=$1; id=$2; ssh=$3; cfg=$4; wrap=$5; shift 5
dir=$root/$id
if [ -e "$dir" ] || [ -L "$dir" ]; then echo EXISTS; exit 0; fi
mkdir -p -- "$root" 2>/dev/null || { echo REFUSED; exit 0; }
trusted "$root" || { echo REFUSED; exit 0; }
tmo=; for t in /usr/bin/timeout /bin/timeout; do [ -x "$t" ] && { tmo=$t; break; }; done
flk=; for t in /usr/bin/flock /bin/flock; do [ -x "$t" ] && { flk=$t; break; }; done
[ -n "$tmo" ] && [ -n "$flk" ] && [ -x "$ssh" ] || { echo REFUSED; exit 0; }
set -- "$@" true
"$@" >/dev/null 2>&1 </dev/null || { echo NOSCOPE; exit 0; }
n=0
for d in "$root"/*; do
  [ "${String(GC_MAX_DIRECTORIES)}" -gt "$n" ] || break
  [ -d "$d" ] && [ ! -L "$d" ] || continue
  isjobname "${'$'}{d##*/}" || continue
  [ -f "$d/result" ] && [ ! -L "$d/result" ] || continue
  if [ -n "$(find "$d/result" -mmin +${String(GC_MINUTES)} -print 2>/dev/null)" ]; then
    rm -rf -- "$d" && n=$((n + 1))
  fi
done
if ! mkdir -m 700 -- "$dir" 2>/dev/null; then echo EXISTS; exit 0; fi
trap 'rm -rf -- "$dir"' EXIT
trap 'exit 1' INT TERM HUP
if ! { printf '%s %s\n' "$(date +%s)" "$id" > "$dir/meta.tmp" && mv -- "$dir/meta.tmp" "$dir/meta"; }; then echo REFUSED; exit 0; fi
if ! mkdir -m 700 -- "$dir/bin" 2>/dev/null; then echo REFUSED; exit 0; fi
printf '%s' "$cfg" > "$dir/ssh_config" || { echo REFUSED; exit 0; }
printf '%s' "$wrap" > "$dir/bin/ssh" || { echo REFUSED; exit 0; }
chmod 600 -- "$dir/ssh_config" && chmod 700 -- "$dir/bin/ssh" || { echo REFUSED; exit 0; }
trap - EXIT INT TERM HUP
echo "MADE $tmo"`;

/**
 * The body of the job itself: it records its pid, and only then looks at its
 * start time. So a job that goes on had its pid in place before any read could
 * give it up, and a job that comes up later runs nothing. It opens the staged
 * request and removes it, then execs the wall kill and the CLI. The host lock is a
 * descriptor inherited from the launch script. Positional arguments after the
 * fixed three are the CLI argv.
 */
const WRAPPER_TEXT = FRESH_FUNCTION + String.raw`d=$1; hard=$2; tmo=$3; shift 3
{ echo $$ > "$d/pid.tmp" && mv -- "$d/pid.tmp" "$d/pid"; } || exit 1
fresh "$d" || exit 1
exec <"$d/request" || exit 1
rm -f -- "$d/request"
exec "$tmo" -s KILL "$hard" "$@"
`;

/**
 * Launch script. Arguments: the job directory, the host lock, then the whole
 * background command: the launcher argv followed by the wrapper. Its order is
 * its safety. First everything that can refuse, under a trap that removes the
 * directory on any exit: the host lock (held from here on, so of two starts
 * exactly one goes on), the request on stdin and the age of the start. Then the traps are
 * cleared. Then the launch, and nothing after it removes anything. The lock
 * descriptor passes to the job and is closed here at once. Answers `STARTED`
 * once the job has written its pid file, `NOSIGN` when it has not within the
 * bound, `BUSY` or `REFUSED`.
 */
const LAUNCH_SCRIPT = FRESH_FUNCTION + String.raw`umask 077
d=$1; lock=$2; shift 2
trap 'rm -rf -- "$d"' EXIT
trap 'exit 1' INT TERM HUP
flk=; for t in /usr/bin/flock /bin/flock; do [ -x "$t" ] && { flk=$t; break; }; done
[ -n "$flk" ] && true 2>/dev/null >>"$lock" || { echo REFUSED; exit 0; }
exec 9>>"$lock"
"$flk" -n 9 || { echo BUSY; exit 0; }
if ! { cat > "$d/request.tmp" && mv -- "$d/request.tmp" "$d/request"; }; then echo REFUSED; exit 0; fi
PATH="$d/bin:$PATH"
export PATH
fresh "$d" || { echo REFUSED; exit 0; }
trap - EXIT INT TERM HUP
setsid "$@" >/dev/null 2>&1 </dev/null &
exec 9>&-
n=0
while [ ! -f "$d/pid" ]; do
  [ "$n" -lt ${String(SIGN_OF_LIFE_TENTHS)} ] || { echo NOSIGN; exit 0; }
  sleep 0.1; n=$((n + 1))
done
echo STARTED`;

/** Result read. Answers `NOJOB`, `NORESULT`, `OVERSIZE`, `UNKNOWN` or `PRESENT` with the text on the next line. */
const RESULT_READ_SCRIPT = ROOT_CHECK + String.raw`rootok || { echo UNKNOWN; exit 0; }
if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then echo NOJOB; exit 0; fi
if [ -L "$dir" ] || [ ! -d "$dir" ]; then echo UNKNOWN; exit 0; fi
if [ ! -e "$dir/result" ] && [ ! -L "$dir/result" ]; then echo NORESULT; exit 0; fi
if [ -L "$dir/result" ] || [ ! -f "$dir/result" ]; then echo UNKNOWN; exit 0; fi
if ! data=$( { head -c ${String(AGY_LANE_JOB_TEXT_MAX_BYTES + 1)} -- "$dir/result" 2>/dev/null || exit 1; printf x; } ); then echo UNKNOWN; exit 0; fi
data=${'$'}{data%x}
[ "$(printf %s "$data" | wc -c)" -le ${String(AGY_LANE_JOB_TEXT_MAX_BYTES)} ] || { echo OVERSIZE; exit 0; }
case $data in *"
"*) echo UNKNOWN; exit 0;; esac
echo PRESENT
printf '%s' "$data"`;

/**
 * Pid read: `NOW <sec>`, `START <sec>` (the meta start time, or the directory modification time when meta is absent;
 * 0 when the start cannot be read, or the meta is not one line naming this job directory), `PID alive|dead|none`; or `UNKNOWN`.
 * `none` is a job that is not up yet: it has no pid file, or its process shows no arguments, as between the
 * pid the wrapper records and the program it becomes. The start grace bounds both.
 */
const PID_READ_SCRIPT = ROOT_CHECK + NAMES_ARGUMENT_FUNCTION + String.raw`rootok || { echo UNKNOWN; exit 0; }
now=$(date +%s)
echo "NOW $now"
if [ -L "$dir" ] || [ ! -d "$dir" ]; then echo 'START 0'; echo 'PID none'; exit 0; fi
start=
if [ ! -e "$dir/meta" ] && [ ! -L "$dir/meta" ]; then
  start=$(stat -c %Y -- "$dir" 2>/dev/null)
elif [ -f "$dir/meta" ] && [ ! -L "$dir/meta" ]; then
  if ! { read -r start rest && [ "$rest" = "${'$'}{dir##*/}" ] && { rest=; if read -r rest; then false; else [ -z "$rest" ]; fi; }; } < "$dir/meta" 2>/dev/null; then start=; fi
fi
case $start in ''|0*|*[!0-9]*|?????????????*) start=0;; esac
echo "START $start"
if [ ! -f "$dir/pid" ] || [ -L "$dir/pid" ]; then echo 'PID none'; exit 0; fi
pid=$(head -c 12 -- "$dir/pid" 2>/dev/null)
case $pid in ''|0*|*[!0-9]*|??????????*) echo 'PID dead'; exit 0;; esac
names_argument "$pid" "$dir"
case $? in
  0) echo 'PID alive';;
  2) echo 'PID none';;
  *) echo 'PID dead';;
esac`;

/** Stop. Answers `NOJOB`, `HASRESULT`, `REQUESTED` or `UNKNOWN`; it only ever creates the file `stop`. */
const STOP_SCRIPT = ROOT_CHECK + String.raw`rootok || { echo UNKNOWN; exit 0; }
if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then echo NOJOB; exit 0; fi
if [ -L "$dir" ] || [ ! -d "$dir" ]; then echo UNKNOWN; exit 0; fi
if [ -f "$dir/result" ] && [ ! -L "$dir/result" ]; then echo HASRESULT; exit 0; fi
if [ -e "$dir/result" ] || [ -L "$dir/result" ]; then echo UNKNOWN; exit 0; fi
if printf '' > "$dir/stop.tmp" && mv -- "$dir/stop.tmp" "$dir/stop"; then echo REQUESTED; else echo UNKNOWN; fi`;

/**
 * Latest script. Arguments: any path directly under the root, then the attempt id. Answers `LATEST <n>` with the
 * highest number of that attempt's job directories, `NONE`, or `UNKNOWN` when the root cannot be trusted or listed.
 */
const LATEST_SCRIPT = ROOT_CHECK + JOB_NAME_FUNCTION + String.raw`rootok || { echo UNKNOWN; exit 0; }
[ -e "$root" ] || { echo NONE; exit 0; }
[ -r "$root" ] && [ -x "$root" ] || { echo UNKNOWN; exit 0; }
best=
for d in "$root/agy-job-$2-r"*; do
  [ -d "$d" ] && [ ! -L "$d" ] && isjobname "${'$'}{d##*/}" && [ "$attempt" = "$2" ] || continue
  if [ -z "$best" ] || [ "$rev" -gt "$best" ]; then best=$rev; fi
done
if [ -n "$best" ]; then echo "LATEST $best"; else echo NONE; fi`;

/** Says whether a job directory is there: `EXISTS` or `NONE`. */
const EXISTS_SCRIPT = String.raw`if [ -e "$1" ] || [ -L "$1" ]; then echo EXISTS; else echo NONE; fi`;

/** Removes exactly one job directory; only the ssh check calls this on its own refusal. */
const REMOVE_SCRIPT = String.raw`dir=$1
if rm -rf -- "$dir" 2>/dev/null; then echo REMOVED; else echo REFUSED; fi`;

// The contracts

/** Why a start refused. Every refusal is a typed result, never a named error. */
export type AgyLaneJobStartRefusal =
  | 'invalid-request'
  | 'request-too-large'
  | 'invalid-options'
  | 'host-not-ready'
  | 'ssh-not-private';

export type AgyLaneJobStartResult =
  | { readonly outcome: 'started'; readonly id: string; readonly directory: string }
  | { readonly outcome: 'exists'; readonly id: string; readonly directory: string }
  | { readonly outcome: 'busy' }
  | { readonly outcome: 'no-scope' }
  | { readonly outcome: 'refused'; readonly reason: AgyLaneJobStartRefusal }
  | { readonly outcome: 'unknown' };

export type AgyLaneJobReadResult =
  | { readonly outcome: 'running' }
  | { readonly outcome: 'finished'; readonly result: AgyLaneJobResult }
  | { readonly outcome: 'ended-without-result' }
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'unknown' };

export type AgyLaneJobStopResult =
  | { readonly outcome: 'requested' }
  | { readonly outcome: 'has-result' }
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'unknown' };

/** One job directory the way the caller names it: its attempt and dispatch revision. */
export interface AgyLaneJobSelector {
  readonly attemptId: string;
  readonly dispatchRevision: number;
}

/** A start: the job id comes from the attempt and its dispatch revision, the request is the staged text. */
export interface AgyLaneJobStartInput extends AgyLaneJobSelector {
  readonly request: AgyLaneJobRequestInput;
  /**
   * The wall seconds after which the job is killed, a whole number above the request's own time limit and at most
   * ten minutes above the longest one; anything else is refused as `invalid-request`. Absent, it is the request's
   * time limit plus `AGY_LANE_JOB_DEFAULT_HARD_LIMIT_SLACK_SECONDS`.
   */
  readonly hardLimitSeconds?: number;
}

/** The highest numbered job of one attempt. */
export interface AgyLaneJobLocator {
  readonly id: string;
  readonly directory: string;
  readonly dispatchRevision: number;
}

/** `absent` only after a listing that worked; a failed one, or an unusable answer, is `unknown`. */
export type AgyLaneJobLatestResult =
  | { readonly outcome: 'found'; readonly job: AgyLaneJobLocator }
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'unknown' };

export interface DetachedAgyLaneJobsOptions {
  /** Absolute root holding every job directory of this installation. */
  readonly root: string;
  /** The CLI argv the job runs; `conductor agy-job run --job <dir> --digest <sha256>` is appended to it. */
  readonly cliArgv: readonly string[];
  /** The complete environment of the job; inherited host variables otherwise. */
  readonly env?: Readonly<Record<string, string>>;
  /** The launcher argv that gives the job a process scope of its own. */
  readonly launcherArgv?: readonly string[];
  /** The ssh binary the job's private wrapper execs: exactly `/usr/bin/ssh` or `/bin/ssh`. */
  readonly sshBin: string;
  /** The user ssh config the job's private config includes. */
  readonly sshUserConfig: string;
  /** The system ssh config the job's private config includes. */
  readonly sshSystemConfig: string;
  readonly timeoutMs?: number;
}

// Shared reads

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

function validArgv(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.length >= 1 && value.length <= 16 &&
    value.every((part) => typeof part === 'string' && part.length > 0 && part.length <= 4096 && !hasControlCharacter(part))
  );
}

function runOptions(
  options: DetachedAgyLaneJobsOptions,
  maxBufferBytes: number,
  extra?: { readonly input?: string },
): CommandRunOptions {
  return {
    timeoutMs: options.timeoutMs ?? RUN_TIMEOUT_MS,
    maxBufferBytes,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(extra?.input === undefined ? {} : { input: extra.input }),
  };
}

function runFailed(result: { readonly exitCode: number | null; readonly signal: string | null; readonly error?: string }): boolean {
  return result.exitCode !== 0 || result.signal !== null || result.error !== undefined;
}

/** One strict script answer line: exactly one line, ending in a newline, with no padding or carriage return. */
function strictAnswerLine(stdout: string): string | null {
  if (!stdout.endsWith('\n')) return null;
  const line = stdout.slice(0, -1);
  if (line.length === 0 || line.includes('\n') || line.includes('\r')) return null;
  return line;
}

function launcherOf(options: DetachedAgyLaneJobsOptions): readonly string[] {
  return options.launcherArgv === undefined ? AGY_LANE_JOB_DEFAULT_LAUNCHER : options.launcherArgv;
}

/** The job id a plain selector names, or null; any other key is ignored. */
function idOf(plain: Readonly<Record<string, unknown>> | null): string | null {
  return plain === null ? null : agyLaneJobId(plain.attemptId, plain.dispatchRevision);
}

function directoryOf(options: DetachedAgyLaneJobsOptions, id: string): string {
  return `${options.root}/${id}`;
}

// Start

interface PlannedStart {
  readonly id: string;
  readonly directory: string;
  readonly host: string;
  readonly hardLimitSeconds: number;
  readonly text: string;
  readonly digest: string;
  readonly ssh: AgyJobSshFiles;
}

/** Whether a request serialises past the byte ceiling; measured only to name the refusal. */
function requestTooLarge(request: unknown): boolean {
  try {
    const text = JSON.stringify(request);
    return typeof text === 'string' && Buffer.byteLength(text, 'utf8') > AGY_LANE_JOB_TEXT_MAX_BYTES;
  } catch {
    return false;
  }
}

/** The wall kill of a job whose lane may run `laneSeconds`, or null when the start names an unusable one. */
function hardLimitOf(value: unknown, laneSeconds: number): number | null {
  if (value === undefined) return laneSeconds + AGY_LANE_JOB_DEFAULT_HARD_LIMIT_SLACK_SECONDS;
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  return value > laneSeconds && value <= HARD_LIMIT_MAX_SECONDS ? value : null;
}

/**
 * Everything a start decides before anything runs: the serialised
 * request with its digest, the host whose lock the job takes, the hard limit
 * and the two private ssh files. The request is read once through the domain's
 * own codec, so a hostile accessor never reaches the scripts.
 */
function planStart(
  options: DetachedAgyLaneJobsOptions,
  id: string,
  request: unknown,
  hardLimit: unknown,
): PlannedStart | AgyLaneJobStartRefusal {
  if (typeof request !== 'object' || request === null) return 'invalid-request';
  if (!validArgv(options.cliArgv) || !safeAbsolutePath(options.cliArgv[0])) return 'invalid-options';
  if (!validArgv(launcherOf(options)) || !SSH_BINARIES.includes(options.sshBin)) return 'invalid-options';
  const text = encodeAgyLaneJobRequest(request as AgyLaneJobRequestInput);
  if (text === null) return requestTooLarge(request) ? 'request-too-large' : 'invalid-request';
  const decoded = decodeAgyLaneJobRequest(text, types.isProxy);
  if (decoded === null) return 'invalid-request';
  const { hostName, start } = decoded;
  if (!HOST_NAME.test(hostName)) return 'invalid-request';
  const seconds = start.timeLimitSeconds;
  if (
    typeof seconds !== 'number' || !Number.isInteger(seconds) ||
    seconds < TIME_LIMIT_MIN_SECONDS || seconds > TIME_LIMIT_MAX_SECONDS
  ) {
    return 'invalid-request';
  }
  const hardLimitSeconds = hardLimitOf(hardLimit, seconds);
  if (hardLimitSeconds === null) return 'invalid-request';
  const directory = directoryOf(options, id);
  const ssh = agyJobSshFiles({
    directory,
    sshBin: options.sshBin,
    userConfig: options.sshUserConfig,
    systemConfig: options.sshSystemConfig,
  });
  if (ssh === null) return 'invalid-options';
  return {
    id,
    directory,
    host: hostName,
    hardLimitSeconds,
    text,
    digest: createHash('sha256').update(text).digest('hex'),
    ssh,
  };
}

function prepareArgv(options: DetachedAgyLaneJobsOptions, planned: PlannedStart): readonly string[] {
  return [
    'sh', '-c', PREPARE_SCRIPT, 'fleet-agy-job-prepare',
    options.root, planned.id, options.sshBin, planned.ssh.config.text, planned.ssh.wrapper.text,
    ...launcherOf(options),
  ];
}

function launchArgv(
  options: DetachedAgyLaneJobsOptions,
  planned: PlannedStart,
  timeoutBin: string,
): readonly string[] {
  return [
    'sh', '-c', LAUNCH_SCRIPT, 'fleet-agy-job-launch',
    planned.directory, `${options.root}/host-${planned.host}.lock`,
    ...launcherOf(options),
    'sh', '-c', WRAPPER_TEXT, 'fleet-agy-job', planned.directory, String(planned.hardLimitSeconds), timeoutBin,
    ...options.cliArgv, 'conductor', 'agy-job', 'run', '--job', planned.directory, '--digest', planned.digest,
  ];
}

/** The trusted `timeout` the prepare script found; `/usr/bin` first, then `/bin`. */
function timeoutBinOf(line: string): string | null {
  if (!line.startsWith('MADE ')) return null;
  const timeout = line.slice('MADE '.length);
  return TIMEOUT_BINARIES.includes(timeout) ? timeout : null;
}

/** The answer to a start that cannot go on: `exists` when the job is there all the same, so it is never read as refused. */
async function refusalOrExists(
  executor: CommandExecutorPort,
  options: DetachedAgyLaneJobsOptions,
  id: string,
  reason: AgyLaneJobStartRefusal,
): Promise<AgyLaneJobStartResult> {
  const directory = directoryOf(options, id);
  const run = await executor.run(
    ['sh', '-c', EXISTS_SCRIPT, 'fleet-agy-job-exists', directory],
    runOptions(options, SCRIPT_MAX_BYTES),
  );
  if (runFailed(run)) return { outcome: 'unknown' };
  if (run.stdout === 'EXISTS\n') return { outcome: 'exists', id, directory };
  return run.stdout === 'NONE\n' ? { outcome: 'refused', reason } : { outcome: 'unknown' };
}

/**
 * Starts one job, or refuses. The directory of this job id is checked before
 * the lock and every other check, so a second start of a running job answers
 * `exists` without touching the host. A start that cannot get a scope or
 * cannot make the job's ssh private removes its own new directory and refuses;
 * it never falls back to a plain child or a shared connection. A job that was
 * launched but gave no sign of life yet answers `unknown` and keeps its
 * directory, which reads as running, then as ended, unless the job comes up.
 */
export async function startAgyLaneJob(
  executor: CommandExecutorPort,
  options: DetachedAgyLaneJobsOptions,
  input: AgyLaneJobStartInput,
): Promise<AgyLaneJobStartResult> {
  const unknown: AgyLaneJobStartResult = { outcome: 'unknown' };
  try {
    const plain = snapshotPlainDataRecord(input);
    const id = idOf(plain);
    if (plain === null || id === null) return { outcome: 'refused', reason: 'invalid-request' };
    if (!safeAbsolutePath(options.root)) return { outcome: 'refused', reason: 'invalid-options' };
    const planned = planStart(options, id, plain.request, plain.hardLimitSeconds);
    if (typeof planned === 'string') return await refusalOrExists(executor, options, id, planned);
    const prepare = await executor.run(prepareArgv(options, planned), runOptions(options, SCRIPT_MAX_BYTES));
    if (runFailed(prepare)) return unknown;
    const word = strictAnswerLine(prepare.stdout);
    if (word === null) return unknown;
    if (word === 'EXISTS') return { outcome: 'exists', id: planned.id, directory: planned.directory };
    if (word === 'NOSCOPE') return { outcome: 'no-scope' };
    if (word === 'REFUSED') return { outcome: 'refused', reason: 'host-not-ready' };
    const timeoutBin = timeoutBinOf(word);
    if (timeoutBin === null) return unknown;
    if (!(await agyJobSshIsPrivate(executor, planned.directory))) {
      await executor.run(
        ['sh', '-c', REMOVE_SCRIPT, 'fleet-agy-job-remove', planned.directory],
        runOptions(options, SCRIPT_MAX_BYTES),
      );
      return { outcome: 'refused', reason: 'ssh-not-private' };
    }
    const launch = await executor.run(
      launchArgv(options, planned, timeoutBin),
      runOptions(options, SCRIPT_MAX_BYTES, { input: planned.text }),
    );
    if (runFailed(launch)) return unknown;
    const launched = strictAnswerLine(launch.stdout);
    if (launched === 'BUSY') return { outcome: 'busy' };
    if (launched === 'REFUSED') return { outcome: 'refused', reason: 'host-not-ready' };
    if (launched !== 'STARTED') return unknown;
    return { outcome: 'started', id: planned.id, directory: planned.directory };
  } catch {
    return unknown;
  }
}

// Read

type ResultRead =
  | { readonly state: 'job-absent' }
  | { readonly state: 'no-result' }
  | { readonly state: 'unknown' }
  | { readonly state: 'result'; readonly text: string };

async function readResultFile(
  executor: CommandExecutorPort,
  options: DetachedAgyLaneJobsOptions,
  directory: string,
): Promise<ResultRead> {
  const run = await executor.run(
    ['sh', '-c', RESULT_READ_SCRIPT, 'fleet-agy-job-result-read', directory],
    runOptions(options, AGY_LANE_JOB_TEXT_MAX_BYTES + 64),
  );
  if (runFailed(run)) return { state: 'unknown' };
  if (run.stdout === 'NOJOB\n') return { state: 'job-absent' };
  if (run.stdout === 'NORESULT\n') return { state: 'no-result' };
  if (run.stdout === 'OVERSIZE\n' || run.stdout === 'UNKNOWN\n') return { state: 'unknown' };
  if (run.stdout.startsWith('PRESENT\n')) return { state: 'result', text: run.stdout.slice('PRESENT\n'.length) };
  return { state: 'unknown' };
}

interface PidRead {
  readonly nowSec: number;
  readonly startedAtSec: number;
  readonly pid: 'alive' | 'dead' | 'none';
}

async function readPidState(
  executor: CommandExecutorPort,
  options: DetachedAgyLaneJobsOptions,
  directory: string,
): Promise<PidRead | null> {
  const run = await executor.run(
    ['sh', '-c', PID_READ_SCRIPT, 'fleet-agy-job-pid-read', directory],
    runOptions(options, SCRIPT_MAX_BYTES),
  );
  if (runFailed(run)) return null;
  const lines = run.stdout.split('\n');
  const nowMatch = /^NOW (\d{1,12})$/.exec(lines[0] ?? '');
  const startMatch = /^START (\d{1,12})$/.exec(lines[1] ?? '');
  const pidMatch = /^PID (alive|dead|none)$/.exec(lines[2] ?? '');
  if (nowMatch === null || startMatch === null || pidMatch === null || lines[3] !== '') return null;
  return {
    nowSec: Number(nowMatch[1]),
    startedAtSec: Number(startMatch[1]),
    pid: pidMatch[1] as PidRead['pid'],
  };
}

function finishedOrUnknown(text: string): AgyLaneJobReadResult {
  const result = decodeAgyLaneJobResult(text, types.isProxy);
  return result === null ? { outcome: 'unknown' } : { outcome: 'finished', result };
}

/**
 * Reads one job: the result first; when it is absent the pid, and when the pid
 * is dead the result once more, because a job may write it and exit between
 * the reads. Only a dead pid with no result in the second read is
 * `ended-without-result`; a directory without a pid, or with a process that
 * shows no arguments yet, counts as running for thirty seconds.
 */
export async function readAgyLaneJob(
  executor: CommandExecutorPort,
  options: DetachedAgyLaneJobsOptions,
  job: AgyLaneJobSelector,
): Promise<AgyLaneJobReadResult> {
  const unknown: AgyLaneJobReadResult = { outcome: 'unknown' };
  try {
    const id = idOf(snapshotPlainDataRecord(job));
    if (id === null || !safeAbsolutePath(options.root)) return unknown;
    const directory = directoryOf(options, id);
    const first = await readResultFile(executor, options, directory);
    if (first.state === 'job-absent') return { outcome: 'absent' };
    if (first.state === 'result') return finishedOrUnknown(first.text);
    if (first.state === 'unknown') return unknown;
    const pidState = await readPidState(executor, options, directory);
    if (pidState === null) return unknown;
    if (pidState.pid === 'alive') return { outcome: 'running' };
    if (pidState.pid === 'none') {
      if (pidState.startedAtSec === 0) return unknown;
      if (pidState.nowSec < pidState.startedAtSec + START_GRACE_SECONDS) return { outcome: 'running' };
    }
    const second = await readResultFile(executor, options, directory);
    if (second.state === 'result') return finishedOrUnknown(second.text);
    if (second.state === 'job-absent') return { outcome: 'absent' };
    if (second.state === 'no-result') return { outcome: 'ended-without-result' };
    return unknown;
  } catch {
    return unknown;
  }
}

// Stop and the latest job of one attempt

/** Creates the file `stop` in the directory of a job, but only for a job that has no result. */
export async function requestAgyLaneJobStop(
  executor: CommandExecutorPort,
  options: DetachedAgyLaneJobsOptions,
  job: AgyLaneJobSelector,
): Promise<AgyLaneJobStopResult> {
  try {
    const id = idOf(snapshotPlainDataRecord(job));
    if (id === null || !safeAbsolutePath(options.root)) return { outcome: 'unknown' };
    const run = await executor.run(
      ['sh', '-c', STOP_SCRIPT, 'fleet-agy-job-stop', directoryOf(options, id)],
      runOptions(options, SCRIPT_MAX_BYTES),
    );
    if (runFailed(run)) return { outcome: 'unknown' };
    if (run.stdout === 'NOJOB\n') return { outcome: 'absent' };
    if (run.stdout === 'HASRESULT\n') return { outcome: 'has-result' };
    if (run.stdout === 'REQUESTED\n') return { outcome: 'requested' };
    return { outcome: 'unknown' };
  } catch {
    return { outcome: 'unknown' };
  }
}

/** The job of that attempt with the highest number, comparing the numbers as numbers. */
export async function latestAgyLaneJobOf(
  executor: CommandExecutorPort,
  options: DetachedAgyLaneJobsOptions,
  attemptId: unknown,
): Promise<AgyLaneJobLatestResult> {
  const first = agyLaneJobId(attemptId, 0);
  if (first === null || !safeAbsolutePath(options.root)) return { outcome: 'unknown' };
  try {
    const run = await executor.run(
      ['sh', '-c', LATEST_SCRIPT, 'fleet-agy-job-latest', directoryOf(options, first), String(attemptId)],
      runOptions(options, SCRIPT_MAX_BYTES),
    );
    if (runFailed(run)) return { outcome: 'unknown' };
    if (run.stdout === 'NONE\n') return { outcome: 'absent' };
    const answer = /^LATEST (\d{1,16})\n$/.exec(run.stdout);
    const id = answer === null ? null : `${first.slice(0, -1)}${answer[1]}`;
    const parts = parseAgyLaneJobId(id);
    if (id === null || parts === null) return { outcome: 'unknown' };
    return { outcome: 'found', job: { id, directory: directoryOf(options, id), dispatchRevision: parts.dispatchRevision } };
  } catch {
    return { outcome: 'unknown' };
  }
}
