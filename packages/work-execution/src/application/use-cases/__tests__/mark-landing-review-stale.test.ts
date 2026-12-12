import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { LandAdoptionRecord } from '../../../domain/land-adoption.js';
import type { MarkLandingReviewStaleRequest } from '../../ports/in/MarkLandingReviewStalePort.in-port.js';
import type { DoctorAttentionBody, DoctorAttentionResult } from '../../ports/out/AttentionRecordPort.out-port.js';
import type { LandAdoptionReadResult, LandAdoptionUpdateResult } from '../../ports/out/LandAdoptionRepositoryPort.out-port.js';
import type { LandingReviewNoticeStepResult } from '../../ports/out/LandingReviewNoticePort.out-port.js';
import { MarkLandingReviewStaleUseCase } from '../MarkLandingReviewStaleUseCase.use-case.js';

const DIGEST = 'b'.repeat(64);
const REVIEWED = '1'.repeat(40);
const HEAD = '2'.repeat(40);
const NOW = Date.parse('2026-12-12T10:00:00.000Z');
const DEADLINE = '2026-12-12T10:10:00.000Z';

function record(overrides: Record<string, unknown> = {}): LandAdoptionRecord {
  return {
    schemaVersion: 1, repositoryDigest: DIGEST, pullRequest: 12, baseBranch: 'main', tier: 2, reviewedHeadOid: REVIEWED,
    receiptDigest: 'c'.repeat(64), receiptKind: 'luna-review', receiptModelFamily: 'family-x', reviewedPaths: ['src/a.ts'],
    ownerOk: [], adopter: 'orchestrator', adoptedAtIso: '2026-12-12T09:00:00.000Z', status: 'adopted', mode: 'live',
    ...overrides,
  } as unknown as LandAdoptionRecord;
}

function request(overrides: Record<string, unknown> = {}): MarkLandingReviewStaleRequest {
  return {
    repositoryDigest: DIGEST, pullRequest: 12, headOid: HEAD, prChangedPaths: ['src/a.ts'], projectId: 'proj-1', deadlineIso: DEADLINE,
    ...overrides,
  } as MarkLandingReviewStaleRequest;
}

interface Rig {
  readonly useCase: MarkLandingReviewStaleUseCase;
  readonly updates: Parameters<ConstructorParameters<typeof MarkLandingReviewStaleUseCase>[0]['repository']['update']>[0][];
  readonly steps: string[];
  readonly attention: DoctorAttentionBody[];
  stored: LandAdoptionRecord;
}

function rig(options: {
  readonly stored?: LandAdoptionReadResult;
  readonly update?: (rig: Rig) => LandAdoptionUpdateResult;
  readonly comment?: LandingReviewNoticeStepResult;
  readonly label?: LandingReviewNoticeStepResult;
  readonly attention?: DoctorAttentionResult;
} = {}): Rig {
  const state: Rig = {
    updates: [], steps: [], attention: [], stored: record(),
    useCase: undefined as unknown as MarkLandingReviewStaleUseCase,
  };
  (state as { useCase: MarkLandingReviewStaleUseCase }).useCase = new MarkLandingReviewStaleUseCase({
    isProxy: types.isProxy,
    nowMs: () => NOW,
    repository: {
      async read() {
        state.steps.push('read');
        return options.stored ?? { status: 'ok', record: state.stored };
      },
      async update(update) {
        state.steps.push('update');
        state.updates.push(update);
        return options.update?.(state) ?? { outcome: 'saved', record: update.next };
      },
    },
    notice: {
      async postReviewRequestedComment() { state.steps.push('comment'); return options.comment ?? { outcome: 'done' }; },
      async addNeedsReReviewLabel() { state.steps.push('label'); return options.label ?? { outcome: 'done' }; },
    },
    attention: {
      async recordAttention(body) { state.steps.push('attention'); state.attention.push(body); return options.attention ?? { outcome: 'raised' }; },
    },
  });
  return state;
}

describe('MarkLandingReviewStaleUseCase', () => {
  it('is silent for every record that is not live: no write, no notice', async () => {
    const absent = record();
    delete (absent as { mode?: unknown }).mode;
    for (const stored of [record({ mode: 'shadow' }), absent]) {
      const r = rig({ stored: { status: 'ok', record: stored } });
      expect(await r.useCase.markStale(request())).toEqual({ outcome: 'silent' });
      expect(r.steps).toEqual(['read']);
    }
  });

  it('marks a live adoption: record first with CAS values, then comment, attention and label last', async () => {
    const r = rig();
    expect(await r.useCase.markStale(request())).toEqual({ outcome: 'marked' });
    expect(r.steps).toEqual(['read', 'update', 'comment', 'attention', 'label']);
    expect(r.updates[0]?.expected).toEqual({ status: 'adopted', mode: 'live', reviewedHeadOid: REVIEWED });
    expect(r.updates[0]?.next).toMatchObject({ status: 'review-stale', reReviewKind: 'luna-recheck' });
  });

  it('records fable-pass when the paths differ, or either list is empty', async () => {
    for (const paths of [['src/a.ts', 'src/b.ts'], ['src/c.ts'], []]) {
      const r = rig();
      await r.useCase.markStale(request({ prChangedPaths: paths }));
      expect(r.updates[0]?.next.reReviewKind).toBe('fable-pass');
    }
    const empty = rig({ stored: { status: 'ok', record: record({ reviewedPaths: [] }) } });
    await empty.useCase.markStale(request({ prChangedPaths: [] }));
    expect(empty.updates[0]?.next.reReviewKind).toBe('fable-pass');
  });

  it('keeps the kind, the paths and the refusal out of the attention item', async () => {
    const r = rig();
    await r.useCase.markStale(request({ prChangedPaths: ['src/z.ts'] }));
    const body = JSON.stringify(r.attention[0]).toLowerCase();
    for (const word of ['fable', 'luna', 'recheck', 'src/', 'carry', 'refus']) {
      expect(body).not.toContain(word);
    }
    expect(r.attention[0]?.kind).toBe(`landing-review-stale-${DIGEST.slice(0, 12)}-12`);
  });

  it('skips the write for an already stale record but still posts the notice, and reports already-marked when everything exists', async () => {
    const stale = record({ status: 'review-stale', reReviewKind: 'fable-pass' });
    const first = rig({ stored: { status: 'ok', record: stale } });
    expect(await first.useCase.markStale(request())).toEqual({ outcome: 'marked' });
    expect(first.steps).toEqual(['read', 'comment', 'attention', 'label']);
    const repeat = rig({ stored: { status: 'ok', record: stale }, comment: { outcome: 'already-done' }, label: { outcome: 'already-done' } });
    expect(await repeat.useCase.markStale(request())).toEqual({ outcome: 'already-marked' });
    expect(repeat.updates.length).toBe(0);
  });

  it('escalates a light kind on a stale record to fable-pass when the head moved again, and never weakens it', async () => {
    const light = record({ status: 'review-stale', reReviewKind: 'luna-recheck' });
    const up = rig({ stored: { status: 'ok', record: light } });
    expect(await up.useCase.markStale(request({ prChangedPaths: ['src/a.ts', 'src/b.ts'] }))).toEqual({ outcome: 'marked' });
    expect(up.updates[0]?.expected).toEqual({ status: 'review-stale', mode: 'live', reviewedHeadOid: REVIEWED });
    expect(up.updates[0]?.next.reReviewKind).toBe('fable-pass');
    const same = rig({ stored: { status: 'ok', record: light } });
    await same.useCase.markStale(request());
    expect(same.updates.length).toBe(0);
    const heavy = rig({ stored: { status: 'ok', record: record({ status: 'review-stale', reReviewKind: 'fable-pass' }) } });
    await heavy.useCase.markStale(request());
    expect(heavy.updates.length).toBe(0);
    const lost = rig({ stored: { status: 'ok', record: light }, update: () => ({ outcome: 'conflict' }) });
    expect(await lost.useCase.markStale(request({ prChangedPaths: ['src/z.ts'] }))).toEqual({ outcome: 'refused', reason: 'conflict' });
    expect(lost.steps).not.toContain('comment');
  });

  it('retries only what is missing after a failure between the comment and the label', async () => {
    const failing = rig({ label: { outcome: 'refused', reason: 'label-failed' } });
    expect(await failing.useCase.markStale(request())).toEqual({ outcome: 'notice-failed', step: 'label', reason: 'label-failed' });
    const retry = rig({
      stored: { status: 'ok', record: record({ status: 'review-stale', reReviewKind: 'luna-recheck' }) },
      comment: { outcome: 'already-done' },
    });
    expect(await retry.useCase.markStale(request())).toEqual({ outcome: 'marked' });
    expect(retry.updates.length).toBe(0);
  });

  it('stops at a failed comment: no label, and reports the step', async () => {
    const r = rig({ comment: { outcome: 'refused', reason: 'comment-failed' } });
    expect(await r.useCase.markStale(request())).toEqual({ outcome: 'notice-failed', step: 'comment', reason: 'comment-failed' });
    expect(r.steps).not.toContain('label');
  });

  it('reports a failed attention item and a conflict that another writer resolved', async () => {
    const att = rig({ attention: { outcome: 'refused', reasonCode: 'not-configured' } });
    expect(await att.useCase.markStale(request())).toEqual({ outcome: 'notice-failed', step: 'attention', reason: 'not-configured' });
    const raced = rig({
      update: (state) => { state.stored = record({ status: 'review-stale', reReviewKind: 'fable-pass' }); return { outcome: 'conflict' }; },
    });
    expect(await raced.useCase.markStale(request())).toEqual({ outcome: 'marked' });
    const lost = rig({ update: () => ({ outcome: 'conflict' }) });
    expect(await lost.useCase.markStale(request())).toEqual({ outcome: 'refused', reason: 'conflict' });
  });

  it('refuses without a notice when the record is missing, unreadable, hostile, unmoved, or the write is refused', async () => {
    for (const stored of [{ status: 'missing' }, { status: 'unreadable' }, { status: 'unknown-version' }] as const) {
      const r = rig({ stored });
      expect(await r.useCase.markStale(request())).toEqual({ outcome: 'refused', reason: 'record-unavailable' });
      expect(r.steps).toEqual(['read']);
    }
    const hostile = rig({ stored: { status: 'ok', record: { ...record(), extra: 1 } as unknown as LandAdoptionRecord } });
    expect(await hostile.useCase.markStale(request())).toEqual({ outcome: 'refused', reason: 'record-unavailable' });
    expect(await rig().useCase.markStale(request({ headOid: REVIEWED }))).toEqual({ outcome: 'refused', reason: 'head-not-moved' });
    const refused = rig({ update: () => ({ outcome: 'refused', reason: 'read-only' }) });
    expect(await refused.useCase.markStale(request())).toEqual({ outcome: 'refused', reason: 'write-refused' });
    expect(refused.steps).not.toContain('comment');
  });

  it('refuses an invalid or hostile request and a passed deadline before any read', async () => {
    const getter = request();
    Object.defineProperty(getter, 'headOid', { enumerable: true, get() { throw new Error('boom'); } });
    const bad = [null, 7, {}, request({ headOid: 'x' }), request({ pullRequest: 0 }), request({ repositoryDigest: 'abc' }), request({ prChangedPaths: 'a' }),
      request({ projectId: '' }), request({ deadlineIso: 'soon' }), request({ extra: 1 }), getter, new Proxy(request(), {})];
    for (const input of bad) {
      const r = rig();
      expect(await r.useCase.markStale(input as MarkLandingReviewStaleRequest)).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(r.steps.length).toBe(0);
    }
    const late = rig();
    expect(await late.useCase.markStale(request({ deadlineIso: '2026-12-12T10:00:00.000Z' }))).toEqual({ outcome: 'refused', reason: 'deadline-exceeded' });
    expect(late.steps.length).toBe(0);
  });
});
