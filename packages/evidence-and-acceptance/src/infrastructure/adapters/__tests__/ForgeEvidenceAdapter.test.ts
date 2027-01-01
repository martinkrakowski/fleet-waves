// Step 4 — fail-closed ForgeEvidenceAdapter tests. Every unreadable forge
// answer must surface as an `unknown` CI state or a `null` thread count,
// never as a pass or a zero, and a head that does not resolve to exactly one
// open pull request stops the read after a single gh call.

import { describe, expect, it } from 'vitest';

import type { GhCommandResult } from '../ForgeEvidenceAdapter.adapter.js';
import { UNREADABLE_REQUIRED_CONTEXTS } from '../../../application/ports/out/ForgeEvidencePort.out-port.js';
import { ForgeEvidenceAdapter } from '../ForgeEvidenceAdapter.adapter.js';

const HEAD = '1111111111111111111111111111111111111111';
const OTHER_HEAD = '2222222222222222222222222222222222222222';
const OWNER = 'acme';
const REPO = 'widgets';
const PR_NUMBER = 37;
const UNRESOLVED_THREADS_QUERY =
  'query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100){totalCount nodes{isResolved}}}}}';

/** Per-step scripted results; an Error makes that step's runGh reject. */
type GhScript = {
  /** One response per pull lookup; a single response is reused for both lookups. */
  readonly pulls?: GhCommandResult | Error | readonly (GhCommandResult | Error)[];
  readonly checks?: GhCommandResult | Error;
  readonly threads?: GhCommandResult | Error;
  /** One answer per `check-runs?check_name=` path; a missing name answers the default. */
  readonly checkRuns?: (path: string) => GhCommandResult | Error | undefined;
  readonly statuses?: GhCommandResult | Error;
};

function pullsResponse(entries: readonly unknown[]): GhCommandResult {
  return { exitCode: 0, stdout: JSON.stringify(entries) };
}

function openPull(number: number, headSha: string, state = 'open'): unknown {
  return { number, state, head: { sha: headSha } };
}

function checksResponse(buckets: readonly string[], exitCode = 0): GhCommandResult {
  return { exitCode, stdout: JSON.stringify(buckets.map((bucket, index) => ({ name: `check-${index}`, bucket }))) };
}

/** Named checks, as `gh pr checks --json name,bucket` answers them. */
function namedChecks(entries: readonly (readonly [string, string])[], exitCode = 0): GhCommandResult {
  return { exitCode, stdout: JSON.stringify(entries.map(([name, bucket]) => ({ name, bucket }))) };
}

function jsonAnswer(payload: unknown): GhCommandResult {
  return { exitCode: 0, stdout: JSON.stringify(payload) };
}

/** The check-runs answer of the forge for one `check_name` read. */
function checkRunsAnswer(runs: readonly unknown[], totalCount: unknown = runs.length): GhCommandResult {
  return jsonAnswer({ total_count: totalCount, check_runs: runs });
}

/** One completed successful check run of one app, as the check-runs answer holds it. */
function appCheckRun(name: string, slug: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, head_sha: HEAD, app: { slug }, status: 'completed', conclusion: 'success', ...extra };
}

function threadsResponse(totalCount: number, unresolvedCount: number): GhCommandResult {
  const nodes = [
    ...Array.from({ length: unresolvedCount }, () => ({ isResolved: false })),
    ...(unresolvedCount < totalCount ? [{ isResolved: true }] : []),
  ];
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      data: { repository: { pullRequest: { reviewThreads: { totalCount, nodes } } } },
    }),
  };
}

/** A recording `gh` seam: every argv is captured, each step answers its script. */
function recordedGh(script: GhScript = {}): {
  readonly runGh: (args: readonly string[]) => Promise<GhCommandResult>;
  readonly calls: readonly (readonly string[])[];
} {
  const calls: string[][] = [];
  const pullsQueue = Array.isArray(script.pulls) ? [...script.pulls] : script.pulls !== undefined ? [script.pulls] : [];
  let pullsIndex = 0;
  const runGh = async (args: readonly string[]): Promise<GhCommandResult> => {
    calls.push([...args]);
    const step =
      args[0] === 'pr'
        ? script.checks
        : args[1] === 'graphql'
          ? script.threads
          : (args[1] ?? '').includes('/check-runs')
            ? script.checkRuns?.(args[1] ?? '')
            : (args[1] ?? '').includes('/statuses')
              ? script.statuses
              : pullsQueue[pullsIndex++];
    if (step instanceof Error) {
      throw step;
    }
    return step ?? defaultResponse(args);
  };
  return { runGh, calls };
}

function defaultResponse(args: readonly string[]): GhCommandResult {
  if (args[0] === 'pr') {
    return checksResponse(['pass']);
  }
  if (args[1] === 'graphql') {
    return threadsResponse(0, 0);
  }
  return pullsResponse([openPull(PR_NUMBER, HEAD)]);
}

function adapterWith(script: GhScript): {
  readonly adapter: ForgeEvidenceAdapter;
  readonly calls: readonly (readonly string[])[];
} {
  const { runGh, calls } = recordedGh(script);
  return {
    adapter: new ForgeEvidenceAdapter({ owner: OWNER, repo: REPO, runGh }),
    calls,
  };
}

describe('ForgeEvidenceAdapter', () => {
  it('reads the head through owner/repo and records the exact argv of all three gh calls', async () => {
    const { adapter, calls } = adapterWith({
      checks: checksResponse(['pass', 'skipping']),
      threads: threadsResponse(3, 2),
    });

    expect(await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      ciState: 'pass',
      unresolvedThreadCount: 2,
      observedHeadSha: HEAD,
      requiredContextsStatus: 'absent',
    });
    expect(calls).toEqual([
      ['api', `repos/${OWNER}/${REPO}/commits/${HEAD}/pulls`],
      ['pr', 'checks', String(PR_NUMBER), '-R', `${OWNER}/${REPO}`, '--json', 'name,bucket'],
      ['api', `repos/${OWNER}/${REPO}/commits/${HEAD}/pulls`],
      [
        'api',
        'graphql',
        '-f',
        `query=${UNRESOLVED_THREADS_QUERY}`,
        '-F',
        `owner=${OWNER}`,
        '-F',
        `repo=${REPO}`,
        '-F',
        `number=${PR_NUMBER}`,
      ],
    ]);
  });

  it('maps every check bucket fixture; an empty or unrecognised list is never a pass', async () => {
    const fixtures: readonly [string, GhCommandResult, string][] = [
      ['pass', checksResponse(['pass']), 'pass'],
      ['fail', checksResponse(['fail']), 'fail'],
      ['cancel', checksResponse(['cancel']), 'fail'],
      ['pending while gh exits 8', checksResponse(['pending'], 8), 'pending'],
      ['skipping only', checksResponse(['skipping']), 'pass'],
      ['no checks at all', checksResponse([]), 'unknown'],
      ['unrecognised bucket', checksResponse(['nonsense']), 'unknown'],
    ];

    for (const [label, checks, expectedCiState] of fixtures) {
      const { adapter } = adapterWith({ checks, threads: threadsResponse(1, 1) });
      const status = await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD });
      expect(status.ciState, label).toBe(expectedCiState);
      expect(status.unresolvedThreadCount, label).toBe(1);
    }
  });

  it('stops after one gh call when no pull request for the head is open', async () => {
    const { adapter, calls } = adapterWith({
      pulls: pullsResponse([openPull(PR_NUMBER, HEAD, 'closed')]),
    });

    expect(await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      ciState: 'unknown',
      unresolvedThreadCount: null,
      observedHeadSha: null,
    });
    expect(calls).toEqual([['api', `repos/${OWNER}/${REPO}/commits/${HEAD}/pulls`]]);
  });

  it('stops after one gh call when the head resolves to two open pull requests', async () => {
    const { adapter, calls } = adapterWith({
      pulls: pullsResponse([openPull(31, HEAD), openPull(32, HEAD)]),
    });

    expect(await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      ciState: 'unknown',
      unresolvedThreadCount: null,
      observedHeadSha: null,
    });
    expect(calls).toEqual([['api', `repos/${OWNER}/${REPO}/commits/${HEAD}/pulls`]]);
  });

  it('stops after one gh call when the only pull request has a different head', async () => {
    const { adapter, calls } = adapterWith({
      pulls: pullsResponse([openPull(PR_NUMBER, OTHER_HEAD)]),
    });

    expect(await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      ciState: 'unknown',
      unresolvedThreadCount: null,
      observedHeadSha: null,
    });
    expect(calls).toEqual([['api', `repos/${OWNER}/${REPO}/commits/${HEAD}/pulls`]]);
  });

  it('reports unknown CI but still reads threads when gh pr checks fails', async () => {
    const { adapter, calls } = adapterWith({
      checks: { exitCode: 1, stdout: 'gh: checks unavailable' },
      threads: threadsResponse(3, 2),
    });

    expect(await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      ciState: 'unknown',
      unresolvedThreadCount: 2,
      observedHeadSha: HEAD,
    });
    expect(calls.length).toBe(4);
  });

  it('reports a null thread count when the threads call exits non-zero', async () => {
    const { adapter } = adapterWith({ threads: { exitCode: 1, stdout: 'gh: graphql failed' } });

    expect(await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      ciState: 'pass',
      unresolvedThreadCount: null,
      observedHeadSha: HEAD,
      requiredContextsStatus: 'absent',
    });
  });

  it('reports a null thread count when the threads payload is not JSON', async () => {
    const { adapter } = adapterWith({ threads: { exitCode: 0, stdout: 'not graphql json' } });

    expect(await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      ciState: 'pass',
      unresolvedThreadCount: null,
      observedHeadSha: HEAD,
      requiredContextsStatus: 'absent',
    });
  });

  it('reports a null thread count when the threads payload misses the reviewThreads path', async () => {
    const { adapter } = adapterWith({
      threads: {
        exitCode: 0,
        stdout: JSON.stringify({ data: { repository: { pullRequest: null } } }),
      },
    });

    expect(await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      ciState: 'pass',
      unresolvedThreadCount: null,
      observedHeadSha: HEAD,
      requiredContextsStatus: 'absent',
    });
  });

  it('reports a null thread count when review threads span more than one page', async () => {
    const { adapter } = adapterWith({ threads: threadsResponse(101, 2) });

    expect(await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      ciState: 'pass',
      unresolvedThreadCount: null,
      observedHeadSha: HEAD,
      requiredContextsStatus: 'absent',
    });
  });

  it('counts exactly the unresolved review threads on one page', async () => {
    const { adapter } = adapterWith({ threads: threadsResponse(3, 2) });

    expect(await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      ciState: 'pass',
      unresolvedThreadCount: 2,
      observedHeadSha: HEAD,
      requiredContextsStatus: 'absent',
    });
  });

  it('turns a rejecting runGh at any step into unknown and null instead of throwing', async () => {
    const rejectingPulls = adapterWith({ pulls: new Error('gh exploded') });
    const rejectingChecks = adapterWith({ checks: new Error('gh exploded') });
    const rejectingThreads = adapterWith({ threads: new Error('gh exploded') });

    for (const { adapter } of [rejectingPulls, rejectingChecks, rejectingThreads]) {
      expect(await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD })).toEqual({
        candidateHeadSha: HEAD,
        ciState: 'unknown',
        unresolvedThreadCount: null,
        observedHeadSha: null,
      });
    }
  });

  it('refuses without any gh call when owner or repo is missing or malformed', async () => {
    const missingOwner = recordedGh();
    const missingRepo = recordedGh();
    const malformedOwner = recordedGh();

    const withoutOwner = new ForgeEvidenceAdapter({ repo: REPO, runGh: missingOwner.runGh });
    const withoutRepo = new ForgeEvidenceAdapter({ owner: OWNER, runGh: missingRepo.runGh });
    const withSlashInOwner = new ForgeEvidenceAdapter({
      owner: 'fleet/fleet',
      repo: REPO,
      runGh: malformedOwner.runGh,
    });

    for (const adapter of [withoutOwner, withoutRepo, withSlashInOwner]) {
      expect(await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD })).toEqual({
        candidateHeadSha: HEAD,
        ciState: 'unknown',
        unresolvedThreadCount: null,
        observedHeadSha: null,
      });
    }
    expect(missingOwner.calls).toEqual([]);
    expect(missingRepo.calls).toEqual([]);
    expect(malformedOwner.calls).toEqual([]);
  });

  it('refuses without any gh call when the candidate head is not a 40-hex sha', async () => {
    const { adapter, calls } = adapterWith({});

    for (const candidateHeadSha of ['', 'abc123', 'A'.repeat(40)]) {
      expect(await adapter.readForgeCheckStatus({ candidateHeadSha })).toEqual({
        candidateHeadSha,
        ciState: 'unknown',
        unresolvedThreadCount: null,
        observedHeadSha: null,
      });
    }
    expect(calls).toEqual([]);
  });

  it('re-reads the PR head after the checks with the same lookup and reports the observed head', async () => {
    const { adapter, calls } = adapterWith({
      pulls: [
        pullsResponse([openPull(PR_NUMBER, HEAD)]),
        pullsResponse([openPull(PR_NUMBER, OTHER_HEAD)]),
      ],
      checks: checksResponse(['pass']),
      threads: threadsResponse(0, 0),
    });

    expect(await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      ciState: 'pass',
      unresolvedThreadCount: 0,
      observedHeadSha: OTHER_HEAD,
      requiredContextsStatus: 'absent',
    });
    expect(calls).toEqual([
      ['api', `repos/${OWNER}/${REPO}/commits/${HEAD}/pulls`],
      ['pr', 'checks', String(PR_NUMBER), '-R', `${OWNER}/${REPO}`, '--json', 'name,bucket'],
      ['api', `repos/${OWNER}/${REPO}/commits/${HEAD}/pulls`],
      [
        'api',
        'graphql',
        '-f',
        `query=${UNRESOLVED_THREADS_QUERY}`,
        '-F',
        `owner=${OWNER}`,
        '-F',
        `repo=${REPO}`,
        '-F',
        `number=${PR_NUMBER}`,
      ],
    ]);
  });

  it('reports null observedHeadSha when the post-checks head re-read fails', async () => {
    const { adapter, calls } = adapterWith({
      pulls: [
        pullsResponse([openPull(PR_NUMBER, HEAD)]),
        { exitCode: 1, stdout: 'gh: not found' },
      ],
      checks: checksResponse(['pass']),
      threads: threadsResponse(0, 0),
    });

    const status = await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD });
    expect(status.ciState).toBe('pass');
    expect(status.unresolvedThreadCount).toBe(0);
    expect(status.observedHeadSha).toBeNull();
    // The initial lookup plus exactly one extra head read.
    const pullLookups = calls.filter((args) => args[0] === 'api' && !args.includes('graphql'));
    expect(pullLookups.length).toBe(2);
  });

  describe('required contexts', () => {
    const REQUIRED = ['build', 'test'] as const;
    const read = async (checks: GhCommandResult, requiredContexts?: unknown) => {
      const { adapter } = adapterWith({ checks, threads: threadsResponse(0, 0) });
      return await adapter.readForgeCheckStatus({
        candidateHeadSha: HEAD,
        ...(requiredContexts === undefined ? {} : { requiredContexts }),
      } as never);
    };

    it('treats all failing checks as blocking when requiredContexts is omitted', async () => {
      const status = await read(namedChecks([['build', 'pass'], ['sonar', 'fail']]));
      expect(status.ciState).toBe('fail');
      expect(status.requiredContextsStatus).toBe('absent');
      expect(status.nonRequiredFailingChecks).toBeUndefined();
    });

    it('fails closed when requiredContexts is empty', async () => {
      const status = await read(namedChecks([['build', 'pass'], ['sonar', 'fail']]), []);
      expect(status.ciState).toBe('fail');
      expect(status.requiredContextsStatus).toBe('empty');
    });

    it('fails closed when requiredContexts is null, non-array, sparse, oversized, or contains invalid entries', async () => {
      const failing = namedChecks([['build', 'pass'], ['sonar', 'fail']]);
      const sparse = new Array<string>(2);
      sparse[0] = 'build';
      const cases: readonly unknown[] = [
        null,
        7,
        'build',
        { length: 1, 0: 'build' },
        { length: 1_000_000 },
        sparse,
        Array.from({ length: 17 }, (_, i) => `c${i}`),
        ['build', 5],
        ['build', '  '],
        ['build', 'build'],
        [' build'],
        ['x'.repeat(65)],
        ['__proto__', 5],
      ];
      for (const bad of cases) {
        const status = await read(failing, bad);
        expect(status.ciState, JSON.stringify(bad)).toBe('fail');
        expect(status.requiredContextsStatus, JSON.stringify(bad)).toBe('malformed');
      }
    });

    it('fails closed without running getters or Proxy traps on hostile requiredContexts', async () => {
      let ran = false;
      const getter = ['build'];
      Object.defineProperty(getter, '0', {
        get() {
          ran = true;
          return 'build';
        },
      });
      const trapped = new Proxy(['build'], {
        get() {
          ran = true;
          throw new Error('trap');
        },
        getOwnPropertyDescriptor() {
          ran = true;
          throw new Error('trap');
        },
      });
      for (const hostile of [getter, trapped]) {
        const status = await read(namedChecks([['build', 'pass'], ['sonar', 'fail']]), hostile);
        expect(status.ciState).toBe('fail');
        expect(['malformed', 'unreadable']).toContain(status.requiredContextsStatus);
      }
      expect(ran).toBe(false);
    });

    it('passes and reports nonRequiredFailingChecks when only non-required checks fail', async () => {
      const status = await read(
        namedChecks([['build', 'pass'], ['test', 'skipping'], ['sonar', 'fail'], ['sonar', 'cancel'], ['lint', 'cancel']]),
        REQUIRED,
      );
      expect(status.ciState).toBe('pass');
      expect(status.requiredContextsStatus).toBe('known');
      expect(status.nonRequiredFailingChecks).toEqual(['sonar', 'lint']);
    });

    it('fails and still reports nonRequiredFailingChecks when a required check fails', async () => {
      const status = await read(namedChecks([['build', 'fail'], ['test', 'pass'], ['sonar', 'fail']]), REQUIRED);
      expect(status.ciState).toBe('fail');
      expect(status.nonRequiredFailingChecks).toEqual(['sonar']);
      expect(status.requiredContextsStatus).toBe('known');
    });

    it('returns unknown when a required check is missing from the check list', async () => {
      const status = await read(namedChecks([['build', 'pass'], ['sonar', 'fail']]), REQUIRED);
      expect(status.ciState).toBe('unknown');
    });

    it('reports pending when a required check is pending and no required check failed', async () => {
      const status = await read(namedChecks([['build', 'pending'], ['test', 'pass'], ['sonar', 'fail']], 8), REQUIRED);
      expect(status.ciState).toBe('pending');
    });

    it('fails closed when a failing check entry has no valid name', async () => {
      const unnamed: GhCommandResult = {
        exitCode: 0,
        stdout: JSON.stringify([{ name: 'build', bucket: 'pass' }, { name: 'test', bucket: 'pass' }, { bucket: 'fail' }, { name: '  ', bucket: 'cancel' }]),
      };
      const status = await read(unnamed, REQUIRED);
      expect(status.ciState).toBe('fail');
    });

    it('returns unknown when any check, required or not, carries an unrecognised bucket', async () => {
      const status = await read(namedChecks([['build', 'pass'], ['test', 'pass'], ['sonar', 'nonsense']]), REQUIRED);
      expect(status.ciState).toBe('unknown');
      const required = await read(namedChecks([['build', 'nonsense'], ['test', 'pass']]), REQUIRED);
      expect(required.ciState).toBe('unknown');
      const absent = await read(namedChecks([['build', 'pass'], ['sonar', 'nonsense']]));
      expect(absent.ciState).toBe('unknown');
    });

    it('lets a blocking failure answer fail even when another check carries an unrecognised bucket', async () => {
      const status = await read(namedChecks([['build', 'fail'], ['test', 'pass'], ['sonar', 'nonsense']]), REQUIRED);
      expect(status.ciState).toBe('fail');
      const unnamed = await read(namedChecks([['build', 'pass'], ['test', 'nonsense']]), REQUIRED);
      expect(unnamed.ciState).toBe('unknown');
    });

    it('lists a prototype-named failing check as non-required without touching any prototype', async () => {
      const status = await read(namedChecks([['build', 'pass'], ['test', 'pass'], ['__proto__', 'fail']]), REQUIRED);
      expect(status.ciState).toBe('pass');
      expect(status.nonRequiredFailingChecks).toEqual(['__proto__']);
    });

    it('reports requiredContextsStatus unreadable for the shared unreadable marker, and every failing check blocks', async () => {
      const status = await read(namedChecks([['build', 'pass'], ['sonar', 'fail']]), UNREADABLE_REQUIRED_CONTEXTS);
      expect(status.ciState).toBe('fail');
      expect(status.requiredContextsStatus).toBe('unreadable');
    });

    it('returns unknown CI when gh pr checks exits 0 with empty stdout', async () => {
      const status = await read({ exitCode: 0, stdout: '' }, REQUIRED);
      expect(status.ciState).toBe('unknown');
    });

    it('returns unknown CI when gh pr checks stdout is not JSON or not an array', async () => {
      for (const stdout of ['not json', '{"a":1}', 'null']) {
        const status = await read({ exitCode: 0, stdout }, REQUIRED);
        expect(status.ciState, stdout).toBe('unknown');
      }
    });
  });
});

describe('ForgeEvidenceAdapter attestation rule', () => {
  const ciStateFor = async (request: object): Promise<string> => {
    const { runGh } = recordedGh({ checks: namedChecks([['gate', 'pass']]) });
    const adapter = new ForgeEvidenceAdapter({ owner: OWNER, repo: REPO, runGh });
    return (await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD, ...request })).ciState;
  };

  it('answers pass for a usable rule', async () => {
    expect(await ciStateFor({ attestation: { mustPass: ['gate'] } })).toBe('pass');
  });

  const accessor = (key: string, rest: object = {}): object =>
    Object.defineProperty({ ...rest }, key, {
      enumerable: true,
      get() {
        throw new Error('the getter must never run');
      },
    });
  const rule = { mustPass: ['gate'] };

  it.each([
    ['null', null],
    ['not an object', 'gate'],
    ['an array', []],
    ['a proxy', new Proxy(rule, {})],
    ['without mustPass', {}],
    ['with an empty mustPass', { mustPass: [] }],
    ['with an accessor mustPass', accessor('mustPass')],
    ['with a null ignored status', { ...rule, ignorePendingStatus: null }],
    ['with an accessor ignored status', accessor('ignorePendingStatus', rule)],
    ['with an accessor context', { ...rule, ignorePendingStatus: accessor('context', { posterLogin: 'example-poster' }) }],
    ['with an accessor poster', { ...rule, ignorePendingStatus: accessor('posterLogin', { context: 'premerge' }) }],
    ['ignoring a must-pass check', { ...rule, ignorePendingStatus: { context: 'gate', posterLogin: 'example-poster' } }],
  ])('answers unknown, without throwing, for a bad rule: %s', async (_title, attestation) => {
    expect(await ciStateFor({ attestation })).toBe('unknown');
  });

  it('answers unknown when the rule itself is an accessor', async () => {
    const { runGh } = recordedGh({ checks: namedChecks([['gate', 'pass']]) });
    const adapter = new ForgeEvidenceAdapter({ owner: OWNER, repo: REPO, runGh });
    const request = accessor('attestation', { candidateHeadSha: HEAD }) as { candidateHeadSha: string };
    expect((await adapter.readForgeCheckStatus(request)).ciState).toBe('unknown');
  });
});

describe('ForgeEvidenceAdapter attestation app rule', () => {
  const APP = 'github-actions';
  const NAMED = { context: 'gate', appSlug: APP };
  const COMMIT_PATH = `repos/${OWNER}/${REPO}/commits/${HEAD}`;
  const PULLS_CALL = ['api', `${COMMIT_PATH}/pulls`];
  const CHECKS_CALL = ['pr', 'checks', String(PR_NUMBER), '-R', `${OWNER}/${REPO}`, '--json', 'name,bucket'];
  const THREADS_CALL = [
    'api', 'graphql', '-f', `query=${UNRESOLVED_THREADS_QUERY}`,
    '-F', `owner=${OWNER}`, '-F', `repo=${REPO}`, '-F', `number=${PR_NUMBER}`,
  ];
  /** Every gh call of a read whose rule names no app. */
  const BASE_CALLS = [PULLS_CALL, CHECKS_CALL, PULLS_CALL, THREADS_CALL];
  const runsCall = (name: string): readonly string[] => ['api', `${COMMIT_PATH}/check-runs?check_name=${name}&filter=latest&per_page=100`];
  const STATUSES_CALL = ['api', `${COMMIT_PATH}/statuses?per_page=100`];
  const NO_STATUSES = jsonAnswer([]);

  const read = async (script: GhScript, attestation: unknown): Promise<{ readonly ciState: string; readonly calls: readonly (readonly string[])[] }> => {
    const { runGh, calls } = recordedGh({ statuses: NO_STATUSES, ...script });
    const adapter = new ForgeEvidenceAdapter({ owner: OWNER, repo: REPO, runGh });
    const request = { candidateHeadSha: HEAD, attestation } as Parameters<ForgeEvidenceAdapter['readForgeCheckStatus']>[0];
    return { ciState: (await adapter.readForgeCheckStatus(request)).ciState, calls };
  };

  const byApp = (extra: Record<string, unknown> = {}): Record<string, unknown> => appCheckRun('gate', APP, extra);
  const running = (status: string): Record<string, unknown> => byApp({ status, conclusion: null });
  const ended = (conclusion: string): Record<string, unknown> => byApp({ conclusion });
  const without = (key: string): Record<string, unknown> => Object.fromEntries(Object.entries(byApp()).filter(([name]) => name !== key));
  const byOther = (extra: Record<string, unknown> = {}): Record<string, unknown> => appCheckRun('gate', 'other-app', extra);

  type Listed = readonly (readonly [string, string])[];
  const PASSED: Listed = [['gate', 'pass']];
  const PASSED_BESIDE_A_WAIT: Listed = [['gate', 'pass'], ['lint', 'pending']];

  // The answer by name alone settles these: the app proof is not read, and the app changes nothing.
  it.each<[string, Listed, string]>([
    ['absent', [['lint', 'pass']], 'unknown'],
    ['queued or in progress', [['gate', 'pending']], 'unknown'],
    ['failed', [['gate', 'fail']], 'fail'],
    ['neutral or skipped', [['gate', 'skipping']], 'unknown'],
    ['cancelled', [['gate', 'cancel']], 'fail'],
    ['listed twice, once still running', [['gate', 'pass'], ['gate', 'pending']], 'unknown'],
    ['listed twice, once failed', [['gate', 'pass'], ['gate', 'fail']], 'fail'],
    ['passed beside another failed check', [['gate', 'pass'], ['lint', 'fail']], 'fail'],
  ])('a check listed as %s answers the same with and without an app, with no further call', async (_title, listed, expected) => {
    for (const rule of [{ mustPass: ['gate'] }, { mustPass: ['gate'], mustPassApps: [NAMED] }]) {
      const result = await read({ checks: namedChecks(listed), checkRuns: () => checkRunsAnswer([byApp()]) }, rule);
      expect(result).toEqual({ ciState: expected, calls: BASE_CALLS });
    }
  });

  // Listed as passed: [case, check-runs answer, answer with the app beside ended checks, the same beside a running check].
  it.each<[string, GhCommandResult, string, string]>([
    ['one success', checkRunsAnswer([byApp()]), 'pass', 'pending'],
    ['two successes', checkRunsAnswer([byApp(), byApp()]), 'pass', 'pending'],
    ['a full page of successes', checkRunsAnswer(Array.from({ length: 100 }, () => byApp())), 'pass', 'pending'],
    ...['queued', 'in_progress', 'waiting', 'pending', 'requested'].map(
      (status): [string, GhCommandResult, string, string] => [`a run that is ${status}`, checkRunsAnswer([running(status)]), 'pending', 'pending'],
    ),
    ['a success and a queued run', checkRunsAnswer([byApp(), running('queued')]), 'pending', 'pending'],
    ...['failure', 'neutral', 'skipped', 'cancelled', 'timed_out', 'action_required', 'stale'].map(
      (conclusion): [string, GhCommandResult, string, string] => [`a run that ended as ${conclusion}`, checkRunsAnswer([ended(conclusion)]), 'unknown', 'unknown'],
    ),
    ['a success and a failure', checkRunsAnswer([byApp(), ended('failure')]), 'unknown', 'unknown'],
    ['a queued run and a failure', checkRunsAnswer([running('queued'), ended('failure')]), 'unknown', 'unknown'],
    ['no run', checkRunsAnswer([]), 'unknown', 'unknown'],
    ['a success of another app', checkRunsAnswer([byOther()]), 'unknown', 'unknown'],
    ['a queued run of another app', checkRunsAnswer([byOther({ status: 'queued', conclusion: null })]), 'unknown', 'unknown'],
    ['a success by each app', checkRunsAnswer([byApp(), byOther()]), 'unknown', 'unknown'],
    ['a queued run beside a success of another app', checkRunsAnswer([running('queued'), byOther()]), 'unknown', 'unknown'],
    ['a second page', checkRunsAnswer([byApp()], 101), 'unknown', 'unknown'],
    ['a queued run with a second page', checkRunsAnswer([running('queued')], 101), 'unknown', 'unknown'],
    ['a total_count that is a text', checkRunsAnswer([byApp()], '1'), 'unknown', 'unknown'],
    ['no total_count', jsonAnswer({ check_runs: [byApp()] }), 'unknown', 'unknown'],
    ['an array-like check_runs', jsonAnswer({ total_count: 1, check_runs: { length: 1, 0: byApp() } }), 'unknown', 'unknown'],
    ['a run that is null', checkRunsAnswer([null]), 'unknown', 'unknown'],
    ...['name', 'head_sha', 'app', 'status', 'conclusion'].map(
      (key): [string, GhCommandResult, string, string] => [`a run without ${key}`, checkRunsAnswer([without(key)]), 'unknown', 'unknown'],
    ),
    ['a queued run without conclusion', checkRunsAnswer([{ ...without('conclusion'), status: 'queued' }]), 'unknown', 'unknown'],
    ['a run with another name', checkRunsAnswer([byApp({ name: 'other' })]), 'unknown', 'unknown'],
    ['a run of another head', checkRunsAnswer([byApp({ head_sha: OTHER_HEAD })]), 'unknown', 'unknown'],
    ['a queued run of another head', checkRunsAnswer([byApp({ head_sha: OTHER_HEAD, status: 'queued', conclusion: null })]), 'unknown', 'unknown'],
    ['an app that is null', checkRunsAnswer([byApp({ app: null })]), 'unknown', 'unknown'],
    ['an app slug that is a number', checkRunsAnswer([byApp({ app: { slug: 5 } })]), 'unknown', 'unknown'],
    ['an app slug that is a reserved name', checkRunsAnswer([byApp({ app: { slug: 'constructor' } })]), 'unknown', 'unknown'],
    ['an unnamed status', checkRunsAnswer([running('paused')]), 'unknown', 'unknown'],
    ['a running status with a conclusion', checkRunsAnswer([byApp({ status: 'queued' })]), 'unknown', 'unknown'],
    ['unparsable text', { exitCode: 0, stdout: '{' }, 'unknown', 'unknown'],
    ['a refused call that still printed a proof', { ...checkRunsAnswer([byApp()]), exitCode: 1 }, 'unknown', 'unknown'],
    ['a proof over one MiB', { exitCode: 0, stdout: checkRunsAnswer([byApp()]).stdout + ' '.repeat(1024 * 1024) }, 'unknown', 'unknown'],
  ])('a check listed as passed whose app read holds %s', async (_title, checkRuns, expected, besideWait) => {
    const rule = { mustPass: ['gate'], mustPassApps: [NAMED] };
    for (const [listed, byName, withApp] of [[PASSED, 'pass', expected], [PASSED_BESIDE_A_WAIT, 'pending', besideWait]] as const) {
      const script = { checks: namedChecks(listed), checkRuns: () => checkRuns };
      expect(await read(script, { mustPass: ['gate'] })).toEqual({ ciState: byName, calls: BASE_CALLS });
      expect((await read(script, rule)).ciState).toBe(withApp);
    }
  });

  it.each<[string, GhCommandResult, string, string]>([
    ['no status', NO_STATUSES, 'pass', 'pending'],
    ['ninety-nine other statuses', jsonAnswer(Array.from({ length: 99 }, () => ({ context: 'other' }))), 'pass', 'pending'],
    ['a full page of other statuses', jsonAnswer(Array.from({ length: 100 }, () => ({ context: 'other' }))), 'unknown', 'unknown'],
    ['a status with the name', jsonAnswer([{ context: 'other' }, { context: 'gate', state: 'success' }]), 'unknown', 'unknown'],
    ['an array-like list', jsonAnswer({ length: 1, 0: { context: 'other' } }), 'unknown', 'unknown'],
    ...[{ context: 7 }, {}, null, 'gate', []].map(
      (entry): [string, GhCommandResult, string, string] => [`the entry ${JSON.stringify(entry)}`, jsonAnswer([entry]), 'unknown', 'unknown'],
    ),
    ['unparsable text', { exitCode: 0, stdout: '[' }, 'unknown', 'unknown'],
    ['a refused call that still printed a list', { exitCode: 1, stdout: '[]' }, 'unknown', 'unknown'],
  ])('the statuses read beside the app read holds %s', async (_title, statuses, whenPassed, whenRunning) => {
    const rule = { mustPass: ['gate'], mustPassApps: [NAMED] };
    for (const [run, expected] of [[byApp(), whenPassed], [running('queued'), whenRunning]] as const) {
      const result = await read({ checks: namedChecks(PASSED), checkRuns: () => checkRunsAnswer([run]), statuses }, rule);
      expect(result.ciState).toBe(expected);
    }
  });

  it('several named apps answer as the weakest of them, with one statuses read', async () => {
    const rule = { mustPass: ['gate', 'a b'], mustPassApps: [NAMED, { context: 'a b', appSlug: 'second-app' }] };
    const second = (extra: Record<string, unknown> = {}, slug = 'second-app'): Record<string, unknown> => appCheckRun('a b', slug, extra);
    for (const [first, last, expected] of [
      [byApp(), second(), 'pass'],
      [running('queued'), second(), 'pending'],
      [byApp(), second({ status: 'queued', conclusion: null }), 'pending'],
      [running('queued'), second({}, APP), 'unknown'],
    ] as const) {
      const result = await read(
        {
          checks: namedChecks([['gate', 'pass'], ['a b', 'pass']]),
          checkRuns: (path) => checkRunsAnswer([path.includes('check_name=gate&') ? first : last]),
        },
        rule,
      );
      expect(result.ciState).toBe(expected);
      const statusesCalls = expected === 'unknown' ? [] : [STATUSES_CALL];
      expect(result.calls).toEqual([PULLS_CALL, CHECKS_CALL, runsCall('gate'), runsCall('a%20b'), ...statusesCalls, PULLS_CALL, THREADS_CALL]);
    }
  });

  it('a required check by another app does not pass in the CI state read', async () => {
    const script = { checks: namedChecks(PASSED), checkRuns: () => checkRunsAnswer([byOther()]) };
    expect((await read(script, { mustPass: ['gate'], mustPassApps: [NAMED] })).ciState).toBe('unknown');
    expect((await read(script, { mustPass: ['gate'], mustPassApps: [{ ...NAMED, appSlug: 'other-app' }] })).ciState).toBe('pass');
  });

  it('a commit status with the name of a required check does not pass when an app is named', async () => {
    const script = { checks: namedChecks(PASSED), checkRuns: () => checkRunsAnswer([byApp()]) };
    const rule = { mustPass: ['gate'], mustPassApps: [NAMED] };
    expect((await read({ ...script, statuses: jsonAnswer([{ context: 'gate', state: 'success' }]) }, rule)).ciState).toBe('unknown');
    expect((await read({ ...script, statuses: jsonAnswer([{ context: 'other', state: 'success' }]) }, rule)).ciState).toBe('pass');
  });

  it('a rule without app names reads as before', async () => {
    for (const rule of [{ mustPass: ['gate'] }, { mustPass: ['gate'], mustPassApps: undefined }]) {
      expect(await read({ checks: namedChecks(PASSED) }, rule)).toEqual({ ciState: 'pass', calls: BASE_CALLS });
      expect(await read({ checks: namedChecks(PASSED_BESIDE_A_WAIT) }, rule)).toEqual({ ciState: 'pending', calls: BASE_CALLS });
    }
  });

  /** Reads a rule over a head that passes by name and by app, so only the rule can refuse it. */
  const readBadRule = (rule: unknown, name = 'gate', slug = APP): ReturnType<typeof read> =>
    read({ checks: namedChecks([[name, 'pass']]), checkRuns: () => checkRunsAnswer([appCheckRun(name, slug)]) }, rule);

  it('a malformed app name in the rule answers unknown', async () => {
    for (const appSlug of ['Gate', 'gate_', '-gate', 'a'.repeat(101), '', 5, null, { slug: APP }, 'constructor', 'prototype', '__proto__']) {
      const result = await readBadRule({ mustPass: ['gate'], mustPassApps: [{ context: 'gate', appSlug }] }, 'gate', String(appSlug));
      expect(result, JSON.stringify(appSlug)).toEqual({ ciState: 'unknown', calls: BASE_CALLS });
    }
  });

  it('a reserved check name in the app list answers unknown', async () => {
    for (const context of ['__proto__', 'constructor', 'prototype']) {
      expect((await readBadRule({ mustPass: [context] }, context)).ciState).toBe('pass');
      const result = await readBadRule({ mustPass: [context], mustPassApps: [{ context, appSlug: APP }] }, context);
      expect(result, context).toEqual({ ciState: 'unknown', calls: BASE_CALLS });
    }
  });

  const accessor = (target: object, key: string): object =>
    Object.defineProperty(target, key, {
      enumerable: true,
      get() {
        throw new Error('the getter must never run');
      },
    });
  const trapped = (target: object): object =>
    new Proxy(target, {
      get() {
        throw new Error('the trap must never run');
      },
      getOwnPropertyDescriptor() {
        throw new Error('the trap must never run');
      },
    });

  it.each<[string, unknown]>([
    ['null', null],
    ['a text', 'gate'],
    ['an empty list', []],
    ['an array-like object', { length: 1, 0: NAMED }],
    ['a proxy', trapped([NAMED])],
    ['seventeen entries', Array.from({ length: 17 }, () => NAMED)],
    ['a hole', Array.from<unknown>({ length: 1 })],
    ['an entry that is a text', ['gate']],
    ['an entry that is a list', [[NAMED]]],
    ['an entry that is a proxy', [trapped({ ...NAMED })]],
    ['an entry behind an accessor', accessor([NAMED], '0')],
    ['an accessor context', [accessor({ ...NAMED }, 'context')]],
    ['an accessor app slug', [accessor({ ...NAMED }, 'appSlug')]],
    ['an entry without context', [{ appSlug: APP }]],
    ['an entry without app slug', [{ context: 'gate' }]],
    ['a name outside mustPass', [NAMED, { context: 'other', appSlug: APP }]],
    ['a name that stands twice', [NAMED, NAMED]],
  ])('answers unknown, without throwing, for a bad app list: %s', async (_title, mustPassApps) => {
    expect(await readBadRule({ mustPass: ['gate'], mustPassApps })).toEqual({ ciState: 'unknown', calls: BASE_CALLS });
  });

  it('answers unknown, without running it, when the app list itself is an accessor', async () => {
    expect(await readBadRule(accessor({ mustPass: ['gate'] }, 'mustPassApps'))).toEqual({ ciState: 'unknown', calls: BASE_CALLS });
  });

  it('answers unknown when the check runs of a named app cannot be read', async () => {
    for (const answer of [{ exitCode: 1, stdout: '' }, new Error('boom')]) {
      const result = await read({ checks: namedChecks(PASSED), checkRuns: () => answer }, { mustPass: ['gate'], mustPassApps: [NAMED] });
      expect(result.ciState).toBe('unknown');
      expect(result.calls).toContainEqual(runsCall('gate'));
    }
  });

  it('extra keys in the check runs answer change neither a proof nor a refusal', async () => {
    const extra = { id: 9, slug: APP, app_slug: APP };
    for (const [slug, expected] of [[APP, 'pass'], ['other-app', 'unknown']] as const) {
      const run = { ...appCheckRun('gate', slug), ...extra, app: { slug, name: APP, owner: { slug: APP } } };
      const result = await read(
        { checks: namedChecks(PASSED), checkRuns: () => jsonAnswer({ total_count: 1, check_runs: [run], ...extra }) },
        { mustPass: ['gate'], mustPassApps: [NAMED] },
      );
      expect(result.ciState, slug).toBe(expected);
      expect(result.calls).toContainEqual(runsCall('gate'));
    }
  });

  it('a static pass proves no app, while a static wait or failure stays as it is', async () => {
    for (const [ciState, expected] of [['pass', 'unknown'], ['pending', 'pending'], ['fail', 'fail']] as const) {
      const status = { candidateHeadSha: HEAD, ciState, unresolvedThreadCount: 0, observedHeadSha: HEAD };
      const adapter = new ForgeEvidenceAdapter({ statuses: { [HEAD]: status } });
      const answer = await adapter.readForgeCheckStatus({ candidateHeadSha: HEAD, attestation: { mustPass: ['gate'], mustPassApps: [NAMED] } });
      expect(answer.ciState).toBe(expected);
    }
  });
});
