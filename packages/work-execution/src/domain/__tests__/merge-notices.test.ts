import { describe, expect, it } from 'vitest';

import {
  dueMergeNotification,
  firstMergeNoticeItems,
  isNewestEntryOfPull,
  mergeNotice,
  mergeNoticeSteps,
  type MergeNoticeItem,
} from '../merge-notices.js';
import type { MergeQueueEntryRecord } from '../merge-queue-records.js';

const ID = '01JC0000000000000000000001';
const LATER = '01JC0000000000000000000002';
const HEAD = '0123456789abcdef0123456789abcdef01234567';

function entry(changes: Partial<MergeQueueEntryRecord>): MergeQueueEntryRecord {
  return {
    version: 1, entryId: ID, repository: { owner: 'acme', repo: 'app' }, repoDigest: '0123456789ab',
    pullRequest: 7, headOid: HEAD, state: 'queued', reason: null, attempt: 0, notBeforeIso: null,
    enqueuedAtIso: '2027-01-01T10:00:00.000Z', enqueuedBy: 'cli', supersedes: null, runId: null,
    attemptId: null, workOrderId: null, tier: 1, verifiedHeadOid: null, verifiedBy: null,
    policyRevision: null, premergeReceiptHeadOid: null, veto: null, mergeCommitOid: null,
    mergedAtIso: null, revision: 1, ...changes,
  };
}

const none = { action: 'none' } as const;
const resolve = { action: 'resolve' } as const;
const raise = (summary: string, kind = 'merge-entry') => ({ action: 'raise', kind, summary }) as const;
const LEFT = `acme/app#7 left the merge queue without a merge (entry ${ID}).`;

describe('merge notices', () => {
  it.each([
    [entry({ state: 'queued' }), null, none],
    [entry({ state: 'updating' }), null, none],
    [entry({ state: 'awaiting-checks' }), null, none],
    [entry({ state: 'ready' }), null, none],
    [entry({ state: 'verifying' }), null, none],
    [entry({ state: 'vetoing' }), null, none],
    [entry({ state: 'merging' }), null, none],
    [entry({ state: 'superseded' }), null, none],
    [entry({ state: 'merged' }), 'merged', resolve],
    [entry({ state: 'dropped', reason: 'conflict' }), 'dropped', raise(LEFT)],
    [entry({ state: 'dropped', reason: 'checks' }), 'dropped', raise(LEFT)],
    [entry({ state: 'dropped', reason: 'forge-error-exhausted' }), 'forge-error-exhausted', raise(LEFT)],
    [entry({ state: 'dropped', reason: 'checks', runId: 'run-1' }), 'dropped', resolve],
    [entry({ state: 'dropped', reason: 'closed' }), 'dropped', resolve],
    [entry({ state: 'dropped', reason: 'operator-dropped' }), 'dropped', resolve],
    [entry({ state: 'parked', reason: 'checks' }), 'parked', raise(`acme/app#7 is parked in the merge queue (entry ${ID}).`)],
    [entry({ state: 'parked', reason: 'threads', runId: 'run-1' }), 'parked', raise(`acme/app#7 is parked in the merge queue (entry ${ID}).`)],
    [entry({ state: 'parked', reason: 'veto-hold' }), 'veto-hold', raise(`acme/app#7 is held for an operator in the merge queue (entry ${ID}).`, 'merge-held')],
  ])('reads event and text from the stored entry (%#)', (stored, event, notice) => {
    expect(dueMergeNotification(stored)).toBe(event);
    expect(mergeNotice(stored)).toEqual(notice);
  });

  it('only the newest entry of a pull request is the newest, in any order of the list', () => {
    const old = entry({});
    const successor = entry({ entryId: LATER });
    const again = entry({ entryId: '01JC0000000000000000000000', enqueuedAtIso: '2027-01-01T11:00:00.000Z' });
    const other = entry({ entryId: LATER, pullRequest: 8 });
    const elsewhere = entry({ entryId: LATER, repository: { owner: 'acme', repo: 'web' } });

    expect(isNewestEntryOfPull(old, [old, other, elsewhere])).toBe(true);
    expect(isNewestEntryOfPull(old, [successor, old])).toBe(false);
    expect(isNewestEntryOfPull(successor, [successor, old])).toBe(true);
    expect(isNewestEntryOfPull(successor, [again, old, successor])).toBe(false);
    expect(isNewestEntryOfPull(again, [again, old, successor])).toBe(true);
  });

  it('another spelling of the repository is the same pull request', () => {
    const successor = entry({ entryId: LATER, repository: { owner: 'Acme', repo: 'App' }, repoDigest: 'ba9876543210' });
    expect(isNewestEntryOfPull(entry({}), [entry({}), successor])).toBe(false);
  });

  const item = (key: string, state: MergeNoticeItem['state'] = 'told', ref = 'acme/app#7'): MergeNoticeItem => ({
    projectId: 'proj-1', ref, key, state,
  });
  const actions = (stored: MergeQueueEntryRecord[], items: MergeNoticeItem[]) =>
    mergeNoticeSteps(stored, items, 'proj-1').map((step) => `${step.action} ${step.item.ref} ${step.item.key}`);
  const parked = entry({ state: 'parked', reason: 'checks' });
  const PARKED = `parked:${ID}`;

  it.each([
    ['not told yet', [parked], [], [`raise acme/app#7 ${PARKED}`]],
    ['told', [parked], [item(PARKED)], []],
    ['not finished', [parked], [item(PARKED, 'unsettled')], [`raise acme/app#7 ${PARKED}`]],
    ['told for another reason', [parked], [item(`veto-hold:${ID}`)], [`raise acme/app#7 ${PARKED}`]],
    ['released', [entry({})], [item(PARKED)], [`close acme/app#7 ${PARKED}`]],
    ['replaced and not told anew', [parked, entry({ entryId: LATER })], [item(PARKED)], []],
    ['merged', [entry({ state: 'merged' })], [item(PARKED)], [`close acme/app#7 ${PARKED}`]],
    ['merged and never told', [entry({ state: 'merged' })], [], []],
    ['gone', [], [item(PARKED)], [`close acme/app#7 ${PARKED}`]],
    ['told in other letters', [parked], [item(PARKED, 'told', 'Acme/App#7')], []],
  ])('works out the step for an entry that is %s', (_, stored, items, expected) => {
    expect(actions(stored, items)).toEqual(expected);
  });

  it('raises the parked entries first, then the newest, and closes last', () => {
    const stored = [
      entry({ entryId: LATER, pullRequest: 8, state: 'dropped', reason: 'checks' }),
      parked,
      entry({ entryId: '01JC0000000000000000000003', pullRequest: 9, state: 'parked', reason: 'threads' }),
    ];
    expect(actions(stored, [item(`parked:${LATER}`, 'told', 'acme/app#1')]).map((step) => step.split(' ')[1])).toEqual([
      'acme/app#9', 'acme/app#7', 'acme/app#8', 'acme/app#1',
    ]);
  });

  it('remembers at first only the drops that would be announced', () => {
    const dropped = entry({ state: 'dropped', reason: 'checks' });
    const chosen = entry({ pullRequest: 8, state: 'dropped', reason: 'closed' });
    const waiting = entry({ pullRequest: 9, state: 'parked', reason: 'checks' });
    const first = firstMergeNoticeItems([dropped, chosen, waiting, entry({ pullRequest: 10, state: 'merged' })], 'proj-1');
    expect(first).toEqual([item(`dropped:${ID}`, 'seen')]);
  });
});
