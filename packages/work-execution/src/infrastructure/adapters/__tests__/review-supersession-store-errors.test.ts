import { describe, expect, it, vi } from 'vitest';

import {
  RecordReviewSupersessionUseCase,
  type EvidenceAssessmentRecord,
  type RecordReviewSupersessionPort,
  type RecordReviewSupersessionResult,
  type ReviewReceiptRecord,
} from '@fleet/evidence-and-acceptance';

import type { RecordSupersessionRequest } from '../../../application/ports/out/ReviewRequestPort.out-port.js';
import { ReviewRequestAdapter } from '../ReviewRequestAdapter.adapter.js';

type Delegate = RecordReviewSupersessionPort['recordReviewSupersession'];

const HEAD = 'abcdef0123456789abcdef0123456789abcdef01';
const NOW = '2026-12-26T10:00:00.000Z';

const valid: RecordSupersessionRequest = {
  attemptId: 'att-1',
  candidateHeadSha: HEAD,
  receiptId: 'rr-1',
  supersedingReviewKey: 'review/second',
};

const RECORDED = { outcome: 'recorded' } as unknown as RecordReviewSupersessionResult;

function wired(delegate: Delegate): ReviewRequestAdapter {
  return new ReviewRequestAdapter({ recordReviewSupersession: delegate });
}

function record(adapter: ReviewRequestAdapter, request: unknown) {
  return adapter.recordSupersession(request as RecordSupersessionRequest);
}

describe('ReviewRequestAdapter.recordSupersession', () => {
  it('maps delegate unavailable outcomes and throws to unavailable', async () => {
    const delegates: readonly Delegate[] = [
      async () => ({ outcome: 'unavailable', reason: 'assessment-store-unreadable' }),
      async () => ({ outcome: 'something-else' }) as never,
      async () => undefined as never,
      async () => {
        throw new Error('store down');
      },
      () => {
        throw new Error('store down');
      },
    ];
    for (const delegate of delegates) {
      await expect(record(wired(delegate), valid)).resolves.toEqual({ outcome: 'unavailable' });
    }
  });

  it('records through the delegate with the mapped assessment id and optional time', async () => {
    const delegate = vi.fn<Delegate>(async () => RECORDED);
    await expect(record(wired(delegate), valid)).resolves.toEqual({ outcome: 'recorded' });
    await expect(record(wired(delegate), Object.assign(Object.create(null), valid, { nowIso: NOW }))).resolves.toEqual({
      outcome: 'recorded',
    });
    const sent = { receiptId: 'rr-1', candidateHeadSha: HEAD, supersedingReviewKey: 'review/second' };
    expect(delegate.mock.calls.map(([call]) => call)).toStrictEqual([
      { assessmentId: expect.stringContaining('att-1'), ...sent },
      { assessmentId: expect.stringContaining('att-1'), ...sent, nowIso: NOW },
    ]);
  });

  it('refuses invalid, hostile, unwired, and domain-rejected supersession calls', async () => {
    await expect(record(new ReviewRequestAdapter({}), valid)).resolves.toEqual({ outcome: 'refused' });
    await expect(record(wired(async () => ({ outcome: 'rejected', reason: 'no' })), valid)).resolves.toEqual({
      outcome: 'refused',
    });

    let getterRuns = 0;
    let trapRuns = 0;
    const getter = Object.defineProperty({ ...valid }, 'attemptId', {
      enumerable: true,
      get() {
        getterRuns += 1;
        throw new Error('boom');
      },
    });
    const trap = (): never => {
      trapRuns += 1;
      throw new Error('trap');
    };
    const proxy = new Proxy({ ...valid }, { get: trap, ownKeys: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap, has: trap });
    const sparse = new Array<unknown>(3);
    const oversized = { ...valid, ...Object.fromEntries(Array.from({ length: 5000 }, (_unused, i) => [`k${i}`, 'x'])) };
    const fields = ['attemptId', 'candidateHeadSha', 'receiptId', 'supersedingReviewKey'] as const;
    const invalid: readonly unknown[] = [
      null,
      undefined,
      42,
      'request',
      sparse,
      getter,
      proxy,
      oversized,
      { length: 2 ** 40, 0: valid },
      Object.assign(new (class Request {})(), valid),
      { ...valid, extra: ['x'] },
      { ...valid, extra: 'x' },
      JSON.parse(`{"__proto__":{"polluted":true},${JSON.stringify(valid).slice(1)}`),
      { ...valid, constructor: 'x' },
      { ...valid, prototype: 'x' },
      ...fields.flatMap((field) => [
        { ...valid, [field]: 7 },
        { ...valid, [field]: '  ' },
        { ...valid, [field]: sparse },
        Object.fromEntries(Object.entries(valid).filter(([key]) => key !== field)),
      ]),
      { ...valid, candidateHeadSha: 'abc123' },
      { ...valid, candidateHeadSha: HEAD.toUpperCase() },
      { ...valid, nowIso: 7 },
      { ...valid, nowIso: ' ' },
      { ...valid, nowIso: undefined },
    ];
    const delegate = vi.fn<Delegate>(async () => RECORDED);
    for (const candidate of invalid) {
      await expect(record(wired(delegate), candidate)).resolves.toEqual({ outcome: 'refused' });
    }
    expect(delegate).not.toHaveBeenCalled();
    expect(getterRuns).toBe(0);
    expect(trapRuns).toBe(0);
    expect((Object.prototype as unknown as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('maps real use-case store errors and domain rejections through the adapter', async () => {
    const receipt: ReviewReceiptRecord = {
      id: 'rr-1', assessmentId: 'asm-1', projectId: 'proj-1', attemptId: 'att-1', candidateHeadSha: HEAD,
      reviewerModel: 'seat-a/reviewer', implementerModel: 'seat-i/implementer', readOnlyVerified: true, result: 'fail',
      findings: [], evidenceRef: 'ref-rr-1', policyRevision: 'pol-1', completedAtIso: NOW,
    };
    const stored: EvidenceAssessmentRecord = {
      id: 'asm-1', projectId: 'proj-1', attemptId: 'att-1', candidateHeadSha: HEAD, policyRevision: 'pol-1',
      implementerModel: 'seat-i/implementer', requiredChecks: ['build'], state: 'pending', verificationReceipts: [],
      reviewReceipts: [receipt], findingDispositions: [], acceptanceReceiptId: null, blockers: [], revision: 3,
      updatedAtIso: NOW,
    };
    const through = (find: () => Promise<EvidenceAssessmentRecord | null>, save: () => Promise<void> = async () => undefined) => {
      const useCase = new RecordReviewSupersessionUseCase({
        repo: { findAssessmentById: find, saveAssessment: save, findAssessmentByHead: async () => null },
      });
      return record(wired((request) => useCase.recordReviewSupersession(request)), valid);
    };
    const fail = async (): Promise<never> => {
      throw new Error('store down');
    };
    await expect(through(async () => stored)).resolves.toEqual({ outcome: 'recorded' });
    await expect(through(fail)).resolves.toEqual({ outcome: 'unavailable' });
    await expect(through(async () => stored, fail)).resolves.toEqual({ outcome: 'unavailable' });
    await expect(through(async () => null)).resolves.toEqual({ outcome: 'refused' });
    await expect(through(async () => ({ ...stored, candidateHeadSha: '2'.repeat(40) }))).resolves.toEqual({
      outcome: 'refused',
    });
  });
});
