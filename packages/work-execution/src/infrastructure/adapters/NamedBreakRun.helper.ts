/**
 * Named-break proof, on the host that holds a lane's worktree: the host-side
 * sibling of `BaseTestRun.helper.ts`.
 *
 * One call reads the result of the private background job for a (head, breaks)
 * pair; when nothing has been recorded it starts the job under `setsid`,
 * answering `running` at once. The job extracts only the head tree with
 * `git archive` in a private `mktemp -d` folder, installs and builds there,
 * and for every break the brief declares runs the named test file on the
 * unchanged extract, writes the finished file text the reader computed, runs
 * the named test file again, and restores the file. It never touches the
 * lane's registered worktree except to read git objects, and it holds one
 * host-wide gate slot and one host-wide lock in its own subfolder, so
 * base-test and named-break jobs never collide.
 *
 * Everything that comes back from the host is parsed once at this boundary and
 * only the decoded value is used afterwards. The reader never throws.
 */

import { createHash } from 'node:crypto';

import {
  checkNamedBreakAgainstSource,
  judgeNamedBreak,
  parseNamedBreaks,
} from '@fleet/evidence-and-acceptance';
import type { NamedBreakRunObservation, NamedBreakRunStatus, NamedBreakSpec } from '@fleet/evidence-and-acceptance';

import { readGateSlotCapacity } from './GateSlotBudget.helper.js';
import { CLONE_GIT_CONFIG_PINS, RECORDED_OBJECTS_GIT_ENV_VARS } from './GitClonePinning.helper.js';
import {
  ABS_PATH_SH,
  COMMAND_TIMEOUT_MS,
  COMMON_GIT_DIR_SH,
  decodeReport,
  FILE_PATH,
  isTransportOk,
  JOB_END_SH,
  JOB_SETUP_SH,
  JOB_WAIT_SH,
  MAX_PROTOCOL_SLACK,
  MAX_REPORT_BYTES,
  parseReadOutcome,
  READ_RESULT_SH,
  SHA40,
  STATE_ROOT_SH,
  TMP_BASE_SH,
  UNPACK_SH,
  WORKSPACE_OF_SH,
} from './HostTestProof.helper.js';
import type { ReportFields } from './HostTestProof.helper.js';

import type { CommandExecutorPort, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';

export interface NamedBreakEntry {
  readonly testTitle: string;
  readonly verdict: 'proves' | 'vacuous' | 'inconclusive';
  readonly detail?: string;
}

export type NamedBreakRunAnswer =
  | { readonly state: 'judged'; readonly entries: readonly NamedBreakEntry[] }
  | { readonly state: 'not-judged'; readonly reason: string }
  | { readonly state: 'nothing-to-run' };

export interface NamedBreakRunOptions {
  /** Executor of the recorded host that holds the worktree. */
  readonly executor: CommandExecutorPort;
  readonly worktreePath: string;
  /** The brief markdown whose `## Named breaks` section this reader runs. */
  readonly briefMarkdown: string;
  /** The owned paths every break's owned file must be covered by. */
  readonly ownedPaths: readonly string[];
  readonly gateSlot: { readonly path: string; readonly slots: number };
  /** Wall-clock budget of each short command; default 8000 ms. */
  readonly commandTimeoutMs?: number;
}

/** The most bytes a `git show` of one owned file may return. */
const MAX_SOURCE_BYTES = 1024 * 1024;

/**
 * Command 1: read the recorded word or the reports, once, in one bounded call.
 * A folder without a word belongs to a job that runs, or to one that died. The
 * job and its work hold the lock of their key for as long as they live, so the
 * lock alone tells the two apart: no age does.
 */
const NAMED_BREAK_READ_SCRIPT = STATE_ROOT_SH + String.raw`dir=$state/fleet-v2/named-breaks/$1-$2
` + READ_RESULT_SH + String.raw`if flock -n "$dir.lock" true; then printf 'NONE\n'; else printf 'RUNNING\n'; fi
`;

/**
 * Command 2: take the lock of this key, stage the breaks that arrive on
 * standard input (for each: one line with the two paths and the length of the
 * changed text, then that text) and start the constant outer script detached.
 * The job inherits the lock on descriptor 8, so there is no moment between the
 * two at which another call could take it. Whoever gets the lock and finds a
 * folder without a word has found a dead job: its staging is cleared, and the
 * private folder that job recorded is handed on for deletion. The record is
 * read only when the folder is no symbolic link and never leaves its place, so
 * a job that dies early loses nothing.
 */
const NAMED_BREAK_START_SCRIPT = String.raw`script=$1
shift
` + STATE_ROOT_SH + ABS_PATH_SH + String.raw`root=$state/fleet-v2/named-breaks
umask 077
` + COMMON_GIT_DIR_SH + String.raw`answer() { printf '%s\n' "$1"; exit 0; }
mkdir -p -- "$root" || answer FAILED
dir=$root/$1-$2
command exec 8>>"$dir.lock" || answer FAILED
flock -n 8 || answer RUNNING
[ ! -f "$dir/word" ] || answer RUNNING
old=
[ -L "$dir" ] || [ ! -f "$dir/private" ] || IFS= read -r old < "$dir/private" || old=
clear_run() {
  if [ -n "$old" ]; then
    rm -rf -- "$dir/meta" "$dir/payload" "$dir/reports" "$dir/sweep-refused"
  else
    rm -rf -- "$dir"
  fi
}
clear_run
[ -d "$dir" ] || mkdir -m 700 -- "$dir" || answer FAILED
mkdir -m 700 -- "$dir/meta" "$dir/payload" "$dir/reports" || answer FAILED
i=0
while [ "$i" -lt "$6" ]; do
  i=$((i + 1))
  IFS=' ' read -r owned test_file len &&
    printf '%s %s\n' "$owned" "$test_file" > "$dir/meta/$i" &&
    head -c "$len" > "$dir/payload/$i" &&
    [ "$(wc -c < "$dir/payload/$i")" -eq "$len" ] &&
    IFS= read -r _ || { clear_run; answer FAILED; }
done
setsid sh -c "$script" fleet-named-break-run "$1" "$2" "$common" "$4" "$5" "$6" "$7" "$8" "$old" "$3" </dev/null >/dev/null 2>&1 &
answer STARTED
`;

/**
 * The one removal of a private folder, for the job's own and for one that a
 * dead job left. `ours` is its check, and `cleanup` itself asks it, so no
 * value of `$tmp` from anywhere else can reach `rm`: a direct child of the
 * temporary base with the name pattern of this script, no link, a folder of
 * this user when it is there, and neither the worktree, the git directory nor
 * a folder above one of them. The base must be open to this user, or a folder
 * in it would only seem to be gone. `$tmp` is always set once, to a whole path.
 * A folder that a test closed is opened and deleted in a second try.
 */
const REMOVE_SH = String.raw`ours() {
  [ "${"$"}{1%/*}" = "$tmpbase" ] && [ -x "$tmpbase" ] && [ ! -L "$1" ] || return 1
  case ${"$"}{1##*/} in *[!A-Za-z0-9.-]*) return 1;; fleet-named-breaks.??????) ;; *) return 1;; esac
  [ -e "$1" ] || return 0
  [ -d "$1" ] && [ -O "$1" ] || return 1
  real=$(realpath -- "$1") || return 1
  for kept in "$worktree" "$gitdir"; do
    kept=$(realpath -m -- "$kept") || return 1
    case $kept/ in "$real"/*) return 1;; esac
  done
}
cleanup() {
  [ -n "$tmp" ] && ours "$tmp" && [ -e "$tmp" ] || return 0
  rm -rf -- "$tmp" && return 0
  chmod -R u+rwX -- "$tmp"
  sleep 1
  rm -rf -- "$tmp"
}
`;

/**
 * Sweep the folders that dead jobs of other keys left.
 *
 * `sweep` looks at no more than 64 other keys in one job, and every key counts,
 * whatever its state. The file `position` holds the last key looked at; the
 * next sweep starts behind it and wraps around, so no number of keys that
 * cannot be swept hides a later one. The position is written by rename and
 * before the key is looked at, so a key at which a job dies does not stop the
 * next one either. A missing or damaged position means the first key, and so
 * does anything that is not a plain file of this user; the next write replaces
 * it. A folder there is removed only when it is empty. Otherwise it stays, and
 * the file `sweep-refused` of the job says so. One job sweeps at a time; another one goes on without a sweep. Keys have one length
 * and only hexadecimal digits, so the order of their names is the same everywhere.
 *
 * `sweep_key` works under the lock of its key. It clears a record only when
 * the folder is gone, and touches neither the word nor the reports.
 */
const SWEEP_SH = String.raw`is_key() {
  [ "${"$"}{#1}" -eq 105 ] || return 1
  case $1 in *[!0-9a-f-]*) return 1;; esac
}
sweep_key() (
  flock -n 6 || exit 0
  [ ! -L "$1" ] && [ -f "$1/private" ] && [ ! -L "$1/private" ] || exit 0
  IFS= read -r left < "$1/private" && ours "$left" || exit 0
  tmp=$left
  cleanup
  [ -e "$tmp" ] || rm -f -- "$1/private"
) 6>>"$1.lock"
sweep() {
  last=
  if [ -d "$root/position" ] && [ ! -L "$root/position" ]; then
    rmdir -- "$root/position" || printf 'position is a folder that could not be removed\n' > "$dir/sweep-refused"
  elif [ -f "$root/position" ] && [ ! -L "$root/position" ] && [ -O "$root/position" ]; then
    last=$(head -c 106 -- "$root/position")
  fi
  is_key "$last" || last=
  looked=0
  for part in behind before; do
    for key in "$root"/*-*; do
      name=${"$"}{key##*/}
      is_key "$name" && [ "$key" != "$dir" ] || continue
      where=before
      [ ! "$name" \> "$last" ] || where=behind
      [ "$where" = "$part" ] || continue
      [ "$looked" -lt 64 ] || return 0
      looked=$((looked + 1))
      printf '%s\n' "$name" > "$dir/position.tmp" && mv -fT -- "$dir/position.tmp" "$root/position"
      sweep_key "$key"
    done
  done
}
`;

/**
 * The outer job script. Positional arguments: head, breaks digest, the resolved
 * common git directory, gate-slot path, slots, break count, inner script, most
 * bytes of reports to keep, the private folder a dead job of this key left, if
 * any, and the worktree, which is only compared with what is deleted. It works
 * from `/`, first deletes that folder and sweeps those of other keys, then
 * records its own private folder, takes one host-wide lock and one gate slot,
 * bounds the inner work to 1500 seconds from the moment the slot is taken, and
 * writes one result word by rename. A stopped or crashed job leaves no word on
 * purpose: the next call runs it again.
 */
const NAMED_BREAK_OUTER_SCRIPT = STATE_ROOT_SH + ABS_PATH_SH + TMP_BASE_SH + String.raw`root=$state/fleet-v2/named-breaks
dir=$root/$1-$2
gitdir=$3
worktree=${"$"}{10}
tmp=
job=
` + REMOVE_SH + JOB_END_SH + JOB_SETUP_SH + SWEEP_SH + String.raw`if ours "$9"; then
  tmp=$9
  cleanup
fi
tmp=
if command exec 7>>"$root/sweep.lock" && flock -n 7; then sweep; fi
exec 7>&-
tmp=$(mktemp -d "$tmpbase/fleet-named-breaks.XXXXXX") || end setup-failed
printf '%s\n' "$tmp" > "$dir/private.tmp" && mv -f -- "$dir/private.tmp" "$dir/private" || end setup-failed
flock -o -w 600 -E 76 "$root/host.lock" env FLEET_V2_GATE_SLOTS="$5" FLEET_V2_GATE_WAIT_MAX_SECONDS=600 "$4" timeout -k 10 1500 sh -c "$7" fleet-named-break-inner "$common" "$1" "$tmp" "$6" "$dir" "$8" 2>"$dir/stderr" &
` + JOB_WAIT_SH;

/**
 * The inner job script, run inside the private folder under the gate slot.
 * Descriptor 9 is closed before anything else, so a process left behind cannot
 * hold the slot. Install, build and vitest get an environment with only PATH,
 * HOME, LANG and TMPDIR, and not the lock of this key.
 *
 * `timeout` puts a test run in a process group of its own, out of reach of the
 * limit on the whole work, so the run is a background child which the trap
 * ends. The trap asks the job table of the shell when it can be written: only a
 * child that the shell still lists as running gets a signal, so a stop between
 * the start of a run and the next line ends that run, and the number of a run
 * that was already waited for is never used again. When the list cannot be
 * written it falls back to a run that has not been waited for, and the trap
 * marks the signalled run as waited so it is stopped only once. The signal goes
 * to the run and then to the group that its `timeout` made: a `timeout` that is
 * stopped between its fork and noting its child ends without passing the signal
 * on. The number of that group is the recorded number of the run, and the shell
 * collects no child between the two signals, so nobody else can have it; before
 * the group exists the second signal reaches nothing. Both are sent once more
 * after a short pause so a wrapper that has only just started does not lose
 * them. A test run stopped at its limit before it wrote a report
 * counts as a report without tests. The changed text goes into a plain file
 * only: with a link anywhere on its path the write would leave the private
 * folder. The path is checked again before the file is restored, because a test
 * ran in between. Each report follows a line with its break, its kind and the
 * word of its run, and the reports are cut one byte over the reader's limit, so
 * that the reader still refuses them.
 */
const NAMED_BREAK_INNER_SCRIPT = String.raw`exec 9>&-
set -f
umask 022
pre=
waited=
running() {
  if jobs -l > "$tmp/jobs"; then
    while IFS= read -r line; do
      case $line in *" $! Running"*) return 0;; esac
    done < "$tmp/jobs"
    return 1
  fi
  [ -n "$!" ] && [ "$!" != "$waited" ]
}
stop_run() { kill -TERM "$!" && kill -TERM "-$!"; }
trap 'if running; then stop_run; waited=$!; sleep 0.05; if running; then stop_run; fi; wait "$!"; fi
exit 143' HUP INT TERM
common=$1
tmp=$3
res=$5
left=$6
work=$tmp/work
mkdir -- "$work" "$tmp/tmp" || exit 3
cd -- "$work" || exit 3
exec >"$tmp/log" 2>&1
clean() { $pre env -i PATH="$PATH" HOME="$HOME" ${"$"}{LANG:+"LANG=$LANG"} TMPDIR="$tmp/tmp" "$@" 8>&-; }
` + UNPACK_SH + WORKSPACE_OF_SH + String.raw`plain_file() (
  path=$work
  IFS=/
  for part in $1; do
    path=$path/$part
    [ ! -L "$path" ] || exit 1
  done
  [ -f "$path" ]
)
run_test() {
  report=$tmp/report-$i-$1.json
  ws=$(ws_of "$test_file")
  file=$test_file
  [ "$ws" = . ] || file=$(printf '%s\n' "$file" | cut -d/ -f3-)
  cd -- "$work/$ws" || exit 3
  pre=exec clean timeout -k 10 300 "$work/node_modules/.bin/vitest" run --reporter=json --outputFile="$report" --maxWorkers=2 --coverage.enabled=false "./$file" &
  run=$!
  wait "$run"
  rc=$?
  waited=$run
  cd -- "$work" || exit 3
  case $rc in
    0) word=pass;;
    1) word=fail;;
    124|137) word=timeout; [ -s "$report" ] || printf '{"testResults":[]}' > "$report";;
    *) word=error;;
  esac
  [ -s "$report" ] || exit 3
  head -c "$left" < "$report" > "$tmp/report.cut" || exit 3
  left=$((left - $(wc -c < "$tmp/report.cut")))
  { printf '%s-%s %s\n' "$i" "$1" "$word" && cat -- "$tmp/report.cut"; } > "$res/reports/$i-$1" || exit 3
}
unpack "$2" || exit 3
clean yarn install --immutable || exit 4
clean yarn build || exit 5
i=0
while [ "$i" -lt "$4" ]; do
  i=$((i + 1))
  IFS=' ' read -r owned test_file < "$res/meta/$i" || exit 3
  run_test before
  plain_file "$owned" && cat -- "$res/payload/$i" > "$work/$owned" || exit 3
  run_test after
  plain_file "$owned" && unpack "$2" -- "$owned" || exit 3
done
exit 0
`;

/** Every key the JSON reporter of vitest writes; a report with any other key is refused. */
const REPORT_FIELDS: ReportFields = {
  report: {
    numTotalTestSuites: 'number',
    numPassedTestSuites: 'number',
    numFailedTestSuites: 'number',
    numPendingTestSuites: 'number',
    numTotalTests: 'number',
    numPassedTests: 'number',
    numFailedTests: 'number',
    numPendingTests: 'number',
    numTodoTests: 'number',
    snapshot: 'object',
    startTime: 'number',
    success: 'boolean',
    testResults: 'array',
    coverageMap: 'object',
  },
  suite: {
    assertionResults: 'array',
    startTime: 'number',
    endTime: 'number',
    status: 'string',
    message: 'string',
    name: 'string',
  },
  assertion: {
    ancestorTitles: 'array',
    fullName: 'string',
    status: 'string',
    title: 'string',
    duration: 'number',
    failureMessages: 'array',
    location: 'object',
    meta: 'object',
    tags: 'array',
  },
};

/** The line before each report: break index, kind, and the word of that test run. */
const RUN_LINE = /^([1-9]\d?-(?:before|after)) (pass|fail|error|timeout)\n/;

function refused(reason: string): NamedBreakRunAnswer {
  return { state: 'not-judged', reason };
}

/** One recorded test run as `judgeNamedBreak` reads it; null when its report is unreadable. */
function observationOf(status: string, report: string, testTitle: string): NamedBreakRunObservation | null {
  const results = decodeReport(report, REPORT_FIELDS);
  if (results === null) {
    return null;
  }
  const named = results.find(({ title }) => title === testTitle)?.status;
  return {
    status: status as NamedBreakRunStatus,
    namedTestOutcome: named === 'passed' || named === 'failed' ? named : 'missing',
    otherTestsFailed: results.some((result) => result.title !== testTitle && result.status === 'failed'),
  };
}

/** The answer of a finished job: exactly one readable report before and after each break. */
function answerFromReports(reports: readonly string[], breaks: readonly NamedBreakSpec[]): NamedBreakRunAnswer {
  const runs = new Map<string, { readonly status: string; readonly report: string }>();
  for (const text of reports) {
    const line = RUN_LINE.exec(text);
    if (line === null) {
      return refused('unreadable');
    }
    runs.set(line[1], { status: line[2], report: text.slice(line[0].length) });
  }
  if (reports.length !== breaks.length * 2) {
    return refused('unreadable');
  }
  const entries: NamedBreakEntry[] = [];
  for (const [index, { testTitle }] of breaks.entries()) {
    const [before, after] = ['before', 'after'].map((kind) => {
      const run = runs.get(`${index + 1}-${kind}`);
      return run === undefined ? null : observationOf(run.status, run.report, testTitle);
    });
    if (!before || !after) {
      return refused('unreadable');
    }
    const { verdict, reason } = judgeNamedBreak(before, after);
    entries.push({ testTitle, verdict, detail: reason });
  }
  return { state: 'judged', entries };
}

type CommandRunner = (argv: readonly string[], maxBufferBytes: number, input?: string) => Promise<CommandRunResult | null>;

/** Command 1: the recorded answer, or null when there is no result and no job. */
async function readRecorded(
  headSha: string,
  digest: string,
  breaks: readonly NamedBreakSpec[],
  run: CommandRunner,
): Promise<NamedBreakRunAnswer | null> {
  const read = await run(
    ['sh', '-c', NAMED_BREAK_READ_SCRIPT, 'fleet-named-breaks-read', headSha, digest],
    MAX_REPORT_BYTES + MAX_PROTOCOL_SLACK,
  );
  if (read?.errorCode === 'max-buffer') {
    return refused('unreadable');
  }
  if (read === null || !isTransportOk(read)) {
    return refused('host-unanswered');
  }
  if (read.stdout === 'RUNNING\n') {
    return refused('running');
  }
  const outcome = parseReadOutcome(read.stdout);
  switch (outcome.kind) {
    case 'none':
      return null;
    case 'word':
      return refused(outcome.word);
    case 'done':
      return answerFromReports(outcome.reports, breaks);
    default:
      return refused('unreadable');
  }
}

/** One break as the start command reads it, or the answer that refuses it. */
async function stagedBreak(
  options: NamedBreakRunOptions,
  spec: NamedBreakSpec,
  headSha: string,
  run: CommandRunner,
): Promise<string | NamedBreakRunAnswer> {
  const show = await run(
    [
      'env', ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git', '-C', options.worktreePath, ...CLONE_GIT_CONFIG_PINS,
      'show', '--no-textconv', `${headSha}:${spec.ownedFile}`,
    ],
    MAX_SOURCE_BYTES,
  );
  if (show?.errorCode === 'max-buffer') {
    return refused('unreadable');
  }
  if (show === null || show.signal !== null || show.error !== undefined) {
    return refused('host-unanswered');
  }
  // The transport decodes bytes with replacement: such a text is not the file.
  if (show.exitCode !== 0 || show.stdout.includes('\0') || show.stdout.includes('\uFFFD')) {
    return refused('unreadable');
  }
  const changed = checkNamedBreakAgainstSource(spec, options.ownedPaths, show.stdout);
  return changed.ok
    ? `${spec.ownedFile} ${spec.testFile} ${Buffer.byteLength(changed.sourceText)}\n${changed.sourceText}\n`
    : refused('unreadable');
}

/** Commands 2 and 3: fetch and change every source, then take the lock and start the job. */
async function stageAndStart(
  options: NamedBreakRunOptions,
  breaks: readonly NamedBreakSpec[],
  headSha: string,
  digest: string,
  run: CommandRunner,
): Promise<NamedBreakRunAnswer> {
  let input = '';
  for (const spec of breaks) {
    const staged = await stagedBreak(options, spec, headSha, run);
    if (typeof staged !== 'string') {
      return staged;
    }
    input += staged;
  }
  const start = await run(
    [
      'sh', '-c', NAMED_BREAK_START_SCRIPT, 'fleet-named-breaks-start',
      NAMED_BREAK_OUTER_SCRIPT, headSha, digest, options.worktreePath,
      options.gateSlot.path, String(readGateSlotCapacity(options.gateSlot.slots)), String(breaks.length),
      NAMED_BREAK_INNER_SCRIPT, String(MAX_REPORT_BYTES + 1),
    ],
    4096,
    input,
  );
  const line = start !== null && isTransportOk(start) ? start.stdout : '';
  if (line === 'FAILED\n') {
    return refused('setup-failed');
  }
  return refused(line === 'RUNNING\n' || line === 'STARTED\n' ? 'running' : 'host-unanswered');
}

/**
 * One reader for one recorded host, brief, set of owned paths and gate slot.
 * Never throws: every transport failure is `not-judged` with
 * `host-unanswered`, and every decoded failure carries its own fixed reason.
 */
export function createNamedBreakReader(
  options: NamedBreakRunOptions,
): (headSha: string) => Promise<NamedBreakRunAnswer> {
  const run: CommandRunner = async (argv, maxBufferBytes, input) => {
    try {
      const timeoutMs = options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
      return await options.executor.run(argv, { timeoutMs, maxBufferBytes, ...(input === undefined ? {} : { input }) });
    } catch {
      return null;
    }
  };

  return async (headSha: string): Promise<NamedBreakRunAnswer> => {
    try {
      if (!SHA40.test(headSha)) {
        return refused('commits-unsupported');
      }
      const parsed = parseNamedBreaks(options.briefMarkdown);
      if (!parsed.ok || parsed.breaks.some((spec) => !FILE_PATH.test(spec.ownedFile) || !FILE_PATH.test(spec.testFile))) {
        return refused('breaks-unreadable');
      }
      if (parsed.breaks.length === 0) {
        return { state: 'nothing-to-run' };
      }
      // The owned paths belong to the key: another set of paths is another job,
      // and its start checks every break again. Their order does not matter; they
      // are sorted by code unit, so that the key is the same in every locale.
      const owned = [...new Set(options.ownedPaths)].sort((a, b) => (a < b ? -1 : 1));
      const digest = createHash('sha256')
        .update(JSON.stringify([parsed.breaks, owned]))
        .digest('hex');
      return await readRecorded(headSha, digest, parsed.breaks, run)
        ?? await stageAndStart(options, parsed.breaks, headSha, digest, run);
    } catch {
      return refused('host-unanswered');
    }
  };
}
