import { describe, expect, it } from 'vitest';

import { GATE_FLAKE_QUARANTINE_FILES } from '../../../domain/gate-flake-quarantine.js';
import { CiSuiteResultsAdapter } from '../CiSuiteResultsAdapter.adapter.js';

const HEAD = 'a'.repeat(40);
const TEST = ['yarn', 'test'];
const BIN = ['yarn', 'test:bin'];
const E2E = ['yarn', 'test:e2e'];
const ALL = [TEST, BIN, E2E];
const STAMP = '2026-12-21T22:21:54.6797316Z ';
const FLAKY = GATE_FLAKE_QUARANTINE_FILES.find((file) => file.startsWith('apps/cli/'))!;

type Json = Record<string, unknown>;
const run = (over: Json = {}): Json => ({
  id: 7,
  run_attempt: 1,
  head_sha: HEAD,
  event: 'pull_request',
  path: '.github/workflows/gate.yml',
  head_repository: { full_name: 'o/r' },
  status: 'completed',
  ...over,
});
const job = (id: number, name: string, conclusion: string | null = 'success', head_sha = HEAD): Json => ({ id, name, conclusion, head_sha });
const GREEN = [job(1, 'changes'), job(2, 'build-test'), job(3, 'tests (cli)'), job(4, 'shell (1/4)'), job(5, 'e2e'), job(9, 'gate')];
/** The green job list with some jobs given another conclusion; `gate` then failed. */
const red = (...changed: Json[]): Json[] =>
  GREEN.map((entry) => (entry.name === 'gate' ? job(9, 'gate', 'failure') : (changed.find((other) => other.name === entry.name) ?? entry)));
const cliLog = (...lines: string[]): string =>
  ['##[error]command (/home/runner/work/r/r/apps/cli) yarn run test exited (1)', ...lines, '##[error]Process completed with exit code 1.', 'Post job cleanup.']
    .map((line) => STAMP + line)
    .join('\n');

function forge(over: { runs?: unknown; jobs?: unknown; logs?: Record<number, string>; post?: number; rerunSeen?: Json } = {}) {
  const calls: string[][] = [];
  let posted = false;
  const adapter = new CiSuiteResultsAdapter({
    owner: 'o',
    repo: 'r',
    now: () => new Date('2026-12-22T10:00:00Z'),
    runGh: async (args) => {
      calls.push([...args]);
      const path = args.find((arg) => arg.startsWith('repos/')) ?? '';
      const answer = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: '' });
      if (args.includes('POST')) {
        posted = true;
        return answer('', over.post ?? 0);
      }
      if (path.includes('/workflows/gate.yml/runs?')) {
        const runs = posted && over.rerunSeen !== undefined ? [over.rerunSeen] : (over.runs ?? [run()]);
        return answer(typeof runs === 'string' ? runs : JSON.stringify({ workflow_runs: runs }));
      }
      if (path.includes('/jobs?')) {
        const jobs = over.jobs ?? GREEN;
        return answer(JSON.stringify(Array.isArray(jobs) ? { total_count: jobs.length, jobs } : jobs));
      }
      const log = over.logs?.[Number(/jobs\/(\d+)\/logs$/.exec(path)?.[1])];
      return log === undefined ? answer('', 1) : answer(log);
    },
  });
  return { adapter, calls, posts: () => calls.filter((args) => args.includes('POST')) };
}

const read = (f: ReturnType<typeof forge>, suites: readonly (readonly string[])[] = ALL) =>
  f.adapter.readCiSuiteResults({ headSha: HEAD, suites });

describe('CiSuiteResultsAdapter', () => {
  it('passes every suite on a successful gate at the exact head', async () => {
    const answer = await read(forge());
    expect(answer).toMatchObject({ outcome: 'evaluated', results: [{ verdict: 'pass' }, { verdict: 'pass' }, { verdict: 'pass' }] });
  });

  it.each([
    ['no run', []],
    ['a run of another head', [run({ head_sha: 'b'.repeat(40) })]],
    ['a manual run', [run({ event: 'workflow_dispatch' })]],
    ['another workflow', [run({ path: '.github/workflows/other.yml' })]],
    ['a run from a fork', [run({ head_repository: { full_name: 'x/r' } })]],
    ['a run still going', [run({ status: 'in_progress' })]],
    ['a newer run still going beside a finished one', [run(), run({ id: 8, status: 'queued' })]],
    ['an unreadable run', [{ id: 'x' }]],
    ['an unreadable answer', 'not json'],
  ])('is pending, never a pass: %s', async (_name, runs) => {
    expect(await read(forge({ runs }))).toMatchObject({ outcome: 'pending' });
  });

  it.each([
    ['no gate job', GREEN.slice(0, -1)],
    ['a gate withheld under another name', [...GREEN.slice(0, -1), job(9, 'gate-withheld')]],
    ['two gate jobs', [...GREEN, job(10, 'gate')]],
    ['a job of another head', [...GREEN.slice(0, -1), job(9, 'gate', 'success', 'b'.repeat(40))]],
    ['a cut-off job list', { total_count: 101, jobs: GREEN }],
  ])('is pending on a finished run with %s', async (_name, jobs) => {
    const f = forge({ jobs });
    expect(await read(f)).toMatchObject({ outcome: 'pending' });
    expect(f.posts()).toHaveLength(0);
  });

  it('a skipped or neutral gate is never a pass', async () => {
    for (const conclusion of ['skipped', 'neutral', 'cancelled', null]) {
      const f = forge({ runs: [run({ run_attempt: 2 })], jobs: [...GREEN.slice(0, -1), job(9, 'gate', conclusion)] });
      expect(await read(f)).toMatchObject({ outcome: 'unavailable' });
    }
  });

  it('counts a failure against the suite its job runs, with the job, the test and the file', async () => {
    const f = forge({
      jobs: red(job(3, 'tests (cli)', 'failure')),
      logs: { 3: cliLog('noise', ' FAIL  src/__tests__/a.test.ts > does a thing', 'AssertionError: expected 1 to be 2') },
    });
    const answer = await read(f);
    expect(answer).toMatchObject({ outcome: 'evaluated', results: [{ verdict: 'fail' }, { verdict: 'pass' }, { verdict: 'pass' }] });
    const failed = answer.outcome === 'evaluated' ? answer.results[0]! : undefined;
    expect(failed?.detail).toBe('failed in CI run 7: tests (cli)');
    expect(failed?.failingFiles).toEqual(['apps/cli/src/__tests__/a.test.ts']);
    expect(failed?.outputTail).toContain('src/__tests__/a.test.ts > does a thing');
    expect(failed?.outputTail).not.toContain('noise');
    expect(failed?.outputTail).not.toContain('2026-12-21T22');
    expect(f.posts()).toHaveLength(0);
  });

  it('names shell and e2e failures against their own suites, and any other job against the first', async () => {
    const f = forge({
      jobs: red(job(4, 'shell (1/4)', 'failure'), job(5, 'e2e', 'failure')),
      logs: { 4: cliLog('ok 1 - fine', 'not ok 2 - broken'), 5: cliLog(' FAIL  src/__tests__/e2e/z.e2e.test.ts > z') },
    });
    expect(await read(f)).toMatchObject({ results: [{ verdict: 'pass' }, { verdict: 'fail' }, { verdict: 'fail' }] });
    const built = forge({ jobs: red(job(2, 'build-test', 'failure')) });
    expect(await read(built, [BIN, E2E])).toMatchObject({ results: [{ verdict: 'fail' }, { verdict: 'pass' }] });
  });

  it('screens and bounds log text', async () => {
    const secret = 'ghp_' + 'a1B2'.repeat(9);
    const f = forge({
      jobs: red(job(3, 'tests (cli)', 'failure')),
      logs: { 3: cliLog(' FAIL  src/a.test.ts > a', 'token ' + secret, ...Array.from({ length: 5000 }, () => 'x'.repeat(200))) },
    });
    const answer = await read(f);
    const tail = answer.outcome === 'evaluated' ? (answer.results[0]?.outputTail ?? '') : '';
    expect(tail).not.toContain(secret);
    expect(tail).toContain('src/a.test.ts');
    expect(tail.length).toBeLessThan(32 * 1024);
  });

  it('still reports the failing job when its log cannot be read', async () => {
    const answer = await read(forge({ jobs: red(job(3, 'tests (cli)', 'failure')) }));
    expect(answer).toMatchObject({ outcome: 'evaluated', results: [{ verdict: 'fail', failingFiles: [] }, {}, {}] });
  });

  it('runs the failed jobs again once when every named file is a known flake', async () => {
    const logs = { 3: cliLog(` FAIL  ${FLAKY.slice('apps/cli/'.length)} > sometimes`) };
    const first = forge({ jobs: red(job(3, 'tests (cli)', 'failure')), logs });
    expect(await read(first)).toMatchObject({ outcome: 'pending' });
    expect(first.posts().map((args) => args.at(-1))).toEqual(['repos/o/r/actions/runs/7/rerun-failed-jobs']);
    const second = forge({ runs: [run({ run_attempt: 2 })], jobs: red(job(3, 'tests (cli)', 'failure')), logs });
    expect(await read(second)).toMatchObject({ outcome: 'evaluated', results: [{ verdict: 'fail' }, {}, {}] });
    expect(second.posts()).toHaveLength(0);
  });

  it('does not run CI again when a failure beside the flake is not a known one', async () => {
    const f = forge({
      jobs: red(job(3, 'tests (cli)', 'failure')),
      logs: { 3: cliLog(` FAIL  ${FLAKY.slice('apps/cli/'.length)} > sometimes`, ' FAIL  src/real.test.ts > always') },
    });
    expect(await read(f)).toMatchObject({ outcome: 'evaluated' });
    expect(f.posts()).toHaveLength(0);
  });

  it('runs again once when a job ended without a result, and then says so instead of blaming the lane', async () => {
    const jobs = red(job(5, 'e2e', 'cancelled'));
    const first = forge({ jobs });
    expect(await read(first)).toMatchObject({ outcome: 'pending' });
    expect(first.posts()).toHaveLength(1);
    expect(await read(forge({ runs: [run({ run_attempt: 2 })], jobs }))).toMatchObject({ outcome: 'unavailable' });
  });

  it('a refused re-run is final unless the run is already going again', async () => {
    const jobs = red(job(5, 'e2e', 'timed_out'));
    expect(await read(forge({ jobs, post: 1 }))).toMatchObject({ outcome: 'unavailable' });
    const going = forge({ jobs, post: 1, rerunSeen: run({ run_attempt: 2, status: 'in_progress' }) });
    expect(await read(going)).toMatchObject({ outcome: 'pending' });
  });

  it('is unavailable without a configured repository or a full head sha', async () => {
    const request = { headSha: HEAD, suites: ALL };
    expect(await new CiSuiteResultsAdapter().readCiSuiteResults(request)).toMatchObject({ outcome: 'unavailable' });
    expect(await forge().adapter.readCiSuiteResults({ ...request, headSha: 'abc' })).toMatchObject({ outcome: 'unavailable' });
  });
});
