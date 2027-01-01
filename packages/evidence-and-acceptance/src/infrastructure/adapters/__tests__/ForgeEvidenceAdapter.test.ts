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

/** The check-runs answer of the forge for one `check_name` read. */
function checkRunsAnswer(
  runs: readonly Record<string, unknown>[],
  totalCount: unknown = undefined,
): GhCommandResult {
  const payload: Record<string, unknown> = {
    total_count: totalCount === undefined ? runs.length : totalCount,
    check_runs: runs,
  };
  return { exitCode: 0, stdout: JSON.stringify(payload) };
}

/** One completed successful check run of one app, as the check-runs answer holds it. */
function appCheckRun(name: string, slug: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, head_sha: HEAD, app: { slug }, status: 'completed', conclusion: 'success', ...extra };
}

function statusesAnswer(entries: readonly Record<string, unknown>[]): GhCommandResult {
  return { exitCode: 0, stdout: JSON.stringify(entries) };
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
  const APP_SLUG = 'github-actions';
  const APP_ENTRY = { context: 'gate', appSlug: APP_SLUG };
  /** The four gh calls of today for this request, before the app proof adds any. */
  const BASE_CALLS = [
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
  ];
  const CHECK_RUNS_CALL = ['api', `repos/${OWNER}/${REPO}/commits/${HEAD}/check-runs?check_name=gate&filter=latest&per_page=100`];
  const STATUSES_CALL = ['api', `repos/${OWNER}/${REPO}/commits/${HEAD}/statuses?per_page=100`];

  const read = async (
    script: GhScript,
    request: object,
  ): Promise<{ readonly ciState: string; readonly calls: readonly (readonly string[])[] }> => {
    const { runGh, calls } = recordedGh(script);
    const adapter = new ForgeEvidenceAdapter({ owner: OWNER, repo: REPO, runGh });
    const status = await adapter.readForgeCheckStatus({
      candidateHeadSha: HEAD,
      ...request,
    } as Parameters<ForgeEvidenceAdapter['readForgeCheckStatus']>[0]);
    return { ciState: status.ciState, calls };
  };

  it('a rule without app names reads as before', async () => {
    const result = await read({ checks: namedChecks([['gate', 'pass']]) }, { attestation: { mustPass: ['gate'] } });
    expect(result.ciState).toBe('pass');
    expect(result.calls).toEqual(BASE_CALLS);
    const withAbsentField = await read(
      { checks: namedChecks([['gate', 'pass']]) },
      { attestation: { mustPass: ['gate'], mustPassApps: undefined } },
    );
    expect(withAbsentField.ciState).toBe('pass');
    expect(withAbsentField.calls).toEqual(BASE_CALLS);
  });

  it('an empty app list names no app and reads as before', async () => {
    const result = await read(
      { checks: namedChecks([['gate', 'pass']]) },
      { attestation: { mustPass: ['gate'], mustPassApps: [] } },
    );
    expect(result.ciState).toBe('pass');
    expect(result.calls).toEqual(BASE_CALLS);
  });

  it('a required check by another app does not pass in the CI state read', async () => {
    const byAnotherApp = await read(
      {
        checks: namedChecks([['gate', 'pass']]),
        checkRuns: () => checkRunsAnswer([appCheckRun('gate', 'other-app')]),
        statuses: statusesAnswer([]),
      },
      { attestation: { mustPass: ['gate'], mustPassApps: [APP_ENTRY] } },
    );
    expect(byAnotherApp.ciState).toBe('unknown');
    const missingCheck = await read(
      {
        checks: namedChecks([['gate', 'pass']]),
        checkRuns: () => checkRunsAnswer([]),
        statuses: statusesAnswer([]),
      },
      { attestation: { mustPass: ['gate'], mustPassApps: [APP_ENTRY] } },
    );
    expect(missingCheck.ciState).toBe('unknown');
  });

  it('a commit status with the name of a required check does not pass when an app is named', async () => {
    const withStatus = await read(
      {
        checks: namedChecks([['gate', 'pass']]),
        checkRuns: () => checkRunsAnswer([appCheckRun('gate', APP_SLUG)]),
        statuses: statusesAnswer([{ context: 'gate', state: 'success', creator: { login: 'example-poster' } }]),
      },
      { attestation: { mustPass: ['gate'], mustPassApps: [APP_ENTRY] } },
    );
    expect(withStatus.ciState).toBe('unknown');
  });

  it('a required check by the named app passes when no commit status carries the name, in the recorded call order', async () => {
    const result = await read(
      {
        checks: namedChecks([['gate', 'pass']]),
        checkRuns: () => checkRunsAnswer([appCheckRun('gate', APP_SLUG)]),
        statuses: statusesAnswer([]),
      },
      { attestation: { mustPass: ['gate'], mustPassApps: [APP_ENTRY] } },
    );
    expect(result.ciState).toBe('pass');
    expect(result.calls).toEqual([...BASE_CALLS.slice(0, 2), CHECK_RUNS_CALL, STATUSES_CALL, ...BASE_CALLS.slice(2)]);
  });

  it('a malformed app name in the rule answers unknown', async () => {
    for (const badSlug of ['Gate', 'gate_', '-gate', 'a'.repeat(101), '', 5, null, { slug: APP_SLUG }]) {
      const result = await read(
        { checks: namedChecks([['gate', 'pass']]) },
        { attestation: { mustPass: ['gate'], mustPassApps: [{ context: 'gate', appSlug: badSlug }] } },
      );
      expect(result.ciState, JSON.stringify(badSlug)).toBe('unknown');
      expect(result.calls, JSON.stringify(badSlug)).toEqual(BASE_CALLS);
    }
  });

  const accessor = (key: string, rest: object = {}): object =>
    Object.defineProperty({ ...rest }, key, {
      enumerable: true,
      get() {
        throw new Error('the getter must never run');
      },
    });
  const namedApps = (entries: readonly (readonly [string, string])[]): readonly Record<string, unknown>[] =>
    entries.map(([context, appSlug]) => ({ context, appSlug }));

  it.each([
    ['not an array', 'gate'],
    ['an array-like object', { length: 1, 0: APP_ENTRY }],
    ['a proxy', new Proxy([APP_ENTRY], {})],
    ['seventeen entries', Array.from({ length: 17 }, () => APP_ENTRY)],
    ['an entry that is no plain object', ['gate']],
    ['an accessor entry', [accessor('context', { appSlug: APP_SLUG })]],
    ['an accessor context', [accessor('context', { ...APP_ENTRY, context: undefined })]],
    ['an accessor app slug', [accessor('appSlug', { ...APP_ENTRY, appSlug: undefined })]],
    ['a name outside mustPass', namedApps([['other', APP_SLUG]])],
    ['a name that stands twice', namedApps([['gate', APP_SLUG], ['gate', APP_SLUG]])],
    ['an accessor field on the rule', accessor('mustPassApps', { mustPass: ['gate'] })],
  ])('answers unknown, without throwing, for a bad app list: %s', async (_title, mustPassApps) => {
    const result = await read(
      { checks: namedChecks([['gate', 'pass']]) },
      { attestation: { mustPass: ['gate'], mustPassApps } },
    );
    expect(result.ciState).toBe('unknown');
    expect(result.calls).toEqual(BASE_CALLS);
  });

  it('answers unknown when the check runs of a named app cannot be read', async () => {
    const refused = await read(
      {
        checks: namedChecks([['gate', 'pass']]),
        checkRuns: () => ({ exitCode: 1, stdout: '' }),
      },
      { attestation: { mustPass: ['gate'], mustPassApps: [APP_ENTRY] } },
    );
    expect(refused.ciState).toBe('unknown');
    const rejecting = await read(
      {
        checks: namedChecks([['gate', 'pass']]),
        checkRuns: () => new Error('boom'),
      },
      { attestation: { mustPass: ['gate'], mustPassApps: [APP_ENTRY] } },
    );
    expect(rejecting.ciState).toBe('unknown');
  });

  it('an oversized check runs answer is refused before it is parsed', async () => {
    const result = await read(
      {
        checks: namedChecks([['gate', 'pass']]),
        checkRuns: () => ({ exitCode: 0, stdout: '['.repeat(1024 * 1024 + 1) }),
      },
      { attestation: { mustPass: ['gate'], mustPassApps: [APP_ENTRY] } },
    );
    expect(result.ciState).toBe('unknown');
  });

  it.each([
    ['unparsable text', { exitCode: 0, stdout: '{' }],
    ['a total_count that is a text', checkRunsAnswer([appCheckRun('gate', APP_SLUG)], '1')],
    ['a truncated answer', checkRunsAnswer([appCheckRun('gate', APP_SLUG)], 2)],
    ['an empty answer', checkRunsAnswer([])],
    ['an array-like check_runs', { exitCode: 0, stdout: JSON.stringify({ total_count: 1, check_runs: { length: 1, 0: appCheckRun('gate', APP_SLUG) } }) }],
    ['a run without app', { exitCode: 0, stdout: JSON.stringify({ total_count: 1, check_runs: [{ name: 'gate', head_sha: HEAD, status: 'completed', conclusion: 'success' }] }) }],
    ['a run without head sha', { exitCode: 0, stdout: JSON.stringify({ total_count: 1, check_runs: [{ name: 'gate', app: { slug: APP_SLUG }, status: 'completed', conclusion: 'success' }] }) }],
    ['a run without status', { exitCode: 0, stdout: JSON.stringify({ total_count: 1, check_runs: [{ name: 'gate', head_sha: HEAD, app: { slug: APP_SLUG }, conclusion: 'success' }] }) }],
    ['a run without conclusion', { exitCode: 0, stdout: JSON.stringify({ total_count: 1, check_runs: [{ name: 'gate', head_sha: HEAD, app: { slug: APP_SLUG }, status: 'completed' }] }) }],
    ['a run of another head', checkRunsAnswer([appCheckRun('gate', APP_SLUG, { head_sha: OTHER_HEAD })])],
    ['an app that is null', checkRunsAnswer([appCheckRun('gate', APP_SLUG, { app: null })])],
    ['a run that is not complete', checkRunsAnswer([appCheckRun('gate', APP_SLUG, { status: 'in_progress' })])],
    ['a run that did not succeed', checkRunsAnswer([appCheckRun('gate', APP_SLUG, { conclusion: 'failure' })])],
    ['a run with a reserved name', checkRunsAnswer([appCheckRun('__proto__', APP_SLUG)])],
  ])('the check runs answer of %s proves nothing and reads unknown', async (_title, checkRuns) => {
    const result = await read(
      {
        checks: namedChecks([['gate', 'pass']]),
        checkRuns: () => checkRuns as GhCommandResult,
        statuses: statusesAnswer([]),
      },
      { attestation: { mustPass: ['gate'], mustPassApps: [APP_ENTRY] } },
    );
    expect(result.ciState).toBe('unknown');
  });

  it.each([
    ['a list of one hundred statuses', Array.from({ length: 100 }, () => ({ context: 'other', state: 'success' }))],
    ['an array-like statuses answer', { length: 1, 0: { context: 'other', state: 'success' } }],
    ['a refused statuses answer', { exitCode: 1, stdout: '' }],
    ['unparsable statuses text', { exitCode: 0, stdout: '[' }],
  ])('the statuses answer of %s proves nothing and reads unknown', async (_title, statuses) => {
    const result = await read(
      {
        checks: namedChecks([['gate', 'pass']]),
        checkRuns: () => checkRunsAnswer([appCheckRun('gate', APP_SLUG)]),
        statuses: statuses as GhCommandResult,
      },
      { attestation: { mustPass: ['gate'], mustPassApps: [APP_ENTRY] } },
    );
    expect(result.ciState).toBe('unknown');
  });

  it('a malformed statuses entry yields unknown even with a successful app check', async () => {
    for (const entry of [{ context: 7 }, {}, null, 'gate', []]) {
      const result = await read(
        {
          checks: namedChecks([['gate', 'pass']]),
          checkRuns: () => checkRunsAnswer([appCheckRun('gate', APP_SLUG)]),
          statuses: { exitCode: 0, stdout: JSON.stringify([entry]) },
        },
        { attestation: { mustPass: ['gate'], mustPassApps: [APP_ENTRY] } },
      );
      expect(result.ciState, JSON.stringify(entry)).toBe('unknown');
    }
  });

  it('a configured passing static status cannot satisfy an app-named attestation', async () => {
    const adapter = new ForgeEvidenceAdapter({
      statuses: {
        [HEAD]: {
          candidateHeadSha: HEAD,
          ciState: 'pass',
          unresolvedThreadCount: 0,
          observedHeadSha: HEAD,
        },
      },
    });
    const status = await adapter.readForgeCheckStatus({
      candidateHeadSha: HEAD,
      attestation: { mustPass: ['gate'], mustPassApps: [APP_ENTRY] },
    });
    expect(status.ciState).toBe('unknown');
    expect(status.unresolvedThreadCount).toBeNull();
    expect(status.observedHeadSha).toBeNull();
  });

  it('extra keys in the check runs answer change nothing', async () => {
    const run = { ...appCheckRun('gate', APP_SLUG), details_url: 'https://example.invalid', id: 9 };
    const payload = { total_count: 1, check_runs: [run], url: 'https://example.invalid/answer' };
    const result = await read(
      {
        checks: namedChecks([['gate', 'pass']]),
        checkRuns: () => ({ exitCode: 0, stdout: JSON.stringify(payload) }),
        statuses: statusesAnswer([]),
      },
      { attestation: { mustPass: ['gate'], mustPassApps: [APP_ENTRY] } },
    );
    expect(result.ciState).toBe('pass');
  });
});
