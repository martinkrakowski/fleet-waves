// GhForgeMergeReadAdapter: one read-only gh api graphql reader per page for
// the merge pass's facts — PR state and live head, merge state, required
// contexts by name with creator login, and fully paginated review threads.
/**
 * Covers the brief's acceptance fixtures: missing context ≠ green; skipped /
 * neutral required ≠ green; 150 threads across two pages; a later page that
 * errors makes threads unknown; network error → forge-error and shape-broken
 * JSON → unreadable (not forge-error); a call past the deadline is not
 * issued and a late call races to a deadline outcome; the premerge creator
 * verdict; head/merge-state mapping including a non-40-hex head; and the
 * cursor-argument behaviour when a required context appears only on page two.
 */

import { describe, expect, it } from 'vitest';

import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import {
  GhForgeMergeReadAdapter,
  parseMergeContextsPage,
  parseMergePrMeta,
  parseReviewThreadsPage,
  type GhForgeMergeReadAdapterOptions,
} from '../GhForgeMergeReadAdapter.adapter.js';

const VALID_SHA = '3dd5d90509461e3d2154b52da28671aeffa84130';
const NOW_ISO = '2026-11-01T12:00:00.000Z';

interface PageOverrides {
  state?: string;
  headRefOid?: string;
  mergeStateStatus?: string | null;
  baseRefName?: unknown;
  mergedAt?: unknown;
  mergeCommit?: unknown;
  contextsNodes?: unknown[];
  contextsHasNextPage?: boolean;
  contextsEndCursor?: string | null;
  threadsNodes?: unknown[];
  threadsHasNextPage?: boolean;
  threadsEndCursor?: string | null;
}

function page(overrides: PageOverrides = {}): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          state: overrides.state ?? 'OPEN',
          headRefOid: overrides.headRefOid ?? VALID_SHA,
          mergeStateStatus: 'mergeStateStatus' in overrides ? overrides.mergeStateStatus : 'CLEAN',
          baseRefName: 'baseRefName' in overrides ? overrides.baseRefName : 'main',
          mergedAt: 'mergedAt' in overrides ? overrides.mergedAt : null,
          mergeCommit: 'mergeCommit' in overrides ? overrides.mergeCommit : null,
          statusCheckRollup: {
            contexts: {
              pageInfo: {
                hasNextPage: overrides.contextsHasNextPage ?? false,
                endCursor: overrides.contextsEndCursor ?? null,
              },
              nodes: overrides.contextsNodes ?? [],
            },
          },
          reviewThreads: {
            pageInfo: {
              hasNextPage: overrides.threadsHasNextPage ?? false,
              endCursor: overrides.threadsEndCursor ?? null,
            },
            nodes: overrides.threadsNodes ?? [],
          },
        },
      },
    },
  });
}

function checkRun(
  name: string,
  conclusion: string,
  login: string | null = null,
  createdAt: unknown = null,
): Record<string, unknown> {
  return {
    __typename: 'CheckRun',
    name,
    status: 'COMPLETED',
    conclusion,
    completedAt: createdAt,
    creator: login === null ? null : { login },
  };
}

function statusContext(
  context: string,
  state: string,
  login: string | null = null,
  createdAt: unknown = null,
): Record<string, unknown> {
  return {
    __typename: 'StatusContext',
    context,
    state,
    createdAt,
    creator: login === null ? null : { login },
  };
}

const openThread = { isResolved: false };
const resolvedThread = { isResolved: true };

function makeRunGh(result: { exitCode: number; stdout: string; stderr: string }) {
  const calls: string[][] = [];
  const runGh = async (args: readonly string[]) => {
    calls.push([...args]);
    return result;
  };
  return { calls, runGh };
}

function makeAdapter(overrides: Partial<GhForgeMergeReadAdapterOptions> = {}) {
  const adapter = new GhForgeMergeReadAdapter({
    runGh: () => Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
    now: () => Date.parse(NOW_ISO),
    ...overrides,
  });
  return adapter;
}

const BASE_REQUEST = {
  repository: { owner: 'example-owner', repo: 'example-repo' },
  pullRequestNumber: 202,
  headSha: VALID_SHA,
  requiredContexts: ['gate', 'premerge'],
  nowIso: NOW_ISO,
  deadlineIso: '2026-11-01T12:01:00.000Z',
};

describe('GhForgeMergeReadAdapter.readForgeMerge', () => {
  it('calls gh api graphql with the allow-listed argv, query and typed number', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: page(), stderr: '' });
    await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(calls).toHaveLength(1);
    const argv = calls[0];
    expect(argv.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(argv).toContain('-f');
    expect(argv).toContain('-F');
    expect(argv).toContain('owner=example-owner');
    expect(argv).toContain('repo=example-repo');
    expect(argv).toContain('number=202');
    expect(argv).not.toContain('contextsAfter=');
    expect(argv).not.toContain('threadsAfter=');
    const queryArg = argv.find((arg) => arg.startsWith('query='));
    expect(queryArg).toBeDefined();
    expect(queryArg).toContain('baseRefName');
    expect(queryArg).toContain('$contextsAfter');
    expect(queryArg).toContain('$threadsAfter');
    expect(queryArg).toContain('statusCheckRollup');
    expect(queryArg).toContain('reviewThreads');
    // Schema pin: GitHub's CheckRun has no `createdAt` (selecting it makes the
    // whole query fail); it is read from `completedAt`. StatusContext keeps `createdAt`.
    const checkRunSelection = /\.\.\. on CheckRun \{([^}]*)\}/.exec(queryArg ?? '')?.[1] ?? '';
    const statusSelection = /\.\.\. on StatusContext \{([^}]*creator[^}]*\}[^}]*)\}/.exec(queryArg ?? '')?.[1] ?? '';
    expect(checkRunSelection).toContain('completedAt');
    expect(checkRunSelection).not.toMatch(/\bcreatedAt\b/);
    expect(checkRunSelection).not.toMatch(/\bstartedAt\b/);
    expect(statusSelection).toMatch(/\bcreatedAt\b/);
    expect(queryArg).toContain('creator { login }');
    expect(queryArg).not.toMatch(/\.\.\.\s*on\s*CheckRun\s*\{[^}]*creator/);
  });

  it('passes the raced per-call deadline to the gh runner, so the subprocess never outlives it', async () => {
    const seen: (number | undefined)[] = [];
    const runGh = async (_args: readonly string[], timeoutMs?: number) => {
      seen.push(timeoutMs);
      return { exitCode: 0, stdout: page(), stderr: '' };
    };
    await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);
    expect(seen).toHaveLength(1);
    expect(typeof seen[0]).toBe('number');
    expect(seen[0]).toBeGreaterThan(0);
  });

  it('records a required context absent from all pages as missing, not green', async () => {
    const { calls, runGh } = makeRunGh({
      exitCode: 0,
      stdout: page({ contextsNodes: [checkRun('gate', 'SUCCESS')] }),
      stderr: '',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'ok',
      prState: 'open',
      liveHeadSha: VALID_SHA,
      mergeState: 'clean',
      baseRef: 'main',
      mergedAtIso: null,
      mergeCommitOid: null,
      contexts: [
        { name: 'gate', state: 'SUCCESS', isGreen: true, creatorLogin: null, createdAtIso: null },
        { name: 'premerge', state: 'missing', isGreen: false, creatorLogin: null, createdAtIso: null },
      ],
      unresolvedThreads: 0,
    });
    expect(calls).toHaveLength(1);
  });

  it('reports a failure context as read and not green, distinct from missing', async () => {
    const { runGh } = makeRunGh({
      exitCode: 0,
      stdout: page({ contextsNodes: [checkRun('gate', 'FAILURE')] }),
      stderr: '',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      requiredContexts: ['gate'],
    });

    expect(result).toMatchObject({
      outcome: 'ok',
      contexts: [{ name: 'gate', state: 'FAILURE', isGreen: false }],
    });
  });

  it('treats SKIPPED and NEUTRAL required contexts as not green, reporting the state', async () => {
    const { runGh } = makeRunGh({
      exitCode: 0,
      stdout: page({
        contextsNodes: [checkRun('gate', 'SKIPPED'), statusContext('premerge', 'NEUTRAL')],
      }),
      stderr: '',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toMatchObject({
      outcome: 'ok',
      contexts: [
        { name: 'gate', state: 'SKIPPED', isGreen: false },
        { name: 'premerge', state: 'NEUTRAL', isGreen: false },
      ],
    });
  });

  it('reads 150 open threads across two pages, one call per page, passing the cursor', async () => {
    const page1 = page({
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      threadsNodes: Array.from({ length: 100 }, () => openThread),
      threadsHasNextPage: true,
      threadsEndCursor: 't1',
    });
    const page2 = page({
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      threadsNodes: Array.from({ length: 50 }, () => openThread),
    });
    const calls: string[][] = [];
    const responses = [page1, page2];
    const runGh = async (args: readonly string[]) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: responses.shift() ?? '', stderr: '' };
    };

    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      requiredContexts: ['gate'],
    });

    expect(result).toMatchObject({ outcome: 'ok', unresolvedThreads: 150 });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('-f');
    expect(calls[1]).toContain('threadsAfter=t1');
  });

  it('returns unknown threads, not a partial count, when a later threads page is malformed', async () => {
    const page1 = page({
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      threadsNodes: Array.from({ length: 100 }, () => openThread),
      threadsHasNextPage: true,
      threadsEndCursor: 't1',
    });
    const page2 = page({
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      threadsNodes: Array.from({ length: 50 }, () => openThread),
      threadsHasNextPage: true,
      threadsEndCursor: 't2',
    });
    const page3 = page({ contextsNodes: [checkRun('gate', 'SUCCESS')], threadsNodes: [null] });
    const responses = [page1, page2, page3];
    const runGh = async (_args: readonly string[]) => ({
      exitCode: 0,
      stdout: responses.shift() ?? '',
      stderr: '',
    });

    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      requiredContexts: ['gate'],
    });

    expect(result).toEqual(expect.objectContaining({ outcome: 'ok', unresolvedThreads: 'unknown' }));
  });

  it('classifies a rejected delegate as forge-error, never echoing the error', async () => {
    const adapter = makeAdapter({
      runGh: async () => {
        throw new Error('gh not found in fixed locations');
      },
    });
    const result = await adapter.readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'forge-error',
      reason: 'gh api graphql could not complete',
    });
  });

  it('classifies a non-zero exit with stderr as forge-error, never echoing stderr', async () => {
    const { runGh } = makeRunGh({
      exitCode: 1,
      stdout: '',
      stderr: 'HTTP 401: Bad credentials (https://api.github.com/graphql)',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'forge-error',
      reason: 'gh api graphql failed (exit 1)',
    });
  });

  it('classifies the pull-request resolve message as not-found, not forge-error', async () => {
    const { runGh } = makeRunGh({
      exitCode: 1,
      stdout: '',
      stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 999999. (repository.pullRequest)',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      pullRequestNumber: 999999,
    });

    expect(result).toEqual({ outcome: 'not-found' });
  });

  it('classifies parseable-but-shape-broken JSON as unreadable, not forge-error', async () => {
    const { runGh } = makeRunGh({
      exitCode: 0,
      stdout: '{"repository":{"pullRequest":{}}}',
      stderr: '',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'unreadable',
      reason: 'gh api graphql returned an unreadable answer',
    });
  });

  it('classifies a malformed present required context as unknown, not missing', async () => {
    const { runGh } = makeRunGh({
      exitCode: 0,
      stdout: page({ contextsNodes: [checkRun('gate', 'SUCCESS'), null] }),
      stderr: '',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'unknown',
      reason: 'a context node is malformed',
    });
  });

  it('returns budget-exhausted without issuing a call when under 2s remain', async () => {
    const calls: string[][] = [];
    const runGh = async (args: readonly string[]) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: page(), stderr: '' };
    };
    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      deadlineIso: '2026-11-01T12:00:01.000Z',
    });

    expect(result).toEqual({ outcome: 'budget-exhausted' });
    expect(calls).toEqual([]);
  });

  it('races a call that settles after the deadline to a deadline outcome, not an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const late = () =>
        new Promise<GhInvocationResult>((_resolve, reject) => {
          setTimeout(() => reject(new Error('late failure')), 40);
        });
      const adapter = makeAdapter({ runGh: late, timeoutMs: 10 });

      const result = await adapter.readForgeMerge(BASE_REQUEST);
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(result).toEqual({
        outcome: 'unavailable',
        code: 'forge-error',
        reason: 'gh api graphql timed out',
      });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('does not count a premerge SUCCESS by another login as green', async () => {
    const { runGh } = makeRunGh({
      exitCode: 0,
      stdout: page({ contextsNodes: [checkRun('premerge', 'SUCCESS', 'other-login')] }),
      stderr: '',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      posterLogin: 'poster',
    });

    expect(result).toMatchObject({
      outcome: 'ok',
      contexts: expect.arrayContaining([
        expect.objectContaining({ name: 'premerge', state: 'SUCCESS', isGreen: false, creatorLogin: 'other-login' }),
      ]),
    });
  });

  it('counts a premerge SUCCESS by the poster login as green', async () => {
    const { runGh } = makeRunGh({
      exitCode: 0,
      stdout: page({ contextsNodes: [checkRun('premerge', 'SUCCESS', 'poster')] }),
      stderr: '',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      posterLogin: 'poster',
    });

    expect(result).toMatchObject({
      outcome: 'ok',
      contexts: expect.arrayContaining([
        expect.objectContaining({ name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: 'poster' }),
      ]),
    });
  });

  it('echoes headRefOid as liveHeadSha', async () => {
    const { runGh } = makeRunGh({ exitCode: 0, stdout: page(), stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toMatchObject({ outcome: 'ok', liveHeadSha: VALID_SHA });
  });

  it.each([
    ['CLEAN', 'clean'],
    ['BEHIND', 'behind'],
    ['BLOCKED', 'blocked'],
    ['DIRTY', 'blocked'],
    ['UNSTABLE', 'blocked'],
    [null, 'unknown'],
  ])('maps mergeStateStatus %s to mergeState %s', async (status, expected) => {
    const { runGh } = makeRunGh({
      exitCode: 0,
      stdout: page({ mergeStateStatus: status as string | null }),
      stderr: '',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toMatchObject({ outcome: 'ok', mergeState: expected });
  });

  it('rejects a head oid that is not 40 hex as unknown', async () => {
    const { runGh } = makeRunGh({
      exitCode: 0,
      stdout: page({ headRefOid: 'a'.repeat(36) }),
      stderr: '',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'unknown',
      reason: 'the head oid is not 40 hex',
    });
  });

  it('reads a required context that appears only on the second page, passing the cursor', async () => {
    const page1 = page({
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      contextsHasNextPage: true,
      contextsEndCursor: 'c1',
    });
    const page2 = page({
      contextsNodes: [checkRun('premerge', 'SUCCESS', 'poster')],
    });
    const calls: string[][] = [];
    const responses = [page1, page2];
    const runGh = async (args: readonly string[]) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: responses.shift() ?? '', stderr: '' };
    };

    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      posterLogin: 'poster',
    });

    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('-f');
    expect(calls[1]).toContain('contextsAfter=c1');
    expect(result).toMatchObject({
      outcome: 'ok',
      contexts: [
        { name: 'gate', state: 'SUCCESS', isGreen: true },
        { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: 'poster' },
      ],
    });
  });

  it('returns unavailable, not a partial set, when a later contexts page is unreadable', async () => {
    const page1 = page({
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      contextsHasNextPage: true,
      contextsEndCursor: 'c1',
    });
    const broken = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            state: 'OPEN',
            headRefOid: VALID_SHA,
            mergeStateStatus: 'CLEAN',
            baseRefName: 'main',
            statusCheckRollup: {
              contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: 'not-an-array' },
            },
            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    });
    const responses = [page1, broken];
    const runGh = async (_args: readonly string[]) => ({
      exitCode: 0,
      stdout: responses.shift() ?? '',
      stderr: '',
    });

    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'unreadable',
      reason: 'gh api graphql returned an unreadable contexts page',
    });
  });

  it('is unavailable without a runGh delegate, never running gh', async () => {
    const adapter = new GhForgeMergeReadAdapter();
    const result = await adapter.readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'forge-error',
      reason: 'merge read is not configured',
    });
  });

  it('is unavailable for an invalid repository or pull request number, never running gh', async () => {
    const calls: string[][] = [];
    const runGh = async (args: readonly string[]) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: page(), stderr: '' };
    };
    const adapter = makeAdapter({ runGh });

    const badRepo = await adapter.readForgeMerge({
      ...BASE_REQUEST,
      repository: { owner: 'bad owner', repo: 'x' },
    });
    const badNumber = await adapter.readForgeMerge({ ...BASE_REQUEST, pullRequestNumber: 0 });

    expect(badRepo).toEqual({
      outcome: 'unavailable',
      code: 'forge-error',
      reason: 'forge repository is not configured or not valid',
    });
    expect(badNumber).toEqual({
      outcome: 'unavailable',
      code: 'forge-error',
      reason: 'pull request number is not valid',
    });
    expect(calls).toEqual([]);
  });

  it('fails with unreadable when a top-level errors array is present even with data', async () => {
    const payloadWithErrors = JSON.stringify({
      errors: [{ message: 'Field error' }],
      data: {
        repository: {
          pullRequest: {
            state: 'OPEN',
            headRefOid: VALID_SHA,
            mergeStateStatus: 'CLEAN',
            statusCheckRollup: null,
            reviewThreads: null,
          },
        },
      },
    });
    const { runGh } = makeRunGh({ exitCode: 0, stdout: payloadWithErrors, stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'unreadable',
      reason: 'gh api graphql returned an unreadable answer',
    });
  });

  it('does not select creator in the CheckRun fragment', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: page(), stderr: '' });
    await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    const argv = calls[0];
    const queryArg = argv.find((arg) => arg.startsWith('query='));
    expect(queryArg).toBeDefined();
    expect(queryArg).not.toMatch(/\.\.\.\s*on\s*CheckRun\s*\{[^}]*creator/);
  });

  it('does not re-accumulate threads when contexts span more pages than threads', async () => {
    const page1 = page({
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      contextsHasNextPage: true,
      contextsEndCursor: 'c1',
      threadsNodes: [openThread, openThread, openThread],
      threadsHasNextPage: false,
      threadsEndCursor: null,
    });
    const page2 = page({
      contextsNodes: [statusContext('premerge', 'SUCCESS', 'poster')],
      contextsHasNextPage: false,
      contextsEndCursor: null,
      threadsNodes: [openThread, openThread, openThread],
      threadsHasNextPage: false,
      threadsEndCursor: null,
    });
    const calls: string[][] = [];
    const responses = [page1, page2];
    const runGh = async (args: readonly string[]) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: responses.shift() ?? '', stderr: '' };
    };

    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      posterLogin: 'poster',
    });

    expect(calls).toHaveLength(2);
    expect(result).toMatchObject({
      outcome: 'ok',
      unresolvedThreads: 3,
      contexts: [
        { name: 'gate', state: 'SUCCESS', isGreen: true },
        { name: 'premerge', state: 'SUCCESS', isGreen: true, creatorLogin: 'poster' },
      ],
    });
  });

  it('fails as unknown when hasNextPage is true but endCursor is null', async () => {
    const malformedPage = page({
      contextsHasNextPage: true,
      contextsEndCursor: null,
    });
    const { runGh } = makeRunGh({ exitCode: 0, stdout: malformedPage, stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'unknown',
      reason: 'pageInfo hasNextPage is true but endCursor is null',
    });
  });

  it('fails as unknown when headRefOid changes between pages', async () => {
    const OTHER_SHA = '1111111111111111111111111111111111111111';
    const page1 = page({
      headRefOid: VALID_SHA,
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      contextsHasNextPage: true,
      contextsEndCursor: 'c1',
    });
    const page2 = page({
      headRefOid: OTHER_SHA,
      contextsNodes: [statusContext('premerge', 'SUCCESS', 'poster')],
      contextsHasNextPage: false,
    });
    const responses = [page1, page2];
    const runGh = async () => ({
      exitCode: 0,
      stdout: responses.shift() ?? '',
      stderr: '',
    });

    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'unknown',
      reason: 'the head oid changed between pages',
    });
  });

  it('fails as unknown when a finished threads connection changes in a replay (150-thread shape)', async () => {
    const responses = [
      page({
        contextsNodes: [checkRun('gate', 'SUCCESS')],
        contextsHasNextPage: true,
        contextsEndCursor: 'c1',
        threadsNodes: Array.from({ length: 150 }, () => resolvedThread),
      }),
      page({
        contextsNodes: [checkRun('other', 'SUCCESS')],
        threadsNodes: [...Array.from({ length: 149 }, () => resolvedThread), openThread],
      }),
    ];
    const runGh = async () => ({ exitCode: 0, stdout: responses.shift() ?? '', stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge({ ...BASE_REQUEST, requiredContexts: ['gate'] });
    expect(result).toMatchObject({ outcome: 'unavailable', code: 'unknown' });
  });

  it('does not let a later SUCCESS hide a failure of the same context name', async () => {
    const stdout = page({ contextsNodes: [checkRun('gate', 'FAILURE'), checkRun('gate', 'SUCCESS')] });
    const { runGh } = makeRunGh({ exitCode: 0, stdout, stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge({ ...BASE_REQUEST, requiredContexts: ['gate'] });
    expect(result).toMatchObject({ outcome: 'ok', contexts: [{ name: 'gate', state: 'FAILURE', isGreen: false }] });
  });

  it('does not count premerge as green when two creators report it', async () => {
    const stdout = page({
      contextsNodes: [statusContext('premerge', 'SUCCESS', 'other'), statusContext('premerge', 'SUCCESS', 'poster')],
    });
    const { runGh } = makeRunGh({ exitCode: 0, stdout, stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      requiredContexts: ['premerge'],
      posterLogin: 'poster',
    });
    expect(result).toMatchObject({ outcome: 'ok', contexts: [{ name: 'premerge', isGreen: false }] });
  });

  it('keeps the LATEST createdAt when one creator reports a context SUCCESS twice, in either order', async () => {
    const early = '2026-11-01T10:00:00.000Z';
    const late = '2026-11-01T12:00:00.000Z';
    for (const nodes of [
      [checkRun('gate', 'SUCCESS', 'runner', early), checkRun('gate', 'SUCCESS', 'runner', late)],
      [checkRun('gate', 'SUCCESS', 'runner', late), checkRun('gate', 'SUCCESS', 'runner', early)],
    ]) {
      const { runGh } = makeRunGh({ exitCode: 0, stdout: page({ contextsNodes: nodes }), stderr: '' });
      const result = await makeAdapter({ runGh }).readForgeMerge({ ...BASE_REQUEST, requiredContexts: ['gate'] });
      expect(result).toMatchObject({ outcome: 'ok', contexts: [{ name: 'gate', isGreen: true, createdAtIso: late }] });
    }
  });

  it('reports a null createdAt when either duplicate SUCCESS lacks a parseable createdAt', async () => {
    const at = '2026-11-01T10:00:00.000Z';
    for (const nodes of [
      [checkRun('gate', 'SUCCESS', 'runner', at), checkRun('gate', 'SUCCESS', 'runner', null)],
      [checkRun('gate', 'SUCCESS', 'runner', null), checkRun('gate', 'SUCCESS', 'runner', at)],
      [checkRun('gate', 'SUCCESS', 'runner', at), checkRun('gate', 'SUCCESS', 'runner', 'not-a-time')],
    ]) {
      const { runGh } = makeRunGh({ exitCode: 0, stdout: page({ contextsNodes: nodes }), stderr: '' });
      const result = await makeAdapter({ runGh }).readForgeMerge({ ...BASE_REQUEST, requiredContexts: ['gate'] });
      expect(result).toMatchObject({ outcome: 'ok', contexts: [{ name: 'gate', createdAtIso: null }] });
    }
  });

  it('keeps the LATEST createdAt and drops the creator when two creators report a context SUCCESS', async () => {
    const early = '2026-11-01T10:00:00.000Z';
    const late = '2026-11-01T12:00:00.000Z';
    const stdout = page({
      contextsNodes: [statusContext('gate', 'SUCCESS', 'a', early), statusContext('gate', 'SUCCESS', 'b', late)],
    });
    const { runGh } = makeRunGh({ exitCode: 0, stdout, stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge({ ...BASE_REQUEST, requiredContexts: ['gate'] });
    expect(result).toMatchObject({
      outcome: 'ok',
      contexts: [{ name: 'gate', creatorLogin: null, createdAtIso: late }],
    });
  });

  it('fails as unknown when a finished contexts connection changes in a replay', async () => {
    const responses = [
      page({
        contextsNodes: [checkRun('gate', 'SUCCESS')],
        threadsNodes: Array.from({ length: 100 }, () => openThread),
        threadsHasNextPage: true,
        threadsEndCursor: 't1',
      }),
      page({
        contextsNodes: [checkRun('gate', 'FAILURE')],
        threadsNodes: Array.from({ length: 50 }, () => openThread),
      }),
    ];
    const runGh = async () => ({ exitCode: 0, stdout: responses.shift() ?? '', stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge({ ...BASE_REQUEST, requiredContexts: ['gate'] });
    expect(result).toMatchObject({ outcome: 'unavailable', code: 'unknown' });
  });

  it('does not count a premerge SUCCESS with absent creator as green', async () => {
    const { runGh } = makeRunGh({
      exitCode: 0,
      stdout: page({ contextsNodes: [statusContext('premerge', 'SUCCESS', null)] }),
      stderr: '',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      posterLogin: 'poster',
    });

    expect(result).toMatchObject({
      outcome: 'ok',
      contexts: expect.arrayContaining([
        expect.objectContaining({ name: 'premerge', state: 'SUCCESS', isGreen: false, creatorLogin: null }),
      ]),
    });
  });

  it('treats null reviewThreads as unknown, not zero unresolved threads', async () => {
    const payloadWithNullThreads = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            state: 'OPEN',
            headRefOid: VALID_SHA,
            mergeStateStatus: 'CLEAN',
            baseRefName: 'main',
            statusCheckRollup: {
              contexts: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [checkRun('gate', 'SUCCESS')],
              },
            },
            reviewThreads: null,
          },
        },
      },
    });
    const { runGh } = makeRunGh({ exitCode: 0, stdout: payloadWithNullThreads, stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      requiredContexts: ['gate'],
    });

    expect(result).toMatchObject({
      outcome: 'ok',
      unresolvedThreads: 'unknown',
    });
  });

  it('updates prState and mergeState from a later page when the head oid matches', async () => {
    const page1 = page({
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      contextsHasNextPage: true,
      contextsEndCursor: 'c1',
      mergeStateStatus: 'CLEAN',
      state: 'OPEN',
    });
    const page2 = page({
      contextsNodes: [statusContext('premerge', 'SUCCESS', 'poster')],
      contextsHasNextPage: false,
      mergeStateStatus: 'BLOCKED',
      state: 'CLOSED',
    });
    const responses = [page1, page2];
    const runGh = async () => ({
      exitCode: 0,
      stdout: responses.shift() ?? '',
      stderr: '',
    });

    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      posterLogin: 'poster',
    });

    expect(result).toMatchObject({
      outcome: 'ok',
      prState: 'closed',
      mergeState: 'blocked',
    });
  });

  it('fails as unknown when hasNextPage is true but endCursor is an empty string', async () => {
    const malformedPage = page({
      contextsHasNextPage: true,
      contextsEndCursor: '',
    });
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: malformedPage, stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'unknown',
      reason: 'pageInfo hasNextPage is true but endCursor is null',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain('contextsAfter=');
  });

  it('returns budget-exhausted when the clock advances under 2s before a second page', async () => {
    const page1 = page({
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      contextsHasNextPage: true,
      contextsEndCursor: 'c1',
    });
    const page2 = page({
      contextsNodes: [statusContext('premerge', 'SUCCESS', 'poster')],
      contextsHasNextPage: false,
    });
    const calls: string[][] = [];
    const responses = [page1, page2];
    const runGh = async (args: readonly string[]) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: responses.shift() ?? '', stderr: '' };
    };

    const startMs = Date.parse(NOW_ISO);
    let currentMs = startMs;
    const advancingRunGh = async (args: readonly string[]) => {
      const res = await runGh(args);
      currentMs = startMs + 9_000;
      return res;
    };
    const adapter = makeAdapter({
      runGh: advancingRunGh,
      now: () => currentMs,
    });

    const result = await adapter.readForgeMerge({
      ...BASE_REQUEST,
      deadlineIso: new Date(startMs + 10_000).toISOString(),
      posterLogin: 'poster',
    });

    expect(result).toEqual({ outcome: 'budget-exhausted' });
    expect(calls).toHaveLength(1);
  });

  it.each(['main', 'chain/example', 'release/1.2_x', 'a'.repeat(255)])(
    'reports baseRefName %s as baseRef',
    async (value) => {
      const { runGh } = makeRunGh({ exitCode: 0, stdout: page({ baseRefName: value }), stderr: '' });
      const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);
      expect(result).toMatchObject({ outcome: 'ok', baseRef: value });
    },
  );

  it.each([
    ['missing', undefined],
    ['null', null],
    ['a number', 123],
    ['a boolean', true],
    ['an empty string', ''],
    ['a leading space', ' main'],
    ['a trailing newline', 'main\n'],
    ['an inner space', 'a b'],
    ['a leading dash', '-main'],
    ['a control character', 'ma\u0000in'],
    ['an array', ['main']],
    ['an object', { name: 'main' }],
    ['256 characters', 'a'.repeat(256)],
  ])('answers unreadable, with no baseRef, for baseRefName %s', async (_label, value) => {
    const { runGh } = makeRunGh({ exitCode: 0, stdout: page({ baseRefName: value }), stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);
    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'unreadable',
      reason: 'gh api graphql returned an unreadable answer',
    });
  });

  it('keeps the head oid answer when the base is also unreadable', async () => {
    const { runGh } = makeRunGh({
      exitCode: 0,
      stdout: page({ headRefOid: 'short', baseRefName: null }),
      stderr: '',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);
    expect(result).toEqual({ outcome: 'unavailable', code: 'unknown', reason: 'the head oid is not 40 hex' });
  });

  it('reports the base of the last page when it differs between pages', async () => {
    const page1 = page({
      baseRefName: 'main',
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      contextsHasNextPage: true,
      contextsEndCursor: 'c1',
    });
    const page2 = page({
      baseRefName: 'chain/example',
      contextsNodes: [statusContext('premerge', 'SUCCESS', 'poster')],
      contextsHasNextPage: false,
    });
    const responses = [page1, page2];
    const runGh = async () => ({
      exitCode: 0,
      stdout: responses.shift() ?? '',
      stderr: '',
    });

    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toMatchObject({ outcome: 'ok', baseRef: 'chain/example' });
  });

  it('refuses a read that needs more than the page cap', async () => {
    const calls: string[][] = [];
    const runGh = async (args: readonly string[]) => {
      calls.push([...args]);
      return {
        exitCode: 0,
        stdout: page({
          contextsNodes: [checkRun('gate', 'SUCCESS')],
          contextsHasNextPage: true,
          contextsEndCursor: `c${calls.length}`,
        }),
        stderr: '',
      };
    };
    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      requiredContexts: ['gate'],
    });

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'unknown',
      reason: 'the forge read exceeded the page cap',
    });
    expect(calls).toHaveLength(50);
    expect(calls[49]).toContain('contextsAfter=c49');
  });

  it('refuses a repeated or missing cursor', async () => {
    const repeatedContextsCalls: string[][] = [];
    const repeatedContextsPage = page({
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      contextsHasNextPage: true,
      contextsEndCursor: 'c1',
    });
    const repeatedContextsRunGh = async (args: readonly string[]) => {
      repeatedContextsCalls.push([...args]);
      return { exitCode: 0, stdout: repeatedContextsPage, stderr: '' };
    };
    const repeatedContextsResult = await makeAdapter({ runGh: repeatedContextsRunGh }).readForgeMerge({
      ...BASE_REQUEST,
      requiredContexts: ['gate'],
    });
    expect(repeatedContextsCalls).toHaveLength(2);
    expect(repeatedContextsCalls[1]).toContain('contextsAfter=c1');
    expect(repeatedContextsResult).toEqual({
      outcome: 'unavailable',
      code: 'unknown',
      reason: 'a connection cursor repeated',
    });

    const missingContextsCalls: string[][] = [];
    const missingContextsRunGh = async (args: readonly string[]) => {
      missingContextsCalls.push([...args]);
      return {
        exitCode: 0,
        stdout: page({ contextsHasNextPage: true, contextsEndCursor: null }),
        stderr: '',
      };
    };
    const missingContextsResult = await makeAdapter({ runGh: missingContextsRunGh }).readForgeMerge(BASE_REQUEST);
    expect(missingContextsResult).toEqual({
      outcome: 'unavailable',
      code: 'unknown',
      reason: 'pageInfo hasNextPage is true but endCursor is null',
    });
    expect(missingContextsCalls).toHaveLength(1);

    const repeatedThreadsCalls: string[][] = [];
    const repeatedThreadsPage = page({
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      threadsNodes: [openThread],
      threadsHasNextPage: true,
      threadsEndCursor: 't1',
    });
    const repeatedThreadsRunGh = async (args: readonly string[]) => {
      repeatedThreadsCalls.push([...args]);
      return { exitCode: 0, stdout: repeatedThreadsPage, stderr: '' };
    };
    const repeatedThreadsResult = await makeAdapter({ runGh: repeatedThreadsRunGh }).readForgeMerge({
      ...BASE_REQUEST,
      requiredContexts: ['gate'],
    });
    expect(repeatedThreadsCalls).toHaveLength(2);
    expect(repeatedThreadsCalls[1]).toContain('threadsAfter=t1');
    expect(repeatedThreadsResult).toEqual({
      outcome: 'unavailable',
      code: 'unknown',
      reason: 'a connection cursor repeated',
    });

    const missingThreadsCalls: string[][] = [];
    const missingThreadsRunGh = async (args: readonly string[]) => {
      missingThreadsCalls.push([...args]);
      return {
        exitCode: 0,
        stdout: page({
          contextsNodes: [checkRun('gate', 'SUCCESS')],
          threadsHasNextPage: true,
          threadsEndCursor: null,
        }),
        stderr: '',
      };
    };
    const missingThreadsResult = await makeAdapter({ runGh: missingThreadsRunGh }).readForgeMerge({
      ...BASE_REQUEST,
      requiredContexts: ['gate'],
    });
    expect(missingThreadsResult).toEqual({
      outcome: 'unavailable',
      code: 'unknown',
      reason: 'pageInfo hasNextPage is true but endCursor is null',
    });
    expect(missingThreadsCalls).toHaveLength(1);
  });

  it('still reads two connections of different lengths', async () => {
    const page1 = page({
      contextsNodes: [checkRun('gate', 'SUCCESS')],
      contextsHasNextPage: true,
      contextsEndCursor: 'c1',
      threadsNodes: Array.from({ length: 100 }, () => openThread),
      threadsHasNextPage: true,
      threadsEndCursor: 't1',
    });
    const page2 = page({
      contextsNodes: [statusContext('premerge', 'SUCCESS', 'poster')],
      contextsHasNextPage: true,
      contextsEndCursor: 'c2',
      threadsNodes: Array.from({ length: 50 }, () => openThread),
    });
    const page3 = page({
      contextsNodes: [statusContext('extra', 'SUCCESS')],
      threadsNodes: Array.from({ length: 100 }, () => openThread),
      threadsHasNextPage: true,
      threadsEndCursor: 't1',
    });
    const responses = [page1, page2, page3];
    const calls: string[][] = [];
    const runGh = async (args: readonly string[]) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: responses.shift() ?? '', stderr: '' };
    };

    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      requiredContexts: ['gate', 'premerge'],
      posterLogin: 'poster',
    });

    expect(calls).toHaveLength(3);
    expect(calls[1]).toContain('contextsAfter=c1');
    expect(calls[1]).toContain('threadsAfter=t1');
    expect(calls[2]).toContain('contextsAfter=c2');
    expect(calls[2]).not.toContain('threadsAfter=t1');
    expect(result).toMatchObject({
      outcome: 'ok',
      unresolvedThreads: 150,
      contexts: [
        { name: 'gate', state: 'SUCCESS', isGreen: true },
        { name: 'premerge', state: 'SUCCESS', isGreen: true },
      ],
    });
  });

  it('refuses output over the existing byte bound as the existing forge-error', async () => {
    const overBound = JSON.stringify({ data: { repository: { pullRequest: {} } } }) + ' '.repeat(1_048_576);
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: overBound, stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'forge-error',
      reason: 'gh api graphql output too large',
    });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['text that does not parse', 'not-json'],
    ['a missing field', JSON.stringify({ data: { repository: { pullRequest: { headRefOid: VALID_SHA } } } })],
    ['a null payload', 'null'],
    ['a wrong type', page({ state: 123 as unknown as string })],
  ])('refuses %s as the existing unreadable result', async (_label, stdout) => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout, stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'unreadable',
      reason: 'gh api graphql returned an unreadable answer',
    });
    expect(calls).toHaveLength(1);
  });

  it('refuses a null cursor on a page with a next page as unavailable unknown', async () => {
    const { calls, runGh } = makeRunGh({
      exitCode: 0,
      stdout: page({ contextsHasNextPage: true, contextsEndCursor: null }),
      stderr: '',
    });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'unknown',
      reason: 'pageInfo hasNextPage is true but endCursor is null',
    });
    expect(calls).toHaveLength(1);
  });

  it('ignores unknown keys as the existing reader does, keeping the read ok', async () => {
    const OTHER_SHA = '1111111111111111111111111111111111111111';
    const payload = JSON.stringify({
      extraTop: { ignored: true },
      data: {
        extraData: true,
        repository: {
          extraRepository: 'ignored',
          pullRequest: {
            extraPullRequest: [1, 2],
            state: 'CLOSED',
            headRefOid: OTHER_SHA,
            mergeStateStatus: 'BEHIND',
            baseRefName: 'release/1.2_x',
            mergedAt: null,
            mergeCommit: null,
            statusCheckRollup: {
              contexts: {
                pageInfo: { hasNextPage: false, endCursor: null, extraPageInfo: 1 },
                nodes: [checkRun('alpha', 'FAILURE', 'ci-bot')],
                extraContexts: true,
              },
            },
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null, extra: 1 },
              nodes: [openThread, openThread],
              extraThreads: true,
            },
          },
        },
      },
    });
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: payload, stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      requiredContexts: ['alpha'],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('owner=example-owner');
    expect(calls[0]).toContain('repo=example-repo');
    expect(calls[0]).toContain('number=202');
    expect(result).toEqual({
      outcome: 'ok',
      prState: 'closed',
      liveHeadSha: OTHER_SHA,
      mergeState: 'behind',
      baseRef: 'release/1.2_x',
      mergedAtIso: null,
      mergeCommitOid: null,
      contexts: [
        { name: 'alpha', state: 'FAILURE', isGreen: false, creatorLogin: 'ci-bot', createdAtIso: null },
      ],
      unresolvedThreads: 2,
    });
  });

  it('ignores reserved keys as unknown keys without polluting prototypes or refusing the read', async () => {
    const OTHER_SHA = '2222222222222222222222222222222222222222';
    const reserved =
      '"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"prototype":{"polluted":true},';
    const base = page({
      state: 'MERGED',
      headRefOid: OTHER_SHA,
      mergeStateStatus: 'DIRTY',
      baseRefName: 'feature/example',
      contextsNodes: [checkRun('build', 'FAILURE', 'builder')],
      threadsNodes: [openThread, openThread],
    });
    const payload = base
      .replace('{"data":', `{${reserved}"data":`)
      .replace('"pullRequest":{', `"pullRequest":{${reserved}`);
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: payload, stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      requiredContexts: ['build'],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('owner=example-owner');
    expect(result).toEqual({
      outcome: 'ok',
      prState: 'merged',
      liveHeadSha: OTHER_SHA,
      mergeState: 'blocked',
      baseRef: 'feature/example',
      mergedAtIso: null,
      mergeCommitOid: null,
      contexts: [
        { name: 'build', state: 'FAILURE', isGreen: false, creatorLogin: 'builder', createdAtIso: null },
      ],
      unresolvedThreads: 2,
    });
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('refuses an array-like object where contexts nodes is declared an array as unreadable', async () => {
    const payload = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            state: 'OPEN',
            headRefOid: VALID_SHA,
            mergeStateStatus: 'CLEAN',
            baseRefName: 'main',
            mergedAt: null,
            mergeCommit: null,
            statusCheckRollup: {
              contexts: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: { 0: checkRun('gate', 'SUCCESS'), length: 1 },
              },
            },
            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    });
    const { runGh } = makeRunGh({ exitCode: 0, stdout: payload, stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge(BASE_REQUEST);

    expect(result).toEqual({
      outcome: 'unavailable',
      code: 'unreadable',
      reason: 'gh api graphql returned an unreadable contexts page',
    });
  });

  it('treats an array-like object where threads nodes is declared an array as unknown thread count', async () => {
    const OTHER_SHA = '3333333333333333333333333333333333333333';
    const payload = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            state: 'CLOSED',
            headRefOid: OTHER_SHA,
            mergeStateStatus: 'BEHIND',
            baseRefName: 'release/2',
            mergedAt: null,
            mergeCommit: null,
            statusCheckRollup: {
              contexts: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [checkRun('unit', 'FAILURE', 'runner')],
              },
            },
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: { 0: openThread, length: 1 },
            },
          },
        },
      },
    });
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: payload, stderr: '' });
    const result = await makeAdapter({ runGh }).readForgeMerge({
      ...BASE_REQUEST,
      requiredContexts: ['unit', 'absent'],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('number=202');
    expect(result).toEqual({
      outcome: 'ok',
      prState: 'closed',
      liveHeadSha: OTHER_SHA,
      mergeState: 'behind',
      baseRef: 'release/2',
      mergedAtIso: null,
      mergeCommitOid: null,
      contexts: [
        { name: 'unit', state: 'FAILURE', isGreen: false, creatorLogin: 'runner', createdAtIso: null },
        { name: 'absent', state: 'missing', isGreen: false, creatorLogin: null, createdAtIso: null },
      ],
      unresolvedThreads: 'unknown',
    });
  });
});

describe('GhForgeMergeReadAdapter.isConfigured', () => {
  it('is true only with a runGh delegate', () => {
    expect(new GhForgeMergeReadAdapter().isConfigured()).toBe(false);
    expect(makeAdapter().isConfigured()).toBe(true);
  });
});

describe('pure GraphQL parsers', () => {
  it('parseMergeContextsPage normalizes CheckRun and StatusContext nodes', () => {
    const result = parseMergeContextsPage(
      page({
        contextsNodes: [checkRun('gate', 'SUCCESS', 'runner'), statusContext('premerge', 'PENDING')],
      }),
    );
    expect(result).toEqual({
      kind: 'page',
      nodes: [
        { name: 'gate', state: 'SUCCESS', creatorLogin: 'runner', createdAtIso: null },
        { name: 'premerge', state: 'PENDING', creatorLogin: null, createdAtIso: null },
      ],
      hasNextPage: false,
      endCursor: null,
    });
  });

  it('parseMergeContextsPage reports a malformed node as unknown', () => {
    const result = parseMergeContextsPage(page({ contextsNodes: [null] }));
    expect(result).toEqual({ kind: 'unknown', reason: 'a context node is malformed' });
  });

  it('parseReviewThreadsPage counts unresolved threads', () => {
    const result = parseReviewThreadsPage(
      page({ threadsNodes: [openThread, resolvedThread, openThread] }),
    );
    expect(result).toEqual({ kind: 'page', unresolved: 2, hasNextPage: false, endCursor: null });
  });

  it('parseMergePrMeta maps the PR state and head', () => {
    const result = parseMergePrMeta(page({ state: 'MERGED', mergeStateStatus: 'BLOCKED' }));
    expect(result).toEqual({
      kind: 'ok',
      prState: 'merged',
      liveHeadSha: VALID_SHA,
      mergeState: 'blocked',
      baseRef: 'main',
      mergedAtIso: null,
      mergeCommitOid: null,
    });
  });

  it('parseMergePrMeta rejects a head oid that is not 40 hex as unknown', () => {
    const result = parseMergePrMeta(page({ headRefOid: 'short' }));
    expect(result).toEqual({ kind: 'unknown', reason: 'the head oid is not 40 hex' });
  });

  it('parseMergePrMeta returns the base ref', () => {
    expect(parseMergePrMeta(page({ baseRefName: 'chain/example' }))).toEqual({
      kind: 'ok',
      prState: 'open',
      liveHeadSha: VALID_SHA,
      mergeState: 'clean',
      baseRef: 'chain/example',
      mergedAtIso: null,
      mergeCommitOid: null,
    });
  });

  // EV2: the merge-commit time and each node's own creation time are read
  // as zoned instants; a missing or unparsable value is null (the retro
  // check refuses an unobservable merge time).
  it('parseMergePrMeta reads mergedAt as a zoned instant and null when absent or unparsable', () => {
    const parsed = parseMergePrMeta(page({ mergedAt: '2026-11-01T11:00:00.000Z' }));
    expect(parsed).toMatchObject({ kind: 'ok', mergedAtIso: '2026-11-01T11:00:00.000Z' });
    const unparsable = parseMergePrMeta(page({ mergedAt: 'not-a-timestamp' }));
    expect(unparsable.kind === 'ok' ? unparsable.mergedAtIso : null).toBeNull();
  });

  // The external-merge reconciliation reads the merge-commit oid; a missing,
  // null or non-40-hex oid is null and never fails the whole read (the
  // caller leaves the entry untouched for the pass, fail closed).
  it('parseMergePrMeta reads a 40-hex mergeCommit oid', () => {
    const parsed = parseMergePrMeta(page({ state: 'MERGED', mergeCommit: { oid: VALID_SHA } }));
    expect(parsed).toMatchObject({ kind: 'ok', mergeCommitOid: VALID_SHA });
  });

  it('parseMergePrMeta returns a null mergeCommit oid when mergeCommit is absent or null', () => {
    const absent = parseMergePrMeta(page({ mergeCommit: undefined }));
    expect(absent.kind === 'ok' ? absent.mergeCommitOid : 'unreadable').toBeNull();
    const nullCommit = parseMergePrMeta(page({ mergeCommit: null }));
    expect(nullCommit.kind === 'ok' ? nullCommit.mergeCommitOid : 'unreadable').toBeNull();
  });

  it('parseMergePrMeta returns a null mergeCommit oid when the oid is not 40 hex', () => {
    for (const oid of ['short', 42, null, { toString: () => VALID_SHA }, [VALID_SHA]]) {
      const parsed = parseMergePrMeta(page({ mergeCommit: { oid } }));
      expect(parsed.kind === 'ok' ? parsed.mergeCommitOid : 'unreadable').toBeNull();
    }
  });

  it('parseMergeContextsPage reads each node createdAt as a zoned instant and null when unparsable', () => {
    const result = parseMergeContextsPage(
      page({
        contextsNodes: [
          checkRun('gate', 'SUCCESS', null, '2026-11-01T10:30:00.000Z'),
          statusContext('premerge', 'SUCCESS', null, 'garbage'),
        ],
      }),
    );
    expect(result).toEqual({
      kind: 'page',
      nodes: [
        { name: 'gate', state: 'SUCCESS', creatorLogin: null, createdAtIso: '2026-11-01T10:30:00.000Z' },
        { name: 'premerge', state: 'SUCCESS', creatorLogin: null, createdAtIso: null },
      ],
      hasNextPage: false,
      endCursor: null,
    });
  });

  it('parseMergePrMeta returns unreadable for a missing baseRefName', () => {
    expect(parseMergePrMeta(page({ baseRefName: undefined }))).toEqual({ kind: 'unreadable' });
  });

  it('parseMergeContextsPage reports pageInfo with hasNextPage true and null endCursor as unknown', () => {
    const result = parseMergeContextsPage(
      page({ contextsHasNextPage: true, contextsEndCursor: null }),
    );
    expect(result).toEqual({
      kind: 'unknown',
      reason: 'pageInfo hasNextPage is true but endCursor is null',
    });
  });

  it('parseReviewThreadsPage returns unreadable when reviewThreads is null', () => {
    const payload = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            state: 'OPEN',
            headRefOid: VALID_SHA,
            mergeStateStatus: 'CLEAN',
            reviewThreads: null,
          },
        },
      },
    });
    const result = parseReviewThreadsPage(payload);
    expect(result).toEqual({ kind: 'unreadable' });
  });

  it('parseMergeContextsPage reports pageInfo with hasNextPage true and empty string endCursor as unknown', () => {
    const result = parseMergeContextsPage(
      page({ contextsHasNextPage: true, contextsEndCursor: '' }),
    );
    expect(result).toEqual({
      kind: 'unknown',
      reason: 'pageInfo hasNextPage is true but endCursor is null',
    });
  });
});
