import { types } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import { GhLandPullRequestMetaReadAdapter } from '../GhLandPullRequestMetaReadAdapter.adapter.js';

const KEY = { repositoryDigest: 'a'.repeat(64), pullRequest: 12 };
const GOOD = {
  number: 12,
  labels: [{ name: 'tier:2', color: 'fff', id: 'x' }],
  isDraft: false,
  headRefName: 'helper/x',
  baseRefName: 'main',
  isCrossRepository: false,
};

function make(stdout: string | (() => Promise<never>), exitCode = 0, stderr = '', timeoutMs?: number) {
  const runGh = vi.fn(async (_args: readonly string[], _t?: number) => {
    if (typeof stdout === 'function') return await stdout();
    return { exitCode, stdout, stderr };
  });
  const adapter = new GhLandPullRequestMetaReadAdapter({
    owner: 'example', repo: 'example', runGh, isProxy: (v) => types.isProxy(v), ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  return { adapter, runGh };
}

const reason = async (stdout: string, exitCode = 0) => {
  const r = await make(stdout, exitCode).adapter.read(KEY);
  return r.outcome === 'unavailable' ? r.reason : r.outcome;
};

describe('GhLandPullRequestMetaReadAdapter', () => {
  it('reads one pr view and reads only the name of each label', async () => {
    const { adapter, runGh } = make(JSON.stringify(GOOD));
    expect(await adapter.read(KEY)).toEqual({
      outcome: 'found',
      meta: { labels: ['tier:2'], isDraft: false, headBranch: 'helper/x', baseBranch: 'main', isForkPullRequest: false },
    });
    expect(runGh).toHaveBeenCalledTimes(1);
    const args = runGh.mock.calls[0]?.[0] as string[];
    expect(args.slice(0, 2)).toEqual(['pr', 'view']);
    expect(args).toContain('example/example');
    expect(args[args.length - 1]).toBe('number,labels,isDraft,headRefName,baseRefName,isCrossRepository');
  });
  it('refuses an answer for a different pull request', async () => {
    expect(await reason(JSON.stringify({ ...GOOD, number: 13 }))).toBe('meta-different-pr');
  });
  it('never reads absent labels, draft or fork flags as empty or false', async () => {
    const without = (key: keyof typeof GOOD) => Object.fromEntries(Object.entries(GOOD).filter(([name]) => name !== key));
    const noLabels = without('labels');
    const noDraft = without('isDraft');
    const noFork = without('isCrossRepository');
    expect(await reason(JSON.stringify(noLabels))).toBe('meta-labels-absent');
    expect(await reason(JSON.stringify({ ...GOOD, labels: null }))).toBe('meta-labels-absent');
    expect(await reason(JSON.stringify(noDraft))).toBe('meta-draft-absent');
    expect(await reason(JSON.stringify(noFork))).toBe('meta-fork-absent');
  });
  it('refuses an extra top-level key, bad labels, bad branches and unreadable output', async () => {
    expect(await reason(JSON.stringify({ ...GOOD, body: 'x' }))).toBe('meta-unreadable');
    expect(await reason(JSON.stringify({ ...GOOD, labels: ['tier:2'] }))).toBe('meta-unreadable');
    expect(await reason(JSON.stringify({ ...GOOD, labels: Array.from({ length: 65 }, () => ({ name: 'a' })) }))).toBe('meta-unreadable');
    expect(await reason(JSON.stringify({ ...GOOD, headRefName: '../x' }))).toBe('meta-unreadable');
    expect(await reason('not json')).toBe('meta-unreadable');
    expect(await reason('[]')).toBe('meta-unreadable');
    expect(await reason(' '.repeat(262_145))).toBe('meta-too-large');
  });
  it('maps gh failure, a missing pull request, a throw and a hang', async () => {
    expect(await reason('', 1)).toBe('meta-gh-failed');
    expect((await make('', 1, 'GraphQL: Could not resolve to a PullRequest with the number of 12. (repository.pullRequest)').adapter.read(KEY)).outcome).toBe('not-found');
    expect(await (await make(async () => { throw new Error('x'); }).adapter.read(KEY)).outcome).toBe('unavailable');
    const hang = await make(() => new Promise<never>(() => undefined), 0, '', 20).adapter.read(KEY);
    expect(hang).toEqual({ outcome: 'unavailable', reason: 'meta-timeout' });
  });
  it('is unavailable when not configured', async () => {
    const adapter = new GhLandPullRequestMetaReadAdapter({ owner: 'example', repo: 'example', isProxy: (v) => types.isProxy(v) });
    expect(await adapter.read(KEY)).toEqual({ outcome: 'unavailable', reason: 'meta-not-configured' });
  });
  it('writes nothing: only pr view is ever invoked', async () => {
    const { adapter, runGh } = make(JSON.stringify(GOOD));
    await adapter.read(KEY);
    for (const call of runGh.mock.calls) expect((call[0] as string[]).slice(0, 2)).toEqual(['pr', 'view']);
  });
});
