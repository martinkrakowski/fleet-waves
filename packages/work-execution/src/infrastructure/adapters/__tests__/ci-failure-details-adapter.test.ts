// CB41: the CI failure class and the bounded, screened quality issue list.
import { describe, expect, it } from 'vitest';

import { CiFailureDetailsAdapter } from '../CiFailureDetailsAdapter.adapter.js';
import { ciIssueFindingsOf } from '../../../domain/lane-run-handover.js';
import type { HeadCiFailureDetails, ReadHeadCiFailureDetailsRequest } from '../../../application/ports/out/CiFailureDetailsPort.out-port.js';

const HEAD = 'a'.repeat(40);
const SONAR = 'SonarCloud Code Analysis';

type Call = readonly string[];
type Node = Record<string, unknown>;

const run = (name: string, conclusion: string | null, extra: Node = {}): Node => ({
  __typename: 'CheckRun', databaseId: name.length + 100, name, status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED', conclusion,
  checkSuite: { app: { slug: 'github-actions' } }, ...extra,
});
const sonar = (extra: Node = {}): Node => run(SONAR, 'FAILURE', { databaseId: 2, ...extra });
const rollup = (nodes: readonly Node[], hasNextPage = false) => ({
  exitCode: 0,
  stdout: JSON.stringify({ data: { repository: { object: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage }, nodes } } } } } }),
});

function adapterOver(contexts: { exitCode: number; stdout: string }, annotations: { exitCode: number; stdout: string } = { exitCode: 0, stdout: '[]' }, calls: Call[] = []): CiFailureDetailsAdapter {
  return new CiFailureDetailsAdapter({
    owner: 'o',
    repo: 'r',
    runGh: async (args) => {
      calls.push(args);
      return { ...(args.includes('graphql') ? contexts : annotations), stderr: '' };
    },
  });
}

const unknown = (headSha: string = HEAD) => ({ headSha, failureClass: 'unknown', issues: [] });

describe('CiFailureDetailsAdapter', () => {
  it('lists the annotated issues of a failing allowlisted quality check as quality-only', async () => {
    const calls: Call[] = [];
    const adapter = adapterOver(rollup([run('ci', 'SUCCESS'), sonar()]), {
      exitCode: 0,
      stdout: JSON.stringify([
        { path: 'src/a.ts', start_line: 9, title: 'typescript:S3776', message: 'Reduce\ncomplexity\u0007 of\u202E this\u200B function' },
        { path: '/etc/passwd', start_line: 1, title: 'x', message: 'absolute path is dropped' },
      ]),
    }, calls);
    expect(await adapter.readHeadCiFailureDetails({ headSha: HEAD })).toEqual({
      headSha: HEAD,
      failureClass: 'quality-only',
      issues: [
        { rule: 'typescript:S3776', filePath: 'src/a.ts', line: 9, message: 'Reduce complexity of this function' },
        { rule: 'x', filePath: null, line: 1, message: 'absolute path is dropped' },
      ],
    });
    expect(calls.every((call) => call[0] === 'api' && !call.includes('-X') && !call.includes('--method'))).toBe(true);
  });

  it('matches the quality check by app slug as well, and names the headline when it has no annotation', async () => {
    const byApp = run('Quality gate', 'FAILURE', { databaseId: 3, title: 'D Reliability Rating on New Code', checkSuite: { app: { slug: 'sonarqubecloud' } } });
    const details = await adapterOver(rollup([byApp])).readHeadCiFailureDetails({ headSha: HEAD });
    expect(details.failureClass).toBe('quality-only');
    expect(details.issues).toEqual([{ rule: 'Quality gate', filePath: null, line: null, message: 'D Reliability Rating on New Code' }]);
  });

  it('a failed test check beside the quality check is other, with no annotation read', async () => {
    const calls: Call[] = [];
    const adapter = adapterOver(rollup([run('ci', 'FAILURE'), sonar()]), undefined, calls);
    expect(await adapter.readHeadCiFailureDetails({ headSha: HEAD })).toEqual({ headSha: HEAD, failureClass: 'other', issues: [] });
    expect(calls).toHaveLength(1);
  });

  const FIX_ROUND = { headSha: HEAD, forFixRound: true } as const;
  const sonarIssue = { rule: SONAR, filePath: null, line: null, message: 'the check failed' };

  it('a fix round read names the failed quality check and the other red checks, whatever the class', async () => {
    const status = (state: string) => ({ __typename: 'StatusContext', context: 'legacy/ci', state });
    for (const [nodes, failureClass, failedChecks] of [
      [[run('ci', 'FAILURE'), run('ok', 'SUCCESS')], 'other', ['ci']],
      [[run('ci', 'CANCELLED')], 'unknown', ['ci']],
      [[run('e2e', null), run('ci', 'FAILURE')], 'unknown', ['ci']],
      [[status('ERROR')], 'unknown', ['legacy/ci']],
    ] as const) {
      expect(await adapterOver(rollup([...nodes, sonar()])).readHeadCiFailureDetails(FIX_ROUND)).toEqual({ headSha: HEAD, failureClass, issues: [sonarIssue], failedChecks });
    }
    expect(await adapterOver(rollup([run('ci', 'NEUTRAL'), sonar()])).readHeadCiFailureDetails(FIX_ROUND)).toEqual({ headSha: HEAD, failureClass: 'unknown', issues: [sonarIssue] });
  });

  it('a fix round read keeps the check names and the headline when the annotation call throws', async () => {
    const contexts = rollup([run('ci', 'FAILURE'), sonar({ title: 'Gate failed' })]);
    const adapter = new CiFailureDetailsAdapter({
      owner: 'o', repo: 'r',
      runGh: async (args) => {
        if (!args.includes('graphql')) {
          throw new Error('forge down');
        }
        return { ...contexts, stderr: '' };
      },
    });
    expect(await adapter.readHeadCiFailureDetails(FIX_ROUND)).toEqual({
      headSha: HEAD, failureClass: 'other', issues: [{ ...sonarIssue, message: 'Gate failed' }], failedChecks: ['ci'],
    });
  });

  it('cleans, bounds and de-duplicates the names of the failed checks', async () => {
    const named = await adapterOver(rollup([run('te\u202Est\n(a)', 'FAILURE'), run('test (a)', 'FAILURE'), run('\u200B', 'FAILURE'), run('n'.repeat(200), 'FAILURE')]))
      .readHeadCiFailureDetails(FIX_ROUND);
    expect(named.failedChecks).toEqual(['test (a)', 'n'.repeat(80)]);
    const many = await adapterOver(rollup(Array.from({ length: 30 }, (_, index) => run(`job ${index}`, 'FAILURE')))).readHeadCiFailureDetails(FIX_ROUND);
    expect(many.failedChecks).toHaveLength(20);
  });

  it('a fix round read lists the annotated issues while other checks still run, with the title as the rule', async () => {
    const path = 'packages/work-execution/src/application/use-cases/ReconcileAttemptUseCase.use-case.ts';
    const title = 'Extract this nested ternary operation into an independent statement.';
    const link = (key: string) => `\nSee more on https://sonarcloud.io/project/issues?id=example_project&issues=${key}&open=${key}&pullRequest=7`;
    const annotation = (line: number, key: string) => ({
      path, blob_href: `https://github.com/o/r/blob/${HEAD}/${path}`, start_line: line, start_column: null, end_line: line, end_column: null,
      annotation_level: 'warning', title, message: link(key), raw_details: null,
    });
    const annotations = { exitCode: 0, stdout: JSON.stringify([annotation(1305, 'AaLL3FLT4LD1jJyX0dW_'), annotation(1108, 'AaLL3FLT4LD1jJyX0dW-')]) };
    const details = await adapterOver(rollup([run('check', 'SUCCESS'), run('build', 'SKIPPED'), run('build-test', null), run('e2e', null), sonar()]), annotations)
      .readHeadCiFailureDetails(FIX_ROUND);
    expect(details.failureClass).toBe('pending');
    const findings = ciIssueFindingsOf(details.issues);
    expect(findings.map(({ filePath, line }) => [filePath, line])).toEqual([[path, 1305], [path, 1108]]);
    expect(findings.every(({ summary }) => summary.startsWith(`[${title}] See more on https://sonarcloud.io/`))).toBe(true);
  });

  it('a test job merely named like the quality check is not a quality check', async () => {
    expect((await adapterOver(rollup([run('sonar', 'FAILURE')])).readHeadCiFailureDetails({ headSha: HEAD })).failureClass).toBe('other');
    expect((await adapterOver(rollup([run('sonar-tests', 'FAILURE'), sonar()])).readHeadCiFailureDetails({ headSha: HEAD })).failureClass).toBe('other');
  });

  it('a quality failure beside checks that still run is pending, with no annotation read', async () => {
    const pending = { headSha: HEAD, failureClass: 'pending', issues: [] };
    for (const status of ['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED']) {
      const calls: Call[] = [];
      const adapter = adapterOver(rollup([run('e2e', null, { status }), run('ci', 'SUCCESS'), sonar()]), undefined, calls);
      expect(await adapter.readHeadCiFailureDetails({ headSha: HEAD }), status).toEqual(pending);
      expect(calls).toHaveLength(1);
    }
    for (const state of ['PENDING', 'EXPECTED']) {
      const waiting = { __typename: 'StatusContext', context: 'legacy/ci', state };
      expect(await adapterOver(rollup([waiting, sonar()])).readHeadCiFailureDetails({ headSha: HEAD }), state).toEqual(pending);
    }
  });

  it('a running check beside a settled one that already rules out quality-only gives unknown', async () => {
    for (const settled of [run('ci', 'FAILURE'), run('ci', 'CANCELLED'), run('ci', 'NEUTRAL'), { __typename: 'StatusContext', context: 'legacy/ci', state: 'ERROR' }]) {
      expect(await adapterOver(rollup([run('e2e', null), settled, sonar()])).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
    }
    expect(await adapterOver(rollup([run('e2e', null), run('ci', 'SUCCESS')])).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
  });

  it('a failing status context or a cancelled test job gives unknown', async () => {
    expect(await adapterOver(rollup([{ __typename: 'StatusContext', context: 'legacy/ci', state: 'FAILURE' }, sonar()])).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
    for (const conclusion of ['CANCELLED', 'STALE', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'SOMETHING_NEW', null]) {
      expect(await adapterOver(rollup([run('ci', conclusion, { status: 'COMPLETED' }), sonar()])).readHeadCiFailureDetails({ headSha: HEAD }), String(conclusion)).toEqual(unknown());
    }
  });

  it('a neutral check beside a failing quality check gives unknown', async () => {
    expect(await adapterOver(rollup([run('tests', 'NEUTRAL'), sonar()])).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
  });

  it('a completed skipped check beside a failing quality check is quality-only, and only the failing check is listed', async () => {
    const calls: Call[] = [];
    const skippedQuality = run('Quality gate', 'SKIPPED', { databaseId: 9, checkSuite: { app: { slug: 'sonarcloud' } } });
    const adapter = adapterOver(rollup([run('optional', 'SKIPPED'), skippedQuality, run('ci', 'SUCCESS'), sonar({ title: 'Gate failed' })]), undefined, calls);
    expect(await adapter.readHeadCiFailureDetails({ headSha: HEAD })).toEqual({
      headSha: HEAD,
      failureClass: 'quality-only',
      issues: [{ rule: SONAR, filePath: null, line: null, message: 'Gate failed' }],
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.join(' ')).toContain('/check-runs/2/annotations');
  });

  it('skipped checks without a failing quality check give unknown, even when a quality check is the skipped one', async () => {
    for (const nodes of [[run('ci', 'SKIPPED')], [run('ci', 'SUCCESS'), run('optional', 'SKIPPED')], [run('ci', 'SUCCESS'), run(SONAR, 'SKIPPED')]]) {
      expect(await adapterOver(rollup(nodes)).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
    }
  });

  it('a skipped check does not hide another blocking check', async () => {
    const classOf = async (other: Node) => (await adapterOver(rollup([run('optional', 'SKIPPED'), other, sonar()])).readHeadCiFailureDetails({ headSha: HEAD })).failureClass;
    expect(await classOf(run('ci', 'FAILURE'))).toBe('other');
    expect(await classOf(run('ci', 'CANCELLED'))).toBe('unknown');
    expect(await classOf(run('e2e', null))).toBe('pending');
  });

  it('a skipped conclusion on a check that is not completed gives unknown', async () => {
    expect(await adapterOver(rollup([run('ci', 'SKIPPED', { status: 'UNRECOGNISED' }), sonar()])).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
  });

  it('parses mixed status contexts and check runs, reading only the failing quality run', async () => {
    const calls: Call[] = [];
    const adapter = adapterOver(
      rollup([
        { __typename: 'StatusContext', context: 'legacy/ci', state: 'SUCCESS' },
        run('ci', 'SUCCESS'),
        run('docs', 'SUCCESS', { databaseId: 7 }),
        sonar({ title: 'Reliability pulse', summary: 'smell' }),
      ]),
      { exitCode: 0, stdout: '[]' },
      calls,
    );
    expect(await adapter.readHeadCiFailureDetails({ headSha: HEAD })).toEqual({
      headSha: HEAD,
      failureClass: 'quality-only',
      issues: [{ rule: SONAR, filePath: null, line: null, message: 'Reliability pulse' }],
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.join(' ')).toContain('/check-runs/2/annotations');
  });

  it('a failing status context beside a failing quality check is unknown, not other', async () => {
    const details = await adapterOver(
      rollup([{ __typename: 'StatusContext', context: 'legacy/ci', state: 'FAILURE' }, sonar()]),
    ).readHeadCiFailureDetails({ headSha: HEAD });
    expect(details).toEqual(unknown());
  });

  it('falls back to the check summary, then to the fixed message, when title and annotations are empty', async () => {
    const bySummary = run('Quality gate', 'FAILURE', { databaseId: 3, title: '', summary: 'Quality gate failed on new code', checkSuite: { app: { slug: 'sonarcloud' } } });
    const neither = run('Quality gate 2', 'FAILURE', { databaseId: 4, title: '', summary: '', checkSuite: { app: { slug: 'sonarqubecloud' } } });
    const details = await adapterOver(rollup([bySummary, neither]), { exitCode: 0, stdout: '[]' }).readHeadCiFailureDetails({ headSha: HEAD });
    expect(details.failureClass).toBe('quality-only');
    expect(details.issues).toEqual([
      { rule: 'Quality gate', filePath: null, line: null, message: 'Quality gate failed on new code' },
      { rule: 'Quality gate 2', filePath: null, line: null, message: 'the check failed' },
    ]);
  });

  it('a GraphQL response with errors, even with partial data, gives unknown', async () => {
    const ok = JSON.parse(rollup([sonar()]).stdout) as Record<string, unknown>;
    const partial = { exitCode: 0, stdout: JSON.stringify({ ...ok, errors: [{ message: 'partial' }] }) };
    expect(await adapterOver(partial).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
    expect(await adapterOver({ exitCode: 0, stdout: JSON.stringify({ ...ok, errors: [] }) }).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
  });

  it('strips the whole format class, including U+061C and the BOM', async () => {
    const adapter = adapterOver(rollup([sonar()]), { exitCode: 0, stdout: JSON.stringify([{ path: 'src/a.ts', start_line: 1, title: 't', message: 'a\u061Cb\uFEFFc\u2066d\u00ADe' }]) });
    expect((await adapter.readHeadCiFailureDetails({ headSha: HEAD })).issues[0]?.message).toBe('abcde');
  });

  it('bounds the list at 20 issues', async () => {
    const many = Array.from({ length: 50 }, (_, index) => ({ path: `src/f${index}.ts`, start_line: index, title: 't', message: `m${index}` }));
    const adapter = adapterOver(rollup([sonar()]), { exitCode: 0, stdout: JSON.stringify(many) });
    expect((await adapter.readHeadCiFailureDetails({ headSha: HEAD })).issues).toHaveLength(20);
  });

  it('fails closed to unknown: bad head, no transport, gh failure, malformed, truncated, no failing run, throw', async () => {
    expect(await adapterOver(rollup([])).readHeadCiFailureDetails({ headSha: 'nope' })).toEqual(unknown('nope'));
    expect(await new CiFailureDetailsAdapter().readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
    expect(await adapterOver({ exitCode: 1, stdout: '' }).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
    expect(await adapterOver({ exitCode: 0, stdout: '{' }).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
    expect(await adapterOver(rollup([run('ci', 'SUCCESS')])).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
    expect(await adapterOver(rollup([sonar()], true)).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
    expect(await adapterOver(rollup([{ __typename: 'Other' }])).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
    const throwing = new CiFailureDetailsAdapter({ owner: 'o', repo: 'r', runGh: async () => { throw new Error('boom'); } });
    expect(await throwing.readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
  });

  /** The summary as the quality check writes it: an icon before each condition, a link and an advert behind them. */
  const summaryOf = (...conditions: readonly string[]): string =>
    `Failed conditions  \n${conditions.map((name) => `![](https://example.invalid/failed.svg '') [${name}](https://example.invalid/issues?id=p&pullRequest=7&issueStatuses=OPEN,CONFIRMED) (required ≥ A)  \n`).join('')}  \n[See analysis details on SonarQube Cloud](https://example.invalid/dashboard?id=p&pullRequest=7)\n\n##   \n![](https://example.invalid/bulb.svg '') Catch issues before they fail your Quality Gate\n\n`;
  const RATING_SUMMARY = summaryOf('B Maintainability Rating on New Code');
  const DUPLICATION_SUMMARY =
    'Quality gate failed.\nFailed conditions:\n* [12.5% Duplicated Lines on New Code](https://example.invalid/project) (required ≤ 3%)\n';
  /** A patch whose hunk `@@ -39,2 +39,4 @@` keeps line 39 and adds exactly the new lines 40, 41 and 42. */
  const DIFF_ADDING_40_TO_42 = '@@ -39,2 +39,4 @@\n kept\n-gone\n+forty\n+forty one\n+forty two\n';
  const prFiles = (patch: string | null): { exitCode: number; stdout: string } => ({
    exitCode: 0,
    stdout: JSON.stringify([{ filename: 'src/foo.ts', ...(patch === null ? {} : { patch }) }]),
  });

  /** The head answer the forge gives for a pull request: one commit id on one line. */
  const headAnswer = (sha: string): { exitCode: number; stdout: string } => ({ exitCode: 0, stdout: `${sha}\n` });

  /** A stub transport that answers the rollup, the annotations, the pull request files and the pull request head separately. */
  function prAdapterOver(
    contexts: { exitCode: number; stdout: string },
    annotations: { exitCode: number; stdout: string },
    files: { exitCode: number; stdout: string },
    calls: Call[] = [],
    head: { exitCode: number; stdout: string } = headAnswer(HEAD),
  ): CiFailureDetailsAdapter {
    return new CiFailureDetailsAdapter({
      owner: 'o',
      repo: 'r',
      runGh: async (args) => {
        calls.push(args);
        if (args.includes('graphql')) {
          return { ...contexts, stderr: '' };
        }
        const path = args.find((part) => part.startsWith('repos/')) ?? '';
        if (path.includes('/annotations')) {
          return { ...annotations, stderr: '' };
        }
        if (path.includes('/files')) {
          return { ...files, stderr: '' };
        }
        return { ...head, stderr: '' };
      },
    });
  }

  it('says whether the named checks passed only when asked with an attestation rule', async () => {
    const annotations = { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 10, title: 't', message: 'm' }]) };
    const read = (nodes: readonly Node[], mustPass?: readonly string[], oid: string = HEAD) => {
      const answer = JSON.parse(rollup([...nodes, sonar({ isRequired: false, summary: RATING_SUMMARY })]).stdout) as { data: { repository: { object: Node } } };
      answer.data.repository.object['oid'] = oid;
      return prAdapterOver({ exitCode: 0, stdout: JSON.stringify(answer) }, annotations, prFiles(DIFF_ADDING_40_TO_42)).readHeadCiFailureDetails({
        headSha: HEAD,
        pullRequestNumber: 7,
        ...(mustPass === undefined ? {} : { attestation: { mustPass } }),
      });
    };
    const ci = run('ci', 'SUCCESS');
    expect(await read([ci])).not.toHaveProperty('mustPassPassed');
    expect((await read([ci], ['ci'])).mustPassPassed).toBe(true);
    expect((await read([ci], ['ci', 'gate'])).mustPassPassed).toBe(false);
    expect((await read([run('ci', 'SKIPPED')], ['ci'])).mustPassPassed).toBe(false);
    expect((await read([ci], [])).mustPassPassed).toBe(false);
    expect(await read([ci], ['ci'], 'b'.repeat(40))).toEqual(unknown());
  });

  describe('attestation app rule', () => {
    const APP = 'github-actions';
    const NAMED = { context: 'ci', appSlug: APP };
    const status = (state: string): Node => ({ __typename: 'StatusContext', context: 'ci', state });
    const byOther = (conclusion: string | null): Node => run('ci', conclusion, { databaseId: 5, checkSuite: { app: { slug: 'other-app' } } });
    const readRule = async (nodes: readonly Node[], attestation: unknown, hasNextPage = false, calls: Call[] = []): Promise<HeadCiFailureDetails> => {
      const answer = JSON.parse(rollup([...nodes, sonar({ isRequired: false, summary: RATING_SUMMARY })], hasNextPage).stdout) as {
        data: { repository: { object: Node } };
      };
      answer.data.repository.object['oid'] = HEAD;
      const adapter = prAdapterOver({ exitCode: 0, stdout: JSON.stringify(answer) }, { exitCode: 0, stdout: '[]' }, prFiles(DIFF_ADDING_40_TO_42), calls);
      return adapter.readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7, attestation: attestation as ReadHeadCiFailureDetailsRequest['attestation'] });
    };

    // [case, the contexts named ci, the class, passed by name alone, passed with the app]; undefined: the answer carries no verdict.
    it.each<[string, readonly Node[], string, boolean | undefined, boolean | undefined]>([
      ['absent', [], 'quality-only', false, false],
      ['queued', [run('ci', null, { status: 'QUEUED' })], 'pending', false, false],
      ['in progress', [run('ci', null)], 'pending', false, false],
      ['passed', [run('ci', 'SUCCESS')], 'quality-only', true, true],
      ['failed', [run('ci', 'FAILURE')], 'other', undefined, undefined],
      ['neutral', [run('ci', 'NEUTRAL')], 'unknown', undefined, undefined],
      ['skipped', [run('ci', 'SKIPPED')], 'quality-only', false, false],
      ['cancelled', [run('ci', 'CANCELLED')], 'unknown', undefined, undefined],
      ['passed twice', [run('ci', 'SUCCESS'), run('ci', 'SUCCESS')], 'quality-only', true, true],
      ['passed once and queued once', [run('ci', 'SUCCESS'), run('ci', null, { status: 'QUEUED' })], 'pending', false, false],
      ['passed once and skipped once', [run('ci', 'SUCCESS'), run('ci', 'SKIPPED')], 'quality-only', false, false],
      ['passed by another app', [byOther('SUCCESS')], 'quality-only', true, false],
      ['passed by each app', [run('ci', 'SUCCESS'), byOther('SUCCESS')], 'quality-only', true, false],
      ['passed by the app and running by another', [run('ci', 'SUCCESS'), byOther(null)], 'pending', false, false],
      ['passed by a run without an app', [run('ci', 'SUCCESS', { checkSuite: null })], 'quality-only', true, false],
      ['a passed commit status', [status('SUCCESS')], 'quality-only', true, false],
      ['a passed run beside a passed commit status', [run('ci', 'SUCCESS'), status('SUCCESS')], 'quality-only', true, false],
      ['a malformed run', [run('ci', 'SUCCESS', { checkSuite: { app: { slug: 5 } } })], 'unknown', undefined, undefined],
    ])('a named check that is %s', async (_title, nodes, failureClass, byName, withApp) => {
      const nameCalls: Call[] = [];
      const appCalls: Call[] = [];
      const plain = await readRule(nodes, { mustPass: ['ci'] }, false, nameCalls);
      const named = await readRule(nodes, { mustPass: ['ci'], mustPassApps: [NAMED] }, false, appCalls);
      expect([plain.failureClass, plain.mustPassPassed]).toEqual([failureClass, byName]);
      expect([named.failureClass, named.mustPassPassed]).toEqual([failureClass, withApp]);
      expect(appCalls).toEqual(nameCalls);
    });

    it('an answer of more than one page carries no verdict with or without an app', async () => {
      for (const rule of [{ mustPass: ['ci'] }, { mustPass: ['ci'], mustPassApps: [NAMED] }]) {
        expect(await readRule([run('ci', 'SUCCESS')], rule, true)).toEqual(unknown());
      }
    });

    it('a required check by another app does not pass in the failure details read', async () => {
      expect((await readRule([byOther('SUCCESS')], { mustPass: ['ci'], mustPassApps: [NAMED] })).mustPassPassed).toBe(false);
      expect((await readRule([byOther('SUCCESS')], { mustPass: ['ci'], mustPassApps: [{ ...NAMED, appSlug: 'other-app' }] })).mustPassPassed).toBe(true);
    });

    it('an app named for one check leaves the other checks to their names', async () => {
      const gate = run('gate', 'SUCCESS', { checkSuite: { app: { slug: 'other-app' } } });
      const rule = { mustPass: ['ci', 'gate'], mustPassApps: [NAMED] };
      expect((await readRule([run('ci', 'SUCCESS'), gate], rule)).mustPassPassed).toBe(true);
      expect((await readRule([byOther('SUCCESS'), gate], rule)).mustPassPassed).toBe(false);
    });

    let executed = 0;
    const accessor = (target: object, key: string, value: unknown): object =>
      Object.defineProperty(target, key, {
        enumerable: true,
        get() {
          executed += 1;
          return value;
        },
      });
    const trapped = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(object, key) {
          executed += 1;
          return Reflect.get(object, key) as unknown;
        },
        getOwnPropertyDescriptor(object, key) {
          executed += 1;
          return Reflect.getOwnPropertyDescriptor(object, key);
        },
      });
    const revoked = Proxy.revocable([NAMED], {});
    revoked.revoke();

    // Every accessor and trap here would hand out a usable value, so only refusing to run it answers false.
    it.each<[string, unknown]>([
      ['null', null],
      ['a text', 'ci'],
      ['an empty list', []],
      ['an array-like object', { length: 1, 0: NAMED }],
      ['a proxy', trapped([NAMED])],
      ['a revoked proxy', revoked.proxy],
      ['a hole', Array.from<unknown>({ length: 1 })],
      ['an entry that is null', [null]],
      ['an entry that is a text', ['ci']],
      ['an entry that is a proxy', [trapped({ ...NAMED })]],
      ['an entry behind an accessor', accessor([NAMED], '0', NAMED)],
      ['an accessor context', [accessor({ ...NAMED }, 'context', 'ci')]],
      ['an accessor app slug', [accessor({ ...NAMED }, 'appSlug', APP)]],
      ['an entry without context', [{ appSlug: APP }]],
      ['an entry without app slug', [{ context: 'ci' }]],
      ['a name outside mustPass', [NAMED, { context: 'gate', appSlug: APP }]],
      ['a name that stands twice', [NAMED, NAMED]],
      ['a slug with a capital', [{ ...NAMED, appSlug: 'GitHub-actions' }]],
      ['a slug that is a number', [{ ...NAMED, appSlug: 5 }]],
    ])('a bad app list reads as not passed, without running or throwing anything: %s', async (_title, mustPassApps) => {
      executed = 0;
      const details = await readRule([run('ci', 'SUCCESS')], { mustPass: ['ci'], mustPassApps });
      expect([details.failureClass, details.mustPassPassed, executed]).toEqual(['quality-only', false, 0]);
    });

    it('sixteen named apps are read and seventeen are refused', async () => {
      for (const [count, expected] of [[16, true], [17, false]] as const) {
        const mustPass = Array.from({ length: count }, (_, index) => `job ${index}`);
        const mustPassApps = mustPass.map((context) => ({ context, appSlug: APP }));
        expect((await readRule(mustPass.map((name) => run(name, 'SUCCESS')), { mustPass, mustPassApps })).mustPassPassed).toBe(expected);
      }
    });

    it('an app list behind an accessor reads as not passed and is not run', async () => {
      executed = 0;
      const details = await readRule([run('ci', 'SUCCESS')], accessor({ mustPass: ['ci'] }, 'mustPassApps', [NAMED]));
      expect([details.failureClass, details.mustPassPassed, executed]).toEqual(['quality-only', false, 0]);
    });

    it('a reserved check name or app slug in the app list reads as not passed', async () => {
      for (const reserved of ['__proto__', 'constructor', 'prototype']) {
        const byReservedApp = run('ci', 'SUCCESS', { checkSuite: { app: { slug: reserved } } });
        expect((await readRule([byReservedApp], { mustPass: ['ci'], mustPassApps: [{ ...NAMED, appSlug: reserved }] })).mustPassPassed).toBe(false);
        const withReservedName = [run(reserved, 'SUCCESS')];
        expect((await readRule(withReservedName, { mustPass: [reserved] })).mustPassPassed).toBe(true);
        expect((await readRule(withReservedName, { mustPass: [reserved], mustPassApps: [{ context: reserved, appSlug: APP }] })).mustPassPassed).toBe(false);
      }
    });

    it('a rule without app names still reads the pass by name alone', async () => {
      for (const rule of [{ mustPass: ['ci'] }, { mustPass: ['ci'], mustPassApps: undefined }]) {
        expect((await readRule([run('ci', 'SUCCESS')], rule)).mustPassPassed).toBe(true);
      }
    });
  });

  it('reports qualityOnChangedLines none and qualityCheckRequired false when every quality annotation lies outside PR changed lines and summary fails only on rating conditions', async () => {
    const annotations = { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 10, end_line: 10, title: 't', message: 'm' }]) };
    const files = prFiles(DIFF_ADDING_40_TO_42);
    const calls: Call[] = [];
    const details = await prAdapterOver(
      rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary: RATING_SUMMARY })]),
      annotations,
      files,
      calls,
    ).readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 });
    expect(details.failureClass).toBe('quality-only');
    expect(details.qualityOnChangedLines).toBe('none');
    expect(details.qualityCheckRequired).toBe(false);
    expect(calls[0]?.slice(-2)).toEqual(['-F', 'pr=7']);
    expect(calls.some((call) => call.join(' ').includes('/pulls/7/files'))).toBe(true);
    const pending = await prAdapterOver(
      rollup([run('e2e', null), run('ci', 'SUCCESS'), sonar({ isRequired: false, summary: RATING_SUMMARY })]),
      annotations,
      files,
    ).readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 });
    expect(pending.failureClass).toBe('pending');
    expect(pending.issues).toEqual([]);
    expect(pending.qualityOnChangedLines).toBe('none');
    expect(pending.qualityCheckRequired).toBe(false);
  });

  it('reports qualityOnChangedLines some when a quality annotation hits a line added in the PR diff', async () => {
    const annotations = { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 41, title: 't', message: 'm' }]) };
    const details = await prAdapterOver(
      rollup([run('ci', 'SUCCESS'), sonar({ isRequired: true, summary: RATING_SUMMARY })]),
      annotations,
      prFiles(DIFF_ADDING_40_TO_42),
    ).readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 });
    expect(details.failureClass).toBe('quality-only');
    expect(details.qualityOnChangedLines).toBe('some');
    expect(details.qualityCheckRequired).toBe(true);
  });

  it('fails closed to qualityOnChangedLines unknown when summary has non-rating failed conditions or annotations or PR files are unreadable, truncated, or unanchored', async () => {
    const annotations = { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 10, title: 't', message: 'm' }]) };
    const files = prFiles(DIFF_ADDING_40_TO_42);
    const over = (summary: string, annotationPage = annotations, filePage = files): Promise<{ qualityOnChangedLines?: string }> =>
      prAdapterOver(rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary })]), annotationPage, filePage).readHeadCiFailureDetails({
        headSha: HEAD,
        pullRequestNumber: 7,
      });
    // (a) a non-rating failed condition
    expect((await over(DUPLICATION_SUMMARY)).qualityOnChangedLines).toBe('unknown');
    // (b) an empty summary, and one without a Failed conditions section
    expect((await over('')).qualityOnChangedLines).toBe('unknown');
    expect((await over('Quality gate failed for other reasons.')).qualityOnChangedLines).toBe('unknown');
    // (c) the annotations call exits non-zero
    expect((await over(RATING_SUMMARY, { exitCode: 1, stdout: '' })).qualityOnChangedLines).toBe('unknown');
    // (d) the annotations page is empty
    expect((await over(RATING_SUMMARY, { exitCode: 0, stdout: '[]' })).qualityOnChangedLines).toBe('unknown');
    // (e) the PR files page has no patch for the annotated file
    expect((await over(RATING_SUMMARY, annotations, prFiles(null))).qualityOnChangedLines).toBe('unknown');
    // (f) the annotation is anchored at start_line 0
    const zeroLine = { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 0, title: 't', message: 'm' }]) };
    expect((await over(RATING_SUMMARY, zeroLine)).qualityOnChangedLines).toBe('unknown');
  });

  it('fails closed to unknown on malformed annotation payloads, wrong types, array-like pages and non-boolean isRequired answers', async () => {
    const files = prFiles(DIFF_ADDING_40_TO_42);
    const over = (annotationPage: { exitCode: number; stdout: string }): Promise<{ qualityOnChangedLines?: string; qualityCheckRequired?: boolean | 'unknown' }> =>
      prAdapterOver(rollup([run('ci', 'SUCCESS'), sonar({ isRequired: 'yes', summary: RATING_SUMMARY })]), annotationPage, files).readHeadCiFailureDetails({
        headSha: HEAD,
        pullRequestNumber: 7,
      });
    for (const page of [
      { exitCode: 0, stdout: '{' },
      { exitCode: 0, stdout: JSON.stringify({ 0: 'array-like', length: 1 }) },
      { exitCode: 0, stdout: JSON.stringify([{ start_line: 10, title: 't', message: 'm' }]) },
      { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: '10', title: 't', message: 'm' }]) },
    ]) {
      const details = await over(page);
      expect(details.qualityOnChangedLines).toBe('unknown');
      expect(details.qualityCheckRequired).toBe('unknown');
    }
    // a non-positive or non-integer pull request number fails closed the same way
    for (const pullRequestNumber of [0, -1, 1.5]) {
      const details = await prAdapterOver(rollup([sonar({ isRequired: false, summary: RATING_SUMMARY })]), { exitCode: 0, stdout: '[]' }, files).readHeadCiFailureDetails({
        headSha: HEAD,
        pullRequestNumber,
      });
      expect(details.failureClass).toBe('quality-only');
      expect(details.qualityOnChangedLines).toBe('unknown');
      expect(details.qualityCheckRequired).toBe('unknown');
    }
    // without a pull request number the answer keeps its old shape
    const withoutPr = await adapterOver(rollup([sonar({ summary: RATING_SUMMARY })])).readHeadCiFailureDetails({ headSha: HEAD });
    expect(withoutPr.failureClass).toBe('quality-only');
    expect(withoutPr.issues).toHaveLength(1);
    expect(withoutPr.qualityOnChangedLines).toBeUndefined();
    expect(withoutPr.qualityCheckRequired).toBeUndefined();
  });

  it('fails closed on strict annotation and file payloads, unsafe hunk and annotation lines, duplicate entries and throws', async () => {
    const files = prFiles(DIFF_ADDING_40_TO_42);
    const over = (
      annotationPage: { exitCode: number; stdout: string },
      filePage = files,
    ): Promise<{ failureClass: string; qualityOnChangedLines?: string; qualityCheckRequired?: boolean | 'unknown' }> =>
      prAdapterOver(rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary: RATING_SUMMARY })]), annotationPage, filePage, []).readHeadCiFailureDetails({
        headSha: HEAD,
        pullRequestNumber: 7,
      });
    for (const annotation of [
      { path: 'src/foo.ts', start_line: 10, extra: true },
      { path: 'src/foo.ts', start_line: 10, constructor: 'x' },
      { path: 'src/foo.ts', start_line: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const page = { exitCode: 0, stdout: JSON.stringify([annotation]) };
      expect((await over(page)).qualityOnChangedLines, JSON.stringify(annotation)).toBe('unknown');
    }
    for (const filePage of [
      { exitCode: 0, stdout: JSON.stringify([{ filename: '../escape.ts', patch: DIFF_ADDING_40_TO_42 }]) },
      { exitCode: 0, stdout: JSON.stringify([{ filename: 'src/foo.ts', patch: DIFF_ADDING_40_TO_42, unexpected: 1 }]) },
      { exitCode: 0, stdout: JSON.stringify([{ filename: 'src/foo.ts', patch: DIFF_ADDING_40_TO_42 }, { filename: 'src/foo.ts' }]) },
      { exitCode: 0, stdout: JSON.stringify([{ filename: 'src/foo.ts', patch: '@@ -39,2 +9007199254740992,1 @@\n+far\n' }]) },
    ]) {
      const annotations = { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 10, title: 't', message: 'm' }]) };
      expect((await over(annotations, filePage)).qualityOnChangedLines).toBe('unknown');
    }
    const hugeRange = {
      exitCode: 0,
      stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 1, end_line: Number.MAX_SAFE_INTEGER, title: 't', message: 'm' }]),
    };
    expect((await over(hugeRange)).qualityOnChangedLines).toBe('some');
    const failing = new CiFailureDetailsAdapter({
      owner: 'o',
      repo: 'r',
      runGh: async (args) => {
        if (args.includes('graphql')) return { ...rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary: RATING_SUMMARY })]), stderr: '' };
        throw new Error('network');
      },
    });
    expect(await failing.readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 })).toEqual({
      headSha: HEAD,
      failureClass: 'quality-only',
      issues: [],
      qualityOnChangedLines: 'unknown',
      qualityCheckRequired: 'unknown',
    });
  });

  it('reads the failed conditions section as the quality check writes it and nothing around it', async () => {
    const annotations = { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 10, title: 't', message: 'm' }]) };
    const over = async (summary: string): Promise<string | undefined> =>
      (await prAdapterOver(rollup([sonar({ isRequired: false, summary })]), annotations, prFiles(DIFF_ADDING_40_TO_42)).readHeadCiFailureDetails({
        headSha: HEAD,
        pullRequestNumber: 7,
      })).qualityOnChangedLines;
    const entry = '* [B Maintainability Rating on New Code](https://example.invalid/p) (required ≥ A)';
    expect(await over(summaryOf('D Reliability Rating on New Code', 'C Security Rating on New Code'))).toBe('none');
    expect(await over(`Quality gate failed.\nFailed conditions:\n${entry}\n`)).toBe('none');
    expect(await over(summaryOf('B Maintainability Rating on New Code', '12.5% Duplication on New Code'))).toBe('unknown');
    expect(await over(summaryOf())).toBe('unknown');
    // the words in running text open no section, and a second section is not guessed at
    expect(await over(`No Failed conditions were listed.\n${entry}\n`)).toBe('unknown');
    expect(await over(`Failed conditions\n${entry}\nFailed conditions\n${entry}\n`)).toBe('unknown');
  });

  it('fails closed to qualityOnChangedLines unknown on a full page and on an oversized answer', async () => {
    const annotation = { path: 'src/foo.ts', start_line: 41, title: 't', message: 'm' };
    const page = (value: unknown): { exitCode: number; stdout: string } => ({ exitCode: 0, stdout: JSON.stringify(value) });
    const files = prFiles(DIFF_ADDING_40_TO_42);
    const over = async (annotationPage: { exitCode: number; stdout: string }, filePage = files): Promise<string | undefined> =>
      (await prAdapterOver(rollup([sonar({ isRequired: false, summary: RATING_SUMMARY })]), annotationPage, filePage).readHeadCiFailureDetails({
        headSha: HEAD,
        pullRequestNumber: 7,
      })).qualityOnChangedLines;
    const manyFiles = (count: number): unknown => [
      { filename: 'src/foo.ts', patch: DIFF_ADDING_40_TO_42 },
      ...Array.from({ length: count - 1 }, (_, index) => ({ filename: `src/other-${index}.ts` })),
    ];
    expect(await over(page(Array.from({ length: 99 }, () => annotation)))).toBe('some');
    expect(await over(page(Array.from({ length: 100 }, () => annotation)))).toBe('unknown');
    expect(await over(page([annotation]), page(manyFiles(99)))).toBe('some');
    expect(await over(page([annotation]), page(manyFiles(100)))).toBe('unknown');
    // valid JSON either way: only the size differs
    const padded = (stdout: string): { exitCode: number; stdout: string } => ({ exitCode: 0, stdout: stdout + ' '.repeat(16 * 1024 * 1024) });
    expect(await over(padded(page([annotation]).stdout))).toBe('unknown');
    expect(await over(page([annotation]), padded(files.stdout))).toBe('unknown');
  });

  it('reads a summary and a patch longer than a schema string', async () => {
    const annotations = { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 40, title: 't', message: 'm' }]) };
    const long = ' long line\n'.repeat(2000);
    const longPatch = `@@ -1,2000 +1,2000 @@\n${long}@@ -3000,1 +3001,2 @@\n kept\n+added\n`;
    const over = (line: number, summary: string): Promise<{ failureClass: string; qualityOnChangedLines?: string }> =>
      prAdapterOver(
        rollup([sonar({ isRequired: false, summary }), run('review', 'SKIPPED', { summary: long })]),
        { exitCode: 0, stdout: annotations.stdout.replace('40', String(line)) },
        prFiles(longPatch),
      ).readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 });
    expect((await over(3002, RATING_SUMMARY)).qualityOnChangedLines).toBe('some');
    expect((await over(40, RATING_SUMMARY)).qualityOnChangedLines).toBe('none');
    // the quality check's own summary: too long proves nothing, and the class stays readable
    const own = await over(40, `${RATING_SUMMARY}${long}`);
    expect(own.failureClass).toBe('quality-only');
    expect(own.qualityOnChangedLines).toBe('unknown');
  });

  it('fails closed to unknown on a rollup answer with an unknown, reserved or cross-kind key and on a malformed node', async () => {
    /** A node with one more key, computed so `__proto__` becomes an own key of the answer. */
    const withKey = (node: Node, key: string): Node => ({ ...node, [key]: 'x' });
    const classOf = async (node: Node): Promise<string> =>
      (await adapterOver(rollup([node])).readHeadCiFailureDetails({ headSha: HEAD })).failureClass;
    // an unknown key in a projected node
    expect(await classOf(withKey(sonar(), 'extra'))).toBe('unknown');
    // a reserved key in a projected node
    expect(await classOf(withKey(sonar(), '__proto__'))).toBe('unknown');
    expect(await classOf(withKey(sonar(), 'constructor'))).toBe('unknown');
    expect(await classOf(withKey(sonar(), 'prototype'))).toBe('unknown');
    // a key of the other kind of node
    expect(await classOf(withKey(sonar(), 'state'))).toBe('unknown');
    expect(await classOf(withKey({ __typename: 'StatusContext', context: 'legacy/ci', state: 'SUCCESS' }, 'name'))).toBe('unknown');
    // a wrong type in a projected field
    expect(await classOf({ ...sonar(), name: 7 })).toBe('unknown');
    expect(await classOf({ ...sonar(), checkSuite: { app: { slug: 7 } } })).toBe('unknown');
    // an unknown key in the answer itself
    const page = JSON.parse(rollup([sonar()]).stdout) as Node;
    expect(await adapterOver({ exitCode: 0, stdout: JSON.stringify({ ...page, extra: 1 }) }).readHeadCiFailureDetails({ headSha: HEAD })).toEqual(unknown());
    // an unknown key in a level of the answer
    const levels = ['data', 'repository', 'object', 'statusCheckRollup', 'contexts', 'pageInfo'];
    for (const level of levels) {
      const broken = JSON.parse(rollup([sonar()]).stdout) as Node;
      let holder: Node = broken;
      for (const key of levels) {
        holder = holder[key] as Node;
        if (key === level) {
          holder['extra'] = 1;
          break;
        }
      }
      expect(await adapterOver({ exitCode: 0, stdout: JSON.stringify(broken) }).readHeadCiFailureDetails({ headSha: HEAD }), level).toEqual(unknown());
    }
  });

  it('fails closed to qualityOnChangedLines unknown on a trailing condition text, an oversized old-side hunk number and a patch without a hunk header', async () => {
    const annotations = { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 10, title: 't', message: 'm' }]) };
    const over = async (summary: string, filePage: { exitCode: number; stdout: string }): Promise<string | undefined> =>
      (await prAdapterOver(rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary })]), annotations, filePage).readHeadCiFailureDetails({
        headSha: HEAD,
        pullRequestNumber: 7,
      })).qualityOnChangedLines;
    // a rating entry whose line carries another condition behind it
    const trailing =
      'Quality gate failed.\nFailed conditions:\n* [B Maintainability Rating on New Code](https://example.invalid/project) (required ≥ A) 12.5% Duplicated Lines on New Code\n';
    expect(await over(trailing, prFiles(DIFF_ADDING_40_TO_42))).toBe('unknown');
    // an old-side hunk number beyond the safe integers
    expect(await over(RATING_SUMMARY, prFiles('@@ -9007199254740992,2 +39,5 @@\n kept\n+forty\n'))).toBe('unknown');
    // a patch that names no hunk at all
    expect(await over(RATING_SUMMARY, prFiles('not a diff at all\n'))).toBe('unknown');
    // the same patch with a well-formed header still reads its added lines
    expect(await over(RATING_SUMMARY, prFiles(DIFF_ADDING_40_TO_42))).toBe('none');
  });

  it('answers unknown when the pull request has another head than the one asked about', async () => {
    const moved = 'b'.repeat(40);
    const over = async (line: number): Promise<string | undefined> =>
      (await prAdapterOver(
        rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary: RATING_SUMMARY })]),
        { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: line, title: 't', message: 'm' }]) },
        prFiles(DIFF_ADDING_40_TO_42),
        [],
        { exitCode: 0, stdout: `${moved}\n` },
      ).readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 })).qualityOnChangedLines;
    // an annotation outside the added lines would read none with the head that was asked about
    expect(await over(10)).toBe('unknown');
    // an annotation on an added line would read some with the head that was asked about
    expect(await over(41)).toBe('unknown');
  });

  it('answers unknown when the head of the pull request cannot be read or is no commit id', async () => {
    const annotations = { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 10, title: 't', message: 'm' }]) };
    const over = async (head: { exitCode: number; stdout: string }): Promise<string | undefined> =>
      (await prAdapterOver(
        rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary: RATING_SUMMARY })]),
        annotations,
        prFiles(DIFF_ADDING_40_TO_42),
        [],
        head,
      ).readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 })).qualityOnChangedLines;
    // the call failed
    expect(await over({ exitCode: 1, stdout: '' })).toBe('unknown');
    // no text at all
    expect(await over({ exitCode: 0, stdout: '' })).toBe('unknown');
    // text that names no commit
    expect(await over({ exitCode: 0, stdout: 'not-a-commit\n' })).toBe('unknown');
    // a commit id of the wrong length
    expect(await over({ exitCode: 0, stdout: `${HEAD.slice(0, 39)}\n` })).toBe('unknown');
    // a json answer instead of one commit id
    expect(await over({ exitCode: 0, stdout: JSON.stringify({ sha: HEAD }) })).toBe('unknown');
    // more than one line
    expect(await over({ exitCode: 0, stdout: `${HEAD}\n${HEAD}\n` })).toBe('unknown');
    // more bytes than one commit id needs
    expect(await over({ exitCode: 0, stdout: `${HEAD}${' '.repeat(200)}\n` })).toBe('unknown');
  });

  it('answers unknown for a head answer that is not text while keeping qualityCheckRequired', async () => {
    const details = await prAdapterOver(
      rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary: RATING_SUMMARY })]),
      { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 10, title: 't', message: 'm' }]) },
      prFiles(DIFF_ADDING_40_TO_42),
      [],
      { exitCode: 0, stdout: undefined as unknown as string },
    ).readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 });
    expect(details.failureClass).toBe('quality-only');
    expect(details.qualityOnChangedLines).toBe('unknown');
    expect(details.qualityCheckRequired).toBe(false);
  });

  it('asks for the head once, after the changed files, and never without a pull request number', async () => {
    const annotations = { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 10, title: 't', message: 'm' }]) };
    const calls: Call[] = [];
    const details = await prAdapterOver(
      rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary: RATING_SUMMARY })]),
      annotations,
      prFiles(DIFF_ADDING_40_TO_42),
      calls,
    ).readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 });
    expect(details.qualityOnChangedLines).toBe('none');
    const headCalls = calls.filter((call) => call.includes('--jq'));
    expect(headCalls).toHaveLength(1);
    expect(headCalls[0]).toEqual(['api', 'repos/o/r/pulls/7', '--jq', '.head.sha']);
    const filesAt = calls.findIndex((call) => call.join(' ').includes('/pulls/7/files'));
    const headAt = calls.findIndex((call) => call.includes('.head.sha'));
    expect(filesAt).toBeGreaterThanOrEqual(0);
    expect(headAt).toBeGreaterThan(filesAt);
    // a read without a pull request number asks for neither the changed files nor the head
    const without: Call[] = [];
    const plain = await adapterOver(rollup([sonar({ summary: RATING_SUMMARY })]), undefined, without).readHeadCiFailureDetails({ headSha: HEAD });
    expect(plain.qualityOnChangedLines).toBeUndefined();
    expect(without.filter((call) => call.includes('--jq'))).toHaveLength(0);
    expect(without.filter((call) => call.join(' ').includes('/pulls/'))).toHaveLength(0);
  });

  it('answers unknown for an empty or unmarked line inside a hunk', async () => {
    const over = async (patch: string): Promise<string | undefined> =>
      (await prAdapterOver(
        rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary: RATING_SUMMARY })]),
        { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 40, title: 't', message: 'm' }]) },
        prFiles(patch),
      ).readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 })).qualityOnChangedLines;
    // the header counts fit both hunks, so only the line itself makes them unreadable
    // an empty line inside the hunk: the lines after it cannot be numbered
    expect(await over('@@ -39,1 +39,2 @@\n kept\n\n+forty\n')).toBe('unknown');
    // a line inside the hunk that carries no marker
    expect(await over('@@ -39,1 +39,2 @@\n kept\nunmarked\n+forty\n')).toBe('unknown');
    // the same hunk without either line reads its added lines
    expect(await over('@@ -39,1 +39,2 @@\n kept\n+forty\n')).toBe('some');
  });

  it('answers unknown when a hunk holds fewer or more lines than its header declares', async () => {
    const over = async (patch: string, line: number): Promise<string | undefined> =>
      (await prAdapterOver(
        rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary: RATING_SUMMARY })]),
        { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: line, title: 't', message: 'm' }]) },
        prFiles(patch),
      ).readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 })).qualityOnChangedLines;
    // three added lines declared, one present: an annotation on an omitted line must not read none
    const truncated = '@@ -39,2 +39,5 @@\n kept\n-gone\n+forty\n';
    expect(await over(truncated, 41)).toBe('unknown');
    expect(await over(truncated, 40)).toBe('unknown');
    // more old-side lines declared than the hunk holds
    expect(await over('@@ -39,3 +39,1 @@\n kept\n', 10)).toBe('unknown');
    // an extra added line beyond the declared counts
    expect(await over('@@ -39,1 +39,2 @@\n kept\n+forty\n+forty one\n', 9)).toBe('unknown');
    // the complete hunk still reads its added lines
    expect(await over(DIFF_ADDING_40_TO_42, 41)).toBe('some');
  });

  it('reads a hunk whose header leaves a count out as one line on that side', async () => {
    const over = async (patch: string, line: number): Promise<string | undefined> =>
      (await prAdapterOver(
        rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary: RATING_SUMMARY })]),
        { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: line, title: 't', message: 'm' }]) },
        prFiles(patch),
      ).readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 })).qualityOnChangedLines;
    // one changed line: the format leaves the count of a single line out on both sides
    expect(await over('@@ -39 +39 @@\n-gone\n+forty\n', 39)).toBe('some');
    expect(await over('@@ -39 +39 @@\n-gone\n+forty\n', 10)).toBe('none');
    // the new side alone leaves its count out
    expect(await over('@@ -39,3 +39 @@\n-one\n-two\n-three\n+four\n', 39)).toBe('some');
  });

  it('reads a patch with a final line feed and a no-newline marker as before', async () => {
    const over = async (patch: string, line: number): Promise<string | undefined> =>
      (await prAdapterOver(
        rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary: RATING_SUMMARY })]),
        { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: line, title: 't', message: 'm' }]) },
        prFiles(patch),
      ).readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 })).qualityOnChangedLines;
    const withMarker = '@@ -39,1 +39,3 @@\n kept\n+forty\n+forty one\n\\ No newline at end of file\n';
    expect(await over(withMarker, 41)).toBe('some');
    expect(await over(withMarker, 10)).toBe('none');
  });

  it('answers unknown for a thrown head read while keeping qualityCheckRequired', async () => {
    const adapter = new CiFailureDetailsAdapter({
      owner: 'o',
      repo: 'r',
      runGh: async (args) => {
        if (args.includes('graphql')) {
          return { ...rollup([run('ci', 'SUCCESS'), sonar({ isRequired: false, summary: RATING_SUMMARY })]), stderr: '' };
        }
        if (args.some((part) => part.includes('/annotations'))) {
          return { exitCode: 0, stdout: JSON.stringify([{ path: 'src/foo.ts', start_line: 10, title: 't', message: 'm' }]), stderr: '' };
        }
        if (args.some((part) => part.includes('/files'))) {
          return { ...prFiles(DIFF_ADDING_40_TO_42), stderr: '' };
        }
        throw new Error('head read down');
      },
    });
    const details = await adapter.readHeadCiFailureDetails({ headSha: HEAD, pullRequestNumber: 7 });
    expect(details.failureClass).toBe('quality-only');
    expect(details.qualityOnChangedLines).toBe('unknown');
    expect(details.qualityCheckRequired).toBe(false);
  });
});

describe('ciIssueFindingsOf', () => {
  it('numbers the issues, replaces withheld text with a fixed line and drops an unrenderable path', () => {
    const findings = ciIssueFindingsOf([
      { rule: 'S1', filePath: 'src/a.ts', line: 3, message: 'fine' },
      { rule: 'S2', filePath: null, line: 4, message: `value gh${'p_'}${'a'.repeat(36)}` },
      { rule: '', filePath: '../escape.ts', line: 5, message: 'bad path' },
    ]);
    expect(findings).toEqual([
      { findingId: 'ci-1', severity: 'major', filePath: 'src/a.ts', line: 3, summary: '[S1] fine' },
      { findingId: 'ci-2', severity: 'major', filePath: null, line: null, summary: 'the finding text was withheld; this finding still counts' },
      { findingId: 'ci-3', severity: 'major', filePath: null, line: null, summary: 'bad path' },
    ]);
  });
});
