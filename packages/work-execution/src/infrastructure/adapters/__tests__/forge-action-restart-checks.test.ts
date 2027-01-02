// Tests for restartCancelledChecks: the optional write method of MergeForgeActionPort.
// A cancelled or timed-out check of the exact head is restarted through its
// workflow run, at most twice, with the merger identity and deadline budget.
import { describe, expect, it } from 'vitest';
import { ForgeActionAdapter } from '../ForgeActionAdapter.adapter.js';
import type { ForgeActionAdapterConfig, ForgeActionDelegate } from '../ForgeActionAdapter.adapter.js';
import type { RestartCancelledChecksRequest } from '../../../application/ports/out/MergeForgeActionPort.out-port.js';

const OWNER = 'fleet';
const REPO = 'fleet-v2';
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const OTHER_HEAD = 'fedcba9876543210fedcba9876543210fedcba98';
const MERGE_DIR = '/state/gh/merge';
const NOW = '2026-11-01T12:00:00.000Z';
const DEADLINE = '2026-11-01T12:01:00.000Z';
const CHECK_PATH = `repos/${OWNER}/${REPO}/commits/${HEAD}/check-runs?filter=latest&per_page=100`;
const CHECK_JQ = '{total: .total_count, checks: [.check_runs[] | {name, status, conclusion, suiteId: .check_suite.id}]}';
const RUNS_PATH = `repos/${OWNER}/${REPO}/actions/runs?head_sha=${HEAD}&per_page=100`;
const RUNS_JQ = '{total: .total_count, runs: [.workflow_runs[] | {id, suiteId: .check_suite_id, headSha: .head_sha, status, runAttempt: .run_attempt}]}';
const ok = () => ({ exitCode: 0, stdout: '', stderr: '' });
const failed = (stderr: string) => ({ exitCode: 1, stdout: '', stderr });
type Reply = ReturnType<typeof ok> | { throw: true };
type Call = { args: string[]; ghConfigDir?: string; timeoutMs?: number };
const check = (o: Record<string, unknown> = {}) => ({ name: 'tests', status: 'completed', conclusion: 'cancelled', suiteId: 100, ...o });
const run = (o: Record<string, unknown> = {}) => ({ id: 500, suiteId: 100, headSha: HEAD, status: 'completed', runAttempt: 1, ...o });
const checkRuns = (checks: readonly unknown[], total = checks.length): Reply => ({ exitCode: 0, stdout: JSON.stringify({ total, checks }), stderr: '' });
const runsReply = (items: readonly unknown[], total = items.length): Reply => ({ exitCode: 0, stdout: JSON.stringify({ total, runs: items }), stderr: '' });
const req = (o: Partial<RestartCancelledChecksRequest> = {}): RestartCancelledChecksRequest => ({
  repository: { owner: OWNER, repo: REPO }, headSha: HEAD, checkNames: ['tests'], deadlineIso: DEADLINE, ...o,
});
const readCalls: Call[] = [
  { args: ['api', CHECK_PATH, '--jq', CHECK_JQ], ghConfigDir: MERGE_DIR, timeoutMs: 30_000 },
  { args: ['api', RUNS_PATH, '--jq', RUNS_JQ], ghConfigDir: MERGE_DIR, timeoutMs: 30_000 },
];
const writeCall = (id: string): Call => ({ args: ['api', '-X', 'POST', `repos/${OWNER}/${REPO}/actions/runs/${id}/rerun`], ghConfigDir: MERGE_DIR, timeoutMs: 30_000 });
const expected = (...ids: string[]): Call[] => [...readCalls, ...ids.map(writeCall)];

function harness(
  replies: Reply[] | ((args: readonly string[], index: number) => Reply),
  options: { config?: ForgeActionAdapterConfig; clock?: () => string; withGh?: boolean } = {},
) {
  const calls: Call[] = [];
  const next = typeof replies === 'function'
    ? replies
    : (_args: readonly string[], index: number): Reply => {
        const reply = replies[index];
        if (reply === undefined) throw new Error(`unexpected gh call #${index + 1}`);
        return reply;
      };
  const delegate: ForgeActionDelegate = {
    nowIso: options.clock ?? (() => NOW),
    ...(options.withGh === false ? {} : {
      runGh: async (args, ghConfigDir, timeoutMs) => {
        calls.push({ args: [...args], ghConfigDir, timeoutMs });
        const reply = next(args, calls.length - 1);
        if ('throw' in reply) throw new Error('gh did not answer');
        return reply;
      },
    }),
  };
  return { adapter: new ForgeActionAdapter(delegate, undefined, options.config ?? { mergeGhConfigDir: MERGE_DIR }), calls };
}
function restart(adapter: ForgeActionAdapter, r: RestartCancelledChecksRequest = req()) {
  if (adapter.restartCancelledChecks === undefined) throw new Error('restartCancelledChecks is not implemented');
  return adapter.restartCancelledChecks(r);
}

// The answers of the forge for a head with cancelled checks, asked for under the repository's old name: names, states and
// shape as recorded on 2027-01-02, ids and the owner replaced. The forge names the repository by its new name.
const recordedCheck = (name: string, conclusion: string, suite: number, app = 'github-actions') =>
  ({ name, status: 'completed', conclusion, check_suite: { id: suite }, app: { slug: app }, details_url: 'https://github.com/example/new-name/actions' });
const RECORDED_CHECKS = [
  recordedCheck('gate', 'failure', 114), recordedCheck('code analysis', 'success', 115, 'sonarqubecloud'),
  recordedCheck('CodeRabbit', 'skipped', 116, 'coderabbitai'), recordedCheck('tests (cli)', 'cancelled', 114),
  recordedCheck('shell (1/4)', 'cancelled', 114), recordedCheck('shell (2/4)', 'success', 114), recordedCheck('build-test', 'cancelled', 114),
  recordedCheck('e2e', 'cancelled', 114), recordedCheck('publish', 'skipped', 112), recordedCheck('start-full-gate', 'skipped', 111),
  recordedCheck('sync', 'success', 114), recordedCheck('check', 'cancelled', 112), recordedCheck('gitleaks', 'success', 113),
];
const recordedRun = (id: number, conclusion: string, attempt: number) => ({
  id, check_suite_id: id + 100, head_sha: HEAD, status: 'completed', conclusion, run_attempt: attempt,
  repository: { full_name: 'example/new-name' }, head_repository: { full_name: 'example/new-name' },
});

/** Each item holds exactly the fields that the jq filter of the call asks for. */
function project(filter: string, items: readonly object[]): unknown[] {
  const fields = /\| \{(.*?)\}\]/.exec(filter)?.[1] ?? '';
  return items.map((item) => Object.fromEntries(fields.split(',').map((part) => {
    const [name = '', path = `.${name}`] = part.trim().split(': ');
    return [name, path.split('.').slice(1).reduce<unknown>((value, key) => (value as Record<string, unknown>)[key], item)];
  })));
}

/** A forge with memory: a taken restart counts the attempt up and the run goes on until `end`, and a run that runs is refused. */
function recordedForge(attempt = 1) {
  const runs = [recordedRun(11, 'skipped', 1), recordedRun(12, 'cancelled', attempt), recordedRun(13, 'success', 1), recordedRun(14, 'cancelled', attempt)];
  const found = (id: number) => runs.find((item) => item.id === id)!;
  const writes: string[] = [];
  let lose = false;
  const { adapter } = harness((args) => {
    const filter = args[3] ?? '';
    if (args[1]?.includes('/check-runs?')) return checkRuns(project(filter, RECORDED_CHECKS));
    if (args[1]?.includes('/actions/runs?')) return runsReply(project(filter, runs));
    const target = found(Number(/runs\/(\d+)\/rerun$/.exec(args[3] ?? '')?.[1]));
    writes.push(args[3] ?? '');
    if (target.status !== 'completed') return failed('gh: This workflow is already running (HTTP 403)');
    target.status = 'in_progress';
    target.run_attempt += 1;
    if (!lose) return ok();
    lose = false;
    return { throw: true };
  });
  return {
    adapter, writes,
    attemptOf: (id: number) => found(id).run_attempt,
    end: (id: number) => { found(id).status = 'completed'; },
    loseNextAnswer: () => { lose = true; },
  };
}

describe('restartCancelledChecks', () => {
  it('starts a cancelled check of this head again', async () => {
    const checks = [check({ name: 'tests', conclusion: 'cancelled', suiteId: 100 }), check({ name: 'e2e', conclusion: 'timed_out', suiteId: 200 })];
    const runs = [run({ id: 500, suiteId: 100, runAttempt: 1 }), run({ id: 501, suiteId: 200, runAttempt: 2 })];
    const a = harness([checkRuns(checks), runsReply(runs), ok(), ok()]);
    expect(await restart(a.adapter, req({ checkNames: ['tests', 'e2e'] }))).toEqual({ outcome: 'restarted', count: 2 });
    expect(a.calls).toEqual(expected('500', '501'));

    // Control: the same suites on another head prove nothing is started.
    const other = harness([checkRuns(checks), runsReply([run({ id: 500, suiteId: 100, headSha: OTHER_HEAD }), run({ id: 501, suiteId: 200, headSha: OTHER_HEAD })])]);
    expect(await restart(other.adapter, req({ checkNames: ['tests', 'e2e'] }))).toEqual({ outcome: 'unavailable', reason: 'no-run' });
    expect(other.calls).toEqual(expected());
  });

  it('starts only the asked names', async () => {
    const unaskedAndFailed = harness([checkRuns([check({ name: 'e2e', suiteId: 200 }), check({ name: 'tests', conclusion: 'failure', suiteId: 300 })])]);
    expect(await restart(unaskedAndFailed.adapter)).toEqual({ outcome: 'nothing-to-restart' });
    expect(unaskedAndFailed.calls).toEqual(expected().slice(0, 1));

    const askedBesideAnother = harness([checkRuns([check({ name: 'e2e', suiteId: 200 }), check({ name: 'tests', suiteId: 100 })]), runsReply([run({ id: 500, suiteId: 100 })]), ok()]);
    expect(await restart(askedBesideAnother.adapter)).toEqual({ outcome: 'restarted', count: 1 });
    expect(askedBesideAnother.calls).toEqual(expected('500'));
  });

  it('starts a cancelled check beside a queued one', async () => {
    // The forge answers `conclusion: null` for a check that is queued or still running.
    const checks = [check({ name: 'tests', suiteId: 100 }), check({ name: 'e2e', status: 'queued', conclusion: null, suiteId: 200 })];
    const runs = [run({ id: 500, suiteId: 100 }), run({ id: 501, suiteId: 200 })];
    const a = harness([checkRuns(checks), runsReply(runs), ok()]);
    expect(await restart(a.adapter)).toEqual({ outcome: 'restarted', count: 1 });
    // Only the cancelled check is started; the queued one is left alone.
    expect(a.calls).toEqual(expected('500'));

    // Only a queued check: the page is readable and nothing is cancelled.
    const queued = harness([checkRuns([check({ status: 'queued', conclusion: null })])]);
    expect(await restart(queued.adapter)).toEqual({ outcome: 'nothing-to-restart' });
    expect(queued.calls).toEqual(expected().slice(0, 1));
  });

  it('starts a cancelled check beside a run without a suite', async () => {
    // The forge answers a null suite for a run that no check suite triggered.
    const checks = [check({ name: 'tests', suiteId: 100 })];
    const a = harness([checkRuns(checks), runsReply([run({ id: 499, suiteId: null }), run({ id: 500, suiteId: 100 })]), ok()]);
    expect(await restart(a.adapter)).toEqual({ outcome: 'restarted', count: 1 });
    expect(a.calls).toEqual(expected('500'));

    // A run without a suite is the run of no check: the check has no run to start.
    const withoutSuite = harness([checkRuns(checks), runsReply([run({ id: 499, suiteId: null })])]);
    expect(await restart(withoutSuite.adapter)).toEqual({ outcome: 'unavailable', reason: 'no-run' });
    expect(withoutSuite.calls).toEqual(expected());
  });

  it('starts a run at most twice again', async () => {
    const four = [check({ name: 'a', suiteId: 101 }), check({ name: 'b', suiteId: 102 }), check({ name: 'c', suiteId: 103 }), check({ name: 'd', suiteId: 104 })];
    const attempts = harness([checkRuns(four), runsReply([run({ id: 501, suiteId: 101, runAttempt: 1 }), run({ id: 502, suiteId: 102, runAttempt: 2 }), run({ id: 503, suiteId: 103, runAttempt: 3 }), run({ id: 504, suiteId: 104, runAttempt: 4 })])]);
    expect(await restart(attempts.adapter, req({ checkNames: ['a', 'b', 'c', 'd'] }))).toEqual({ outcome: 'budget-used' });
    expect(attempts.calls).toEqual(expected());

    const two = [check({ name: 'a', suiteId: 101 }), check({ name: 'b', suiteId: 102 })];
    const oneAtThree = harness([checkRuns(two), runsReply([run({ id: 501, suiteId: 101, runAttempt: 1 }), run({ id: 502, suiteId: 102, runAttempt: 3 })])]);
    expect(await restart(oneAtThree.adapter, req({ checkNames: ['a', 'b'] }))).toEqual({ outcome: 'budget-used' });
    expect(oneAtThree.calls).toEqual(expected());

    const bothEligible = harness([checkRuns(two), runsReply([run({ id: 501, suiteId: 101, runAttempt: 1 }), run({ id: 502, suiteId: 102, runAttempt: 2 })]), ok(), ok()]);
    expect(await restart(bothEligible.adapter, req({ checkNames: ['a', 'b'] }))).toEqual({ outcome: 'restarted', count: 2 });
    expect(bothEligible.calls).toEqual(expected('501', '502'));
  });

  it('starts a run once for two of its checks', async () => {
    const a = harness([checkRuns([check({ name: 'lint', suiteId: 100 }), check({ name: 'tests', suiteId: 100 })]), runsReply([run({ id: 500, suiteId: 100 })]), ok()]);
    expect(await restart(a.adapter, req({ checkNames: ['lint', 'tests'] }))).toEqual({ outcome: 'restarted', count: 1 });
    expect(a.calls).toEqual(expected('500'));
  });

  it('goes on with the run that was not started', async () => {
    const checks = [check({ name: 'a', suiteId: 101 }), check({ name: 'b', suiteId: 102 })];
    const both = [run({ id: 501, suiteId: 101 }), run({ id: 502, suiteId: 102 })];
    const ask = req({ checkNames: ['a', 'b'] });
    const refusal = harness([checkRuns(checks), runsReply(both), ok(), failed('resource not accessible by integration')]);
    expect(await restart(refusal.adapter, ask)).toEqual({ outcome: 'refused', refusalKind: 'permission', count: 1 });
    expect(refusal.calls).toEqual(expected('501', '502'));

    // One more call: 501 is running again, only 502 is left.
    const followUp = harness([checkRuns(checks), runsReply([run({ id: 501, suiteId: 101, status: 'in_progress' }), run({ id: 502, suiteId: 102 })]), ok()]);
    expect(await restart(followUp.adapter, ask)).toEqual({ outcome: 'restarted', count: 1 });
    expect(followUp.calls).toEqual(expected('502'));

    const unclear = harness([checkRuns(checks), runsReply(both), ok(), failed('API rate limit exceeded')]);
    expect(await restart(unclear.adapter, ask)).toEqual({ outcome: 'ambiguous', count: 1 });
    expect(unclear.calls).toEqual(expected('501', '502'));
  });

  it('a lost answer never starts a run twice', async () => {
    const checks = [check()];
    const both = [run()];
    const afterDone = () => harness([checkRuns([check({ status: 'queued' })])]);
    // Late success: the write landed after the limit, so the answer is ambiguous.
    let lateClock = NOW;
    const lateDone = harness((args, i) => {
      if (i === 2) lateClock = '2026-11-01T12:02:00.000Z';
      return [checkRuns(checks), runsReply(both), ok()][i]!;
    }, { clock: () => lateClock });
    expect(await restart(lateDone.adapter)).toEqual({ outcome: 'ambiguous' });
    expect(lateDone.calls).toEqual(expected('500'));
    const done = afterDone();
    expect(await restart(done.adapter)).toEqual({ outcome: 'nothing-to-restart' });
    expect(done.calls).toEqual(expected().slice(0, 1));
    // The write landed although its answer was lost: a fresh call sees attempt 2 and leaves it alone while it runs.
    const landed = recordedForge();
    landed.loseNextAnswer();
    const ask = req({ checkNames: ['check'] });
    expect(await restart(landed.adapter, ask)).toEqual({ outcome: 'ambiguous' });
    expect(landed.attemptOf(12)).toBe(2);
    expect(await restart(landed.adapter, ask)).toEqual({ outcome: 'nothing-to-restart' });
    expect(landed.writes).toHaveLength(1);
    // Cancelled once more, the lost restart counts: one more is left, and then none.
    landed.end(12);
    expect(await restart(landed.adapter, ask)).toEqual({ outcome: 'restarted', count: 1 });
    landed.end(12);
    expect(await restart(landed.adapter, ask)).toEqual({ outcome: 'budget-used' });
    expect(landed.writes).toHaveLength(2);

    // No answer at all: ambiguous, then a new call reads anew and starts it.
    const never = harness([checkRuns(checks), runsReply(both), { throw: true }]);
    expect(await restart(never.adapter)).toEqual({ outcome: 'ambiguous' });
    expect(never.calls).toEqual(expected('500'));
    const retry = harness([checkRuns(checks), runsReply(both), ok()]);
    expect(await restart(retry.adapter)).toEqual({ outcome: 'restarted', count: 1 });
    expect(retry.calls).toEqual(expected('500'));

    // Late rejection: no unhandled rejection, ambiguous.
    let rejectClock = NOW;
    const lateReject = harness((args, i) => {
      if (i === 2) rejectClock = '2026-11-01T12:02:00.000Z';
      return [checkRuns(checks), runsReply(both), { throw: true } as Reply][i]!;
    }, { clock: () => rejectClock });
    expect(await restart(lateReject.adapter)).toEqual({ outcome: 'ambiguous' });
    expect(lateReject.calls).toEqual(expected('500'));
    const afterReject = afterDone();
    expect(await restart(afterReject.adapter)).toEqual({ outcome: 'nothing-to-restart' });
    expect(afterReject.calls).toEqual(expected().slice(0, 1));
  });

  it('gives the kind of a refusal', async () => {
    const checks = [check()];
    const both = [run()];
    const cases: readonly [string, 'permission' | 'protection' | 'conflict' | 'ambiguous'][] = [
      ['Resource not accessible by integration', 'permission'],
      ['protected branch', 'protection'],
      ['has conflicts', 'conflict'],
      ['gh: This workflow is already running (HTTP 403)', 'ambiguous'],
      ['API rate limit exceeded', 'ambiguous'],
    ];
    for (const [stderr, want] of cases) {
      const a = harness([checkRuns(checks), runsReply(both), failed(stderr)]);
      expect(await restart(a.adapter), stderr).toEqual(want === 'ambiguous' ? { outcome: 'ambiguous' } : { outcome: 'refused', refusalKind: want });
      expect(a.calls, stderr).toEqual(expected('500'));
    }
  });

  it('starts nothing from a part of the list', async () => {
    const tooManyChecks = harness([checkRuns([check()], 101)]);
    expect(await restart(tooManyChecks.adapter)).toEqual({ outcome: 'unavailable', reason: 'too-many-checks' });
    expect(tooManyChecks.calls).toEqual(expected().slice(0, 1));
    const tooManyRuns = harness([checkRuns([check()]), runsReply([run()], 101)]);
    expect(await restart(tooManyRuns.adapter)).toEqual({ outcome: 'unavailable', reason: 'too-many-checks' });
    expect(tooManyRuns.calls).toEqual(expected());
    const shortList = harness([checkRuns([check()], 100)]);
    expect(await restart(shortList.adapter)).toEqual({ outcome: 'unavailable', reason: 'unreadable-answer' });
    expect(shortList.calls).toEqual(expected().slice(0, 1));
    const shortRuns = harness([checkRuns([check()]), runsReply([run()], 100)]);
    expect(await restart(shortRuns.adapter)).toEqual({ outcome: 'unavailable', reason: 'unreadable-answer' });
    expect(shortRuns.calls).toEqual(expected());
    const longerChecks = harness([checkRuns([check(), check({ name: 'e2e', suiteId: 200 })], 1)]);
    expect(await restart(longerChecks.adapter)).toEqual({ outcome: 'unavailable', reason: 'unreadable-answer' });
    expect(longerChecks.calls).toEqual(expected().slice(0, 1));
    const longerRuns = harness([checkRuns([check()]), runsReply([run(), run({ id: 501, suiteId: 200 })], 1)]);
    expect(await restart(longerRuns.adapter)).toEqual({ outcome: 'unavailable', reason: 'unreadable-answer' });
    expect(longerRuns.calls).toEqual(expected());
  });

  it('starts nothing on an unreadable answer', async () => {
    const validCheck = check();
    const validRun = run();
    const cases: readonly [string, 'checks' | 'runs', string][] = [
      ['text that does not parse', 'checks', '{not json'],
      ['empty text', 'checks', ''],
      ['text above the bound', 'checks', `{"total":1,"checks":[{"name":"${'a'.repeat(1024 * 1024)}","status":"completed","conclusion":"cancelled","suiteId":100}]}`],
      ['a missing field', 'checks', JSON.stringify({ total: 1 })],
      ['null', 'checks', 'null'],
      ['a field of the wrong type', 'checks', JSON.stringify({ total: '1', checks: [] })],
      ['a wrong-typed check field', 'checks', JSON.stringify({ total: 1, checks: [{ ...validCheck, suiteId: '100' }] })],
      ['a wrong-typed conclusion', 'checks', JSON.stringify({ total: 1, checks: [{ ...validCheck, conclusion: 3 }] })],
      ['a missing conclusion', 'checks', JSON.stringify({ total: 1, checks: [{ name: 'tests', status: 'completed', suiteId: 100 }] })],
      ['an unexpected key', 'checks', JSON.stringify({ total: 1, checks: [], extra: 1 })],
      ['an unexpected key in a check', 'checks', JSON.stringify({ total: 1, checks: [{ ...validCheck, extra: 1 }] })],
      ['reserved __proto__ key', 'checks', '{"total":1,"checks":[],"__proto__":null}'],
      ['reserved constructor key', 'checks', JSON.stringify({ total: 1, checks: [], constructor: 1 })],
      ['reserved prototype key', 'checks', JSON.stringify({ total: 1, checks: [], prototype: 1 })],
      ['reserved key in a check', 'checks', '{"total":1,"checks":[{"name":"tests","status":"completed","conclusion":"cancelled","suiteId":100,"constructor":1}]}'],
      ['array-like object where a list is expected', 'checks', JSON.stringify({ total: 1, checks: { 0: validCheck, length: 1 } })],
      ['a wrong-typed run field', 'runs', JSON.stringify({ total: 1, runs: [{ ...validRun, id: '500' }] })],
      ['a wrong-typed suite id on a run', 'runs', JSON.stringify({ total: 1, runs: [{ ...validRun, suiteId: '100' }] })],
      ['a missing suite id on a run', 'runs', JSON.stringify({ total: 1, runs: [{ id: 500, headSha: HEAD, status: 'completed', runAttempt: 1 }] })],
      ['an unexpected key in a run', 'runs', JSON.stringify({ total: 1, runs: [{ ...validRun, extra: 1 }] })],
      ['a reserved key in a run', 'runs', `{"total":1,"runs":[{"id":500,"suiteId":100,"headSha":"${HEAD}","status":"completed","runAttempt":1,"__proto__":null}]}`],
      ['array-like object where the run list is expected', 'runs', JSON.stringify({ total: 1, runs: { 0: validRun, length: 1 } })],
      ['empty text on the run read', 'runs', ''],
    ];
    for (const [title, stage, stdout] of cases) {
      const replies: Reply[] = stage === 'checks'
        ? [{ exitCode: 0, stdout, stderr: '' }]
        : [checkRuns([validCheck]), { exitCode: 0, stdout, stderr: '' }];
      const a = harness(replies);
      expect(await restart(a.adapter), title).toEqual({ outcome: 'unavailable', reason: 'unreadable-answer' });
      expect(a.calls.length, `${title}: call count`).toEqual(replies.length);
    }
  });

  it('starts nothing without time or without an identity', async () => {
    const checks = [check()];
    const both = [run()];
    const beforeFirst = harness([], { clock: () => '2026-11-01T12:02:00.000Z' });
    expect(await restart(beforeFirst.adapter)).toEqual({ outcome: 'unavailable', reason: 'budget-exhausted' });
    expect(beforeFirst.calls).toEqual([]);

    let betweenClock = NOW;
    const between = harness((_args, i) => {
      if (i === 0) betweenClock = '2026-11-01T12:02:00.000Z';
      return [checkRuns(checks)][i]!;
    }, { clock: () => betweenClock });
    expect(await restart(between.adapter)).toEqual({ outcome: 'unavailable', reason: 'budget-exhausted' });
    expect(between.calls).toEqual(expected().slice(0, 1));

    let beforeWriteClock = NOW;
    const beforeWrite = harness((_args, i) => {
      if (i === 1) beforeWriteClock = '2026-11-01T12:02:00.000Z';
      return [checkRuns(checks), runsReply(both)][i]!;
    }, { clock: () => beforeWriteClock });
    expect(await restart(beforeWrite.adapter)).toEqual({ outcome: 'unavailable', reason: 'budget-exhausted' });
    expect(beforeWrite.calls).toEqual(expected());

    const noFolder = harness([], { config: {} });
    expect(await restart(noFolder.adapter)).toEqual({ outcome: 'unavailable', reason: 'no-identity' });
    expect(noFolder.calls).toEqual([]);
    const noGh = harness([], { withGh: false });
    expect(await restart(noGh.adapter)).toEqual({ outcome: 'unavailable', reason: 'no-identity' });
    expect(noGh.calls).toEqual([]);
  });

  it('refuses an invalid request without calling gh', async () => {
    const bad: readonly [string, Partial<RestartCancelledChecksRequest>][] = [
      ['short head', { headSha: HEAD.slice(0, 39) }],
      ['upper-case head', { headSha: HEAD.toUpperCase() }],
      ['empty names', { checkNames: [] }],
      ['too many names', { checkNames: Array.from({ length: 21 }, (_, i) => `check-${i}`) }],
      ['empty name', { checkNames: [''] }],
      ['too long name', { checkNames: ['x'.repeat(201)] }],
      ['too long name of wide characters', { checkNames: ['\u{1F600}'.repeat(201)] }],
      ['wrong name type', { checkNames: [5] as unknown as string[] }],
      ['bad deadline', { deadlineIso: 'not-a-date' }],
      ['bad repository', { repository: { owner: '../o', repo: REPO } }],
    ];
    for (const [label, overrides] of bad) {
      const a = harness([]);
      expect(await restart(a.adapter, req(overrides)), label).toEqual({ outcome: 'unavailable', reason: 'invalid-request' });
      expect(a.calls.length, `${label}: call count`).toEqual(0);
    }
    // A character outside the basic plane counts once.
    const wide = '\u{1F600}'.repeat(200);
    const longest = harness([checkRuns([check({ name: wide })]), runsReply([run()]), ok()]);
    expect(await restart(longest.adapter, req({ checkNames: [wide] }))).toEqual({ outcome: 'restarted', count: 1 });

    const getters = harness([]);
    const hostile: unknown = {
      repository: { owner: OWNER, repo: REPO }, headSha: HEAD, checkNames: ['tests'],
      get deadlineIso() { throw new Error('getter must not run'); },
    };
    expect(await restart(getters.adapter, hostile as RestartCancelledChecksRequest)).toEqual({ outcome: 'unavailable', reason: 'invalid-request' });
    expect(getters.calls).toEqual([]);
  });

  it('passes over an asked name that the page does not hold', async () => {
    const beside = harness([checkRuns([check()]), runsReply([run()]), ok()]);
    expect(await restart(beside.adapter, req({ checkNames: ['absent', 'tests'] }))).toEqual({ outcome: 'restarted', count: 1 });
    expect(beside.calls).toEqual(expected('500'));

    const alone = harness([checkRuns([check()])]);
    expect(await restart(alone.adapter, req({ checkNames: ['absent'] }))).toEqual({ outcome: 'nothing-to-restart' });
    expect(alone.calls).toEqual(expected().slice(0, 1));
  });

  it('starts a cancelled check beside one of another app that has no run', async () => {
    const ask = req({ checkNames: ['scan', 'bare', 'tests'] });
    const foreign = [check({ name: 'scan', suiteId: 900 }), check({ name: 'bare', suiteId: null })];
    const checks = checkRuns([...foreign, check()]);
    const suiteless = run({ id: 499, suiteId: null });
    const a = harness([checks, runsReply([suiteless, run()]), ok()]);
    expect(await restart(a.adapter, ask)).toEqual({ outcome: 'restarted', count: 1 });
    expect(a.calls).toEqual(expected('500'));

    // While the run of the other check goes on, the answer stays open; after that only the checks without a run are left.
    const during = harness([checks, runsReply([suiteless, run({ status: 'in_progress', runAttempt: 2 })])]);
    expect(await restart(during.adapter, ask)).toEqual({ outcome: 'nothing-to-restart' });
    expect(during.calls).toEqual(expected());
    const after = harness([checkRuns([...foreign, check({ conclusion: 'success' })]), runsReply([suiteless, run({ runAttempt: 2 })])]);
    expect(await restart(after.adapter, ask)).toEqual({ outcome: 'unavailable', reason: 'no-run' });
    expect(after.calls).toEqual(expected());
  });

  it('starts the recorded cancelled runs of a renamed repository that is asked for under its old name', async () => {
    const forge = recordedForge();
    const ask = req({ repository: { owner: 'example', repo: 'old-name' }, checkNames: ['tests (cli)', 'build-test', 'check', 'code analysis'] });
    expect(await restart(forge.adapter, ask)).toEqual({ outcome: 'restarted', count: 2 });
    expect(forge.writes).toEqual(['repos/example/old-name/actions/runs/14/rerun', 'repos/example/old-name/actions/runs/12/rerun']);
  });

  it('lets overlapping calls start the last attempt only once', async () => {
    const forge = recordedForge(2);
    const ask = req({ checkNames: ['check'] });
    // Both calls read the run at its second attempt before either of them writes.
    const answers = await Promise.all([restart(forge.adapter, ask), restart(forge.adapter, ask)]);
    expect(answers).toEqual([{ outcome: 'restarted', count: 1 }, { outcome: 'ambiguous' }]);
    expect(forge.attemptOf(12)).toBe(3);
    forge.end(12);
    expect(await restart(forge.adapter, ask)).toEqual({ outcome: 'budget-used' });
    expect(forge.attemptOf(12)).toBe(3);
  });

  it('keeps the count when a later write stops on the budget', async () => {
    const checks = [check({ name: 'a', suiteId: 101 }), check({ name: 'b', suiteId: 102 })];
    const both = [run({ id: 501, suiteId: 101 }), run({ id: 502, suiteId: 102 })];
    const ask = req({ checkNames: ['a', 'b'] });
    // Two readings per answered call; the first write is in time, the next budget check is not.
    let readings = 0;
    const stopped = harness([checkRuns(checks), runsReply(both), ok()], {
      clock: () => {
        readings += 1;
        return readings <= 6 ? NOW : '2026-11-01T12:02:00.000Z';
      },
    });
    expect(await restart(stopped.adapter, ask)).toEqual({ outcome: 'unavailable', reason: 'budget-exhausted', count: 1 });
    expect(stopped.calls).toEqual(expected('501'));

    const followUp = harness([checkRuns(checks), runsReply([run({ id: 501, suiteId: 101, status: 'in_progress' }), run({ id: 502, suiteId: 102 })]), ok()]);
    expect(await restart(followUp.adapter, ask)).toEqual({ outcome: 'restarted', count: 1 });
    expect(followUp.calls).toEqual(expected('502'));
  });

  it('keeps the count when a later write is refused', async () => {
    const checks = [check({ name: 'a', suiteId: 101 }), check({ name: 'b', suiteId: 102 })];
    const both = [run({ id: 501, suiteId: 101 }), run({ id: 502, suiteId: 102 })];
    const ask = req({ checkNames: ['a', 'b'] });
    const refused = harness([checkRuns(checks), runsReply(both), ok(), failed('protected branch')]);
    expect(await restart(refused.adapter, ask)).toEqual({ outcome: 'refused', refusalKind: 'protection', count: 1 });
    expect(refused.calls).toEqual(expected('501', '502'));

    const followUp = harness([checkRuns(checks), runsReply([run({ id: 501, suiteId: 101, status: 'in_progress' }), run({ id: 502, suiteId: 102 })]), ok()]);
    expect(await restart(followUp.adapter, ask)).toEqual({ outcome: 'restarted', count: 1 });
    expect(followUp.calls).toEqual(expected('502'));

    const lost = harness([checkRuns(checks), runsReply(both), ok(), { throw: true }]);
    expect(await restart(lost.adapter, ask)).toEqual({ outcome: 'ambiguous', count: 1 });
    expect(lost.calls).toEqual(expected('501', '502'));
  });
});
