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

import { types } from 'node:util';

import { createCodec } from '@fleet/shared';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';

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

/** Command 1: read the recorded word or the reports, once, in one bounded call. */
export const BASE_TEST_READ_SCRIPT = String.raw`
` + STATE_ROOT_SH + String.raw`dir=$state/fleet-v2/base-tests/$1-$2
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
    [ "$n" -le 64 ] || { printf 'DONE 65\n'; exit 0; }
  done
  printf 'DONE %d\n' "$n"
  for f in "$dir"/reports/*; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    tr -d '\r\n' < "$f"
    printf '\n'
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
printf 'AGE %d\n' "$age"
`;

/** Command 2: the changed paths between the two commits, NUL-separated. */
const BASE_TEST_NAMES_SCRIPT = String.raw`wt=$1; b=$2; h=$3
shift 3
git -C "$wt" "$@" diff --name-only -z --no-renames --diff-filter=AM "$b" "$h"
`;

/**
 * Command 3: create the result folder as the atomic lock and, only for the
 * winner, start the constant outer script detached with all streams closed.
 */
const BASE_TEST_START_SCRIPT = String.raw`script=$1
shift
` + STATE_ROOT_SH + String.raw`root=$state/fleet-v2/base-tests
umask 077
mkdir -p -- "$root" 2>/dev/null || { printf 'RUNNING\n'; exit 0; }
dir=$root/$1-$2
if ! mkdir -m 700 -- "$dir" 2>/dev/null; then printf 'RUNNING\n'; exit 0; fi
setsid sh -c "$script" fleet-base-test-run "$@" </dev/null >/dev/null 2>&1 &
printf 'STARTED\n'
`;

/**
 * The outer job script. Positional arguments: base, head, worktree, gate-slot
 * path, slots, changed files, inner script. It works from `/`, resolves the
 * common git dir once, creates the private folder with `mktemp -d`, takes one
 * host-wide lock and one gate slot, bounds the inner work to 1500 seconds from
 * the moment the slot is taken, and writes one result word by rename.
 *
 * The `started` file is written first; its age decays to the folder's mtime if
 * the job crashed before that. A word is deliberately not written for an
 * unexpected crash, so an old lock without one reads as `lost`.
 */
export const BASE_TEST_OUTER_SCRIPT = String.raw`
` + STATE_ROOT_SH + String.raw`root=$state/fleet-v2/base-tests
dir=$root/$1-$2
inner=$7
tmp=
fin() { printf '%s\n' "$1" > "$dir/word.tmp" && mv -f -- "$dir/word.tmp" "$dir/word"; }
cleanup() { [ -z "$tmp" ] || rm -rf -- "$tmp"; }
trap 'cleanup; exit 143' HUP INT TERM
(date +%s > "$dir/started.tmp" && mv -f -- "$dir/started.tmp" "$dir/started")
cd / || { fin setup-failed; exit 0; }
common=$(git -C "$3" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
if [ -z "$common" ]; then fin setup-failed; exit 0; fi
tmpbase=$FLEET_V2_GATE_TMPDIR
[ -n "$tmpbase" ] || tmpbase=$TMPDIR
[ -n "$tmpbase" ] || tmpbase=/tmp
tmp=$(mktemp -d "$tmpbase/fleet-base-tests.XXXXXX") || { fin setup-failed; exit 0; }
mkdir -p -- "$dir/reports" 2>/dev/null || { cleanup; fin setup-failed; exit 0; }
flock -o -w 600 -E 76 "$root/host.lock" env FLEET_V2_GATE_SLOTS="$5" FLEET_V2_GATE_WAIT_MAX_SECONDS=600 "$4" timeout -k 10 1500 sh -c "$inner" fleet-base-test-inner "$common" "$1" "$2" "$tmp" "$6" "$dir" 2>"$dir/stderr"
rc=$?
last=
if [ -f "$dir/stderr" ]; then last=$(tail -n 1 -- "$dir/stderr"); fi
if [ "$rc" -eq 76 ] || { [ "$rc" -eq 75 ] && [ "$last" = 'gate-slot: no slot within the wait limit' ]; }; then
  fin no-slot
elif [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
  fin timeout
elif [ "$rc" -eq 0 ]; then
  fin done
elif [ "$rc" -eq 3 ]; then
  fin setup-failed
elif [ "$rc" -eq 4 ]; then
  fin install-failed
elif [ "$rc" -eq 5 ]; then
  fin build-failed
fi
cleanup
exit 0
`;

/**
 * The inner job script, run inside the private folder under the gate slot.
 * Descriptor 9 is closed before anything else, so a process left behind cannot
 * hold the slot. Install, build and vitest get an environment with only
 * PATH, HOME, LANG and TMPDIR.
 */
export const BASE_TEST_INNER_SCRIPT = String.raw`exec 9>&-
set -f
GIT_LITERAL_PATHSPECS=1
export GIT_LITERAL_PATHSPECS
tmp=$4
res=$6
cd -- "$tmp" || exit 3
exec >"$tmp/log" 2>&1
cleanup() { rm -rf -- "$tmp"; }
trap 'cleanup; exit 143' HUP INT TERM
if [ -n "$LANG" ]; then
  clean() { env -i PATH="$PATH" HOME="$HOME" LANG="$LANG" TMPDIR="$tmp" "$@"; }
else
  clean() { env -i PATH="$PATH" HOME="$HOME" TMPDIR="$tmp" "$@"; }
fi
ws_of() {
  first=$(printf '%s\n' "$1" | cut -d/ -f1)
  second=$(printf '%s\n' "$1" | cut -d/ -f2)
  if [ "$1" != "$first/$second" ] && [ -f "$tmp/$first/$second/package.json" ]; then
    printf '%s\n' "$first/$second"
  else
    printf '.\n'
  fi
}
git --git-dir="$1" archive "$2" > "$tmp/base.tar" || exit 3
tar -xf "$tmp/base.tar" || exit 3
rm -f -- "$tmp/base.tar"
clean yarn install --immutable || exit 4
clean yarn build || exit 5
if [ -n "$5" ]; then
  git --git-dir="$1" archive "$3" -- $5 > "$tmp/head.tar" || exit 3
  tar -xf "$tmp/head.tar" || exit 3
  rm -f -- "$tmp/head.tar"
fi
wss=
for f in $5; do
  ws=$(ws_of "$f")
  case " $wss " in *" $ws "*) ;; *) wss="$wss $ws";; esac
done
i=0
for ws in $wss; do
  if [ "$ws" = . ]; then
    [ -d "$tmp" ] || exit 3
  else
    [ -d "$tmp/$ws" ] || exit 3
  fi
  files=
  for f in $5; do
    fw=$(ws_of "$f")
    [ "$fw" = "$ws" ] || continue
    if [ "$ws" = . ]; then
      files="$files $f"
    else
      files="$files $(printf '%s\n' "$f" | cut -d/ -f3-)"
    fi
  done
  i=$((i + 1))
  (cd -- "$tmp/$ws" && clean yarn vitest run --reporter=json --maxWorkers=2 $files) > "$tmp/report-$i.json" 2>"$tmp/vitest-$i.log"
  if [ ! -s "$tmp/report-$i.json" ]; then exit 3; fi
  tr -d '\r\n' < "$tmp/report-$i.json" > "$tmp/report-$i.line" || exit 3
  mv -f -- "$tmp/report-$i.line" "$res/reports/report-$i.json" || exit 3
done
exit 0
`;

/**
 * Only these keys are read: `testResults[].assertionResults[].title` and
 * `.status`. Every other key belongs to the reporter and is dropped from the
 * parsed text before the schema sees it, so an ignored field can never change
 * the typed result.
 */
const REPORT_CODEC = createCodec(
  'base-test-report-v1',
  {
    kind: 'open-object',
    fields: {
      testResults: {
        kind: 'array',
        maxItems: 1024,
        items: {
          kind: 'open-object',
          fields: {
            assertionResults: {
              kind: 'array',
              maxItems: 1024,
              items: {
                kind: 'open-object',
                fields: {
                  title: { kind: 'string', maxLength: 16_384 },
                  status: { kind: 'string', maxLength: 64 },
                },
              },
            },
          },
        },
      },
    },
  },
  { isProxy: types.isProxy },
);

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
 * The read answer, decoded once at the boundary. Never throws; any unknown
 * shape, extra line, count mismatch or overlong answer is `unreadable`.
 */
function parseReadOutcome(stdout: string): ReadOutcome {
  if (Buffer.byteLength(stdout) > MAX_REPORT_BYTES + MAX_PROTOCOL_SLACK) {
    return { kind: 'unreadable' };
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
  const done = /^DONE (\d{1,3})$/.exec(head);
  if (done === null) {
    return { kind: 'unreadable' };
  }
  const count = Number(done[1]);
  if (count > MAX_REPORTS || lines.length !== count + 1) {
    return { kind: 'unreadable' };
  }
  const reports = lines.slice(1);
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
 * The changed paths, decoded once at the boundary. Accepts bounded, plain,
 * repository-relative paths only; returns null for anything else.
 */
function changedTestFiles(stdout: string): readonly string[] | null {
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
    const isTest =
      name.includes('.test.') ||
      name.includes('.spec.') ||
      parts.includes('__tests__');
    if (isTest) {
      kept.push(name);
    }
  }
  return kept.length <= MAX_TEST_FILES ? kept : null;
}

/** A parsed-text object: `JSON.parse` yields plain objects and arrays only. */
function isTextObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * One assertion reduced to the two keys this reader reads. The values are
 * passed on untouched, so the schema still refuses a missing field, a null
 * and a wrong type; only the keys nobody reads are dropped.
 */
function projectAssertion(assertion: unknown): unknown {
  if (!isTextObject(assertion)) {
    return assertion;
  }
  const read: Record<string, unknown> = {};
  if (Object.hasOwn(assertion, 'title')) {
    read['title'] = assertion['title'];
  }
  if (Object.hasOwn(assertion, 'status')) {
    read['status'] = assertion['status'];
  }
  return read;
}

/** One suite reduced to the one key this reader reads. */
function projectSuite(suite: unknown): unknown {
  if (!isTextObject(suite)) {
    return suite;
  }
  const assertions = suite['assertionResults'];
  if (!Array.isArray(assertions)) {
    return { assertionResults: assertions };
  }
  return { assertionResults: assertions.map(projectAssertion) };
}

/**
 * The report reduced to the keys this reader reads. The reporter's other
 * fields — a name, a duration, a captured stdout, a string of any length —
 * are dropped here, so that decoding judges the same typed result for a
 * report with them and for the same report without them.
 */
function projectReport(parsed: unknown): unknown {
  if (!isTextObject(parsed)) {
    return parsed;
  }
  const suites = parsed['testResults'];
  if (!Array.isArray(suites)) {
    return { testResults: suites };
  }
  return { testResults: suites.map(projectSuite) };
}

/** Decode one report line through the single schema; null when unreadable. */
function decodeReportTitles(line: string): readonly { readonly title: string; readonly status: 'passed' | 'failed' }[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const decoded = REPORT_CODEC.decode(projectReport(parsed));
  if (!decoded.ok) {
    return null;
  }
  const results: { readonly title: string; readonly status: 'passed' | 'failed' }[] = [];
  for (const suite of decoded.value.testResults) {
    for (const assertion of suite.assertionResults) {
      if (assertion.status !== 'passed' && assertion.status !== 'failed') {
        continue;
      }
      // Titles travel as plain text, never as object keys.
      results.push({ title: assertion.title, status: assertion.status });
    }
  }
  return results;
}

function passingTitlesFromReports(reports: readonly string[]): readonly string[] | null {
  if (reports.length === 0 || reports.length > MAX_REPORTS) {
    return null;
  }
  const passed = new Set<string>();
  const failed = new Set<string>();
  for (const line of reports) {
    const titles = decodeReportTitles(line);
    if (titles === null) {
      return null;
    }
    for (const entry of titles) {
      if (entry.status === 'passed') {
        passed.add(entry.title);
      } else {
        failed.add(entry.title);
      }
    }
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
  return passing;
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
    ['sh', '-c', BASE_TEST_READ_SCRIPT, 'fleet-base-tests-read', base, head],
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
  const passing = passingTitlesFromReports(outcome.reports);
  return {
    kind: 'answer',
    answer: passing === null ? refused('report-unreadable') : { state: 'judged', passing },
  };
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
  const slots = Number.isSafeInteger(gateSlot.slots) && gateSlot.slots >= 1 && gateSlot.slots <= 64
    ? String(gateSlot.slots)
    : '1';
  const start = await run(
    [
      'sh', '-c', BASE_TEST_START_SCRIPT, 'fleet-base-tests-start',
      BASE_TEST_OUTER_SCRIPT, base, head, options.worktreePath,
      gateSlot.path, slots, files.join(' '), BASE_TEST_INNER_SCRIPT,
    ],
    4096,
  );
  if (start === null || !isTransportOk(start)) {
    return refused('host-unanswered');
  }
  const line = start.stdout.trim();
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
