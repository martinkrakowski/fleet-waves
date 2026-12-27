import { describe, expect, it, vi } from 'vitest';

import { EvidenceAssessment } from '../../../domain/entities/EvidenceAssessment.js';
import type { EvidenceAssessmentRecord, ReviewReceiptRecord } from '../../../domain/evidence-records.js';
import type { RecordReviewSupersessionRequest } from '../../ports/in/RecordReviewSupersessionPort.in-port.js';
import {
  EvidenceAssessmentRevisionConflictError,
  type EvidenceAssessmentRepositoryPort,
} from '../../ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import { RecordReviewSupersessionUseCase } from '../RecordReviewSupersessionUseCase.use-case.js';

const HEAD = '1111111111111111111111111111111111111111';
const SECRET = 'EACCES: permission denied, open /srv/state/assessments.json';

const receipt: ReviewReceiptRecord = {
  id: 'rr-1', assessmentId: 'asm-1', projectId: 'proj-1', attemptId: 'att-1', candidateHeadSha: HEAD,
  reviewerModel: 'seat-a/reviewer', implementerModel: 'seat-i/implementer', readOnlyVerified: true, result: 'fail',
  findings: [], evidenceRef: 'ref-rr-1', policyRevision: 'pol-1', completedAtIso: '2026-11-16T10:00:00.000Z',
};

const stored: EvidenceAssessmentRecord = {
  id: 'asm-1', projectId: 'proj-1', attemptId: 'att-1', candidateHeadSha: HEAD, policyRevision: 'pol-1',
  implementerModel: 'seat-i/implementer', requiredChecks: ['build'], state: 'pending', verificationReceipts: [],
  reviewReceipts: [receipt], findingDispositions: [], acceptanceReceiptId: null, blockers: [], revision: 3,
  updatedAtIso: '2026-11-16T10:00:00.000Z',
};

const request: RecordReviewSupersessionRequest = {
  assessmentId: 'asm-1', receiptId: 'rr-1', candidateHeadSha: HEAD, supersedingReviewKey: 'review/second',
  nowIso: '2026-11-16T10:01:00.000Z',
};

function setup(found: EvidenceAssessmentRecord | null = stored) {
  const findAssessmentById = vi.fn<EvidenceAssessmentRepositoryPort['findAssessmentById']>(async () => found);
  const saveAssessment = vi.fn<EvidenceAssessmentRepositoryPort['saveAssessment']>(async () => undefined);
  const useCase = new RecordReviewSupersessionUseCase({
    repo: { findAssessmentById, saveAssessment, findAssessmentByHead: async () => null },
  });
  return { useCase, findAssessmentById, saveAssessment };
}

describe('review supersession store errors', () => {
  it('returns unavailable when finding the assessment throws a store error', async () => {
    const { useCase, findAssessmentById, saveAssessment } = setup();
    findAssessmentById.mockRejectedValue(new Error(SECRET));

    await expect(useCase.recordReviewSupersession(request)).resolves.toEqual({
      outcome: 'unavailable', reason: 'assessment-store-unreadable',
    });
    expect(saveAssessment).not.toHaveBeenCalled();
  });

  it('returns unavailable when saving the updated assessment throws a store error', async () => {
    const errors = [
      new Error(SECRET),
      new Error('lock timeout on /srv/state/assessments.lock'),
      new EvidenceAssessmentRevisionConflictError('asm-1', 4, SECRET),
    ];
    for (const error of errors) {
      const { useCase, saveAssessment } = setup();
      saveAssessment.mockRejectedValue(error);

      await expect(useCase.recordReviewSupersession(request)).resolves.toEqual({
        outcome: 'unavailable', reason: 'assessment-store-write-failed',
      });
      expect(saveAssessment).toHaveBeenCalledTimes(1);
    }
  });

  it('returns rejected for missing, malformed, or head-mismatched assessments', async () => {
    const cases: readonly (EvidenceAssessmentRecord | null)[] = [
      null,
      { ...stored, projectId: ' ' },
      { ...stored, candidateHeadSha: '2222222222222222222222222222222222222222' },
    ];
    for (const found of cases) {
      const { useCase, saveAssessment } = setup(found);

      const result = await useCase.recordReviewSupersession(request);

      expect(result.outcome).toBe('rejected');
      expect(saveAssessment).not.toHaveBeenCalled();
    }
    const { useCase, saveAssessment } = setup();
    const unknownReceipt = await useCase.recordReviewSupersession({ ...request, receiptId: 'rr-unknown' });
    expect(unknownReceipt.outcome).toBe('rejected');
    expect(saveAssessment).not.toHaveBeenCalled();
  });

  it('returns rejected for null or blank supersession requests without touching the repository', async () => {
    const { useCase, findAssessmentById, saveAssessment } = setup();
    const fields = ['assessmentId', 'receiptId', 'candidateHeadSha', 'supersedingReviewKey'] as const;
    const invalid = [
      null as unknown as RecordReviewSupersessionRequest,
      ...fields.flatMap((field) => ['', '  '].map((blank) => ({ ...request, [field]: blank }))),
    ];
    for (const candidate of invalid) {
      const result = await useCase.recordReviewSupersession(candidate);

      expect(result.outcome).toBe('rejected');
    }
    expect(findAssessmentById).not.toHaveBeenCalled();
    expect(saveAssessment).not.toHaveBeenCalled();
  });

  it('records a valid supersession and recomputes assessment blockers', async () => {
    const { useCase, saveAssessment } = setup();

    const result = await useCase.recordReviewSupersession(request);

    expect(result.outcome).toBe('recorded');
    const saved = saveAssessment.mock.calls[0]?.[0] as EvidenceAssessmentRecord;
    expect(result).toEqual({ outcome: 'recorded', assessment: saved });
    expect(saved.revision).toBe(stored.revision + 1);
    expect(saved.blockers).toEqual([...EvidenceAssessment.fromRecord(saved).collectBlockers()]);
    expect(saved.blockers.length).toBeGreaterThan(0);
    expect(saved.state).toBe('blocked');
  });

  it('treats an already-recorded supersession as idempotent without saving', async () => {
    const first = setup();
    await first.useCase.recordReviewSupersession(request);
    const recorded = first.saveAssessment.mock.calls[0]?.[0] as EvidenceAssessmentRecord;
    const { useCase, saveAssessment } = setup(recorded);

    await expect(useCase.recordReviewSupersession(request)).resolves.toEqual({
      outcome: 'recorded', assessment: recorded,
    });
    expect(saveAssessment).not.toHaveBeenCalled();
  });
});
