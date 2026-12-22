// ForgeReadAdapter: one read-only gh pr view per call, by number or head
// branch, with an optional per-call repository; unreadable or mismatched
// answers are unavailable, never a guess and never absence.
/**
 * Covers the four captured gh pr view outputs (merged, open,
 * closed-unmerged, not-found for branch and number) plus the
 * unreadable/mismatch/unavailable paths and isConfigured. The A13 case
 * documents that a merge that landed is read as merged even though the
 * merge refusal's stderr alone would be classified permission.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import type { GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import { classifyGhRefusal } from '../ForgeActionAdapter.adapter.js';
import type { ReadBaseBranchCiStateRequest, ReadBaseBranchCiStateResult } from '../../../application/ports/out/ForgeReadPort.out-port.js';
import {
  ForgeReadAdapter,
  PULL_REQUEST_VIEW_FIELDS,
  parsePullRequestView,
  type ForgeReadAdapterOptions,
  emptyBaseBranchCiFoldState,
  foldBaseBranchCiPage,
  MAX_BASE_CI_PAGES,
  MAX_REQUIRED_BASE_CHECKS,
} from '../ForgeReadAdapter.adapter.js';

const MERGED_FIXTURE = JSON.stringify({
  baseRefName: 'main',
  closedAt: '2026-10-25T20:12:08Z',
  headRefName: 'feat/example-lane',
  headRefOid: '3dd5d90509461e3d2154b52da28671aeffa84130',
  mergeCommit: { oid: '3fe9fac07688024ae64dc5a3da66010e4418d628' },
  mergedAt: '2026-10-25T20:12:08Z',
  mergeStateStatus: 'CLEAN',
  isCrossRepository: false,
  headRepositoryOwner: { login: 'example-owner' },
  number: 202,
  state: 'MERGED',
});

const OPEN_FIXTURE = JSON.stringify({
  baseRefName: 'main',
  closedAt: null,
  headRefName: 'feat/example-open',
  headRefOid: '8e136fe0e0cc916b9d3485eaafe653e3143d9d63',
  mergeCommit: null,
  mergedAt: null,
  mergeStateStatus: 'BEHIND',
  isCrossRepository: false,
  headRepositoryOwner: { login: 'example-owner' },
  number: 259,
  state: 'OPEN',
});

const CLOSED_UNMERGED_FIXTURE = JSON.stringify({
  baseRefName: 'main',
  closedAt: '2026-10-26T09:00:00Z',
  headRefName: 'feat/example-open',
  headRefOid: '8e136fe0e0cc916b9d3485eaafe653e3143d9d63',
  mergeCommit: null,
  mergedAt: null,
  mergeStateStatus: 'BLOCKED',
  isCrossRepository: false,
  headRepositoryOwner: { login: 'example-owner' },
  number: 259,
  state: 'CLOSED',
});

const BRANCH_NOT_FOUND_STDERR = 'no pull requests found for branch "feat/example-missing"';
const NUMBER_NOT_FOUND_STDERR =
  'GraphQL: Could not resolve to a PullRequest with the number of 999999. (repository.pullRequest)';
const HTTP_401_STDERR = 'HTTP 401: Bad credentials (https://api.github.com/graphql)';

function makeRunGh(result: { exitCode: number; stdout: string; stderr: string }) {
  const calls: string[][] = [];
  const runGh = async (args: readonly string[]) => {
    calls.push([...args]);
    return result;
  };
  return { calls, runGh };
}

function makeAdapter(overrides: Partial<ForgeReadAdapterOptions> = {}) {
  return new ForgeReadAdapter({
    owner: 'example-owner',
    repo: 'example-repo',
    ...overrides,
  });
}

/** A runGh that answers each call with the next scripted result. */
function makeSequentialRunGh(results: { exitCode: number; stdout: string; stderr: string }[]) {
  const calls: string[][] = [];
  const runGh = async (args: readonly string[]) => {
    calls.push([...args]);
    const next = results.shift();
    if (next === undefined) {
      throw new Error('unexpected extra gh call');
    }
    return next;
  };
  return { calls, runGh };
}

describe('ForgeReadAdapter.readPullRequest', () => {
  it('reads a merged PR by number and calls exactly gh pr view with the view fields', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: MERGED_FIXTURE, stderr: '' });
    const adapter = makeAdapter({ runGh });

    const result = await adapter.readPullRequest({ ref: { kind: 'number', number: 202 } });

    expect(result).toEqual({
      outcome: 'found',
      pullRequest: {
        number: 202,
        state: 'merged',
        mergeState: 'clean',
        headSha: '3dd5d90509461e3d2154b52da28671aeffa84130',
        headRef: 'feat/example-lane',
        baseRef: 'main',
        mergedAtIso: '2026-10-25T20:12:08.000Z',
        closedAtIso: '2026-10-25T20:12:08.000Z',
        mergeCommitSha: '3fe9fac07688024ae64dc5a3da66010e4418d628',
        isCrossRepository: false,
        headRepositoryOwner: 'example-owner',
      },
    });
    expect(calls).toEqual([
      ['pr', 'view', '202', '-R', 'example-owner/example-repo', '--json', PULL_REQUEST_VIEW_FIELDS],
    ]);
  });

  it('reads an open PR by branch and passes the branch name', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: OPEN_FIXTURE, stderr: '' });
    const adapter = makeAdapter({ runGh });

    const result = await adapter.readPullRequest({
      ref: { kind: 'branch', branchName: 'feat/example-open' },
    });

    expect(result).toEqual({
      outcome: 'found',
      pullRequest: {
        number: 259,
        state: 'open',
        mergeState: 'behind',
        headSha: '8e136fe0e0cc916b9d3485eaafe653e3143d9d63',
        headRef: 'feat/example-open',
        baseRef: 'main',
        mergedAtIso: null,
        closedAtIso: null,
        mergeCommitSha: null,
        isCrossRepository: false,
        headRepositoryOwner: 'example-owner',
      },
    });
    expect(calls[0]).toEqual([
      'pr',
      'view',
      'feat/example-open',
      '-R',
      'example-owner/example-repo',
      '--json',
      PULL_REQUEST_VIEW_FIELDS,
    ]);
  });

  it('a branch read parses the snapshot baseRef from a recorded payload (R4a)', async () => {
    const payload = JSON.stringify({
      baseRefName: 'chain/x',
      closedAt: null,
      headRefName: 'feat/example-chain',
      headRefOid: '8e136fe0e0cc916b9d3485eaafe653e3143d9d63',
      mergeCommit: null,
      mergedAt: null,
      mergeStateStatus: 'CLEAN',
      number: 311,
      isCrossRepository: false,
      headRepositoryOwner: { login: 'example-owner' },
      state: 'OPEN',
    });
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: payload, stderr: '' });
    const result = await makeAdapter({ runGh }).readPullRequest({
      ref: { kind: 'branch', branchName: 'feat/example-chain' },
    });

    expect(result).toEqual({
      outcome: 'found',
      pullRequest: expect.objectContaining({ baseRef: 'chain/x', number: 311, state: 'open' }),
    });
    expect(calls).toHaveLength(1);
  });

  it('parses a fork PR with isCrossRepository true and a head owner login (WB5b3)', async () => {
    const payload = JSON.stringify({
      ...JSON.parse(OPEN_FIXTURE),
      isCrossRepository: true,
      headRepositoryOwner: { login: 'fork-owner' },
    });
    const { runGh } = makeRunGh({ exitCode: 0, stdout: payload, stderr: '' });
    const result = await makeAdapter({ runGh }).readPullRequest({
      ref: { kind: 'number', number: 259 },
    });

    expect(result).toEqual({
      outcome: 'found',
      pullRequest: expect.objectContaining({
        isCrossRepository: true,
        headRepositoryOwner: 'fork-owner',
      }),
    });
  });

  it('a branch read with two open PRs reads unavailable from a recorded failure body (R4a)', async () => {
    const { runGh } = makeRunGh({
      exitCode: 1,
      stdout: '',
      stderr: 'multiple pull requests match for branch "feat/example-chain"',
    });
    const result = await makeAdapter({ runGh }).readPullRequest({
      ref: { kind: 'branch', branchName: 'feat/example-chain' },
    });

    expect(result.outcome).toBe('unavailable');
  });

  it('reads a closed-unmerged PR with closedAt set and mergedAt null', async () => {
    const { runGh } = makeRunGh({ exitCode: 0, stdout: CLOSED_UNMERGED_FIXTURE, stderr: '' });
    const adapter = makeAdapter({ runGh });

    const result = await adapter.readPullRequest({
      ref: { kind: 'branch', branchName: 'feat/example-open' },
    });

    expect(result).toEqual({
      outcome: 'found',
      pullRequest: expect.objectContaining({
        state: 'closed',
        closedAtIso: '2026-10-26T09:00:00.000Z',
        mergedAtIso: null,
        mergeCommitSha: null,
        mergeState: 'blocked',
      }),
    });
  });

  it.each([
    ['CLEAN', 'clean'],
    ['BEHIND', 'behind'],
    ['BLOCKED', 'blocked'],
    ['DIRTY', 'blocked'],
    ['UNSTABLE', 'blocked'],
    ['HAS_HOOKS', 'unknown'],
    [null, 'unknown'],
    [undefined, 'unknown'],
    [42, 'unknown'],
  ])('maps gh mergeStateStatus %s to mergeState %s', (status, expected) => {
    const payload = JSON.stringify({
      ...JSON.parse(OPEN_FIXTURE),
      mergeStateStatus: status,
    });
    const result = parsePullRequestView(payload, { kind: 'branch', branchName: 'feat/example-open' });
    expect(result).toEqual({
      outcome: 'found',
      pullRequest: expect.objectContaining({ mergeState: expected }),
    });
  });

  it('reads the full nested shape gh answers for the owner and the merge commit', () => {
    const open = JSON.stringify({
      ...JSON.parse(OPEN_FIXTURE),
      headRepositoryOwner: { id: 'example-id', name: 'Example Owner', login: 'example-owner' },
    });
    expect(parsePullRequestView(open, { kind: 'number', number: 259 })).toMatchObject({
      outcome: 'found',
      pullRequest: { headRepositoryOwner: 'example-owner' },
    });
    expect(parsePullRequestView(MERGED_FIXTURE, { kind: 'number', number: 202 })).toMatchObject({
      outcome: 'found',
      pullRequest: { mergeCommitSha: '3fe9fac07688024ae64dc5a3da66010e4418d628' },
    });
  });

  it.each([
    ['a field that was not requested', '"title":"example"'],
    ['an own __proto__ key', '"__proto__":{"state":"OPEN"}'],
    ['an own constructor key', '"constructor":{}'],
  ])('is unavailable when the answer carries %s', (_label, member) => {
    const payload = `{${member},${OPEN_FIXTURE.slice(1)}`;
    expect(parsePullRequestView(payload, { kind: 'number', number: 259 })).toEqual({
      outcome: 'unavailable',
      reason: 'gh pr view returned an unreadable pull request',
    });
  });

  it.each([
    ['owner', { headRepositoryOwner: { login: 'example-owner', extra: true } }],
    ['merge commit', { mergeCommit: { oid: '3fe9fac07688024ae64dc5a3da66010e4418d628', extra: true } }],
  ])('is unavailable when the %s carries an unknown key', (_label, override) => {
    const payload = JSON.stringify({ ...JSON.parse(MERGED_FIXTURE), ...override });
    expect(parsePullRequestView(payload, { kind: 'number', number: 202 })).toEqual({
      outcome: 'unavailable',
      reason: 'gh pr view returned an unreadable pull request',
    });
  });

  it('is not-found when gh reports no PR for the branch or the number', async () => {
    const branch = makeRunGh({ exitCode: 1, stdout: '', stderr: BRANCH_NOT_FOUND_STDERR });
    const branchResult = await makeAdapter({ runGh: branch.runGh }).readPullRequest({
      ref: { kind: 'branch', branchName: 'feat/example-missing' },
    });
    expect(branchResult).toEqual({ outcome: 'not-found' });

    const number = makeRunGh({ exitCode: 1, stdout: '', stderr: NUMBER_NOT_FOUND_STDERR });
    const numberResult = await makeAdapter({ runGh: number.runGh }).readPullRequest({
      ref: { kind: 'number', number: 999999 },
    });
    expect(numberResult).toEqual({ outcome: 'not-found' });
  });

  it('is unavailable without a runner or with a missing or invalid repository, never running gh', async () => {
    const noRunner = new ForgeReadAdapter({ owner: 'example-owner', repo: 'example-repo' });
    expect(await noRunner.readPullRequest({ ref: { kind: 'number', number: 202 } })).toEqual({
      outcome: 'unavailable',
      reason: 'forge read is not configured',
    });

    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: MERGED_FIXTURE, stderr: '' });
    const missingOwner = new ForgeReadAdapter({ repo: 'example-repo', runGh });
    expect(await missingOwner.readPullRequest({ ref: { kind: 'number', number: 202 } })).toEqual({
      outcome: 'unavailable',
      reason: 'forge repository is not configured or not valid',
    });

    const badRepository = makeAdapter({ runGh });
    expect(
      await badRepository.readPullRequest({
        ref: { kind: 'number', number: 202 },
        repository: { owner: 'bad owner', repo: 'x' },
      }),
    ).toEqual({
      outcome: 'unavailable',
      reason: 'forge repository is not configured or not valid',
    });

    expect(calls).toHaveLength(0);
  });

  it('is unavailable for a non-safe-integer pull request number, never running gh', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: MERGED_FIXTURE, stderr: '' });
    const adapter = makeAdapter({ runGh });

    const zero = await adapter.readPullRequest({ ref: { kind: 'number', number: 0 } });
    const negative = await adapter.readPullRequest({ ref: { kind: 'number', number: -1 } });
    const fraction = await adapter.readPullRequest({ ref: { kind: 'number', number: 1.5 } });

    expect(zero).toEqual({ outcome: 'unavailable', reason: 'pull request number is not valid' });
    expect(negative).toEqual({ outcome: 'unavailable', reason: 'pull request number is not valid' });
    expect(fraction).toEqual({ outcome: 'unavailable', reason: 'pull request number is not valid' });
    expect(calls).toHaveLength(0);
  });

  it('is unavailable for an unsafe or numeric branch name, never running gh', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: MERGED_FIXTURE, stderr: '' });
    const adapter = makeAdapter({ runGh });

    const space = await adapter.readPullRequest({ ref: { kind: 'branch', branchName: 'bad branch' } });
    const dotdot = await adapter.readPullRequest({ ref: { kind: 'branch', branchName: '..' } });
    const numeric = await adapter.readPullRequest({ ref: { kind: 'branch', branchName: '12345' } });

    expect(space).toEqual({ outcome: 'unavailable', reason: 'branch name is not valid' });
    expect(dotdot).toEqual({ outcome: 'unavailable', reason: 'branch name is not valid' });
    expect(numeric).toEqual({ outcome: 'unavailable', reason: 'branch name is not valid' });
    expect(calls).toHaveLength(0);
  });

  it('is unavailable with a fixed reason when gh rejects, never echoing the error', async () => {
    const rejecting = async () => {
      throw new Error('gh not found in fixed locations');
    };
    const adapter = makeAdapter({ runGh: rejecting });

    const result = await adapter.readPullRequest({ ref: { kind: 'number', number: 202 } });

    expect(result).toEqual({
      outcome: 'unavailable',
      reason: 'gh pr view could not complete',
    });
    expect(result.outcome === 'unavailable' && result.reason).not.toContain('https');
  });

  it('is unavailable with a fixed reason for a non-not-found non-zero exit, never echoing stderr', async () => {
    const failed = makeRunGh({ exitCode: 1, stdout: '', stderr: HTTP_401_STDERR });

    const result = await makeAdapter({ runGh: failed.runGh }).readPullRequest({
      ref: { kind: 'number', number: 202 },
    });

    expect(result).toEqual({
      outcome: 'unavailable',
      reason: 'gh pr view failed (exit 1)',
    });
    expect(result.outcome === 'unavailable' && result.reason).not.toContain('https');
  });

  it.each([
    ['not json', 'not json', null],
    ['empty array', '[]', null],
    [
      'draft state',
      JSON.stringify({ ...JSON.parse(OPEN_FIXTURE), state: 'DRAFT' }),
      null,
    ],
    ['bad head oid', JSON.stringify({ ...JSON.parse(OPEN_FIXTURE), headRefOid: 'XYZZY' }), 'XYZZY'],
    ['string number', JSON.stringify({ ...JSON.parse(OPEN_FIXTURE), number: '202' }), null],
    [
      'short merge commit',
      JSON.stringify({ ...JSON.parse(OPEN_FIXTURE), mergeCommit: { oid: 'short' } }),
      'short',
    ],
    ['merged without mergedAt', JSON.stringify({ ...JSON.parse(MERGED_FIXTURE), mergedAt: null }), null],
    [
      'missing isCrossRepository',
      JSON.stringify((() => {
        const rest = JSON.parse(OPEN_FIXTURE) as Record<string, unknown>;
        delete rest.isCrossRepository;
        return rest;
      })()),
      null,
    ],
    [
      'missing headRepositoryOwner',
      JSON.stringify((() => {
        const rest = JSON.parse(OPEN_FIXTURE) as Record<string, unknown>;
        delete rest.headRepositoryOwner;
        return rest;
      })()),
      null,
    ],
    [
      'headRepositoryOwner without a login',
      JSON.stringify({ ...JSON.parse(OPEN_FIXTURE), headRepositoryOwner: { name: 'No Login' } }),
      null,
    ],
    [
      'open with mergedAt',
      JSON.stringify({ ...JSON.parse(OPEN_FIXTURE), mergedAt: '2026-10-25T20:12:08Z' }),
      null,
    ],
  ])(
    'is unavailable with the fixed reason for %s, never echoing the bad value',
    async (_name, payload, badValue) => {
      const { runGh } = makeRunGh({ exitCode: 0, stdout: payload, stderr: '' });
      const adapter = makeAdapter({ runGh });

      const result = await adapter.readPullRequest({ ref: { kind: 'number', number: 202 } });

      expect(result).toEqual({
        outcome: 'unavailable',
        reason: 'gh pr view returned an unreadable pull request',
      });
      if (badValue !== null && result.outcome === 'unavailable') {
        expect(result.reason).not.toContain(badValue);
      }
    },
  );

  it('is unavailable when the answer does not match the requested number', async () => {
    const wrongNumber = makeRunGh({ exitCode: 0, stdout: MERGED_FIXTURE, stderr: '' });

    const result = await makeAdapter({ runGh: wrongNumber.runGh }).readPullRequest({
      ref: { kind: 'number', number: 203 },
    });

    expect(result).toEqual({
      outcome: 'unavailable',
      reason: 'gh pr view answered for a different pull request',
    });
  });

  it('is unavailable when the answer does not match the requested branch', async () => {
    const wrongBranch = makeRunGh({ exitCode: 0, stdout: MERGED_FIXTURE, stderr: '' });

    const result = await makeAdapter({ runGh: wrongBranch.runGh }).readPullRequest({
      ref: { kind: 'branch', branchName: 'feat/other' },
    });

    expect(result).toEqual({
      outcome: 'unavailable',
      reason: 'gh pr view answered for a different pull request',
    });
  });

  it('is unavailable when a branch read answers with a cross-repository PR', async () => {
    const payload = JSON.stringify({
      ...JSON.parse(OPEN_FIXTURE),
      headRefName: 'feat/example-chain',
      isCrossRepository: true,
      headRepositoryOwner: { login: 'fork-owner' },
    });
    const { runGh } = makeRunGh({ exitCode: 0, stdout: payload, stderr: '' });

    const result = await makeAdapter({ runGh }).readPullRequest({
      ref: { kind: 'branch', branchName: 'feat/example-chain' },
    });

    expect(result).toEqual({
      outcome: 'unavailable',
      reason: 'gh pr view answered for a different pull request',
    });
  });

  it.each([['false'], [null], [undefined]])('is unavailable when isCrossRepository is not a boolean (%s)', (flag) => {
    const payload = JSON.stringify({
      ...JSON.parse(OPEN_FIXTURE),
      headRefName: 'feat/example-chain',
      isCrossRepository: flag,
    });

    expect(parsePullRequestView(payload, { kind: 'branch', branchName: 'feat/example-chain' })).toEqual({
      outcome: 'unavailable',
      reason: 'gh pr view returned an unreadable pull request',
    });
  });

  it('is unavailable with a fixed reason when the read outlives the deadline', async () => {
    const never = () => new Promise<GhInvocationResult>(() => undefined);
    const adapter = makeAdapter({ runGh: never, timeoutMs: 20 });

    const result = await adapter.readPullRequest({ ref: { kind: 'number', number: 202 } });

    expect(result).toEqual({
      outcome: 'unavailable',
      reason: 'gh pr view timed out',
    });
  });

  it('a read that rejects after the deadline won raises no unhandled rejection', async () => {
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

      const result = await adapter.readPullRequest({ ref: { kind: 'number', number: 202 } });
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(result).toEqual({ outcome: 'unavailable', reason: 'gh pr view timed out' });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('is unavailable without parsing when the stdout exceeds one mebibyte', async () => {
    const oversized = 'x'.repeat(1_048_577);
    const { runGh } = makeRunGh({ exitCode: 0, stdout: oversized, stderr: '' });
    const adapter = makeAdapter({ runGh });

    const result = await adapter.readPullRequest({ ref: { kind: 'number', number: 202 } });

    expect(result).toEqual({
      outcome: 'unavailable',
      reason: 'gh pr view output too large',
    });
  });

  it('honors a per-call repository override on the -R flag', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: MERGED_FIXTURE, stderr: '' });
    const adapter = makeAdapter({ runGh });

    const result = await adapter.readPullRequest({
      ref: { kind: 'number', number: 202 },
      repository: { owner: 'example-org', repo: 'other-repo' },
    });

    expect(result.outcome).toBe('found');
    expect(calls[0]).toEqual([
      'pr',
      'view',
      '202',
      '-R',
      'example-org/other-repo',
      '--json',
      PULL_REQUEST_VIEW_FIELDS,
    ]);
  });

  it('passes effectiveTimeoutMs to runGh when timeoutMs is provided on the request', async () => {
    const timeouts: Array<number | undefined> = [];
    const runGh = async (_args: readonly string[], timeoutMs?: number) => {
      timeouts.push(timeoutMs);
      return { exitCode: 0, stdout: OPEN_FIXTURE, stderr: '' };
    };
    const adapter = makeAdapter({ runGh, timeoutMs: 30000 });
    await adapter.readPullRequest({ ref: { kind: 'number', number: 259 }, timeoutMs: 5000 });
    expect(timeouts).toEqual([5000]);
  });
});

describe('ForgeReadAdapter.isConfigured', () => {
  it('is false without a runner or owner, true with both', () => {
    expect(new ForgeReadAdapter().isConfigured()).toBe(false);
    expect(
      new ForgeReadAdapter({ owner: 'example-owner', repo: 'example-repo' }).isConfigured(),
    ).toBe(false);

    const { runGh } = makeRunGh({ exitCode: 0, stdout: MERGED_FIXTURE, stderr: '' });
    expect(makeAdapter({ runGh }).isConfigured()).toBe(true);
  });
});

describe('A13: a merge that landed is read as merged despite the refusal stderr', () => {
  it('reports executed (found/merged) where the classifier alone would say permission', async () => {
    const mergeStderr = 'HTTP 403: Resource not accessible by integration';
    expect(classifyGhRefusal(mergeStderr, '')).toBe('permission');

    const { runGh } = makeRunGh({ exitCode: 0, stdout: MERGED_FIXTURE, stderr: '' });
    const adapter = makeAdapter({ runGh });
    const result = await adapter.readPullRequest({ ref: { kind: 'number', number: 202 } });

    expect(result).toEqual({
      outcome: 'found',
      pullRequest: expect.objectContaining({
        state: 'merged',
        mergedAtIso: '2026-10-25T20:12:08.000Z',
        mergeCommitSha: '3fe9fac07688024ae64dc5a3da66010e4418d628',
      }),
    });
  });
});

describe('ForgeReadAdapter.containsCommit (CT-2b)', () => {
  const SHA_A = '3dd5d90509461e3d2154b52da28671aeffa84130';
  const SHA_B = '3fe9fac07688024ae64dc5a3da66010e4418d628';

  function compareFixture(status: string): string {
    return JSON.stringify({ status, ahead_by: status === 'ahead' ? 1 : 0, behind_by: 0 });
  }

  it('answers equal shas as contains: true with no gh call', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: '', stderr: '' });
    const adapter = makeAdapter({ runGh });
    expect(await adapter.containsCommit({ ancestorSha: SHA_A, descendantSha: SHA_A })).toEqual({
      outcome: 'answered',
      contains: true,
    });
    expect(calls).toEqual([]);
  });

  it('calls exactly gh api compare with the two shas and reads identical as contains', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: compareFixture('identical'), stderr: '' });
    const adapter = makeAdapter({ runGh });
    expect(await adapter.containsCommit({ ancestorSha: SHA_A, descendantSha: SHA_B })).toEqual({
      outcome: 'answered',
      contains: true,
    });
    expect(calls).toEqual([
      ['api', `repos/example-owner/example-repo/compare/${SHA_A}...${SHA_B}`, '--jq', '{status: .status}'],
    ]);
  });

  it('reads ahead as contains: true', async () => {
    const { runGh } = makeRunGh({ exitCode: 0, stdout: compareFixture('ahead'), stderr: '' });
    expect(await makeAdapter({ runGh }).containsCommit({ ancestorSha: SHA_A, descendantSha: SHA_B })).toEqual({
      outcome: 'answered',
      contains: true,
    });
  });

  it('reads behind as contains: false', async () => {
    const { runGh } = makeRunGh({ exitCode: 0, stdout: compareFixture('behind'), stderr: '' });
    expect(await makeAdapter({ runGh }).containsCommit({ ancestorSha: SHA_A, descendantSha: SHA_B })).toEqual({
      outcome: 'answered',
      contains: false,
    });
  });

  it('reads diverged as contains: false', async () => {
    const { runGh } = makeRunGh({ exitCode: 0, stdout: compareFixture('diverged'), stderr: '' });
    expect(await makeAdapter({ runGh }).containsCommit({ ancestorSha: SHA_A, descendantSha: SHA_B })).toEqual({
      outcome: 'answered',
      contains: false,
    });
  });

  it('reads an unknown status as unavailable', async () => {
    const { runGh } = makeRunGh({ exitCode: 0, stdout: compareFixture('complicated'), stderr: '' });
    expect(await makeAdapter({ runGh }).containsCommit({ ancestorSha: SHA_A, descendantSha: SHA_B })).toEqual({
      outcome: 'unavailable',
      reason: 'gh api compare returned an unreadable answer',
    });
  });

  it('reads malformed JSON and a missing status as unavailable', async () => {
    const malformed = makeRunGh({ exitCode: 0, stdout: 'not json', stderr: '' });
    expect(await makeAdapter({ runGh: malformed.runGh }).containsCommit({ ancestorSha: SHA_A, descendantSha: SHA_B })).toEqual({
      outcome: 'unavailable',
      reason: 'gh api compare returned an unreadable answer',
    });
    const missing = makeRunGh({ exitCode: 0, stdout: JSON.stringify({ ahead_by: 1 }), stderr: '' });
    expect(await makeAdapter({ runGh: missing.runGh }).containsCommit({ ancestorSha: SHA_A, descendantSha: SHA_B })).toEqual({
      outcome: 'unavailable',
      reason: 'gh api compare returned an unreadable answer',
    });
  });

  it('reads a non-zero exit as unavailable, never not-found', async () => {
    const { runGh } = makeRunGh({ exitCode: 1, stdout: '', stderr: 'HTTP 404: Not Found' });
    expect(await makeAdapter({ runGh }).containsCommit({ ancestorSha: SHA_A, descendantSha: SHA_B })).toEqual({
      outcome: 'unavailable',
      reason: 'gh api compare failed (exit 1)',
    });
  });

  it('reads a timed-out compare as unavailable', async () => {
    const never = async () => new Promise<GhInvocationResult>(() => undefined);
    const adapter = makeAdapter({ runGh: never, timeoutMs: 5 });
    expect(await adapter.containsCommit({ ancestorSha: SHA_A, descendantSha: SHA_B })).toEqual({
      outcome: 'unavailable',
      reason: 'gh api compare timed out',
    });
  });

  it('reads an invalid sha or an invalid repository as unavailable without a gh call', async () => {
    const { calls, runGh } = makeRunGh({ exitCode: 0, stdout: compareFixture('identical'), stderr: '' });
    const adapter = makeAdapter({ runGh });
    expect(await adapter.containsCommit({ ancestorSha: 'short', descendantSha: SHA_B })).toEqual({
      outcome: 'unavailable',
      reason: 'commit sha is not valid',
    });
    expect(await adapter.containsCommit({ ancestorSha: SHA_A, descendantSha: SHA_A.toUpperCase() })).toEqual({
      outcome: 'unavailable',
      reason: 'commit sha is not valid',
    });
    expect(await adapter.containsCommit({ ancestorSha: SHA_A, descendantSha: SHA_B, repository: { owner: 'bad owner', repo: 'example-repo' } })).toEqual({
      outcome: 'unavailable',
      reason: 'forge repository is not configured or not valid',
    });
    expect(calls).toEqual([]);
  });
});

describe('ForgeReadAdapter.readPullRequestChangedFiles', () => {
  const secretShaped = ['ghp', '_', 'x'.repeat(36)].join('');

  function filesStdout(paths: readonly string[], changedFiles?: number): string {
    return JSON.stringify({
      files: paths.map((path) => ({ path, additions: 1, deletions: 0 })),
      changedFiles: changedFiles ?? paths.length,
    });
  }

  function adapterFor(stdout: string, exitCode = 0) {
    const calls: (readonly string[])[] = [];
    const adapter = new ForgeReadAdapter({
      owner: 'acme',
      repo: 'fleet',
      runGh: async (args) => {
        calls.push(args);
        return { exitCode, stdout, stderr: '' };
      },
    });
    return { adapter, calls };
  }

  it('reads PR changed files exclusively via gh pr view without spawning git', async () => {
    const { adapter, calls } = adapterFor(filesStdout(['packages/b/src/y.ts', 'packages/a/src/x.ts', 'packages/a/src/x.ts']));
    const result = await adapter.readPullRequestChangedFiles({
      pullRequestNumber: 42,
      repository: { owner: 'acme', repo: 'fleet' },
    });
    expect(result).toEqual({ outcome: 'found', files: ['packages/a/src/x.ts', 'packages/b/src/y.ts'] });
    expect(calls).toEqual([['pr', 'view', '42', '-R', 'acme/fleet', '--json', 'files,changedFiles']]);
    expect(calls.every((args) => args[0] === 'pr')).toBe(true);
  });

  it('falls back to the configured repository', async () => {
    const { adapter, calls } = adapterFor(filesStdout(['a.ts']));
    expect(await adapter.readPullRequestChangedFiles({ pullRequestNumber: 7 })).toEqual({
      outcome: 'found',
      files: ['a.ts'],
    });
    expect(calls[0]).toEqual(['pr', 'view', '7', '-R', 'acme/fleet', '--json', 'files,changedFiles']);
  });

  it('enforces the 4-MiB stdout bound on PR changed files and verifies changedFiles', async () => {
    const make = (count: number) => Array.from({ length: count }, (_, index) => `packages/p/file-${index}.ts`);
    const atBound = adapterFor(filesStdout(make(99)));
    const found = await atBound.adapter.readPullRequestChangedFiles({ pullRequestNumber: 1 });
    expect(found.outcome === 'found' && found.files.length).toBe(99);
    expect(atBound.calls).toHaveLength(1);
    const overReported = adapterFor(filesStdout(make(50), 99));
    expect(await overReported.adapter.readPullRequestChangedFiles({ pullRequestNumber: 1 })).toEqual({
      outcome: 'unknown',
      reason: 'too-many-files',
    });
    const huge = adapterFor(`${' '.repeat(4_194_305)}${filesStdout(['a.ts'])}`);
    expect(await huge.adapter.readPullRequestChangedFiles({ pullRequestNumber: 1 })).toEqual({
      outcome: 'unknown',
      reason: 'files-too-large',
    });
  });

  describe('a pull request of 100 files or more', () => {
    const page = (count: number, last = 'z/last.ts') =>
      Array.from({ length: count }, (_, index) =>
        JSON.stringify({ path: index === count - 1 ? last : `packages/p/file-${index}.ts` }),
      ).join('\n');

    /** `gh pr view` lists the first 100 files of `count`; the paged listing answers `pages`. */
    function pagedAdapter(count: number, pages: Partial<GhInvocationResult> | 'hang', timeoutMs?: number) {
      const calls: (readonly string[])[] = [];
      const first = Array.from({ length: Math.min(count, 100) }, (_, index) => `packages/p/file-${index}.ts`);
      const adapter = new ForgeReadAdapter({
        owner: 'acme',
        repo: 'fleet',
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        runGh: async (args) => {
          calls.push(args);
          if (args[0] === 'pr') {
            return { exitCode: 0, stdout: filesStdout(first, count), stderr: '' };
          }
          return pages === 'hang'
            ? new Promise<GhInvocationResult>(() => undefined)
            : { exitCode: 0, stdout: '', stderr: '', ...pages };
        },
      });
      return { adapter, calls };
    }

    it('is read in full from the paged listing, past the first 100 files', async () => {
      const { adapter, calls } = pagedAdapter(166, { stdout: page(166) });
      const result = await adapter.readPullRequestChangedFiles({ pullRequestNumber: 42 });
      expect(result.outcome === 'found' && result.files.length).toBe(166);
      expect(result.outcome === 'found' && result.files.includes('z/last.ts')).toBe(true);
      expect(calls[1]).toEqual([
        'api',
        '--paginate',
        'repos/acme/fleet/pulls/42/files?per_page=100',
        '--jq',
        '.[] | {path: .filename}',
      ]);
      expect(calls).toHaveLength(2);
    });

    it('is read in full at exactly 100 files and one below the 3000-file cap', async () => {
      for (const count of [100, 2999]) {
        const { adapter } = pagedAdapter(count, { stdout: page(count) });
        const result = await adapter.readPullRequestChangedFiles({ pullRequestNumber: 42 });
        expect(result.outcome === 'found' && result.files.length).toBe(count);
      }
    });

    it('is unknown at the 3000-file cap of the forge, without reading the pages', async () => {
      const { adapter, calls } = pagedAdapter(3000, { stdout: page(3000) });
      expect(await adapter.readPullRequestChangedFiles({ pullRequestNumber: 42 })).toEqual({
        outcome: 'unknown',
        reason: 'too-many-files',
      });
      expect(calls).toHaveLength(1);
    });

    it.each([
      ['a listing shorter than the count', { stdout: page(165) }, 'too-many-files'],
      ['a listing longer than the count', { stdout: page(167) }, 'too-many-files'],
      ['an empty listing', { stdout: '' }, 'too-many-files'],
      ['a line that is not JSON', { stdout: `${page(165)}\n{ not json` }, 'unreadable-files'],
      ['an unscreened path', { stdout: page(166, '../outside.ts') }, 'unreadable-files'],
      ['a failed page read', { exitCode: 1, stdout: page(166) }, 'files-failed'],
      ['an oversized listing', { stdout: `${page(166)}${' '.repeat(4_194_304)}` }, 'files-too-large'],
    ] as const)('is unknown on %s', async (_name, pages, reason) => {
      const { adapter } = pagedAdapter(166, pages);
      expect(await adapter.readPullRequestChangedFiles({ pullRequestNumber: 42 })).toEqual({ outcome: 'unknown', reason });
    });

    it('is unknown when the paged listing outlives the read deadline', async () => {
      const { adapter } = pagedAdapter(166, 'hang', 20);
      expect(await adapter.readPullRequestChangedFiles({ pullRequestNumber: 42 })).toEqual({
        outcome: 'unknown',
        reason: 'files-timed-out',
      });
    });
  });

  it.each([
    ['traversal', '../secret'],
    ['absolute', '/etc/passwd'],
    ['trailing slash', 'packages/a/'],
    ['control character', 'packages/a\u0007b.ts'],
    ['leading whitespace', ' packages/a.ts'],
    ['double slash', 'packages//a.ts'],
    ['dot segment', 'packages/./a.ts'],
    ['secret-shaped', `packages/${secretShaped}.ts`],
    ['over-long', `packages/${'a'.repeat(520)}.ts`],
  ])('never drops an unscreened path (%s): the whole read is unreadable', async (_name, bad) => {
    const { adapter } = adapterFor(filesStdout(['packages/ok.ts', bad]));
    const result = await adapter.readPullRequestChangedFiles({ pullRequestNumber: 3 });
    expect(result).toEqual({ outcome: 'unknown', reason: 'unreadable-files' });
    expect(JSON.stringify(result)).not.toContain(secretShaped);
  });

  it('reads a non-zero exit, malformed JSON, missing changedFiles and a missing or sparse files array as unknown', async () => {
    expect(await adapterFor('', 1).adapter.readPullRequestChangedFiles({ pullRequestNumber: 3 })).toEqual({
      outcome: 'unknown',
      reason: 'files-failed',
    });
    for (const stdout of [
      '{ not json',
      '{}',
      '[]',
      '{"files":{}}',
      '{"files":[null]}',
      '{"files":[{"path":3}]}',
      '{"files":[{"path":"a.ts"}]}',
      '{"files":[{"path":"a.ts"}],"changedFiles":"1"}',
      '{"files":[{"path":"a.ts"}],"changedFiles":-1}',
    ]) {
      expect(await adapterFor(stdout).adapter.readPullRequestChangedFiles({ pullRequestNumber: 3 })).toEqual({
        outcome: 'unknown',
        reason: 'unreadable-files',
      });
    }
  });

  it('reads an empty files array with changedFiles: 0 as found with no files, never as unknown', async () => {
    expect(await adapterFor('{"files":[],"changedFiles":0}').adapter.readPullRequestChangedFiles({ pullRequestNumber: 3 })).toEqual({
      outcome: 'found',
      files: [],
    });
  });

  it('reads an inconsistent forge count as unknown: changedFiles smaller than the returned files', async () => {
    expect(
      await adapterFor('{"files":[{"path":"packages/other/file.ts"}],"changedFiles":0}').adapter.readPullRequestChangedFiles(
        { pullRequestNumber: 3 },
      ),
    ).toEqual({ outcome: 'unknown', reason: 'too-many-files' });
  });

  it('reads an inconsistent forge count as unknown: changedFiles larger than the returned files', async () => {
    expect(
      await adapterFor('{"files":[{"path":"a.ts"},{"path":"b.ts"}],"changedFiles":3}').adapter.readPullRequestChangedFiles(
        { pullRequestNumber: 3 },
      ),
    ).toEqual({ outcome: 'unknown', reason: 'too-many-files' });
  });

  it('returns files-timed-out without calling gh when timeoutMs is not positive', async () => {
    const { adapter, calls } = adapterFor(filesStdout(['a.ts']));
    expect(await adapter.readPullRequestChangedFiles({ pullRequestNumber: 3, timeoutMs: 0 })).toEqual({
      outcome: 'unknown',
      reason: 'files-timed-out',
    });
    expect(await adapter.readPullRequestChangedFiles({ pullRequestNumber: 3, timeoutMs: -5 })).toEqual({
      outcome: 'unknown',
      reason: 'files-timed-out',
    });
    expect(calls).toEqual([]);
  });

  it('returns files-timed-out when gh exceeds timeoutMs', async () => {
    const adapter = new ForgeReadAdapter({
      owner: 'acme',
      repo: 'fleet',
      runGh: () => new Promise<GhInvocationResult>(() => undefined),
    });
    expect(await adapter.readPullRequestChangedFiles({ pullRequestNumber: 3, timeoutMs: 20 })).toEqual({
      outcome: 'unknown',
      reason: 'files-timed-out',
    });
  });

  it('reads a thrown runner as files-failed and an unconfigured adapter as unknown', async () => {
    const throwing = new ForgeReadAdapter({
      owner: 'acme',
      repo: 'fleet',
      runGh: async () => {
        throw new Error('boom');
      },
    });
    expect(await throwing.readPullRequestChangedFiles({ pullRequestNumber: 3 })).toEqual({
      outcome: 'unknown',
      reason: 'files-failed',
    });
    expect(await new ForgeReadAdapter().readPullRequestChangedFiles({ pullRequestNumber: 3 })).toEqual({
      outcome: 'unknown',
      reason: 'forge-not-configured',
    });
    expect(
      await new ForgeReadAdapter({ owner: 'acme', repo: 'fleet' }).readPullRequestChangedFiles({
        pullRequestNumber: 3,
        repository: { owner: 'acme', repo: 'fleet' },
      }),
    ).toEqual({ outcome: 'unknown', reason: 'forge-not-configured' });
    const { adapter, calls } = adapterFor(filesStdout(['a.ts']));
    expect(
      await adapter.readPullRequestChangedFiles({ pullRequestNumber: 3, repository: { owner: 'bad owner', repo: 'x' } }),
    ).toEqual({ outcome: 'unknown', reason: 'invalid-repository' });
    expect(calls).toEqual([]);
  });

  it('returns invalid-request unknown on malformed runtime requests and throwing getters', async () => {
    const { adapter, calls } = adapterFor(filesStdout(['a.ts']));
    const throwingGetter = {
      get pullRequestNumber(): number {
        throw new Error('hostile getter');
      },
    };
    const requests: unknown[] = [
      null,
      7,
      'text',
      [],
      {},
      { pullRequestNumber: 0 },
      { pullRequestNumber: 1.5 },
      { pullRequestNumber: '42' },
      { pullRequestNumber: 1_000_000_000 },
      { pullRequestNumber: 3, unknownKey: true },
      { pullRequestNumber: 3, timeoutMs: Number.NaN },
      { pullRequestNumber: 3, timeoutMs: '20' },
      throwingGetter,
    ];
    for (const request of requests) {
      expect(await adapter.readPullRequestChangedFiles(request as never)).toEqual({
        outcome: 'unknown',
        reason: 'invalid-request',
      });
    }
    expect(calls).toEqual([]);
  });
});

// --- PREREQ-1: read-only pull-request body -----------------------------------

describe('ForgeReadAdapter.readPullRequestBody', () => {
  function adapterFor(stdout: string, exitCode = 0) {
    const calls: (readonly string[])[] = [];
    const adapter = new ForgeReadAdapter({
      owner: 'acme',
      repo: 'fleet',
      runGh: async (args) => {
        calls.push(args);
        return { exitCode, stdout, stderr: '' };
      },
    });
    return { adapter, calls };
  }

  it('reads the body through one gh pr view call and answers it verbatim', async () => {
    const body = 'Helper change\n\nWork order: wo-1\n';
    const { adapter, calls } = adapterFor(JSON.stringify({ body }));

    const result = await adapter.readPullRequestBody({ pullRequestNumber: 42 });

    expect(result).toEqual({ outcome: 'found', body });
    expect(calls).toHaveLength(1);
    expect(calls).toEqual([['pr', 'view', '42', '-R', 'acme/fleet', '--json', 'body']]);
  });

  it('reads an empty body as an empty body, not as an unreadable one', async () => {
    const { adapter } = adapterFor(JSON.stringify({ body: '' }));

    expect(await adapter.readPullRequestBody({ pullRequestNumber: 42 })).toEqual({
      outcome: 'found',
      body: '',
    });
  });

  it('names the repository of the request and falls back to the configured one', async () => {
    const { adapter, calls } = adapterFor(JSON.stringify({ body: 'text' }));

    await adapter.readPullRequestBody({ pullRequestNumber: 42, repository: { owner: 'other', repo: 'repo' } });

    expect(calls[0]).toEqual(['pr', 'view', '42', '-R', 'other/repo', '--json', 'body']);
  });

  it('reads the request repository from the screened copy only', async () => {
    const { adapter, calls } = adapterFor(JSON.stringify({ body: 'text' }));
    const request = new Proxy(
      { pullRequestNumber: 42, repository: { owner: 'other', repo: 'repo' } },
      {
        get() {
          throw new Error('read from the original');
        },
      },
    );

    const result = await adapter.readPullRequestBody(request);

    expect(result).toEqual({ outcome: 'found', body: 'text' });
    expect(calls[0]).toEqual(['pr', 'view', '42', '-R', 'other/repo', '--json', 'body']);
  });

  it('answers an unreadable, missing, non-string or oversized body as unavailable', async () => {
    expect(await adapterFor('', 1).adapter.readPullRequestBody({ pullRequestNumber: 42 })).toEqual({
      outcome: 'unavailable',
      reason: 'body-failed',
    });
    expect(await adapterFor('not json').adapter.readPullRequestBody({ pullRequestNumber: 42 })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-body',
    });
    expect(await adapterFor(JSON.stringify({ body: 42 })).adapter.readPullRequestBody({ pullRequestNumber: 42 })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-body',
    });
    expect(await adapterFor(JSON.stringify({})).adapter.readPullRequestBody({ pullRequestNumber: 42 })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-body',
    });
    const oversizedBody = adapterFor(JSON.stringify({ body: 'x'.repeat(262_145) }));
    expect(await oversizedBody.adapter.readPullRequestBody({ pullRequestNumber: 42 })).toEqual({
      outcome: 'unavailable',
      reason: 'body-too-large',
    });
    const oversizedStdout = adapterFor(`${' '.repeat(1_048_576)}${JSON.stringify({ body: 'x' })}`);
    expect(await oversizedStdout.adapter.readPullRequestBody({ pullRequestNumber: 42 })).toEqual({
      outcome: 'unavailable',
      reason: 'body-too-large',
    });
  });

  it('refuses a malformed request and an unconfigured forge without calling gh', async () => {
    const { adapter, calls } = adapterFor(JSON.stringify({ body: 'text' }));
    const throwingGetter = Object.defineProperty({}, 'pullRequestNumber', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    const requests: unknown[] = [
      null,
      7,
      'text',
      [],
      {},
      { pullRequestNumber: 0 },
      { pullRequestNumber: 1.5 },
      { pullRequestNumber: '42' },
      { pullRequestNumber: 1_000_000_000 },
      { pullRequestNumber: 3, unknownKey: true },
      { pullRequestNumber: 3, timeoutMs: '20' },
      throwingGetter,
    ];

    for (const request of requests) {
      expect(await adapter.readPullRequestBody(request as never)).toEqual({
        outcome: 'unavailable',
        reason: 'invalid-request',
      });
    }
    expect(calls).toEqual([]);
    expect(await new ForgeReadAdapter().readPullRequestBody({ pullRequestNumber: 42 })).toEqual({
      outcome: 'unavailable',
      reason: 'forge-not-configured',
    });
    expect(await adapter.readPullRequestBody({ pullRequestNumber: 42, repository: { owner: 'bad owner', repo: 'fleet' } })).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-repository',
    });
  });
});

// --- Base-branch CI state (AB-TP6A2) -----------------------------------------

const BASE_HEAD = 'c'.repeat(40);

interface BaseCiPageShape {
  nodes?: unknown[];
  hasNextPage?: boolean;
  endCursor?: string | null;
  ref?: unknown;
  oid?: string;
  rollup?: unknown;
}

function checkRunNode(name: string, status: string, conclusion: string | null): Record<string, unknown> {
  return { __typename: 'CheckRun', name, status, conclusion };
}

function statusContextNode(context: string, state: string): Record<string, unknown> {
  return { __typename: 'StatusContext', context, state };
}

function baseCiStdout(shape: BaseCiPageShape = {}): string {
  const rollup =
    shape.rollup === null
      ? null
      : (shape.rollup ?? {
          contexts: {
            pageInfo: { hasNextPage: shape.hasNextPage ?? false, endCursor: shape.endCursor ?? null },
            nodes: shape.nodes ?? [],
          },
        });
  const target = { oid: shape.oid ?? BASE_HEAD, statusCheckRollup: rollup };
  const ref = shape.ref === undefined ? { target } : shape.ref;
  return JSON.stringify({ data: { repository: { ref } } });
}

const BASE_REQUEST: Record<string, unknown> = { baseBranch: 'main', requiredChecks: ['ci'] };

async function readBaseCi(
  overrides: Partial<ForgeReadAdapterOptions> & { request?: unknown } = {},
): Promise<ReadBaseBranchCiStateResult> {
  const request = overrides.request === undefined ? BASE_REQUEST : overrides.request;
  const runGh =
    'runGh' in overrides
      ? overrides.runGh
      // Default stub: the validation refusals must never reach the forge.
      : (async () => {
          throw new Error('unexpected gh call');
        }) as unknown as NonNullable<ForgeReadAdapterOptions['runGh']>;
  const adapter = makeAdapter({ ...overrides, runGh });
  return adapter.readBaseBranchCiState(request as Parameters<typeof adapter.readBaseBranchCiState>[0]);
}

describe('readBaseBranchCiState', () => {
  it('returns red when a required CheckRun concluded FAILURE and sends the qualified ref', async () => {
    const { calls, runGh } = makeRunGh({
      exitCode: 0,
      stdout: baseCiStdout({ nodes: [checkRunNode('ci', 'COMPLETED', 'FAILURE')] }),
      stderr: '',
    });
    const result = await new ForgeReadAdapter({ owner: 'o', repo: 'r', runGh }).readBaseBranchCiState(
      BASE_REQUEST as unknown as ReadBaseBranchCiStateRequest,
    );
    expect(result).toEqual({ outcome: 'found', baseBranch: 'main', headSha: BASE_HEAD, state: 'red' });
    expect(calls[0]).toContain('qualifiedName=refs/heads/main');
  });

  it('returns red for CANCELLED and TIMED_OUT CheckRuns and FAILURE or ERROR StatusContexts', async () => {
    expect(
      await readBaseCi({ runGh: makeRunGh({ exitCode: 0, stdout: baseCiStdout({ nodes: [checkRunNode('ci', 'COMPLETED', 'CANCELLED')] }), stderr: '' }).runGh }),
    ).toMatchObject({ state: 'red' });
    expect(
      await readBaseCi({ runGh: makeRunGh({ exitCode: 0, stdout: baseCiStdout({ nodes: [checkRunNode('ci', 'COMPLETED', 'TIMED_OUT')] }), stderr: '' }).runGh }),
    ).toMatchObject({ state: 'red' });
    expect(
      await readBaseCi({ runGh: makeRunGh({ exitCode: 0, stdout: baseCiStdout({ nodes: [statusContextNode('ci', 'FAILURE')] }), stderr: '' }).runGh }),
    ).toMatchObject({ state: 'red' });
    expect(
      await readBaseCi({ runGh: makeRunGh({ exitCode: 0, stdout: baseCiStdout({ nodes: [statusContextNode('ci', 'ERROR')] }), stderr: '' }).runGh }),
    ).toMatchObject({ state: 'red' });
  });

  it('returns green when every required check succeeded and ignores SKIPPED, NEUTRAL, and non-required checks', async () => {
    const nodes = [
      checkRunNode('ci', 'COMPLETED', 'SUCCESS'),
      statusContextNode('lint', 'SUCCESS'),
      checkRunNode('extra', 'COMPLETED', 'FAILURE'),
      checkRunNode('skipped', 'COMPLETED', 'SKIPPED'),
      checkRunNode('neutral', 'COMPLETED', 'NEUTRAL'),
    ];
    const result = await readBaseCi({
      runGh: makeRunGh({ exitCode: 0, stdout: baseCiStdout({ nodes }), stderr: '' }).runGh,
      request: { baseBranch: 'main', requiredChecks: ['ci', 'lint'] },
    });
    expect(result).toEqual({ outcome: 'found', baseBranch: 'main', headSha: BASE_HEAD, state: 'green' });
  });

  it('returns pending rather than green when any required check is missing from the rollup', async () => {
    const onlyCi = await readBaseCi({
      runGh: makeRunGh({ exitCode: 0, stdout: baseCiStdout({ nodes: [checkRunNode('ci', 'COMPLETED', 'SUCCESS')] }), stderr: '' }).runGh,
      request: { baseBranch: 'main', requiredChecks: ['ci', 'lint'] },
    });
    expect(onlyCi).toEqual({ outcome: 'found', baseBranch: 'main', headSha: BASE_HEAD, state: 'pending' });
    // A required check that only ever read SKIPPED never counts as green either.
    const onlySkipped = await readBaseCi({
      runGh: makeRunGh({ exitCode: 0, stdout: baseCiStdout({ nodes: [checkRunNode('ci', 'COMPLETED', 'SKIPPED')] }), stderr: '' }).runGh,
    });
    expect(onlySkipped).toEqual({ outcome: 'found', baseBranch: 'main', headSha: BASE_HEAD, state: 'pending' });
  });

  it('returns pending when a required check is in progress or the rollup is null', async () => {
    const inProgress = await readBaseCi({
      runGh: makeRunGh({ exitCode: 0, stdout: baseCiStdout({ nodes: [checkRunNode('ci', 'IN_PROGRESS', null)] }), stderr: '' }).runGh,
    });
    expect(inProgress).toEqual({ outcome: 'found', baseBranch: 'main', headSha: BASE_HEAD, state: 'pending' });
    const noRollup = await readBaseCi({
      runGh: makeRunGh({ exitCode: 0, stdout: baseCiStdout({ rollup: null }), stderr: '' }).runGh,
    });
    expect(noRollup).toEqual({ outcome: 'found', baseBranch: 'main', headSha: BASE_HEAD, state: 'pending' });
    const expectedStatus = await readBaseCi({
      runGh: makeRunGh({ exitCode: 0, stdout: baseCiStdout({ nodes: [statusContextNode('ci', 'EXPECTED')] }), stderr: '' }).runGh,
    });
    expect(expectedStatus).toMatchObject({ state: 'pending' });
  });

  it('returns unreadable-ci for an in-flight check carrying a conclusion or an unknown status, never pending', async () => {
    for (const [status, conclusion] of [
      ['IN_PROGRESS', 'FAILURE'],
      ['QUEUED', 'SUCCESS'],
      ['MYSTERY', null],
    ] as const) {
      const result = await readBaseCi({
        runGh: makeRunGh({ exitCode: 0, stdout: baseCiStdout({ nodes: [checkRunNode('ci', status, conclusion)] }), stderr: '' }).runGh,
      });
      expect(result).toEqual({ outcome: 'unavailable', reason: 'unreadable-ci' });
    }
    // A queued check with no conclusion is still pending.
    const queued = await readBaseCi({
      runGh: makeRunGh({ exitCode: 0, stdout: baseCiStdout({ nodes: [checkRunNode('ci', 'QUEUED', null)] }), stderr: '' }).runGh,
    });
    expect(queued).toMatchObject({ state: 'pending' });
  });

  it('returns not-found when the ref is missing on page 0', async () => {
    const result = await readBaseCi({
      runGh: makeRunGh({ exitCode: 0, stdout: baseCiStdout({ ref: null }), stderr: '' }).runGh,
    });
    expect(result).toEqual({ outcome: 'not-found' });
  });

  it('returns partial-ci when the ref disappears on a later page', async () => {
    const { runGh } = makeSequentialRunGh([
      { exitCode: 0, stdout: baseCiStdout({ hasNextPage: true, endCursor: 'cursor-1' }), stderr: '' },
      { exitCode: 0, stdout: baseCiStdout({ ref: null }), stderr: '' },
    ]);
    const result = await readBaseCi({ runGh });
    expect(result).toEqual({ outcome: 'unavailable', reason: 'partial-ci' });
  });

  it('folds red across pages and reports green only when every required check was seen', async () => {
    const { runGh } = makeSequentialRunGh([
      {
        exitCode: 0,
        stdout: baseCiStdout({ nodes: [checkRunNode('ci', 'COMPLETED', 'SUCCESS')], hasNextPage: true, endCursor: 'cursor-1' }),
        stderr: '',
      },
      { exitCode: 0, stdout: baseCiStdout({ nodes: [checkRunNode('lint', 'COMPLETED', 'FAILURE')] }), stderr: '' },
    ]);
    const result = await readBaseCi({ runGh, request: { baseBranch: 'main', requiredChecks: ['ci', 'lint'] } });
    expect(result).toEqual({ outcome: 'found', baseBranch: 'main', headSha: BASE_HEAD, state: 'red' });
  });

  it('returns forge-not-configured when runGh is absent', async () => {
    const result = await readBaseCi({ runGh: undefined });
    expect(result).toEqual({ outcome: 'unavailable', reason: 'forge-not-configured' });
  });

  it('returns invalid-repository on invalid owner or repo', async () => {
    expect(
      await readBaseCi({
        owner: 'bad owner',
        repo: 'r',
        request: { baseBranch: 'main', requiredChecks: ['ci'], repository: { owner: 'bad owner', repo: 'r' } },
      }),
    ).toEqual({ outcome: 'unavailable', reason: 'invalid-repository' });
    expect(await readBaseCi({ owner: 'bad owner', repo: 'r' })).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-repository',
    });
  });

  it('returns invalid-request on invalid baseBranch, absent/empty/oversized requiredChecks, or extra keys', async () => {
    expect(await readBaseCi({ request: { baseBranch: 'release/x', requiredChecks: ['ci'] } })).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-request',
    });
    expect(await readBaseCi({ request: { baseBranch: 'main', requiredChecks: undefined } })).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-request',
    });
    expect(await readBaseCi({ request: { baseBranch: 'main', requiredChecks: [] } })).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-request',
    });
    expect(
      await readBaseCi({
        request: {
          baseBranch: 'main',
          requiredChecks: Array.from({ length: MAX_REQUIRED_BASE_CHECKS + 1 }, () => 'ci'),
        },
      }),
    ).toEqual({ outcome: 'unavailable', reason: 'invalid-request' });
    expect(await readBaseCi({ request: { baseBranch: 'main', requiredChecks: [''] } })).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-request',
    });
    expect(await readBaseCi({ request: { baseBranch: 'main', requiredChecks: ['ci'], extra: 1 } })).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-request',
    });
    expect(
      await readBaseCi({
        request: { baseBranch: 'main', requiredChecks: ['ci'], repository: { owner: 'o', repo: 'r', extra: 1 } },
      }),
    ).toEqual({ outcome: 'unavailable', reason: 'invalid-request' });
    expect(await readBaseCi({ request: { baseBranch: 'main', requiredChecks: ['ci'], timeoutMs: 1.5 } })).toEqual({
      outcome: 'unavailable',
      reason: 'invalid-request',
    });
  });

  it('returns ci-timed-out on non-positive timeoutMs or deadline expiry', async () => {
    expect(await readBaseCi({ request: { baseBranch: 'main', requiredChecks: ['ci'], timeoutMs: 0 } })).toEqual({
      outcome: 'unavailable',
      reason: 'ci-timed-out',
    });
    expect(await readBaseCi({ request: { baseBranch: 'main', requiredChecks: ['ci'], timeoutMs: -5 } })).toEqual({
      outcome: 'unavailable',
      reason: 'ci-timed-out',
    });
    // An adapter-level deadline of zero expires before any gh call runs.
    expect(await readBaseCi({ timeoutMs: 0 })).toEqual({ outcome: 'unavailable', reason: 'ci-timed-out' });
  });

  it('returns ci-failed on non-zero gh exit or rejected runner', async () => {
    expect(
      await readBaseCi({ runGh: makeRunGh({ exitCode: 1, stdout: '', stderr: 'boom' }).runGh }),
    ).toEqual({ outcome: 'unavailable', reason: 'ci-failed' });
    const rejecting = async () => {
      throw new Error('runner rejected');
    };
    expect(await readBaseCi({ runGh: rejecting as unknown as ForgeReadAdapterOptions['runGh'] })).toEqual({
      outcome: 'unavailable',
      reason: 'ci-failed',
    });
  });

  it('returns unreadable-ci on empty or non-JSON stdout', async () => {
    expect(await readBaseCi({ runGh: makeRunGh({ exitCode: 0, stdout: '', stderr: '' }).runGh })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-ci',
    });
    expect(await readBaseCi({ runGh: makeRunGh({ exitCode: 0, stdout: 'not json', stderr: '' }).runGh })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-ci',
    });
  });

  it('returns unreadable-ci on GraphQL errors, non-array nodes, mismatched oid, unknown conclusion, or reserved own keys in response', async () => {
    const errors = JSON.stringify({ errors: [{ message: 'boom' }], data: { repository: null } });
    expect(await readBaseCi({ runGh: makeRunGh({ exitCode: 0, stdout: errors, stderr: '' }).runGh })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-ci',
    });
    const nonArrayNodes = baseCiStdout({ nodes: 'nope' as unknown as undefined });
    expect(await readBaseCi({ runGh: makeRunGh({ exitCode: 0, stdout: nonArrayNodes, stderr: '' }).runGh })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-ci',
    });
    const mismatched = [
      { exitCode: 0, stdout: baseCiStdout({ hasNextPage: true, endCursor: 'cursor-1' }), stderr: '' },
      { exitCode: 0, stdout: baseCiStdout({ oid: 'd'.repeat(40) }), stderr: '' },
    ];
    expect(await readBaseCi({ runGh: makeSequentialRunGh(mismatched).runGh })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-ci',
    });
    const unknownConclusion = baseCiStdout({ nodes: [checkRunNode('ci', 'COMPLETED', 'MYSTERY')] });
    expect(await readBaseCi({ runGh: makeRunGh({ exitCode: 0, stdout: unknownConclusion, stderr: '' }).runGh })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-ci',
    });
    const unknownStatusState = baseCiStdout({ nodes: [statusContextNode('ci', 'RUNNING')] });
    expect(await readBaseCi({ runGh: makeRunGh({ exitCode: 0, stdout: unknownStatusState, stderr: '' }).runGh })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-ci',
    });
    // `JSON.parse` materialises a "__proto__" key as an own property, which the
    // reserved-key check must refuse.
    const reserved = '{"data":{"repository":{"ref":{"target":{"oid":"' + BASE_HEAD + '","__proto__":{},"statusCheckRollup":null}}}}}';
    expect(await readBaseCi({ runGh: makeRunGh({ exitCode: 0, stdout: reserved, stderr: '' }).runGh })).toEqual({
      outcome: 'unavailable',
      reason: 'unreadable-ci',
    });
  });

  it('returns ci-too-large when stdout exceeds READ_MAX_STDOUT_BYTES', async () => {
    const oversized = '{"data":{"repository":{"ref":null,"pad":"' + 'a'.repeat(1_100_000) + '"}}}';
    expect(await readBaseCi({ runGh: makeRunGh({ exitCode: 0, stdout: oversized, stderr: '' }).runGh })).toEqual({
      outcome: 'unavailable',
      reason: 'ci-too-large',
    });
  });

  it('returns partial-ci when pagination exceeds MAX_BASE_CI_PAGES or the cursor is null', async () => {
    const endless: { exitCode: number; stdout: string; stderr: string }[] = Array.from(
      { length: MAX_BASE_CI_PAGES },
      (_, index) => ({
        exitCode: 0,
        stdout: baseCiStdout({ hasNextPage: true, endCursor: `cursor-${index}` }),
        stderr: '',
      }),
    );
    const endlessRun = makeSequentialRunGh(endless);
    expect(await readBaseCi({ runGh: endlessRun.runGh })).toEqual({
      outcome: 'unavailable',
      reason: 'partial-ci',
    });
    // The cap is a literal ten pages, not whatever the constant currently says.
    expect(MAX_BASE_CI_PAGES).toBe(10);
    expect(endlessRun.calls).toHaveLength(10);
    const nullCursor = baseCiStdout({ hasNextPage: true, endCursor: null });
    expect(await readBaseCi({ runGh: makeRunGh({ exitCode: 0, stdout: nullCursor, stderr: '' }).runGh })).toEqual({
      outcome: 'unavailable',
      reason: 'partial-ci',
    });
  });

  it('rejects hostile request shapes with invalid-request without throwing', async () => {
    const invalidRequest: ReadBaseBranchCiStateResult = { outcome: 'unavailable', reason: 'invalid-request' };
    expect(await readBaseCi({ request: null as unknown as Record<string, unknown> })).toEqual(invalidRequest);
    expect(await readBaseCi({ request: 42 as unknown as Record<string, unknown> })).toEqual(invalidRequest);
    expect(await readBaseCi({ request: 'main' as unknown as Record<string, unknown> })).toEqual(invalidRequest);
    // A non-iterable array-like is not a valid requiredChecks list.
    expect(await readBaseCi({ request: { baseBranch: 'main', requiredChecks: { length: 2, 0: 'ci', 1: 'lint' } as unknown as string[] } })).toEqual(invalidRequest);
    expect(await readBaseCi({ request: { baseBranch: 'main', requiredChecks: 42 as unknown as string[] } })).toEqual(invalidRequest);
    const sparse: string[] = [];
    sparse[10] = 'ci';
    expect(await readBaseCi({ request: { baseBranch: 'main', requiredChecks: sparse } })).toEqual(invalidRequest);
    const enormous: string[] = [];
    enormous.length = 1_000_000_000;
    expect(await readBaseCi({ request: { baseBranch: 'main', requiredChecks: enormous } })).toEqual(invalidRequest);
    const { proxy: revoked, revoke } = Proxy.revocable({ ...BASE_REQUEST }, {});
    revoke();
    expect(await readBaseCi({ request: revoked as unknown as Record<string, unknown> })).toEqual(invalidRequest);
    expect(
      await readBaseCi({
        request: new Proxy({ ...BASE_REQUEST }, { get() { throw new Error('trap'); } }) as unknown as Record<string, unknown>,
      }),
    ).toEqual(invalidRequest);
    const getterRequest: Record<string, unknown> = { ...BASE_REQUEST };
    Object.defineProperty(getterRequest, 'baseBranch', { enumerable: true, get() { throw new Error('getter'); } });
    expect(await readBaseCi({ request: getterRequest })).toEqual(invalidRequest);
    const iteratorObject: Record<string, unknown> = { ...BASE_REQUEST };
    Object.defineProperty(iteratorObject, Symbol.iterator, { value: function* () { yield 1; }, configurable: true });
    expect(await readBaseCi({ request: iteratorObject })).toEqual(invalidRequest);
    const iteratorArray: Record<string, unknown> = { ...BASE_REQUEST, requiredChecks: ['ci'] };
    const requiredArray = ['ci'];
    Object.defineProperty(requiredArray, Symbol.iterator, { value: () => 1, configurable: true });
    iteratorArray.requiredChecks = requiredArray;
    expect(await readBaseCi({ request: iteratorArray })).toEqual(invalidRequest);
    const reserved: Record<string, unknown> = { ...BASE_REQUEST };
    Object.defineProperty(reserved, '__proto__', { value: 'x', enumerable: true, configurable: true, writable: true });
    expect(await readBaseCi({ request: reserved })).toEqual(invalidRequest);
    const reservedNested: Record<string, unknown> = {
      ...BASE_REQUEST,
      repository: { owner: 'o', repo: 'r' },
    };
    Object.defineProperty(reservedNested.repository, 'constructor', {
      value: 'x',
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(await readBaseCi({ request: reservedNested })).toEqual(invalidRequest);
  });
});

describe('foldBaseBranchCiPage (response hostile shapes)', () => {
  const required = new Set(['ci']);

  function fold(page: unknown) {
    return foldBaseBranchCiPage(page, types.isProxy, required, 0, emptyBaseBranchCiFoldState());
  }

  it('folds a well-formed page and reports the cursor', () => {
    const page = JSON.parse(
      baseCiStdout({ nodes: [checkRunNode('ci', 'COMPLETED', 'SUCCESS')], hasNextPage: true, endCursor: 'c9' }),
    );
    const state = emptyBaseBranchCiFoldState();
    expect(foldBaseBranchCiPage(page, types.isProxy, required, 0, state)).toEqual({
      kind: 'folded',
      hasMore: true,
      endCursor: 'c9',
    });
    expect(state).toMatchObject({ hasRed: false, headSha: BASE_HEAD });
    expect([...state.greenChecks]).toEqual(['ci']);
  });

  it('rejects Proxy and revoked Proxy without invoking traps', () => {
    const page = JSON.parse(baseCiStdout()) as Record<string, unknown>;
    const proxy = new Proxy(page, { get() { throw new Error('trap'); } });
    expect(fold(proxy).kind).toBe('fail');
    const { proxy: revoked, revoke } = Proxy.revocable(page, {});
    revoke();
    expect(fold(revoked).kind).toBe('fail');
  });

  it('rejects own and inherited getters without invoking them', () => {
    let ran = false;
    const ownGetter: Record<string, unknown> = { data: { repository: { ref: { target: { oid: BASE_HEAD } } } } };
    Object.defineProperty(ownGetter, 'extra', { enumerable: true, get() { ran = true; return 1; } });
    expect(fold(ownGetter).kind).toBe('fail');
    expect(ran).toBe(false);
    const inherited = Object.create(
      { get data() { ran = true; return {}; } },
      {},
    );
    expect(fold(inherited).kind).toBe('fail');
    expect(ran).toBe(false);
  });

  it('rejects Symbol.iterator overrides on objects and arrays', () => {
    const page = JSON.parse(baseCiStdout()) as Record<string, unknown>;
    Object.defineProperty(page, Symbol.iterator, { value: function* () { yield 1; }, configurable: true });
    expect(fold(page).kind).toBe('fail');
    const arrayPage: unknown = [page];
    Object.defineProperty(arrayPage, Symbol.iterator, { value: () => 1, configurable: true });
    expect(fold(arrayPage).kind).toBe('fail');
  });

  it('rejects null, wrong primitives, array-like, sparse arrays, and enormous length', () => {
    expect(fold(null).kind).toBe('fail');
    expect(fold(42).kind).toBe('fail');
    expect(fold('page').kind).toBe('fail');
    expect(fold({ length: 2, 0: 'a', 1: 'b' }).kind).toBe('fail');
    const sparse: unknown[] = [JSON.parse(baseCiStdout())];
    sparse.length = 5;
    expect(fold(sparse).kind).toBe('fail');
    const enormous: unknown[] = [];
    enormous.length = 1_000_000_000;
    expect(fold(enormous).kind).toBe('fail');
  });

  it('rejects reserved own keys at the root and in nested nodes', () => {
    const reservedRoot = JSON.parse(baseCiStdout()) as Record<string, unknown>;
    Object.defineProperty(reservedRoot, 'constructor', { value: 'x', enumerable: true, configurable: true, writable: true });
    expect(fold(reservedRoot).kind).toBe('fail');
    const reservedNode = JSON.parse(
      baseCiStdout({ nodes: [checkRunNode('ci', 'COMPLETED', 'SUCCESS')] }),
    ) as { data: { repository: { ref: { target: { statusCheckRollup: { contexts: { nodes: unknown[] } } } } } } };
    Object.defineProperty(reservedNode.data.repository.ref.target.statusCheckRollup.contexts.nodes[0], 'prototype', {
      value: 'x',
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(fold(reservedNode).kind).toBe('fail');
  });

  it('rejects extra keys on the exact-contract node records', () => {
    const extraField = baseCiStdout({ nodes: [{ ...checkRunNode('ci', 'COMPLETED', 'SUCCESS'), extra: 1 }] });
    expect(
      foldBaseBranchCiPage(
        JSON.parse(extraField),
        types.isProxy,
        required,
        0,
        emptyBaseBranchCiFoldState(),
      ).kind,
    ).toBe('fail');
  });
});
