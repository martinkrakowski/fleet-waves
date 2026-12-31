/**
 * Base-code test proof, on the host that holds an attempt's worktree.
 *
 * One call reads the result of the private background job for a (base, head)
 * pair; when nothing has been recorded it lists the changed test files and
 * starts the job under `setsid`, answering `running` at once. The job extracts
 * the base tree with `git archive` in a private `mktemp -d` folder, installs
 * and builds there, overlays only the head's test files, and runs vitest per
 * workspace. It never touches the lane's registered worktree except to read
 * git objects, and it holds one host-wide gate slot and one host-wide lock.
 *
 * Everything that comes back from the host (file names, the result word, the
 * report lines) is parsed once at this boundary and only the decoded value is
 * used afterwards. The reader never throws.
 */

import { RECORDED_OBJECTS_GIT_ENV_VARS } from './GitClonePinning.helper.js';
import { types } from 'node:util';

import { createCodec } from '@fleet/shared';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { readGateSlotCapacity } from './GateSlotBudget.helper.js';

export type BaseTestRunAnswer =
  | { readonly state: 'judged'; readonly passing: readonly string[] }
  | { readonly state: 'not-judged'; readonly reason: string }
  | { readonly state: 'nothing-to-run' };

export interface BaseTestRunOptions {
  /** Executor of the recorded host that holds the worktree. */
  readonly executor: CommandExecutorPort;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly gitHardening: readonly string[];
  readonly gateSlot: { readonly path: string; readonly slots: number };
  /** Wall-clock budget of each of the at most three short commands; default 8000 ms. */
  readonly commandTimeoutMs?: number;
}

const COMMAND_TIMEOUT_MS = 8_000;
const MAX_FILE_NAMES_BYTES = 1024 * 1024;
const MAX_REPORT_BYTES = 8 * 1024 * 1024;
const MAX_PROTOCOL_SLACK = 4096;
const MAX_TEST_FILES = 40;
const MAX_REPORTS = 64;
const MAX_PASSING_TITLES = 500;
const LOST_AGE_SECONDS = 3000;
const SHA40 = /^[0-9a-f]{40}$/;
const FILE_PATH = /^[A-Za-z0-9._/@+()[\]-]+$/;
const RESULT_WORDS: readonly string[] = [
  'no-slot',
  'timeout',
  'setup-failed',
  'install-failed',
  'build-failed',
];

/** The state root snippet every host command uses, so all of them agree on one folder. */
const STATE_ROOT_SH = 'state=$XDG_STATE_HOME\n[ -n "$state" ] || state=$HOME/.local/state\n';

/**
 * A path the shell may use: absolute and on one line. Every command that
 * reads a path from the host asks this one check, so no two of them differ.
 */
const ABS_PATH_SH = String.raw`abs_path() {
  case $1 in
    /*) ;;
    *) return 1;;
  esac
  [ "$(printf '%s' "$1" | wc -l)" -eq 0 ] || return 1
  return 0
}
`;

/**
 * The temporary base of the host, without its trailing slashes, and the check
 * that it may be used: absolute, on one line, and without an empty or dotted
 * path segment. The base is the one the operator configured, so every command
 * of a run agrees on one folder and a path under it can be told apart from
 * every other path.
 */
const TMP_BASE_SH = String.raw`tmpbase=$FLEET_V2_GATE_TMPDIR
[ -n "$tmpbase" ] || tmpbase=$TMPDIR
[ -n "$tmpbase" ] || tmpbase=/tmp
while [ "$tmpbase" != / ] && [ "${"$"}{tmpbase%/}" != "$tmpbase" ]; do tmpbase=${"$"}{tmpbase%/}; done
tmp_base_ok() {
  abs_path "$1" || return 1
  [ "$1" != / ] || return 1
  case $1 in
    *//*|*/.|*/./*|*/..|*/../*) return 1;;
  esac
  return 0
}
`;

/** Delete the private folder `$tmp`, also when a test left a closed folder in it. */
const CLEANUP_SH = String.raw`cleanup() {
  [ -n "$tmp" ] || return 0
  rm -rf -- "$tmp" && return 0
  chmod -R u+rwX -- "$tmp"
  sleep 1
  rm -rf -- "$tmp"
}
`;

/**
 * Command 1: read the recorded word or the reports, once, in one bounded call.
 * The reports travel between NUL bytes, so every byte the runner wrote reaches
 * the reader. For a lost job it also deletes, in the background, the private
 * folder which that job recorded: the exact path, once, and never one found by
 * a search. The folder is deleted only when it is a direct child of the
 * temporary base the job recorded, so no folder outside that base, and no
 * folder of a job that recorded no base, is ever removed.
 */
export const BASE_TEST_READ_SCRIPT = String.raw`
` + STATE_ROOT_SH + ABS_PATH_SH + TMP_BASE_SH + String.raw`tmp=
` + CLEANUP_SH + String.raw`dir=$state/fleet-v2/base-tests/$1-$2
[ -d "$dir" ] || { printf 'NONE\n'; exit 0; }
if [ -f "$dir/word" ]; then
  word=
  IFS= read -r word < "$dir/word"
  case $word in
    done|no-slot|timeout|setup-failed|install-failed|build-failed) ;;
    *) printf 'WORD unknown\n'; exit 0;;
  esac
  if [ "$word" != done ]; then printf 'WORD %s\n' "$word"; exit 0; fi
  n=0
  for f in "$dir"/reports/*; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    n=$((n + 1))
    [ "$n" -le 64 ] || { printf 'DONE 65\0'; exit 0; }
  done
  printf 'DONE %d\0' "$n"
  for f in "$dir"/reports/*; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    cat -- "$f"
    printf '\0'
  done
  exit 0
fi
now=$(date +%s)
started=
if [ -f "$dir/started" ]; then IFS= read -r started < "$dir/started"; fi
case $started in ''|*[!0-9]*) started=$(stat -c %Y -- "$dir" 2>/dev/null) ;; esac
case $started in ''|*[!0-9]*) printf 'AGE unknown\n'; exit 0;; esac
age=$((now - started))
[ "$age" -lt 0 ] && age=0
if [ "$age" -gt "$3" ] && [ -f "$dir/private" ] && [ ! -L "$dir/private" ] && mv -- "$dir/private" "$dir/private.lost" 2>/dev/null; then
  tmp=
  IFS= read -r tmp < "$dir/private.lost"
  recbase=
  if [ -f "$dir/tmpbase" ] && [ ! -L "$dir/tmpbase" ]; then
    IFS= read -r recbase < "$dir/tmpbase"
  fi
  parent=${"$"}{tmp%/*}
  base=${"$"}{tmp##*/}
  suffix=${"$"}{base#fleet-base-tests.}
  removable=no
  if [ "$recbase" = "$tmpbase" ] && tmp_base_ok "$recbase" && [ "$parent" = "$recbase" ]; then
    case $base in
      fleet-base-tests.??????)
        case $suffix in
          *[!A-Za-z0-9._-]*) ;;
          *) removable=yes;;
        esac;;
    esac
  fi
  if [ "$removable" = yes ] && [ -d "$tmp" ] && [ ! -L "$tmp" ]; then
    (trap '' HUP; cleanup) </dev/null >/dev/null 2>&1 &
  fi
fi
printf 'AGE %d\n' "$age"
`;

/** Read every commit as it was recorded; the values hold no character the shell treats specially. */
const RECORDED_OBJECTS_SH = 'env ' + RECORDED_OBJECTS_GIT_ENV_VARS.join(' ');

/** Command 2: the changed paths between the two commits, NUL-separated. */
export const BASE_TEST_NAMES_SCRIPT = String.raw`wt=$1; b=$2; h=$3
shift 3
${RECORDED_OBJECTS_SH} git -C "$wt" "$@" diff --name-only -z --no-renames --diff-filter=AM "$b" "$h"
`;

/**
 * Command 3: create the result folder as the atomic lock and, only for the
 * winner, start the constant outer script detached with all streams closed. A
 * folder that cannot be made and does not exist either is a failed setup. The
 * common git directory is resolved before any folder exists, so a worktree
 * whose git directory cannot be read leaves no folder behind and starts no
 * job.
 */
const BASE_TEST_START_SCRIPT = String.raw`script=$1
shift
` + STATE_ROOT_SH + ABS_PATH_SH + String.raw`root=$state/fleet-v2/base-tests
umask 077
nl='
'
raw=$(git -C "$3" -c core.fsmonitor=false -c core.hooksPath=/dev/null rev-parse --path-format=absolute --git-common-dir 2>/dev/null && printf 'x') || { printf 'FAILED\n'; exit 0; }
common=${"$"}{raw%x}
case $common in *"$nl") ;; *) printf 'FAILED\n'; exit 0;; esac
common=${"$"}{common%"$nl"}
case $common in *"$nl"*) printf 'FAILED\n'; exit 0;; esac
abs_path "$common" || { printf 'FAILED\n'; exit 0; }
[ -d "$common" ] || { printf 'FAILED\n'; exit 0; }
mkdir -p -- "$root" 2>/dev/null || { printf 'FAILED\n'; exit 0; }
dir=$root/$1-$2
if ! mkdir -m 700 -- "$dir" 2>/dev/null; then
  if [ -d "$dir" ]; then printf 'RUNNING\n'; else printf 'FAILED\n'; fi
  exit 0
fi
setsid sh -c "$script" fleet-base-test-run "$1" "$2" "$common" "$4" "$5" "$6" "$7" "$8" </dev/null >/dev/null 2>&1 &
printf 'STARTED\n'
`;

/**
 * The outer job script. Positional arguments: base, head, the resolved common
 * git directory, gate-slot path, slots, changed files, inner script, most bytes
 * of reports to keep. It works from `/`, creates the private folder with
 * `mktemp -d` under the temporary base of the host and records that base
 * beside the private path, takes one host-wide lock and one gate slot, bounds
 * the inner work to 1500 seconds from the moment the slot is taken, and writes
 * one result word by rename.
 *
 * The `started` file is written first; without it the age is that of the folder.
 * Every end that this script sees gets a word, and only then is the private
 * folder deleted. A stopped or crashed job leaves no word on purpose, so its old
 * lock reads as `lost`. The work runs in the background, so that a signal ends
 * it (through `timeout`, which passes it on to its whole process group) before
 * the folder is deleted.
 */
export const BASE_TEST_OUTER_SCRIPT = String.raw`
` + STATE_ROOT_SH + ABS_PATH_SH + TMP_BASE_SH + String.raw`root=$state/fleet-v2/base-tests
dir=$root/$1-$2
tmp=
job=
` + CLEANUP_SH + String.raw`end() {
  printf '%s\n' "$1" > "$dir/word.tmp" && mv -f -- "$dir/word.tmp" "$dir/word"
  cleanup
  exit 0
}
stop() {
  trap '' HUP INT TERM
  if [ -n "$job" ]; then
    pkill -TERM -P "$job" || kill -TERM "$job"
    wait "$job"
  fi
  cleanup
  exit 143
}
trap stop HUP INT TERM
date +%s > "$dir/started.tmp" && mv -f -- "$dir/started.tmp" "$dir/started"
cd / || end setup-failed
common=$3
abs_path "$common" || end setup-failed
[ -d "$common" ] || end setup-failed
tmp_base_ok "$tmpbase" || end setup-failed
tmp=$(mktemp -d "$tmpbase/fleet-base-tests.XXXXXX") || end setup-failed
printf '%s\n' "$tmpbase" > "$dir/tmpbase.tmp" && mv -f -- "$dir/tmpbase.tmp" "$dir/tmpbase" || end setup-failed
printf '%s\n' "$tmp" > "$dir/private.tmp" && mv -f -- "$dir/private.tmp" "$dir/private" || end setup-failed
mkdir -p -- "$dir/reports" || end setup-failed
flock -o -w 600 -E 76 "$root/host.lock" env FLEET_V2_GATE_SLOTS="$5" FLEET_V2_GATE_WAIT_MAX_SECONDS=600 "$4" timeout -k 10 1500 sh -c "$7" fleet-base-test-inner "$common" "$1" "$2" "$tmp" "$6" "$dir" "$8" 2>"$dir/stderr" &
job=$!
wait "$job"
rc=$?
job=
case $rc in
  0) end done;;
  4) end install-failed;;
  5) end build-failed;;
  75) if [ "$(tail -n 1 -- "$dir/stderr")" = 'gate-slot: no slot within the wait limit' ]; then end no-slot; fi;;
  76) end no-slot;;
  124|137) end timeout;;
esac
[ "$rc" -gt 128 ] || end setup-failed
cleanup
`;

/**
 * The inner job script, run inside the private folder under the gate slot.
 * Descriptor 9 is closed before anything else, so a process left behind cannot
 * hold the slot. Install, build and vitest get an environment with only
 * PATH, HOME, LANG and TMPDIR.
 *
 * The file list is split at spaces with globbing off, and git reads its paths
 * literally, so every character `FILE_PATH` admits means itself. Vitest selects
 * by a part of the path, so the test files of the base are deleted before those
 * of the head come in (their snapshots stay): only a changed test can then run.
 * `./` keeps a name that starts with a dash from being read as an option. The
 * reports are cut one byte over their limit, so that the reader still refuses
 * them. Every byte of a report is kept as the runner wrote it: a line break
 * inside a report is the reader's business, never the shell's.
 */
export const BASE_TEST_INNER_SCRIPT = String.raw`exec 9>&-
set -f
umask 022
trap 'exit 143' HUP INT TERM
common=$1
tmp=$4
res=$6
work=$tmp/work
mkdir -- "$work" "$tmp/tmp" || exit 3
cd -- "$work" || exit 3
exec >"$tmp/log" 2>&1
clean() { env -i PATH="$PATH" HOME="$HOME" ${"$"}{LANG:+"LANG=$LANG"} TMPDIR="$tmp/tmp" "$@"; }
unpack() {
  GIT_LITERAL_PATHSPECS=1 ${RECORDED_OBJECTS_SH} git --git-dir="$common" -c core.fsmonitor=false -c core.hooksPath=/dev/null archive "$@" > "$tmp/tree.tar" || return 1
  tar -xf "$tmp/tree.tar" || return 1
  rm -f -- "$tmp/tree.tar"
}
ws_of() {
  dirs=$(printf '%s\n' "$1" | cut -d/ -f1,2)
  if [ "$1" != "$dirs" ] && [ -f "$work/$dirs/package.json" ]; then
    printf '%s\n' "$dirs"
  else
    printf '.\n'
  fi
}
unpack "$2" || exit 3
clean yarn install --immutable || exit 4
clean yarn build || exit 5
find . -name node_modules -prune -o -type f '(' -name '*.test.*' -o -name '*.spec.*' ')' ! -name '*.snap' -exec rm -f -- {} + || exit 3
unpack "$3" -- $5 || exit 3
wss=
for f in $5; do
  ws=$(ws_of "$f")
  case " $wss " in *" $ws "*) ;; *) wss="$wss $ws";; esac
done
i=0
left=$7
for ws in $wss; do
  files=
  for f in $5; do
    [ "$(ws_of "$f")" = "$ws" ] || continue
    [ "$ws" = . ] || f=$(printf '%s\n' "$f" | cut -d/ -f3-)
    files="$files ./$f"
  done
  i=$((i + 1))
  cd -- "$work/$ws" || exit 3
  clean "$work/node_modules/.bin/vitest" run --reporter=json --outputFile="$tmp/report-$i.json" --maxWorkers=2 --coverage.enabled=false $files
  [ -s "$tmp/report-$i.json" ] || exit 3
  head -c "$left" < "$tmp/report-$i.json" > "$tmp/report-$i.line" || exit 3
  left=$((left - $(wc -c < "$tmp/report-$i.line")))
  mv -f -- "$tmp/report-$i.line" "$res/reports/report-$i.json" || exit 3
done
exit 0
`;

/**
 * The two keys that are read of one assertion. The codec sees nothing else of
 * the report, so a field that belongs to the reporter never changes the answer.
 * A status holds no line break: the reader reads it as one line, and a report
 * that says otherwise is not a report of a test run.
 */
const ASSERTION_CODEC = createCodec(
  'base-test-assertion-v1',
  {
    kind: 'object',
    exact: true,
    fields: {
      title: { kind: 'string', maxLength: 16_384 },
      status: { kind: 'string', maxLength: 64, pattern: '[^\\r\\n]*' },
    },
  },
  { isProxy: types.isProxy },
);

interface TestResult {
  readonly title: string;
  readonly status: string;
}

type ReadOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'age'; readonly age: number }
  | { readonly kind: 'word'; readonly word: string }
  | { readonly kind: 'done'; readonly reports: readonly string[] }
  | { readonly kind: 'unreadable' };

function isTransportOk(run: CommandRunResult): boolean {
  return run.exitCode === 0 && run.signal === null && run.error === undefined && typeof run.stdout === 'string';
}

/**
 * The finished run: the count, then every report between NUL bytes. A report
 * that holds a NUL of its own, a missing trailing NUL, a count that does not
 * match the number of reports, more reports than the host may send and more
 * bytes than the reader may hold are all `unreadable`.
 */
function parseDoneOutcome(stdout: string): ReadOutcome {
  const parts = stdout.split('\0');
  if (parts.pop() !== '') {
    return { kind: 'unreadable' };
  }
  const done = /^DONE (\d{1,3})$/.exec(parts[0] ?? '');
  if (done === null) {
    return { kind: 'unreadable' };
  }
  const count = Number(done[1]);
  if (count > MAX_REPORTS || parts.length !== count + 1) {
    return { kind: 'unreadable' };
  }
  const reports = parts.slice(1);
  let bytes = 0;
  for (const report of reports) {
    bytes += Buffer.byteLength(report);
    if (bytes > MAX_REPORT_BYTES) {
      return { kind: 'unreadable' };
    }
  }
  return { kind: 'done', reports };
}

/**
 * The read answer, decoded once at the boundary. Never throws; any unknown
 * shape, extra line, count mismatch or overlong answer is `unreadable`.
 */
function parseReadOutcome(stdout: string): ReadOutcome {
  if (stdout.startsWith('DONE ')) {
    return parseDoneOutcome(stdout);
  }
  const lines = stdout.split('\n');
  if (lines.pop() !== '') {
    return { kind: 'unreadable' };
  }
  const head = lines[0];
  if (head === undefined) {
    return { kind: 'unreadable' };
  }
  if (head === 'NONE') {
    return lines.length === 1 ? { kind: 'none' } : { kind: 'unreadable' };
  }
  if (head.startsWith('AGE ')) {
    const text = head.slice(4);
    return /^\d{1,12}$/.test(text) && lines.length === 1
      ? { kind: 'age', age: Number(text) }
      : { kind: 'unreadable' };
  }
  if (head.startsWith('WORD ')) {
    const word = head.slice(5);
    return RESULT_WORDS.includes(word) && lines.length === 1
      ? { kind: 'word', word }
      : { kind: 'unreadable' };
  }
  return { kind: 'unreadable' };
}

/**
 * The changed paths, decoded once at the boundary. Accepts bounded, plain,
 * repository-relative paths only; returns null for anything else. Two commits
 * without an added or modified file give no output at all: an empty list.
 */
function changedTestFiles(stdout: string): readonly string[] | null {
  if (stdout === '') {
    return [];
  }
  if (Buffer.byteLength(stdout) > MAX_FILE_NAMES_BYTES || !stdout.endsWith('\0')) {
    return null;
  }
  const names = stdout.slice(0, -1).split('\0');
  const kept: string[] = [];
  for (const name of names) {
    if (!FILE_PATH.test(name) || name.startsWith('/')) {
      return null;
    }
    const parts = name.split('/');
    if (parts.some((part) => part === '' || part === '..')) {
      return null;
    }
    const file = parts.pop() ?? '';
    const isTest = file.includes('.test.') || file.includes('.spec.') || parts.includes('__tests__');
    if (isTest) {
      kept.push(name);
    }
  }
  return kept.length <= MAX_TEST_FILES ? kept : null;
}

/** The own key of an array-like object: `0`, `1`, ... and nothing else. */
const NUMERIC_KEY = /^(?:0|[1-9]\d*)$/;

/**
 * An object that carries an own `length` key beside numeric own keys: an
 * array in disguise, which the reporter never writes and the reader never
 * trusts where an object is declared.
 */
function isArrayLike(value: object): boolean {
  if (!Object.hasOwn(value, 'length')) {
    return false;
  }
  return Object.keys(value).some((key) => NUMERIC_KEY.test(key));
}

/** A parsed-text object: `JSON.parse` yields plain objects and arrays only. */
function isTextObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  return !isArrayLike(value);
}

/** Decode one suite; null when `assertionResults` or one of its entries is not what the reporter writes. */
function decodeSuite(suite: unknown): readonly TestResult[] | null {
  if (!isTextObject(suite) || !Array.isArray(suite['assertionResults'])) {
    return null;
  }
  const results: TestResult[] = [];
  for (const assertion of suite['assertionResults'] as readonly unknown[]) {
    if (!isTextObject(assertion)) {
      return null;
    }
    const decoded = ASSERTION_CODEC.decode({ title: assertion['title'], status: assertion['status'] });
    if (!decoded.ok) {
      return null;
    }
    results.push(decoded.value);
  }
  return results;
}

/**
 * Decode one report line; null when unreadable. The transport decodes host
 * bytes with replacement, so a replacement character in a report may stand
 * for invalid UTF-8 anywhere, also in a field the reader ignores.
 */
function decodeReport(line: string): readonly TestResult[] | null {
  if (line.includes('\uFFFD')) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isTextObject(parsed) || !Array.isArray(parsed['testResults'])) {
    return null;
  }
  const results: TestResult[] = [];
  for (const suite of parsed['testResults'] as readonly unknown[]) {
    const decoded = decodeSuite(suite);
    if (decoded === null) {
      return null;
    }
    for (const result of decoded) {
      results.push(result);
    }
  }
  return results;
}

/** The answer of a finished job. Reports in which no test passed or failed prove nothing. */
function answerFromReports(reports: readonly string[]): BaseTestRunAnswer {
  const passed = new Set<string>();
  const failed = new Set<string>();
  for (const line of reports) {
    const results = decodeReport(line);
    if (results === null) {
      return refused('report-unreadable');
    }
    // Titles travel as plain text, never as object keys.
    for (const { title, status } of results) {
      if (status === 'passed') {
        passed.add(title);
      } else if (status === 'failed') {
        failed.add(title);
      }
    }
  }
  if (passed.size + failed.size === 0) {
    return refused('no-tests-ran');
  }
  const passing: string[] = [];
  for (const title of passed) {
    if (failed.has(title)) {
      continue;
    }
    passing.push(title);
    if (passing.length >= MAX_PASSING_TITLES) {
      break;
    }
  }
  return { state: 'judged', passing };
}

function refused(reason: string): BaseTestRunAnswer {
  return { state: 'not-judged', reason };
}

type CommandRunner = (argv: readonly string[], maxBufferBytes: number) => Promise<CommandRunResult | null>;

/** Command 1: decode the recorded status; `none` means no folder exists yet. */
async function readRecorded(
  base: string,
  head: string,
  run: CommandRunner,
): Promise<{ readonly kind: 'answer'; readonly answer: BaseTestRunAnswer } | { readonly kind: 'none' }> {
  const read = await run(
    ['sh', '-c', BASE_TEST_READ_SCRIPT, 'fleet-base-tests-read', base, head, String(LOST_AGE_SECONDS)],
    MAX_REPORT_BYTES + MAX_PROTOCOL_SLACK,
  );
  if (read === null) {
    return { kind: 'answer', answer: refused('host-unanswered') };
  }
  if (read.errorCode === 'max-buffer') {
    return { kind: 'answer', answer: refused('report-unreadable') };
  }
  if (!isTransportOk(read)) {
    return { kind: 'answer', answer: refused('host-unanswered') };
  }
  const outcome = parseReadOutcome(read.stdout);
  if (outcome.kind === 'none') {
    return { kind: 'none' };
  }
  if (outcome.kind === 'word') {
    return { kind: 'answer', answer: refused(outcome.word) };
  }
  if (outcome.kind === 'age') {
    return { kind: 'answer', answer: refused(outcome.age > LOST_AGE_SECONDS ? 'lost' : 'running') };
  }
  if (outcome.kind === 'unreadable') {
    return { kind: 'answer', answer: refused('report-unreadable') };
  }
  return { kind: 'answer', answer: answerFromReports(outcome.reports) };
}

/** Commands 2 and 3: list changed test files, then create the lock and start the job. */
async function listAndStart(
  options: BaseTestRunOptions,
  base: string,
  head: string,
  run: CommandRunner,
): Promise<BaseTestRunAnswer> {
  const names = await run(
    [
      'sh', '-c', BASE_TEST_NAMES_SCRIPT, 'fleet-base-tests-names',
      options.worktreePath, base, head, ...options.gitHardening,
    ],
    MAX_FILE_NAMES_BYTES + 1,
  );
  if (names === null) {
    return refused('host-unanswered');
  }
  if (names.errorCode === 'max-buffer') {
    return refused('files-unsupported');
  }
  if (!isTransportOk(names)) {
    return refused('host-unanswered');
  }
  const files = changedTestFiles(names.stdout);
  if (files === null) {
    return refused('files-unsupported');
  }
  if (files.length === 0) {
    return { state: 'nothing-to-run' };
  }
  const gateSlot = options.gateSlot;
  const start = await run(
    [
      'sh', '-c', BASE_TEST_START_SCRIPT, 'fleet-base-tests-start',
      BASE_TEST_OUTER_SCRIPT, base, head, options.worktreePath,
      gateSlot.path, String(readGateSlotCapacity(gateSlot.slots)), files.join(' '), BASE_TEST_INNER_SCRIPT, String(MAX_REPORT_BYTES + 1),
    ],
    4096,
  );
  if (start === null || !isTransportOk(start)) {
    return refused('host-unanswered');
  }
  const line = start.stdout.trim();
  if (line === 'FAILED') {
    return refused('setup-failed');
  }
  return line === 'RUNNING' || line === 'STARTED'
    ? refused('running')
    : refused('host-unanswered');
}

/**
 * One reader for one recorded host, base commit and gate slot. Never throws:
 * every transport failure is `not-judged` with `host-unanswered`, and every
 * decoded failure carries its own fixed reason.
 */
export function createBaseTestReader(
  options: BaseTestRunOptions,
): (headSha: string) => Promise<BaseTestRunAnswer> {
  const execOptions: CommandRunOptions = {
    timeoutMs: options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS,
  };
  const run: CommandRunner = async (argv, maxBufferBytes) => {
    try {
      return await options.executor.run(argv, { ...execOptions, maxBufferBytes });
    } catch {
      return null;
    }
  };

  return async (headSha: string): Promise<BaseTestRunAnswer> => {
    try {
      const base = options.baseCommit;
      if (!SHA40.test(base) || !SHA40.test(headSha)) {
        return refused('commits-unsupported');
      }
      if (base === headSha) {
        return { state: 'nothing-to-run' };
      }
      const recorded = await readRecorded(base, headSha, run);
      if (recorded.kind === 'answer') {
        return recorded.answer;
      }
      return await listAndStart(options, base, headSha, run);
    } catch {
      return refused('host-unanswered');
    }
  };
}
