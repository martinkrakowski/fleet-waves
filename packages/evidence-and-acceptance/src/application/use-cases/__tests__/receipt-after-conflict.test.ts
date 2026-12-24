// A finished review or verification is kept when another save moved the assessment while it was running.
import { describe, expect, it } from 'vitest';

import type {
  EvidenceAssessmentRecord,
  ReviewReceiptRecord,
  VerificationReceiptRecord,
} from '../../../domain/evidence-records.js';
import { EvidenceAssessmentRepositoryAdapter } from '../../../infrastructure/adapters/EvidenceAssessmentRepositoryAdapter.adapter.js';
import type { RequestIndependentReviewRequest } from '../../ports/in/RequestIndependentReviewPort.in-port.js';
import {
  EvidenceAssessmentRevisionConflictError,
  type EvidenceAssessmentRepositoryPort,
} from '../../ports/out/EvidenceAssessmentRepositoryPort.out-port.js';
import type { EvidenceArchivePort } from '../../ports/out/EvidenceArchivePort.out-port.js';
import { RequestIndependentReviewUseCase } from '../RequestIndependentReviewUseCase.use-case.js';
import { RequestVerificationUseCase } from '../RequestVerificationUseCase.use-case.js';

const HEAD = '1111111111111111111111111111111111111111';
const OTHER_HEAD = '2222222222222222222222222222222222222222';
const AT = '2026-10-15T12:00:00.000Z';
const BASE_ID = 'rr-asm-1-11111111';

const SEEDED: EvidenceAssessmentRecord = {
  id: 'asm-1',
  projectId: 'proj-1',
  attemptId: 'att-1',
  candidateHeadSha: HEAD,
  policyRevision: 'pol-1',
  implementerModel: 'anthropic/claude-3-5-sonnet',
  requiredChecks: ['check-1'],
  state: 'blocked',
  verificationReceipts: [],
  reviewReceipts: [],
  findingDispositions: [],
  acceptanceReceiptId: null,
  blockers: ["required check 'check-1' has no passing verification receipt"],
  revision: 1,
  updatedAtIso: AT,
};

const REVIEW_REQUEST: RequestIndependentReviewRequest = {
  assessmentId: 'asm-1',
  projectId: 'proj-1',
  attemptId: 'att-1',
  candidateHeadSha: HEAD,
  policyRevision: 'pol-1',
  implementerModel: 'anthropic/claude-3-5-sonnet',
  reviewerModel: 'openai/gpt-example',
  nowIso: AT,
};

const VERIFY_REQUEST = {
  assessmentId: 'asm-1',
  projectId: 'proj-1',
  attemptId: 'att-1',
  candidateHeadSha: HEAD,
  policyRevision: 'pol-1',
  implementerModel: 'anthropic/claude-3-5-sonnet',
  hostId: 'host-1',
  requiredChecks: ['check-1'],
  nowIso: AT,
};

function verificationReceipt(procedureName: string, result: 'pass' | 'fail'): VerificationReceiptRecord {
  return {
    id: `vr-asm-1-${procedureName}`,
    assessmentId: 'asm-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD,
    hostId: 'host-2',
    procedureName,
    result,
    exitCode: result === 'pass' ? 0 : 1,
    evidenceRef: `ref-earlier-${procedureName}`,
    policyRevision: 'pol-1',
    completedAtIso: AT,
  };
}

function reviewReceipt(overrides: Partial<ReviewReceiptRecord> = {}): ReviewReceiptRecord {
  return {
    id: BASE_ID,
    assessmentId: 'asm-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: HEAD,
    reviewerModel: 'openai/gpt-example',
    implementerModel: 'anthropic/claude-3-5-sonnet',
    readOnlyVerified: true,
    result: 'fail',
    findings: [
      {
        findingId: `${BASE_ID}-f1`,
        severity: 'major',
        summary: 'the example value is off by one',
        filePath: null,
        line: null,
        state: 'unresolved',
        dispositionReason: null,
        dispositionEvidenceRef: null,
      },
    ],
    evidenceRef: 'ref-earlier-review',
    policyRevision: 'pol-1',
    completedAtIso: AT,
    ...overrides,
  };
}

type Change = (current: EvidenceAssessmentRecord) => Partial<EvidenceAssessmentRecord>;

/** The real in-memory store, with another writer saving first before each of the next `changes.length` saves. */
async function contendedStore(changes: readonly Change[]) {
  const store = new EvidenceAssessmentRepositoryAdapter();
  await store.saveAssessment(SEEDED);
  const pending = [...changes];
  const saves = { count: 0 };
  const repo: EvidenceAssessmentRepositoryPort = {
    findAssessmentById: (id) => store.findAssessmentById(id),
    findAssessmentByHead: (head) => store.findAssessmentByHead(head),
    saveAssessment: async (record) => {
      saves.count += 1;
      const change = pending.shift();
      if (change !== undefined) {
        const current = (await store.findAssessmentById(record.id))!;
        await store.saveAssessment({ ...current, ...change(current), revision: current.revision + 1 });
      }
      await store.saveAssessment(record);
    },
  };
  return { repo, saves, stored: () => store.findAssessmentById('asm-1') };
}

const archive: EvidenceArchivePort = {
  archiveEvidence: async (request) => ({ evidenceRef: `ref-${request.artifactId}`, digest: 'digest-1' }),
  readArchivedEvidence: async () => null,
};

function reviewOver(repo: EvidenceAssessmentRepositoryPort) {
  const calls = { count: 0 };
  const useCase = new RequestIndependentReviewUseCase({
    repo,
    archive,
    reviewer: {
      runIndependentReview: async () => {
        calls.count += 1;
        return {
          outcome: 'completed',
          readOnlyVerified: true,
          result: 'pass',
          findings: [],
          rawOutput: 'clean review',
          completedAtIso: AT,
        };
      },
    },
  });
  return { calls, run: (request = REVIEW_REQUEST) => useCase.requestIndependentReview(request) };
}

function verificationOver(repo: EvidenceAssessmentRepositoryPort) {
  const calls = { count: 0 };
  const useCase = new RequestVerificationUseCase({
    repo,
    archive,
    executor: {
      executeVerificationCheck: async () => {
        calls.count += 1;
        return { result: 'pass', exitCode: 0, outputSummary: 'check passed', completedAtIso: AT };
      },
    },
  });
  return { calls, run: () => useCase.requestVerification(VERIFY_REQUEST) };
}

const checkPassed: Change = () => ({ verificationReceipts: [verificationReceipt('check-1', 'pass')] });
const headMoved: Change = () => ({ candidateHeadSha: OTHER_HEAD });
const touched: Change = () => ({});

describe('a finished review on the attempt path', () => {
  it('a review receipt survives a save in between', async () => {
    const store = await contendedStore([checkPassed]);
    const review = reviewOver(store.repo);

    await expect(review.run()).resolves.toMatchObject({ outcome: 'reviewed', receipt: { id: BASE_ID } });

    const stored = await store.stored();
    expect(stored?.reviewReceipts.map((receipt) => receipt.id)).toEqual([BASE_ID]);
    expect(stored?.verificationReceipts).toEqual([verificationReceipt('check-1', 'pass')]);
    expect(stored).toMatchObject({ state: 'pending', blockers: [], revision: 3 });
    expect(review.calls.count).toBe(1);
  });

  it('takes a free receipt id when the save in between used the first one', async () => {
    const store = await contendedStore([() => ({ reviewReceipts: [reviewReceipt()] })]);
    const review = reviewOver(store.repo);

    await expect(review.run()).resolves.toMatchObject({ outcome: 'reviewed', receipt: { id: `${BASE_ID}-1` } });

    const stored = await store.stored();
    expect(stored?.reviewReceipts.map((receipt) => receipt.id)).toEqual([BASE_ID, `${BASE_ID}-1`]);
    expect(stored?.blockers).toContain(`finding '${BASE_ID}-f1' is unresolved`);
    expect(review.calls.count).toBe(1);
  });

  it('answers with the receipt already recorded for the same request id and adds no second one', async () => {
    const recorded = reviewReceipt({ id: `${BASE_ID}-req-1`, requestId: 'req-1', kind: 'code-review', findings: [], result: 'pass' });
    const store = await contendedStore([() => ({ reviewReceipts: [recorded] })]);
    const review = reviewOver(store.repo);

    await expect(review.run({ ...REVIEW_REQUEST, requestId: 'req-1', kind: 'code-review' })).resolves.toEqual({
      outcome: 'reviewed',
      receipt: recorded,
    });

    expect((await store.stored())?.reviewReceipts).toEqual([recorded]);
    expect(store.saves.count).toBe(1);
    expect(review.calls.count).toBe(1);
  });

  it('a record for another head does not take the receipt', async () => {
    const store = await contendedStore([headMoved]);
    const review = reviewOver(store.repo);

    await expect(review.run()).resolves.toEqual({
      outcome: 'rejected',
      reason: `Assessment 'asm-1' exists for candidate head '${OTHER_HEAD}', not '${HEAD}'`,
    });

    expect((await store.stored())?.reviewReceipts).toEqual([]);
    expect(store.saves.count).toBe(1);
    expect(review.calls.count).toBe(1);
  });

  it.each([
    ['another project', { projectId: 'proj-2' }, 'Assessment identity mismatch'],
    ['another attempt', { attemptId: 'att-2' }, 'Assessment identity mismatch'],
    ['another policy revision', { policyRevision: 'pol-2' }, 'Assessment identity mismatch'],
    ['a closed state', { state: 'rejected' }, 'terminal state'],
  ] as const)('a record with %s does not take the receipt', async (_name, change, reason) => {
    const store = await contendedStore([() => change]);
    const review = reviewOver(store.repo);

    await expect(review.run()).resolves.toMatchObject({ outcome: 'rejected', reason: expect.stringContaining(reason) });

    expect((await store.stored())?.reviewReceipts).toEqual([]);
    expect(review.calls.count).toBe(1);
  });

  it('saves on the third try after two conflicts', async () => {
    const store = await contendedStore([touched, touched]);
    const review = reviewOver(store.repo);

    await expect(review.run()).resolves.toMatchObject({ outcome: 'reviewed' });

    expect(store.saves.count).toBe(3);
    expect((await store.stored())?.reviewReceipts).toHaveLength(1);
    expect(review.calls.count).toBe(1);
  });

  it('gives up after three conflicts', async () => {
    const store = await contendedStore([touched, touched, touched, touched]);
    const review = reviewOver(store.repo);

    await expect(review.run()).rejects.toBeInstanceOf(EvidenceAssessmentRevisionConflictError);

    expect(store.saves.count).toBe(3);
    expect((await store.stored())?.reviewReceipts).toEqual([]);
    expect(review.calls.count).toBe(1);
  });

  it('passes on another error of the store at once', async () => {
    const store = await contendedStore([]);
    const failure = new Error('store unavailable');
    let saves = 0;
    const review = reviewOver({
      ...store.repo,
      saveAssessment: async () => {
        saves += 1;
        throw failure;
      },
    });

    await expect(review.run()).rejects.toBe(failure);

    expect(saves).toBe(1);
    expect(review.calls.count).toBe(1);
  });
});

describe('a finished verification', () => {
  it('a verification receipt survives a save in between', async () => {
    const store = await contendedStore([
      () => ({
        reviewReceipts: [reviewReceipt()],
        verificationReceipts: [verificationReceipt('check-1', 'fail'), verificationReceipt('check-2', 'pass')],
      }),
    ]);
    const verification = verificationOver(store.repo);

    const result = await verification.run();

    const stored = await store.stored();
    expect(result).toMatchObject({ outcome: 'completed', assessment: stored });
    expect(stored?.verificationReceipts.map((receipt) => [receipt.procedureName, receipt.result, receipt.hostId])).toEqual([
      ['check-2', 'pass', 'host-2'],
      ['check-1', 'pass', 'host-1'],
    ]);
    expect(stored?.reviewReceipts).toEqual([reviewReceipt()]);
    expect(stored).toMatchObject({ state: 'blocked', blockers: [`finding '${BASE_ID}-f1' is unresolved`], revision: 3 });
    expect(verification.calls.count).toBe(1);
  });

  it('a record for another head does not take a verification receipt', async () => {
    const store = await contendedStore([headMoved]);
    const verification = verificationOver(store.repo);

    await expect(verification.run()).resolves.toEqual({
      outcome: 'rejected',
      reason: `Assessment candidate head '${OTHER_HEAD}' does not match requested head '${HEAD}'`,
    });

    expect((await store.stored())?.verificationReceipts).toEqual([]);
    expect(verification.calls.count).toBe(1);
  });

  it('gives up on verification receipts after three conflicts', async () => {
    const store = await contendedStore([touched, touched, touched, touched]);
    const verification = verificationOver(store.repo);

    await expect(verification.run()).rejects.toBeInstanceOf(EvidenceAssessmentRevisionConflictError);

    expect(store.saves.count).toBe(3);
    expect((await store.stored())?.verificationReceipts).toEqual([]);
    expect(verification.calls.count).toBe(1);
  });
});
