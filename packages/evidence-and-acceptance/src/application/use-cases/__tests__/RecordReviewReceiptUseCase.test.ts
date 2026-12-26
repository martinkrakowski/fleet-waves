import { describe, expect, it } from 'vitest';

import type {
  EvidenceAssessmentRecord,
  ReviewFindingRecord,
  ReviewReceiptRecord,
} from '../../../domain/evidence-records.js';
import type { EvidenceAssessmentRepositoryPort } from '../../ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import type {
  CheckReviewerSeatRequest,
  EvidenceSeatPolicyPort,
  ReviewerSeatCheck,
} from '../../ports/out/EvidenceSeatPolicyPort.out-port.js';
import { RecordFindingDispositionUseCase } from '../RecordFindingDispositionUseCase.use-case.js';
import { RecordReviewReceiptUseCase } from '../RecordReviewReceiptUseCase.use-case.js';
import { scopeFindingIdsToReceipt } from '../RecordReviewReceiptUseCase.use-case.js';

const HEAD = '1111111111111111111111111111111111111111';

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

function sampleRecord(overrides: Partial<EvidenceAssessmentRecord> = {}): EvidenceAssessmentRecord {
  return {
    id: 'asm-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD,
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

class StubSeatPolicy implements EvidenceSeatPolicyPort {
  calls: string[] = [];

  constructor(private readonly result: ReviewerSeatCheck) {}

  async checkReviewerSeat(request: CheckReviewerSeatRequest): Promise<ReviewerSeatCheck> {
    this.calls.push(request.reviewerModel);
    return this.result;
  }
}

function sampleReceipt(overrides: Partial<ReviewReceiptRecord> = {}): ReviewReceiptRecord {
  return {
    id: 'rr-1',
    assessmentId: 'asm-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD,
    reviewerModel: 'openai/gpt-4o',
    implementerModel: 'anthropic/claude-3-5-sonnet',
    readOnlyVerified: true,
    result: 'pass',
    findings: [],
    evidenceRef: 'ref-1',
    policyRevision: 'pol-1',
    completedAtIso: '2026-10-15T12:00:00.000Z',
    ...overrides,
  };
}

describe('RecordReviewReceiptUseCase blank model handling', () => {
  it('treats an empty reviewerModel string as typed rejection, never throwing', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const receipt = sampleReceipt({ reviewerModel: '' });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt,
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('reviewerModel');
    }
  });

  it('treats a whitespace-only reviewerModel as typed rejection, never throwing', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const receipt = sampleReceipt({ reviewerModel: '   ' });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt,
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('reviewerModel');
    }
  });

  it('treats an empty implementerModel string as typed rejection, never throwing', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const receipt = sampleReceipt({ implementerModel: '' });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt,
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('implementerModel');
    }
  });

  it('treats a whitespace-only implementerModel as typed rejection, never throwing', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const receipt = sampleReceipt({ implementerModel: '   ' });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt,
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('implementerModel');
    }
  });

  it('rejects when reviewerModel and implementerModel share the same underlying model', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const receipt = sampleReceipt({
      reviewerModel: 'openrouter/claude-3-5-sonnet',
      implementerModel: 'anthropic/claude-3-5-sonnet',
    });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt,
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('shares the same underlying model as the implementer');
    }
  });

  it('records a valid review receipt successfully', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const receipt = sampleReceipt();

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt,
    });

    expect(result.outcome).toBe('recorded');
    if (result.outcome === 'recorded') {
      expect(result.assessment.reviewReceipts).toHaveLength(1);
    }
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts).toHaveLength(1);
  });

  it('refuses a receipt claiming the implementer seat with a fake implementer field', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    // The reviewer IS the implementer's own model, dressed up with a receipt
    // implementer field that differs from the assessment's recorded seat.
    const receipt = sampleReceipt({
      reviewerModel: 'bedrock/anthropic/claude-3-5-sonnet',
      implementerModel: 'openai/gpt-4o',
    });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt,
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain("claims implementer 'openai/gpt-4o'");
      expect(result.reason).toContain('claude-3-5-sonnet');
    }
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts).toHaveLength(0);
  });

  it('refuses a receipt whose implementer field differs from the recorded seat', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const receipt = sampleReceipt({ implementerModel: 'openai/gpt-4o' });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt,
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('was implemented on seat');
    }
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts).toHaveLength(0);
  });
});

describe('RecordReviewReceiptUseCase finding normalisation', () => {
  it('stores incoming findings as unresolved with null disposition fields', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const receipt = sampleReceipt({
      findings: [
        {
          findingId: 'f-1',
          severity: 'major',
          summary: 'summary for f-1',
          filePath: 'packages/x/y.ts',
          line: null,
          state: 'fixed',
          dispositionReason: 'caller-supplied reason',
          dispositionEvidenceRef: 'evidence://caller-supplied',
        },
      ],
    });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt,
    });

    expect(result.outcome).toBe('recorded');
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts[0]?.findings).toEqual([
      {
        findingId: 'rr-1:f-1',
        severity: 'major',
        summary: 'summary for f-1',
        filePath: 'packages/x/y.ts',
        line: null,
        state: 'unresolved',
        dispositionReason: null,
        dispositionEvidenceRef: null,
      },
    ]);
  });

  it('rejects a receipt raising two findings under the same id', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const finding = {
      findingId: 'f-1',
      severity: 'major' as const,
      summary: 'summary for f-1',
      filePath: 'packages/x/y.ts',
      line: null,
      state: 'unresolved' as const,
      dispositionReason: null,
      dispositionEvidenceRef: null,
    };
    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt: sampleReceipt({ findings: [finding, { ...finding, summary: 'second occurrence' }] }),
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome !== 'rejected') {
      throw new Error('expected a rejection');
    }
    expect(result.reason).toContain("duplicate finding id 'rr-1:f-1'");
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts).toHaveLength(0);
  });
});

describe('free-seat policy and requested reviewer (FS3b)', () => {
  it('refuses a receipt naming a reviewer other than the requested one', async () => {
    const repo = new InMemoryAssessmentRepo([
      sampleRecord({ requestedReviewerModel: 'openai/gpt-4o' }),
    ]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt: sampleReceipt({ reviewerModel: 'openai/gpt-5' }),
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain("requested reviewer 'openai/gpt-4o'");
    }
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts).toHaveLength(0);
  });

  it('records a receipt naming the requested reviewer', async () => {
    const repo = new InMemoryAssessmentRepo([
      sampleRecord({ requestedReviewerModel: 'openai/gpt-4o' }),
    ]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt: sampleReceipt(),
    });

    expect(result.outcome).toBe('recorded');
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts).toHaveLength(1);
  });

  it('keeps today behaviour when no review was requested', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt: sampleReceipt(),
    });

    expect(result.outcome).toBe('recorded');
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts).toHaveLength(1);
  });

  it('refuses with the seat policy reason and does not save', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const seatPolicy = new StubSeatPolicy({
      outcome: 'refused',
      reason: 'reviewer model is free',
    });
    const useCase = new RecordReviewReceiptUseCase({ repo, seatPolicy });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt: sampleReceipt(),
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toBe('reviewer model is free');
    }
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.revision).toBe(0);
  });

  it('refuses when the requested reviewer matches but the seat policy refuses', async () => {
    const repo = new InMemoryAssessmentRepo([
      sampleRecord({ requestedReviewerModel: 'openai/gpt-4o' }),
    ]);
    const seatPolicy = new StubSeatPolicy({
      outcome: 'refused',
      reason: 'reviewer model is free',
    });
    const useCase = new RecordReviewReceiptUseCase({ repo, seatPolicy });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt: sampleReceipt(),
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toBe('reviewer model is free');
    }
  });
});

describe('RecordReviewReceiptUseCase finding id scoping', () => {
  const unresolvedFinding = (findingId: string): ReviewFindingRecord => ({
    findingId,
    severity: 'major',
    summary: `summary for ${findingId}`,
    filePath: 'packages/x/y.ts',
    line: null,
    state: 'unresolved',
    dispositionReason: null,
    dispositionEvidenceRef: null,
  });

  it('stores finding ids prefixed with the receipt id', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt: sampleReceipt({ findings: [unresolvedFinding('review-1')] }),
    });

    expect(result.outcome).toBe('recorded');
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts[0]?.findings[0]?.findingId).toBe('rr-1:review-1');
  });

  it('does not double-prefix an id that already starts with the receipt id', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });

    const result = await useCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt: sampleReceipt({ id: 'rr-9', findings: [unresolvedFinding('rr-9:review-1')] }),
    });

    expect(result.outcome).toBe('recorded');
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.reviewReceipts[0]?.findings[0]?.findingId).toBe('rr-9:review-1');
  });

  it('resolves each scoped id on a head with a brief-check and a code-review receipt, ending pending', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const reviewUseCase = new RecordReviewReceiptUseCase({ repo });
    const dispositionUseCase = new RecordFindingDispositionUseCase({ repo });

    // Both transports number their findings from review-1.
    const brief = await reviewUseCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt: sampleReceipt({
        id: 'rev-brief',
        kind: 'brief-check',
        result: 'fail',
        findings: [unresolvedFinding('review-1')],
      }),
    });
    expect(brief.outcome).toBe('recorded');
    const code = await reviewUseCase.recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt: sampleReceipt({
        id: 'rev-code',
        kind: 'code-review',
        result: 'fail',
        findings: [unresolvedFinding('review-1')],
      }),
    });
    expect(code.outcome).toBe('recorded');
    if (code.outcome !== 'recorded') {
      throw new Error('expected a recorded receipt');
    }
    expect(code.assessment.state).toBe('blocked');

    for (const [receiptId, dispositionId] of [
      ['rev-brief', 'fd-1'],
      ['rev-code', 'fd-2'],
    ] as const) {
      const resolved = await dispositionUseCase.recordFindingDisposition({
        assessmentId: 'asm-1',
        disposition: {
          id: dispositionId,
          assessmentId: 'asm-1',
          findingId: `${receiptId}:review-1`,
          candidateHeadSha: HEAD,
          state: 'fixed',
          reason: 'fixed in the candidate head',
          evidenceRef: 'evidence://fix-review-1',
          recordedBy: 'orchestrator',
          recordedAtIso: '2026-10-15T12:00:00.000Z',
        },
        nowIso: '2026-10-15T12:00:00.000Z',
      });
      expect(resolved.outcome).toBe('recorded');
    }
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.state).toBe('pending');
    expect(stored?.blockers).toEqual([]);
  });
});

describe('scopeFindingIdsToReceipt blank ids (KF-33b1c Grok re-review)', () => {
  it('leaves an empty, whitespace or non-string id unscoped so the receipt still rejects it', () => {
    const base = { severity: 'major', summary: 's', filePath: null, line: null, state: 'unresolved', dispositionReason: null, dispositionEvidenceRef: null } as const;
    const scoped = scopeFindingIdsToReceipt('rr-1', [
      { ...base, findingId: '' },
      { ...base, findingId: '   ' },
      { ...base, findingId: 42 as unknown as string },
      { ...base, findingId: 'review-1' },
    ] as never);
    expect(scoped.map((finding) => finding.findingId)).toEqual(['', '   ', 42, 'rr-1:review-1']);
  });
});

describe('RecordReviewReceiptUseCase finding anchors', () => {
  function finding(overrides: Record<string, unknown>): ReviewFindingRecord {
    return {
      findingId: 'f1',
      severity: 'blocker',
      summary: 'SUMMARY-TEXT',
      filePath: 'packages/x/y.ts',
      line: 3,
      state: 'unresolved',
      dispositionReason: null,
      dispositionEvidenceRef: null,
      ...overrides,
    } as ReviewFindingRecord;
  }

  async function record(findings: unknown[]) {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    let saves = 0;
    const originalSave = repo.saveAssessment.bind(repo);
    repo.saveAssessment = async (r) => {
      saves += 1;
      return originalSave(r);
    };
    const result = await new RecordReviewReceiptUseCase({ repo }).recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt: sampleReceipt({ result: 'fail', findings: findings as ReviewFindingRecord[] }),
    });
    return { result, saves };
  }

  it.each([null, '', '   ', '/etc/x', '../x', 'a/../x', './a', 'a//b', 'a\\b', 'C:/x', 'a\u0000b', 'a/\u0085/b.ts', 'a\u009fb.ts', ' a/b', 'x'.repeat(501), 7])(
    'refuses a blocker or major finding whose filePath is %j',
    async (filePath) => {
      for (const severity of ['blocker', 'major', 'unknown-level']) {
        const { result, saves } = await record([finding({ severity, filePath })]);
        expect(result.outcome).toBe('rejected');
        expect(saves).toBe(0);
        if (result.outcome === 'rejected') {
          expect(result.reason).toBe(
            'Review receipt has a blocker or major finding that does not cite a repository-relative file',
          );
          expect(result.reason).not.toContain('f1');
          expect(result.reason).not.toContain('SUMMARY-TEXT');
          expect(result.reason).not.toContain('etc/x');
        }
      }
    },
  );

  it('accepts a path of exactly 500 characters', async () => {
    const { result } = await record([finding({ severity: 'blocker', filePath: 'x'.repeat(500) })]);
    expect(result.outcome).toBe('recorded');
  });

  it('records minor and nit findings without an anchor, and anchored blockers', async () => {
    for (const findings of [
      [finding({ severity: 'minor', filePath: null })],
      [finding({ severity: 'nit', filePath: '' })],
      [finding({ severity: 'blocker', filePath: 'packages/x/y.ts' }), finding({ findingId: 'f2', severity: 'minor', filePath: null })],
    ]) {
      const { result } = await record(findings);
      expect(result.outcome).toBe('recorded');
    }
  });

  it('refuses a throwing accessor without invoking it and records a receipt with no findings', async () => {
    let invoked = false;
    const hostile = finding({});
    Object.defineProperty(hostile, 'filePath', {
      enumerable: true,
      get() {
        invoked = true;
        throw new Error('boom');
      },
    });
    const { result } = await record([hostile]);
    expect(result.outcome).toBe('rejected');
    expect(invoked).toBe(false);
    const sev = finding({});
    Object.defineProperty(sev, 'severity', { enumerable: true, get: () => 'minor' });
    expect((await record([sev])).result.outcome).toBe('rejected');
    expect((await record([])).result.outcome).toBe('recorded');
  });
});

describe('RecordReviewReceiptUseCase unlisted receipt fields (CB35)', () => {
  it.each([['unreadableExcerpt'], ['terminalError'], ['unreadableText'], ['notes']])(
    'refuses a caller-supplied %s with a named reason and leaves the repository unchanged',
    async (key) => {
      const repo = new InMemoryAssessmentRepo([sampleRecord()]);
      const before = JSON.stringify(await repo.findAssessmentById('asm-1'));
      const useCase = new RecordReviewReceiptUseCase({ repo });
      const receipt = { ...sampleReceipt(), [key]: 'Bearer abc BRIEF ECHO' } as unknown as ReviewReceiptRecord;

      const result = await useCase.recordReviewReceipt({ assessmentId: 'asm-1', receipt });

      expect(result.outcome).toBe('rejected');
      if (result.outcome === 'rejected') {
        expect(result.reason).toBe(`ReviewReceipt does not accept the field '${key}'`);
      }
      expect(JSON.stringify(await repo.findAssessmentById('asm-1'))).toBe(before);
    },
  );

  it('still records a receipt with every declared field, digest metadata included', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const useCase = new RecordReviewReceiptUseCase({ repo });
    const receipt = sampleReceipt({
      result: 'unknown',
      unknownReason: 'unparseable-verdict-no-json',
      unreadableLength: 10,
      unreadableSha256: 'b'.repeat(64),
    });
    const result = await useCase.recordReviewReceipt({ assessmentId: 'asm-1', receipt });
    expect(result.outcome).toBe('recorded');
  });
});

describe('RecordReviewReceiptUseCase citation class', () => {
  it('strips a caller-supplied citationClass when recording a manual review receipt', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    const supplied: ReviewFindingRecord = {
      findingId: 'f1',
      severity: 'minor',
      summary: 'SUMMARY-TEXT',
      filePath: 'packages/x/y.ts',
      line: 3,
      state: 'unresolved',
      dispositionReason: null,
      dispositionEvidenceRef: null,
      citationClass: 'cited',
    };

    const result = await new RecordReviewReceiptUseCase({ repo }).recordReviewReceipt({
      assessmentId: 'asm-1',
      receipt: sampleReceipt({ result: 'fail', findings: [supplied] }),
    });

    expect(result.outcome).toBe('recorded');
    const stored = (await repo.findAssessmentById('asm-1'))?.reviewReceipts[0]?.findings[0];
    expect(stored?.summary).toBe('SUMMARY-TEXT');
    expect(stored).not.toHaveProperty('citationClass');
  });
});
