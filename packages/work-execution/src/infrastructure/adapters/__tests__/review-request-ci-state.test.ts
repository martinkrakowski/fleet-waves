// ReviewRequestAdapter and CiStateAdapter: consumer-side conductor ports over
// the evidence context. Every mapping is owned here, never in the composition.
/**
 * Covers requestReview (validation, not-configured, receipt, rejection-code
 * mapping, mismatch and throw paths), findReviewReceipt (found, not-found,
 * receipt-mismatch, unreadable, not-configured) and readHeadCiState (each
 * state, head-moved, invalid head, not-configured, throw, another head, read
 * with unknown). All fakes are object literals; nothing touches a host.
 */

import { describe, expect, it } from 'vitest';

import { assessmentIdForChain, attemptIdForBrief, attemptIdForChain } from '@fleet/evidence-and-acceptance';
import type {
  EvidenceAssessmentRecord,
  InspectAcceptanceEvidenceRequest,
  InspectAcceptanceEvidenceResult,
  InspectHeadCiStateRequest,
  InspectHeadCiStateResult,
  RecordFindingDispositionRequest,
  RecordFindingDispositionResult,
  RequestIndependentReviewRequest,
  RequestIndependentReviewResult,
  ReviewReceiptRecord,
  ReviewRejection,
} from '@fleet/evidence-and-acceptance';
import type {
  FindLatestReceiptOfKindRequest,
  RecordOutOfScopeRequest,
  ReviewRequest,
  ReviewRequestResult,
} from '../../../application/ports/out/ReviewRequestPort.out-port.js';
import { CiStateAdapter } from '../CiStateAdapter.adapter.js';
import { ReviewRequestAdapter } from '../ReviewRequestAdapter.adapter.js';
import { sha256HexDigest } from '../AttemptArtifactAdapter.adapter.js';
import { computeBriefPackageDigest } from '../../../domain/value-objects/BriefPackage.vo.js';
import { MAX_ACCEPTED_GAP_LENGTH, MAX_ACCEPTED_GAPS, MAX_REVIEW_GOAL_LENGTH } from '../../../domain/review-reserved-scope.js';

const ASSESSMENT_ID = 'assessment-attempt-example-1';
const HEAD = '0000000000000000000000000000000000000000';
const OTHER_HEAD = '1111111111111111111111111111111111111111';
const REQUEST_ID = 'review-01JB00000000000000000000NN';
const KIND = 'code-review';
const RECEIPT_ID = 'rr-assessment-attempt-example-1-00000000-review-01JB00000000000000000000NN';

function makeReceipt(overrides: Partial<ReviewReceiptRecord> = {}): ReviewReceiptRecord {
  return {
    id: RECEIPT_ID,
    assessmentId: ASSESSMENT_ID,
    projectId: 'project-example-1',
    attemptId: 'attempt-example-1',
    candidateHeadSha: HEAD,
    reviewerModel: 'example-provider/grok-4.7',
    implementerModel: 'example-provider/glm-5.3',
    readOnlyVerified: true,
    result: 'pass',
    findings: [
      {
        findingId: 'finding-example-1',
        severity: 'major',
        summary: 'first example finding',
        filePath: 'apps/api/src/index.ts',
        line: 3,
        state: 'unresolved',
        dispositionReason: 'fix applied later',
        dispositionEvidenceRef: 'evidence://example/finding-1',
      },
      {
        findingId: 'finding-example-2',
        severity: 'nit',
        summary: 'second example finding',
        filePath: null,
        line: null,
        state: 'unresolved',
        dispositionReason: 'no action',
        dispositionEvidenceRef: 'evidence://example/finding-2',
      },
    ],
    evidenceRef: 'evidence://example/review',
    policyRevision: 'policy-example-1',
    completedAtIso: '2026-10-28T00:00:00.000Z',
    kind: KIND,
    requestId: REQUEST_ID,
    ...overrides,
  };
}

function makeAssessment(overrides: Partial<EvidenceAssessmentRecord> = {}): EvidenceAssessmentRecord {
  return {
    id: ASSESSMENT_ID,
    projectId: 'project-example-1',
    attemptId: 'attempt-example-1',
    candidateHeadSha: HEAD,
    policyRevision: 'policy-example-1',
    implementerModel: 'example-provider/glm-5.3',
    requiredChecks: [],
    state: 'pending',
    verificationReceipts: [],
    reviewReceipts: [makeReceipt()],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision: 1,
    updatedAtIso: '2026-10-28T00:00:00.000Z',
    ...overrides,
  };
}

function makeReviewRequest(overrides: Partial<ReviewRequest> = {}): ReviewRequest {
  return {
    requestId: REQUEST_ID,
    kind: KIND,
    attemptId: 'attempt-example-1',
    projectId: 'project-example-1',
    candidateHeadSha: HEAD,
    policyRevision: 'policy-example-1',
    implementerModel: 'example-provider/glm-5.3',
    reviewerModel: 'example-provider/grok-4.7',
    ...overrides,
  };
}

function makeRequestReviewFake(result: RequestIndependentReviewResult) {
  const calls: RequestIndependentReviewRequest[] = [];
  const requestIndependentReview = async (request: RequestIndependentReviewRequest) => {
    calls.push(request);
    return result;
  };
  return { calls, requestIndependentReview };
}

function makeInspectFake(result: InspectAcceptanceEvidenceResult) {
  const calls: InspectAcceptanceEvidenceRequest[] = [];
  const inspectAcceptanceEvidence = async (request: InspectAcceptanceEvidenceRequest) => {
    calls.push(request);
    return result;
  };
  return { calls, inspectAcceptanceEvidence };
}

function makeHeadCiFake(result: InspectHeadCiStateResult) {
  const calls: InspectHeadCiStateRequest[] = [];
  const inspectHeadCiState = async (request: InspectHeadCiStateRequest) => {
    calls.push(request);
    return result;
  };
  return { calls, inspectHeadCiState };
}

const EXPECTED_SUMMARY = {
  receiptId: RECEIPT_ID,
  requestId: REQUEST_ID,
  kind: KIND,
  reviewerModel: 'example-provider/grok-4.7',
  candidateHeadSha: HEAD,
  verdict: 'passed',
  findings: [
    {
      findingId: 'finding-example-1',
      severity: 'major',
      summary: 'first example finding',
      filePath: 'apps/api/src/index.ts',
      line: 3,
    },
    {
      findingId: 'finding-example-2',
      severity: 'nit',
      summary: 'second example finding',
      filePath: null,
      line: null,
    },
  ],
};

describe('ReviewRequestAdapter.requestReview', () => {
  describe('reserved scope of the frozen brief', () => {
    const SCOPE = { reservedParts: ['the command registration -> UNIT-2'], ownedPaths: ['src/a.ts'] };
    const BOUNDARY = 'Input-boundary: yes live, the reservedScope object read by the adapter';
    const WITH_BOUNDARY = { ...SCOPE, inputBoundary: BOUNDARY };
    async function forwarded(
      kind: 'brief-check' | 'code-review' | 'pre-merge',
      reservedScope: unknown,
      further: Partial<ReviewRequest> = {},
    ) {
      const { calls, requestIndependentReview } = makeRequestReviewFake({ outcome: 'reviewed', receipt: makeReceipt() });
      await new ReviewRequestAdapter({ requestIndependentReview }).requestReview(
        makeReviewRequest({ ...further, kind, reservedScope: reservedScope as never }),
      );
      expect(calls).toHaveLength(1);
      return calls[0]!;
    }

    it('reaches a code-review and a pre-merge review, and never a brief-check', async () => {
      expect((await forwarded('code-review', SCOPE)).reservedScope).toEqual(SCOPE);
      expect((await forwarded('pre-merge', SCOPE)).reservedScope).toEqual(SCOPE);
      expect(await forwarded('brief-check', SCOPE)).not.toHaveProperty('reservedScope');
    });

    it.each([
      ['not an object', 'x'],
      ['a missing list', { reservedParts: ['a'] }],
      ['too many parts', { ...SCOPE, reservedParts: Array.from({ length: 12 }, () => 'a') }],
      ['too many paths', { ...SCOPE, ownedPaths: Array.from({ length: 22 }, () => 'a') }],
      ['a line over the limit', { ...SCOPE, reservedParts: ['x'.repeat(201)] }],
      ['a line break', { ...SCOPE, reservedParts: ['a\nb'] }],
      ['an entry that is not text', { ...SCOPE, ownedPaths: [7] }],
    ])('is dropped when malformed (%s), and the review still runs', async (_name, bad) => {
      expect(await forwarded('code-review', bad)).not.toHaveProperty('reservedScope');
    });

    it('copies a bounded plain input boundary line, and no other own key', async () => {
      const request = await forwarded('code-review', { ...WITH_BOUNDARY, injected: 'never copied' });
      expect(request.reservedScope).toEqual(WITH_BOUNDARY);
      expect(Object.keys(request.reservedScope ?? {})).toEqual(['reservedParts', 'ownedPaths', 'inputBoundary']);
    });

    it('copies a bounded goal, and drops a malformed one without the rest of the scope', async () => {
      const withGoal = { ...WITH_BOUNDARY, goal: 'g'.repeat(MAX_REVIEW_GOAL_LENGTH) };
      expect((await forwarded('code-review', withGoal)).reservedScope).toEqual(withGoal);
      expect((await forwarded('pre-merge', withGoal)).reservedScope).toEqual(withGoal);
      for (const goal of [null, 7, ['a'], 'g'.repeat(MAX_REVIEW_GOAL_LENGTH + 1), 'a\nb']) {
        expect((await forwarded('code-review', { ...WITH_BOUNDARY, goal })).reservedScope).toEqual(WITH_BOUNDARY);
      }
    });

    it('copies a bounded bytes line within its limit, and drops a malformed one without the rest of the scope', async () => {
      const withLine = { ...WITH_BOUNDARY, boundedBytes: 'b'.repeat(500) };
      expect((await forwarded('code-review', withLine)).reservedScope).toEqual(withLine);
      for (const boundedBytes of [null, 7, ['a'], 'b'.repeat(501), 'a\nb', 'a\u200Bb', 'a\u202Eb']) {
        expect((await forwarded('code-review', { ...WITH_BOUNDARY, boundedBytes })).reservedScope).toEqual(WITH_BOUNDARY);
      }
    });

    it('forwards the accepted gaps of a request and drops only that field when it is malformed', async () => {
      const gaps = [
        '__proto__',
        'constructor',
        'prototype',
        'a'.repeat(MAX_ACCEPTED_GAP_LENGTH),
        ...Array.from({ length: MAX_ACCEPTED_GAPS - 4 }, (_, index) => `gap ${index}`),
      ];
      const withGaps = { ...WITH_BOUNDARY, acceptedGaps: gaps };
      for (const kind of ['code-review', 'pre-merge'] as const) {
        const request = await forwarded(kind, withGaps);
        expect(request.reservedScope).toEqual(withGaps);
        expect(request.reservedScope?.acceptedGaps).not.toBe(gaps);
      }
      const holey: unknown[] = ['a'];
      holey[2] = 'c';
      const malformed: readonly unknown[] = [
        null,
        7,
        'a list',
        { 0: 'a', length: 1 },
        [],
        Array.from({ length: MAX_ACCEPTED_GAPS + 1 }, () => 'a'),
        ['a', 7],
        holey,
        ['a'.repeat(MAX_ACCEPTED_GAP_LENGTH + 1)],
        ['a\nb'],
        ['a\u0007b'],
        ['a\u200Bb'],
        ['a\u202Eb'],
      ];
      for (const acceptedGaps of malformed) {
        expect((await forwarded('code-review', { ...WITH_BOUNDARY, acceptedGaps })).reservedScope).toEqual(WITH_BOUNDARY);
      }
      expect((await forwarded('code-review', { ...WITH_BOUNDARY, acceptedGaps: undefined })).reservedScope).toEqual(WITH_BOUNDARY);
    });

    it('forwards a list of thirty-two accepted gaps whole', async () => {
      const acceptedGaps = Array.from({ length: 32 }, (_, index) => `decision ${index}: ${'why '.repeat(index === 16 ? 100 : 30).trim()}`);
      expect((await forwarded('code-review', { ...WITH_BOUNDARY, acceptedGaps })).reservedScope?.acceptedGaps).toEqual(acceptedGaps);
    });

    it('drops a malformed input boundary and keeps the rest of the scope', async () => {
      const dropped: readonly (readonly [string, unknown])[] = [
        ['null', { ...WITH_BOUNDARY, inputBoundary: null }],
        ['undefined', { ...WITH_BOUNDARY, inputBoundary: undefined }],
        ['a wrong primitive', { ...WITH_BOUNDARY, inputBoundary: 7 }],
        ['a record', { ...WITH_BOUNDARY, inputBoundary: { length: 2 } }],
        ['an array-like object', { ...WITH_BOUNDARY, inputBoundary: { 0: 'a', 1: 'b', length: 2 } }],
        ['an array with a hole', { ...WITH_BOUNDARY, inputBoundary: (() => { const holey: unknown[] = ['a']; holey[2] = 'c'; return holey; })() }],
        ['an over-long string', { ...WITH_BOUNDARY, inputBoundary: 'x'.repeat(1_000_000) }],
        ['a control character', { ...WITH_BOUNDARY, inputBoundary: 'a\u0007b' }],
      ];
      for (const [, bad] of dropped) {
        expect((await forwarded('code-review', bad)).reservedScope).toEqual(SCOPE);
      }
      // A throwing getter is never invoked: the field is dropped, the rest stays.
      let getterRan = false;
      const withGetter = { ...WITH_BOUNDARY } as Record<string, unknown>;
      delete withGetter.inputBoundary;
      Object.defineProperty(withGetter, 'inputBoundary', {
        enumerable: true,
        get: () => {
          getterRan = true;
          return BOUNDARY;
        },
      });
      expect((await forwarded('code-review', withGetter)).reservedScope).toEqual(SCOPE);
      expect(getterRan).toBe(false);
      // A proxy whose descriptor trap throws for the field drops only the field.
      const proxied = new Proxy({ ...WITH_BOUNDARY }, {
        getOwnPropertyDescriptor: (target, key) => {
          if (key === 'inputBoundary') {
            throw new Error('descriptor trap');
          }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      });
      expect((await forwarded('code-review', proxied)).reservedScope).toEqual(SCOPE);
      // A prototype-polluting own key of the scope object is ignored, never copied.
      const polluted = Object.create(null);
      Object.assign(polluted, WITH_BOUNDARY);
      polluted['__proto__'] = 'Input-boundary: no, never trusted';
      const pollutedRequest = await forwarded('code-review', polluted);
      expect(pollutedRequest.reservedScope).toEqual(WITH_BOUNDARY);
      expect(Object.keys(pollutedRequest.reservedScope ?? {})).toEqual(['reservedParts', 'ownedPaths', 'inputBoundary']);
    });

    describe('the run tier of the request', () => {
      it('hands a tier 2 code review and pre-merge review a scope that names the tier', async () => {
        expect((await forwarded('code-review', SCOPE, { tier: 2 })).reservedScope).toEqual({ ...SCOPE, tier: 2 });
        expect((await forwarded('pre-merge', SCOPE, { tier: 2 })).reservedScope).toEqual({ ...SCOPE, tier: 2 });
      });

      it('hands over a scope with only the tier when the brief yields no extract', async () => {
        const onlyTier = { reservedParts: [], ownedPaths: [], tier: 2 };
        // The request carries no extract at all.
        expect((await forwarded('code-review', undefined, { tier: 2 })).reservedScope).toEqual(onlyTier);
        // An extract that is dropped as malformed yields no extract either.
        expect((await forwarded('code-review', { reservedParts: ['a'] }, { tier: 2 })).reservedScope).toEqual(onlyTier);
      });

      it('hands a brief check and a tier 1 review what they got before', async () => {
        expect(await forwarded('brief-check', SCOPE, { tier: 2 })).not.toHaveProperty('reservedScope');
        const tierOne = await forwarded('code-review', SCOPE, { tier: 1 });
        expect(tierOne.reservedScope).toEqual(SCOPE);
        expect(Object.keys(tierOne.reservedScope ?? {})).toEqual(['reservedParts', 'ownedPaths']);
        const merge = await forwarded('pre-merge', SCOPE, { tier: 1 });
        expect(merge.reservedScope).toEqual(SCOPE);
        expect(Object.keys(merge.reservedScope ?? {})).toEqual(['reservedParts', 'ownedPaths']);
      });

      it('ignores a tier inside the reserved scope', async () => {
        const request = await forwarded('code-review', { ...SCOPE, tier: 2 });
        expect(request.reservedScope).toEqual(SCOPE);
        expect(Object.keys(request.reservedScope ?? {})).toEqual(['reservedParts', 'ownedPaths']);
      });

      it('refuses a tier that is not 1 or 2 and calls no reviewer', async () => {
        const { calls, requestIndependentReview } = makeRequestReviewFake({ outcome: 'reviewed', receipt: makeReceipt() });
        const adapter = new ReviewRequestAdapter({ requestIndependentReview });
        for (const bad of [0, 3, -1, 1.5, '2', null, true, [], [2], { 0: 2, length: 1 }, Number.NaN]) {
          const result = await adapter.requestReview(makeReviewRequest({ tier: bad as never }));
          expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request', detail: null });
        }
        expect(calls).toHaveLength(0);
      });

      it('refuses a request that misses a required field, and takes a request without a tier', async () => {
        const { calls, requestIndependentReview } = makeRequestReviewFake({ outcome: 'reviewed', receipt: makeReceipt() });
        const adapter = new ReviewRequestAdapter({ requestIndependentReview });
        const missing = await adapter.requestReview(makeReviewRequest({ projectId: undefined }));
        expect(missing).toEqual({ outcome: 'refused', reason: 'invalid-request', detail: null });
        expect(calls).toHaveLength(0);
        // A request without a tier is valid and asks no tier question.
        const withoutTier = await adapter.requestReview(makeReviewRequest());
        expect(withoutTier.outcome).toBe('receipt');
        expect(calls).toHaveLength(1);
        expect(calls[0]).not.toHaveProperty('reservedScope');
      });
    });
  });

  describe('re-review context (owner decision 2026-12-15)', () => {
    const REREVIEW = {
      fixBaseSha: 'b'.repeat(40),
      priorFindings: [{ findingId: 'f-1', severity: 'major' as const, filePath: 'src/a.ts', line: 3, summary: 'old defect' }],
    };

    it('forwards a valid context to the review of a code-review', async () => {
      const { calls, requestIndependentReview } = makeRequestReviewFake({ outcome: 'reviewed', receipt: makeReceipt() });
      const adapter = new ReviewRequestAdapter({ requestIndependentReview });
      await adapter.requestReview(makeReviewRequest({ reReview: REREVIEW }));
      expect(calls[0]?.reReview).toEqual(REREVIEW);
    });

    it('refuses a malformed context before any review runs', async () => {
      const { calls, requestIndependentReview } = makeRequestReviewFake({ outcome: 'reviewed', receipt: makeReceipt() });
      const adapter = new ReviewRequestAdapter({ requestIndependentReview });
      for (const bad of [
        { fixBaseSha: 'nothex', priorFindings: [] },
        { fixBaseSha: 'b'.repeat(40), priorFindings: [{ findingId: 'f', severity: 'minor', filePath: null, line: null, summary: 's' }] },
        { fixBaseSha: 'b'.repeat(40), priorFindings: 'x' },
        'x',
      ]) {
        const result = await adapter.requestReview(makeReviewRequest({ reReview: bad as never }));
        expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request', detail: null });
      }
      expect(calls).toHaveLength(0);
    });
  });

  it('returns a receipt summary for a passing review and passes the conductor coordinates', async () => {
    const { calls, requestIndependentReview } = makeRequestReviewFake({
      outcome: 'reviewed',
      receipt: makeReceipt(),
    });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });

    const result = await adapter.requestReview(makeReviewRequest());

    expect(result).toEqual({ outcome: 'receipt', receipt: EXPECTED_SUMMARY });
    expect(calls).toHaveLength(1);
    expect(calls[0].assessmentId).toBe(ASSESSMENT_ID);
    expect(calls[0].kind).toBe(KIND);
    expect(calls[0].requestId).toBe(REQUEST_ID);
    expect(calls[0].candidateHeadSha).toBe(HEAD);
  });

  it('summaries carry exactly five keys and never the disposition or evidence fields', async () => {
    const { requestIndependentReview } = makeRequestReviewFake({
      outcome: 'reviewed',
      receipt: makeReceipt(),
    });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });

    const result = await adapter.requestReview(makeReviewRequest());

    expect(result.outcome).toBe('receipt');
    if (result.outcome === 'receipt') {
      expect(Object.keys(result.receipt.findings[0])).toEqual([
        'findingId',
        'severity',
        'summary',
        'filePath',
        'line',
      ]);
      expect(Object.keys(result.receipt.findings[1])).toEqual([
        'findingId',
        'severity',
        'summary',
        'filePath',
        'line',
      ]);
    }
    expect(JSON.stringify(result)).not.toContain('dispositionReason');
    expect(JSON.stringify(result)).not.toContain('dispositionEvidenceRef');
    expect(JSON.stringify(result)).not.toContain('evidence://');
  });

  it.each([
    ['fail', 'failed'],
    ['unknown', 'unknown'],
    ['pending', 'unknown'],
  ] as const)('maps a %s receipt verdict to %s', async (resultValue, expectedVerdict) => {
    const { requestIndependentReview } = makeRequestReviewFake({
      outcome: 'reviewed',
      receipt: makeReceipt({ result: resultValue }),
    });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });

    const result = await adapter.requestReview(makeReviewRequest());

    expect(result).toEqual({
      outcome: 'receipt',
      receipt: expect.objectContaining({ verdict: expectedVerdict }),
    });
  });

  const REJECTION_CASES: readonly (readonly [ReviewRejection, ReviewRequestResult])[] = [
    ['review-unavailable', { outcome: 'no-receipt', reason: 'review-unavailable', detail: null }],
    ['not-read-only', { outcome: 'no-receipt', reason: 'not-read-only', detail: null }],
    ['invalid-receipt', { outcome: 'no-receipt', reason: 'invalid-receipt', detail: null }],
    ['invalid-request', { outcome: 'refused', reason: 'invalid-request', detail: null }],
    ['not-independent', { outcome: 'refused', reason: 'not-independent', detail: null }],
    ['seat-refused', { outcome: 'refused', reason: 'seat-refused', detail: null }],
    ['no-assessment', { outcome: 'refused', reason: 'no-assessment', detail: null }],
    ['assessment-mismatch', { outcome: 'refused', reason: 'assessment-mismatch', detail: null }],
    ['assessment-terminal', { outcome: 'refused', reason: 'assessment-terminal', detail: null }],
    ['request-id-reused', { outcome: 'refused', reason: 'request-id-reused', detail: null }],
  ];

  it.each(REJECTION_CASES)(
    'maps rejection %s without leaking the delegate reason text',
    async (rejection, expected) => {
      const { requestIndependentReview } = makeRequestReviewFake({
        outcome: 'rejected',
        reason: 'free text from the delegate never reaches the caller',
        rejection,
      });
      const adapter = new ReviewRequestAdapter({ requestIndependentReview });

      const result = await adapter.requestReview(makeReviewRequest());

      expect(result).toEqual(expected);
      expect(JSON.stringify(result)).not.toContain('free text from the delegate never reaches the caller');
    },
  );

  it('maps a rejected without a rejection code to refused unclassified', async () => {
    const { requestIndependentReview } = makeRequestReviewFake({
      outcome: 'rejected',
      reason: 'no explicit rejection code',
    });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });

    const result = await adapter.requestReview(makeReviewRequest());

    expect(result).toEqual({ outcome: 'refused', reason: 'unclassified', detail: null });
    expect(JSON.stringify(result)).not.toContain('no explicit rejection code');
  });

  it('carries a matching delegate code as detail on no-receipt', async () => {
    const { requestIndependentReview } = makeRequestReviewFake({
      outcome: 'rejected',
      reason: 'free text from the delegate never reaches the caller',
      rejection: 'review-unavailable',
      code: 'route-no-auth-file',
    });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });

    const result = await adapter.requestReview(makeReviewRequest());

    expect(result).toEqual({
      outcome: 'no-receipt',
      reason: 'review-unavailable',
      detail: 'route-no-auth-file',
    });
    expect(JSON.stringify(result)).not.toContain('free text from the delegate never reaches the caller');
  });

  it('leaves detail null for a code that does not match the journal pattern', async () => {
    const { requestIndependentReview } = makeRequestReviewFake({
      outcome: 'rejected',
      reason: 'free text from the delegate never reaches the caller',
      rejection: 'review-unavailable',
      code: 'Not-A-Pattern-Code',
    } as unknown as RequestIndependentReviewResult);
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });

    const result = await adapter.requestReview(makeReviewRequest());

    expect(result).toEqual({
      outcome: 'no-receipt',
      reason: 'review-unavailable',
      detail: null,
    });
  });

  it('RV4: a seat-busy rejection archives a screened diagnostic under the request id and maps to no-receipt', async () => {
    const secret = 'ghp_' + 'a'.repeat(36);
    const diagnostic = {
      exitCode: 75,
      timedOut: false,
      stderr: `${secret} /home/operator/secret.txt`,
      stdoutEmpty: false,
    };
    const { requestIndependentReview } = makeRequestReviewFake({
      outcome: 'rejected',
      reason: 'review seat busy',
      rejection: 'review-unavailable',
      code: 'seat-busy',
      diagnostic,
    });
    const archived: Array<{ artifactId: string; candidateHeadSha: string; content: string }> = [];
    const adapter = new ReviewRequestAdapter({
      requestIndependentReview,
      archiveEvidence: async (request) => {
        archived.push(request);
        return { evidenceRef: 'evidence://' + request.artifactId, digest: 'd' };
      },
    });

    const result = await adapter.requestReview(makeReviewRequest());

    expect(result).toEqual({
      outcome: 'no-receipt',
      reason: 'review-unavailable',
      detail: 'seat-busy',
    });
    expect(archived).toHaveLength(1);
    expect(archived[0]!.artifactId).toBe('review-transport-' + REQUEST_ID);
    expect(archived[0]!.candidateHeadSha).toBe(HEAD);
    const content = JSON.parse(archived[0]!.content) as Record<string, unknown>;
    expect(content).toEqual({
      exitCode: 75,
      timedOut: false,
      stdoutEmpty: false,
      stderr: '[redacted] [path]',
    });
    // The archived content carries no secret match and no path except the [path] token.
    expect(archived[0]!.content).not.toContain(secret);
    expect(archived[0]!.content).not.toContain('/home/operator');
  });

  it('RV4: an archive failure is swallowed and the outcome is unchanged', async () => {
    const { requestIndependentReview } = makeRequestReviewFake({
      outcome: 'rejected',
      reason: 'review seat busy',
      rejection: 'review-unavailable',
      code: 'seat-busy',
      diagnostic: { exitCode: 75, timedOut: false, stderr: null, stdoutEmpty: null },
    });
    const adapter = new ReviewRequestAdapter({
      requestIndependentReview,
      archiveEvidence: async () => {
        throw new Error('archive boom');
      },
    });

    const result = await adapter.requestReview(makeReviewRequest());

    expect(result).toEqual({
      outcome: 'no-receipt',
      reason: 'review-unavailable',
      detail: 'seat-busy',
    });
  });

  it('is unknown receipt-mismatch when the receipt answers another request id', async () => {
    const { requestIndependentReview } = makeRequestReviewFake({
      outcome: 'reviewed',
      receipt: makeReceipt({ requestId: 'review-other' }),
    });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });

    const result = await adapter.requestReview(makeReviewRequest());

    expect(result).toEqual({ outcome: 'unknown', reason: 'receipt-mismatch' });
  });

  it.each([
    ['another kind', { kind: 'pre-merge' as const }],
    ['no kind', { kind: undefined }],
    ['another attempt', { attemptId: 'attempt-other' }],
  ])('is unknown receipt-mismatch when the receipt has %s', async (_label, override) => {
    const { requestIndependentReview } = makeRequestReviewFake({
      outcome: 'reviewed',
      receipt: makeReceipt(override as Partial<ReviewReceiptRecord>),
    });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });

    const result = await adapter.requestReview(makeReviewRequest({ kind: 'code-review' }));

    expect(result).toEqual({ outcome: 'unknown', reason: 'receipt-mismatch' });
  });

  it('is unknown receipt-mismatch when the receipt answers another head', async () => {
    const { requestIndependentReview } = makeRequestReviewFake({
      outcome: 'reviewed',
      receipt: makeReceipt({ candidateHeadSha: OTHER_HEAD }),
    });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });

    const result = await adapter.requestReview(makeReviewRequest());

    expect(result).toEqual({ outcome: 'unknown', reason: 'receipt-mismatch' });
  });

  it('is unknown delegate-failed when the delegate throws', async () => {
    const requestIndependentReview = async (): Promise<RequestIndependentReviewResult> => {
      throw new Error('delegate exploded');
    };
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });

    const result = await adapter.requestReview(makeReviewRequest());

    expect(result).toEqual({ outcome: 'unknown', reason: 'delegate-failed' });
  });

  it.each([
    ['bad head', { candidateHeadSha: 'not-a-sha' }],
    ['unknown kind', { kind: 'unknown-kind' }],
    ['empty reviewer', { reviewerModel: '   ' }],
    ['request id with a space', { requestId: 'review-01JB 00000000000000000000NN' }],
  ] as const)(
    'refuses an invalid request (%s) without calling the delegate',
    async (_name, overrides) => {
      const { calls, requestIndependentReview } = makeRequestReviewFake({
        outcome: 'reviewed',
        receipt: makeReceipt(),
      });
      const adapter = new ReviewRequestAdapter({ requestIndependentReview });

      const result = await adapter.requestReview(makeReviewRequest(overrides as Partial<ReviewRequest>));

      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request', detail: null });
      expect(calls).toHaveLength(0);
    },
  );

  it('refuses as not-configured when no delegates are bound', async () => {
    const adapter = new ReviewRequestAdapter();

    const result = await adapter.requestReview(makeReviewRequest());

    expect(result).toEqual({ outcome: 'refused', reason: 'not-configured', detail: null });
  });

  it('forwards briefText with a brief-check request', async () => {
    const { calls, requestIndependentReview } = makeRequestReviewFake({
      outcome: 'reviewed',
      receipt: makeReceipt({ kind: 'brief-check' }),
    });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });
    const briefText = '1. Add the review seat.\n2. Wire the checklist.';
    const manifestRaw = '# manifest\n';
    const computed = computeBriefPackageDigest({ prose: briefText, manifestRaw }, sha256HexDigest);
    if (!computed.ok) {
      throw new Error('fixture digest must compute');
    }

    const result = await adapter.requestReview(
      makeReviewRequest({ kind: 'brief-check', briefText, briefManifestRaw: manifestRaw, briefPackageDigest: computed.briefDigest }),
    );

    expect(result).toEqual({
      outcome: 'receipt',
      receipt: { ...EXPECTED_SUMMARY, kind: 'brief-check' },
    });
    expect(calls[0].briefText).toBe('1. Add the review seat.\n2. Wire the checklist.');
  });

  it('does not forward briefText with a code-review request', async () => {
    const { calls, requestIndependentReview } = makeRequestReviewFake({
      outcome: 'reviewed',
      receipt: makeReceipt(),
    });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });

    const result = await adapter.requestReview(
      makeReviewRequest({ kind: 'code-review', briefText: '1. Add the review seat.' }),
    );

    expect(result).toEqual({ outcome: 'receipt', receipt: EXPECTED_SUMMARY });
    expect('briefText' in calls[0]).toBe(false);
  });

  it('refuses a brief-check request whose brief exceeds 64 KiB without calling the delegate', async () => {
    const { calls, requestIndependentReview } = makeRequestReviewFake({
      outcome: 'reviewed',
      receipt: makeReceipt(),
    });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });

    const result = await adapter.requestReview(
      makeReviewRequest({ kind: 'brief-check', briefText: 'a'.repeat(64 * 1024 + 1) }),
    );

    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request', detail: null });
    expect(calls).toHaveLength(0);
  });

  it('accepts a brief-check request whose brief is exactly 64 KiB', async () => {
    const { calls, requestIndependentReview } = makeRequestReviewFake({
      outcome: 'reviewed',
      receipt: makeReceipt({ kind: 'brief-check' }),
    });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });
    const briefText = 'a'.repeat(64 * 1024);
    const manifestRaw = '# manifest\n';
    const computed = computeBriefPackageDigest({ prose: briefText, manifestRaw }, sha256HexDigest);
    if (!computed.ok) {
      throw new Error('fixture digest must compute');
    }

    const result = await adapter.requestReview(
      makeReviewRequest({ kind: 'brief-check', briefText, briefManifestRaw: manifestRaw, briefPackageDigest: computed.briefDigest }),
    );

    expect(result).toEqual({
      outcome: 'receipt',
      receipt: { ...EXPECTED_SUMMARY, kind: 'brief-check' },
    });
    expect(calls).toHaveLength(1);
  });

  it('counts a multibyte brief against the 64 KiB byte cap, not the character count', async () => {
    const { calls, requestIndependentReview } = makeRequestReviewFake({
      outcome: 'reviewed',
      receipt: makeReceipt(),
    });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });

    // 32769 'é' characters are 65538 utf-8 bytes: over the cap with room to spare.
    const result = await adapter.requestReview(
      makeReviewRequest({ kind: 'brief-check', briefText: 'é'.repeat(32 * 1024 + 1) }),
    );

    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request', detail: null });
    expect(calls).toHaveLength(0);
  });

  it('journals only a declared code as detail: an undeclared pattern-valid token is null (KF-14a Luna)', async () => {
    const adapter = new ReviewRequestAdapter({
      requestIndependentReview: async () => ({ outcome: 'rejected', reason: 'x', rejection: 'review-unavailable', code: 'arbitrary-token' as never }),
    });
    const refused = await adapter.requestReview(makeReviewRequest());
    expect(refused).toEqual({ outcome: 'no-receipt', reason: 'review-unavailable', detail: null });
    const known = new ReviewRequestAdapter({
      requestIndependentReview: async () => ({ outcome: 'rejected', reason: 'x', rejection: 'review-unavailable', code: 'route-no-auth-file' }),
    });
    expect(await known.requestReview(makeReviewRequest())).toEqual({ outcome: 'no-receipt', reason: 'review-unavailable', detail: 'route-no-auth-file' });
  });
});

describe('ReviewRequestAdapter.findReviewReceipt', () => {
  it('finds the receipt recorded for a request id', async () => {
    const { calls, inspectAcceptanceEvidence } = makeInspectFake({
      outcome: 'found',
      assessment: makeAssessment(),
    });
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });

    const result = await adapter.findReviewReceipt({
      attemptId: 'attempt-example-1',
      requestId: REQUEST_ID,
      candidateHeadSha: HEAD,
    });

    expect(result).toEqual({ outcome: 'found', receipt: EXPECTED_SUMMARY });
    expect(calls).toEqual([{ assessmentId: ASSESSMENT_ID }]);
  });

  it('is not-found when no receipt carries the request id', async () => {
    const { inspectAcceptanceEvidence } = makeInspectFake({
      outcome: 'found',
      assessment: makeAssessment({ reviewReceipts: [makeReceipt({ requestId: 'review-other' })] }),
    });
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });

    const result = await adapter.findReviewReceipt({
      attemptId: 'attempt-example-1',
      requestId: REQUEST_ID,
      candidateHeadSha: HEAD,
    });

    expect(result).toEqual({ outcome: 'not-found' });
  });

  it('is not-found when the assessment is absent', async () => {
    const { inspectAcceptanceEvidence } = makeInspectFake({
      outcome: 'not-found',
      query: ASSESSMENT_ID,
    });
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });

    const result = await adapter.findReviewReceipt({
      attemptId: 'attempt-example-1',
      requestId: REQUEST_ID,
      candidateHeadSha: HEAD,
    });

    expect(result).toEqual({ outcome: 'not-found' });
  });

  it('is not-found when the found assessment belongs to another attempt', async () => {
    const { inspectAcceptanceEvidence } = makeInspectFake({
      outcome: 'found',
      assessment: makeAssessment({ attemptId: 'attempt-example-2' }),
    });
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });

    const result = await adapter.findReviewReceipt({
      attemptId: 'attempt-example-1',
      requestId: REQUEST_ID,
      candidateHeadSha: HEAD,
    });

    expect(result).toEqual({ outcome: 'not-found' });
  });

  it('is unavailable receipt-mismatch when two receipts carry the request id', async () => {
    const { inspectAcceptanceEvidence } = makeInspectFake({
      outcome: 'found',
      assessment: makeAssessment({
        reviewReceipts: [makeReceipt(), makeReceipt({ id: RECEIPT_ID + '-second' })],
      }),
    });
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });

    const result = await adapter.findReviewReceipt({
      attemptId: 'attempt-example-1',
      requestId: REQUEST_ID,
      candidateHeadSha: HEAD,
    });

    expect(result).toEqual({ outcome: 'unavailable', reason: 'receipt-mismatch' });
  });

  it('is unavailable receipt-mismatch when the receipt carries the request id but no kind', async () => {
    const { inspectAcceptanceEvidence } = makeInspectFake({
      outcome: 'found',
      assessment: makeAssessment({ reviewReceipts: [makeReceipt({ kind: undefined })] }),
    });
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });

    const result = await adapter.findReviewReceipt({
      attemptId: 'attempt-example-1',
      requestId: REQUEST_ID,
      candidateHeadSha: HEAD,
    });

    expect(result).toEqual({ outcome: 'unavailable', reason: 'receipt-mismatch' });
  });

  it('is unavailable receipt-mismatch when the receipt names another attempt than its assessment', async () => {
    const { inspectAcceptanceEvidence } = makeInspectFake({
      outcome: 'found',
      assessment: makeAssessment({ reviewReceipts: [makeReceipt({ attemptId: 'attempt-other' })] }),
    });
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });

    const result = await adapter.findReviewReceipt({
      attemptId: 'attempt-example-1',
      requestId: REQUEST_ID,
      candidateHeadSha: HEAD,
    });

    expect(result).toEqual({ outcome: 'unavailable', reason: 'receipt-mismatch' });
  });

  it('is unavailable receipt-mismatch when the receipt answers another head', async () => {
    const { inspectAcceptanceEvidence } = makeInspectFake({
      outcome: 'found',
      assessment: makeAssessment({ reviewReceipts: [makeReceipt({ candidateHeadSha: OTHER_HEAD })] }),
    });
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });

    const result = await adapter.findReviewReceipt({
      attemptId: 'attempt-example-1',
      requestId: REQUEST_ID,
      candidateHeadSha: HEAD,
    });

    expect(result).toEqual({ outcome: 'unavailable', reason: 'receipt-mismatch' });
  });

  it('is unavailable unreadable when the inspection delegate throws', async () => {
    const inspectAcceptanceEvidence = async (): Promise<InspectAcceptanceEvidenceResult> => {
      throw new Error('inspection exploded');
    };
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });

    const result = await adapter.findReviewReceipt({
      attemptId: 'attempt-example-1',
      requestId: REQUEST_ID,
      candidateHeadSha: HEAD,
    });

    expect(result).toEqual({ outcome: 'unavailable', reason: 'unreadable' });
  });

  it('is unavailable not-configured when no inspection delegate is bound', async () => {
    const adapter = new ReviewRequestAdapter();

    const result = await adapter.findReviewReceipt({
      attemptId: 'attempt-example-1',
      requestId: REQUEST_ID,
      candidateHeadSha: HEAD,
    });

    expect(result).toEqual({ outcome: 'unavailable', reason: 'not-configured' });
  });
});

describe('ReviewRequestAdapter.findLatestReceiptOfKind', () => {
  const makeFindRequest = (
    overrides: Partial<FindLatestReceiptOfKindRequest> = {},
  ): FindLatestReceiptOfKindRequest => ({
    attemptId: 'attempt-example-1',
    candidateHeadSha: HEAD,
    kind: KIND,
    ...overrides,
  });
  /** One lookup over an inspection fake: the receipts the assessment holds, and the request overrides. */
  const latestOf = async (
    inspected: InspectAcceptanceEvidenceResult,
    overrides: Partial<FindLatestReceiptOfKindRequest> = {},
  ) => {
    const { calls, inspectAcceptanceEvidence } = makeInspectFake(inspected);
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });
    const result = await adapter.findLatestReceiptOfKind(makeFindRequest(overrides));
    return { calls, result };
  };
  const withReceipts = (reviewReceipts: ReviewReceiptRecord[]): InspectAcceptanceEvidenceResult => ({
    outcome: 'found',
    assessment: makeAssessment({ reviewReceipts }),
  });
  const receiptIdOf = (result: unknown): unknown =>
    (result as { receipt?: { receiptId?: unknown } }).receipt?.receiptId;

  it('is not-found when no receipt matches, and leaks no evidence reference', async () => {
    const { result } = await latestOf(withReceipts([]));

    expect(result).toEqual({ outcome: 'not-found' });
    expect(JSON.stringify(result)).not.toContain('evidence://');
  });

  it("finds the one receipt of the kind with requestId equal to the receipt's", async () => {
    const { calls, result } = await latestOf({ outcome: 'found', assessment: makeAssessment() });

    expect(result).toEqual({ outcome: 'found', receipt: EXPECTED_SUMMARY });
    expect(calls).toEqual([{ assessmentId: ASSESSMENT_ID }]);
  });

  it('returns the receipt listed last when an earlier one carries a later completion time', async () => {
    const { result } = await latestOf(withReceipts([
      makeReceipt({ id: RECEIPT_ID + '-newer', completedAtIso: '2026-10-28T12:00:00.000Z' }),
      makeReceipt({ id: RECEIPT_ID + '-older', completedAtIso: '2026-10-28T06:00:00.000Z' }),
    ]));

    expect(receiptIdOf(result)).toBe(RECEIPT_ID + '-older');
  });

  it('ignores timestamp precision and offsets: the receipt listed last is returned', async () => {
    const { result } = await latestOf(withReceipts([
      makeReceipt({ id: RECEIPT_ID + '-whole', completedAtIso: '2026-10-28T12:00:00Z' }),
      makeReceipt({ id: RECEIPT_ID + '-half', completedAtIso: '2026-10-28T12:00:00.500Z' }),
      makeReceipt({ id: RECEIPT_ID + '-offset', completedAtIso: '2026-10-28T13:00:00.000+02:00' }),
    ]));

    expect(receiptIdOf(result)).toBe(RECEIPT_ID + '-offset');
  });

  it('neither prefers nor skips an unparseable timestamp: the receipt listed last is returned', async () => {
    const { result } = await latestOf(withReceipts([
      makeReceipt({ id: RECEIPT_ID + '-garbage', completedAtIso: 'not-a-time' }),
      makeReceipt({ id: RECEIPT_ID + '-real', completedAtIso: '2026-10-28T00:00:00.000Z' }),
      makeReceipt({ id: RECEIPT_ID + '-garbage-2', completedAtIso: 'later?' }),
    ]));

    expect(receiptIdOf(result)).toBe(RECEIPT_ID + '-garbage-2');
  });

  it('lets the later listed receipt win on an equal instant', async () => {
    const { result } = await latestOf(withReceipts([
      makeReceipt({ id: RECEIPT_ID + '-first' }),
      makeReceipt({ id: RECEIPT_ID + '-second' }),
    ]));

    expect(receiptIdOf(result)).toBe(RECEIPT_ID + '-second');
  });

  it.each([
    ['the receipts answer another head', [makeReceipt({ candidateHeadSha: OTHER_HEAD })], {}],
    ['only a kind-less receipt exists (never read as code-review)', [makeReceipt({ kind: undefined })], {}],
    ['only another kind exists', [makeReceipt({ kind: 'brief-check' })], {}],
  ] as const)('is not-found when %s', async (_label, reviewReceipts, overrides) => {
    const { result } = await latestOf(withReceipts([...reviewReceipts]), overrides);

    expect(result).toEqual({ outcome: 'not-found' });
  });

  it('finds a pre-merge receipt without requestId and reports requestId null', async () => {
    const { result } = await latestOf(
      withReceipts([makeReceipt({ kind: 'pre-merge', requestId: undefined, result: 'pass' })]),
      { kind: 'pre-merge' },
    );

    expect(result).toEqual({
      outcome: 'found',
      receipt: { ...EXPECTED_SUMMARY, kind: 'pre-merge', requestId: null },
    });
  });

  it.each([
    ["the found assessment belongs to another attempt", { outcome: 'found', assessment: makeAssessment({ attemptId: 'attempt-example-2' }) }],
    ['the assessment is absent', { outcome: 'not-found', query: ASSESSMENT_ID }],
  ] as const)('is not-found when %s', async (_label, inspected) => {
    const { result } = await latestOf(inspected as InspectAcceptanceEvidenceResult);

    expect(result).toEqual({ outcome: 'not-found' });
  });

  it('is unavailable unreadable when the inspection delegate throws', async () => {
    const inspectAcceptanceEvidence = async (): Promise<InspectAcceptanceEvidenceResult> => {
      throw new Error('inspection exploded');
    };
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });

    const result = await adapter.findLatestReceiptOfKind(makeFindRequest());

    expect(result).toEqual({ outcome: 'unavailable', reason: 'unreadable' });
  });

  it('is unavailable not-configured when no inspection delegate is bound', async () => {
    const adapter = new ReviewRequestAdapter();

    const result = await adapter.findLatestReceiptOfKind(makeFindRequest());

    expect(result).toEqual({ outcome: 'unavailable', reason: 'not-configured' });
  });

  it.each([
    ['a bad head', { candidateHeadSha: 'not-a-sha' }],
    ['an unknown kind', { kind: 'unknown-kind' }],
  ] as const)('is unavailable invalid-request for %s without calling the delegate', async (_label, overrides) => {
    const { calls, result } = await latestOf(
      { outcome: 'found', assessment: makeAssessment() },
      overrides as Partial<FindLatestReceiptOfKindRequest>,
    );

    expect(result).toEqual({ outcome: 'unavailable', reason: 'invalid-request' });
    expect(calls).toHaveLength(0);
  });
});

describe('ReviewRequestAdapter.recordOutOfScope (KF-33b2)', () => {
  function makeDispositionFake(answer: RecordFindingDispositionResult | 'throw') {
    const calls: RecordFindingDispositionRequest[] = [];
    const recordFindingDisposition = async (request: RecordFindingDispositionRequest): Promise<RecordFindingDispositionResult> => {
      calls.push(request);
      if (answer === 'throw') {
        throw new Error('delegate exploded');
      }
      return answer;
    };
    return { calls, recordFindingDisposition };
  }

  const outOfScopeRequest = (overrides: Partial<RecordOutOfScopeRequest> = {}): RecordOutOfScopeRequest => ({
    attemptId: 'attempt-example-1',
    candidateHeadSha: HEAD,
    findingIds: ['rr-assessment-attempt-example-1-00000000:f-1'],
    nowIso: '2026-10-30T00:00:00.000Z',
    ...overrides,
  });

  it('delegates each id with state out-of-scope, the fixed reason and the scope:<head12> evidence ref', async () => {
    const { calls, recordFindingDisposition } = makeDispositionFake({ outcome: 'recorded', assessment: makeAssessment() });
    const adapter = new ReviewRequestAdapter({ recordFindingDisposition });

    const result = await adapter.recordOutOfScope(outOfScopeRequest({ findingIds: ['rr-x:f-1', 'rr-x:f-2'] }));

    expect(result).toEqual({ outcome: 'recorded' });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      assessmentId: ASSESSMENT_ID,
      disposition: {
        id: 'disp-000000000000-rr-x:f-1',
        assessmentId: ASSESSMENT_ID,
        findingId: 'rr-x:f-1',
        candidateHeadSha: HEAD,
        state: 'out-of-scope',
        reason: 'not a file this lane changed (conductor scope rule)',
        evidenceRef: 'scope:000000000000',
        recordedBy: 'conductor',
        recordedAtIso: '2026-10-30T00:00:00.000Z',
      },
    });
  });

  it('refuses when the delegate answers rejected', async () => {
    const { calls, recordFindingDisposition } = makeDispositionFake({ outcome: 'rejected', reason: 'no such finding' });
    const adapter = new ReviewRequestAdapter({ recordFindingDisposition });

    expect(await adapter.recordOutOfScope(outOfScopeRequest())).toEqual({ outcome: 'refused' });
    expect(calls).toHaveLength(1);
  });

  it('refuses when the delegate throws', async () => {
    const { recordFindingDisposition } = makeDispositionFake('throw');
    const adapter = new ReviewRequestAdapter({ recordFindingDisposition });

    expect(await adapter.recordOutOfScope(outOfScopeRequest())).toEqual({ outcome: 'refused' });
  });

  it('refuses when the delegate answers rejected for a later id after an earlier one recorded', async () => {
    const calls: RecordFindingDispositionRequest[] = [];
    const recordFindingDisposition = async (request: RecordFindingDispositionRequest): Promise<RecordFindingDispositionResult> => {
      calls.push(request);
      return calls.length === 1 ? { outcome: 'recorded', assessment: makeAssessment() } : { outcome: 'rejected', reason: 'gone' };
    };
    const adapter = new ReviewRequestAdapter({ recordFindingDisposition });

    expect(await adapter.recordOutOfScope(outOfScopeRequest({ findingIds: ['a:f-1', 'a:f-2'] }))).toEqual({
      outcome: 'refused',
    });
  });

  it('refuses when the disposition delegate is not bound', async () => {
    const adapter = new ReviewRequestAdapter();

    expect(await adapter.recordOutOfScope(outOfScopeRequest())).toEqual({ outcome: 'refused' });
  });

  it.each([
    ['a bad head', { candidateHeadSha: 'not-a-sha' }],
    ['no ids', { findingIds: [] }],
    ['a blank id', { findingIds: ['   '] }],
  ] as const)('refuses %s without calling the delegate', async (_label, overrides) => {
    const { calls, recordFindingDisposition } = makeDispositionFake({ outcome: 'recorded', assessment: makeAssessment() });
    const adapter = new ReviewRequestAdapter({ recordFindingDisposition });

    expect(await adapter.recordOutOfScope(outOfScopeRequest(overrides as Partial<RecordOutOfScopeRequest>))).toEqual({
      outcome: 'refused',
    });
    expect(calls).toHaveLength(0);
  });
});

describe('CiStateAdapter.readHeadCiState', () => {
  it.each([
    ['pending', 'read'],
    ['passed', 'read'],
    ['failed', 'read'],
    ['unknown', 'not-configured'],
  ] as const)('passes %s through with its reason', async (state, reason) => {
    const { calls, inspectHeadCiState } = makeHeadCiFake({
      candidateHeadSha: HEAD,
      state,
      reason,
    });
    const adapter = new CiStateAdapter({ inspectHeadCiState });

    const result = await adapter.readHeadCiState({ headSha: HEAD });

    expect(result).toEqual({ headSha: HEAD, state, reason });
    expect(calls).toEqual([{ candidateHeadSha: HEAD }]);
  });

  it('passes unknown / head-moved through as head-moved', async () => {
    const { inspectHeadCiState } = makeHeadCiFake({
      candidateHeadSha: HEAD,
      state: 'unknown',
      reason: 'head-moved',
    });
    const adapter = new CiStateAdapter({ inspectHeadCiState });

    const result = await adapter.readHeadCiState({ headSha: HEAD });

    expect(result).toEqual({ headSha: HEAD, state: 'unknown', reason: 'head-moved' });
  });

  it('answers unknown/invalid-head for an invalid head without calling the delegate', async () => {
    const { calls, inspectHeadCiState } = makeHeadCiFake({
      candidateHeadSha: HEAD,
      state: 'passed',
      reason: 'read',
    });
    const adapter = new CiStateAdapter({ inspectHeadCiState });

    const result = await adapter.readHeadCiState({ headSha: 'nope' });

    expect(result).toEqual({ headSha: 'nope', state: 'unknown', reason: 'invalid-head' });
    expect(calls).toHaveLength(0);
  });

  it('answers unknown/not-configured when no delegate is bound', async () => {
    const adapter = new CiStateAdapter();

    const result = await adapter.readHeadCiState({ headSha: HEAD });

    expect(result).toEqual({ headSha: HEAD, state: 'unknown', reason: 'not-configured' });
  });

  it('answers unknown/unreadable when the delegate throws', async () => {
    const inspectHeadCiState = async (): Promise<InspectHeadCiStateResult> => {
      throw new Error('forge exploded');
    };
    const adapter = new CiStateAdapter({ inspectHeadCiState });

    const result = await adapter.readHeadCiState({ headSha: HEAD });

    expect(result).toEqual({ headSha: HEAD, state: 'unknown', reason: 'unreadable' });
  });

  it('answers unknown/unreadable when the answer names another head', async () => {
    const { inspectHeadCiState } = makeHeadCiFake({
      candidateHeadSha: OTHER_HEAD,
      state: 'passed',
      reason: 'read',
    });
    const adapter = new CiStateAdapter({ inspectHeadCiState });

    const result = await adapter.readHeadCiState({ headSha: HEAD });

    expect(result).toEqual({ headSha: HEAD, state: 'unknown', reason: 'unreadable' });
  });

  it.each([
    ['passed with head-moved', 'passed', 'head-moved'],
    ['failed with not-configured', 'failed', 'not-configured'],
    ['pending with unreadable', 'pending', 'unreadable'],
    ['an unknown state', 'green', 'read'],
    ['an unknown reason', 'unknown', 'because'],
  ])('answers unknown/unreadable for %s', async (_label, state, reason) => {
    const { inspectHeadCiState } = makeHeadCiFake({
      candidateHeadSha: HEAD,
      state,
      reason,
    } as unknown as InspectHeadCiStateResult);
    const adapter = new CiStateAdapter({ inspectHeadCiState });

    const result = await adapter.readHeadCiState({ headSha: HEAD });

    expect(result).toEqual({ headSha: HEAD, state: 'unknown', reason: 'unreadable' });
  });

  it('answers unknown/unreadable when read reports unknown', async () => {
    const { inspectHeadCiState } = makeHeadCiFake({
      candidateHeadSha: HEAD,
      state: 'unknown',
      reason: 'read',
    });
    const adapter = new CiStateAdapter({ inspectHeadCiState });

    const result = await adapter.readHeadCiState({ headSha: HEAD });

    expect(result).toEqual({ headSha: HEAD, state: 'unknown', reason: 'unreadable' });
  });
});

describe('ReviewRequestAdapter with a chain subject', () => {
  const PROJECT = 'project-example-1';
  const CHAIN = 'example-chain';
  const CHAIN_REQUEST_ID = 'chain-review:example-chain:000000000000';
  const CHAIN_ASSESSMENT_ID = assessmentIdForChain(PROJECT, CHAIN);
  const CHAIN_SUBJECT = { kind: 'chain', projectId: PROJECT, chainName: CHAIN, integrationHeadSha: HEAD } as const;
  const STORED_SUBJECT = {
    kind: 'chain', projectId: PROJECT, attemptId: null, chainName: CHAIN, integrationHeadSha: HEAD,
    briefPackageDigest: null, baseCommit: null,
  } as const;
  const BRIEF_SUBJECT = { kind: 'brief', projectId: PROJECT, briefPackageDigest: 'd'.repeat(64), baseCommit: HEAD } as const;
  const FIND = { attemptId: attemptIdForChain(PROJECT, CHAIN), requestId: CHAIN_REQUEST_ID, candidateHeadSha: HEAD };

  function chainReceipt(overrides: Partial<ReviewReceiptRecord> = {}): ReviewReceiptRecord {
    return makeReceipt({
      id: 'rr-chain-1', assessmentId: CHAIN_ASSESSMENT_ID, projectId: PROJECT, attemptId: attemptIdForChain(PROJECT, CHAIN),
      kind: 'pre-merge', requestId: CHAIN_REQUEST_ID, subject: STORED_SUBJECT, ...overrides,
    });
  }

  function chainAssessment(receipts: ReviewReceiptRecord[]): EvidenceAssessmentRecord {
    return makeAssessment({
      id: CHAIN_ASSESSMENT_ID, projectId: PROJECT, attemptId: attemptIdForChain(PROJECT, CHAIN), reviewReceipts: receipts,
    });
  }

  function chainRequest(overrides: Partial<ReviewRequest> = {}): ReviewRequest {
    return makeReviewRequest({
      requestId: CHAIN_REQUEST_ID, kind: 'pre-merge', attemptId: attemptIdForChain(PROJECT, CHAIN), projectId: PROJECT,
      subject: CHAIN_SUBJECT, diffSummary: 'Combined review of chain example-chain against main at 000000000000', ...overrides,
    });
  }

  function inspecting(receipts: ReviewReceiptRecord[]) {
    return makeInspectFake({ outcome: 'found', assessment: chainAssessment(receipts) } as never);
  }

  it('requests one pre-merge review on the chain-scoped assessment with the chain subject and the scope summary', async () => {
    const { calls, requestIndependentReview } = makeRequestReviewFake({ outcome: 'reviewed', receipt: chainReceipt() });
    const result = await new ReviewRequestAdapter({ requestIndependentReview }).requestReview(chainRequest());
    expect(result.outcome).toBe('receipt');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      assessmentId: CHAIN_ASSESSMENT_ID, projectId: PROJECT, attemptId: `chain:${PROJECT}:${CHAIN}`, candidateHeadSha: HEAD,
      kind: 'pre-merge', requestId: CHAIN_REQUEST_ID, subject: STORED_SUBJECT,
      diffSummary: 'Combined review of chain example-chain against main at 000000000000',
    });
  });

  it('treats a receipt of another subject, head, kind or request id as unknown with receipt-mismatch', async () => {
    for (const receipt of [
      chainReceipt({ subject: { ...STORED_SUBJECT, chainName: 'another' } }),
      chainReceipt({ candidateHeadSha: OTHER_HEAD }),
      chainReceipt({ kind: 'code-review' }),
      chainReceipt({ subject: undefined }),
      chainReceipt({ requestId: 'chain-review:example-chain:ffffffffffff' }),
    ]) {
      const { requestIndependentReview } = makeRequestReviewFake({ outcome: 'reviewed', receipt });
      expect(await new ReviewRequestAdapter({ requestIndependentReview }).requestReview(chainRequest())).toEqual({
        outcome: 'unknown', reason: 'receipt-mismatch',
      });
    }
  });

  it('maps rejections and throws exactly as the attempt path does, and never throws', async () => {
    const rejected = makeRequestReviewFake({ outcome: 'rejected', reason: 'x', rejection: 'not-independent' });
    expect(await new ReviewRequestAdapter({ requestIndependentReview: rejected.requestIndependentReview }).requestReview(chainRequest())).toEqual({
      outcome: 'refused', reason: 'not-independent', detail: null,
    });
    const throwing = async (): Promise<RequestIndependentReviewResult> => {
      throw new Error('boom');
    };
    expect(await new ReviewRequestAdapter({ requestIndependentReview: throwing }).requestReview(chainRequest())).toEqual({
      outcome: 'unknown', reason: 'delegate-failed',
    });
    expect(await new ReviewRequestAdapter().requestReview(chainRequest())).toEqual({
      outcome: 'refused', reason: 'not-configured', detail: null,
    });
  });

  it('refuses a malformed or disagreeing chain request with invalid-request and calls no delegate', async () => {
    const { calls, requestIndependentReview } = makeRequestReviewFake({ outcome: 'reviewed', receipt: chainReceipt() });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });
    const bad: Partial<ReviewRequest>[] = [
      { subject: { ...CHAIN_SUBJECT, integrationHeadSha: OTHER_HEAD } },
      { subject: { ...CHAIN_SUBJECT, chainName: 'Bad/Name' } },
      { subject: { ...CHAIN_SUBJECT, projectId: 'another-project' } },
      { subject: { kind: 'galaxy' } as never },
      { kind: 'code-review' },
      { requestId: 'has space' },
      { diffSummary: 'x'.repeat(3000) },
    ];
    for (const overrides of bad) {
      expect(await adapter.requestReview(chainRequest(overrides))).toEqual({ outcome: 'refused', reason: 'invalid-request', detail: null });
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses an invalid tier on a chain or brief subject as invalid-request and calls no delegate', async () => {
    const { calls, requestIndependentReview } = makeRequestReviewFake({ outcome: 'reviewed', receipt: chainReceipt() });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });
    const briefText = '1. Add the review seat.';
    const manifestRaw = '# manifest\n';
    const computed = computeBriefPackageDigest({ prose: briefText, manifestRaw }, sha256HexDigest);
    if (!computed.ok) {
      throw new Error('fixture digest must compute');
    }
    const briefSubject = { ...BRIEF_SUBJECT, briefPackageDigest: computed.briefDigest };
    const briefRequest = (tier: unknown) => makeReviewRequest({
      kind: 'brief-verify',
      attemptId: attemptIdForBrief(PROJECT, computed.briefDigest),
      projectId: PROJECT,
      subject: briefSubject,
      briefText,
      briefManifestRaw: manifestRaw,
      tier: tier as 1 | 2,
    });
    // A valid tier on each subject path reaches its handler.
    expect((await adapter.requestReview(chainRequest({ tier: 2 }))).outcome).toBe('receipt');
    expect(await adapter.requestReview(briefRequest(2))).toEqual({ outcome: 'unknown', reason: 'receipt-mismatch' });
    const callsBeforeBadTier = calls.length;
    for (const bad of [null, 0, 3, '2', [2], { 0: 2, length: 1 }]) {
      expect(await adapter.requestReview(chainRequest({ tier: bad as never }))).toEqual({
        outcome: 'refused', reason: 'invalid-request', detail: null,
      });
      expect(await adapter.requestReview(briefRequest(bad))).toEqual({
        outcome: 'refused', reason: 'invalid-request', detail: null,
      });
    }
    expect(calls).toHaveLength(callsBeforeBadTier);
  });

  it('refuses a request whose subject is an accessor, even one returning a chain subject, and calls no delegate', async () => {
    const { calls, requestIndependentReview } = makeRequestReviewFake({ outcome: 'reviewed', receipt: chainReceipt() });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });
    const request = { ...chainRequest() } as Record<string, unknown>;
    delete request.subject;
    Object.defineProperty(request, 'subject', { enumerable: true, get: () => CHAIN_SUBJECT });
    expect(await adapter.requestReview(request as unknown as ReviewRequest)).toEqual({
      outcome: 'refused', reason: 'invalid-request', detail: null,
    });
    expect(calls).toHaveLength(0);
  });

  it('refuses a mismatched brief subject and a brief-verify kind with no brief subject as invalid-request', async () => {
    const { calls, requestIndependentReview } = makeRequestReviewFake({ outcome: 'reviewed', receipt: chainReceipt() });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });
    // Chain attempt id, pre-merge kind and diff summary: not a valid brief request.
    expect(await adapter.requestReview(chainRequest({ subject: BRIEF_SUBJECT }))).toEqual({
      outcome: 'refused', reason: 'invalid-request', detail: null,
    });
    // brief-verify with no brief subject.
    expect(await adapter.requestReview(makeReviewRequest({ kind: 'brief-verify' }))).toEqual({
      outcome: 'refused', reason: 'invalid-request', detail: null,
    });
    expect(calls).toHaveLength(0);
  });

  it('keeps an attempt request without a subject, and one restating its own attempt, on the attempt path', async () => {
    const { calls, requestIndependentReview } = makeRequestReviewFake({ outcome: 'reviewed', receipt: makeReceipt() });
    const adapter = new ReviewRequestAdapter({ requestIndependentReview });
    await adapter.requestReview(makeReviewRequest());
    await adapter.requestReview(
      makeReviewRequest({ subject: { kind: 'attempt', projectId: 'project-example-1', attemptId: 'attempt-example-1', headSha: HEAD } }),
    );
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.assessmentId).toBe(ASSESSMENT_ID);
      expect(call.subject).toBeUndefined();
    }
    const other = makeReviewRequest({ subject: { kind: 'attempt', projectId: 'project-example-1', attemptId: 'other', headSha: HEAD } });
    expect(await adapter.requestReview(other)).toEqual({ outcome: 'refused', reason: 'invalid-request', detail: null });
  });

  it('finds the chain receipt of a request id from the chain-scoped assessment', async () => {
    const { calls, inspectAcceptanceEvidence } = inspecting([chainReceipt()]);
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });
    const found = await adapter.findReviewReceipt({ ...FIND, subject: CHAIN_SUBJECT });
    expect(found).toMatchObject({ outcome: 'found', receipt: { receiptId: 'rr-chain-1', requestId: CHAIN_REQUEST_ID, kind: 'pre-merge' } });
    expect(calls[0]).toEqual({ assessmentId: CHAIN_ASSESSMENT_ID });
    const missing = await adapter.findReviewReceipt({ ...FIND, requestId: 'chain-review:example-chain:ffffffffffff', subject: CHAIN_SUBJECT });
    expect(missing).toEqual({ outcome: 'not-found' });
  });

  it('reports a chain receipt of another kind, head or subject as unavailable with receipt-mismatch', async () => {
    for (const receipt of [
      chainReceipt({ kind: 'code-review' }),
      chainReceipt({ candidateHeadSha: OTHER_HEAD }),
      chainReceipt({ subject: undefined }),
      chainReceipt({ subject: { ...STORED_SUBJECT, integrationHeadSha: OTHER_HEAD } }),
    ]) {
      const { inspectAcceptanceEvidence } = inspecting([receipt]);
      const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });
      expect(await adapter.findReviewReceipt({ ...FIND, subject: CHAIN_SUBJECT })).toEqual({
        outcome: 'unavailable', reason: 'receipt-mismatch',
      });
    }
  });

  it('answers unavailable for a brief subject and not-found or unreadable as the store does', async () => {
    const { inspectAcceptanceEvidence } = makeInspectFake({ outcome: 'not-found' } as never);
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });
    expect(await adapter.findReviewReceipt({ ...FIND, subject: CHAIN_SUBJECT })).toEqual({ outcome: 'not-found' });
    expect(await adapter.findReviewReceipt({ ...FIND, subject: BRIEF_SUBJECT })).toEqual({
      outcome: 'unavailable', reason: 'invalid-request',
    });
    const throwing = new ReviewRequestAdapter({
      inspectAcceptanceEvidence: async () => {
        throw new Error('boom');
      },
    });
    expect(await throwing.findReviewReceipt({ ...FIND, subject: CHAIN_SUBJECT })).toEqual({
      outcome: 'unavailable', reason: 'unreadable',
    });
  });

  it('finds the latest chain receipt of one kind and refuses a brief subject', async () => {
    const older = chainReceipt({ id: 'rr-old', requestId: 'chain-review:example-chain:aaaaaaaaaaaa', completedAtIso: '2026-10-01T00:00:00.000Z' });
    const newer = chainReceipt({ id: 'rr-new', completedAtIso: '2026-10-02T00:00:00.000Z' });
    const { inspectAcceptanceEvidence } = inspecting([older, newer]);
    const adapter = new ReviewRequestAdapter({ inspectAcceptanceEvidence });
    const base = { attemptId: attemptIdForChain(PROJECT, CHAIN), candidateHeadSha: HEAD };
    const latest = await adapter.findLatestReceiptOfKind({ ...base, kind: 'pre-merge', subject: CHAIN_SUBJECT });
    expect(latest).toMatchObject({ outcome: 'found', receipt: { receiptId: 'rr-new', kind: 'pre-merge' } });
    expect(await adapter.findLatestReceiptOfKind({ ...base, kind: 'code-review', subject: CHAIN_SUBJECT })).toEqual({ outcome: 'not-found' });
    expect(await adapter.findLatestReceiptOfKind({ ...base, kind: 'pre-merge', subject: BRIEF_SUBJECT })).toEqual({
      outcome: 'unavailable', reason: 'invalid-request',
    });
  });
});
