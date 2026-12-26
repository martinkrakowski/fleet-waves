import { describe, expect, it, vi } from 'vitest';

import type { EvidenceAssessmentRecord, ReceiptSubject, ReviewFindingRecord } from '../../../domain/evidence-records.js';
import type {
  ArchiveEvidenceRequest,
  ArchiveEvidenceResult,
  EvidenceArchivePort,
} from '../../ports/out/EvidenceArchivePort.out-port.js';
import {
  EvidenceAssessmentRevisionConflictError,
  type EvidenceAssessmentRepositoryPort,
} from '../../ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import type {
  IndependentReviewPort,
  RunIndependentReviewRequest,
  RunIndependentReviewResult,
} from '../../ports/out/IndependentReviewPort.out-port.js';
import type {
  CheckReviewerSeatRequest,
  EvidenceSeatPolicyPort,
  ReviewerSeatCheck,
} from '../../ports/out/EvidenceSeatPolicyPort.out-port.js';
import type { RequestIndependentReviewRequest } from '../../ports/in/RequestIndependentReviewPort.in-port.js';
import { ReviewReceipt } from '../../../domain/entities/ReviewReceipt.js';
import {
  assessmentIdForBrief,
  attemptIdForBrief,
  declaredReviewFinding,
  isValidChainName,
  receiptSubjectOf,
} from '../../../domain/evidence-records.js';
import { RequestIndependentReviewUseCase } from '../RequestIndependentReviewUseCase.use-case.js';

const HEAD1 = '1111111111111111111111111111111111111111';
const HEAD2 = '2222222222222222222222222222222222222222';

class InMemoryAssessmentRepo implements EvidenceAssessmentRepositoryPort {
  private readonly records = new Map<string, EvidenceAssessmentRecord>();

  constructor(initialRecords: EvidenceAssessmentRecord[] = []) {
    for (const record of initialRecords) {
      this.records.set(record.id, { ...record });
    }
  }

  async saveAssessment(record: EvidenceAssessmentRecord): Promise<void> {
    this.records.set(record.id, { ...record });
  }

  async findAssessmentById(assessmentId: string): Promise<EvidenceAssessmentRecord | null> {
    const record = this.records.get(assessmentId);
    return record ? { ...record } : null;
  }

  async findAssessmentByHead(candidateHeadSha: string): Promise<EvidenceAssessmentRecord | null> {
    for (const record of this.records.values()) {
      if (record.candidateHeadSha === candidateHeadSha) {
        return { ...record };
      }
    }
    return null;
  }
}

/** A repository whose save is refused as a lost race (stale revision). */
class RevisionConflictOnSaveRepo extends InMemoryAssessmentRepo {
  async saveAssessment(record: EvidenceAssessmentRecord): Promise<void> {
    throw new EvidenceAssessmentRevisionConflictError(
      record.id,
      record.revision,
      'store revision moved under the writer',
    );
  }
}

class StubReviewer implements IndependentReviewPort {
  calls: RunIndependentReviewRequest[] = [];

  async runIndependentReview(
    request: RunIndependentReviewRequest,
  ): Promise<RunIndependentReviewResult> {
    this.calls.push(request);
    return {
      outcome: 'completed',
      readOnlyVerified: true,
      result: 'pass',
      findings: [],
      rawOutput: 'clean review',
      completedAtIso: '2026-10-15T12:00:00.000Z',
    };
  }
}

class StubArchive implements EvidenceArchivePort {
  calls: ArchiveEvidenceRequest[] = [];

  async archiveEvidence(request: ArchiveEvidenceRequest): Promise<ArchiveEvidenceResult> {
    this.calls.push(request);
    return {
      evidenceRef: `ref-${request.artifactId}`,
      digest: 'digest-1',
    };
  }

  async readArchivedEvidence(_evidenceRef: string): Promise<string | null> {
    return 'content';
  }
}

class StubSeatPolicy implements EvidenceSeatPolicyPort {
  calls: string[] = [];

  constructor(private readonly result: ReviewerSeatCheck) {}

  async checkReviewerSeat(request: CheckReviewerSeatRequest): Promise<ReviewerSeatCheck> {
    this.calls.push(request.reviewerModel);
    return this.result;
  }
}

function sampleRecord(overrides: Partial<EvidenceAssessmentRecord> = {}): EvidenceAssessmentRecord {
  return {
    id: 'asm-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD1,
    policyRevision: 'pol-1',
    implementerModel: 'anthropic/claude-3-5-sonnet',
    requiredChecks: [],
    state: 'pending',
    verificationReceipts: [],
    reviewReceipts: [],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision: 0,
    updatedAtIso: '2026-10-15T12:00:00.000Z',
    ...overrides,
  };
}

describe('RequestIndependentReviewUseCase assessment presence (M13)', () => {
  it('returns rejected when no assessment exists for the assessmentId', async () => {
    const repo = new InMemoryAssessmentRepo([]);
    const reviewer = new StubReviewer();
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

    const result = await useCase.requestIndependentReview({
      assessmentId: 'asm-nonexistent',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('No assessment exists');
    }
    // Must not call reviewer or archive when assessment is absent
    expect(reviewer.calls).toHaveLength(0);
    expect(archive.calls).toHaveLength(0);
  });

  it('returns rejected when existing assessment has a different candidate head sha', async () => {
    const existing = sampleRecord({ candidateHeadSha: HEAD1 });
    const repo = new InMemoryAssessmentRepo([existing]);
    const reviewer = new StubReviewer();
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

    const result = await useCase.requestIndependentReview({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD2, // mismatched head!
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('candidate head');
    }
    expect(reviewer.calls).toHaveLength(0);
  });

  it('records review receipt and updates assessment when assessment exists for the head', async () => {
    const existing = sampleRecord({ candidateHeadSha: HEAD1 });
    const repo = new InMemoryAssessmentRepo([existing]);
    const reviewer = new StubReviewer();
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

    const result = await useCase.requestIndependentReview({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
    });

    expect(result.outcome).toBe('reviewed');
    if (result.outcome === 'reviewed') {
      expect(result.receipt.result).toBe('pass');
      expect(result.receipt.candidateHeadSha).toBe(HEAD1);
    }

    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts).toHaveLength(1);
    expect(stored?.reviewReceipts[0].reviewerModel).toBe('openai/gpt-4o');
  });

  it('suffixes a second requestId-less receipt id with the receipt count on the same head (KF-33b2)', async () => {
    const existing = sampleRecord({ candidateHeadSha: HEAD1 });
    const repo = new InMemoryAssessmentRepo([existing]);
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer: new StubReviewer(), archive: new StubArchive() });

    const first = await useCase.requestIndependentReview({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
    });
    expect(first.outcome).toBe('reviewed');
    if (first.outcome === 'reviewed') {
      expect(first.receipt.id).toBe('rr-asm-1-11111111');
    }

    const second = await useCase.requestIndependentReview({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
    });
    expect(second.outcome).toBe('reviewed');
    if (second.outcome === 'reviewed') {
      expect(second.receipt.id).toBe('rr-asm-1-11111111-1');
    }
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts.map((receipt) => receipt.id)).toEqual(['rr-asm-1-11111111', 'rr-asm-1-11111111-1']);
  });

  it('stores reviewer-reported finding states as unresolved with no disposition', async () => {
    const existing = sampleRecord({ candidateHeadSha: HEAD1 });
    const repo = new InMemoryAssessmentRepo([existing]);
    class FixedFindingReviewer extends StubReviewer {
      override async runIndependentReview(
        request: RunIndependentReviewRequest,
      ): Promise<RunIndependentReviewResult> {
        const base = await super.runIndependentReview(request);
        return {
          ...base,
          findings: [
            {
              findingId: 'f-1',
              severity: 'major',
              summary: 'claimed fixed by the reviewer',
              filePath: null,
              line: null,
              state: 'fixed',
              dispositionReason: 'reviewer says so',
              dispositionEvidenceRef: 'nowhere',
            },
          ],
        } as RunIndependentReviewResult;
      }
    }
    const useCase = new RequestIndependentReviewUseCase({
      repo,
      reviewer: new FixedFindingReviewer(),
      archive: new StubArchive(),
    });

    const result = await useCase.requestIndependentReview({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
    });

    expect(result.outcome).toBe('reviewed');
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts[0].findings).toEqual([
      expect.objectContaining({
        findingId: 'rr-asm-1-11111111:f-1',
        state: 'unresolved',
        dispositionReason: null,
        dispositionEvidenceRef: null,
      }),
    ]);
  });
});

describe('free-seat policy and requested reviewer (FS3b)', () => {
  it('refuses with the seat policy reason and never calls reviewer or archive', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const reviewer = new StubReviewer();
    const archive = new StubArchive();
    const seatPolicy = new StubSeatPolicy({
      outcome: 'refused',
      reason: 'reviewer model is free',
    });
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive, seatPolicy });

    const result = await useCase.requestIndependentReview({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toBe('reviewer model is free');
    }
    expect(reviewer.calls).toHaveLength(0);
    expect(archive.calls).toHaveLength(0);
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.requestedReviewerModel).toBeUndefined();
  });

  it('records the requested reviewer when the seat policy allows it', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const reviewer = new StubReviewer();
    const archive = new StubArchive();
    const seatPolicy = new StubSeatPolicy({ outcome: 'allowed' });
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive, seatPolicy });

    const result = await useCase.requestIndependentReview({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
    });

    expect(result.outcome).toBe('reviewed');
    expect(seatPolicy.calls).toEqual(['openai/gpt-4o']);
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.requestedReviewerModel).toBe('openai/gpt-4o');
  });

  it('binds the requested reviewer when the reviewer is unavailable', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const reviewer = new StubReviewer();
    reviewer.runIndependentReview = async () => ({
      outcome: 'unavailable',
      reason: 'seat is busy',
      code: 'transport-failed',
    });
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

    const result = await useCase.requestIndependentReview({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toBe('seat is busy');
    }
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.requestedReviewerModel).toBe('openai/gpt-4o');
    expect(stored?.revision).toBe(1);
  });

  it('stores the requested reviewer trimmed when the request carries whitespace', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const reviewer = new StubReviewer();
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

    const result = await useCase.requestIndependentReview({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: ' openai/gpt-4o ',
    });

    expect(result.outcome).toBe('reviewed');
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.requestedReviewerModel).toBe('openai/gpt-4o');
  });

  it('returns the rejection, not a throw, when the unavailable-path save hits a revision conflict', async () => {
    const repo = new RevisionConflictOnSaveRepo([sampleRecord()]);
    const reviewer = new StubReviewer();
    reviewer.runIndependentReview = async () => ({
      outcome: 'unavailable',
      reason: 'seat is busy',
      code: 'transport-failed',
    });
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

    const result = await useCase.requestIndependentReview({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toBe('seat is busy');
    }
  });
});

describe('brief-check requires the brief text (SEC-4)', () => {
  const REQUEST_ID = 'review-01JB0000000000000000000001';

  function requestFor(
    kind: 'brief-check' | 'code-review',
    briefText?: string,
  ): RequestIndependentReviewRequest {
    return {
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
      kind,
      ...(briefText !== undefined ? { briefText } : {}),
    };
  }

  it('refuses a brief-check without the brief text as invalid-request before any transport call or write', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const reviewer = new StubReviewer();
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

    const requests = [
      { ...requestFor('brief-check'), requestId: REQUEST_ID },
      { ...requestFor('brief-check', ''), requestId: REQUEST_ID },
      { ...requestFor('brief-check', '   '), requestId: REQUEST_ID },
    ];
    for (const request of requests) {
      const result = await useCase.requestIndependentReview(request);
      expect(result.outcome).toBe('rejected');
      if (result.outcome === 'rejected') {
        expect(result.rejection).toBe('invalid-request');
        expect(result.reason).toBe('A brief-check review requires the brief text');
      }
    }
    expect(reviewer.calls).toHaveLength(0);
    expect(archive.calls).toHaveLength(0);
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts).toHaveLength(0);
    expect(stored?.revision).toBe(0);
  });

  it('a refused brief-check consumes no request id: the same id with a real brief is reviewed', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const reviewer = new StubReviewer();
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

    const refused = await useCase.requestIndependentReview({ ...requestFor('brief-check'), requestId: REQUEST_ID });
    expect(refused.outcome).toBe('rejected');

    const retried = await useCase.requestIndependentReview({
      ...requestFor('brief-check', 'Do the thing.'),
      requestId: REQUEST_ID,
    });
    expect(retried.outcome).toBe('reviewed');
    expect(reviewer.calls).toHaveLength(1);
  });

  it('still runs a brief-check carrying a real briefText', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const reviewer = new StubReviewer();
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

    const result = await useCase.requestIndependentReview(
      requestFor('brief-check', 'Do the thing.'),
    );

    expect(result.outcome).toBe('reviewed');
    expect(reviewer.calls).toHaveLength(1);
    expect(reviewer.calls[0]?.kind).toBe('brief-check');
    expect(reviewer.calls[0]?.briefText).toBe('Do the thing.');
  });

  it.each([
    ['code-review', true],
    ['pre-merge', true],
    ['brief-check', false],
  ] as const)('hands the reserved scope of the brief to a %s: %s', async (kind, handed) => {
    const reviewer = new StubReviewer();
    const useCase = new RequestIndependentReviewUseCase({
      repo: new InMemoryAssessmentRepo([sampleRecord()]),
      reviewer,
      archive: new StubArchive(),
    });
    const reservedScope = { reservedParts: ['the command registration -> UNIT-2'], ownedPaths: ['src/a.ts'] };
    await useCase.requestIndependentReview({
      ...requestFor('code-review', kind === 'brief-check' ? 'Do the thing.' : undefined),
      kind,
      requestId: REQUEST_ID,
      reservedScope,
    });
    expect(reviewer.calls).toHaveLength(1);
    expect(reviewer.calls[0]?.reservedScope).toEqual(handed ? reservedScope : undefined);
  });

  it('still runs a code-review without a briefText', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const reviewer = new StubReviewer();
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

    const result = await useCase.requestIndependentReview(requestFor('code-review'));

    expect(result.outcome).toBe('reviewed');
    expect(reviewer.calls).toHaveLength(1);
    expect(reviewer.calls[0]?.kind).toBe('code-review');
    expect('briefText' in reviewer.calls[0]).toBe(false);
  });
});

describe('unknown cause codes on receipts and the chain-name guard (RV2, CO9 #774)', () => {
  const REQUEST_ID = 'review-01JB0000000000000000000002';

  function codeReviewRequest(): RequestIndependentReviewRequest {
    return {
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
      kind: 'code-review',
      requestId: REQUEST_ID,
    };
  }

  const DIAGNOSTICS = {
    responseChars: 10, jsonParsed: true, verdictToken: 'FAIL', findingsDeclared: 0, findingsParsed: 0,
    finishReason: 'stop', truncated: false, inputChars: 99,
  } as const;

  function unknownReviewer(unknownReason: string): StubReviewer {
    const reviewer = new StubReviewer();
    const delegate = reviewer.runIndependentReview.bind(reviewer);
    reviewer.runIndependentReview = async (request) => {
      // The default stub answer is discarded; only the call is recorded.
      await delegate(request);
      return {
        outcome: 'completed',
        readOnlyVerified: true,
        result: 'unknown',
        findings: [],
        rawOutput: 'the reviewer could not decide',
        completedAtIso: '2026-11-06T00:00:00.000Z',
        unknownReason: unknownReason as never,
        diagnostics: DIAGNOSTICS,
      };
    };
    return reviewer;
  }

  for (const unknownReason of ['empty', 'unparseable-verdict', 'no-findings-on-fail']) {
    it(`stores unknownReason '${unknownReason}' on the receipt and replays it without a second review`, async () => {
      const repo = new InMemoryAssessmentRepo([sampleRecord()]);
      const reviewer = unknownReviewer(unknownReason);
      const archive = new StubArchive();
      const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

      const first = await useCase.requestIndependentReview(codeReviewRequest());
      expect(first.outcome).toBe('reviewed');
      if (first.outcome !== 'reviewed') {
        throw new Error('expected a recorded review');
      }
      expect(first.receipt.result).toBe('unknown');
      expect(first.receipt.unknownReason).toBe(unknownReason);

      const stored = await repo.findAssessmentById('asm-1');
      expect(stored?.reviewReceipts[0]?.unknownReason).toBe(unknownReason);
      expect(stored?.reviewReceipts[0]?.diagnostics).toEqual(DIAGNOSTICS);

      // Replaying the same requestId returns the stored receipt, unknownReason
      // included, without running a second review.
      const replay = await useCase.requestIndependentReview(codeReviewRequest());
      expect(replay).toEqual(first);
      expect(reviewer.calls).toHaveLength(1);
    });
  }

  it('a completed pass receipt carries no unknownReason key at all', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const reviewer = new StubReviewer();
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

      const result = await useCase.requestIndependentReview(codeReviewRequest());
      expect(result.outcome).toBe('reviewed');
      if (result.outcome !== 'reviewed') {
        throw new Error('expected a recorded review');
      }
      expect('unknownReason' in result.receipt).toBe(false);
  });

  it('robustness (1): ReviewReceipt.create refuses null, wrong-typed fields, sparse findings, invalid unknownReason, and throwing getters without throwing', () => {
    function receiptProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
      return {
        id: 'rr-1',
        assessmentId: 'asm-1',
        projectId: 'proj-1',
        attemptId: 'att-1',
        candidateHeadSha: HEAD1,
        reviewerModel: 'openai/gpt-4o',
        implementerModel: 'anthropic/claude-3-5-sonnet',
        readOnlyVerified: true,
        result: 'unknown',
        findings: [],
        evidenceRef: 'ref-1',
        policyRevision: 'pol-1',
        completedAtIso: '2026-11-06T00:00:00.000Z',
        ...overrides,
      };
    }
    const refusing: unknown[] = [
      null,
      42,
      'x',
      [],
      receiptProps({ unknownReason: 'not-a-code' }),
      receiptProps({ result: 'pass', unknownReason: 'empty' }),
      receiptProps({ result: 'fail', unknownReason: 'empty' }),
      receiptProps({ findings: [null] }),
      receiptProps({ findings: new Array(1) }),
      Object.defineProperty({}, 'result', { get() { throw new Error('boom'); }, enumerable: true }),
    ];
    for (const bad of refusing) {
      const created = ReviewReceipt.create(bad as never);
      expect(created.success).toBe(false);
      expect(created.error).toBeInstanceOf(Error);
    }
    // A sparse findings array is refused with the finding message, not a throw.
    const sparse = ReviewReceipt.create(receiptProps({ findings: new Array(1) }) as never);
    expect(sparse.success).toBe(false);

    // A valid unknown receipt with a declared code is accepted, and the absent
    // code is omitted entirely from the record.
    const unknown = ReviewReceipt.create(receiptProps({ unknownReason: 'empty' }) as never);
    expect(unknown.success).toBe(true);
    expect(unknown.value?.getUnknownReason()).toBe('empty');
    expect(unknown.value?.toRecord()).toMatchObject({ unknownReason: 'empty' });
    const plain = ReviewReceipt.create(receiptProps({ result: 'pass' }) as never);
    expect(plain.success).toBe(true);
    expect('unknownReason' in plain.value!.toRecord()).toBe(false);
  });

  it('robustness (3): replaying a requestId returns the stored unknown receipt and unknownReason without a second review call', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const reviewer = unknownReviewer('unparseable-verdict');
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

    const first = await useCase.requestIndependentReview(codeReviewRequest());
    const replay = await useCase.requestIndependentReview(codeReviewRequest());
    expect(replay).toEqual(first);
    expect(reviewer.calls).toHaveLength(1);
  });

  it('fail-first: a chain subject with a rejected chain name is refused before any assessment or review request', async () => {
    const repo = new InMemoryAssessmentRepo([]);
    const reviewer = new StubReviewer();
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });

    const result = await useCase.requestIndependentReview({
      assessmentId: 'asm-chain-1',
      projectId: 'proj-1',
      attemptId: 'att-chain-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
      kind: 'pre-merge',
      requestId: REQUEST_ID,
      subject: {
        kind: 'chain',
        projectId: 'proj-1',
        chainName: 'bad/name',
        integrationHeadSha: HEAD1,
      },
    } as never);

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') {
      throw new Error('expected a rejection');
    }
    expect(result.rejection).toBe('invalid-request');
    expect(reviewer.calls).toHaveLength(0);
    expect(archive.calls).toHaveLength(0);
    expect(await repo.findAssessmentById('asm-chain-1')).toBeNull();
  });

  it('parity: the local chain-name validator accepts exactly the chain domain set', async () => {
    // The cases the chain-name tests pin (work-execution base-branch.ts CHAIN_PATTERN),
    // mirrored here because contexts never import across.
    const accepted = ['example', 'a-b-1', 'a'.repeat(194)];
    for (const value of accepted) {
      expect(isValidChainName(value), value).toBe(true);
    }
    for (const value of ['Chain/x', 'chain/x', 'a/b', 'a--b', '-a', 'a-', '', 'A', 'a b', 'a'.repeat(195), 'a'.repeat(200), 42, null, undefined, {}, ['a']]) {
      expect(isValidChainName(value), String(value)).toBe(false);
    }
  });
});

describe('brief-verify and the brief subject', () => {
  const PROJECT = 'proj-1';
  const DIGEST = 'a'.repeat(64);
  const REQUEST_ID = 'brief-verify:wo-1:aaaaaaaaaaaa';
  const SUBJECT_REASON = 'The review subject is not valid for this request';

  function briefSubject(overrides: Partial<ReceiptSubject> = {}): ReceiptSubject {
    return {
      kind: 'brief',
      projectId: PROJECT,
      attemptId: null,
      chainName: null,
      integrationHeadSha: null,
      briefPackageDigest: DIGEST,
      baseCommit: HEAD1,
      ...overrides,
    };
  }

  function briefRequest(overrides: Record<string, unknown> = {}): RequestIndependentReviewRequest {
    return {
      assessmentId: assessmentIdForBrief(PROJECT, DIGEST),
      projectId: PROJECT,
      attemptId: attemptIdForBrief(PROJECT, DIGEST),
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
      kind: 'brief-verify',
      requestId: REQUEST_ID,
      briefText: 'Do the thing.',
      subject: briefSubject(),
      ...overrides,
    } as RequestIndependentReviewRequest;
  }

  function buildUseCase(repo: InMemoryAssessmentRepo) {
    const reviewer = new StubReviewer();
    const archive = new StubArchive();
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });
    return { useCase, reviewer, archive };
  }

  /** A copy of a request without the named keys, so a field can be truly absent. */
  function omit<T extends object, K extends keyof T>(value: T, ...keys: K[]): Omit<T, K> {
    const copy = { ...value };
    for (const key of keys) {
      delete copy[key];
    }
    return copy;
  }

  async function expectInvalidRequest(
    useCase: RequestIndependentReviewUseCase,
    request: RequestIndependentReviewRequest,
    reviewer: StubReviewer,
    reason?: string,
  ): Promise<void> {
    const result = await useCase.requestIndependentReview(request);
    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.rejection).toBe('invalid-request');
      if (reason !== undefined) {
        expect(result.reason).toBe(reason);
      }
    }
    expect(reviewer.calls).toHaveLength(0);
  }

  it('accepts a matching brief-verify request', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    const result = await useCase.requestIndependentReview(briefRequest());

    expect(result.outcome).toBe('reviewed');
    if (result.outcome !== 'reviewed') {
      throw new Error('expected a completed review');
    }
    expect(result.receipt.kind).toBe('brief-verify');
    expect(result.receipt.subject).toEqual(briefSubject());
    const stored = await repo.findAssessmentById(assessmentIdForBrief(PROJECT, DIGEST));
    expect(stored).not.toBeNull();
    expect(stored?.attemptId).toBe(`brief:${PROJECT}:${DIGEST}`);
    expect(stored?.reviewReceipts).toHaveLength(1);
    expect(reviewer.calls).toHaveLength(1);
    expect(reviewer.calls[0]?.kind).toBe('brief-verify');
    expect(reviewer.calls[0]?.briefText).toBe('Do the thing.');
  });

  it('refuses brief-verify with no subject before any reviewer call or write', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);
    await expectInvalidRequest(useCase, omit(briefRequest(), 'subject') as RequestIndependentReviewRequest, reviewer, SUBJECT_REASON);
    expect(await repo.findAssessmentById(assessmentIdForBrief(PROJECT, DIGEST))).toBeNull();
  });

  it('refuses a brief-verify request carrying an attempt subject equal to its own ids', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    const attemptSubject: ReceiptSubject = {
      kind: 'attempt',
      projectId: PROJECT,
      attemptId: attemptIdForBrief(PROJECT, DIGEST),
      chainName: null,
      integrationHeadSha: null,
      briefPackageDigest: null,
      baseCommit: null,
    };
    await expectInvalidRequest(useCase, briefRequest({ subject: attemptSubject }), reviewer, SUBJECT_REASON);
    expect(await repo.findAssessmentById(assessmentIdForBrief(PROJECT, DIGEST))).toBeNull();
  });

  it('refuses a chain subject on a brief-verify request, and a brief subject under another kind', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    const chainSubject: ReceiptSubject = {
      kind: 'chain',
      projectId: PROJECT,
      attemptId: null,
      chainName: 'main',
      integrationHeadSha: HEAD1,
      briefPackageDigest: null,
      baseCommit: null,
    };
    await expectInvalidRequest(useCase, briefRequest({ subject: chainSubject }), reviewer, SUBJECT_REASON);
    await expectInvalidRequest(useCase, briefRequest({ kind: 'code-review' }), reviewer, SUBJECT_REASON);
    await expectInvalidRequest(useCase, briefRequest({ kind: 'pre-merge' }), reviewer, SUBJECT_REASON);
  });

  it('refuses an attempt-path request whose attemptId starts with brief: or chain:', async () => {
    const reserved = [
      { assessmentId: 'asm-brief', attemptId: attemptIdForBrief(PROJECT, DIGEST) },
      { assessmentId: 'asm-chain', attemptId: 'chain:proj-1:main' },
    ];
    const repo = new InMemoryAssessmentRepo(
      reserved.map(({ assessmentId, attemptId }) => sampleRecord({ id: assessmentId, attemptId })),
    );
    const { useCase, reviewer } = buildUseCase(repo);

    for (const { assessmentId, attemptId } of reserved) {
      const request = {
        assessmentId,
        projectId: PROJECT,
        attemptId,
        candidateHeadSha: HEAD1,
        policyRevision: 'pol-1',
        implementerModel: 'anthropic/claude-3-5-sonnet',
        reviewerModel: 'openai/gpt-4o',
        kind: 'code-review',
        requestId: 'review-01JB0000000000000000000009',
      };
      const result = await useCase.requestIndependentReview(request as RequestIndependentReviewRequest);
      expect(result.outcome).toBe('rejected');
      if (result.outcome === 'rejected') {
        expect(result.rejection).toBe('invalid-request');
        expect(result.reason).toBe(SUBJECT_REASON);
      }
      expect(reviewer.calls).toHaveLength(0);
    }

    // The same reserved attempt id behind an attempt subject is refused the same way.
    const attemptSubject: ReceiptSubject = {
      kind: 'attempt',
      projectId: PROJECT,
      attemptId: 'chain:proj-1:main',
      chainName: null,
      integrationHeadSha: null,
      briefPackageDigest: null,
      baseCommit: null,
    };
    const withSubject = await useCase.requestIndependentReview(
      briefRequest({
        assessmentId: 'asm-chain',
        attemptId: 'chain:proj-1:main',
        kind: 'code-review',
        subject: attemptSubject,
      }),
    );
    expect(withSubject.outcome).toBe('rejected');
    if (withSubject.outcome === 'rejected') {
      expect(withSubject.reason).toBe(SUBJECT_REASON);
    }

    // A manual review (no kind, no requestId, no subject) on a reserved id is refused too.
    const manual = omit(briefRequest({ assessmentId: 'asm-chain', attemptId: 'chain:proj-1:main' }), 'requestId', 'kind', 'subject');
    const manualResult = await useCase.requestIndependentReview(manual as RequestIndependentReviewRequest);
    expect(manualResult.outcome).toBe('rejected');
    if (manualResult.outcome === 'rejected') {
      expect(manualResult.reason).toBe(SUBJECT_REASON);
    }

    expect(reviewer.calls).toHaveLength(0);
    for (const { assessmentId, attemptId } of reserved) {
      const seeded = await repo.findAssessmentById(assessmentId);
      expect(seeded?.attemptId).toBe(attemptId);
      expect(seeded?.revision).toBe(0);
      expect(seeded?.reviewReceipts).toHaveLength(0);
    }
  });

  it('refuses a brief subject that disagrees with the request', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    const rows: Array<{ name: string; request: RequestIndependentReviewRequest }> = [
      { name: 'another digest in the subject only', request: briefRequest({ subject: briefSubject({ briefPackageDigest: 'b'.repeat(64) }) }) },
      { name: 'baseCommit different from candidateHeadSha', request: briefRequest({ subject: briefSubject({ baseCommit: HEAD2 }) }) },
      {
        name: 'projectId different from the request, with ids derived from the subject project',
        request: briefRequest({
          subject: briefSubject({ projectId: 'proj-2' }),
          attemptId: attemptIdForBrief('proj-2', DIGEST),
          assessmentId: assessmentIdForBrief('proj-2', DIGEST),
        }),
      },
      { name: 'attemptId not the derived brief id', request: briefRequest({ attemptId: 'att-1' }) },
      { name: 'assessmentId not the derived one', request: briefRequest({ assessmentId: 'asm-other' }) },
      { name: 'a requestId that fails the pattern', request: briefRequest({ requestId: 'bad id' }) },
    ];
    for (const row of rows) {
      await expectInvalidRequest(useCase, row.request, reviewer, SUBJECT_REASON);
    }

    const withoutRequestId = omit(briefRequest(), 'requestId');
    const result = await useCase.requestIndependentReview(withoutRequestId as RequestIndependentReviewRequest);
    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toBe(SUBJECT_REASON);
    }
    expect(reviewer.calls).toHaveLength(0);
    expect(await repo.findAssessmentById(assessmentIdForBrief(PROJECT, DIGEST))).toBeNull();
    expect(await repo.findAssessmentById(assessmentIdForBrief('proj-2', DIGEST))).toBeNull();
  });

  it('refuses a brief subject carrying a field of another kind, at the subject parser', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    const subjects: ReceiptSubject[] = [
      briefSubject({ chainName: 'main' }),
      briefSubject({ integrationHeadSha: HEAD1 }),
      briefSubject({ attemptId: 'att-1' }),
    ];
    for (const subject of subjects) {
      // The parser itself returns null for the mixed-kind subject: the refusal below is the parser's.
      expect(receiptSubjectOf({ subject, projectId: PROJECT, attemptId: attemptIdForBrief(PROJECT, DIGEST) })).toBeNull();
      await expectInvalidRequest(useCase, briefRequest({ subject }), reviewer, SUBJECT_REASON);
    }
    expect(receiptSubjectOf({ subject: briefSubject(), projectId: PROJECT, attemptId: attemptIdForBrief(PROJECT, DIGEST) })).toEqual(briefSubject());
    expect(reviewer.calls).toHaveLength(0);
    expect(await repo.findAssessmentById(assessmentIdForBrief(PROJECT, DIGEST))).toBeNull();
  });

  it('refuses a malformed digest or base commit even when every id agrees with it', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    const badDigests = ['a'.repeat(63), 'A'.repeat(64), `a`.repeat(64) + '\n', 'a'.repeat(65)];
    for (const digest of badDigests) {
      const request = briefRequest({
        subject: briefSubject({ briefPackageDigest: digest }),
        attemptId: attemptIdForBrief(PROJECT, digest),
        assessmentId: assessmentIdForBrief(PROJECT, digest),
      });
      await expectInvalidRequest(useCase, request, reviewer, SUBJECT_REASON);
    }

    const badBaseCommits = ['1'.repeat(39), 'A'.repeat(40), HEAD1 + '\n'];
    for (const commit of badBaseCommits) {
      const request = briefRequest({
        subject: briefSubject({ baseCommit: commit }),
        candidateHeadSha: commit,
      });
      await expectInvalidRequest(useCase, request, reviewer, SUBJECT_REASON);
    }
    expect(reviewer.calls).toHaveLength(0);
  });

  it('refuses an invalid brief projectId', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    const badProjectIds = ['', ' proj-1', 'proj:1', 'proj/1', '\u0001x', 'p'.repeat(201)];
    for (const projectId of badProjectIds) {
      const request = briefRequest({
        subject: briefSubject({ projectId }),
        projectId,
        attemptId: attemptIdForBrief(projectId, DIGEST),
        assessmentId: assessmentIdForBrief(projectId, DIGEST),
      });
      await expectInvalidRequest(useCase, request, reviewer, SUBJECT_REASON);
    }
    expect(reviewer.calls).toHaveLength(0);
  });

  it('refuses blank and oversize brief text before any reviewer call', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    for (const briefText of ['', '   ']) {
      await expectInvalidRequest(
        useCase,
        briefRequest({ briefText }),
        reviewer,
        'A brief-verify review requires the brief text',
      );
    }
    // The briefText key entirely absent is refused the same way.
    await expectInvalidRequest(
      useCase,
      omit(briefRequest(), 'briefText') as RequestIndependentReviewRequest,
      reviewer,
      'A brief-verify review requires the brief text',
    );

    for (const briefText of ['x'.repeat(65537), 'é'.repeat(32769)]) {
      await expectInvalidRequest(
        useCase,
        briefRequest({ briefText }),
        reviewer,
        'The brief text exceeds the 64 KiB limit',
      );
    }

    const atLimit = await useCase.requestIndependentReview(briefRequest({ briefText: 'x'.repeat(65536) }));
    expect(atLimit.outcome).toBe('reviewed');
    expect(reviewer.calls).toHaveLength(1);
  });

  it('never encodes a brief text longer than the limit', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase } = buildUseCase(repo);
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      const overLimit = 'x'.repeat(4 * 1024 * 1024);
      const result = await useCase.requestIndependentReview(briefRequest({ briefText: overLimit }));
      expect(result.outcome).toBe('rejected');
      if (result.outcome === 'rejected') {
        expect(result.rejection).toBe('invalid-request');
        expect(result.reason).toBe('The brief text exceeds the 64 KiB limit');
      }
      expect(encode.mock.calls.every((call) => String(call[0] ?? '').length <= 65536)).toBe(true);

      const measured = 'é'.repeat(32769);
      await useCase.requestIndependentReview(briefRequest({ briefText: measured }));
      expect(encode.mock.calls.some((call) => call[0] === measured)).toBe(true);
    } finally {
      encode.mockRestore();
    }
  });

  it('replays a matching request id without a second reviewer call', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    const first = await useCase.requestIndependentReview(briefRequest());
    expect(first.outcome).toBe('reviewed');
    const second = await useCase.requestIndependentReview(briefRequest());
    expect(second.outcome).toBe('reviewed');
    if (first.outcome === 'reviewed' && second.outcome === 'reviewed') {
      expect(second.receipt.id).toBe(first.receipt.id);
    }
    expect(reviewer.calls).toHaveLength(1);
  });

  it('replays with another reviewer model as request-id-reused', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    expect((await useCase.requestIndependentReview(briefRequest())).outcome).toBe('reviewed');
    const result = await useCase.requestIndependentReview(
      briefRequest({ reviewerModel: 'openai/gpt-4o-mini' }),
    );
    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.rejection).toBe('request-id-reused');
    }
    expect(reviewer.calls).toHaveLength(1);
  });

  it('replays with a changed digest and the old ids as invalid-request', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    expect((await useCase.requestIndependentReview(briefRequest())).outcome).toBe('reviewed');
    const changedDigest = 'b'.repeat(64);
    const result = await useCase.requestIndependentReview(
      briefRequest({
        subject: briefSubject({ briefPackageDigest: changedDigest }),
      }),
    );
    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.rejection).toBe('invalid-request');
    }
    expect(reviewer.calls).toHaveLength(1);
  });

  it('a stored receipt for another digest under the same request id is request-id-reused', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    expect((await useCase.requestIndependentReview(briefRequest())).outcome).toBe('reviewed');
    const stored = await repo.findAssessmentById(assessmentIdForBrief(PROJECT, DIGEST));
    expect(stored).not.toBeNull();
    const receipt = stored!.reviewReceipts[0]!;
    const chainSubject: ReceiptSubject = {
      kind: 'chain',
      projectId: PROJECT,
      attemptId: null,
      chainName: 'main',
      integrationHeadSha: HEAD1,
      briefPackageDigest: null,
      baseCommit: null,
    };
    const changes: Array<Partial<typeof receipt>> = [
      { subject: { ...(receipt.subject as ReceiptSubject), briefPackageDigest: 'b'.repeat(64) } },
      { subject: { ...(receipt.subject as ReceiptSubject), baseCommit: HEAD2 } },
      { subject: { ...(receipt.subject as ReceiptSubject), projectId: 'proj-2' } },
      { subject: chainSubject },
      { kind: 'code-review' },
    ];
    for (const change of changes) {
      await repo.saveAssessment({ ...stored!, reviewReceipts: [{ ...receipt, ...change }] });
      const result = await useCase.requestIndependentReview(briefRequest());
      expect(result.outcome).toBe('rejected');
      if (result.outcome === 'rejected') {
        expect(result.rejection).toBe('request-id-reused');
      }
      expect(reviewer.calls).toHaveLength(1);
      await repo.saveAssessment(stored!);
    }
  });

  it('an unexpected store failure on a brief request is the fixed typed rejection', async () => {
    class ExplodingRepo extends InMemoryAssessmentRepo {
      async findAssessmentById(): Promise<EvidenceAssessmentRecord | null> {
        throw new Error('disk exploded at /secret/path');
      }
    }
    const repo = new ExplodingRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    const result = await useCase.requestIndependentReview(briefRequest());
    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.rejection).toBe('review-unavailable');
      expect(result.reason).toBe('The brief verification review could not be completed');
    }
    expect(JSON.stringify(result)).not.toContain('/secret/path');
    expect(reviewer.calls).toHaveLength(0);
  });

  it('a hostile subject on a brief-verify request is refused, never thrown', async () => {
    const repo = new InMemoryAssessmentRepo();
    const { useCase, reviewer } = buildUseCase(repo);

    const hostileRequests: unknown[] = [
      briefRequest({ subject: { get kind(): string { throw new Error('trap'); } } }),
      briefRequest({ subject: new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('trap'); } }) }),
      briefRequest({ subject: JSON.parse('{"__proto__":{"kind":"brief"}}') }),
    ];
    for (const hostile of hostileRequests) {
      const result = await useCase.requestIndependentReview(hostile as RequestIndependentReviewRequest);
      expect(result.outcome).toBe('rejected');
      if (result.outcome === 'rejected') {
        expect(result.rejection).toBe('invalid-request');
        expect(result.reason).toBe(SUBJECT_REASON);
      }
      expect(reviewer.calls).toHaveLength(0);
      expect(await repo.findAssessmentById(assessmentIdForBrief(PROJECT, DIGEST))).toBeNull();
    }
  });
});

describe('RequestIndependentReview transport provenance (APIRV1a)', () => {
  const request: RequestIndependentReviewRequest = {
    assessmentId: 'asm-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD1,
    policyRevision: 'pol-1',
    implementerModel: 'anthropic/claude-3-5-sonnet',
    reviewerModel: 'openai/gpt-4o',
  };

  function reviewerAnswering(extra: Record<string, unknown>): StubReviewer {
    const reviewer = new StubReviewer();
    reviewer.runIndependentReview = async (call) => {
      reviewer.calls.push(call);
      return {
        outcome: 'completed',
        readOnlyVerified: true,
        result: 'pass',
        findings: [],
        rawOutput: 'clean review',
        completedAtIso: '2026-12-12T00:00:00.000Z',
        ...extra,
      } as RunIndependentReviewResult;
    };
    return reviewer;
  }

  async function review(extra: Record<string, unknown>) {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RequestIndependentReviewUseCase({
      repo,
      reviewer: reviewerAnswering(extra),
      archive: new StubArchive(),
    });
    const result = await useCase.requestIndependentReview(request);
    if (result.outcome !== 'reviewed') {
      throw new Error('expected a recorded review');
    }
    const stored = await repo.findAssessmentById('asm-1');
    return { receipt: result.receipt, stored: stored?.reviewReceipts[0] };
  }

  it('stores the api transport on the saved receipt without fallback keys', async () => {
    const { receipt, stored } = await review({ transport: 'api' });
    expect(receipt.transport).toBe('api');
    expect(stored?.transport).toBe('api');
    expect('fallbackFrom' in (stored ?? {})).toBe(false);
    expect('fallbackCode' in (stored ?? {})).toBe(false);
  });

  it('stores a fell-back opencode review with its fallback source and code', async () => {
    const { receipt, stored } = await review({
      transport: 'opencode',
      fallbackFrom: 'api',
      fallbackCode: 'seat-busy',
    });
    expect(receipt.transport).toBe('opencode');
    expect(stored?.fallbackFrom).toBe('api');
    expect(stored?.fallbackCode).toBe('seat-busy');
  });

  it('a result with no transport leaves all three keys off the saved receipt', async () => {
    const { stored } = await review({});
    expect(stored).toBeDefined();
    expect('transport' in (stored ?? {})).toBe(false);
    expect('fallbackFrom' in (stored ?? {})).toBe(false);
    expect('fallbackCode' in (stored ?? {})).toBe(false);
  });
});

describe('citation class of structured review findings', () => {
  const DIFF = { files: [{ path: 'a/b.ts', lines: [569, 10], lineCount: 390 }] };

  function finding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      findingId: 'f1',
      severity: 'major',
      summary: 'SUMMARY-TEXT',
      filePath: 'a/b.ts',
      line: 10,
      state: 'unresolved',
      dispositionReason: null,
      dispositionEvidenceRef: null,
      ...overrides,
    };
  }

  function citationRequest(overrides: Record<string, unknown> = {}): RequestIndependentReviewRequest {
    return {
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      reviewerModel: 'openai/gpt-4o',
      kind: 'code-review',
      requestId: 'review-01JB0000000000000000000001',
      ...overrides,
    } as RequestIndependentReviewRequest;
  }

  function harness(findings: unknown) {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const save = vi.spyOn(repo, 'saveAssessment');
    const archive = new StubArchive();
    const reviewer = new StubReviewer();
    reviewer.runIndependentReview = async (call) => {
      reviewer.calls.push(call);
      return {
        outcome: 'completed',
        readOnlyVerified: true,
        result: 'fail',
        findings,
        rawOutput: 'findings',
        completedAtIso: '2026-10-15T12:00:00.000Z',
      } as RunIndependentReviewResult;
    };
    const useCase = new RequestIndependentReviewUseCase({ repo, reviewer, archive });
    return { repo, save, archive, reviewer, useCase };
  }

  async function reviewedReceipt(findings: unknown[], overrides: Record<string, unknown> = {}) {
    const { useCase, repo } = harness(findings);
    const result = await useCase.requestIndependentReview(citationRequest(overrides));
    if (result.outcome !== 'reviewed') {
      throw new Error('expected a recorded review: ' + result.reason);
    }
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts[0]?.findings).toEqual(result.receipt.findings);
    return result.receipt;
  }

  async function expectRefused(
    findings: unknown,
    overrides: Record<string, unknown>,
    reason: 'malformed-finding' | 'malformed-diff' | 'budget-exhausted',
  ): Promise<void> {
    const { useCase, save, archive, reviewer } = harness(findings);
    const result = await useCase.requestIndependentReview(citationRequest(overrides));
    expect(result).toEqual({
      outcome: 'rejected',
      rejection: 'invalid-receipt',
      code: 'invalid-receipt',
      reason: 'Citation check refused: ' + reason,
    });
    expect(reviewer.calls).toHaveLength(1);
    expect(archive.calls).toHaveLength(0);
    expect(save).not.toHaveBeenCalled();
  }

  function throwingGetter(target: object, key: string) {
    const getter = vi.fn(() => {
      throw new Error('trap');
    });
    Object.defineProperty(target, key, { enumerable: true, get: getter });
    return getter;
  }

  function trapped(target: object): object {
    return new Proxy(target, {
      getOwnPropertyDescriptor() {
        throw new Error('trap');
      },
    });
  }

  it('stores cited, line-past-end, line-not-in-diff, file-not-in-diff, and no-file citation classes while preserving fail verdict', async () => {
    const receipt = await reviewedReceipt(
      [
        finding({ findingId: 'f1', line: 10 }),
        finding({ findingId: 'f2', line: 569 }),
        finding({ findingId: 'f3', line: 11 }),
        finding({ findingId: 'f4', filePath: 'c/d.ts' }),
        finding({ findingId: 'f5', filePath: null, line: null }),
      ],
      { citationDiff: DIFF },
    );

    expect(receipt.result).toBe('fail');
    expect(receipt.findings.map((entry) => entry.citationClass)).toEqual([
      'cited',
      'line-past-end',
      'line-not-in-diff',
      'file-not-in-diff',
      'no-file',
    ]);
  });

  it('stores citationClass unknown when citationDiff is absent while keeping fail verdict', async () => {
    for (const overrides of [{}, { citationDiff: undefined }]) {
      const receipt = await reviewedReceipt(
        [finding({ citationClass: 'cited' }), finding({ findingId: 'f2', filePath: null, line: null })],
        overrides,
      );
      expect(receipt.result).toBe('fail');
      expect(receipt.findings.map((entry) => entry.citationClass)).toEqual(['unknown', 'unknown']);
    }
  });

  it('overwrites a seat-supplied citationClass with the classified value', async () => {
    const receipt = await reviewedReceipt([finding({ line: 569, citationClass: 'cited' })], { citationDiff: DIFF });
    expect(receipt.findings[0]?.citationClass).toBe('line-past-end');
  });

  it('preserves citationClass through declaredReviewFinding and omits it when absent', () => {
    const declared = declaredReviewFinding({
      ...finding(),
      citationClass: 'file-not-in-diff',
      extra: 1,
    } as unknown as ReviewFindingRecord);
    expect(declared.citationClass).toBe('file-not-in-diff');
    expect('extra' in declared).toBe(false);
    expect('citationClass' in declaredReviewFinding(finding() as unknown as ReviewFindingRecord)).toBe(false);
  });

  it('replays a recorded requestId with its stored citationClass without calling the reviewer again', async () => {
    const { useCase, reviewer } = harness([finding()]);
    await useCase.requestIndependentReview(citationRequest({ citationDiff: DIFF }));
    const replay = await useCase.requestIndependentReview(citationRequest({ citationDiff: null }));

    expect(replay.outcome).toBe('reviewed');
    if (replay.outcome === 'reviewed') {
      expect(replay.receipt.findings[0]?.citationClass).toBe('cited');
    }
    expect(reviewer.calls).toHaveLength(1);
  });

  it('stores no-file for a filePath-null finding even when citationDiff exceeds the file cap', async () => {
    const receipt = await reviewedReceipt([finding({ filePath: null, line: null })], {
      citationDiff: { files: new Array(2001) },
    });
    expect(receipt.findings[0]?.citationClass).toBe('no-file');
  });

  it('rejects non-array and sparse findings with malformed-finding without saving or archiving', async () => {
    const sparse = [finding(), finding({ findingId: 'f2' })];
    delete sparse[0];
    for (const findings of [undefined, null, 7, { 0: finding(), length: 1 }, sparse, [null], [[]]]) {
      await expectRefused(findings, {}, 'malformed-finding');
    }
  });

  it('rejects null and hostile citationDiff inputs with malformed-diff without saving or archiving', async () => {
    const file = DIFF.files[0];
    const holeFiles = new Array(1);
    const holeLines = new Array(1);
    const diffs: unknown[] = [
      null,
      { files: 7 },
      { files: {} },
      { files: holeFiles },
      { files: [{ ...file, lines: holeLines }] },
      { files: [{ ...file, lineCount: '390' }] },
      { files: [{ ...file, lines: ['10'] }] },
      { files: { 0: file, length: 1 } },
      trapped({ ...DIFF }),
    ];
    for (const citationDiff of diffs) {
      await expectRefused([finding()], { citationDiff }, 'malformed-diff');
    }

    const request = citationRequest();
    const getter = throwingGetter(request, 'citationDiff');
    const { useCase, save, archive } = harness([finding()]);
    const result = await useCase.requestIndependentReview(request);
    expect(result).toMatchObject({ outcome: 'rejected', reason: 'Citation check refused: malformed-diff' });
    expect(getter).not.toHaveBeenCalled();
    expect(archive.calls).toHaveLength(0);
    expect(save).not.toHaveBeenCalled();
  });

  it('keeps prototype-polluting keys on a diff or finding out of Object.prototype and the stored finding', async () => {
    const polluting = '{"__proto__":{"polluted":true},"constructor":{"polluted":true},"prototype":{"polluted":true}}';
    const hostile = Object.assign(JSON.parse(polluting) as Record<string, unknown>, finding());
    Object.defineProperty(hostile, '__proto__', { enumerable: true, value: { polluted: true } });
    const diff = Object.assign(JSON.parse(polluting) as Record<string, unknown>, DIFF);

    const receipt = await reviewedReceipt([hostile], { citationDiff: diff });

    expect(receipt.findings[0]?.citationClass).toBe('cited');
    for (const key of ['__proto__', 'constructor', 'prototype', 'polluted']) {
      expect(Object.keys(receipt.findings[0] ?? {})).not.toContain(key);
    }
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('rejects malformed finding primitives, throwing getters, and throwing Proxies with malformed-finding', async () => {
    const getters: Array<ReturnType<typeof throwingGetter>> = [];
    const accessors = ['findingId', 'severity', 'summary', 'filePath', 'line'].map((key) => {
      const hostile = finding();
      getters.push(throwingGetter(hostile, key));
      return hostile;
    });
    const hostiles: unknown[] = [
      finding({ filePath: 7 }),
      finding({ line: '569' }),
      finding({ line: 1.5 }),
      finding({ filePath: 'x'.repeat(501) }),
      ...accessors,
      trapped(finding()),
    ];
    for (const hostile of hostiles) {
      await expectRefused([hostile], { citationDiff: DIFF }, 'malformed-finding');
    }
    for (const getter of getters) {
      expect(getter).not.toHaveBeenCalled();
    }
  });

  it('rejects malformed and hostile findings with malformed-finding even when citationDiff is absent', async () => {
    const accessor = finding();
    const getter = throwingGetter(accessor, 'filePath');
    const missing = finding();
    delete missing['line'];
    for (const hostile of [finding({ filePath: 7 }), finding({ line: '569' }), accessor, missing, trapped(finding())]) {
      await expectRefused([hostile], {}, 'malformed-finding');
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it('rejects findings or diff files exceeding citation budgets with budget-exhausted', async () => {
    await expectRefused(new Array(101), {}, 'budget-exhausted');
    await expectRefused([finding()], { citationDiff: { files: new Array(2001) } }, 'budget-exhausted');
  });
});
