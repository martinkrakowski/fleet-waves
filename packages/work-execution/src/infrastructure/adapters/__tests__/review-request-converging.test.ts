/** The converging flag of a re-review on its way to the reviewer, and the recorded follow-ups on their way back. */
import {
  EvidenceAssessmentRepositoryAdapter,
  InspectAcceptanceEvidenceUseCase,
  RecordFindingDispositionUseCase,
  assessmentIdForAttempt,
} from '@fleet/evidence-and-acceptance';
import type {
  EvidenceAssessmentRecord,
  RequestIndependentReviewRequest,
  ReviewFindingRecord,
  ReviewReceiptRecord,
} from '@fleet/evidence-and-acceptance';
import { describe, expect, it } from 'vitest';

import type { ReviewReceiptSummary, ReviewRequest } from '../../../application/ports/out/ReviewRequestPort.out-port.js';
import { ReviewRequestAdapter } from '../ReviewRequestAdapter.adapter.js';

const ATTEMPT_ID = 'attempt-example-1';
const ASSESSMENT_ID = assessmentIdForAttempt(ATTEMPT_ID);
const HEAD = 'a'.repeat(40);
const REQUEST_ID = 'review-01JB00000000000000000000NN';
const REVIEWER = 'example-provider/grok-4.7';
const IMPLEMENTER = 'example-provider/glm-5.3';
const NOW = '2026-10-28T00:00:00.000Z';
const FOLLOW_UP_REF = `followup:${HEAD.slice(0, 12)}`;
const REFUSED = { outcome: 'refused', reason: 'invalid-request', detail: null };

const PLAIN = {
  fixBaseSha: 'b'.repeat(40),
  priorFindings: [{ findingId: 'f-1', severity: 'major', filePath: 'src/a.ts', line: 3, summary: 'old defect' }],
};

/** Sends a request with this context, as the text a job reads back; answers the result and what the reviewer got. */
async function send(contextText: string, kind: ReviewRequest['kind'] = 'code-review') {
  const calls: RequestIndependentReviewRequest[] = [];
  const adapter = new ReviewRequestAdapter({
    requestIndependentReview: async (request) => {
      calls.push(request);
      return { outcome: 'rejected', reason: 'no reviewer here', rejection: 'review-unavailable' };
    },
  });
  const request = {
    requestId: REQUEST_ID, kind, attemptId: ATTEMPT_ID, projectId: 'project-example-1', candidateHeadSha: HEAD,
    policyRevision: 'policy-example-1', implementerModel: IMPLEMENTER, reviewerModel: REVIEWER,
  };
  const text = `${JSON.stringify(request).slice(0, -1)},"reReview":${contextText}}`;
  const result = await adapter.requestReview(JSON.parse(text) as ReviewRequest);
  return { result, calls };
}

/** The text of the plain context with one more key, whatever that key is. */
const withKey = (key: string, value: unknown): string =>
  `${JSON.stringify(PLAIN).slice(0, -1)},${JSON.stringify(key)}:${JSON.stringify(value)}}`;

describe('the converging flag of a review request', () => {
  it('forwards the converging flag to a code review and to no other kind', async () => {
    const code = await send(withKey('converging', true));
    expect(code.calls.map((call) => call.reReview)).toEqual([{ ...PLAIN, converging: true }]);
    for (const kind of ['brief-check', 'pre-merge'] as const) {
      const other = await send(withKey('converging', true), kind);
      expect(other.calls).toHaveLength(1);
      expect(other.calls[0]).not.toHaveProperty('reReview');
    }
  });

  it('forwards a plain re-review without the flag', async () => {
    const { calls } = await send(JSON.stringify(PLAIN));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.reReview).toStrictEqual(PLAIN);
  });

  it('refuses a converging value that is not true and calls no reviewer', async () => {
    for (const value of [false, null, 1, 0, 'true', '', [true], { value: true }]) {
      const { result, calls } = await send(withKey('converging', value));
      expect(result, JSON.stringify(value)).toEqual(REFUSED);
      expect(calls).toEqual([]);
    }
    // An own key without a value is not an absent key.
    const calls: unknown[] = [];
    const adapter = new ReviewRequestAdapter({
      requestIndependentReview: async (request) => {
        calls.push(request);
        throw new Error('not expected');
      },
    });
    const base = {
      requestId: REQUEST_ID, kind: 'code-review', attemptId: ATTEMPT_ID, projectId: 'project-example-1',
      candidateHeadSha: HEAD, policyRevision: 'policy-example-1', implementerModel: IMPLEMENTER, reviewerModel: REVIEWER,
    };
    const request = { ...base, reReview: { ...PLAIN, converging: undefined } } as unknown as ReviewRequest;
    expect(await adapter.requestReview(request)).toEqual(REFUSED);
    expect(calls).toEqual([]);
  });

  it('ignores an unknown or reserved key of the context and never copies it', async () => {
    for (const key of ['note', 'Converging', '__proto__', 'constructor', 'prototype']) {
      const { calls } = await send(withKey(key, { converging: true }));
      expect(calls.map((call) => call.reReview), key).toStrictEqual([PLAIN]);
      expect(Object.keys(calls[0]?.reReview ?? {}), key).toEqual(Object.keys(PLAIN));
    }
  });

  it('refuses a converging context whose prior findings are missing or not an array', async () => {
    for (const priorFindings of [undefined, null, 'x', { length: 1, 0: PLAIN.priorFindings[0] }]) {
      const { result, calls } = await send(JSON.stringify({ ...PLAIN, priorFindings, converging: true }));
      expect(result).toEqual(REFUSED);
      expect(calls).toEqual([]);
    }
  });
});

function finding(id: string, over: Partial<ReviewFindingRecord> = {}): ReviewFindingRecord {
  return {
    findingId: id, severity: 'major', summary: `text of ${id}`, filePath: 'src/a.ts', line: 3,
    state: 'unresolved', dispositionReason: null, dispositionEvidenceRef: null, ...over,
  };
}

const followUp = (id: string, over: Partial<ReviewFindingRecord> = {}): ReviewFindingRecord =>
  finding(id, { state: 'out-of-scope', dispositionReason: 'later', dispositionEvidenceRef: FOLLOW_UP_REF, ...over });

function assessmentOf(findings: readonly ReviewFindingRecord[]): EvidenceAssessmentRecord {
  const receipt: ReviewReceiptRecord = {
    id: 'receipt-1', assessmentId: ASSESSMENT_ID, projectId: 'project-example-1', attemptId: ATTEMPT_ID,
    candidateHeadSha: HEAD, reviewerModel: REVIEWER, implementerModel: IMPLEMENTER, readOnlyVerified: true,
    result: 'fail', findings, evidenceRef: 'evidence://example/review', policyRevision: 'policy-example-1',
    completedAtIso: NOW, kind: 'code-review', requestId: REQUEST_ID,
  };
  return {
    id: ASSESSMENT_ID, projectId: 'project-example-1', attemptId: ATTEMPT_ID, candidateHeadSha: HEAD,
    policyRevision: 'policy-example-1', implementerModel: IMPLEMENTER, requiredChecks: [], state: 'pending',
    verificationReceipts: [], reviewReceipts: [receipt], findingDispositions: [], acceptanceReceiptId: null,
    blockers: [], revision: 1, updatedAtIso: NOW,
  };
}

/** The receipt as both reads give it; they must agree. */
async function readBack(adapter: ReviewRequestAdapter): Promise<ReviewReceiptSummary> {
  const at = { attemptId: ATTEMPT_ID, candidateHeadSha: HEAD };
  const asked = await adapter.findReviewReceipt({ ...at, requestId: REQUEST_ID });
  const latest = await adapter.findLatestReceiptOfKind({ ...at, kind: 'code-review' });
  if (asked.outcome !== 'found' || latest.outcome !== 'found') {
    throw new Error(`no receipt: ${asked.outcome}, ${latest.outcome}`);
  }
  expect(latest.receipt).toEqual(asked.receipt);
  return asked.receipt;
}

const storedAs = (findings: readonly ReviewFindingRecord[]): Promise<ReviewReceiptSummary> =>
  readBack(new ReviewRequestAdapter({
    inspectAcceptanceEvidence: async () => ({ outcome: 'found', assessment: assessmentOf(findings) }),
  }));

/** The adapter over a real evidence store that holds one failed review with these findings. */
async function overStore(findings: readonly ReviewFindingRecord[]): Promise<ReviewRequestAdapter> {
  const repo = new EvidenceAssessmentRepositoryAdapter();
  await repo.saveAssessment(assessmentOf(findings));
  const recorder = new RecordFindingDispositionUseCase({ repo });
  const inspector = new InspectAcceptanceEvidenceUseCase({ repo });
  return new ReviewRequestAdapter({
    recordFindingDisposition: (request) => recorder.recordFindingDisposition(request),
    inspectAcceptanceEvidence: (request) => inspector.inspectAcceptanceEvidence(request),
  });
}

describe('the follow-ups of a stored receipt', () => {
  const THREE = [finding('f-1'), finding('f-2'), finding('f-3', { severity: 'nit' })];

  it('reads the recorded follow-ups of a receipt back by id', async () => {
    const adapter = await overStore(THREE);
    const before = await readBack(adapter);
    const recorded = await adapter.recordOutOfScope({
      attemptId: ATTEMPT_ID, candidateHeadSha: HEAD, findingIds: ['f-2'], basis: 'follow-up', nowIso: NOW,
    });
    expect(recorded).toEqual({ outcome: 'recorded' });
    // Nothing but the ids is new: the verdict, the findings and their severities stay.
    expect(await readBack(adapter)).toEqual({ ...before, followUpFindingIds: ['f-2'] });
    expect(before.verdict).toBe('failed');
  });

  it('a finding set aside by the path rule is no follow-up', async () => {
    const adapter = await overStore(THREE);
    const at = { attemptId: ATTEMPT_ID, candidateHeadSha: HEAD, nowIso: NOW };
    expect(await adapter.recordOutOfScope({ ...at, findingIds: ['f-1'] })).toEqual({ outcome: 'recorded' });
    expect(await readBack(adapter)).not.toHaveProperty('followUpFindingIds');
    expect(await adapter.recordOutOfScope({ ...at, findingIds: ['f-2'], basis: 'follow-up' })).toEqual({ outcome: 'recorded' });
    expect((await readBack(adapter)).followUpFindingIds).toEqual(['f-2']);
  });

  it('a receipt without follow-ups has no such field', async () => {
    const others = [
      finding('f-1'),
      followUp('f-2', { state: 'unresolved' }),
      followUp('f-3', { state: 'fixed' }),
      followUp('f-4', { dispositionEvidenceRef: `followup:${'b'.repeat(12)}` }),
      followUp('f-5', { dispositionEvidenceRef: `followup:${HEAD}` }),
      followUp('f-6', { dispositionEvidenceRef: 'followup:' }),
      followUp('f-7', { dispositionEvidenceRef: null }),
    ];
    for (const findings of [[], others]) {
      expect(await storedAs(findings)).not.toHaveProperty('followUpFindingIds');
    }
    expect((await storedAs([...others, followUp('f-8')])).followUpFindingIds).toEqual(['f-8']);
  });

  it('unreadable stored findings give no follow-up ids', async () => {
    const unreadable = followUp('f-2');
    Object.defineProperty(unreadable, 'dispositionEvidenceRef', {
      get: () => {
        throw new Error('not readable');
      },
    });
    const receipt = await storedAs([followUp('f-1'), unreadable]);
    expect(receipt.findings.map(({ findingId }) => findingId)).toEqual(['f-1', 'f-2']);
    expect(receipt).not.toHaveProperty('followUpFindingIds');
  });

  it('names the follow-ups of at most 999 findings', async () => {
    const list = (length: number) => Array.from({ length }, (_, index) => followUp(`f-${index}`));
    expect((await storedAs(list(999))).followUpFindingIds).toHaveLength(999);
    const over = await storedAs(list(1000));
    expect(over.findings).toHaveLength(1000);
    expect(over).not.toHaveProperty('followUpFindingIds');
  });
});
