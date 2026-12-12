import { describe, expect, it } from 'vitest';

import {
  GhLandingReviewNoticeAdapter,
  LANDING_REVIEW_REQUESTED_COMMENT,
  NEEDS_RE_REVIEW_LABEL,
  landingReviewMarker,
} from '../GhLandingReviewNoticeAdapter.adapter.js';

const HEAD = 'a'.repeat(40);
const request = { pullRequest: 77, headOid: HEAD };

function harness(view: { state?: string; headRefOid?: string; labels?: string[]; comments?: string[]; author?: string } | 'fail' | 'junk', failOn: string | null = null) {
  const calls: string[][] = [];
  const adapter = new GhLandingReviewNoticeAdapter({
    owner: 'o',
    repo: 'r',
    authorLogin: 'poster-bot',
    runGh: async (args) => {
      calls.push([...args]);
      if (args[0] === 'pr' && args[1] === 'view') {
        if (view === 'fail') {
          return { exitCode: 1, stdout: '', stderr: '' };
        }
        if (view === 'junk') {
          return { exitCode: 0, stdout: '{not json', stderr: '' };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            state: view.state ?? 'OPEN',
            headRefOid: view.headRefOid ?? HEAD,
            labels: (view.labels ?? []).map((name) => ({ name })),
            comments: (view.comments ?? []).map((body) => ({ body, author: { login: view.author ?? 'poster-bot' } })),
          }),
          stderr: '',
        };
      }
      return { exitCode: failOn !== null && args.includes(failOn) ? 1 : 0, stdout: '', stderr: '' };
    },
  });
  return { adapter, calls };
}

describe('GhLandingReviewNoticeAdapter', () => {
  it('posts the fixed neutral comment with the marker, once', async () => {
    const { adapter, calls } = harness({});
    expect(await adapter.postReviewRequestedComment(request)).toEqual({ outcome: 'done' });
    const comment = calls.find((call) => call[1] === 'comment');
    expect(comment?.[comment.indexOf('--body') + 1]).toBe(`${LANDING_REVIEW_REQUESTED_COMMENT}\n\n${landingReviewMarker(HEAD)}`);
    expect(LANDING_REVIEW_REQUESTED_COMMENT).toBe('The head changed since review; a fresh review is requested.');
  });

  it('keeps the comment text free of review kinds, paths and refusal words', () => {
    const text = `${LANDING_REVIEW_REQUESTED_COMMENT}${landingReviewMarker(HEAD)}`.toLowerCase();
    for (const word of ['fable', 'luna', 'recheck', 'pass', 'path', 'carry', 'refus', 'chain']) {
      expect(text).not.toContain(word);
    }
  });

  it('finds the marker and posts nothing again', async () => {
    const { adapter, calls } = harness({ comments: [`x\n${landingReviewMarker(HEAD)}`] });
    expect(await adapter.postReviewRequestedComment(request)).toEqual({ outcome: 'already-done' });
    expect(calls.some((call) => call[1] === 'comment')).toBe(false);
  });

  it('counts the marker only when the comment was written by the configured account', async () => {
    const { adapter, calls } = harness({ author: 'someone-else', comments: [landingReviewMarker(HEAD)] });
    expect(await adapter.postReviewRequestedComment(request)).toEqual({ outcome: 'done' });
    expect(calls.some((call) => call[1] === 'comment')).toBe(true);
  });

  it('refuses without a configured author account, and the marker names the full head', async () => {
    const unbound = new GhLandingReviewNoticeAdapter({ owner: 'o', repo: 'r', runGh: async () => ({ exitCode: 0, stdout: '', stderr: '' }) });
    expect(await unbound.postReviewRequestedComment(request)).toEqual({ outcome: 'refused', reason: 'forge-not-configured' });
    expect(landingReviewMarker(HEAD)).toContain(HEAD);
  });

  it('never forces the label: an existing label keeps its colour and description', async () => {
    const { adapter, calls } = harness({});
    await adapter.addNeedsReReviewLabel(request);
    expect(calls.flat()).not.toContain('--force');
    expect(calls.some((call) => call[1] === 'create')).toBe(true);
  });

  it('posts again for a new head: the marker names the head', async () => {
    const { adapter } = harness({ headRefOid: 'b'.repeat(40), comments: [landingReviewMarker(HEAD)] });
    expect(await adapter.postReviewRequestedComment({ ...request, headOid: 'b'.repeat(40) })).toEqual({ outcome: 'done' });
  });

  it('labels last and leaves a labelled pull request alone', async () => {
    const fresh = harness({});
    expect(await fresh.adapter.addNeedsReReviewLabel(request)).toEqual({ outcome: 'done' });
    expect(fresh.calls.find((call) => call[1] === 'edit')).toContain(NEEDS_RE_REVIEW_LABEL);
    const labelled = harness({ labels: [NEEDS_RE_REVIEW_LABEL] });
    expect(await labelled.adapter.addNeedsReReviewLabel(request)).toEqual({ outcome: 'already-done' });
    expect(labelled.calls.some((call) => call[1] === 'edit')).toBe(false);
  });

  it('refuses a closed pull request, a moved head, a failed or unreadable view, and a failed write', async () => {
    expect(await harness({ state: 'CLOSED' }).adapter.postReviewRequestedComment(request)).toEqual({ outcome: 'refused', reason: 'not-open' });
    expect(await harness({ headRefOid: 'c'.repeat(40) }).adapter.addNeedsReReviewLabel(request)).toEqual({ outcome: 'refused', reason: 'head-changed' });
    expect(await harness('fail').adapter.postReviewRequestedComment(request)).toEqual({ outcome: 'refused', reason: 'view-failed' });
    expect(await harness('junk').adapter.postReviewRequestedComment(request)).toEqual({ outcome: 'refused', reason: 'view-unreadable' });
    expect(await harness({}, 'comment').adapter.postReviewRequestedComment(request)).toEqual({ outcome: 'refused', reason: 'comment-failed' });
    expect(await harness({}, '--add-label').adapter.addNeedsReReviewLabel(request)).toEqual({ outcome: 'refused', reason: 'label-failed' });
  });

  it('refuses an invalid request and an unconfigured forge without a call, and never closes or merges', async () => {
    const { adapter, calls } = harness({});
    for (const bad of [{ pullRequest: 0, headOid: HEAD }, { pullRequest: 1, headOid: 'xyz' }, { pullRequest: 1.5, headOid: HEAD }]) {
      expect((await adapter.postReviewRequestedComment(bad)).outcome).toBe('refused');
    }
    expect(calls.length).toBe(0);
    const unbound = new GhLandingReviewNoticeAdapter({ owner: 'o', repo: 'r', authorLogin: 'poster-bot' });
    expect(await unbound.addNeedsReReviewLabel(request)).toEqual({ outcome: 'refused', reason: 'forge-not-configured' });
    await adapter.postReviewRequestedComment(request);
    await adapter.addNeedsReReviewLabel(request);
    expect(calls.flat()).not.toContain('close');
    expect(calls.flat()).not.toContain('merge');
  });

  it('refuses once the deadline has passed and never throws when the runner throws', async () => {
    const late = new GhLandingReviewNoticeAdapter({ owner: 'o', repo: 'r', authorLogin: 'poster-bot', runGh: async () => ({ exitCode: 0, stdout: '', stderr: '' }), nowMs: () => 10 });
    expect((await late.postReviewRequestedComment({ ...request, deadlineAtMs: 5 })).outcome).toBe('refused');
    const boom = new GhLandingReviewNoticeAdapter({ owner: 'o', repo: 'r', authorLogin: 'poster-bot', runGh: async () => { throw new Error('x'); } });
    expect((await boom.addNeedsReReviewLabel(request)).outcome).toBe('refused');
  });
});
