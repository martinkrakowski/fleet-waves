// The once-per-head rerun of the failed jobs of a watched head's required workflow.
import { describe, expect, it } from 'vitest';

import { CiFailureDetailsAdapter } from '../CiFailureDetailsAdapter.adapter.js';
import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';

const HEAD = 'a'.repeat(40);
const REPOSITORY = 'o/r';

type Call = readonly string[];
type Node = Record<string, unknown>;

const check = (name: string, conclusion: string | null, extra: Node = {}): Node => ({
  __typename: 'CheckRun',
  databaseId: name.length + 100,
  name,
  status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED',
  conclusion,
  checkSuite: { app: { slug: 'github-actions' } },
  ...extra,
});
const status = (context: string, state: string): Node => ({ __typename: 'StatusContext', context, state });
const rollup = (nodes: readonly Node[]): { exitCode: number; stdout: string } => ({
  exitCode: 0,
  stdout: JSON.stringify({
    data: { repository: { object: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes } } } } },
  }),
});

const GATE_RUNS_JQ =
  '{runs: [.workflow_runs[] | {id, run_attempt, status, conclusion, head_sha, event, path, repository: .head_repository.full_name}]}';
const GATE_JOBS_JQ = '{total: .total_count, jobs: [.jobs[] | {name, conclusion, head_sha}]}';

const gateRun = (over: Node = {}): Node => ({
  id: 30,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'failure',
  head_sha: HEAD,
  event: 'pull_request',
  path: '.github/workflows/gate.yml',
  repository: REPOSITORY,
  ...over,
});
const runsAnswer = (runs: readonly Node[], over: Node = {}): { exitCode: number; stdout: string } => ({
  exitCode: 0,
  stdout: JSON.stringify({ runs, ...over }),
});
const jobsAnswer = (total: number, jobs: readonly unknown[]): { exitCode: number; stdout: string } => ({
  exitCode: 0,
  stdout: JSON.stringify({ total, jobs }),
});
const job = (name: string, conclusion: unknown, headSha: string = HEAD): Node => ({ name, conclusion, head_sha: headSha });

interface Forge {
  /** The answers by kind: contexts graphql, runs, jobs, the rerun POST. */
  contexts: { exitCode: number; stdout: string };
  runs: { exitCode: number; stdout: string } | null;
  /** Successive run answers, when the state changes between the first read and the read after a POST. */
  runAnswers?: readonly ({ exitCode: number; stdout: string } | null)[];
  jobs: { exitCode: number; stdout: string } | null;
  post: { exitCode: number } | null;
  readonly calls: Call[];
}

function forge(over: Partial<Forge> = {}): { adapter: CiFailureDetailsAdapter; forge: Forge } {
  const state: Forge = {
    contexts: rollup([check('tests', 'FAILURE'), check('ci', 'SUCCESS')]),
    runs: runsAnswer([gateRun()]),
    jobs: jobsAnswer(2, [job('gate', 'success'), job('tests', 'failure')]),
    post: { exitCode: 0 },
    calls: [],
    ...over,
  };
  let runReadCount = 0;
  const adapter = new CiFailureDetailsAdapter({
    owner: 'o',
    repo: 'r',
    runGh: async (args) => {
      state.calls.push(args);
      const answer: GhInvocationResult = { stdout: '', stderr: '', exitCode: 0 };
      if (args.includes('graphql')) {
        return { ...answer, ...state.contexts };
      }
      if (args.includes('--method')) {
        return state.post === null ? { ...answer, exitCode: 1 } : { ...answer, ...state.post };
      }
      if (args.some((arg) => arg.includes('/jobs?'))) {
        return state.jobs === null ? { ...answer, exitCode: 1 } : { ...answer, ...state.jobs };
      }
      const sequence = state.runAnswers;
      if (sequence !== undefined) {
        const selected = sequence[runReadCount];
        runReadCount += 1;
        return selected === undefined || selected === null ? { ...answer, exitCode: 1 } : { ...answer, ...selected };
      }
      return state.runs === null ? { ...answer, exitCode: 1 } : { ...answer, ...state.runs };
    },
  });
  return { adapter, forge: state };
}

const reruns = (calls: Call[]): Call | undefined => calls.find((call) => call.some((arg) => arg.includes('rerun-failed-jobs')));

describe('CiFailureDetailsAdapter rerunFailedJobsOnce', () => {
  it('reruns only the failed jobs once for an eligible failure', async () => {
    const { adapter, forge: state } = forge();
    expect(await adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'rerunning' });
    expect(reruns(state.calls)).toEqual([
      'api',
      '--method',
      'POST',
      `repos/${REPOSITORY}/actions/runs/30/rerun-failed-jobs`,
    ]);
  });

  it('does not rerun a head a second time', async () => {
    const second = forge({ runs: runsAnswer([gateRun({ run_attempt: 2 })]) });
    expect(await second.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });
    expect(reruns(second.forge.calls)).toBeUndefined();

    const secondRed = forge({ runs: runsAnswer([gateRun({ run_attempt: 2, status: 'in_progress' })]) });
    expect(await secondRed.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'rerunning' });

    const finished = forge({ runs: runsAnswer([gateRun({ run_attempt: 2, status: 'completed' })]) });
    expect(await finished.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });
    expect(reruns(finished.forge.calls)).toBeUndefined();
  });

  it('never reruns gitleaks, audit, premerge or a check outside the run', async () => {
    for (const name of ['gitleaks', 'audit']) {
      const refused = forge({ contexts: rollup([check(name, 'FAILURE'), check('ci', 'SUCCESS')]) });
      expect(await refused.adapter.rerunFailedJobsOnce({ headSha: HEAD }), name).toEqual({ outcome: 'not-eligible' });
      expect(refused.forge.calls).toHaveLength(1);
    }
    const outside = forge({ jobs: jobsAnswer(2, [job('gate', 'success'), job('build-test', 'failure')]) });
    expect(await outside.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });
    expect(reruns(outside.forge.calls)).toBeUndefined();

    const otherApp = forge({ contexts: rollup([check('tests', 'FAILURE', { checkSuite: { app: { slug: 'other-app' } } })]) });
    expect(await otherApp.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });
    expect(otherApp.forge.calls).toHaveLength(1);
  });

  it('waits without posting while the first attempt still runs', async () => {
    const waiting = forge({ runs: runsAnswer([gateRun({ status: 'in_progress' })]) });
    expect(await waiting.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'still-running' });
    expect(reruns(waiting.forge.calls)).toBeUndefined();
    expect(waiting.forge.calls).toHaveLength(2);
    expect(await forge({ runs: runsAnswer([]) }).adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({
      outcome: 'not-eligible',
    });
  });

  it('refuses the rerun for a red status and ignores a pending one', async () => {
    const redStatus = forge({ contexts: rollup([status('premerge', 'FAILURE'), check('tests', 'FAILURE')]) });
    expect(await redStatus.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });
    expect(redStatus.forge.calls).toHaveLength(1);

    const errorStatus = forge({ contexts: rollup([status('premerge', 'ERROR'), check('tests', 'FAILURE')]) });
    expect(await errorStatus.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });

    const pendingIgnored = forge({
      contexts: rollup([status('legacy/ci', 'PENDING'), status('legacy/other', 'EXPECTED'), check('tests', 'FAILURE')]),
    });
    expect(await pendingIgnored.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'rerunning' });

    const pendingAlone = forge({ contexts: rollup([status('legacy/ci', 'PENDING'), check('ci', 'SUCCESS')]) });
    expect(await pendingAlone.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });
    expect(pendingAlone.forge.calls).toHaveLength(1);
  });

  it('asks the forge only for the fields it decodes', async () => {
    const { adapter, forge: state } = forge();
    await adapter.rerunFailedJobsOnce({ headSha: HEAD });
    expect(state.calls.filter((call) => call.includes('--jq')).map((call) => call[call.indexOf('--jq') + 1])).toEqual([
      GATE_RUNS_JQ,
      GATE_JOBS_JQ,
    ]);
    expect(state.calls.every((call) => call.includes('--jq') || call.includes('graphql') || call.includes('--method'))).toBe(true);
  });

  it('leaves the failure when the forge cannot be read or refuses the rerun', async () => {
    const unreadable = forge({ runs: null });
    expect(await unreadable.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'unknown' });

    const unreadableContexts = forge({ contexts: { exitCode: 1, stdout: '' } });
    expect(await unreadableContexts.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'unknown' });

    const refusedPost = forge({ post: { exitCode: 1 } });
    expect(await refusedPost.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'unknown' });

    const refusedPostRerunning = forge({
      post: { exitCode: 1 },
      runAnswers: [
        runsAnswer([gateRun()]),
        runsAnswer([gateRun({ run_attempt: 2, status: 'in_progress' })]),
      ],
    });
    expect(await refusedPostRerunning.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'rerunning' });

    const refusedPostUnreadable = forge({ post: { exitCode: 1 }, runs: null });
    expect(await refusedPostUnreadable.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'unknown' });
  });

  it('does not mistake another run for the target rerun after a refused POST', async () => {
    const { adapter, forge: state } = forge({
      post: { exitCode: 1 },
      runAnswers: [
        runsAnswer([gateRun()]),
        runsAnswer([gateRun(), gateRun({ id: 31, run_attempt: 2, status: 'in_progress' })]),
      ],
    });
    expect(await adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'unknown' });
    expect(reruns(state.calls)).toEqual([
      'api',
      '--method',
      'POST',
      `repos/${REPOSITORY}/actions/runs/30/rerun-failed-jobs`,
    ]);
  });

  it('decodes nothing but the projected answers of the runs and the jobs', async () => {
    for (const runs of [
      runsAnswer([gateRun({ extra: 1 })]),
      runsAnswer([{ ...gateRun(), id: 'not-a-number' }]),
      runsAnswer([{ ...gateRun(), run_attempt: 0 }]),
      { exitCode: 0, stdout: 'not json' },
      { exitCode: 0, stdout: JSON.stringify({ runs: [gateRun()] }) + ' '.repeat(1_048_577) },
      { exitCode: 0, stdout: JSON.stringify({ runs: [gateRun()], surprise: 1 }) },
      { exitCode: 0, stdout: JSON.stringify({ runs: [gateRun()], ['__proto__']: {} }) },
    ] as { exitCode: number; stdout: string }[]) {
      const hostile = forge({ runs });
      expect(await hostile.adapter.rerunFailedJobsOnce({ headSha: HEAD }), JSON.stringify(runs).slice(0, 60)).toEqual({
        outcome: 'unknown',
      });
    }
    const anotherHead = forge({ runs: runsAnswer([gateRun({ head_sha: 'b'.repeat(40) })]) });
    expect(await anotherHead.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });

    for (const jobs of [
      jobsAnswer(3, [job('gate', 'success'), job('tests', 'failure')]),
      jobsAnswer(1, [job('gate', 'success'), job('tests', 'failure')]),
      jobsAnswer(2, [job('gate', 'success'), job('tests', 'failure', 'b'.repeat(40))]),
      jobsAnswer(2, [job('gate', 'success'), job('tests', 'failure'), { surprise: true }]),
      jobsAnswer(2, [job('gate', 'success'), { name: 'tests' }]),
      jobsAnswer(2, [job('gate', 'success'), 'not-an-object']),
      { exitCode: 0, stdout: 'no json at all' },
    ] as { exitCode: number; stdout: string }[]) {
      const hostile = forge({ jobs });
      expect(await hostile.adapter.rerunFailedJobsOnce({ headSha: HEAD }), JSON.stringify(jobs).slice(0, 60)).toEqual({
        outcome: 'unknown',
      });
      expect(reruns(hostile.forge.calls)).toBeUndefined();
    }
    const nullConclusion = forge({ jobs: jobsAnswer(2, [job('gate', 'success'), job('tests', null)]) });
    expect(await nullConclusion.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });
  });

  it('treats a red check run as red whatever its non-passing conclusion is', async () => {
    for (const conclusion of ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'STALE', 'ACTION_REQUIRED']) {
      const red = forge({
        contexts: rollup([check('tests', conclusion), check('ci', 'SUCCESS'), check('docs', 'SKIPPED')]),
        jobs: jobsAnswer(2, [job('gate', 'success'), job('tests', 'timed_out')]),
      });
      expect(await red.adapter.rerunFailedJobsOnce({ headSha: HEAD }), String(conclusion)).toEqual({
        outcome: 'rerunning',
      });
    }
    // A complete check run with no conclusion at all is red too.
    const noConclusion = forge({
      contexts: rollup([check('tests', null, { status: 'COMPLETED' }), check('ci', 'SUCCESS')]),
      jobs: jobsAnswer(2, [job('gate', 'success'), job('tests', 'failure')]),
    });
    expect(await noConclusion.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'rerunning' });
  });

  it('answers unknown for a head, repository or runGh that is not configured', async () => {
    expect(await new CiFailureDetailsAdapter().rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'unknown' });
    expect(
      await new CiFailureDetailsAdapter({ owner: 'o', repo: 'r', runGh: async () => ({ stdout: '', stderr: '', exitCode: 0 }) }).rerunFailedJobsOnce({
        headSha: 'nothex',
      }),
    ).toEqual({ outcome: 'unknown' });
  });
});
