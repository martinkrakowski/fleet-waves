// The once-per-head rerun of the failed jobs of a watched head's required workflow.
import { describe, expect, it } from 'vitest';

import { RENAMED_REPOSITORY_ANSWERS } from './fixtures/renamed-repository-gate-answers.js';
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
  '{total: .total_count, runs: [.workflow_runs[] | {id, run_attempt, status, conclusion, head_sha, event, path, head_repository: .head_repository.full_name, base_repository: .repository.full_name}]}';
const GATE_JOBS_JQ = '{total: .total_count, jobs: [.jobs[] | {name, conclusion, head_sha}]}';

const gateRun = (over: Node = {}): Node => ({
  id: 30,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'failure',
  head_sha: HEAD,
  event: 'pull_request',
  path: '.github/workflows/gate.yml',
  head_repository: REPOSITORY,
  base_repository: REPOSITORY,
  ...over,
});
const runsAnswer = (runs: readonly Node[], over: Node = {}): { exitCode: number; stdout: string } => ({
  exitCode: 0,
  stdout: JSON.stringify({ total: runs.length, runs, ...over }),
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
  runAnswers?: readonly ({ exitCode: number; stdout: string } | 'throws' | null)[];
  jobs: { exitCode: number; stdout: string } | null;
  post: { exitCode: number } | null;
  /** The kind of call that throws instead of answering. */
  throwing?: 'graphql' | '/runs?' | '/jobs?' | '--method';
  readonly calls: Call[];
  readonly timeouts: (number | undefined)[];
  /** The adapter's own options, over the configured repository `o/r`. */
  options?: { readonly owner?: string | undefined; readonly repo?: string | undefined; readonly timeoutMs?: number };
}

function forge(over: Partial<Forge> = {}): { adapter: CiFailureDetailsAdapter; forge: Forge } {
  const state: Forge = {
    contexts: rollup([check('tests', 'FAILURE'), check('ci', 'SUCCESS')]),
    runs: runsAnswer([gateRun()]),
    jobs: jobsAnswer(2, [job('gate', 'success'), job('tests', 'failure')]),
    post: { exitCode: 0 },
    calls: [],
    timeouts: [],
    ...over,
  };
  let runReadCount = 0;
  const adapter = new CiFailureDetailsAdapter({
    owner: 'o',
    repo: 'r',
    ...state.options,
    runGh: async (args, timeoutMs) => {
      state.calls.push(args);
      state.timeouts.push(timeoutMs);
      const { throwing } = state;
      if (throwing !== undefined && args.some((arg) => arg === throwing || arg.includes(`/actions/`) && arg.includes(throwing))) {
        throw new Error('forge down');
      }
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
        if (selected === 'throws') {
          throw new Error('forge down');
        }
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

  it('reruns the recorded failure of a renamed repository that is configured under its old name', async () => {
    const { head, rollupNodes, runs, jobs } = RENAMED_REPOSITORY_ANSWERS;
    const calls: Call[] = [];
    // The forge answers the old name with the new one; each answer holds exactly the fields the query asks for.
    const project = (query: string, raw: unknown): Node =>
      Object.fromEntries(
        query.split(',').map((part) => {
          const [name = '', path = `.${name}`] = part.trim().split(': ');
          return [name, path.split('.').slice(1).reduce<unknown>((value, key) => (value as Node)[key], raw)];
        }),
      );
    const adapter = new CiFailureDetailsAdapter({
      owner: 'martinkrakowski',
      repo: 'fleet-v2',
      runGh: async (args) => {
        calls.push(args);
        const answer = { exitCode: 0, stderr: '' };
        if (args.includes('graphql')) {
          return { ...answer, ...rollup(rollupNodes) };
        }
        if (args.includes('--method')) {
          return { ...answer, stdout: '' };
        }
        const fields = /\| \{(.*?)\}\]/.exec(args[args.indexOf('--jq') + 1] ?? '')?.[1] ?? '';
        const [list, raw] = args[1]?.includes('/jobs?') === true ? ['jobs', jobs] as const : ['runs', runs] as const;
        return { ...answer, stdout: JSON.stringify({ total: raw.length, [list]: raw.map((item) => project(fields, item)) }) };
      },
    });
    expect(await adapter.rerunFailedJobsOnce({ headSha: head })).toEqual({ outcome: 'rerunning' });
    expect(reruns(calls)?.at(-1)).toBe(`repos/martinkrakowski/fleet-v2/actions/runs/${runs[0].id}/rerun-failed-jobs`);
  });

  it('does not rerun a head a second time', async () => {
    const second = forge({ runs: runsAnswer([gateRun({ run_attempt: 2 })]) });
    expect(await second.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });
    expect(reruns(second.forge.calls)).toBeUndefined();

    const secondRunning = forge({ runs: runsAnswer([gateRun({ run_attempt: 2, status: 'in_progress' })]) });
    expect(await secondRunning.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'rerunning' });
    expect(reruns(secondRunning.forge.calls)).toBeUndefined();
  });

  it('never reruns gitleaks, audit, premerge or a check outside the run', async () => {
    for (const name of ['gitleaks', 'audit']) {
      // The run holds the failed job, so only the never-rerun list refuses it.
      const refused = forge({
        contexts: rollup([check(name, 'FAILURE'), check('ci', 'SUCCESS')]),
        jobs: jobsAnswer(1, [job(name, 'failure')]),
      });
      expect(await refused.adapter.rerunFailedJobsOnce({ headSha: HEAD }), name).toEqual({ outcome: 'not-eligible' });
      expect(refused.forge.calls).toHaveLength(1);
    }
    const premerge = forge({ contexts: rollup([status('premerge', 'FAILURE')]), jobs: jobsAnswer(1, [job('premerge', 'failure')]) });
    expect(await premerge.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });
    expect(premerge.forge.calls).toHaveLength(1);

    const outside = forge({ jobs: jobsAnswer(2, [job('gate', 'success'), job('build-test', 'failure')]) });
    expect(await outside.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });
    expect(reruns(outside.forge.calls)).toBeUndefined();

    const otherApp = forge({ contexts: rollup([check('tests', 'FAILURE', { checkSuite: { app: { slug: 'other-app' } } })]) });
    expect(await otherApp.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });
    expect(otherApp.forge.calls).toHaveLength(1);
  });

  it('waits without posting while the first attempt still runs', async () => {
    for (const unfinished of ['queued', 'in_progress', 'waiting', 'requested', 'pending']) {
      const early = forge({ runs: runsAnswer([gateRun({ status: unfinished, conclusion: null })]) });
      expect(await early.adapter.rerunFailedJobsOnce({ headSha: HEAD }), unfinished).toEqual({ outcome: 'still-running' });
      expect(reruns(early.forge.calls)).toBeUndefined();
    }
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

    const unreadableJobs = forge({ jobs: null });
    expect(await unreadableJobs.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'unknown' });
    expect(reruns(unreadableJobs.forge.calls)).toBeUndefined();

    for (const throwing of ['graphql', '/runs?', '/jobs?', '--method'] as const) {
      const broken = forge({ throwing });
      expect(await broken.adapter.rerunFailedJobsOnce({ headSha: HEAD }), throwing).toEqual({ outcome: 'unknown' });
    }

    const refusedPostUnreadable = forge({ post: { exitCode: 1 }, runAnswers: [runsAnswer([gateRun()]), null] });
    expect(await refusedPostUnreadable.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'unknown' });

    const rereadThrows = forge({ post: { exitCode: 1 }, runAnswers: [runsAnswer([gateRun()]), 'throws'] });
    expect(await rereadThrows.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'unknown' });
    expect(rereadThrows.forge.calls).toHaveLength(5);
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

  it('recognises a rerun that started although the POST threw', async () => {
    const { adapter } = forge({
      throwing: '--method',
      runAnswers: [runsAnswer([gateRun()]), runsAnswer([gateRun({ run_attempt: 2, status: 'in_progress' })])],
    });
    expect(await adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'rerunning' });
  });

  it('keeps every read to one page and the configured timeout', async () => {
    const { adapter, forge: state } = forge();
    await adapter.rerunFailedJobsOnce({ headSha: HEAD });
    expect(state.calls).toHaveLength(4);
    expect(state.timeouts).toEqual([30_000, 30_000, 30_000, 30_000]);
    const paths = state.calls.flat().filter((arg) => arg.startsWith('repos/') && arg.includes('?'));
    expect(paths).toEqual([
      `repos/${REPOSITORY}/actions/workflows/gate.yml/runs?head_sha=${HEAD}&event=pull_request&per_page=100`,
      `repos/${REPOSITORY}/actions/runs/30/jobs?filter=latest&per_page=100`,
    ]);
    expect(state.calls.flat()).not.toContain('--paginate');

    const shorter = forge({ options: { timeoutMs: 5_000 } });
    await shorter.adapter.rerunFailedJobsOnce({ headSha: HEAD });
    expect(shorter.forge.timeouts).toEqual([5_000, 5_000, 5_000, 5_000]);
  });

  describe('projected answers', () => {
    const validRuns: Node = { total: 1, runs: [gateRun()] };
    const validAfter: Node = { total: 1, runs: [gateRun({ run_attempt: 2, status: 'in_progress' })] };
    const validJobs: Node = { total: 1, jobs: [job('tests', 'failure')] };
    const answer = (stdout: string) => ({ exitCode: 0, stdout });

    /** Values of the declared type that a field of a run may still not hold. */
    const badRuns: Node[] = [
      { id: 0 }, { run_attempt: 0 }, { head_sha: 'a'.repeat(39) }, { head_sha: 'A'.repeat(40) },
      { status: '' }, { status: 'bogus' }, { status: 'completed', conclusion: null },
    ];

    /** Each answer the adapter decodes, alone replaced by a given text while every other answer stays valid. */
    const boundaries = [
      {
        name: 'runs', list: 'runs', valid: validRuns, posts: false,
        fields: ['id', 'run_attempt', 'status', 'conclusion', 'head_sha', 'event', 'path', 'head_repository', 'base_repository'],
        nullable: ['conclusion'],
        bad: badRuns,
        over: (text: string): Partial<Forge> => ({ runs: answer(text) }),
      },
      {
        name: 'runs after a refused POST', list: 'runs', valid: validAfter, posts: true,
        fields: ['id', 'run_attempt', 'status', 'conclusion', 'head_sha', 'event', 'path', 'head_repository', 'base_repository'],
        nullable: ['conclusion'],
        bad: badRuns,
        over: (text: string): Partial<Forge> => ({ post: null, runAnswers: [answer(JSON.stringify(validRuns)), answer(text)] }),
      },
      {
        name: 'jobs', list: 'jobs', valid: validJobs, posts: false,
        fields: ['name', 'conclusion', 'head_sha'],
        nullable: ['conclusion'],
        bad: [{ head_sha: 'a'.repeat(39) }, { head_sha: 'A'.repeat(40) }] as Node[],
        over: (text: string): Partial<Forge> => ({ jobs: answer(text) }),
      },
    ];

    const without = (node: Node, key: string): Node => Object.fromEntries(Object.entries(node).filter(([name]) => name !== key));
    /** A computed key, so `__proto__` becomes an own key that reaches the JSON text. */
    const withKey = (node: Node, key: string, value: unknown): Node => ({ ...node, [key]: value });

    /** Every malformed text of one answer; each differs from the valid text in exactly one way. */
    function malformed({ list, valid, fields, nullable, bad }: (typeof boundaries)[number]): [string, string][] {
      const item = (valid[list] as Node[])[0] ?? {};
      const withItem = (changed: unknown): Node => ({ ...valid, [list]: [changed] });
      const cases: [string, unknown][] = [
        ['a null answer', null],
        ['an array answer', [valid]],
        ['a null item', withItem(null)],
        ['a text item', withItem('item')],
        ['an array item', withItem([item])],
        ['an array-like list', { ...valid, [list]: { 0: item, length: 1 } }],
        ['more items than a page', { total: 101, [list]: Array.from({ length: 101 }, () => item) }],
        ['a total above the items', { ...valid, total: 2 }],
        ['a total below the items', { ...valid, total: 0 }],
        ...bad.map((over): [string, unknown] => [`an item with ${JSON.stringify(over)}`, withItem({ ...item, ...over })]),
        ['an unknown key', withKey(valid, 'surprise', 1)],
        ['an unknown item key', withItem(withKey(item, 'surprise', 1))],
      ];
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        cases.push([`the key ${key}`, withKey(valid, key, {})], [`the item key ${key}`, withItem(withKey(item, key, {}))]);
      }
      for (const key of Object.keys(valid)) {
        cases.push([`no ${key}`, without(valid, key)], [`a null ${key}`, { ...valid, [key]: null }], [`a wrong type of ${key}`, { ...valid, [key]: 'x' }]);
      }
      for (const field of fields) {
        const wrong = typeof item[field] === 'number' ? String(item[field]) : 7;
        cases.push([`an item without ${field}`, withItem(without(item, field))], [`an item with a wrong type of ${field}`, withItem({ ...item, [field]: wrong })]);
        if (!nullable.includes(field)) {
          cases.push([`an item with a null ${field}`, withItem({ ...item, [field]: null })]);
        }
      }
      return [
        ['no text', ''],
        ['text that does not parse', JSON.stringify(valid).slice(0, -1)],
        ['a text over the size limit', JSON.stringify(valid) + ' '.repeat(1_048_576)],
        ...cases.map(([label, value]): [string, string] => [label, JSON.stringify(value)]),
      ];
    }

    it.each(boundaries)('accepts the valid $name answer the malformed ones are made from', async ({ valid, over }) => {
      const { adapter } = forge(over(JSON.stringify(valid)));
      expect(await adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'rerunning' });
    });

    it.each(boundaries.flatMap((boundary) => malformed(boundary).map(([label, text]) => ({ name: boundary.name, label, text, boundary }))))(
      'answers unknown for $label in the $name answer',
      async ({ text, boundary }) => {
        const { adapter, forge: state } = forge(boundary.over(text));
        expect(await adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'unknown' });
        expect(reruns(state.calls) !== undefined).toBe(boundary.posts);
      },
    );

    it('answers unknown for a job list that is incomplete or holds a job of another head', async () => {
      for (const jobs of [
        jobsAnswer(3, [job('gate', 'success'), job('tests', 'failure')]),
        jobsAnswer(1, [job('gate', 'success'), job('tests', 'failure')]),
        jobsAnswer(2, [job('gate', 'success', 'b'.repeat(40)), job('tests', 'failure')]),
      ]) {
        const { adapter, forge: state } = forge({ jobs });
        expect(await adapter.rerunFailedJobsOnce({ headSha: HEAD }), jobs.stdout).toEqual({ outcome: 'unknown' });
        expect(reruns(state.calls)).toBeUndefined();
      }
    });

    it('accepts a null conclusion of a run that has not ended and reads one of a job as no failure', async () => {
      const running = forge({ runs: runsAnswer([gateRun({ status: 'in_progress', conclusion: null })]) });
      expect(await running.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'still-running' });
      const jobWithout = forge({ jobs: jobsAnswer(1, [job('tests', null)]) });
      expect(await jobWithout.adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'not-eligible' });
    });
  });

  it('counts only a pull request run of this head, workflow and repository', async () => {
    for (const other of [{ head_sha: 'b'.repeat(40) }, { event: 'push' }, { path: '.github/workflows/other.yml' }, { head_repository: 'fork/r' }]) {
      const { adapter, forge: state } = forge({ runs: runsAnswer([gateRun(other)]) });
      expect(await adapter.rerunFailedJobsOnce({ headSha: HEAD }), JSON.stringify(other)).toEqual({ outcome: 'not-eligible' });
      expect(state.calls).toHaveLength(2);
    }
  });

  it('reruns the newest of several first attempts in any order of the answer', async () => {
    const older = gateRun({ id: 29 });
    for (const runs of [[older, gateRun()], [gateRun(), older]]) {
      const { adapter, forge: state } = forge({ runs: runsAnswer(runs) });
      expect(await adapter.rerunFailedJobsOnce({ headSha: HEAD })).toEqual({ outcome: 'rerunning' });
      expect(reruns(state.calls)?.at(-1)).toBe(`repos/${REPOSITORY}/actions/runs/30/rerun-failed-jobs`);
    }
  });

  it('refuses a rerun when any run of the head was already rerun, in any order of the answer', async () => {
    for (const [first, second] of [[1, 2], [2, 1]] as const) {
      const pair = [gateRun({ run_attempt: first }), gateRun({ id: 31, run_attempt: second })];
      for (const runs of [pair, [...pair].reverse()]) {
        const { adapter, forge: state } = forge({ runs: runsAnswer(runs) });
        expect(await adapter.rerunFailedJobsOnce({ headSha: HEAD }), JSON.stringify(runs)).toEqual({ outcome: 'not-eligible' });
        expect(state.calls).toHaveLength(2);
      }
    }
  });

  it('needs a failed, cancelled or timed out job behind every red check run', async () => {
    const outcomeOf = async (contexts: readonly Node[], jobs: readonly Node[]) =>
      (await forge({ contexts: rollup(contexts), jobs: jobsAnswer(jobs.length, jobs) }).adapter.rerunFailedJobsOnce({ headSha: HEAD })).outcome;
    const tests = check('tests', 'FAILURE');
    for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
      expect(await outcomeOf([tests], [job('tests', conclusion)]), conclusion).toBe('rerunning');
    }
    for (const conclusion of ['success', 'skipped', 'neutral', 'action_required']) {
      expect(await outcomeOf([tests], [job('tests', conclusion)]), conclusion).toBe('not-eligible');
    }
    expect(await outcomeOf([tests, check('elsewhere', 'FAILURE')], [job('tests', 'failure')])).toBe('not-eligible');
  });

  it('reads nothing more when no context is red', async () => {
    for (const quiet of [check('tests', 'SKIPPED'), check('tests', 'NEUTRAL'), check('tests', null)]) {
      const { adapter, forge: state } = forge({ contexts: rollup([quiet, check('ci', 'SUCCESS')]) });
      expect(await adapter.rerunFailedJobsOnce({ headSha: HEAD }), JSON.stringify(quiet)).toEqual({ outcome: 'not-eligible' });
      expect(state.calls).toHaveLength(1);
    }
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
    for (const options of [{ owner: undefined }, { repo: undefined }, { owner: 'o/x' }, { repo: '..' }, { repo: '' }]) {
      const invalid = forge({ options });
      expect(await invalid.adapter.rerunFailedJobsOnce({ headSha: HEAD }), JSON.stringify(options)).toEqual({ outcome: 'unknown' });
      expect(invalid.forge.calls).toEqual([]);
    }
  });
});
