import { describe, expect, it } from 'vitest';

import type { FindingDispositionRecord, ReviewFindingRecord, ReviewReceiptRecord } from '../evidence-records.js';
import { effectiveReviewReceipts, isReviewClearedByScope } from '../review-selection.js';

const HEAD = '1111111111111111111111111111111111111111';
const OTHER_HEAD = '2222222222222222222222222222222222222222';
const ASSESSMENT_ID = 'asm-1';

/** A read-only, independent review receipt of the assessment under test. */
function receipt(overrides: Partial<ReviewReceiptRecord> = {}): ReviewReceiptRecord {
  return {
    id: 'rr-1',
    assessmentId: ASSESSMENT_ID,
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD,
    reviewerModel: 'seat-a/reviewer',
    implementerModel: 'seat-b/implementer',
    readOnlyVerified: true,
    result: 'pass',
    findings: [],
    evidenceRef: 'ref-1',
    policyRevision: 'pol-1',
    completedAtIso: '2026-10-15T12:00:00.000Z',
    ...overrides,
  };
}

/** A blocking finding of one receipt. */
function finding(findingId: string, overrides: Partial<ReviewFindingRecord> = {}): ReviewFindingRecord {
  return {
    findingId,
    severity: 'major',
    summary: `summary for ${findingId}`,
    filePath: 'src/a.ts',
    line: 12,
    state: 'unresolved',
    dispositionReason: null,
    dispositionEvidenceRef: null,
    ...overrides,
  };
}

/** A disposition of one finding at the assessment's head. */
function disposition(
  findingId: string,
  overrides: Partial<FindingDispositionRecord> = {},
): FindingDispositionRecord {
  return {
    id: `fd-${findingId}`,
    assessmentId: ASSESSMENT_ID,
    findingId,
    candidateHeadSha: HEAD,
    state: 'out-of-scope',
    reason: 'the finding is not part of this lane',
    evidenceRef: 'evidence://scope',
    recordedBy: 'orchestrator',
    recordedAtIso: '2026-10-15T12:05:00.000Z',
    ...overrides,
  };
}

/** The assessment fields the function reads: the receipts, the supersessions and the dispositions. */
function assessment(
  reviewReceipts: readonly ReviewReceiptRecord[],
  overrides: {
    readonly supersededReviewReceiptIds?: readonly string[];
    readonly findingDispositions?: readonly FindingDispositionRecord[];
  } = {},
) {
  const supersededReviewReceipts = (overrides.supersededReviewReceiptIds ?? ['rr-1']).map((receiptId) => ({
    receiptId,
    supersedingReviewKey: `run/r0/code-review/0@aaaaaaaaaaaa/retry1`,
    recordedAtIso: '2026-10-15T12:01:00.000Z',
  }));
  return {
    id: ASSESSMENT_ID,
    projectId: 'proj-1',
    attemptId: 'att-1',
    implementerModel: 'seat-b/implementer',
    reviewReceipts,
    supersededReviewReceipts,
    findingDispositions: overrides.findingDispositions ?? [],
  };
}

/** The ids of the receipts still in effect, in recording order. */
function ids(receipts: readonly ReviewReceiptRecord[]): readonly string[] {
  return receipts.map((entry) => entry.id);
}

describe('effectiveReviewReceipts', () => {
  it('effectiveReviewReceipts: no superseded receipt returns the receipts unchanged', () => {
    const receipts = [
      receipt({ id: 'rr-1', result: 'fail', findings: [finding('rr-1:f-1')] }),
      receipt({ id: 'rr-2', result: 'fail', findings: [finding('rr-2:f-1')] }),
    ];
    expect(ids(effectiveReviewReceipts(assessment(receipts, { supersededReviewReceiptIds: [] })))).toEqual([
      'rr-1',
      'rr-2',
    ]);
    expect(ids(effectiveReviewReceipts({ reviewReceipts: receipts }))).toEqual(['rr-1', 'rr-2']);
  });

  it('effectiveReviewReceipts: a later passing receipt for the same head and kind drops the superseded one', () => {
    const superseded = receipt({ id: 'rr-1', result: 'fail', findings: [finding('rr-1:f-1')] });
    const later = receipt({ id: 'rr-2', result: 'pass' });
    expect(ids(effectiveReviewReceipts(assessment([superseded, later])))).toEqual(['rr-2']);
  });

  it('effectiveReviewReceipts: a later pass on another head or kind keeps the superseded one', () => {
    const superseded = receipt({ id: 'rr-1', result: 'fail', findings: [finding('rr-1:f-1')] });
    const otherHead = receipt({ id: 'rr-2', result: 'pass', candidateHeadSha: OTHER_HEAD });
    expect(ids(effectiveReviewReceipts(assessment([superseded, otherHead])))).toEqual(['rr-1', 'rr-2']);
    const otherKind = receipt({ id: 'rr-3', result: 'pass', kind: 'brief-check' });
    expect(ids(effectiveReviewReceipts(assessment([superseded, otherKind])))).toEqual(['rr-1', 'rr-3']);
  });

  it('effectiveReviewReceipts: a later pass that is not read-only verified keeps the superseded one', () => {
    const superseded = receipt({ id: 'rr-1', result: 'fail', findings: [finding('rr-1:f-1')] });
    const unverified = receipt({ id: 'rr-2', result: 'pass', readOnlyVerified: false });
    expect(ids(effectiveReviewReceipts(assessment([superseded, unverified])))).toEqual(['rr-1', 'rr-2']);
  });

  it('effectiveReviewReceipts: a later fail with only minor or nit findings drops the superseded one', () => {
    const superseded = receipt({ id: 'rr-1', result: 'fail', findings: [finding('rr-1:f-1')] });
    const minorFail = receipt({
      id: 'rr-2',
      result: 'fail',
      findings: [finding('rr-2:f-1', { severity: 'minor' }), finding('rr-2:f-2', { severity: 'nit' })],
    });
    expect(ids(effectiveReviewReceipts(assessment([superseded, minorFail])))).toEqual(['rr-2']);
  });

  it('effectiveReviewReceipts: an out-of-scope finding held by exactly one receipt drops the superseded one', () => {
    const superseded = receipt({ id: 'rr-1', result: 'fail', findings: [finding('rr-1:f-1')] });
    const later = receipt({ id: 'rr-2', result: 'fail', findings: [finding('rr-2:f-1')] });
    const record = assessment([superseded, later], { findingDispositions: [disposition('rr-2:f-1')] });
    expect(ids(effectiveReviewReceipts(record))).toEqual(['rr-2']);
  });

  it('effectiveReviewReceipts: an out-of-scope finding id held by two receipts keeps the superseded one', () => {
    const superseded = receipt({ id: 'rr-1', result: 'fail', findings: [finding('rr-1:f-1')] });
    // The same finding id is raised by two receipts: the disposition names an
    // id that no longer belongs to one receipt alone, so it resolves nothing.
    const later = receipt({ id: 'rr-2', result: 'fail', findings: [finding('rr-2:f-1')] });
    const secondHolder = receipt({ id: 'rr-3', result: 'fail', findings: [finding('rr-2:f-1')] });
    const record = assessment([superseded, later, secondHolder], {
      findingDispositions: [disposition('rr-2:f-1')],
    });
    expect(ids(effectiveReviewReceipts(record))).toEqual(['rr-1', 'rr-2', 'rr-3']);
  });

  it('effectiveReviewReceipts: a later receipt that is itself superseded never clears an earlier one', () => {
    const superseded = receipt({ id: 'rr-1', result: 'fail', findings: [finding('rr-1:f-1')] });
    const laterButSuperseded = receipt({ id: 'rr-2', result: 'pass' });
    const record = assessment([superseded, laterButSuperseded], { supersededReviewReceiptIds: ['rr-1', 'rr-2'] });
    expect(ids(effectiveReviewReceipts(record))).toEqual(['rr-1', 'rr-2']);
  });

  it('effectiveReviewReceipts: recording order decides which receipt is later', () => {
    // The pass is recorded first and completes last: recording order decides,
    // never `completedAtIso`, so the superseded receipt keeps blocking.
    const laterButFirst = receipt({
      id: 'rr-2',
      result: 'pass',
      completedAtIso: '2026-10-15T13:00:00.000Z',
    });
    const superseded = receipt({
      id: 'rr-1',
      result: 'fail',
      findings: [finding('rr-1:f-1')],
      completedAtIso: '2026-10-15T12:00:00.000Z',
    });
    expect(ids(effectiveReviewReceipts(assessment([laterButFirst, superseded])))).toEqual(['rr-2', 'rr-1']);
  });
});

describe('isReviewClearedByScope', () => {
  const failed = receipt({ result: 'fail', findings: [finding('rr-1:f-1'), finding('rr-1:f-2', { severity: 'minor' })] });
  const cleared = (
    subject: ReviewReceiptRecord,
    findingDispositions: readonly FindingDispositionRecord[] = [disposition('rr-1:f-1')],
    others: readonly ReviewReceiptRecord[] = [],
  ) => isReviewClearedByScope(subject, assessment([subject, ...others], { findingDispositions }));

  it('is true when every blocking finding is out of scope, whatever the verdict word', () => {
    expect(cleared(failed)).toBe(true);
    expect(cleared({ ...failed, result: 'pass' })).toBe(true);
  });

  it.each<[string, boolean]>([
    ['a second blocking finding has no disposition', cleared({ ...failed, findings: [...failed.findings, finding('rr-1:f-3')] })],
    ['there is no disposition', cleared(failed, [])],
    ['the finding was fixed, not out of scope', cleared(failed, [disposition('rr-1:f-1', { state: 'fixed' })])],
    ['the disposition is of another head', cleared(failed, [disposition('rr-1:f-1', { candidateHeadSha: OTHER_HEAD })])],
    ['the disposition is of another assessment', cleared(failed, [disposition('rr-1:f-1', { assessmentId: 'asm-2' })])],
    ['another receipt holds the same finding id', cleared(failed, undefined, [receipt({ id: 'rr-2', findings: [finding('rr-1:f-1')] })])],
    ['the receipt has no findings', cleared(receipt({ result: 'fail' }))],
    ['the receipt has only minor findings', cleared(receipt({ result: 'fail', findings: [finding('rr-1:f-1', { severity: 'minor' })] }))],
    ['the receipt was not verified as read-only', cleared({ ...failed, readOnlyVerified: false })],
    ['the verdict is unknown', cleared({ ...failed, result: 'unknown' })],
    ['the findings cannot be read', cleared({ ...failed, findings: null as unknown as readonly ReviewFindingRecord[] }, [], [])],
  ])('is false when %s', (_name, answer) => {
    expect(answer).toBe(false);
  });
});
