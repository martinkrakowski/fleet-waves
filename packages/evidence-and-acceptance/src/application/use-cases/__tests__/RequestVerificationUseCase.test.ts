import { describe, expect, it } from 'vitest';

import type { CheckCoverage } from '../../../domain/check-coverage.js';
import type { EvidenceAssessmentRecord } from '../../../domain/evidence-records.js';
import type {
  ArchiveEvidenceRequest,
  ArchiveEvidenceResult,
  EvidenceArchivePort,
} from '../../ports/out/EvidenceArchivePort.out-port.js';
import type { EvidenceAssessmentRepositoryPort } from '../../ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import type {
  ExecuteVerificationCheckRequest,
  ExecuteVerificationCheckResult,
  VerificationExecutorPort,
} from '../../ports/out/VerificationExecutorPort.out-port.js';
import { RequestVerificationUseCase } from '../RequestVerificationUseCase.use-case.js';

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

class StubExecutor implements VerificationExecutorPort {
  calls: ExecuteVerificationCheckRequest[] = [];

  async executeVerificationCheck(
    request: ExecuteVerificationCheckRequest,
  ): Promise<ExecuteVerificationCheckResult> {
    this.calls.push(request);
    return {
      result: 'pass',
      exitCode: 0,
      outputSummary: 'check passed',
      completedAtIso: '2026-10-15T12:00:00.000Z',
    };
  }
}

class CoverageStubExecutor implements VerificationExecutorPort {
  calls: ExecuteVerificationCheckRequest[] = [];

  async executeVerificationCheck(
    request: ExecuteVerificationCheckRequest,
  ): Promise<ExecuteVerificationCheckResult> {
    this.calls.push(request);
    return {
      result: 'pass',
      exitCode: 0,
      coverage: { ran: true, unitKind: 'tests', units: 12 },
      outputSummary: 'check passed',
      completedAtIso: '2026-10-15T12:00:00.000Z',
    };
  }
}

class MalformedCoverageStubExecutor implements VerificationExecutorPort {
  calls: ExecuteVerificationCheckRequest[] = [];

  async executeVerificationCheck(
    request: ExecuteVerificationCheckRequest,
  ): Promise<ExecuteVerificationCheckResult> {
    this.calls.push(request);
    return {
      result: 'pass',
      exitCode: 0,
      coverage: { ran: true, unitKind: 'lines', units: 3 } as unknown as CheckCoverage,
      outputSummary: 'check passed',
      completedAtIso: '2026-10-15T12:00:00.000Z',
    };
  }
}

/** Valid coverage for every check except 'test', which returns a malformed value. */
class SecondCheckMalformedStubExecutor implements VerificationExecutorPort {
  calls: ExecuteVerificationCheckRequest[] = [];

  async executeVerificationCheck(
    request: ExecuteVerificationCheckRequest,
  ): Promise<ExecuteVerificationCheckResult> {
    this.calls.push(request);
    const coverage =
      request.procedureName === 'test'
        ? ({ ran: true, unitKind: 'lines', units: 3 } as unknown as CheckCoverage)
        : ({ ran: true, unitKind: 'tests', units: 12 } as CheckCoverage);
    return {
      result: 'pass',
      exitCode: 0,
      coverage,
      outputSummary: 'check passed',
      completedAtIso: '2026-10-15T12:00:00.000Z',
    };
  }
}

class NotStartedStubExecutor implements VerificationExecutorPort {
  calls: ExecuteVerificationCheckRequest[] = [];

  async executeVerificationCheck(
    request: ExecuteVerificationCheckRequest,
  ): Promise<ExecuteVerificationCheckResult> {
    this.calls.push(request);
    return {
      outcome: 'not-started',
      reason: 'verification check did not start: the remaining budget is under 2 seconds',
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

function sampleRecord(overrides: Partial<EvidenceAssessmentRecord> = {}): EvidenceAssessmentRecord {
  return {
    id: 'asm-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD1,
    policyRevision: 'pol-1',
    implementerModel: 'anthropic/claude-3-5-sonnet',
    requiredChecks: ['lint'],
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

describe('RequestVerificationUseCase identity comparison (M13)', () => {
  it('refuses with typed rejected when candidate head does not match existing assessment', async () => {
    const existing = sampleRecord({ candidateHeadSha: HEAD1 });
    const repo = new InMemoryAssessmentRepo([existing]);
    const executor = new StubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD2, // mismatched head!
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      requiredChecks: ['lint'],
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('head');
    }
    expect(executor.calls).toHaveLength(0);
    expect(archive.calls).toHaveLength(0);

    const stored = await repo.findAssessmentById('asm-1');
    expect(stored?.verificationReceipts).toHaveLength(0);
  });

  it('refuses with typed rejected when policy revision does not match existing assessment', async () => {
    const existing = sampleRecord({ policyRevision: 'pol-1' });
    const repo = new InMemoryAssessmentRepo([existing]);
    const executor = new StubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-2', // mismatched policy revision!
      hostId: 'host-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      requiredChecks: ['lint'],
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('policy revision');
    }
    expect(executor.calls).toHaveLength(0);
    expect(archive.calls).toHaveLength(0);
  });

  it('refuses with typed rejected when attemptId does not match existing assessment', async () => {
    const existing = sampleRecord({ attemptId: 'att-1' });
    const repo = new InMemoryAssessmentRepo([existing]);
    const executor = new StubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-2', // mismatched attempt!
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      requiredChecks: ['lint'],
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('attempt');
    }
    expect(executor.calls).toHaveLength(0);
  });

  it('refuses with typed rejected when projectId does not match existing assessment', async () => {
    const existing = sampleRecord({ projectId: 'proj-1' });
    const repo = new InMemoryAssessmentRepo([existing]);
    const executor = new StubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-1',
      projectId: 'proj-2', // mismatched project!
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      requiredChecks: ['lint'],
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('project');
    }
    expect(executor.calls).toHaveLength(0);
  });

  it('completes verification and merges receipts when request matches existing assessment identity', async () => {
    const existing = sampleRecord({
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      attemptId: 'att-1',
      projectId: 'proj-1',
    });
    const repo = new InMemoryAssessmentRepo([existing]);
    const executor = new StubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      requiredChecks: ['lint'],
    });

    expect(result.outcome).toBe('completed');
    if (result.outcome === 'completed') {
      expect(result.receipts).toHaveLength(1);
      expect(result.receipts[0].procedureName).toBe('lint');
      expect(result.assessment.verificationReceipts).toHaveLength(1);
    }
  });

  it('creates a new assessment when none exists', async () => {
    const repo = new InMemoryAssessmentRepo([]);
    const executor = new StubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-brand-new',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      requiredChecks: ['lint'],
    });

    expect(result.outcome).toBe('completed');
    const stored = await repo.findAssessmentById('asm-brand-new');
    expect(stored).not.toBeNull();
    expect(stored?.candidateHeadSha).toBe(HEAD1);
    expect(stored?.implementerModel).toBe('anthropic/claude-3-5-sonnet');
  });

  it('refuses when the implementer seat is absent', async () => {
    const repo = new InMemoryAssessmentRepo([]);
    const executor = new StubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-no-seat',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: '   ',
      requiredChecks: ['lint'],
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('implementerModel');
    }
    expect(executor.calls).toHaveLength(0);
    const stored = await repo.findAssessmentById('asm-no-seat');
    expect(stored).toBeNull();
  });

  it('refuses when the implementer seat differs from the recorded assessment seat', async () => {
    const existing = sampleRecord({ implementerModel: 'anthropic/claude-3-5-sonnet' });
    const repo = new InMemoryAssessmentRepo([existing]);
    const executor = new StubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-1',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: 'openai/gpt-4o',
      requiredChecks: ['lint'],
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('implementer seat');
    }
    expect(executor.calls).toHaveLength(0);
  });

  it('copies execution coverage onto the stored receipt when present', async () => {
    const repo = new InMemoryAssessmentRepo([]);
    const executor = new CoverageStubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-with-coverage',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      requiredChecks: ['lint'],
    });

    expect(result.outcome).toBe('completed');
    const stored = await repo.findAssessmentById('asm-with-coverage');
    const receipt = stored?.verificationReceipts.find((r) => r.procedureName === 'lint');
    expect(receipt).toBeDefined();
    expect(receipt?.coverage).toEqual({ ran: true, unitKind: 'tests', units: 12 });
  });

  it('omits coverage from the stored receipt when executor returns none', async () => {
    const repo = new InMemoryAssessmentRepo([]);
    const executor = new StubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-without-coverage',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      requiredChecks: ['lint'],
    });

    expect(result.outcome).toBe('completed');
    const stored = await repo.findAssessmentById('asm-without-coverage');
    const receipt = stored?.verificationReceipts.find((r) => r.procedureName === 'lint');
    expect(receipt).toBeDefined();
    if (receipt !== undefined) {
      expect('coverage' in receipt).toBe(false);
    }
  });

  it('refuses with typed rejected before archiving when executor returns malformed coverage', async () => {
    const repo = new InMemoryAssessmentRepo([]);
    const executor = new MalformedCoverageStubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-malformed-coverage',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      requiredChecks: ['lint'],
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain('malformed coverage');
    }
    expect(archive.calls).toHaveLength(0);
    const stored = await repo.findAssessmentById('asm-malformed-coverage');
    expect(stored).toBeNull();
  });

  it('archives nothing when a later check returns malformed coverage after an earlier valid one', async () => {
    const repo = new InMemoryAssessmentRepo([]);
    const executor = new SecondCheckMalformedStubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-second-malformed',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      requiredChecks: ['lint', 'test'],
    });

    expect(result.outcome).toBe('rejected');
    if (result.outcome === 'rejected') {
      expect(result.reason).toContain("'test'");
      expect(result.reason).toContain('nothing was archived or recorded');
    }
    expect(executor.calls.map((call) => call.procedureName)).toEqual(['lint', 'test']);
    expect(archive.calls).toHaveLength(0);
    expect(await repo.findAssessmentById('asm-second-malformed')).toBeNull();
  });

  it('returns not-started and archives nothing when deadline leaves under 2 seconds', async () => {
    const fixedNow = new Date('2026-10-15T12:00:00.000Z');
    const fixedNowMs = fixedNow.getTime();
    const repo = new InMemoryAssessmentRepo([]);
    const executor = new StubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({
      repo,
      executor,
      archive,
      clock: () => fixedNow,
    });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-budget-exhausted',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      requiredChecks: ['lint'],
      deadlineIso: new Date(fixedNowMs + 500).toISOString(),
    });

    expect(result.outcome).toBe('not-started');
    if (result.outcome === 'not-started') {
      expect(result.reason).toContain('budget exhausted');
    }
    expect(executor.calls).toHaveLength(0);
    expect(archive.calls).toHaveLength(0);
    expect(await repo.findAssessmentById('asm-budget-exhausted')).toBeNull();
  });

  it('treats a malformed deadline as no budget and returns not-started without archiving or saving', async () => {
    const repo = new InMemoryAssessmentRepo([]);
    const executor = new StubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-malformed-deadline',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      requiredChecks: ['lint'],
      deadlineIso: 'invalid-deadline-iso',
    });

    expect(result.outcome).toBe('not-started');
    if (result.outcome === 'not-started') {
      expect(result.reason).toContain('budget exhausted');
    }
    expect(executor.calls).toHaveLength(0);
    expect(archive.calls).toHaveLength(0);
    expect(await repo.findAssessmentById('asm-malformed-deadline')).toBeNull();
  });

  it('surfaces a not-started outcome from the executor without archiving or saving', async () => {
    const fixedNow = new Date('2026-10-15T12:00:00.000Z');
    const fixedNowMs = fixedNow.getTime();
    const repo = new InMemoryAssessmentRepo([]);
    const executor = new NotStartedStubExecutor();
    const archive = new StubArchive();
    const useCase = new RequestVerificationUseCase({
      repo,
      executor,
      archive,
      clock: () => fixedNow,
    });

    const result = await useCase.requestVerification({
      assessmentId: 'asm-executor-not-started',
      projectId: 'proj-1',
      attemptId: 'att-1',
      candidateHeadSha: HEAD1,
      policyRevision: 'pol-1',
      hostId: 'host-1',
      implementerModel: 'anthropic/claude-3-5-sonnet',
      requiredChecks: ['lint'],
      deadlineIso: new Date(fixedNowMs + 60_000).toISOString(),
    });

    expect(result.outcome).toBe('not-started');
    if (result.outcome === 'not-started') {
      expect(result.reason).toContain('did not start');
    }
    expect(executor.calls).toHaveLength(1);
    expect(archive.calls).toHaveLength(0);
    expect(await repo.findAssessmentById('asm-executor-not-started')).toBeNull();
  });
});

describe('RequestVerificationUseCase save of finished checks', () => {
  it('passes on a store error that is not a revision conflict unchanged, after one save', async () => {
    const failure = new Error('store unavailable');
    let saves = 0;
    const repo = new InMemoryAssessmentRepo([sampleRecord()]);
    repo.saveAssessment = async () => {
      saves += 1;
      throw failure;
    };
    const executor = new StubExecutor();
    const useCase = new RequestVerificationUseCase({ repo, executor, archive: new StubArchive() });

    await expect(
      useCase.requestVerification({
        assessmentId: 'asm-1',
        projectId: 'proj-1',
        attemptId: 'att-1',
        candidateHeadSha: HEAD1,
        policyRevision: 'pol-1',
        hostId: 'host-1',
        implementerModel: 'anthropic/claude-3-5-sonnet',
        requiredChecks: ['lint'],
      }),
    ).rejects.toBe(failure);

    expect(saves).toBe(1);
    expect(executor.calls).toHaveLength(1);
  });
});
