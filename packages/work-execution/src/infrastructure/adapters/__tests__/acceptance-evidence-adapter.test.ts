// Lane WE1T: readAcceptanceForAttempt and AcceptanceEvidenceAdapter. The read
// walks the attempt-prefixed assessment id first, the legacy attempt id only on
// a prefixed miss, and never returns another attempt's evidence for the same
// head. All inputs are in-memory mocks; no filesystem, network or subprocess.

import { describe, expect, it, vi } from 'vitest';

import type { EvidenceAssessmentRecord, InspectAcceptanceEvidenceRequest, InspectAcceptanceEvidenceResult } from '@fleet/evidence-and-acceptance';

import type { ReadAcceptanceRequest, ReadAcceptanceResult } from '../../../application/ports/out/AcceptanceEvidencePort.out-port.js';
import { AcceptanceEvidenceAdapter, readAcceptanceForAttempt } from '../AcceptanceEvidenceAdapter.adapter.js';

function makeAssessment(overrides: Partial<EvidenceAssessmentRecord> = {}): EvidenceAssessmentRecord {
  return {
    id: 'assessment-att-1',
    projectId: 'proj-1',
    attemptId: 'att-1',
    candidateHeadSha: 'sha-1',
    policyRevision: 'rev-1',
    implementerModel: 'model-a',
    requiredChecks: [],
    state: 'accepted',
    verificationReceipts: [],
    reviewReceipts: [],
    findingDispositions: [],
    acceptanceReceiptId: 'receipt-1',
    blockers: [],
    revision: 1,
    updatedAtIso: '2026-11-30T00:00:00.000Z',
    ...overrides,
  };
}

function inspectorReturning(
  implementation: (request: InspectAcceptanceEvidenceRequest) => Promise<InspectAcceptanceEvidenceResult>,
) {
  return { inspectAcceptanceEvidence: vi.fn(implementation) };
}

const attemptRequest: ReadAcceptanceRequest = { attemptId: 'att-1', candidateHeadSha: 'sha-1' };

describe('readAcceptanceForAttempt', () => {
  it('returns found assessment from prefixed assessmentId without legacy fallback', async () => {
    const assessment = makeAssessment();
    const inspector = inspectorReturning(async () => ({ outcome: 'found', assessment }));

    const result = await readAcceptanceForAttempt(inspector, attemptRequest);

    expect(inspector.inspectAcceptanceEvidence).toHaveBeenCalledTimes(1);
    expect(inspector.inspectAcceptanceEvidence).toHaveBeenCalledWith({
      assessmentId: 'assessment-att-1',
      candidateHeadSha: 'sha-1',
    });
    expect(result).toEqual({
      outcome: 'found',
      assessment: {
        candidateHeadSha: 'sha-1',
        policyRevision: 'rev-1',
        state: 'accepted',
        acceptanceReceiptId: 'receipt-1',
      },
    });
  });

  it('falls back to legacy attemptId when prefixed assessmentId returns not-found', async () => {
    const assessment = makeAssessment();
    const inspector = inspectorReturning(async ({ assessmentId }) => {
      if (assessmentId === 'assessment-att-1') {
        return { outcome: 'not-found', query: 'assessment-att-1' };
      }
      return { outcome: 'found', assessment };
    });

    const result = await readAcceptanceForAttempt(inspector, attemptRequest);

    expect(inspector.inspectAcceptanceEvidence).toHaveBeenCalledTimes(2);
    expect(inspector.inspectAcceptanceEvidence.mock.calls.map((call) => call[0].assessmentId)).toEqual([
      'assessment-att-1',
      'att-1',
    ]);
    expect(result).toEqual({
      outcome: 'found',
      assessment: {
        candidateHeadSha: 'sha-1',
        policyRevision: 'rev-1',
        state: 'accepted',
        acceptanceReceiptId: 'receipt-1',
      },
    });
  });

  it('returns not-found when both prefixed and legacy lookups miss', async () => {
    const inspector = inspectorReturning(async ({ assessmentId }) => ({
      outcome: 'not-found',
      query: assessmentId ?? '',
    }));

    const result = await readAcceptanceForAttempt(inspector, attemptRequest);

    expect(inspector.inspectAcceptanceEvidence).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      outcome: 'not-found',
      reason: 'No acceptance assessment found for head sha-1',
    });
  });

  it('refuses assessment belonging to a different attemptId without fallback', async () => {
    const otherAttempt = makeAssessment({ attemptId: 'att-other' });
    const inspector = inspectorReturning(async () => ({ outcome: 'found', assessment: otherAttempt }));

    const result = await readAcceptanceForAttempt(inspector, attemptRequest);

    // One lookup only: a prefixed hit for another attempt is a refusal, not a
    // reason to probe the legacy id for the same head.
    expect(inspector.inspectAcceptanceEvidence).toHaveBeenCalledTimes(1);
    expect(inspector.inspectAcceptanceEvidence).toHaveBeenCalledWith({
      assessmentId: 'assessment-att-1',
      candidateHeadSha: 'sha-1',
    });
    expect(result).toEqual({
      outcome: 'not-found',
      reason: 'No acceptance assessment found for head sha-1',
    });
  });

  it('propagates inspector rejection', async () => {
    const boom = new Error('inspector down');
    const inspector = inspectorReturning(async () => {
      throw boom;
    });

    let caught: unknown;
    try {
      await readAcceptanceForAttempt(inspector, attemptRequest);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(boom);
  });
});

describe('AcceptanceEvidenceAdapter.readAcceptance', () => {
  it('delegates readAcceptance when delegate provides readAcceptance', async () => {
    const delegateResult: ReadAcceptanceResult = {
      outcome: 'found',
      assessment: {
        candidateHeadSha: 'sha-1',
        policyRevision: 'rev-1',
        state: 'accepted',
        acceptanceReceiptId: 'receipt-1',
      },
    };
    const delegate = { readAcceptance: vi.fn(async (_request: ReadAcceptanceRequest) => delegateResult) };
    const adapter = new AcceptanceEvidenceAdapter(delegate);

    const result = await adapter.readAcceptance(attemptRequest);

    expect(delegate.readAcceptance).toHaveBeenCalledTimes(1);
    expect(delegate.readAcceptance).toHaveBeenCalledWith(attemptRequest);
    expect(result).toEqual(delegateResult);
  });

  it('rejects with named error when delegate or readAcceptance method is missing', async () => {
    const adapterWithoutDelegate = new AcceptanceEvidenceAdapter();
    const adapterWithEmptyDelegate = new AcceptanceEvidenceAdapter({});

    await expect(adapterWithoutDelegate.readAcceptance(attemptRequest)).rejects.toThrow(
      new Error('Not implemented: AcceptanceEvidenceAdapter.readAcceptance'),
    );
    await expect(adapterWithEmptyDelegate.readAcceptance(attemptRequest)).rejects.toThrow(
      new Error('Not implemented: AcceptanceEvidenceAdapter.readAcceptance'),
    );
    // A refused read must never masquerade as a lookup outcome.
    await expect(adapterWithoutDelegate.readAcceptance(attemptRequest)).rejects.not.toEqual(
      { outcome: 'not-found', reason: expect.any(String) },
    );
  });

  it('propagates delegate rejection', async () => {
    const boom = new Error('delegate down');
    const delegate = {
      readAcceptance: vi.fn(async (_request: ReadAcceptanceRequest) => {
        throw boom;
      }),
    };
    const adapter = new AcceptanceEvidenceAdapter(delegate);

    let caught: unknown;
    try {
      await adapter.readAcceptance(attemptRequest);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(boom);
  });
});
