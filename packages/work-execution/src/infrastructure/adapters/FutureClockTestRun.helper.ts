/**
 * Future-clock proof of changed Vitest test files, off by default: re-run each
 * changed file one day and one month ahead while the worktree matches
 * `headCommit`. File times and non-Node child programs keep the real clock.
 */
import { types } from 'node:util';
import { createCodec } from '@fleet/shared';
import type { CommandExecutorPort, CommandRunOptions, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { ownRepositoryIsReadable, pinnedLocalGitArgv } from './GitClonePinning.helper.js';

export interface FutureClockOffset { readonly label: string; readonly offsetMs: number }
export const FUTURE_CLOCK_OFFSETS: readonly FutureClockOffset[] = [
  { label: 'plus-1-day', offsetMs: 86_400_000 }, { label: 'plus-1-month', offsetMs: 31 * 86_400_000 },
];
export const MAX_FUTURE_CLOCK_TEST_FILES = 40;
export interface FutureClockTestGroup { readonly workspace: string; readonly files: readonly string[] }
export interface FutureClockTestPlan { readonly groups: readonly FutureClockTestGroup[]; readonly eligibleCount: number; readonly overCap: boolean }
export interface FutureClockTestRunOptions {
  readonly executor: CommandExecutorPort; readonly worktreePath: string; readonly baseCommit: string;
  readonly headCommit: string; readonly laneFolder: 'worktree' | 'own';
  readonly enabled?: boolean; readonly commandTimeoutMs?: number;
}
export type FutureClockTestRunAnswer =
  | { readonly state: 'disabled' }
  | { readonly state: 'nothing-to-run' }
  | { readonly state: 'passed'; readonly offsetsRun: readonly string[]; readonly filesChecked: number }
  | { readonly state: 'failed'; readonly offsetLabel: string; readonly failedFiles: readonly string[]; readonly failedTitles: readonly string[] }
  | { readonly state: 'not-judged'; readonly reason: string };

const MAX_FILE_NAMES_BYTES = 1024 * 1024; const MAX_REPORT_BYTES = 4 * 1024 * 1024;
const MAX_PROTOCOL_SLACK = 4096; const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const MAX_COMMAND_TIMEOUT_MS = 600_000; const CLEANUP_GRACE_MS = 15_000;
const SHA40 = /^[0-9a-f]{40}$/; const FILE_PATH = /^[A-Za-z0-9._/@+()[\]-]+$/;
const ELIGIBLE_TEST_FILE = /^(?:packages|apps)\/[A-Za-z0-9_][A-Za-z0-9_.-]*\/.+\.(?:test|spec)\.(?:ts|tsx)$/;
const SELF_SKIPPING_E2E = /^apps\/cli\/src\/__tests__\/e2e\//;
const SUITE_STATUSES = new Set(['passed', 'failed']);
const ASSERTION_STATUSES = new Set(['passed', 'failed', 'skipped', 'pending', 'todo', 'disabled']);
// One workspace under one offset; values travel as arguments. The report is cut one byte over its
// limit, newlines kept, in a private folder removed by the trap; the script exits with vitest's code.
const FUTURE_CLOCK_RUN_SCRIPT = String.raw`wt=$1
ws=$2
src=$3
secs=$4
shift 4
tmp=
cleanup() { [ -z "$tmp" ] || rm -rf -- "$tmp"; }
trap cleanup EXIT HUP INT TERM
tmp=$(mktemp -d) || exit 125
printf '%s' "$src" > "$tmp/clock-shift.mjs" || exit 125
cd -- "$wt/$ws" || exit 125
timeout -k 10 "$secs" env -i PATH="$PATH" HOME="$HOME" TMPDIR="$tmp" NODE_OPTIONS="--import $tmp/clock-shift.mjs" "$wt/node_modules/.bin/vitest" run --reporter=json --outputFile="$tmp/report.json" --maxWorkers=2 --coverage.enabled=false "$@" > "$tmp/vitest.out" 2>&1
rc=$?
[ -s "$tmp/report.json" ] && head -c ${MAX_REPORT_BYTES + 1} < "$tmp/report.json"
exit $rc
`;
// The two assertion keys read; extra reporter keys are ignored and titles are never object keys.
const ASSERTION_CODEC = createCodec(
  'future-clock-assertion-v1',
  { kind: 'object', exact: true, fields: { title: { kind: 'string', maxLength: 16_384 }, status: { kind: 'string', maxLength: 64 } } },
  { isProxy: types.isProxy },
);
interface TestAssertion { readonly title: string; readonly status: string }
interface TestSuite { readonly name: string; readonly status: string; readonly assertions: readonly TestAssertion[] }
type RunOutcome =
  | { readonly kind: 'passed' }
  | { readonly kind: 'failed'; readonly files: readonly string[]; readonly titles: readonly string[] }
  | { readonly kind: 'refused'; readonly reason: string };
type CommandRunner = (argv: readonly string[], options: CommandRunOptions) => Promise<CommandRunResult | null>;

export function planFutureClockTestGroups(changedPaths: readonly string[]): FutureClockTestPlan {
  const seen = new Set<string>();
  const byWorkspace = new Map<string, string[]>();
  for (const changedPath of changedPaths) {
    if (seen.has(changedPath) || !ELIGIBLE_TEST_FILE.test(changedPath) || SELF_SKIPPING_E2E.test(changedPath)) continue;
    seen.add(changedPath);
    const firstSlash = changedPath.indexOf('/');
    const workspace = changedPath.slice(0, changedPath.indexOf('/', firstSlash + 1));
    byWorkspace.set(workspace, [...(byWorkspace.get(workspace) ?? []), changedPath]);
  }
  return {
    groups: [...byWorkspace].map(([workspace, files]) => ({ workspace, files })),
    eligibleCount: seen.size,
    overCap: seen.size > MAX_FUTURE_CLOCK_TEST_FILES,
  };
}
// ESM preload source shifting `Date.now()`, zero-arg `new Date()` and `Date()` by `offsetMs`.
export function buildClockShiftPreloadSource(offsetMs: number): string {
  if (!Number.isFinite(offsetMs) || !Number.isInteger(offsetMs) || offsetMs <= 0) {
    throw new RangeError('the clock shift must be a positive integer number of milliseconds');
  }
  return `const offset = ${offsetMs};
const RealDate = globalThis.Date;
const realNow = RealDate.now;
const shiftedNow = () => realNow() + offset;
const ShiftedDate = new Proxy(RealDate, {
  construct: (target, args, newTarget) => Reflect.construct(target, args.length === 0 ? [shiftedNow()] : args, newTarget),
  apply: () => new RealDate(shiftedNow()).toString(),
});
RealDate.now = shiftedNow;
RealDate.prototype.constructor = ShiftedDate;
globalThis.Date = ShiftedDate;
`;
}
function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
// Changed paths decoded at the boundary; null for unbounded or malformed names.
function parseChangedPaths(stdout: string): readonly string[] | null {
  if (stdout === '') return [];
  if (Buffer.byteLength(stdout) > MAX_FILE_NAMES_BYTES || !stdout.endsWith('\0')) return null;
  const paths: string[] = [];
  for (const name of stdout.slice(0, -1).split('\0')) {
    if (name === '' || name.startsWith('/') || !FILE_PATH.test(name)) return null;
    if (name.split('/').some((part) => part === '' || part === '..')) return null;
    paths.push(name);
  }
  return paths;
}
function isTextObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
// Decode one report; null when a required field is missing, wrong or an unknown status.
function decodeReport(stdout: string): readonly TestSuite[] | null {
  if (stdout === '' || Buffer.byteLength(stdout) > MAX_REPORT_BYTES) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return null; }
  if (!isTextObject(parsed) || !Array.isArray(parsed['testResults'])) return null;
  const suites: TestSuite[] = [];
  for (const suite of parsed['testResults'] as readonly unknown[]) {
    if (!isTextObject(suite) || !Array.isArray(suite['assertionResults'])) return null;
    const status = suite['status'];
    if (typeof suite['name'] !== 'string' || typeof status !== 'string' || !SUITE_STATUSES.has(status)) return null;
    const assertions: TestAssertion[] = [];
    for (const assertion of suite['assertionResults'] as readonly unknown[]) {
      if (!isTextObject(assertion)) return null;
      const decoded = ASSERTION_CODEC.decode({ title: assertion['title'], status: assertion['status'] });
      if (!decoded.ok || !ASSERTION_STATUSES.has(decoded.value.status)) return null;
      assertions.push(decoded.value);
    }
    suites.push({ name: suite['name'], status, assertions });
  }
  return suites;
}
function plannedFileOf(suiteName: string, planned: readonly string[]): string | null {
  for (const path of planned) {
    if (suiteName === path || suiteName.endsWith(`/${path}`)) return path;
  }
  return null;
}
// `passed` needs a passing assertion in every requested file: a file that is absent from the report or
// wholly skipped was not proved.
function classifyRun(exitCode: number, suites: readonly TestSuite[], requested: readonly string[]): RunOutcome {
  const failedFiles = new Set<string>();
  const failedTitles: string[] = [];
  const provedFiles = new Set<string>();
  for (const suite of suites) {
    const suiteFailed = suite.status === 'failed' || suite.assertions.some((a) => a.status === 'failed');
    const file = plannedFileOf(suite.name, requested);
    if (suiteFailed) {
      if (file === null) return { kind: 'refused', reason: 'unreadable-report' };
      failedFiles.add(file);
      for (const assertion of suite.assertions) {
        if (assertion.status === 'failed') failedTitles.push(assertion.title);
      }
    }
    if (file !== null && suite.assertions.some((a) => a.status === 'passed')) provedFiles.add(file);
  }
  if (failedFiles.size === 0 && failedTitles.length === 0) {
    if (exitCode !== 0) return { kind: 'failed', files: [], titles: [] };
    return requested.every((file) => provedFiles.has(file)) ? { kind: 'passed' } : { kind: 'refused', reason: 'test-file-not-run' };
  }
  return {
    kind: 'failed',
    files: [...failedFiles].slice(0, MAX_FUTURE_CLOCK_TEST_FILES),
    titles: [...new Set(failedTitles)].slice(0, MAX_FUTURE_CLOCK_TEST_FILES),
  };
}
// Whether the porcelain status output is clean and its HEAD is `headCommit`.
function parseWorktreeStatus(stdout: string, headCommit: string): boolean {
  const records = stdout.split('\0');
  if (records.pop() !== '') return false;
  let headMatch = false;
  for (const record of records) {
    if (record === `# branch.oid ${headCommit}`) headMatch = true;
    else if (record.startsWith('# branch.oid ')) return false;
    else if (!record.startsWith('# branch.') && !record.startsWith('# stash ')) return false;
  }
  return headMatch;
}
function optionsAreValid(options: FutureClockTestRunOptions, timeoutMs: number): boolean {
  return (
    (options.laneFolder === 'worktree' || options.laneFolder === 'own') &&
    options.worktreePath.startsWith('/') && options.worktreePath !== '/' &&
    !hasControlCharacter(options.worktreePath) && SHA40.test(options.baseCommit) && SHA40.test(options.headCommit) &&
    Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= MAX_COMMAND_TIMEOUT_MS
  );
}
async function laneFolderIsReadable(options: FutureClockTestRunOptions, timeoutMs: number): Promise<boolean> {
  return options.laneFolder === 'worktree' || await ownRepositoryIsReadable(options.executor, options.worktreePath, timeoutMs);
}
async function checkWorktree(run: CommandRunner, options: FutureClockTestRunOptions, timeoutMs: number): Promise<string | null> {
  if (!(await laneFolderIsReadable(options, timeoutMs))) return 'lane-not-readable';
  const result = await run(
    pinnedLocalGitArgv(options.worktreePath, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']),
    { timeoutMs, maxBufferBytes: MAX_FILE_NAMES_BYTES },
  );
  if (result === null) return 'host-unanswered';
  if (result.errorCode === 'max-buffer') return 'worktree-changed';
  if (result.exitCode !== 0 || result.error !== undefined) return 'git-failed';
  return parseWorktreeStatus(result.stdout, options.headCommit) ? null : 'worktree-changed';
}
async function runOneShiftedRun(
  run: CommandRunner, worktreePath: string, workspace: string, preloadSource: string,
  seconds: number, files: readonly string[], requested: readonly string[], timeoutMs: number,
): Promise<RunOutcome> {
  const result = await run(
    ['sh', '-c', FUTURE_CLOCK_RUN_SCRIPT, 'fleet-future-clock', worktreePath, workspace, preloadSource, String(seconds), ...files],
    { timeoutMs: timeoutMs + CLEANUP_GRACE_MS, maxBufferBytes: MAX_REPORT_BYTES + MAX_PROTOCOL_SLACK },
  );
  if (result === null || typeof result.exitCode !== 'number' || result.error !== undefined) {
    return { kind: 'refused', reason: result?.errorCode === 'timeout' ? 'timeout' : 'host-unanswered' };
  }
  if (result.exitCode === 124 || result.exitCode === 137) return { kind: 'refused', reason: 'timeout' };
  const suites = decodeReport(result.stdout);
  return suites === null ? { kind: 'refused', reason: 'unreadable-report' } : classifyRun(result.exitCode, suites, requested);
}
// Off by default: without `enabled: true` nothing is validated, executed or read. Never throws.
export async function runFutureClockTests(options: FutureClockTestRunOptions): Promise<FutureClockTestRunAnswer> {
  try {
    if (options.enabled !== true) return { state: 'disabled' };
    const timeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    if (!optionsAreValid(options, timeoutMs)) return { state: 'not-judged', reason: 'invalid-options' };
    const run: CommandRunner = async (argv, runOptions) => {
      try {
        return await options.executor.run(argv, runOptions);
      } catch {
        return null;
      }
    };
    if (!(await laneFolderIsReadable(options, timeoutMs))) return { state: 'not-judged', reason: 'lane-not-readable' };
    const names = await run(
      pinnedLocalGitArgv(options.worktreePath, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=AM', options.baseCommit, options.headCommit]),
      { timeoutMs, maxBufferBytes: MAX_FILE_NAMES_BYTES + 1 },
    );
    if (names === null) return { state: 'not-judged', reason: 'host-unanswered' };
    if (names.errorCode === 'max-buffer') return { state: 'not-judged', reason: 'malformed-changed-files' };
    if (names.exitCode !== 0 || names.error !== undefined) return { state: 'not-judged', reason: 'git-failed' };
    const paths = parseChangedPaths(names.stdout);
    if (paths === null) return { state: 'not-judged', reason: 'malformed-changed-files' };
    const plan = planFutureClockTestGroups(paths);
    if (plan.overCap) return { state: 'not-judged', reason: 'too-many-test-files' };
    if (plan.eligibleCount === 0) return { state: 'nothing-to-run' };
    const seconds = Math.ceil(timeoutMs / 1000);
    const before = await checkWorktree(run, options, timeoutMs);
    if (before !== null) return { state: 'not-judged', reason: before };
    for (const offset of FUTURE_CLOCK_OFFSETS) {
      const preloadSource = buildClockShiftPreloadSource(offset.offsetMs);
      for (const group of plan.groups) {
        const files = group.files.map((file) => `./${file.slice(group.workspace.length + 1)}`);
        const outcome = await runOneShiftedRun(
          run, options.worktreePath, group.workspace, preloadSource, seconds, files, group.files, timeoutMs,
        );
        if (outcome.kind === 'refused') return { state: 'not-judged', reason: outcome.reason };
        const after = await checkWorktree(run, options, timeoutMs);
        if (after !== null) return { state: 'not-judged', reason: after };
        if (outcome.kind === 'failed') {
          return { state: 'failed', offsetLabel: offset.label, failedFiles: outcome.files, failedTitles: outcome.titles };
        }
      }
    }
    return { state: 'passed', offsetsRun: FUTURE_CLOCK_OFFSETS.map((offset) => offset.label), filesChecked: plan.eligibleCount };
  } catch {
    return { state: 'not-judged', reason: 'host-unanswered' };
  }
}
