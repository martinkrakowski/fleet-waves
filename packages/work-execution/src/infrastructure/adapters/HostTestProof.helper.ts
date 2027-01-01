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

/** Decode one suite; null when `assertionResults` or one of its entries is not what the reporter writes. */
export function decodeSuite(suite: unknown): readonly TestResult[] | null {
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
export function decodeReport(line: string): readonly TestResult[] | null {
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
