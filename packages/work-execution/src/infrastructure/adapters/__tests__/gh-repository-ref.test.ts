import { describe, expect, it, vi } from 'vitest';

import { ForgeActionAdapter, type GhInvocationResult } from '../ForgeActionAdapter.adapter.js';
import { ForgeReadAdapter } from '../ForgeReadAdapter.adapter.js';
import { GhForgeMergeReadAdapter } from '../GhForgeMergeReadAdapter.adapter.js';
import { GhReviewThreadHelperAdapter } from '../GhReviewThreadHelperAdapter.adapter.js';
import { isValidRepositorySegment } from '../gh-repository-ref.js';

const SHA = 'a'.repeat(40);
const DEADLINE = '2999-01-01T00:00:00.000Z';

/** Each dot segment, once as the owner and once as the repository name. */
const DOT_REPOSITORIES = ['.', '..'].flatMap((segment) => [
  { owner: segment, repo: 'widgets' },
  { owner: 'acme', repo: segment },
]);

function ghSpy() {
  return vi.fn(async (): Promise<GhInvocationResult> => ({ exitCode: 0, stdout: '', stderr: '' }));
}

describe('isValidRepositorySegment', () => {
  it('isValidRepositorySegment rejects dot, dot-dot, empty, overlong, and non-matching values', () => {
    for (const value of ['.', '..', '', 'a'.repeat(101), 'a/b', 'a b', ' ', 'a\n', 7, null, undefined, ['acme']]) {
      expect(isValidRepositorySegment(value), JSON.stringify(value)).toBe(false);
    }
  });

  it('accepts ordinary segments, dotted names and the 100 character limit', () => {
    for (const value of ['acme', '.github', '...', 'a.b-c_d', 'a'.repeat(100)]) {
      expect(isValidRepositorySegment(value), value).toBe(true);
    }
  });
});

describe('ForgeActionAdapter', () => {
  const invalid = { outcome: 'refused', reason: 'Invalid repository owner or repo', refusalKind: 'other' };

  it('ForgeActionAdapter.findOpenPullRequestsByHead refuses dot and dot-dot repository segments without invoking runGh', async () => {
    for (const repository of DOT_REPOSITORIES) {
      const runGh = ghSpy();
      const adapter = new ForgeActionAdapter({ runGh, repository });
      const result = await adapter.findOpenPullRequestsByHead({
        repository: `${repository.owner}/${repository.repo}`,
        branchName: 'feature/x',
      });
      expect(result).toEqual({ outcome: 'unreadable', reason: 'the repository is not owner/repo' });
      expect(runGh).not.toHaveBeenCalled();
    }
  });

  it('ForgeActionAdapter.performForgeAction post-status refuses dot and dot-dot delegate repository segments', async () => {
    for (const repository of DOT_REPOSITORIES) {
      const runGh = ghSpy();
      const adapter = new ForgeActionAdapter({ runGh, repository });
      const result = await adapter.performForgeAction({
        kind: 'post-status',
        branchName: 'feature/x',
        expectedHeadSha: SHA,
        status: { context: 'premerge', state: 'success', description: 'pre-merge receipt recorded' },
      } as Parameters<ForgeActionAdapter['performForgeAction']>[0]);
      expect(result).toEqual(invalid);
      expect(runGh).not.toHaveBeenCalled();
    }
  });

  it('ForgeActionAdapter.performMergeForgeAction refuses dot and dot-dot repository segments', async () => {
    for (const repository of DOT_REPOSITORIES) {
      for (const kind of ['merge-pr', 'update-branch', 'post-status'] as const) {
        const runGh = ghSpy();
        const adapter = new ForgeActionAdapter({ runGh }, undefined, {
          mergeGhConfigDir: '/tmp/merger-config',
          premergeGhConfigDir: '/tmp/premerge-config',
        });
        const result = await adapter.performMergeForgeAction({
          kind,
          actionId: 'lane@r1/action',
          repository,
          pullRequestNumber: 7,
          branchName: 'feature/x',
          expectedHeadSha: SHA,
          deadlineIso: DEADLINE,
          ...(kind === 'post-status'
            ? { status: { context: 'premerge', state: 'success', description: 'pre-merge receipt recorded' } }
            : {}),
        } as Parameters<ForgeActionAdapter['performMergeForgeAction']>[0]);
        expect(result, kind).toEqual(invalid);
        expect(runGh).not.toHaveBeenCalled();
      }
    }
  });
});

describe('ForgeReadAdapter', () => {
  it('ForgeReadAdapter refuses dot and dot-dot repository segments without invoking runGh', async () => {
    const unavailable = { outcome: 'unavailable', reason: 'forge repository is not configured or not valid' };
    const invalid = { outcome: 'unavailable', reason: 'invalid-repository' };
    for (const { owner, repo } of DOT_REPOSITORIES) {
      const runGh = ghSpy();
      const adapter = new ForgeReadAdapter({ owner, repo, runGh });

      expect(adapter.isConfigured()).toBe(false);
      expect(await adapter.readPullRequest({ ref: { number: 7 } } as Parameters<ForgeReadAdapter['readPullRequest']>[0])).toEqual(unavailable);
      expect(await adapter.listOpenPullRequestsByBase({ base: 'main' })).toEqual(unavailable);
      expect(await adapter.listOpenPullRequestHeads({})).toEqual(unavailable);
      expect(await adapter.containsCommit({ ancestorSha: SHA, descendantSha: 'b'.repeat(40) })).toEqual(unavailable);
      expect(await adapter.listMergedPullRequests({})).toEqual(invalid);
      expect(await adapter.listMergedPullRequestsSince({ sinceIso: '2026-01-01T00:00:00.000Z' })).toEqual(invalid);
      expect(await adapter.readCommitContext({ headSha: SHA, contextName: 'premerge' })).toEqual(invalid);
      expect(runGh).not.toHaveBeenCalled();
    }
  });
});

describe('GhForgeMergeReadAdapter', () => {
  it('GhForgeMergeReadAdapter refuses dot and dot-dot repository segments without invoking runGh', async () => {
    for (const repository of DOT_REPOSITORIES) {
      const runGh = ghSpy();
      const adapter = new GhForgeMergeReadAdapter({ runGh });
      const result = await adapter.readForgeMerge({
        repository,
        pullRequestNumber: 7,
        headSha: SHA,
        requiredContexts: ['gate'],
        nowIso: '2026-01-01T00:00:00.000Z',
        deadlineIso: DEADLINE,
      } as Parameters<GhForgeMergeReadAdapter['readForgeMerge']>[0]);
      expect(result).toEqual({
        outcome: 'unavailable',
        code: 'forge-error',
        reason: 'forge repository is not configured or not valid',
      });
      expect(runGh).not.toHaveBeenCalled();
    }
  });
});

describe('GhReviewThreadHelperAdapter', () => {
  it('GhReviewThreadHelperAdapter refuses dot and dot-dot repository segments without invoking runGh', async () => {
    const invalid = { outcome: 'refused', code: 'invalid-input', reason: 'request is not valid' };
    for (const repository of DOT_REPOSITORIES) {
      const runGh = ghSpy();
      const adapter = new GhReviewThreadHelperAdapter({ runGh });
      const base = { repository, pullRequestNumber: 7, deadlineIso: DEADLINE };

      expect(await adapter.listReviewThreads(base)).toEqual(invalid);
      expect(await adapter.replyToReviewThread({ ...base, threadId: 'PRRT_1', body: 'done' })).toEqual(invalid);
      expect(await adapter.resolveReviewThread({ ...base, threadId: 'PRRT_1' })).toEqual(invalid);
      expect(runGh).not.toHaveBeenCalled();
    }
  });
});
