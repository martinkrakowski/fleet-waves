import { describe, expect, it } from 'vitest';

import type {
  EvidenceAssessmentRecord,
  FindingDispositionRecord,
  ReviewFindingRecord,
  ReviewReceiptRecord,
} from '../../../domain/evidence-records.js';
import { assessmentIdForBrief } from '../../../domain/evidence-records.js';
import type { EvidenceAssessmentRepositoryPort } from '../../ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import type { AttemptOwnerDecisionPort } from '../../ports/out/AttemptOwnerDecisionPort.out-port.js';
import type { AttemptDiffFactsPort, AttemptDiffFactsResult } from '../../ports/out/AttemptDiffFactsPort.out-port.js';
import type { ForgeEvidencePort } from '../../ports/out/ForgeEvidencePort.out-port.js';
import { AssessHeadAcceptanceUseCase } from '../AssessHeadAcceptanceUseCase.use-case.js';
import { RecordFindingDispositionUseCase } from '../RecordFindingDispositionUseCase.use-case.js';
import { RecordReviewSupersessionUseCase } from '../RecordReviewSupersessionUseCase.use-case.js';
import { effectiveReviewReceipts, isFullyDispositioned } from '../../../domain/review-selection.js';

const HEAD = '1111111111111111111111111111111111111111';
const OTHER_HEAD = '2222222222222222222222222222222222222222';

/** An attempt whose frozen brief named no owner decisions. */
const NO_OWNER_DECISIONS: AttemptOwnerDecisionPort = {
  async readAttemptOwnerDecisionReferences() {
    return { outcome: 'recorded', ownerDecisionReferences: [] };
  },
};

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
    implementerModel: 'seat-b/implementer',
    requiredChecks: [],
    state: 'pending',
    verificationReceipts: [],
    reviewReceipts: [
      {
        id: 'rr-1',
        assessmentId: 'asm-1',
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
      },
    ],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision: 0,
    updatedAtIso: '2026-10-15T12:00:00.000Z',
    ...overrides,
  };
}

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

function independentReviewReceiptWithFindings(
  findings: readonly ReviewFindingRecord[],
  overrides: Partial<ReviewReceiptRecord> = {},
): ReviewReceiptRecord {
  return {
    id: 'rr-1',
    assessmentId: 'asm-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD,
    reviewerModel: 'seat-a/reviewer',
    implementerModel: 'seat-b/implementer',
    readOnlyVerified: true,
    result: 'pass',
    findings,
    evidenceRef: 'ref-1',
    policyRevision: 'pol-1',
    completedAtIso: '2026-10-15T12:00:00.000Z',
    ...overrides,
  };
}

describe('attempt isolation of head acceptance (PC-1)', () => {
  const DIGEST = 'd'.repeat(64);

  function briefVerifyReceipt(): ReviewReceiptRecord {
    return {
      id: 'rr-1',
      assessmentId: assessmentIdForBrief('proj-1', DIGEST),
      projectId: 'proj-1',
      attemptId: `brief:proj-1:${DIGEST}`,
      candidateHeadSha: HEAD,
      reviewerModel: 'seat-a/reviewer',
      implementerModel: 'seat-b/implementer',
      readOnlyVerified: true,
      result: 'pass',
      findings: [],
      evidenceRef: 'ref-1',
      policyRevision: 'pol-1',
      completedAtIso: '2026-10-15T12:00:00.000Z',
      kind: 'brief-verify',
      subject: {
        kind: 'brief', projectId: 'proj-1', attemptId: null, chainName: null, integrationHeadSha: null,
        briefPackageDigest: DIGEST, baseCommit: HEAD,
      },
    };
  }

  it('never accepts an attempt when a legacy code-review receipt carries a brief: attemptId and no subject', async () => {
    const record = sampleRecord({
      reviewReceipts: [independentReviewReceiptWithFindings([], { kind: 'code-review', attemptId: `brief:proj-1:${DIGEST}` })],
    });
    const repo = new InMemoryAssessmentRepo([record]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      expect(result.blockers).toContain('no read-only independent review passed for this candidate head');
    }
  });

  it('never accepts an attempt when only a passing brief-verify receipt with a brief subject is present', async () => {
    const record = sampleRecord({ reviewReceipts: [briefVerifyReceipt()] });
    const repo = new InMemoryAssessmentRepo([record]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      expect(result.blockers).toContain('no read-only independent review passed for this candidate head');
    }
  });

  it('never accepts an attempt when only a passing code-review receipt carrying a chain subject is present', async () => {
    const subject = {
      kind: 'chain' as const, projectId: 'proj-1', attemptId: null, chainName: 'main',
      integrationHeadSha: HEAD, briefPackageDigest: null, baseCommit: null,
    };
    const record = sampleRecord({
      reviewReceipts: [independentReviewReceiptWithFindings([], { kind: 'code-review', subject })],
    });
    const repo = new InMemoryAssessmentRepo([record]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      expect(result.blockers).toContain('no read-only independent review passed for this candidate head');
    }
  });

  it('still accepts a passing attempt code-review beside a passing brief-verify receipt', async () => {
    const record = sampleRecord({
      reviewReceipts: [briefVerifyReceipt(), independentReviewReceiptWithFindings([], { id: 'rr-2', kind: 'code-review' })],
    });
    const repo = new InMemoryAssessmentRepo([record]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(result.outcome).toBe('accepted');
  });
});

describe('AssessHeadAcceptanceUseCase', () => {
  it('re-assessing a stale record returns stale, not accepted', async () => {
    const staleRecord = sampleRecord({ state: 'stale' });
    const repo = new InMemoryAssessmentRepo([staleRecord]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });

    expect(result.outcome).toBe('stale');
    if (result.outcome === 'stale') {
      expect(result.reason).toContain('stale');
    }
  });

  it('re-assessing an accepted record with the same head and policy returns the stored acceptance', async () => {
    // Idempotent by design (Fable should-fix on #47): a retry must not turn an
    // accepted head into a permanent failure.
    const acceptedRecord = sampleRecord({ state: 'accepted', acceptanceReceiptId: 'acc-1' });
    const repo = new InMemoryAssessmentRepo([acceptedRecord]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });

    expect(result.outcome).toBe('accepted');
    expect(JSON.stringify(result)).toContain('acc-1');
  });

  it('re-assessing a rejected record returns rejected', async () => {
    const rejectedRecord = sampleRecord({ state: 'rejected' });
    const repo = new InMemoryAssessmentRepo([rejectedRecord]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('terminal state');
    }
  });

  it('marks assessment stale when head changes, and subsequent assessment returns stale', async () => {
    const pendingRecord = sampleRecord({ state: 'pending' });
    const repo = new InMemoryAssessmentRepo([pendingRecord]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    // Request with different head sha
    const firstResult = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: OTHER_HEAD,
      policyRevision: 'pol-1',
    });
    expect(firstResult.outcome).toBe('stale');

    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.state).toBe('stale');

    // Second request with original head - record is now stale, so it must return stale!
    const secondResult = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(secondResult.outcome).toBe('stale');
  });

  it('accepts a pending assessment with passing evidence', async () => {
    const pendingRecord = sampleRecord({ state: 'pending' });
    const repo = new InMemoryAssessmentRepo([pendingRecord]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });

    expect(result.outcome).toBe('accepted');
    if (result.outcome === 'accepted') {
      expect(result.receiptId).toContain('acc-asm-1');
      expect(result.assessment.state).toBe('accepted');
    }
  });

  it('blocks acceptance when a seeded review receipt shares the implementer model family', async () => {
    const violating = sampleRecord({
      implementerModel: 'nvidia/abc/model-x',
      reviewReceipts: [
        {
          id: 'rr-bad',
          assessmentId: 'asm-1',
          projectId: 'proj-1',
          attemptId: 'att-1',
          candidateHeadSha: HEAD,
          reviewerModel: 'openrouter/abc/model-x',
          implementerModel: 'seat-c/impostor',
          readOnlyVerified: true,
          result: 'pass',
          findings: [],
          evidenceRef: 'ref-1',
          policyRevision: 'pol-1',
          completedAtIso: '2026-10-15T12:00:00.000Z',
        },
      ],
    });
    const repo = new InMemoryAssessmentRepo([violating]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });

    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      expect(result.blockers.join('\n')).toContain('rr-bad');
      expect(result.blockers.join('\n')).toContain('not independent');
    }
  });

  it('blocks acceptance when a seeded review receipt records a different implementer seat', async () => {
    const violating = sampleRecord({
      reviewReceipts: [
        {
          id: 'rr-seat',
          assessmentId: 'asm-1',
          projectId: 'proj-1',
          attemptId: 'att-1',
          candidateHeadSha: HEAD,
          reviewerModel: 'seat-a/reviewer',
          implementerModel: 'seat-c/impostor',
          readOnlyVerified: true,
          result: 'pass',
          findings: [],
          evidenceRef: 'ref-1',
          policyRevision: 'pol-1',
          completedAtIso: '2026-10-15T12:00:00.000Z',
        },
      ],
    });
    const repo = new InMemoryAssessmentRepo([violating]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });

    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      expect(result.blockers.join('\n')).toContain('rr-seat');
      expect(result.blockers.join('\n')).toContain('records implementer');
    }
  });

  it('blocks acceptance when the only review finding arrives pre-marked fixed until a fixed disposition resolves it', async () => {
    const record = sampleRecord({
      reviewReceipts: [independentReviewReceiptWithFindings([finding('f-1', { state: 'fixed' })])],
    });
    const repo = new InMemoryAssessmentRepo([record]);
    const assess = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const blocked = await assess.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(blocked.outcome).toBe('blocked');
    if (blocked.outcome === 'blocked') {
      expect(blocked.blockers).toContain("finding 'f-1' is unresolved");
    }

    const dispositionUseCase = new RecordFindingDispositionUseCase({ repo });
    const recorded = await dispositionUseCase.recordFindingDisposition({
      assessmentId: 'asm-1',
      disposition: {
        id: 'fd-1',
        assessmentId: 'asm-1',
        findingId: 'f-1',
        candidateHeadSha: HEAD,
        state: 'fixed',
        reason: 'patched in the candidate head',
        evidenceRef: 'evidence://fix-f-1',
        recordedBy: 'orchestrator',
        recordedAtIso: '2026-10-16T00:00:00.000Z',
      },
    });
    expect(recorded.outcome).toBe('recorded');

    const accepted = await assess.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(accepted.outcome).toBe('accepted');
    if (accepted.outcome === 'accepted') {
      expect(accepted.assessment.blockers).toEqual([]);
    }
  });

  it('blocks acceptance when the only review finding arrives pre-marked refuted until a refuted disposition resolves it', async () => {
    const record = sampleRecord({
      reviewReceipts: [independentReviewReceiptWithFindings([finding('f-1', { state: 'refuted' })])],
    });
    const repo = new InMemoryAssessmentRepo([record]);
    const assess = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const blocked = await assess.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(blocked.outcome).toBe('blocked');
    if (blocked.outcome === 'blocked') {
      expect(blocked.blockers).toContain("finding 'f-1' is unresolved");
    }

    const dispositionUseCase = new RecordFindingDispositionUseCase({ repo });
    const recorded = await dispositionUseCase.recordFindingDisposition({
      assessmentId: 'asm-1',
      disposition: {
        id: 'fd-1',
        assessmentId: 'asm-1',
        findingId: 'f-1',
        candidateHeadSha: HEAD,
        state: 'refuted',
        reason: 'reproduced and the claim does not hold',
        evidenceRef: 'evidence://refutation-f-1',
        recordedBy: 'orchestrator',
        recordedAtIso: '2026-10-16T00:00:00.000Z',
      },
    });
    expect(recorded.outcome).toBe('recorded');

    const accepted = await assess.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(accepted.outcome).toBe('accepted');
    if (accepted.outcome === 'accepted') {
      expect(accepted.assessment.blockers).toEqual([]);
    }
  });

  it('reports a finding present in two receipts once', async () => {
    const record = sampleRecord({
      reviewReceipts: [
        independentReviewReceiptWithFindings([finding('f-1', { state: 'fixed' })]),
        independentReviewReceiptWithFindings([finding('f-1', { state: 'refuted' })], {
          id: 'rr-2',
          reviewerModel: 'seat-c/reviewer',
        }),
      ],
    });
    const repo = new InMemoryAssessmentRepo([record]);
    const assess = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const result = await assess.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      const findingBlockers = result.blockers.filter(
        (blocker) => blocker === "finding 'f-1' is unresolved",
      );
      expect(findingBlockers).toHaveLength(1);
    }
  });
});

describe('review kind pass gate (PC-1)', () => {
  it('does not accept a passing brief-check receipt alone', async () => {
    const record = sampleRecord({
      reviewReceipts: [independentReviewReceiptWithFindings([], { kind: 'brief-check' })],
    });
    const repo = new InMemoryAssessmentRepo([record]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      expect(result.blockers).toContain('no read-only independent review passed for this candidate head');
    }
  });

  it('accepts a passing code-review alongside a passing brief-check', async () => {
    const record = sampleRecord({
      reviewReceipts: [
        independentReviewReceiptWithFindings([], { kind: 'brief-check' }),
        independentReviewReceiptWithFindings([], { id: 'rr-2', kind: 'code-review' }),
      ],
    });
    const repo = new InMemoryAssessmentRepo([record]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(result.outcome).toBe('accepted');
  });

  it('blocks a failing brief-check even alongside a passing code-review', async () => {
    const record = sampleRecord({
      reviewReceipts: [
        independentReviewReceiptWithFindings([], { kind: 'brief-check', result: 'fail' }),
        independentReviewReceiptWithFindings([], { id: 'rr-2', kind: 'code-review' }),
      ],
    });
    const repo = new InMemoryAssessmentRepo([record]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      expect(result.blockers.join('\n')).toContain("review by 'seat-a/reviewer' failed");
    }
  });

  it('treats a kind-less passing receipt exactly as on main', async () => {
    const record = sampleRecord(); // the default review receipt has no kind and passes
    const repo = new InMemoryAssessmentRepo([record]);
    const useCase = new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });

    const result = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(result.outcome).toBe('accepted');
  });
});

describe('receipts-only head assessment (KF-22a)', () => {
  /** A forge mode `github` fake whose read would block: no PR, CI unknown, threads unreadable. */
  function blockingForge(): ForgeEvidencePort & { calls: number } {
    return {
      calls: 0,
      async readForgeCheckStatus() {
        this.calls += 1;
        return { candidateHeadSha: HEAD, ciState: 'unknown', unresolvedThreadCount: null, observedHeadSha: null };
      },
    };
  }

  it('passes on receipts alone before the PR exists, reads no forge and saves nothing', async () => {
    const record = sampleRecord();
    const repo = new InMemoryAssessmentRepo([record]);
    const forge = blockingForge();
    const useCase = new AssessHeadAcceptanceUseCase({
      repo,
      attemptOwnerDecisionPort: NO_OWNER_DECISIONS,
      forgeMode: 'github',
      forgeEvidence: forge,
    });

    const result = await useCase.assessHeadReceipts({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });

    expect(result.outcome).toBe('receipts-passed');
    if (result.outcome === 'receipts-passed') {
      expect(result.receiptsId).toBe(`rcp-asm-1-${HEAD.slice(0, 8)}`);
      expect('assessment' in result).toBe(false);
      expect(result.candidateHeadSha).toBe(HEAD);
    }
    expect(forge.calls).toBe(0);

    const stored = await repo.findAssessmentById('asm-1');
    expect(stored).toEqual(record);

    // A following full assessment on the same head still blocks on the forge.
    const full = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(full.outcome).toBe('blocked');
    if (full.outcome === 'blocked') {
      expect(full.blockers.join('\n')).toContain("forge reports CI state 'unknown'");
      expect(full.blockers.join('\n')).toContain('could not read review threads');
    }
  });

  it('still blocks in receipts scope on a failing check, a missing review, an open finding and an undecided door', async () => {
    const record = sampleRecord({
      requiredChecks: ['ci'],
      // The receipt shares the implementer's model family, so no independent
      // review counts for this head while its finding stays unresolved.
      implementerModel: 'nvidia/abc/model-x',
      reviewReceipts: [independentReviewReceiptWithFindings([finding('f-1')])],
    });
    const repo = new InMemoryAssessmentRepo([record]);
    // No attempt owner decision port: the door is undecided.
    const useCase = new AssessHeadAcceptanceUseCase({
      repo,
      forgeMode: 'github',
      forgeEvidence: blockingForge(),
    });

    const result = await useCase.assessHeadReceipts({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });

    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      const joined = result.blockers.join('\n');
      expect(joined).toContain("required check 'ci' has no completed verification receipt");
      expect(joined).toContain('not independent');
      expect(joined).toContain("finding 'f-1' is unresolved");
      expect(joined).toContain('owner decision');
      expect(result.blockerDetails.map((detail) => detail.kind)).toContain('review-missing');
    }
  });

  it('execute() behaves as the full assessment and reads the forge', async () => {
    const record = sampleRecord();
    const repo = new InMemoryAssessmentRepo([record]);
    const forge = blockingForge();
    const useCase = new AssessHeadAcceptanceUseCase({
      repo,
      attemptOwnerDecisionPort: NO_OWNER_DECISIONS,
      forgeMode: 'github',
      forgeEvidence: forge,
    });

    const result = await useCase.execute({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });

    expect(forge.calls).toBe(1);
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      expect(result.blockers.join('\n')).toContain("forge reports CI state 'unknown'");
    }
  });

  it('blocks a stored accepted assessment in receipts scope when forge mode is none and the brief names CI (D6)', async () => {
    const acceptedRecord = sampleRecord({
      state: 'accepted',
      acceptanceReceiptId: 'acc-1',
      requiredChecks: [...sampleRecord({}).requiredChecks, 'ci'],
    });
    const repo = new InMemoryAssessmentRepo([acceptedRecord]);
    const useCase = new AssessHeadAcceptanceUseCase({
      repo,
      attemptOwnerDecisionPort: NO_OWNER_DECISIONS,
      forgeMode: 'none',
    });

    const receipts = await useCase.assessHeadReceipts({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(receipts.outcome).toBe('blocked');
  });

  it('answers a stored accepted assessment as receipts-passed in receipts scope and accepted in full scope', async () => {
    const acceptedRecord = sampleRecord({ state: 'accepted', acceptanceReceiptId: 'acc-1' });
    const repo = new InMemoryAssessmentRepo([acceptedRecord]);
    const forge = blockingForge();
    const useCase = new AssessHeadAcceptanceUseCase({
      repo,
      attemptOwnerDecisionPort: NO_OWNER_DECISIONS,
      forgeMode: 'github',
      forgeEvidence: forge,
    });

    const receipts = await useCase.assessHeadReceipts({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(receipts.outcome).toBe('receipts-passed');
    if (receipts.outcome === 'receipts-passed') {
      expect(receipts.receiptsId).toBe(`rcp-asm-1-${HEAD.slice(0, 8)}`);
      // The stored acceptance never travels through the receipts-only result.
      expect('assessment' in receipts).toBe(false);
      expect(JSON.stringify(receipts)).not.toContain('acc-1');
    }

    const full = await useCase.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(full.outcome).toBe('accepted');
    if (full.outcome === 'accepted') {
      expect(full.receiptId).toBe('acc-1');
    }
  });
});

describe('fully dispositioned failing reviews (KF-33b3)', () => {
  /** A disposition fixture; finding ids are receipt-scoped (`<receiptId>:<findingId>`). */
  function disposition(
    findingId: string,
    state: FindingDispositionRecord['state'],
    overrides: Partial<FindingDispositionRecord> = {},
  ): FindingDispositionRecord {
    return {
      id: `fd-${findingId}`,
      assessmentId: 'asm-1',
      findingId,
      candidateHeadSha: HEAD,
      state,
      reason: `reason for ${findingId}`,
      evidenceRef: `evidence://${findingId}`,
      recordedBy: 'orchestrator',
      recordedAtIso: '2026-10-16T00:00:00.000Z',
      ...overrides,
    };
  }

  function assessFor(record: EvidenceAssessmentRecord): AssessHeadAcceptanceUseCase {
    const repo = new InMemoryAssessmentRepo([record]);
    return new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS });
  }

  it('a failing code-review whose two findings are both out-of-scope passes receipts and full acceptance, with no review or finding blocker', async () => {
    const record = sampleRecord({
      reviewReceipts: [
        independentReviewReceiptWithFindings([], { kind: 'brief-check' }),
        independentReviewReceiptWithFindings(
          [finding('rr-2:f-1'), finding('rr-2:f-2')],
          { id: 'rr-2', kind: 'code-review', result: 'fail' },
        ),
      ],
      findingDispositions: [
        disposition('rr-2:f-1', 'out-of-scope'),
        disposition('rr-2:f-2', 'out-of-scope'),
      ],
    });
    const assess = assessFor(record);

    const receipts = await assess.assessHeadReceipts({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(receipts.outcome).toBe('receipts-passed');

    const full = await assess.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(full.outcome).toBe('accepted');
    if (full.outcome === 'accepted') {
      expect(full.assessment.blockers).toEqual([]);
    }
  });

  it('the same failing code-review with one of the two findings still unresolved blocks with both the failed review and the finding blocker', async () => {
    const record = sampleRecord({
      reviewReceipts: [
        independentReviewReceiptWithFindings(
          [finding('rr-2:f-1'), finding('rr-2:f-2')],
          { id: 'rr-2', kind: 'code-review', result: 'fail' },
        ),
      ],
      findingDispositions: [disposition('rr-2:f-1', 'out-of-scope')],
    });
    const assess = assessFor(record);

    const receipts = await assess.assessHeadReceipts({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(receipts.outcome).toBe('blocked');
    if (receipts.outcome === 'blocked') {
      const joined = receipts.blockers.join('\n');
      expect(joined).toContain("review by 'seat-a/reviewer' failed");
      expect(joined).toContain("finding 'rr-2:f-2' is unresolved");
    }
  });

  it('a failing code-review with zero findings still blocks with failed for this head', async () => {
    const record = sampleRecord({
      reviewReceipts: [
        independentReviewReceiptWithFindings([], { id: 'rr-2', kind: 'code-review', result: 'fail' }),
      ],
    });
    const assess = assessFor(record);

    const receipts = await assess.assessHeadReceipts({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(receipts.outcome).toBe('blocked');
    if (receipts.outcome === 'blocked') {
      expect(receipts.blockers.join('\n')).toContain("review by 'seat-a/reviewer' failed");
    }
  });

  it('a failing code-review whose findings are resolved by fixed and refuted still blocks with failed for this head and no finding blocker (S1)', async () => {
    const record = sampleRecord({
      reviewReceipts: [
        independentReviewReceiptWithFindings(
          [finding('rr-2:f-1'), finding('rr-2:f-2')],
          { id: 'rr-2', kind: 'code-review', result: 'fail' },
        ),
      ],
      findingDispositions: [
        disposition('rr-2:f-1', 'fixed'),
        disposition('rr-2:f-2', 'refuted'),
      ],
    });
    const assess = assessFor(record);

    const receipts = await assess.assessHeadReceipts({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(receipts.outcome).toBe('blocked');
    if (receipts.outcome === 'blocked') {
      const joined = receipts.blockers.join('\n');
      expect(joined).toContain("review by 'seat-a/reviewer' failed");
      expect(joined).not.toContain('is unresolved');
    }
  });

  it('a failing code-review whose findings are mixed out-of-scope and fixed still blocks with failed for this head and no finding blocker (S1)', async () => {
    const record = sampleRecord({
      reviewReceipts: [
        independentReviewReceiptWithFindings(
          [finding('rr-2:f-1'), finding('rr-2:f-2')],
          { id: 'rr-2', kind: 'code-review', result: 'fail' },
        ),
      ],
      findingDispositions: [
        disposition('rr-2:f-1', 'out-of-scope'),
        disposition('rr-2:f-2', 'fixed'),
      ],
    });
    const assess = assessFor(record);

    const receipts = await assess.assessHeadReceipts({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(receipts.outcome).toBe('blocked');
    if (receipts.outcome === 'blocked') {
      const joined = receipts.blockers.join('\n');
      expect(joined).toContain("review by 'seat-a/reviewer' failed");
      expect(joined).not.toContain('is unresolved');
    }
  });

  it('a passing code-review receipt behaves unchanged', async () => {
    const record = sampleRecord({
      reviewReceipts: [
        independentReviewReceiptWithFindings([], { id: 'rr-2', kind: 'code-review' }),
      ],
    });
    const assess = assessFor(record);

    const receipts = await assess.assessHeadReceipts({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(receipts.outcome).toBe('receipts-passed');

    const full = await assess.assessHeadAcceptance({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(full.outcome).toBe('accepted');
  });

  it('a fully dispositioned failing brief-check beside no passing code-review still blocks with no read-only independent review passed', async () => {
    const record = sampleRecord({
      reviewReceipts: [
        independentReviewReceiptWithFindings([finding('rr-1:f-1')], {
          kind: 'brief-check',
          result: 'fail',
        }),
      ],
      findingDispositions: [disposition('rr-1:f-1', 'out-of-scope')],
    });
    const assess = assessFor(record);

    const receipts = await assess.assessHeadReceipts({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(receipts.outcome).toBe('blocked');
    if (receipts.outcome === 'blocked') {
      const joined = receipts.blockers.join('\n');
      expect(joined).toContain('no read-only independent review passed for this candidate head');
      expect(joined).not.toContain('failed for this head');
    }
  });

  it('a disposition naming an id that two receipts hold leaves the receipt not fully dispositioned and still blocking (KF-33b1c)', async () => {
    const record = sampleRecord({
      reviewReceipts: [
        independentReviewReceiptWithFindings([finding('shared-f-1')], {
          id: 'rr-2',
          kind: 'code-review',
          result: 'fail',
        }),
        independentReviewReceiptWithFindings([finding('shared-f-1')], {
          id: 'rr-3',
          reviewerModel: 'seat-c/reviewer',
          kind: 'code-review',
          result: 'fail',
        }),
      ],
      findingDispositions: [disposition('shared-f-1', 'out-of-scope')],
    });
    const assess = assessFor(record);

    const receipts = await assess.assessHeadReceipts({
      assessmentId: 'asm-1',
      candidateHeadSha: HEAD,
      policyRevision: 'pol-1',
    });
    expect(receipts.outcome).toBe('blocked');
    if (receipts.outcome === 'blocked') {
      const joined = receipts.blockers.join('\n');
      expect(joined).toContain("review by 'seat-a/reviewer' failed");
      expect(joined).toContain("review by 'seat-c/reviewer' failed");
      expect(joined).toContain("finding 'shared-f-1' is unresolved");
    }
  });
});

describe('AssessHeadAcceptanceUseCase zero-finding pass and the attempt diff facts', () => {
  const DOMAIN_FILE = 'packages/work-execution/src/domain/auto-merge.ts';

  function portOf(answer: AttemptDiffFactsResult | Error): AttemptDiffFactsPort & { calls: unknown[] } {
    const calls: unknown[] = [];
    return {
      calls,
      readAttemptDiffFacts: async (request) => {
        calls.push(request);
        if (answer instanceof Error) {
          throw answer;
        }
        return answer;
      },
    };
  }

  async function assess(port: AttemptDiffFactsPort | undefined, record = sampleRecord()) {
    const repo = new InMemoryAssessmentRepo([record]);
    const useCase = new AssessHeadAcceptanceUseCase({
      repo,
      attemptOwnerDecisionPort: NO_OWNER_DECISIONS,
      ...(port !== undefined ? { attemptDiffFacts: port } : {}),
    });
    return useCase.assessHeadAcceptance({ assessmentId: record.id, candidateHeadSha: HEAD, policyRevision: 'pol-1' });
  }

  it('blocks a zero-finding pass on a large diff touching domain code', async () => {
    const port = portOf({ outcome: 'read', changedLines: 448, files: [DOMAIN_FILE] });
    const result = await assess(port);
    expect(result.outcome).toBe('blocked');
    expect(port.calls).toEqual([{ attemptId: 'att-1', headCommit: HEAD }]);
  });

  it('accepts the same pass on a diff just under the threshold or off domain paths', async () => {
    expect((await assess(portOf({ outcome: 'read', changedLines: 199, files: [DOMAIN_FILE] }))).outcome).toBe('accepted');
    expect((await assess(portOf({ outcome: 'read', changedLines: 5000, files: ['docs/readme.md'] }))).outcome).toBe('accepted');
  });

  it('reads an unreadable or throwing port as unknown, never as an empty diff', async () => {
    for (const answer of [
      { outcome: 'unavailable', reason: 'unreadable' } as const,
      { outcome: 'unavailable', reason: 'too-large' } as const,
      { outcome: 'unavailable', reason: 'not-configured' } as const,
      new Error('boom'),
    ]) {
      const result = await assess(portOf(answer));
      expect(result.outcome).toBe('blocked');
      if (result.outcome === 'blocked') {
        expect(result.blockers).toContain(
          'the candidate diff could not be read, so a review pass with no findings cannot be accepted',
        );
      }
    }
  });

  it('CB21: a large clean diff blocks with the second-review-required kind, not the generic blocker', async () => {
    const result = await assess(portOf({ outcome: 'read', changedLines: 448, files: [DOMAIN_FILE] }));
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      expect(result.blockerDetails.map((blocker) => blocker.kind)).toEqual(['second-review-required']);
      expect(result.blockers).not.toContain('no read-only independent review passed for this candidate head');
    }
  });

  it('CB21: one second review by another reviewer seat with a finding then accepts', async () => {
    const second = independentReviewReceiptWithFindings(
      [finding('f-minor', { severity: 'minor' })],
      { id: 'rr-2', reviewerModel: 'vendor/grok-4.7' },
    );
    const base = sampleRecord();
    const record = sampleRecord({ reviewReceipts: [...base.reviewReceipts, second] });
    const result = await assess(portOf({ outcome: 'read', changedLines: 448, files: [DOMAIN_FILE] }), record);
    expect(result.outcome).toBe('accepted');
  });

  it('CB21: two clean reviews from reviewers of different model families accept', async () => {
    const second = independentReviewReceiptWithFindings([], { id: 'rr-2', reviewerModel: 'vendor/grok-4.7' });
    const base = sampleRecord();
    const record = sampleRecord({ reviewReceipts: [...base.reviewReceipts, second] });
    const result = await assess(portOf({ outcome: 'read', changedLines: 448, files: [DOMAIN_FILE] }), record);
    expect(result.outcome).toBe('accepted');
  });

  it('CB21: a same-family or same-reviewer second clean review never counts as the second review', async () => {
    const sameFamily = independentReviewReceiptWithFindings([], { id: 'rr-2', reviewerModel: 'seat-c/reviewer' });
    const sameReviewerAgain = independentReviewReceiptWithFindings([], { id: 'rr-3' });
    const base = sampleRecord();
    for (const extra of [sameFamily, sameReviewerAgain]) {
      const record = sampleRecord({ reviewReceipts: [...base.reviewReceipts, extra] });
      const result = await assess(portOf({ outcome: 'read', changedLines: 448, files: [DOMAIN_FILE] }), record);
      expect(result.outcome).toBe('blocked');
      if (result.outcome === 'blocked') {
        expect(result.blockerDetails.map((blocker) => blocker.kind)).toEqual(['second-review-required']);
      }
    }
  });

  it('CB21: a clean review plus a minor-only review of the same family never confirms a large clean diff', async () => {
    const minor = independentReviewReceiptWithFindings(
      [finding('f-minor', { severity: 'minor' })],
      { id: 'rr-2', reviewerModel: 'seat-c/reviewer' },
    );
    const base = sampleRecord();
    const record = sampleRecord({ reviewReceipts: [...base.reviewReceipts, minor] });
    const result = await assess(portOf({ outcome: 'read', changedLines: 448, files: [DOMAIN_FILE] }), record);
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      expect(result.blockerDetails.map((blocker) => blocker.kind)).toEqual(['second-review-required']);
    }
  });

  it('CB21: a minor-only review alone, with no clean large-diff review, passes as before', async () => {
    const minor = independentReviewReceiptWithFindings([finding('f-minor', { severity: 'minor' })]);
    const result = await assess(
      portOf({ outcome: 'read', changedLines: 448, files: [DOMAIN_FILE] }),
      sampleRecord({ reviewReceipts: [minor] }),
    );
    expect(result.outcome).toBe('accepted');
  });

  it('CB21: a clean brief-check never counts as the second code review', async () => {
    const briefCheck = independentReviewReceiptWithFindings([], {
      id: 'rr-2',
      reviewerModel: 'vendor/grok-4.7',
      kind: 'brief-check',
    });
    const base = sampleRecord();
    const record = sampleRecord({ reviewReceipts: [...base.reviewReceipts, briefCheck] });
    const result = await assess(portOf({ outcome: 'read', changedLines: 448, files: [DOMAIN_FILE] }), record);
    expect(result.outcome).toBe('blocked');
  });

  it('CB21: a failed review beside a clean large diff carries both the failure and the second-review kinds', async () => {
    const failing = independentReviewReceiptWithFindings([finding('f-1')], {
      id: 'rr-2',
      reviewerModel: 'vendor/grok-4.7',
      result: 'fail',
    });
    const base = sampleRecord();
    const record = sampleRecord({ reviewReceipts: [...base.reviewReceipts, failing] });
    const result = await assess(portOf({ outcome: 'read', changedLines: 448, files: [DOMAIN_FILE] }), record);
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      const kinds = result.blockerDetails.map((blocker) => blocker.kind);
      expect(kinds).toContain('other');
      expect(kinds).toContain('second-review-required');
    }
  });

  it('CB21: small diffs keep the generic path and never ask for a second review', async () => {
    const result = await assess(portOf({ outcome: 'read', changedLines: 199, files: [DOMAIN_FILE] }));
    expect(result.outcome).toBe('accepted');
    const unread = await assess(portOf({ outcome: 'unavailable', reason: 'unreadable' }));
    if (unread.outcome === 'blocked') {
      expect(unread.blockerDetails.map((blocker) => blocker.kind)).not.toContain('second-review-required');
    }
  });

  it('an empty diff refuses a zero-finding pass with its own fixed blocker', async () => {
    const result = await assess(portOf({ outcome: 'read', changedLines: 0, files: [] }));
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      expect(result.blockers).toContain('the candidate diff is empty, so a review pass with no findings cannot be accepted');
    }
  });

  it('keeps today\u2019s result when the port is not wired, and never reads it for a chain subject', async () => {
    expect((await assess(undefined)).outcome).toBe('accepted');
    const port = portOf({ outcome: 'unavailable', reason: 'unreadable' });
    await assess(port, sampleRecord({ attemptId: 'chain:proj-1:c1' }));
    expect(port.calls).toEqual([]);
  });
});

describe('a receipt superseded by a citation re-review (CRI C7)', () => {
  const failed = independentReviewReceiptWithFindings([finding('rr-1:f-1')], { id: 'rr-1', result: 'fail' });
  const secondOf = (result: 'pass' | 'fail', findings: readonly ReviewFindingRecord[]) =>
    independentReviewReceiptWithFindings(findings, { id: 'rr-2', result });
  const assessOf = (repo: EvidenceAssessmentRepositoryPort) =>
    new AssessHeadAcceptanceUseCase({ repo, attemptOwnerDecisionPort: NO_OWNER_DECISIONS }).assessHeadAcceptance({
      assessmentId: 'asm-1', candidateHeadSha: HEAD, policyRevision: 'pol-1',
    });
  const disposition = (findingId: string, state: FindingDispositionRecord['state']): FindingDispositionRecord => ({
    id: `fd-${findingId}`, assessmentId: 'asm-1', findingId, candidateHeadSha: HEAD, state, reason: 'r',
    evidenceRef: 'evidence://r', recordedBy: 'orchestrator', recordedAtIso: '2026-10-16T00:00:00.000Z',
  });
  const supersede = (repo: EvidenceAssessmentRepositoryPort) =>
    new RecordReviewSupersessionUseCase({ repo }).recordReviewSupersession({
      assessmentId: 'asm-1', receiptId: 'rr-1', candidateHeadSha: HEAD, supersedingReviewKey: 'run/r0/code-review/0@aaaaaaaaaaaa/retry1',
    });

  it('the re-review is unavailable: the superseded receipt keeps blocking, so the head is NOT accepted', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord({ reviewReceipts: [failed] })]);
    expect((await supersede(repo)).outcome).toBe('recorded');
    const result = await assessOf(repo);
    expect(result.outcome).toBe('blocked');
    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.supersededReviewReceipts).toEqual([expect.objectContaining({ receiptId: 'rr-1' })]);
    expect(stored?.reviewReceipts).toHaveLength(1);
    expect(stored?.findingDispositions).toEqual([]);
  });

  it('the re-review passes: the head is accepted, with both receipts kept for audit', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord({ reviewReceipts: [failed, secondOf('pass', [])] })]);
    await supersede(repo);
    const result = await assessOf(repo);
    expect(result.outcome).toBe('accepted');
    expect((await repo.findAssessmentById('asm-1'))?.reviewReceipts).toHaveLength(2);
  });

  it('a passing receipt recorded BEFORE the superseded one does not clear it', async () => {
    const earlierPass = secondOf('pass', []);
    const repo = new InMemoryAssessmentRepo([sampleRecord({ reviewReceipts: [earlierPass, { ...failed, id: 'rr-1' }] })]);
    await supersede(repo);
    expect((await assessOf(repo)).outcome).toBe('blocked');
  });

  it('the re-review fails only on findings all resolved out-of-scope: the superseded receipt clears and the head is accepted', async () => {
    const repo = new InMemoryAssessmentRepo([
      sampleRecord({
        reviewReceipts: [failed, secondOf('fail', [finding('rr-2:f-1')])],
        findingDispositions: [disposition('rr-2:f-1', 'out-of-scope')],
      }),
    ]);
    await supersede(repo);
    expect((await assessOf(repo)).outcome).toBe('accepted');
  });

  it('a re-review failing on a finding resolved as fixed keeps the superseded receipt blocking and names its finding', async () => {
    const repo = new InMemoryAssessmentRepo([
      sampleRecord({
        reviewReceipts: [failed, secondOf('fail', [finding('rr-2:f-1')])],
        findingDispositions: [disposition('rr-2:f-1', 'fixed')],
      }),
    ]);
    await supersede(repo);
    const result = await assessOf(repo);
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      // The superseded receipt keeps blocking, so the blockers name its own
      // finding: a `fixed` disposition never clears a re-review that failed.
      expect(result.blockers.join(' ')).toContain('rr-1:f-1');
    }
    const stored = (await repo.findAssessmentById('asm-1'))!;
    // Both receipts stay in effect for the head: the re-review did not clear
    // the superseded one, so the head is still held by the discarded receipt.
    expect(effectiveReviewReceipts(stored).map((entry) => entry.id)).toEqual(['rr-1', 'rr-2']);
  });

  it('the re-review fails: the head is still blocked', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord({ reviewReceipts: [failed, secondOf('fail', [finding('rr-2:f-1')])] })]);
    await supersede(repo);
    const result = await assessOf(repo);
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      expect(result.blockers.join(' ')).toContain('rr-2:f-1');
    }
  });

  it('supersession touches no disposition: a failed receipt is still not fully dispositioned', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord({ reviewReceipts: [failed] })]);
    await supersede(repo);
    const stored = (await repo.findAssessmentById('asm-1'))!;
    expect(stored.findingDispositions).toEqual([]);
    expect(isFullyDispositioned(stored.reviewReceipts[0]!, new Set(), new Set(['rr-1:f-1']))).toBe(false);
  });

  it('refuses a receipt the assessment does not hold and is idempotent for one it does', async () => {
    const repo = new InMemoryAssessmentRepo([sampleRecord({ reviewReceipts: [failed] })]);
    const unknown = await new RecordReviewSupersessionUseCase({ repo }).recordReviewSupersession({
      assessmentId: 'asm-1', receiptId: 'nope', candidateHeadSha: HEAD, supersedingReviewKey: 'k',
    });
    expect(unknown.outcome).toBe('rejected');
    await supersede(repo);
    const again = await supersede(repo);
    expect(again.outcome).toBe('recorded');
    expect((await repo.findAssessmentById('asm-1'))?.supersededReviewReceipts).toHaveLength(1);
  });
});
