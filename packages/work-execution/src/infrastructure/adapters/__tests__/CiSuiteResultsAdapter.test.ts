import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { GATE_FLAKE_QUARANTINE_FILES } from '../../../domain/gate-flake-quarantine.js';
import { CI_NOT_DOCUMENTS, CI_SUITE_JOBS, CiSuiteResultsAdapter } from '../CiSuiteResultsAdapter.adapter.js';

const HEAD = 'a'.repeat(40);
const BASE = 'c'.repeat(40);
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
  repository: { full_name: 'o/r' },
  status: 'completed',
  pull_requests: [{ number: 5, head: { sha: HEAD }, base: { sha: BASE } }],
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

/** A green gate whose suites CI left out, as GitHub lists them: a skipped matrix is one job with its raw name. */
const SKIPPED = [
  job(1, 'changes'),
  job(2, 'build-test', 'skipped'),
  job(3, 'tests (${{ matrix.group }})', 'skipped'),
  job(4, 'shell (${{ matrix.shard }}/4)', 'skipped'),
  job(5, 'e2e', 'skipped'),
  job(6, 'sync'),
  job(9, 'gate'),
];
const file = (filename: string, previous_filename?: string): Json => ({ filename, ...(previous_filename === undefined ? {} : { previous_filename }) });

/** The configured repository: its earlier name, while the forge names it by the current one. */
const EARLIER = 'martinkrakowski/fleet-v2';
const CURRENT = { full_name: 'martinkrakowski/fleet-waves' };
const ownRun = (over: Json = {}): Json => run({ head_repository: CURRENT, repository: CURRENT, ...over });
const passedIn = (id: number) => {
  const pass = { verdict: 'pass', detail: `gate succeeded in CI run ${id}` };
  return { outcome: 'evaluated', results: [pass, pass, pass] };
};
const NO_RUN = { outcome: 'pending', reason: 'no gate run at this head' };
const UNREADABLE = { outcome: 'pending', reason: 'the gate runs could not be read' };
const FORKS = ['someone/fleet-waves', 'someone/fleet-v2', 'martinkrakowski/fleet-waves-2'];
/** Runs that do not say readably whose they are; an undefined field is absent from the answer. */
const NAMELESS: [string, Json][] = [
  ['neither name', { head_repository: undefined, repository: undefined }],
  ['null for both', { head_repository: null, repository: null }],
  ['the same number for both', { head_repository: { full_name: 7 }, repository: { full_name: 7 } }],
  ['an empty object for both', { head_repository: {}, repository: {} }],
  ['the same text that is no repository name for both', { head_repository: { full_name: 'x' }, repository: { full_name: 'x' } }],
  ['no name of its own', { repository: undefined }],
  ['no name of its head', { head_repository: undefined }],
];

interface Forge {
  readonly repository?: string;
  readonly files?: unknown;
  readonly runs?: unknown;
  readonly jobs?: unknown;
  readonly logs?: Record<number, string>;
  readonly post?: number | 'timeout';
  readonly rerunSeen?: Json;
}

function forge(over: Forge = {}) {
  const repository = over.repository ?? 'o/r';
  const [owner, repo] = repository.split('/');
  const calls: string[][] = [];
  let posted = false;
  const adapter = new CiSuiteResultsAdapter({
    owner,
    repo,
    now: () => new Date('2026-12-22T10:00:00Z'),
    runGh: async (args) => {
      calls.push([...args]);
      const path = args.find((arg) => arg.startsWith('repos/')) ?? '';
      const answer = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: '' });
      if (args.includes('POST')) {
        posted = true;
        if (over.post === 'timeout') {
          throw new Error('timed out');
        }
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
      if (path === `repos/${repository}/compare/${BASE}...${HEAD}`) {
        return over.files === undefined ? answer('', 1) : answer(JSON.stringify({ files: over.files }));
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

  it('says the suites do not apply, never that they passed, when CI skipped them for a documents-only change', async () => {
    const answer = await read(forge({ jobs: SKIPPED, files: [file('docs/a.md'), file('README.md', 'READ.md')] }));
    const result = { verdict: 'not-applicable', detail: 'suites not applicable, documents only: skipped in CI run 7' };
    expect(answer).toEqual({ outcome: 'evaluated', results: [result, result, result] });
  });

  it.each<[string, Json[]]>([
    ['a source file', [file('docs/a.md'), file('packages/x/src/a.ts')]],
    ['a source file renamed to a document', [file('docs/a.md', 'packages/x/src/a.ts')]],
    ['a file whose name only contains .md', [file('docs/a.md.ts')]],
    ...CI_NOT_DOCUMENTS.map((path) => ['the file ' + path, [file(path)]] as [string, Json[]]),
  ])('refuses skipped suites on a change with %s', async (_name, files) => {
    expect(await read(forge({ jobs: SKIPPED, files }))).toMatchObject({ outcome: 'unavailable', reason: expect.stringContaining('not documents only') });
  });

  it.each([
    ['cannot be read', undefined, undefined],
    ['are none', [], undefined],
    ['may be cut off', Array.from({ length: 300 }, (_, n) => file(`docs/${n}.md`)), undefined],
    ['hold an unreadable entry', [file('docs/a.md'), {}], undefined],
    ['belong to no known pull request', [file('docs/a.md')], []],
    ['belong to a pull request at another head', [file('docs/a.md')], [{ head: { sha: BASE }, base: { sha: BASE } }]],
    ['belong to one of two pull requests', [file('docs/a.md')], [1, 2].map(() => ({ head: { sha: HEAD }, base: { sha: BASE } }))],
  ])('decides nothing on skipped suites while the changed files %s', async (_name, files, pulls) => {
    const runs = pulls === undefined ? undefined : [run({ pull_requests: pulls })];
    expect(await read(forge({ jobs: SKIPPED, files, runs }))).toMatchObject({ outcome: 'pending' });
  });

  it.each([
    ['one suite job skipped', GREEN.map((entry) => (entry.name === 'e2e' ? job(5, 'e2e', 'skipped') : entry))],
    ['one suite job run and the rest skipped', SKIPPED.map((entry) => (entry.name === 'e2e' ? job(5, 'e2e') : entry))],
    ['no job of one suite', GREEN.filter((entry) => entry.name !== 'e2e')],
    ['no suite job at all', [job(1, 'changes'), job(9, 'gate')]],
  ])('refuses a green gate with %s, also for documents', async (_name, jobs) => {
    expect(await read(forge({ jobs, files: [file('docs/a.md')] }))).toMatchObject({ outcome: 'unavailable' });
  });

  it('knows the suite jobs and the exceptions the workflow itself uses', () => {
    const workflow = readFileSync(new URL('../../../../../../.github/workflows/gate.yml', import.meta.url), 'utf8');
    const skippable = workflow.split(/^(?= {2}[a-z][a-z0-9-]*:$)/m).filter((part) => /^ {4}if: .*docs_only != 'true'/m.test(part));
    expect(skippable.map((part) => part.trim().split(':')[0])).toEqual([...CI_SUITE_JOBS]);
    const exceptions = /grep -q -x -E '([^']+)'/.exec(workflow)?.[1]?.replaceAll('\\.', '.').split('|');
    expect(exceptions).toEqual([...CI_NOT_DOCUMENTS]);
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
    ['a newer run without a readable commit beside a finished one', [run(), run({ id: 8, head_sha: null })]],
    ['a newer run without a readable event beside a finished one', [run(), run({ id: 8, event: null })]],
    ['a newer run without a readable workflow beside a finished one', [run(), run({ id: 8, path: null })]],
    ['an unreadable answer', 'not json'],
  ])('is pending, never a pass: %s', async (_name, runs) => {
    expect(await read(forge({ runs }))).toMatchObject({ outcome: 'pending' });
  });

  it('reads the suites of a repository configured under its earlier name', async () => {
    const f = forge({ repository: EARLIER, runs: [ownRun({ pull_requests: [] })] });
    expect(await read(f)).toEqual(passedIn(7));
    expect(f.calls.map((args) => args.at(-1)?.split('/').slice(0, 3).join('/'))).toEqual(['repos/' + EARLIER, 'repos/' + EARLIER]);
  });

  it.each(FORKS)('a run of a fork is left out: %s', async (full_name) => {
    const fork = ownRun({ id: 8, head_repository: { full_name } });
    expect(await read(forge({ repository: EARLIER, runs: [fork] }))).toEqual(NO_RUN);
    // It neither hides an older run of ours nor decides for it.
    expect(await read(forge({ repository: EARLIER, runs: [fork, ownRun()] }))).toEqual(passedIn(7));
  });

  it.each([...FORKS, 'martinkrakowski/other'])('a run that belongs to another repository is left out: %s', async (full_name) => {
    const foreign = ownRun({ head_repository: { full_name }, repository: { full_name } });
    expect(await read(forge({ repository: EARLIER, runs: [foreign] }))).toEqual(NO_RUN);
  });

  it.each(NAMELESS)('a run without a readable head repository is left out: %s', async (_name, names) => {
    expect(await read(forge({ repository: EARLIER, runs: [ownRun(names)] }))).toEqual(UNREADABLE);
  });

  it.each(NAMELESS)('a newest run that is not readable never lets an older one pass, and an older one never holds back the newest: %s', async (_name, names) => {
    const older = [ownRun(), ownRun({ ...names, id: 8 })];
    expect(await read(forge({ repository: EARLIER, runs: older }))).toEqual(UNREADABLE);
    expect(await read(forge({ repository: EARLIER, runs: [...older, ownRun({ id: 9 })] }))).toEqual(passedIn(9));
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

  it('places the files of the end-to-end job in the cli, whose log names no workspace, and leaves other jobs as printed', async () => {
    const log = [' FAIL  src/__tests__/e2e/z.e2e.test.ts > z', '##[error]Process completed with exit code 1.'].map((line) => STAMP + line).join('\n');
    const e2e = await read(forge({ jobs: red(job(5, 'e2e', 'failure')), logs: { 5: log } }));
    expect(e2e).toMatchObject({ results: [{}, {}, { verdict: 'fail', failingFiles: ['apps/cli/src/__tests__/e2e/z.e2e.test.ts'] }] });
    const other = await read(forge({ jobs: red(job(3, 'tests (cli)', 'failure')), logs: { 3: log } }));
    expect(other).toMatchObject({ results: [{ verdict: 'fail', failingFiles: ['src/__tests__/e2e/z.e2e.test.ts'] }, {}, {}] });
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

  it.each<[string, Json]>([
    ['cannot be read', { id: 'x' }],
    ['names no repository', run({ repository: null })],
    ['shows only a run of a fork', run({ head_repository: { full_name: 'x/r' } })],
    ['shows another finished run', run({ id: 8 })],
  ])('a refused or timed-out re-run decides nothing when the next answer %s', async (_name, rerunSeen) => {
    const logs = { 3: cliLog(` FAIL  ${FLAKY.slice('apps/cli/'.length)} > sometimes`) };
    for (const post of [1, 'timeout'] as const) {
      const f = forge({ jobs: red(job(3, 'tests (cli)', 'failure')), logs, post, rerunSeen });
      expect(await read(f)).toEqual({ outcome: 'pending', reason: 'the state of gate run 7 could not be read again' });
      expect(f.posts()).toHaveLength(1);
    }
  });

  it.each(['timed_out', 'cancelled', 'neutral', null])('a suite whose job ended %s is never passed beside a failed one', async (conclusion) => {
    const jobs = red(job(3, 'tests (cli)', 'failure'), job(5, 'e2e', conclusion));
    const undecided = { outcome: 'unavailable', reason: 'gate run 7 ended without a test result' };
    expect(await read(forge({ jobs, runs: [run({ run_attempt: 2 })] }))).toEqual(undecided);
    expect(await read(forge({ jobs, post: 1 }))).toEqual(undecided);
  });

  it('a suite with a failed job fails, also when another of its jobs was cancelled', async () => {
    const jobs = [...red(job(3, 'tests (cli)', 'failure')), job(10, 'tests (web)', 'cancelled')];
    expect(await read(forge({ jobs, runs: [run({ run_attempt: 2 })] }))).toMatchObject({
      outcome: 'evaluated',
      results: [{ verdict: 'fail', detail: 'failed in CI run 7: tests (cli)' }, { verdict: 'pass' }, { verdict: 'pass' }],
    });
  });

  it('is unavailable without a configured repository or a full head sha', async () => {
    const request = { headSha: HEAD, suites: ALL };
    expect(await new CiSuiteResultsAdapter().readCiSuiteResults(request)).toMatchObject({ outcome: 'unavailable' });
    expect(await forge().adapter.readCiSuiteResults({ ...request, headSha: 'abc' })).toMatchObject({ outcome: 'unavailable' });
  });
});
