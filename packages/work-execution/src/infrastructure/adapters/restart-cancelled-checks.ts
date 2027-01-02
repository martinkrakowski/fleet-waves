// The reads, choice and writes of restartCancelledChecks.
// Every gh answer is untrusted serialised text: byte-bounded before parsing,
// then decoded through the exact plain-record and bounded dense-array readers.
// A field the forge answers with null (the conclusion of a check that is queued
// or still running, a missing suite) is read as that null: one such item never
// makes the whole page unreadable. No answer is compared with the configured
// repository name: the forge names a renamed repository by its new name.
// The forge owns the runs and their attempt counts, so nothing is stored here.
import type {
  RestartCancelledChecksRequest,
  RestartCancelledChecksResult,
} from '../../application/ports/out/MergeForgeActionPort.out-port.js';
import { readBoundedDenseArray, readExactPlainRecord } from '../../domain/plain-record-reads.js';
import type { GhInvocationResult } from './ForgeActionAdapter.adapter.js';
import { classifyGhRefusal } from './gh-refusal.js';

/** The adapter binds the merger identity and checks each call's deadline budget. */
export interface RestartGhInvocation {
  readonly call: (args: readonly string[]) => Promise<GhInvocationResult | null>;
  readonly deadlinePassed: () => boolean;
}
type GhAnswer =
  | { readonly status: 'answered'; readonly invocation: GhInvocationResult; readonly late: boolean }
  | { readonly status: 'budget-exhausted' }
  | { readonly status: 'threw' };
type UnavailableReason = Extract<RestartCancelledChecksResult, { outcome: 'unavailable' }>['reason'];
/** A queued or in-progress check has no conclusion yet: the forge answers `conclusion: null`. */
interface CheckFact { readonly name: string; readonly status: string; readonly conclusion: string | null; readonly suiteId: number | null }
/** A run that no check suite triggered carries no suite id and is the run of no check. */
interface RunFact { readonly id: number; readonly suiteId: number | null; readonly headSha: string; readonly status: string; readonly runAttempt: number }
/** Why a write ends the call; none of them counts the run as started. */
type WriteStop = Extract<RestartCancelledChecksResult, { outcome: 'refused' | 'ambiguous' | 'unavailable' }>;
type PageResult<T> = { readonly ok: true; readonly items: readonly T[] } |
  { readonly ok: false; readonly reason: 'budget-exhausted' | 'read-failed' | 'too-many-checks' | 'unreadable-answer' };

const MAX_ANSWER_BYTES = 1024 * 1024;
const MAX_PAGE_ITEMS = 100;
/** The first attempt and two restarts: a run at this attempt is not started again. */
const ATTEMPT_LIMIT = 3;
const CHECK_RUNS_JQ = '{total: .total_count, checks: [.check_runs[] | {name, status, conclusion, suiteId: .check_suite.id}]}';
const WORKFLOW_RUNS_JQ = '{total: .total_count, runs: [.workflow_runs[] | {id, suiteId: .check_suite_id, headSha: .head_sha, status, runAttempt: .run_attempt}]}';

const unavailable = (reason: UnavailableReason): RestartCancelledChecksResult => ({ outcome: 'unavailable', reason });
const isSafeCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** The forge answers `null` for the conclusion of a check that is queued or still running. */
const isConclusion = (value: unknown): value is string | null => value === null || typeof value === 'string';
/** A check or a run without a suite has `null` here, and no counterpart. */
const isSuiteId = (value: unknown): value is number | null => value === null || isSafeCount(value);

/** The one function for a `gh` call; every read and every write goes through it. */
async function callGh(gh: RestartGhInvocation, args: readonly string[]): Promise<GhAnswer> {
  try {
    const invocation = await gh.call(args);
    if (invocation === null) return { status: 'budget-exhausted' };
    return { status: 'answered', invocation, late: gh.deadlinePassed() };
  } catch {
    return { status: 'threw' };
  }
}

function parsePage<T>(stdout: string, listKey: string, readItem: (value: unknown) => T | null): PageResult<T> {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout, 'utf8') > MAX_ANSWER_BYTES) {
    return { ok: false, reason: 'unreadable-answer' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: 'unreadable-answer' };
  }
  const record = readExactPlainRecord(parsed, ['total', listKey]);
  if (record === null) return { ok: false, reason: 'unreadable-answer' };
  const total = record.total;
  if (!isSafeCount(total)) return { ok: false, reason: 'unreadable-answer' };
  if (total > MAX_PAGE_ITEMS) return { ok: false, reason: 'too-many-checks' };
  const dense = readBoundedDenseArray(record[listKey], MAX_PAGE_ITEMS);
  if (dense === null || dense.length !== total) return { ok: false, reason: 'unreadable-answer' };
  const items: T[] = [];
  for (const raw of dense.array) {
    const item = readItem(raw);
    if (item === null) return { ok: false, reason: 'unreadable-answer' };
    items.push(item);
  }
  return { ok: true, items };
}

function readCheckFact(value: unknown): CheckFact | null {
  const record = readExactPlainRecord(value, ['name', 'status', 'conclusion', 'suiteId']);
  if (record === null) return null;
  const { name, status, conclusion, suiteId } = record;
  if (typeof name !== 'string' || typeof status !== 'string' || !isConclusion(conclusion) || !isSuiteId(suiteId)) return null;
  return { name, status, conclusion, suiteId };
}

function readRunFact(value: unknown): RunFact | null {
  const record = readExactPlainRecord(value, ['id', 'suiteId', 'headSha', 'status', 'runAttempt']);
  if (record === null) return null;
  const { id, suiteId, headSha, status, runAttempt } = record;
  if (!isSafeCount(id) || !isSuiteId(suiteId) || typeof headSha !== 'string' || typeof status !== 'string' || !isSafeCount(runAttempt)) return null;
  return { id, suiteId, headSha, status, runAttempt };
}

async function readPage<T>(gh: RestartGhInvocation, args: readonly string[], listKey: string, readItem: (value: unknown) => T | null): Promise<PageResult<T>> {
  const answer = await callGh(gh, args);
  if (answer.status === 'budget-exhausted') return { ok: false, reason: 'budget-exhausted' };
  if (answer.status === 'threw' || answer.invocation.exitCode !== 0) return { ok: false, reason: 'read-failed' };
  return parsePage(answer.invocation.stdout, listKey, readItem);
}

/** Null when the forge took the restart in time; a clear no is `refused`, and every doubt is `ambiguous`. */
function stopOf(answer: GhAnswer): WriteStop | null {
  if (answer.status === 'budget-exhausted') return { outcome: 'unavailable', reason: 'budget-exhausted' };
  if (answer.status === 'threw' || answer.late) return { outcome: 'ambiguous' };
  if (answer.invocation.exitCode === 0) return null;
  const refusalKind = classifyGhRefusal(answer.invocation.stderr, answer.invocation.stdout);
  return refusalKind === 'other' ? { outcome: 'ambiguous' } : { outcome: 'refused', refusalKind };
}

/**
 * Read the check runs, pick the cancelled or timed-out checks with an asked name, then start their runs again.
 * An asked name that the page does not hold has nothing to restart; a check without a workflow run (another app)
 * is passed over while another one has a run, and is `no-run` when it is all that is left.
 */
export async function restartCancelledChecks(
  request: RestartCancelledChecksRequest,
  gh: RestartGhInvocation,
): Promise<RestartCancelledChecksResult> {
  const repoPath = `repos/${request.repository.owner}/${request.repository.repo}`;
  const first = await readPage(gh,
    ['api', `${repoPath}/commits/${request.headSha}/check-runs?filter=latest&per_page=100`, '--jq', CHECK_RUNS_JQ],
    'checks', readCheckFact);
  if (!first.ok) return unavailable(first.reason);
  const asked = new Set(request.checkNames);
  const cancelled = first.items.filter((item) =>
    asked.has(item.name) && item.status === 'completed' && (item.conclusion === 'cancelled' || item.conclusion === 'timed_out'));
  if (cancelled.length === 0) return { outcome: 'nothing-to-restart' };

  const second = await readPage(gh,
    ['api', `${repoPath}/actions/runs?head_sha=${request.headSha}&per_page=100`, '--jq', WORKFLOW_RUNS_JQ],
    'runs', readRunFact);
  if (!second.ok) return unavailable(second.reason);
  const attempts = new Map<number, number>();
  let withoutRun = 0;
  let runningAgain = 0;
  for (const check of cancelled) {
    const match = second.items.find((item) =>
      check.suiteId !== null && item.suiteId === check.suiteId && item.headSha === request.headSha);
    if (match === undefined) withoutRun += 1;
    else if (match.status === 'completed') attempts.set(match.id, match.runAttempt);
    else runningAgain += 1;
  }
  if (attempts.size === 0) {
    return withoutRun > 0 && runningAgain === 0 ? unavailable('no-run') : { outcome: 'nothing-to-restart' };
  }
  if ([...attempts.values()].some((attempt) => attempt >= ATTEMPT_LIMIT)) return { outcome: 'budget-used' };

  let count = 0;
  for (const runId of attempts.keys()) {
    const answer = await callGh(gh, ['api', '-X', 'POST', `${repoPath}/actions/runs/${runId}/rerun`]);
    const stop = stopOf(answer);
    if (stop !== null) return count > 0 ? { ...stop, count } : stop;
    count += 1;
  }
  return { outcome: 'restarted', count };
}
