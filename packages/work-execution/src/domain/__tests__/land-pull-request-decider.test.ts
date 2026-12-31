import { describe, expect, it } from 'vitest';

import {
  decideLandPullRequest,
  type LandPullRequestFacts,
  type LandReceiptCheck,
  type LandRefusalReason,
} from '../land-pull-request-decider.js';

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const STEPS = ['mark-ready', 'post-premerge', 'enqueue'] as const;

function receipt(overrides: Partial<LandReceiptCheck> = {}): LandReceiptCheck {
  return { headSha: HEAD, tier: 2, outcome: 'satisfied', ...overrides };
}

function facts(overrides: Partial<LandPullRequestFacts> = {}): LandPullRequestFacts {
  return {
    expectedHeadSha: HEAD,
    liveHeadSha: HEAD,
    prState: 'open',
    isDraft: false,
    labels: ['tier:2'],
    receiptCheck: receipt(),
    premergePostedOnHead: true,
    alreadyEnqueuedOnHead: true,
    ...overrides,
  };
}

describe('decideLandPullRequest', () => {
  it('refuses moved head, missing or duplicate tier labels, missing or failed receipts, and unknown forge state', () => {
    const cases: readonly (readonly [string, LandPullRequestFacts, LandRefusalReason])[] = [
      ['short expected head', facts({ expectedHeadSha: 'a'.repeat(39) }), 'invalid-input'],
      ['non-hex expected head', facts({ expectedHeadSha: `${'g'.repeat(39)}a` }), 'invalid-input'],
      ['labels not an array', facts({ labels: 'tier:2' as unknown as readonly string[] }), 'invalid-input'],
      ['non-string label', facts({ labels: ['tier:2', 7] as unknown as readonly string[] }), 'invalid-input'],
      ['invalid input before unknown forge', facts({ expectedHeadSha: 'bad', prState: 'unknown' }), 'invalid-input'],
      ['unknown pr state', facts({ prState: 'unknown' }), 'forge-unknown'],
      ['null live head', facts({ liveHeadSha: null }), 'forge-unknown'],
      ['null draft flag', facts({ isDraft: null }), 'forge-unknown'],
      ['missing draft flag', facts({ isDraft: undefined }), 'forge-unknown'],
      ['missing premerge flag', facts({ premergePostedOnHead: undefined, alreadyEnqueuedOnHead: false }), 'invalid-input'],
      ['missing queue flag', facts({ alreadyEnqueuedOnHead: undefined }), 'invalid-input'],
      ['text for a flag', facts({ alreadyEnqueuedOnHead: 'no' as unknown as boolean }), 'invalid-input'],
      ['closed pr without a head', facts({ prState: 'closed', liveHeadSha: null }), 'forge-unknown'],
      ['merged pr with a moved head', facts({ prState: 'merged', liveHeadSha: OTHER_HEAD }), 'pr-not-open'],
      [
        'unknown forge before head and label refusals',
        facts({ prState: 'unknown', liveHeadSha: OTHER_HEAD, labels: ['tier:1', 'tier:2'] }),
        'forge-unknown',
      ],
      ['merged pr', facts({ prState: 'merged' }), 'pr-not-open'],
      ['closed pr', facts({ prState: 'closed' }), 'pr-not-open'],
      ['moved head', facts({ liveHeadSha: OTHER_HEAD }), 'head-moved'],
      ['head moved before label refusal', facts({ liveHeadSha: OTHER_HEAD, labels: [] }), 'head-moved'],
      ['missing tier label', facts({ labels: ['kind:review'] }), 'missing-tier-label'],
      ['duplicate tier labels', facts({ labels: ['tier:2', 'tier:1'] }), 'multiple-tier-labels'],
      ['duplicate identical tier labels', facts({ labels: ['tier:2', 'tier:2'] }), 'multiple-tier-labels'],
      [
        'duplicate labels before receipt refusal',
        facts({ labels: ['tier:1', 'tier:2'], receiptCheck: receipt({ outcome: 'failed' }) }),
        'multiple-tier-labels',
      ],
      ['invalid tier label', facts({ labels: ['tier:3'] }), 'invalid-tier-label'],
      ['empty tier label', facts({ labels: ['tier:'] }), 'invalid-tier-label'],
      ['padded tier label', facts({ labels: ['tier:02'] }), 'invalid-tier-label'],
      ['tier label with a line break', facts({ labels: ['tier:2\n'] }), 'missing-tier-label'],
      ['suffixed tier label', facts({ labels: ['tier:2-ready'] }), 'invalid-tier-label'],
      ['no receipt judgement', facts({ receiptCheck: null }), 'missing-receipt'],
      ['unknown receipt outcome', facts({ receiptCheck: receipt({ outcome: 'unknown' }) }), 'missing-receipt'],
      ['missing receipt outcome', facts({ receiptCheck: receipt({ outcome: 'missing' }) }), 'missing-receipt'],
      ['receipt for another head', facts({ receiptCheck: receipt({ headSha: OTHER_HEAD }) }), 'missing-receipt'],
      [
        'failed receipt for another head',
        facts({ receiptCheck: receipt({ headSha: OTHER_HEAD, outcome: 'failed' }) }),
        'missing-receipt',
      ],
      ['receipt for another tier', facts({ receiptCheck: receipt({ tier: 1 }) }), 'missing-receipt'],
      [
        'failed receipt for another tier',
        facts({ receiptCheck: receipt({ tier: 1, outcome: 'failed' }) }),
        'missing-receipt',
      ],
      ['failed receipt', facts({ receiptCheck: receipt({ outcome: 'failed' }) }), 'receipt-failed'],
      [
        'tier 0 requires a satisfied judgement',
        facts({ labels: ['tier:0'], receiptCheck: receipt({ tier: 0, outcome: 'missing' }) }),
        'missing-receipt',
      ],
      [
        'unrecognized receipt outcome',
        facts({ receiptCheck: receipt({ outcome: 'stale' as unknown as LandReceiptCheck['outcome'] }) }),
        'missing-receipt',
      ],
      [
        'unrecognized receipt outcome never enqueues',
        facts({
          receiptCheck: receipt({ outcome: 'stale' as unknown as LandReceiptCheck['outcome'] }),
          alreadyEnqueuedOnHead: false,
        }),
        'missing-receipt',
      ],
      [
        'receipt judgement that is not an object',
        facts({ receiptCheck: 'satisfied' as unknown as LandReceiptCheck }),
        'missing-receipt',
      ],
    ];

    for (const [name, input, reason] of cases) {
      expect(decideLandPullRequest(input), name).toEqual({ outcome: 'refused', reason });
    }
  });

  it('emits ordered idempotent steps (mark-ready, post-premerge, enqueue) without any direct merge step', () => {
    const pending = facts({ isDraft: true, premergePostedOnHead: false, alreadyEnqueuedOnHead: false });
    expect(decideLandPullRequest(pending)).toEqual({
      outcome: 'proceed',
      tier: 2,
      headSha: HEAD,
      steps: ['mark-ready', 'post-premerge', 'enqueue'],
    });
    expect(decideLandPullRequest(facts({ isDraft: false, premergePostedOnHead: false, alreadyEnqueuedOnHead: false })))
      .toMatchObject({ outcome: 'proceed', steps: ['post-premerge', 'enqueue'] });
    expect(decideLandPullRequest(facts({ isDraft: false, premergePostedOnHead: true, alreadyEnqueuedOnHead: false })))
      .toMatchObject({ outcome: 'proceed', steps: ['enqueue'] });
    expect(decideLandPullRequest(facts({ isDraft: true, premergePostedOnHead: true, alreadyEnqueuedOnHead: true })))
      .toMatchObject({ outcome: 'proceed', steps: ['mark-ready'] });
    expect(decideLandPullRequest(facts())).toEqual({
      outcome: 'proceed',
      tier: 2,
      headSha: HEAD,
      steps: [],
    });
    expect(decideLandPullRequest(facts({
      expectedHeadSha: HEAD.toUpperCase(),
      liveHeadSha: HEAD.toUpperCase(),
      receiptCheck: receipt({ headSha: HEAD.toUpperCase() }),
    }))).toEqual({ outcome: 'proceed', tier: 2, headSha: HEAD, steps: [] });
    expect(decideLandPullRequest(facts({
      labels: ['tier:0'],
      receiptCheck: receipt({ tier: 0 }),
    }))).toEqual({ outcome: 'proceed', tier: 0, headSha: HEAD, steps: [] });

    const first = decideLandPullRequest(pending);
    if (first.outcome !== 'proceed') throw new Error('expected proceed');
    const applied = decideLandPullRequest(facts({
      isDraft: !first.steps.includes('mark-ready'),
      premergePostedOnHead: first.steps.includes('post-premerge'),
      alreadyEnqueuedOnHead: first.steps.includes('enqueue'),
    }));
    expect(decideLandPullRequest(pending)).toEqual(first);
    expect(applied).toEqual({ outcome: 'proceed', tier: 2, headSha: HEAD, steps: [] });

    for (const tier of [0, 1, 2] as const) {
      for (const isDraft of [true, false]) {
        for (const premergePostedOnHead of [true, false]) {
          for (const alreadyEnqueuedOnHead of [true, false]) {
            const decision = decideLandPullRequest(facts({
              labels: [`tier:${tier}`],
              receiptCheck: receipt({ tier }),
              isDraft,
              premergePostedOnHead,
              alreadyEnqueuedOnHead,
            }));
            expect(decision.outcome).toBe('proceed');
            if (decision.outcome !== 'proceed') continue;
            expect(decision.steps.every((step) => (STEPS as readonly string[]).includes(step))).toBe(true);
            expect(decision.steps).toEqual([
              ...(isDraft ? ['mark-ready'] : []),
              ...(premergePostedOnHead ? [] : ['post-premerge']),
              ...(alreadyEnqueuedOnHead ? [] : ['enqueue']),
            ]);
          }
        }
      }
    }
  });
});
