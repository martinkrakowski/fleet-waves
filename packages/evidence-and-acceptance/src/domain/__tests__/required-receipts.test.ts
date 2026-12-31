import { describe, expect, it } from 'vitest';

import {
  DEFAULT_RECEIPT_POLICY,
  evaluateRequiredReceipts,
  requiredReceipts,
  type ObservedReviewReceipt,
  type RequiredReceiptSpec,
  type ReviewReceiptKind,
  type ReviewSeatClass,
  type ReviewTier,
} from '../required-receipts.js';

const HEAD = '1111111111111111111111111111111111111111';
const OTHER_HEAD = '2222222222222222222222222222222222222222';

function receipt(overrides: Partial<ObservedReviewReceipt> = {}): ObservedReviewReceipt {
  return {
    kind: 'code-review',
    seatClass: 'standard',
    headSha: HEAD,
    verdict: 'pass',
    ...overrides,
  };
}

const CASES: ReadonlyArray<{
  readonly tier: ReviewTier;
  readonly kind: ReviewReceiptKind;
  readonly isChainHead: boolean;
  readonly expected: readonly RequiredReceiptSpec[];
}> = [
  { tier: 0, kind: 'brief-check', isChainHead: false, expected: [] },
  { tier: 0, kind: 'brief-check', isChainHead: true, expected: [] },
  { tier: 0, kind: 'code-review', isChainHead: false, expected: [] },
  { tier: 0, kind: 'code-review', isChainHead: true, expected: [] },
  { tier: 0, kind: 'pre-merge', isChainHead: false, expected: [] },
  { tier: 0, kind: 'pre-merge', isChainHead: true, expected: [] },
  {
    tier: 1,
    kind: 'brief-check',
    isChainHead: false,
    expected: [{ kind: 'brief-check', seatClass: 'standard' }],
  },
  {
    tier: 1,
    kind: 'brief-check',
    isChainHead: true,
    expected: [{ kind: 'brief-check', seatClass: 'standard' }],
  },
  {
    tier: 1,
    kind: 'code-review',
    isChainHead: false,
    expected: [{ kind: 'code-review', seatClass: 'standard' }],
  },
  {
    tier: 1,
    kind: 'code-review',
    isChainHead: true,
    expected: [{ kind: 'code-review', seatClass: 'standard' }],
  },
  {
    tier: 1,
    kind: 'pre-merge',
    isChainHead: false,
    expected: [{ kind: 'pre-merge', seatClass: 'standard' }],
  },
  {
    tier: 1,
    kind: 'pre-merge',
    isChainHead: true,
    expected: [{ kind: 'pre-merge', seatClass: 'standard' }],
  },
  {
    tier: 2,
    kind: 'brief-check',
    isChainHead: false,
    expected: [{ kind: 'brief-check', seatClass: 'deep' }],
  },
  {
    tier: 2,
    kind: 'brief-check',
    isChainHead: true,
    expected: [{ kind: 'brief-check', seatClass: 'deep' }],
  },
  {
    tier: 2,
    kind: 'code-review',
    isChainHead: false,
    expected: [{ kind: 'code-review', seatClass: 'standard' }],
  },
  {
    tier: 2,
    kind: 'code-review',
    isChainHead: true,
    expected: [{ kind: 'code-review', seatClass: 'standard' }],
  },
  {
    tier: 2,
    kind: 'pre-merge',
    isChainHead: false,
    expected: [
      { kind: 'pre-merge', seatClass: 'standard' },
      { kind: 'pre-merge', seatClass: 'deep' },
    ],
  },
  {
    tier: 2,
    kind: 'pre-merge',
    isChainHead: true,
    expected: [{ kind: 'pre-merge', seatClass: 'deep' }],
  },
];

describe('requiredReceipts', () => {
  it('returns required receipt specs per tier, kind, and chain-head and fails closed when unconfigured', () => {
    for (const entry of CASES) {
      expect(requiredReceipts(entry.tier, entry.kind, entry.isChainHead)).toEqual(entry.expected);
    }
    expect(DEFAULT_RECEIPT_POLICY.length).toBeGreaterThan(0);

    const missing = requiredReceipts(2, 'code-review', true, []);
    expect(missing).toEqual([{ kind: 'code-review', seatClass: 'deep' }]);

    const custom = [
      {
        tier: 2 as const,
        kind: 'code-review' as const,
        isChainHead: false,
        required: [{ kind: 'code-review' as const, seatClass: 'standard' as const }],
      },
      {
        tier: 2 as const,
        kind: 'code-review' as const,
        isChainHead: false,
        required: [{ kind: 'code-review' as const, seatClass: 'deep' as const }],
      },
    ];
    expect(requiredReceipts(2, 'code-review', false, custom)).toEqual([
      { kind: 'code-review', seatClass: 'standard' },
      { kind: 'code-review', seatClass: 'deep' },
    ]);
  });

  it('rejects stale-head, missing-class and failed receipts without letting a pass hide a failure', () => {
    const standard: readonly RequiredReceiptSpec[] = [{ kind: 'code-review', seatClass: 'standard' }];

    const stale = evaluateRequiredReceipts(standard, [receipt({ headSha: OTHER_HEAD })], HEAD);
    expect(stale).toEqual({
      satisfied: false,
      missing: standard,
      reason: 'missing-receipts',
    });

    const missingClass = evaluateRequiredReceipts(
      standard,
      [receipt({ seatClass: 'deep' satisfies ReviewSeatClass })],
      HEAD,
    );
    expect(missingClass).toEqual({
      satisfied: false,
      missing: standard,
      reason: 'missing-receipts',
    });

    const failed = evaluateRequiredReceipts(standard, [receipt({ verdict: 'fail' })], HEAD);
    expect(failed).toEqual({
      satisfied: false,
      missing: standard,
      reason: 'failed-receipts',
    });

    const passAndFail = evaluateRequiredReceipts(
      standard,
      [receipt({ verdict: 'pass' }), receipt({ verdict: 'fail' })],
      HEAD,
    );
    expect(passAndFail).toEqual({
      satisfied: false,
      missing: standard,
      reason: 'failed-receipts',
    });

    const unknownVerdict = evaluateRequiredReceipts(
      standard,
      [receipt({ verdict: 'other' as ObservedReviewReceipt['verdict'] })],
      HEAD,
    );
    expect(unknownVerdict).toEqual({
      satisfied: false,
      missing: standard,
      reason: 'failed-receipts',
    });

    const invalidHead = evaluateRequiredReceipts(standard, [receipt()], 'not-a-sha');
    expect(invalidHead).toEqual({
      satisfied: false,
      missing: standard,
      reason: 'invalid-head',
    });

    const invalidInput = evaluateRequiredReceipts(
      standard,
      [{ kind: 'code-review', seatClass: 'standard', headSha: HEAD } as unknown as ObservedReviewReceipt],
      HEAD,
    );
    expect(invalidInput).toEqual({
      satisfied: false,
      missing: standard,
      reason: 'invalid-input',
    });

    const notAList = evaluateRequiredReceipts(
      standard,
      'nope' as unknown as readonly ObservedReviewReceipt[],
      HEAD,
    );
    expect(notAList).toEqual({
      satisfied: false,
      missing: standard,
      reason: 'invalid-input',
    });

    const badRequired = evaluateRequiredReceipts(
      'nope' as unknown as readonly RequiredReceiptSpec[],
      [receipt()],
      HEAD,
    );
    expect(badRequired).toEqual({
      satisfied: false,
      missing: [],
      reason: 'invalid-input',
    });

    const badRequiredEntry = evaluateRequiredReceipts(
      [{ kind: 'code-review' } as unknown as RequiredReceiptSpec],
      [receipt()],
      HEAD,
    );
    expect(badRequiredEntry).toEqual({
      satisfied: false,
      missing: [],
      reason: 'invalid-input',
    });

    const passing = evaluateRequiredReceipts(standard, [receipt()], HEAD.toUpperCase());
    expect(passing).toEqual({ satisfied: true, missing: [] });
  });

  it('accepts a pass beside an unanswered review and refuses an unanswered review alone', () => {
    const required: readonly RequiredReceiptSpec[] = [
      { kind: 'code-review', seatClass: 'standard' },
      { kind: 'pre-merge', seatClass: 'deep' },
    ];

    const passBesideUnknown = evaluateRequiredReceipts(
      required,
      [
        receipt({ verdict: 'unknown' }),
        receipt({ verdict: 'pass' }),
        receipt({ kind: 'pre-merge', seatClass: 'deep', verdict: 'pass' }),
      ],
      HEAD,
    );
    expect(passBesideUnknown).toEqual({ satisfied: true, missing: [] });

    const unknownAlone = evaluateRequiredReceipts(
      [
        { kind: 'code-review', seatClass: 'standard' },
        { kind: 'pre-merge', seatClass: 'deep' },
      ],
      [
        receipt({ verdict: 'unknown' }),
        receipt({ kind: 'pre-merge', seatClass: 'deep', verdict: 'pass' }),
      ],
      HEAD,
    );
    expect(unknownAlone).toEqual({
      satisfied: false,
      missing: [{ kind: 'code-review', seatClass: 'standard' }],
      reason: 'missing-receipts',
    });
  });
});
