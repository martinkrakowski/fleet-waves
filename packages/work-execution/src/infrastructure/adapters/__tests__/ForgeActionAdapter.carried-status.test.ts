import { describe, expect, it } from 'vitest';

import type { ForgeActionRequest } from '../../../application/ports/out/ForgeActionPort.out-port.js';
import type { ReadPullRequestRequest, ReadPullRequestResult } from '../../../application/ports/out/ForgeReadPort.out-port.js';
import { ForgeActionAdapter } from '../ForgeActionAdapter.adapter.js';

// U6: a status carried across a base merge made on the forge. The attempt's own
// worktree stays at the reviewed head, so the posted head is checked on the
// branch's open pull request instead.

const REVIEWED = 'a'.repeat(40);
const POSTED = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);
const BRANCH = 'fleet/run-example-1';

type Snapshot = Extract<ReadPullRequestResult, { outcome: 'found' }>['pullRequest'];

function found(overrides: Partial<Snapshot> = {}): ReadPullRequestResult {
  return {
    outcome: 'found',
    pullRequest: {
      number: 7,
      state: 'open',
      mergeState: 'clean',
      headSha: POSTED,
      headRef: BRANCH,
      isCrossRepository: false,
      headRepositoryOwner: 'example-owner',
      baseRef: 'main',
      mergedAtIso: null,
      closedAtIso: null,
      mergeCommitSha: null,
      ...overrides,
    },
  };
}

function carried(overrides: Partial<ForgeActionRequest> = {}): ForgeActionRequest {
  return {
    actionId: 'action-1',
    attemptId: 'attempt-1',
    workOrderId: 'wo-1',
    kind: 'post-status',
    expectedHeadSha: POSTED,
    carriedFromHeadSha: REVIEWED,
    branchName: BRANCH,
    status: { context: 'premerge', state: 'success', description: 'pre-merge receipt recorded' },
    ...overrides,
  };
}

function rig(options: { readonly worktreeHead?: string; readonly read?: ReadPullRequestResult | 'throw' | 'unwired' } = {}) {
  const ghCalls: string[][] = [];
  const reads: ReadPullRequestRequest[] = [];
  const read = options.read ?? found();
  const adapter = new ForgeActionAdapter({
    runGh: async (args) => {
      ghCalls.push([...args]);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    verifyCurrentHeadSha: async () => options.worktreeHead ?? REVIEWED,
    repository: { owner: 'example-owner', repo: 'example-repo' },
    ...(read === 'unwired'
      ? {}
      : {
          pullRequestRead: {
            readPullRequest: async (request: ReadPullRequestRequest) => {
              reads.push(request);
              if (read === 'throw') {
                throw new Error('read failed');
              }
              return read;
            },
          },
        }),
  });
  return { adapter, ghCalls, reads };
}

describe('ForgeActionAdapter: a carried post-status', () => {
  it('posts at the pull request head while the worktree is still at the reviewed head', async () => {
    const { adapter, ghCalls, reads } = rig();
    expect(await adapter.performForgeAction(carried())).toEqual({ outcome: 'executed', headSha: POSTED });
    expect(ghCalls).toHaveLength(1);
    expect(ghCalls[0]).toContain(`repos/example-owner/example-repo/statuses/${POSTED}`);
    expect(reads).toEqual([
      { ref: { kind: 'branch', branchName: BRANCH }, repository: { owner: 'example-owner', repo: 'example-repo' } },
    ]);
  });

  it.each([
    ['the worktree left the reviewed head', { worktreeHead: OTHER }],
    ['the pull request is at another head', { read: found({ headSha: OTHER }) }],
    ['the pull request is still at the reviewed head', { read: found({ headSha: REVIEWED }) }],
    ['the pull request is merged', { read: found({ state: 'merged' }) }],
    ['the branch has no pull request', { read: { outcome: 'not-found' } as ReadPullRequestResult }],
    ['no pull request read is wired', { read: 'unwired' as const }],
  ])('refuses and posts nothing when %s', async (_name, options) => {
    const { adapter, ghCalls } = rig(options);
    expect(await adapter.performForgeAction(carried())).toMatchObject({ outcome: 'refused', refusalKind: 'other' });
    expect(ghCalls).toHaveLength(0);
  });

  it.each([
    ['throws', 'throw' as const],
    ['is unavailable', { outcome: 'unavailable', reason: 'timed out' } as ReadPullRequestResult],
  ])('is ambiguous and posts nothing when the pull request read %s', async (_name, read) => {
    const { adapter, ghCalls } = rig({ read });
    expect(await adapter.performForgeAction(carried())).toMatchObject({ outcome: 'ambiguous' });
    expect(ghCalls).toHaveLength(0);
  });

  it('refuses a malformed or equal carried-from head, and one on any other kind', async () => {
    for (const request of [
      carried({ carriedFromHeadSha: 'not-a-sha' }),
      carried({ carriedFromHeadSha: POSTED }),
      carried({ kind: 'merge-pr', status: undefined }),
      carried({ kind: 'push-to-pr', status: undefined }),
    ]) {
      const { adapter, ghCalls, reads } = rig();
      expect(await adapter.performForgeAction(request)).toMatchObject({ outcome: 'refused' });
      expect(ghCalls).toHaveLength(0);
      expect(reads).toHaveLength(0);
    }
  });

  it('an ordinary status post still needs the worktree itself at the posted head', async () => {
    const { adapter, ghCalls } = rig();
    expect(await adapter.performForgeAction(carried({ carriedFromHeadSha: undefined }))).toMatchObject({
      outcome: 'refused',
    });
    expect(ghCalls).toHaveLength(0);
  });
});
