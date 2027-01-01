/**
 * Shared host test-proof snippets and report decoders.
 *
 * The pieces `BaseTestRun.helper.ts` owns privately today that another host-job
 * helper needs: the shell snippets every host command agrees on, the constants
 * of the recorded-status protocol, and the decoders that parse what the host
 * wrote back exactly once at the boundary. Nothing here changes the behaviour
 * of the helpers that use it.
 */

import { types } from 'node:util';

import { createCodec } from '@fleet/shared';

import { RECORDED_OBJECTS_GIT_ENV_VARS } from './GitClonePinning.helper.js';

import type { CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';

export const COMMAND_TIMEOUT_MS = 8_000;
export const MAX_PROTOCOL_SLACK = 4096;
export const MAX_REPORTS = 64;
export const MAX_REPORT_BYTES = 8 * 1024 * 1024;
export const SHA40 = /^[0-9a-f]{40}$/;
export const FILE_PATH = /^[A-Za-z0-9._/@+()[\]-]+$/;
export const RESULT_WORDS: readonly string[] = [
  'no-slot',
  'timeout',
  'setup-failed',
  'install-failed',
  'build-failed',
];

/** The state root snippet every host command uses, so all of them agree on one folder. */
export const STATE_ROOT_SH = 'state=$XDG_STATE_HOME\n[ -n "$state" ] || state=$HOME/.local/state\n';

/**
 * A path the shell may use: absolute and on one line. Every command that
 * reads a path from the host asks this one check, so no two of them differ.
 */
export const ABS_PATH_SH = String.raw`abs_path() {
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
export const TMP_BASE_SH = String.raw`tmpbase=$FLEET_V2_GATE_TMPDIR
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
export const CLEANUP_SH = String.raw`cleanup() {
  [ -n "$tmp" ] || return 0
  rm -rf -- "$tmp" && return 0
  chmod -R u+rwX -- "$tmp"
  sleep 1
  rm -rf -- "$tmp"
}
`;

/** Read every commit as it was recorded; the values hold no character the shell treats specially. */
export const RECORDED_OBJECTS_SH = 'env ' + RECORDED_OBJECTS_GIT_ENV_VARS.join(' ');

/** Print what the result folder `$dir` holds once its job has written a word; without a word, go on. */
export const READ_RESULT_SH = String.raw`[ -d "$dir" ] || { printf 'NONE\n'; exit 0; }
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
`;

/** Resolve the common git directory of the worktree `$3` into `$common`, or answer `FAILED`. */
export const COMMON_GIT_DIR_SH = String.raw`nl='
'
raw=$(git -C "$3" -c core.fsmonitor=false -c core.hooksPath=/dev/null rev-parse --path-format=absolute --git-common-dir 2>/dev/null && printf 'x') || { printf 'FAILED\n'; exit 0; }
common=${"$"}{raw%x}
case $common in *"$nl") ;; *) printf 'FAILED\n'; exit 0;; esac
common=${"$"}{common%"$nl"}
case $common in *"$nl"*) printf 'FAILED\n'; exit 0;; esac
abs_path "$common" || { printf 'FAILED\n'; exit 0; }
[ -d "$common" ] || { printf 'FAILED\n'; exit 0; }
`;

/** The two ends of a job: with a word, or by a signal, which first ends the work and leaves no word. */
export const JOB_END_SH = String.raw`end() {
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
`;

/** Leave the worktree, and check the git directory `$3` and the temporary base. */
export const JOB_SETUP_SH = String.raw`cd / || end setup-failed
common=$3
abs_path "$common" || end setup-failed
[ -d "$common" ] || end setup-failed
tmp_base_ok "$tmpbase" || end setup-failed
`;

/** Wait for the work started last and turn its exit code into the word. */
export const JOB_WAIT_SH = String.raw`job=$!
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

/** Unpack a tree, or some paths of it, as recorded in `$common`, into the current folder. */
export const UNPACK_SH = String.raw`unpack() {
  GIT_LITERAL_PATHSPECS=1 ${RECORDED_OBJECTS_SH} git --git-dir="$common" -c core.fsmonitor=false -c core.hooksPath=/dev/null archive "$@" > "$tmp/tree.tar" || return 1
  tar -xf "$tmp/tree.tar" || return 1
  rm -f -- "$tmp/tree.tar"
}
`;

/** The workspace folder under `$work` that holds a path, or `.`. */
export const WORKSPACE_OF_SH = String.raw`ws_of() {
  dirs=$(printf '%s\n' "$1" | cut -d/ -f1,2)
  if [ "$1" != "$dirs" ] && [ -f "$work/$dirs/package.json" ]; then
    printf '%s\n' "$dirs"
  else
    printf '.\n'
  fi
}
`;

export type ReadOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'age'; readonly age: number }
  | { readonly kind: 'word'; readonly word: string }
  | { readonly kind: 'done'; readonly reports: readonly string[] }
  | { readonly kind: 'unreadable' };

export function isTransportOk(run: CommandRunResult): boolean {
  return run.exitCode === 0 && run.signal === null && run.error === undefined && typeof run.stdout === 'string';
}

/**
 * The finished run: the count, then every report between NUL bytes. A report
 * that holds a NUL of its own, a missing trailing NUL, a count that does not
 * match the number of reports, more reports than the host may send and more
 * bytes than the reader may hold are all `unreadable`.
 */
export function parseDoneOutcome(stdout: string): ReadOutcome {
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
export function parseReadOutcome(stdout: string): ReadOutcome {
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

export interface TestResult {
  readonly title: string;
  readonly status: string;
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

export type ReportFieldType = 'string' | 'number' | 'boolean' | 'array' | 'object';

/** Every key each level of a report may carry, and the type of its value. */
export interface ReportFields {
  readonly report: Readonly<Record<string, ReportFieldType>>;
  readonly suite: Readonly<Record<string, ReportFieldType>>;
  readonly assertion: Readonly<Record<string, ReportFieldType>>;
}

/** Whether an object carries no other key than the given ones, each with its type. */
function holdsOnly(value: Record<string, unknown>, fields?: Readonly<Record<string, ReportFieldType>>): boolean {
  return fields === undefined
    || Object.keys(value).every((key) => Object.hasOwn(fields, key) && hasType(value[key], fields[key]));
}

function hasType(value: unknown, type: ReportFieldType): boolean {
  if (type === 'array') {
    return Array.isArray(value);
  }
  return type === 'object' ? isTextObject(value) : typeof value === type;
}

/** Decode one suite; null when `assertionResults` or one of its entries is not what the reporter writes. */
export function decodeSuite(suite: unknown, fields?: ReportFields): readonly TestResult[] | null {
  if (!isTextObject(suite) || !holdsOnly(suite, fields?.suite) || !Array.isArray(suite['assertionResults'])) {
    return null;
  }
  const results: TestResult[] = [];
  for (const assertion of suite['assertionResults'] as readonly unknown[]) {
    if (!isTextObject(assertion) || !holdsOnly(assertion, fields?.assertion)) {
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
 * for invalid UTF-8 anywhere, also in a field the reader ignores. With `fields`
 * a report that carries any other key, or a listed one of another type, is
 * unreadable too; without them such a key is ignored.
 */
export function decodeReport(line: string, fields?: ReportFields): readonly TestResult[] | null {
  if (line.includes('\uFFFD')) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isTextObject(parsed) || !holdsOnly(parsed, fields?.report) || !Array.isArray(parsed['testResults'])) {
    return null;
  }
  const results: TestResult[] = [];
  for (const suite of parsed['testResults'] as readonly unknown[]) {
    const decoded = decodeSuite(suite, fields);
    if (decoded === null) {
      return null;
    }
    for (const result of decoded) {
      results.push(result);
    }
  }
  return results;
}
