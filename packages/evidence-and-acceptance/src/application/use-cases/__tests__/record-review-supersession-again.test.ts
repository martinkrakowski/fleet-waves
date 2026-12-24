import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { EvidenceAssessmentRecord, ReviewReceiptRecord } from '../../../domain/evidence-records.js';
import { EvidenceAssessmentRepositoryAdapter } from '../../../infrastructure/adapters/EvidenceAssessmentRepositoryAdapter.adapter.js';
import { RecordReviewSupersessionUseCase } from '../RecordReviewSupersessionUseCase.use-case.js';

const HEAD = '1111111111111111111111111111111111111111';
const FIRST_KEY = 'review/first';

const receipt: ReviewReceiptRecord = {
  id: 'rr-1', assessmentId: 'asm-1', projectId: 'proj-1', attemptId: 'att-1', candidateHeadSha: HEAD,
  reviewerModel: 'seat-a/reviewer', implementerModel: 'seat-i/implementer', readOnlyVerified: true, result: 'pass',
  findings: [], evidenceRef: 'ref-rr-1', policyRevision: 'pol-1', completedAtIso: '2026-11-16T10:00:00.000Z',
};

const stored: EvidenceAssessmentRecord = {
  id: 'asm-1', projectId: 'proj-1', attemptId: 'att-1', candidateHeadSha: HEAD, policyRevision: 'pol-1',
  implementerModel: 'seat-i/implementer', requiredChecks: [], state: 'pending', verificationReceipts: [],
  reviewReceipts: [receipt], findingDispositions: [], acceptanceReceiptId: null, blockers: [], revision: 3,
  updatedAtIso: '2026-11-16T10:00:00.000Z',
};

describe('a repeated review supersession', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-supersession-'));
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  async function recordedOnce() {
    const repo = new EvidenceAssessmentRepositoryAdapter({ stateDir, deltaAppend: false });
    await repo.saveAssessment(stored);
    const useCase = new RecordReviewSupersessionUseCase({ repo });
    const supersede = (supersedingReviewKey: string, nowIso: string) =>
      useCase.recordReviewSupersession({
        assessmentId: 'asm-1', receiptId: 'rr-1', candidateHeadSha: HEAD, supersedingReviewKey, nowIso,
      });
    const bytes = () => fs.readFile(path.join(stateDir, 'assessments.json'));
    const first = await supersede(FIRST_KEY, '2026-11-16T10:01:00.000Z');
    return { repo, supersede, bytes, first, after: await bytes() };
  }

  async function expectUnchanged(key: string) {
    const { repo, supersede, bytes, first, after } = await recordedOnce();
    const again = await supersede(key, '2026-11-16T10:02:00.000Z');
    const kept = await repo.findAssessmentById('asm-1');

    expect(first.outcome).toBe('recorded');
    expect(again).toEqual({ outcome: 'recorded', assessment: kept });
    expect(kept?.supersededReviewReceipts).toEqual([
      { receiptId: 'rr-1', supersedingReviewKey: FIRST_KEY, recordedAtIso: '2026-11-16T10:01:00.000Z' },
    ]);
    expect(kept?.revision).toBe(stored.revision + 1);
    expect((await bytes()).equals(after)).toBe(true);
  }

  it('the same supersession twice is recorded once', async () => {
    await expectUnchanged(FIRST_KEY);
  });

  it('another key for the same receipt keeps the stored key', async () => {
    await expectUnchanged('review/second');
  });
});
