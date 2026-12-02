// H21: the orphan mark verifies the head, comments once, labels, and never closes.
import { describe, expect, it } from 'vitest';

import { orphanCommentOf, PullRequestOrphanMarkAdapter } from '../PullRequestOrphanMarkAdapter.adapter.js';
import { OrphanPullRequestNoticeAdapter } from '../OrphanPullRequestNoticeAdapter.adapter.js';
import { OPEN_PULL_REQUEST_HEADS_JQ, parseOpenPullRequestHeads } from '../ForgeReadAdapter.adapter.js';

const HEAD = 'fleet/run-01M8FT9GBQHY1HS152SX1ETR8T';

function harness(view: { state?: string; headRefName?: string; labels?: string[]; comments?: string[] } | 'fail', failOn: string | null = null) {
  const calls: string[][] = [];
  const adapter = new PullRequestOrphanMarkAdapter({
    owner: 'o',
    repo: 'r',
    runGh: async (args) => {
      calls.push([...args]);
      if (args[0] === 'pr' && args[1] === 'view') {
        if (view === 'fail') {
          return { exitCode: 1, stdout: '', stderr: '' };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            state: view.state ?? 'OPEN',
            headRefName: view.headRefName ?? HEAD,
            labels: (view.labels ?? []).map((name) => ({ name })),
            comments: (view.comments ?? []).map((body) => ({ body })),
          }),
          stderr: '',
        };
      }
      return { exitCode: failOn !== null && args.includes(failOn) ? 1 : 0, stdout: '', stderr: '' };
    },
  });
  return { adapter, calls };
}

const request = { number: 1428, expectedHeadRef: HEAD, cause: 'run-stopped' as const, successorPrNumber: null };

describe('PullRequestOrphanMarkAdapter', () => {
  it('comments once, labels, and never issues a close', async () => {
    const { adapter, calls } = harness({});
    expect(await adapter.markOrphanPullRequest(request)).toEqual({ outcome: 'marked' });
    const verbs = calls.map((call) => call.slice(0, 2).join(' '));
    expect(verbs).toEqual(['pr view', 'label create', 'pr comment', 'pr edit']);
    expect(calls.flat()).not.toContain('close');
    expect(calls.find((call) => call[1] === 'edit')).toContain('orphaned');
  });

  it('is idempotent: a pull request that already carries the label is left alone', async () => {
    const { adapter, calls } = harness({ labels: ['orphaned'] });
    expect(await adapter.markOrphanPullRequest(request)).toEqual({ outcome: 'already-marked' });
    expect(calls).toHaveLength(1);
  });

  it('uses the superseded label and links the new pull request', async () => {
    const { adapter, calls } = harness({});
    await adapter.markOrphanPullRequest({ ...request, cause: 'run-superseded', successorPrNumber: 1570 });
    const comment = calls.find((call) => call[1] === 'comment')!;
    expect(comment.join(' ')).toContain('#1570');
    expect(calls.find((call) => call[1] === 'edit')).toContain('superseded');
  });

  it('refuses a closed pull request, a changed head and an unreadable view without writing', async () => {
    for (const [view, reason] of [
      [{ state: 'CLOSED' }, 'not-open'],
      [{ headRefName: 'other' }, 'head-changed'],
      ['fail', 'view-failed'],
    ] as const) {
      const { adapter, calls } = harness(view);
      expect(await adapter.markOrphanPullRequest(request)).toEqual({ outcome: 'refused', reason });
      expect(calls).toHaveLength(1);
    }
  });

  it('a failed comment leaves the label off so the next pass retries', async () => {
    const { adapter, calls } = harness({}, 'comment');
    expect(await adapter.markOrphanPullRequest(request)).toEqual({ outcome: 'refused', reason: 'comment-failed' });
    expect(calls.some((call) => call[1] === 'edit')).toBe(false);
  });

  it('a label failure after the comment does not repeat the comment on the next attempt', async () => {
    const first = harness({}, 'edit');
    expect(await first.adapter.markOrphanPullRequest(request)).toEqual({ outcome: 'refused', reason: 'label-failed' });
    const posted = first.calls.find((call) => call[1] === 'comment')!;
    const body = posted[posted.indexOf('--body') + 1]!;
    const retry = harness({ comments: [body] });
    expect(await retry.adapter.markOrphanPullRequest(request)).toEqual({ outcome: 'marked' });
    expect(retry.calls.some((call) => call[1] === 'comment')).toBe(false);
    expect(retry.calls.find((call) => call[1] === 'edit')).toContain('orphaned');
  });

  it('starts no further forge call once the absolute deadline has passed', async () => {
    const calls: string[][] = [];
    let now = 0;
    const adapter = new PullRequestOrphanMarkAdapter({
      owner: 'o',
      repo: 'r',
      nowMs: () => now,
      runGh: async (args) => {
        calls.push([...args]);
        if (args[1] === 'view') {
          now = 500;
          return { exitCode: 0, stdout: JSON.stringify({ state: 'OPEN', headRefName: HEAD, labels: [], comments: [] }), stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    expect(await adapter.markOrphanPullRequest({ ...request, deadlineAtMs: 400 })).toEqual({ outcome: 'refused', reason: 'comment-failed' });
    expect(calls.map((call) => call[1])).toEqual(['view']);
  });

  it('refuses an unconfigured forge and a bad number', async () => {
    expect(await new PullRequestOrphanMarkAdapter({}).markOrphanPullRequest(request)).toEqual({ outcome: 'refused', reason: 'forge-not-configured' });
    const { adapter } = harness({});
    expect(await adapter.markOrphanPullRequest({ ...request, number: 0 })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
  });

  it('composes comment text from the cause only, neutral and without ids', () => {
    for (const cause of ['run-stopped', 'run-unknown', 'run-merged-pr-open', 'run-superseded'] as const) {
      const text = orphanCommentOf(cause, null);
      expect(text).not.toMatch(/run-0|wo-|secret/i);
      expect(text.length).toBeLessThan(260);
    }
  });
});

describe('OrphanPullRequestNoticeAdapter', () => {
  it('records one pr-subject item and lists/clears by number for its own repository only', async () => {
    const bodies: unknown[] = [];
    const adapter = new OrphanPullRequestNoticeAdapter(
      { projectId: 'fleet-v2', owner: 'o', repo: 'r' },
      {
        recordAttentionItem: async (body) => {
          bodies.push(body);
          return { outcome: 'raised' };
        },
        clearAttentionItem: async () => ({ outcome: 'cleared' }),
        listAttentionItems: async () => ({
          items: [
            { item: { kind: 'conductor-orphan-pr', projectId: 'fleet-v2', subject: { kind: 'pr', ref: 'o/r#12' } } },
            { item: { kind: 'conductor-orphan-pr', projectId: 'fleet-v2', subject: { kind: 'pr', ref: 'x/y#13' } } },
            { item: { kind: 'conductor-stall', projectId: 'fleet-v2', subject: { kind: 'run', ref: 'run-1' } } },
          ],
        }),
      },
    );
    expect(await adapter.raiseOrphanPullRequestNotice({ number: 12, cause: 'run-stopped', runId: 'run-01M8FT9GBQHY1HS152SX1ETR8T', workOrderId: null })).toEqual({ outcome: 'raised' });
    expect(bodies[0]).toMatchObject({ kind: 'conductor-orphan-pr', subject: { kind: 'pr', ref: 'o/r#12' }, workOrderId: 'unknown' });
    expect(await adapter.listOpenOrphanPullRequestNotices()).toEqual({ outcome: 'found', numbers: [12] });
    expect(await adapter.clearOrphanPullRequestNotice(12)).toEqual({ outcome: 'cleared' });
    expect(await adapter.raiseOrphanPullRequestNotice({ number: 12, cause: 'bogus' as never, runId: null, workOrderId: null })).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(await new OrphanPullRequestNoticeAdapter({ projectId: 'fleet-v2', owner: 'o', repo: 'r' }).listOpenOrphanPullRequestNotices()).toEqual({ outcome: 'unavailable' });
  });
});

describe('parseOpenPullRequestHeads', () => {
  it('parses one object per line and keeps only same-repository pulls (the jq filter)', () => {
    expect(OPEN_PULL_REQUEST_HEADS_JQ).toContain('head.repo.full_name == .base.repo.full_name');
    const out = parseOpenPullRequestHeads(
      ['{"number":1,"head":{"ref":"fleet/run-1"},"base":{"ref":"main"}}', '{"number":2,"head":{"ref":"salvage/fc8h"},"base":{"ref":"main"}}', ''].join('\n'),
    );
    expect(out).toEqual({
      outcome: 'listed',
      pullRequests: [
        { number: 1, headRef: 'fleet/run-1', baseRef: 'main' },
        { number: 2, headRef: 'salvage/fc8h', baseRef: 'main' },
      ],
    });
    expect(parseOpenPullRequestHeads('')).toEqual({ outcome: 'listed', pullRequests: [] });
  });

  it('one bad line makes the whole answer unavailable, never a shorter list', () => {
    for (const bad of ['not json', '[]', '{"number":"1","head":{"ref":"a"},"base":{"ref":"main"}}', '{"number":1,"head":{"ref":"a b"},"base":{"ref":"main"}}']) {
      expect(parseOpenPullRequestHeads(`{"number":1,"head":{"ref":"a"},"base":{"ref":"main"}}\n${bad}`).outcome).toBe('unavailable');
    }
  });
});
