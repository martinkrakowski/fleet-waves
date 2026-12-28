/**
 * DX1 tests for the suggest-only Lane Doctor pass: only failures are diagnosed, the advisory gate
 * holds back repeats, every unusable answer is an escalation with action none, and no port call is
 * made past the deadline. Every refusal is typed and nothing echoes a rejected value.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { computeMaterialSignature } from '../../../domain/advisory-condition.js';
import { INSPECT_HOST_CHECKLIST, PROBE_UNAVAILABLE_MARKER, computeEvidenceDigest } from '../../../domain/invariant-doctor.js';
import type { IsProxy } from '@fleet/shared';
import type { AdvisoryStorePort } from '../../ports/out/AdvisoryStorePort.out-port.js';
import type { DoctorAttentionBody, DoctorClearAttentionBody } from '../../ports/out/AttentionRecordPort.out-port.js';
import type { DoctorDiagnosisPortResult } from '../../ports/out/DoctorDiagnosisPort.out-port.js';
import type { DoctorFindingRecord, ListFindingsResult } from '../../ports/out/FindingsLogPort.out-port.js';
import type { DoctorNotifyResult } from '../../ports/out/DoctorNotifierPort.out-port.js';
import { INVARIANT_IDS } from '../../../domain/invariant-checks.js';
import { AdvisoryStoreAdapter } from '../../../infrastructure/adapters/AdvisoryStoreAdapter.adapter.js';
import { DiagnoseInvariantFailureUseCase } from '../DiagnoseInvariantFailureUseCase.use-case.js';

const NOW = '2026-12-02T12:00:00.000Z';
const DEADLINE = '2026-12-02T12:05:00.000Z';
const FAKE_KEY = `sk-${'a1B2c3D4'.repeat(4)}`;
const GOOD_ANSWER = { category: 'stalled-gate', confidence: 0.7, action: 'DA-resume', nextCheck: 'none', summary: 'Gating runs have no job.' };

interface Harness {
  readonly useCase: DiagnoseInvariantFailureUseCase;
  readonly calls: string[];
  readonly bundles: unknown[];
  readonly attention: DoctorAttentionBody[];
  readonly appended: DoctorFindingRecord[];
  readonly notified: unknown[];
}

interface Options {
  readonly answer?: DoctorDiagnosisPortResult | (() => Promise<DoctorDiagnosisPortResult>);
  readonly list?: ListFindingsResult | (() => Promise<ListFindingsResult>);
  readonly attentionOutcome?: 'raised' | 'refused';
  readonly appendOutcome?: 'appended' | 'refused';
  readonly notifier?: 'ok' | 'refused' | 'throws' | 'none' | 'no-method';
  readonly clock?: () => string;
  readonly identity?: { readonly model: string; readonly promptVersion: string };
  /** Dependencies replaced or removed to stand in for a miswired runtime caller. */
  readonly deps?: { readonly isProxy?: IsProxy; readonly advisoryStore?: AdvisoryStorePort };
}

function harness(options: Options = {}): Harness {
  const calls: string[] = [];
  const bundles: unknown[] = [];
  const attention: DoctorAttentionBody[] = [];
  const appended: DoctorFindingRecord[] = [];
  const notified: unknown[] = [];
  const answer = options.answer ?? { outcome: 'answered', answer: GOOD_ANSWER };
  const list = options.list ?? { outcome: 'listed', findings: [] };
  const notifierKind = options.notifier ?? 'none';
  const useCase = new DiagnoseInvariantFailureUseCase({
    now: options.clock ?? (() => NOW),
    isProxy: types.isProxy,
    advisoryStore: new AdvisoryStoreAdapter(),
    diagnosis: {
      ...(options.identity === undefined ? {} : { identity: options.identity }),
      async diagnose(bundle) {
        calls.push('diagnose');
        bundles.push(bundle);
        return typeof answer === 'function' ? answer() : answer;
      },
    },
    attention: {
      async recordAttention(body) {
        calls.push('attention');
        attention.push(body);
        return options.attentionOutcome === 'refused' ? { outcome: 'refused', reasonCode: 'x' } : { outcome: 'raised' };
      },
    },
    findingsLog: {
      async listRecentFindings() {
        calls.push('list');
        return typeof list === 'function' ? list() : list;
      },
      async appendFinding(record) {
        calls.push('append');
        appended.push(record);
        return options.appendOutcome === 'refused' ? { outcome: 'refused', reasonCode: 'x' } : { outcome: 'appended' };
      },
    },
    ...(notifierKind === 'none'
      ? {}
      : notifierKind === 'no-method'
        ? { notifier: {} }
        : {
            notifier: {
              async notify(notification: unknown) {
                calls.push('notify');
                notified.push(notification);
                if (notifierKind === 'throws') {
                  throw new Error('boom');
                }
                return notifierKind === 'refused' ? { outcome: 'refused' as const, reasonCode: 'x' } : { outcome: 'sent' as const };
              },
            },
          }),
    ...options.deps,
  });
  return { useCase, calls, bundles, attention, appended, notified };
}

function result(id: string, verdict: string, evidence: readonly string[] = ['6 runs gating'], observedAt = NOW) {
  return { id, verdict, evidence, observedAt };
}

/** Every check already failing, so one more failed verdict opens its advisory. */
const OPENING_HISTORY = Object.fromEntries(INVARIANT_IDS.map((id) => [id, ['fail', 'fail', 'fail']]));

function request(results: readonly unknown[], over: Record<string, unknown> = {}) {
  return { projectId: 'fleet-v2', results, deadlineIso: DEADLINE, verdictHistoryByInvariant: OPENING_HISTORY, ...over };
}

/** A settable clock and the request for one INV1 failure at that time. */
function movingClock() {
  const startMs = Date.parse(NOW);
  let ms = startMs;
  return {
    clock: () => new Date(ms).toISOString(),
    at: (minutes: number) => {
      ms = startMs + minutes * 60_000;
    },
    failure: (evidence = '6 runs gating') =>
      request([result('INV1', 'fail', [evidence], new Date(ms).toISOString())], { deadlineIso: new Date(ms + 300_000).toISOString() }),
  };
}

describe('DiagnoseInvariantFailureUseCase', () => {
  it('diagnoses a failed invariant, records the suggested action and raises one attention item', async () => {
    const h = harness({ notifier: 'ok' });
    const out = await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(out).toMatchObject({ outcome: 'completed', exitCode: 0, diagnosed: 1, escalated: 0, debounced: 0 });
    expect(h.calls).toEqual(['list', 'append', 'diagnose', 'attention', 'append', 'notify']);
    expect(h.appended[0]).toMatchObject({ invariantId: 'INV1', reasonCode: 'diagnosis-pending' });
    expect(h.appended[1]).toMatchObject({ invariantId: 'INV1', action: 'DA-resume', escalated: false, reasonCode: null });
    expect(h.attention[0]).toMatchObject({ kind: 'invariant-doctor-inv1', workOrderId: null, subject: { kind: 'project', ref: 'fleet-v2' } });
    expect(h.attention[0].summary).toContain('DA-resume');
    expect(h.notified[0]).toEqual({ projectId: 'fleet-v2', invariantId: 'INV1', action: 'DA-resume', escalated: false });
  });

  it('accepts a request carrying every invariant result, every one failing', async () => {
    const h = harness({ notifier: 'ok' });
    const ids = [...INVARIANT_IDS];
    const out = await h.useCase.diagnoseInvariantFailures(request(ids.map((id) => result(id, 'fail'))));
    expect(out).toMatchObject({ outcome: 'completed', diagnosed: 1, escalated: ids.length - 1 });
    expect(h.bundles.map((b) => (b as { invariantId: string }).invariantId)).toEqual(ids);
  });

  it('refuses a request carrying more results than there are invariants, with no port call', async () => {
    const h = harness({ notifier: 'ok' });
    const tooMany = [...INVARIANT_IDS, INVARIANT_IDS[0]].map((id) => result(id, 'fail'));
    expect(tooMany).toHaveLength(INVARIANT_IDS.length + 1);
    const out = await h.useCase.diagnoseInvariantFailures(request(tooMany));
    expect(out).toEqual({ outcome: 'refused', exitCode: 1, reasonCode: 'invalid-request' });
    expect(h.calls).toEqual([]);
  });

  it('sends the seat only a redacted bundle, never a secret from the evidence or the excerpts', async () => {
    const h = harness();
    await h.useCase.diagnoseInvariantFailures(
      request([result('INV2', 'fail', [`key ${FAKE_KEY}`])], { excerptsByInvariant: { INV2: ['diff --git a/x b/x'] } }),
    );
    const sent = JSON.stringify(h.bundles[0]);
    expect(sent).not.toContain(FAKE_KEY);
    expect(sent).not.toContain('diff --git');
    expect(sent).toContain('[withheld: secret-shaped');
    expect(sent).toContain('[withheld: client-content]');
  });

  it('makes no diagnosis call for ok results and counts unknown without treating it as ok', async () => {
    const h = harness();
    const out = await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'ok'), result('INV2', 'unknown'), result('INV3', 'unknown')]));
    expect(out).toMatchObject({ outcome: 'completed', exitCode: 0, diagnosed: 0, unknownCount: 2 });
    expect(h.calls).toEqual([]);
  });

  it('skips a failure recorded with the same evidence inside the window and counts it debounced', async () => {
    const h = harness();
    await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail', ['6 runs gating'])]));
    expect(h.calls).toContain('diagnose');
    h.calls.length = 0;
    const out = await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail', ['9 runs gating'])]));
    expect(out).toMatchObject({ outcome: 'completed', debounced: 1, diagnosed: 0 });
    expect(h.calls).toEqual(['list']);
  });

  it('escalates with action none on an out-of-menu action, bad confidence and a malformed answer', async () => {
    for (const bad of [
      { ...GOOD_ANSWER, action: 'DA-restart' },
      { ...GOOD_ANSWER, confidence: 7 },
      'not an object',
      null,
    ]) {
      const h = harness({ answer: { outcome: 'answered', answer: bad } });
      const out = await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
      expect(out).toMatchObject({ outcome: 'completed', exitCode: 1, diagnosed: 0, escalated: 1 });
      expect(h.appended.at(-1)).toMatchObject({ action: 'none', escalated: true });
      expect(h.attention[0].summary).toContain('suggested action none');
    }
  });

  it('escalates when the seat is unavailable, returns an empty answer, times out or throws', async () => {
    const cases: Options[] = [
      { answer: { outcome: 'unavailable', reasonCode: 'transport-failed' } },
      { answer: { outcome: 'timeout' } },
      { answer: { outcome: 'answered', answer: undefined } },
      { answer: async () => { throw new Error('boom'); } },
    ];
    for (const options of cases) {
      const h = harness(options);
      const out = await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
      expect(out).toMatchObject({ outcome: 'completed', exitCode: 1, escalated: 1, diagnosed: 0 });
      expect(h.appended.at(-1)).toMatchObject({ action: 'none', escalated: true });
    }
  });

  it('escalates a secret-bearing answer and never records its text', async () => {
    const h = harness({ answer: { outcome: 'answered', answer: { ...GOOD_ANSWER, summary: `use ${FAKE_KEY}` } } });
    await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(h.appended.at(-1)?.escalated).toBe(true);
    expect(JSON.stringify([h.appended, h.attention])).not.toContain(FAKE_KEY);
  });

  it('reports an unreadable findings log without calling the seat or treating it as empty', async () => {
    const h = harness({ list: { outcome: 'unreadable', reasonCode: 'store-unreadable' } });
    const out = await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(out).toMatchObject({ outcome: 'completed', exitCode: 1, findingsLogUnavailable: true, escalated: 1, diagnosed: 0 });
    expect(h.calls).toEqual(['list', 'attention']);
  });

  it('treats a throwing findings log as unreadable', async () => {
    const h = harness({ list: async () => { throw new Error('boom'); } });
    const out = await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(out).toMatchObject({ findingsLogUnavailable: true, diagnosed: 0 });
    expect(h.calls).not.toContain('diagnose');
  });

  it('makes no model call and no notice when the finding cannot be recorded, and says the log is unwritable', async () => {
    const h = harness({ appendOutcome: 'refused', notifier: 'ok' });
    const out = await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(out).toMatchObject({ outcome: 'completed', exitCode: 1, diagnosed: 0, escalated: 1, findingsFailures: 1 });
    expect(h.calls).toEqual(['list', 'append', 'attention']);
    expect(h.attention[0].summary).toContain('findings-log-unwritable');
  });

  it('counts a failed attention raise and a thrown notice without failing the pass', async () => {
    const refused = harness({ attentionOutcome: 'refused', notifier: 'throws' });
    expect(await refused.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]))).toMatchObject({
      outcome: 'completed',
      exitCode: 1,
      diagnosed: 1,
      attentionFailures: 1,
      notifyFailures: 0,
    });
    const thrown = harness({ notifier: 'throws' });
    expect(await thrown.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]))).toMatchObject({
      outcome: 'completed',
      exitCode: 1,
      diagnosed: 1,
      attentionFailures: 0,
      notifyFailures: 1,
    });
  });

  it('keeps one attention item per failed invariant so a second failure never replaces the first', async () => {
    const h = harness();
    await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail'), result('INV4', 'fail', ['2 parks'])]));
    const kinds = h.attention.map((body) => body.kind);
    expect(kinds).toEqual(['invariant-doctor-inv1', 'invariant-doctor-inv4']);
    expect(new Set(h.attention.map((body) => `${body.subject.ref}/${body.kind}`)).size).toBe(2);
  });

  it('succeeds with no notifier and with a notifier that has no notify method', async () => {
    for (const notifier of ['none', 'no-method'] as const) {
      const h = harness({ notifier });
      const out = await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
      expect(out).toMatchObject({ outcome: 'completed', exitCode: 0, notifyFailures: 0 });
    }
  });

  it('counts a refused notification as a notify failure only', async () => {
    const h = harness({ notifier: 'refused' });
    const out = await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(out).toMatchObject({ diagnosed: 1, notifyFailures: 1 });
  });

  it('stops before any port call when the deadline has already passed', async () => {
    const h = harness();
    const out = await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')], { deadlineIso: '2026-12-02T11:59:00.000Z' }));
    expect(out).toMatchObject({ outcome: 'budget-exhausted', exitCode: 1, diagnosed: 0 });
    expect(h.calls).toEqual([]);
  });

  it('stops before the next port call when the clock passes the deadline mid-pass', async () => {
    let late = false;
    const h = harness({
      clock: () => (late ? '2026-12-02T12:10:00.000Z' : NOW),
      answer: async () => {
        late = true;
        return { outcome: 'answered', answer: GOOD_ANSWER };
      },
    });
    const out = await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail'), result('INV2', 'fail')]));
    expect(out).toMatchObject({ outcome: 'budget-exhausted', exitCode: 1 });
    expect(h.calls).toEqual(['list', 'append', 'diagnose']);
  });

  it('refuses an invalid clock and an invalid deadline with named reasons', async () => {
    expect(await harness({ clock: () => 'noon' }).useCase.diagnoseInvariantFailures(request([]))).toEqual({
      outcome: 'refused',
      exitCode: 1,
      reasonCode: 'invalid-clock',
    });
    expect(await harness().useCase.diagnoseInvariantFailures(request([], { deadlineIso: 'later' }))).toEqual({
      outcome: 'refused',
      exitCode: 1,
      reasonCode: 'invalid-deadline',
    });
  });

  it('refuses null, undefined, wrong primitives and bad fields without throwing', async () => {
    const bad: unknown[] = [
      null,
      undefined,
      1,
      true,
      'x',
      Symbol('s'),
      5n,
      request([], { projectId: '../x' }),
      request('not-an-array' as unknown as unknown[]),
      request([result('INV1', 'maybe')]),
      request([result('INV99', 'fail')]),
      request([result('INV1', 'fail'), result('INV1', 'fail')]),
      request([result('INV1', 'fail', ['x'], 'noon')]),
      request([], { debounceMinutes: -1 }),
      request([], { debounceMinutes: 1.5 }),
      request([], { excerptsByInvariant: { INV1: 'not-a-list' } }),
      request([], { excerptsByInvariant: { INV99: [] } }),
      request([], { extra: 1 }),
      { results: [], deadlineIso: DEADLINE },
    ];
    for (const value of bad) {
      const h = harness();
      const out = await h.useCase.diagnoseInvariantFailures(value);
      expect(out).toMatchObject({ outcome: 'refused', reasonCode: 'invalid-request' });
      expect(h.calls).toEqual([]);
    }
  });

  it('refuses a throwing getter, a Proxy, a hole, an array-like, an enormous length and polluting keys', async () => {
    const getter: Record<string, unknown> = { results: [], deadlineIso: DEADLINE };
    Object.defineProperty(getter, 'projectId', { enumerable: true, get() { throw new Error('boom'); } });
    // eslint-disable-next-line no-sparse-arrays
    const sparse = request([, result('INV1', 'fail')]);
    const arrayLike = request({ length: 1, 0: result('INV1', 'fail') } as unknown as unknown[]);
    const huge = request({ length: 1e9 } as unknown as unknown[]);
    const polluted = request([]) as Record<string, unknown>;
    Object.defineProperty(polluted, '__proto__', { enumerable: true, value: {}, configurable: true });
    const polluted2 = request([]) as Record<string, unknown>;
    Object.defineProperty(polluted2, 'constructor', { enumerable: true, value: 1, configurable: true });
    for (const value of [getter, new Proxy(request([]), {}), sparse, arrayLike, huge, polluted, polluted2]) {
      const h = harness();
      expect(await h.useCase.diagnoseInvariantFailures(value)).toMatchObject({ outcome: 'refused', reasonCode: 'invalid-request' });
      expect(h.calls).toEqual([]);
    }
  });

  it('suggests only: every port call is a read, a log append, an attention raise or a notice', async () => {
    const h = harness({ notifier: 'ok' });
    await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail'), result('INV4', 'fail', ['2 parks'])]));
    expect(new Set(h.calls)).toEqual(new Set(['list', 'diagnose', 'append', 'attention', 'notify']));
  });
});

describe('DiagnoseInvariantFailureUseCase: doctor knowledge, debounce and provenance', () => {
  const finding = (over: Record<string, unknown>) => ({
    invariantId: 'INV1' as const,
    evidenceDigest: computeEvidenceDigest('INV1', ['6 runs gating']),
    recordedAtIso: '2026-12-02T11:00:00.000Z',
    category: 'c',
    confidence: 1,
    action: 'none' as const,
    summary: 's',
    escalated: false,
    reasonCode: null,
    model: null,
    promptVersion: null,
    ...over,
  });

  it('escalates an answer naming an action the failed check does not allow and records action none', async () => {
    const h = harness({ answer: { outcome: 'answered', answer: { ...GOOD_ANSWER, action: 'DA-dup-driver' } } });
    const out = await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(out).toMatchObject({ escalated: 1, diagnosed: 0 });
    expect(h.appended.at(-1)).toMatchObject({ action: 'none', escalated: true, reasonCode: 'answer-disallowed-action' });
  });

  it('includes non-none nextCheck in the attention summary and escalates an invalid nextCheck', async () => {
    const withCheck = harness({ answer: { outcome: 'answered', answer: { ...GOOD_ANSWER, nextCheck: 'check-host-load' } } });
    await withCheck.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(withCheck.attention[0].summary).toBe('Lane Doctor suggestion for INV1: DA-resume. Next check: check-host-load. Gating runs have no job.');

    const none = harness();
    await none.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(none.attention[0].summary).toBe('Lane Doctor suggestion for INV1: DA-resume. Gating runs have no job.');
    expect(none.attention[0].summary).not.toContain('Next check:');

    for (const nextCheck of ['restart-host', '', 7, null]) {
      const bad = harness({ answer: { outcome: 'answered', answer: { ...GOOD_ANSWER, nextCheck } } });
      const out = await bad.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
      expect(out).toMatchObject({ escalated: 1, diagnosed: 0 });
      expect(bad.appended.at(-1)).toMatchObject({ action: 'none', escalated: true, reasonCode: 'answer-invalid-next-check' });
      expect(bad.attention[0].summary).toContain('suggested action none');
      expect(bad.attention[0].summary).not.toContain('Next check:');
    }
    const missing: Record<string, unknown> = { ...GOOD_ANSWER };
    delete missing.nextCheck;
    const absent = harness({ answer: { outcome: 'answered', answer: missing } });
    await absent.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(absent.appended.at(-1)).toMatchObject({ action: 'none', escalated: true, reasonCode: 'answer-invalid-next-check' });
  });

  it('keeps the next check and the whole longest summary inside the 600-character attention summary', async () => {
    const h = harness({ answer: { outcome: 'answered', answer: { ...GOOD_ANSWER, nextCheck: 'check-gate-slots', summary: 'y'.repeat(280) } } });
    await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(h.attention[0].summary).toBe(`Lane Doctor suggestion for INV1: DA-resume. Next check: check-gate-slots. ${'y'.repeat(280)}`);
    expect(h.attention[0].summary.length).toBeLessThanOrEqual(600);
  });

  it('records DA-inspect-host for an INV11 failure as a suggestion and for INV4 escalates it as disallowed', async () => {
    const answer = { ...GOOD_ANSWER, action: 'DA-inspect-host', nextCheck: 'check-ssh-latency', category: 'slow-pass' };
    const inv11 = harness({ answer: { outcome: 'answered', answer } });
    const out = await inv11.useCase.diagnoseInvariantFailures(request([result('INV11', 'fail')]));
    expect(out).toMatchObject({ diagnosed: 1, escalated: 0 });
    expect(inv11.appended.at(-1)).toMatchObject({ invariantId: 'INV11', action: 'DA-inspect-host', escalated: false });
    expect(inv11.attention[0].summary).toContain('DA-inspect-host. Next check: check-ssh-latency.');

    const inv4 = harness({ answer: { outcome: 'answered', answer } });
    await inv4.useCase.diagnoseInvariantFailures(request([result('INV4', 'fail')]));
    expect(inv4.appended.at(-1)).toMatchObject({ action: 'none', escalated: true, reasonCode: 'answer-disallowed-action' });
  });

  it('an escalated finding carries no checklist', async () => {
    const inspectHost = { ...GOOD_ANSWER, action: 'DA-inspect-host', nextCheck: 'check-ssh-latency', category: 'slow-pass' };
    const cases: Options[] = [
      { answer: { outcome: 'unavailable', reasonCode: 'transport-failed' } },
      { answer: { outcome: 'timeout' } },
      { answer: { outcome: 'answered', answer: undefined } },
      { answer: async () => { throw new Error('boom'); } },
      { answer: { outcome: 'answered', answer: null } },
      { answer: { outcome: 'answered', answer: { ...inspectHost, action: null } } },
      { answer: { outcome: 'answered', answer: { ...inspectHost, summary: 'y'.repeat(281) } } },
    ];
    for (const options of cases) {
      const h = harness(options);
      const out = await h.useCase.diagnoseInvariantFailures(request([result('INV11', 'fail')]));
      expect(out).toMatchObject({ outcome: 'completed', exitCode: 1, escalated: 1, diagnosed: 0 });
      expect(h.appended.at(-1)).toMatchObject({ action: 'none', escalated: true });
      expect(h.attention[0].summary).toContain('suggested action none');
      expect(h.attention[0].summary).not.toContain(INSPECT_HOST_CHECKLIST);
    }
    const exhausted = harness();
    expect(await exhausted.useCase.diagnoseInvariantFailures(request([result('INV11', 'fail')], { deadlineIso: '2026-12-02T11:59:00.000Z' }))).toMatchObject({
      outcome: 'budget-exhausted',
      exitCode: 1,
    });
    expect(exhausted.attention).toEqual([]);
  });

  it('no other action carries the checklist', async () => {
    const valid: readonly [string, string][] = [
      ['INV1', 'DA-resume'],
      ['INV1', 'DA-orphan-label'],
      ['INV3', 'DA-gc'],
      ['INV7', 'DA-dup-driver'],
      ['INV11', 'none'],
    ];
    for (const [id, action] of valid) {
      const h = harness({ answer: { outcome: 'answered', answer: { ...GOOD_ANSWER, action } } });
      await h.useCase.diagnoseInvariantFailures(request([result(id, 'fail')]));
      expect(h.appended.at(-1)).toMatchObject({ action, escalated: false });
      expect(h.attention[0].summary).not.toContain(INSPECT_HOST_CHECKLIST);
    }
    for (const action of [null, undefined, 'DA-inspect-host ', 'DA-restart']) {
      const h = harness({ answer: { outcome: 'answered', answer: { ...GOOD_ANSWER, action } } });
      await h.useCase.diagnoseInvariantFailures(request([result('INV11', 'fail')]));
      expect(h.appended.at(-1)).toMatchObject({ action: 'none', escalated: true });
      expect(h.attention[0].summary).not.toContain(INSPECT_HOST_CHECKLIST);
    }
  });

  it('allows only none for a blind-driven failure', async () => {
    const blindEvidence = ['kind:probe-unavailable', 'sentinel-blind', 'consecutive-unknown=6'];
    const resume = harness();
    await resume.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail', blindEvidence)]));
    expect(resume.appended.at(-1)).toMatchObject({ escalated: true, reasonCode: 'answer-disallowed-action' });
    const wrongCategory = harness({ answer: { outcome: 'answered', answer: { ...GOOD_ANSWER, category: 'stalled-gate', action: 'none' } } });
    await wrongCategory.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail', blindEvidence)]));
    expect(wrongCategory.appended.at(-1)).toMatchObject({ escalated: true, reasonCode: 'answer-invalid-category' });
    const none = harness({ answer: { outcome: 'answered', answer: { ...GOOD_ANSWER, category: 'probe-unavailable', action: 'none' } } });
    await none.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail', blindEvidence)]));
    expect(none.appended.at(-1)).toMatchObject({ escalated: false, action: 'none', category: 'probe-unavailable' });
  });

  it('escalates a category outside the enum', async () => {
    const h = harness({ answer: { outcome: 'answered', answer: { ...GOOD_ANSWER, category: 'made-up' } } });
    await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(h.appended.at(-1)).toMatchObject({ escalated: true, reasonCode: 'answer-invalid-category' });
  });

  it('passes the check recent verdicts, codes only, into the bundle', async () => {
    const h = harness();
    await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')], { verdictHistoryByInvariant: { INV1: ['ok', 'fail', 'fail', 'fail'] } }));
    expect(h.bundles[0]).toMatchObject({ verdictHistory: ['ok', 'fail', 'fail', 'fail'] });
  });

  it('refuses a verdict history that is not verdict codes, is too long or names an unknown check', async () => {
    for (const bad of [{ INV1: ['ok', 'sk-x'] }, { INV1: Array(13).fill('ok') }, { INV99: ['ok'] }, 'ok', { INV1: 'ok' }]) {
      const h = harness();
      expect(await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')], { verdictHistoryByInvariant: bad }))).toMatchObject({
        outcome: 'refused',
        reasonCode: 'invalid-request',
      });
    }
  });

  it('holds an unchanged advisory until the first backoff elapses and then asks again', async () => {
    const time = movingClock();
    const h = harness({ clock: time.clock });
    await h.useCase.diagnoseInvariantFailures(time.failure());
    time.at(59);
    expect(await h.useCase.diagnoseInvariantFailures(time.failure())).toMatchObject({ debounced: 1, diagnosed: 0 });
    time.at(60);
    expect(await h.useCase.diagnoseInvariantFailures(time.failure())).toMatchObject({ debounced: 0, diagnosed: 1 });
  });

  it('honours a configured unchanged window and refuses one outside 30 minutes to 24 hours', async () => {
    let since = '';
    const probe = harnessWithSince((value) => {
      since = value;
    });
    await probe.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')], { unchangedDebounceMinutes: 120 }));
    expect(Date.parse(NOW) - Date.parse(since)).toBe(120 * 60_000);
    for (const bad of [29, 1441, 1.5, '360']) {
      expect(await harness().useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')], { unchangedDebounceMinutes: bad }))).toMatchObject({
        reasonCode: 'invalid-request',
      });
    }
  });

  it('asks again at once when the material signature of an active advisory changes', async () => {
    const h = harness();
    await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail', ['stalled=5'])]));
    expect(await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail', ['stalled=500'])]))).toMatchObject({
      debounced: 0,
      diagnosed: 1,
    });
  });

  it('steps the advisory backoff through 1h, 4h and 24h across asks on an unchanged signature', async () => {
    const time = movingClock();
    const h = harness({ clock: time.clock });
    const asked: number[] = [];
    // Failing passes less than 24h apart keep the advisory from going stale between asks.
    for (const minutes of [0, 59, 60, 299, 300, 1739, 1740]) {
      time.at(minutes);
      const before = h.bundles.length;
      await h.useCase.diagnoseInvariantFailures(time.failure());
      if (h.bundles.length > before) asked.push(minutes);
    }
    expect(asked).toEqual([0, 60, 300, 1740]);
  });

  it('looks back far enough to see the long window when listing findings', async () => {
    let since = '';
    const probe = harnessWithSince((value) => {
      since = value;
    });
    await probe.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(Date.parse(NOW) - Date.parse(since)).toBe(360 * 60_000);
  });

  it('records the seat model and prompt version on the claim and on the finding', async () => {
    const h = harness({ identity: { model: 'openrouter/openai/gpt-6-luna', promptVersion: 'doctor-prompt-v2' } });
    await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(h.appended).toHaveLength(2);
    for (const row of h.appended) {
      expect(row).toMatchObject({ model: 'openrouter/openai/gpt-6-luna', promptVersion: 'doctor-prompt-v2' });
    }
  });

  it('records null when the port does not say who it is', async () => {
    const h = harness();
    await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(h.appended.at(-1)).toMatchObject({ model: null, promptVersion: null });
  });

  it('forwards the three most recent prior summaries of this invariant, newest first, without other invariants or pending claims', async () => {
    const other = '0000000000000000';
    const row = (invariantId: 'INV1' | 'INV2', summary: string, recordedAtIso: string, reasonCode: string | null = null) =>
      finding({ invariantId, evidenceDigest: other, summary, recordedAtIso, reasonCode, action: 'DA-resume' });
    const h = harness({
      list: {
        outcome: 'listed',
        findings: [
          row('INV1', 'older', '2026-12-02T01:00:00.000Z'),
          row('INV1', 'second', '2026-12-02T03:00:00.000Z'),
          row('INV2', 'other invariant', '2026-12-02T10:00:00.000Z'),
          row('INV1', 'pending claim', '2026-12-02T10:30:00.000Z', 'diagnosis-pending'),
          row('INV1', 'newest', '2026-12-02T09:00:00.000Z'),
          row('INV1', 'third', '2026-12-02T02:00:00.000Z'),
        ],
      },
    });
    await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    expect(h.bundles[0]).toMatchObject({ priorFindings: ['newest', 'second', 'third'] });
  });

  it('redacts a prior summary whose client-content marker lies beyond the cap before capping it', async () => {
    const long = `${'a'.repeat(300)}\n\`\`\`\nclient code\n\`\`\``;
    const h = harness({
      list: { outcome: 'listed', findings: [finding({ invariantId: 'INV1', evidenceDigest: '0000000000000000', summary: long, recordedAtIso: '2026-12-02T01:00:00.000Z', action: 'DA-resume' })] },
    });
    await h.useCase.diagnoseInvariantFailures(request([result('INV1', 'fail')]));
    const prior = (h.bundles[0] as { priorFindings: readonly string[] }).priorFindings[0] as string;
    expect(prior).toBe('[withheld: client-content]');
    expect(prior).not.toContain('client code');
    expect(prior.length).toBeLessThanOrEqual(280);
  });

  it('sends no second notice for a diagnosed re-ask of an open advisory, but notifies an escalated one', async () => {
    const time = movingClock();
    let down = false;
    const h = harness({
      clock: time.clock,
      notifier: 'ok',
      answer: async () => (down ? { outcome: 'timeout' } : { outcome: 'answered', answer: GOOD_ANSWER }),
    });
    await h.useCase.diagnoseInvariantFailures(time.failure());
    expect(h.notified).toHaveLength(1);
    time.at(60);
    expect(await h.useCase.diagnoseInvariantFailures(time.failure())).toMatchObject({ diagnosed: 1 });
    expect(h.notified).toHaveLength(1);
    down = true;
    time.at(300);
    expect(await h.useCase.diagnoseInvariantFailures(time.failure())).toMatchObject({ escalated: 1 });
    expect(h.notified).toHaveLength(2);
    expect(h.notified[1]).toMatchObject({ escalated: true });
  });

  it('refuses a missing or non-function isProxy detector without inspecting the request', async () => {
    for (const isProxy of [undefined, 'no', 42, {}]) {
      const touched: string[] = [];
      const watched = new Proxy(request([result('INV1', 'fail')]), {
        get: (target, key) => (touched.push('get'), Reflect.get(target, key)),
        ownKeys: (target) => (touched.push('ownKeys'), Reflect.ownKeys(target)),
        getPrototypeOf: (target) => (touched.push('getPrototypeOf'), Reflect.getPrototypeOf(target)),
        getOwnPropertyDescriptor: (target, key) => (touched.push('descriptor'), Reflect.getOwnPropertyDescriptor(target, key)),
      });
      const h = harness({ deps: { isProxy: isProxy as unknown as IsProxy } });
      expect(await h.useCase.diagnoseInvariantFailures(watched)).toEqual({ outcome: 'refused', exitCode: 1, reasonCode: 'invalid-request' });
      expect(touched).toEqual([]);
      expect(h.calls).toEqual([]);
    }
  });

  it('fails closed with advisoryStoreUnavailable when advisoryStore is omitted at runtime', async () => {
    const real = new AdvisoryStoreAdapter();
    const unusable = [undefined, { save: real.save.bind(real) }, { load: real.load.bind(real) }];
    for (const advisoryStore of unusable) {
      const h = harness({ notifier: 'ok', deps: { advisoryStore: advisoryStore as unknown as AdvisoryStorePort } });
      const out = await h.useCase.diagnoseInvariantFailures(advisoryRequest([result('INV1', 'fail')]));
      expect(out).toMatchObject({ outcome: 'completed', exitCode: 1, advisoryStoreUnavailable: true, escalated: 1, diagnosed: 0 });
      expect(h.calls).toEqual(['attention']);
      expect(h.attention[0].summary).toContain('advisory-store-unreadable');
    }
  });

  it('three identical failures raise no repeated-diagnosis summary and stay gated by the advisory store', async () => {
    const time = movingClock();
    const rows: DoctorFindingRecord[] = [];
    const h = harness({ clock: time.clock, list: async () => ({ outcome: 'listed', findings: [...rows] }) });
    for (const minutes of [0, 60, 300]) {
      time.at(minutes);
      await h.useCase.diagnoseInvariantFailures(time.failure());
      rows.splice(0, rows.length, ...h.appended);
    }
    expect(h.bundles).toHaveLength(3);
    expect(h.attention.map((item) => item.summary.startsWith('Lane Doctor suggestion for INV1'))).toEqual([true, true, true]);
    expect(await h.useCase.diagnoseInvariantFailures(time.failure())).toMatchObject({ debounced: 1, diagnosed: 0 });
    expect(h.bundles).toHaveLength(3);
  });

  it('refuses hostile and malformed requests with invalid-request without throwing', async () => {
    const good = request([result('INV1', 'fail')]);
    const throwing = {
      ...good,
      get projectId(): string {
        throw new Error('boom');
      },
    };
    const hostile: unknown[] = [
      null,
      undefined,
      { ...good, results: 7 },
      // Index 0 is a hole.
      { ...good, results: Object.assign(new Array(2), { 1: result('INV1', 'fail') }) },
      { ...good, projectId: 7 },
      { ...good, debounceMinutes: '30' },
      throwing,
      new Proxy(good, {}),
      { ...good, results: { length: 2 ** 32, 0: result('INV1', 'fail') } },
      { ...good, ['__proto__']: {} },
      JSON.parse(`{"__proto__":{},${JSON.stringify(good).slice(1)}`),
      { ...good, constructor: 'x' },
      { ...good, prototype: 'x' },
    ];
    for (const bad of hostile) {
      const h = harness();
      expect(await h.useCase.diagnoseInvariantFailures(bad)).toEqual({ outcome: 'refused', exitCode: 1, reasonCode: 'invalid-request' });
      expect(h.calls).toEqual([]);
    }
    // Control: the same request unaltered is accepted, so "always refuse" fails.
    expect(await harness().useCase.diagnoseInvariantFailures(good)).toMatchObject({ outcome: 'completed', diagnosed: 1 });
  });
});

function harnessWithSince(onSince: (sinceIso: string) => void) {
  return new (class {
    useCase = new DiagnoseInvariantFailureUseCase({
      now: () => NOW,
      isProxy: types.isProxy,
      advisoryStore: new AdvisoryStoreAdapter(),
      diagnosis: { diagnose: async () => ({ outcome: 'answered', answer: GOOD_ANSWER }) },
      attention: { recordAttention: async () => ({ outcome: 'raised' }) },
      findingsLog: {
        listRecentFindings: async (query) => {
          onSince(query.sinceIso);
          return { outcome: 'listed', findings: [] };
        },
        appendFinding: async () => ({ outcome: 'appended' }),
      },
    });
  })();
}

interface AdvisoryHarness {
  readonly useCase: DiagnoseInvariantFailureUseCase;
  readonly calls: string[];
  readonly bundles: unknown[];
  readonly attention: DoctorAttentionBody[];
  readonly cleared: DoctorClearAttentionBody[];
  readonly appended: DoctorFindingRecord[];
  readonly notified: unknown[];
  readonly store: AdvisoryStorePort;
}

interface AdvisoryOptions {
  readonly answer?: DoctorDiagnosisPortResult | (() => Promise<DoctorDiagnosisPortResult>);
  readonly list?: ListFindingsResult | (() => Promise<ListFindingsResult>);
  readonly attentionOutcome?: 'raised' | 'refused';
  readonly clearOutcome?: 'cleared' | 'refused' | 'missing' | 'throws' | (() => 'cleared' | 'refused');
  readonly appendOutcome?: 'appended' | 'refused';
  readonly notifier?: 'ok' | 'refused' | 'throws' | 'none' | DoctorNotifyResult | (() => DoctorNotifyResult);
  readonly clock?: () => string;
  readonly store?: AdvisoryStorePort;
  /** Runs inside the attention clearance, before it answers: where a crash would fall. */
  readonly onClear?: () => void | Promise<void>;
  /** Runs inside every attention raise, before it answers. */
  readonly onAttention?: () => void | Promise<void>;
}

function advisoryHarness(options: AdvisoryOptions = {}): AdvisoryHarness {
  const calls: string[] = [];
  const bundles: unknown[] = [];
  const attention: DoctorAttentionBody[] = [];
  const cleared: DoctorClearAttentionBody[] = [];
  const appended: DoctorFindingRecord[] = [];
  const notified: unknown[] = [];
  const answer = options.answer ?? { outcome: 'answered', answer: GOOD_ANSWER };
  const list = options.list ?? { outcome: 'listed', findings: [] };
  const store = options.store ?? new AdvisoryStoreAdapter();
  const useCase = new DiagnoseInvariantFailureUseCase({
    now: options.clock ?? (() => NOW),
    isProxy: types.isProxy,
    diagnosis: {
      async diagnose(bundle) {
        calls.push('diagnose');
        bundles.push(bundle);
        return typeof answer === 'function' ? answer() : answer;
      },
    },
    attention: {
      async recordAttention(body) {
        calls.push('attention');
        attention.push(body);
        await options.onAttention?.();
        return options.attentionOutcome === 'refused' ? { outcome: 'refused', reasonCode: 'x' } : { outcome: 'raised' };
      },
      ...(options.clearOutcome === 'missing'
        ? {}
        : {
            async clearAttention(body: DoctorClearAttentionBody) {
              calls.push('clear');
              cleared.push(body);
              await options.onClear?.();
              if (options.clearOutcome === 'throws') throw new Error('boom');
              const outcome = typeof options.clearOutcome === 'function' ? options.clearOutcome() : options.clearOutcome;
              return outcome === 'refused'
                ? { outcome: 'refused' as const, reasonCode: 'x' }
                : { outcome: 'cleared' as const };
            },
          }),
    },
    findingsLog: {
      async listRecentFindings() {
        calls.push('list');
        return typeof list === 'function' ? list() : list;
      },
      async appendFinding(record) {
        calls.push('append');
        appended.push(record);
        return options.appendOutcome === 'refused' ? { outcome: 'refused', reasonCode: 'x' } : { outcome: 'appended' };
      },
    },
    advisoryStore: store,
    ...(options.notifier === undefined || options.notifier === 'none'
      ? {}
      : {
          notifier: {
            async notify(notification: unknown) {
              calls.push('notify');
              notified.push(notification);
              if (options.notifier === 'throws') throw new Error('boom');
              if (typeof options.notifier === 'function') return options.notifier();
              if (typeof options.notifier === 'object') return options.notifier;
              return options.notifier === 'refused' ? { outcome: 'refused' as const, reasonCode: 'x' } : { outcome: 'sent' as const };
            },
          },
        }),
  });
  return { useCase, calls, bundles, attention, cleared, appended, notified, store };
}

function advisoryRequest(results: readonly unknown[], over: Record<string, unknown> = {}) {
  return { projectId: 'fleet-v2', results, deadlineIso: DEADLINE, ...over };
}

describe('DiagnoseInvariantFailureUseCase advisory gating', () => {
  it('a pass that asks the model saves twice without a revision conflict', async () => {
    const store = new AdvisoryStoreAdapter();
    const h = advisoryHarness({ store, notifier: 'ok' });

    const out = await h.useCase.diagnoseInvariantFailures(
      advisoryRequest([result('INV1', 'fail', ['stalled=5'])], { verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] } }),
    );

    expect(out).toMatchObject({ outcome: 'completed', exitCode: 0, diagnosed: 1 });
    expect(await store.load()).toMatchObject({
      outcome: 'loaded',
      revision: 2,
      records: [{ state: 'open', askCount: 1 }],
    });
  });

  it('the advisory path suggestion carries no checklist', async () => {
    const answer = {
      ...GOOD_ANSWER,
      action: 'DA-inspect-host',
      nextCheck: 'check-ssh-latency',
      category: 'slow-pass',
      summary: 'Slow pass on the lane host.',
    };
    const h = advisoryHarness({ answer: { outcome: 'answered', answer }, notifier: 'ok' });

    const out = await h.useCase.diagnoseInvariantFailures(
      advisoryRequest([result('INV11', 'fail', ['pass-ms=900'])], { verdictHistoryByInvariant: { INV11: ['fail', 'fail', 'fail'] } }),
    );

    expect(out).toMatchObject({ outcome: 'completed', exitCode: 0, diagnosed: 1 });
    expect(h.attention[0].summary).toBe(
      'Lane Doctor suggestion for INV11: DA-inspect-host. Next check: check-ssh-latency. Slow pass on the lane host.',
    );
    expect(h.attention[0].summary).not.toContain(INSPECT_HOST_CHECKLIST);
  });

  it('opens advisory only on 3 consecutive failed verdicts, writes no finding row and sends no notice before opening', async () => {
    const h = advisoryHarness({ notifier: 'ok' });

    const first = await h.useCase.diagnoseInvariantFailures(
      advisoryRequest([result('INV1', 'fail', ['stalled=5'])], { verdictHistoryByInvariant: { INV1: [] } }),
    );
    expect(first).toMatchObject({ outcome: 'completed', diagnosed: 0, debounced: 1 });
    expect(h.appended).toHaveLength(0);
    expect(h.notified).toHaveLength(0);

    const second = await h.useCase.diagnoseInvariantFailures(
      advisoryRequest([result('INV1', 'fail', ['stalled=5'])], { verdictHistoryByInvariant: { INV1: ['fail'] } }),
    );
    expect(second).toMatchObject({ outcome: 'completed', diagnosed: 0, debounced: 1 });
    expect(h.appended).toHaveLength(0);
    expect(h.notified).toHaveLength(0);

    const third = await h.useCase.diagnoseInvariantFailures(
      advisoryRequest([result('INV1', 'fail', ['stalled=5'])], { verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] } }),
    );
    expect(third).toMatchObject({ outcome: 'completed', exitCode: 0, diagnosed: 1, debounced: 0 });
    expect(h.calls).toEqual(['list', 'append', 'diagnose', 'attention', 'append', 'notify']);
    expect(h.appended).toHaveLength(2);
    expect(h.attention).toHaveLength(1);
    expect(h.notified).toEqual([{ projectId: 'fleet-v2', invariantId: 'INV1', action: 'DA-resume', escalated: false }]);
  });

  it('suppresses model call, finding row, and notice when active advisory signature and backoff gate repeat failure', async () => {
    const h = advisoryHarness({ notifier: 'ok' });
    const opening = advisoryRequest([result('INV1', 'fail', ['stalled=5'])], {
      verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] },
    });
    await h.useCase.diagnoseInvariantFailures(opening);
    h.calls.length = 0;
    const rowsAfterOpen = h.appended.length;
    const noticesAfterOpen = h.notified.length;

    const repeat = await h.useCase.diagnoseInvariantFailures(opening);

    expect(repeat).toMatchObject({ outcome: 'completed', diagnosed: 0, debounced: 1 });
    // It only reads the findings log, to see whether the saved ask was reported.
    expect(h.calls).toEqual(['list']);
    expect(h.appended).toHaveLength(rowsAfterOpen);
    expect(h.attention).toHaveLength(1);
    expect(h.notified).toHaveLength(noticesAfterOpen);
  });

  it('re-asks model on material signature change or elapsed backoff without sending a duplicate open notice unless escalated', async () => {
    let nowMs = Date.parse(NOW);
    let answerMode: 'good' | 'bad' = 'good';
    const h = advisoryHarness({
      notifier: 'ok',
      clock: () => new Date(nowMs).toISOString(),
      answer: async () => (answerMode === 'good'
        ? { outcome: 'answered', answer: GOOD_ANSWER }
        : { outcome: 'answered', answer: { ...GOOD_ANSWER, action: 'DA-restart' } }),
    });
    const atNow = (evidence: readonly string[]) => advisoryRequest([result('INV1', 'fail', evidence, new Date(nowMs).toISOString())], {
      deadlineIso: new Date(nowMs + 5 * 60_000).toISOString(),
      verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] },
    });

    expect(await h.useCase.diagnoseInvariantFailures(atNow(['stalled=5']))).toMatchObject({ diagnosed: 1 });
    expect(h.notified).toHaveLength(1);

    const first = computeMaterialSignature({ invariantId: 'INV1', evidence: ['stalled=5'] }, types.isProxy);
    const changed = computeMaterialSignature({ invariantId: 'INV1', evidence: ['stalled=1000'] }, types.isProxy);
    expect(first.ok && changed.ok && first.signature).not.toBe(changed.ok ? changed.signature : '');

    nowMs += 2 * 60 * 60_000;
    expect(await h.useCase.diagnoseInvariantFailures(atNow(['stalled=1000']))).toMatchObject({ diagnosed: 1, debounced: 0 });
    expect(h.notified).toHaveLength(1);

    nowMs += 5 * 60 * 60_000;
    expect(await h.useCase.diagnoseInvariantFailures(atNow(['stalled=1000']))).toMatchObject({ diagnosed: 1, debounced: 0 });
    expect(h.notified).toHaveLength(1);

    nowMs += 25 * 60 * 60_000;
    answerMode = 'bad';
    expect(await h.useCase.diagnoseInvariantFailures(atNow(['stalled=9999999']))).toMatchObject({
      diagnosed: 0,
      escalated: 0,
      debounced: 1,
    });
    expect(h.notified).toHaveLength(1);
    expect(await h.useCase.diagnoseInvariantFailures(atNow(['stalled=9999999']))).toMatchObject({
      diagnosed: 0,
      escalated: 0,
      debounced: 1,
    });
    expect(h.notified).toHaveLength(1);
    expect(await h.useCase.diagnoseInvariantFailures(atNow(['stalled=9999999']))).toMatchObject({ diagnosed: 0, escalated: 1 });
    expect(h.notified).toHaveLength(2);
    expect(h.notified[1]).toEqual({ projectId: 'fleet-v2', invariantId: 'INV1', action: 'none', escalated: true });
  });

  it('recovers on 3 consecutive ok verdicts, clears attention item with reason resolved, notifies once, and writes no finding row', async () => {
    const h = advisoryHarness({ notifier: 'ok' });
    await h.useCase.diagnoseInvariantFailures(
      advisoryRequest([result('INV1', 'fail', ['stalled=5'])], { verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] } }),
    );
    const rowsAfterOpen = h.appended.length;
    const okRequest = () => advisoryRequest([result('INV1', 'ok', ['stalled=0'])]);

    expect(await h.useCase.diagnoseInvariantFailures(okRequest())).toMatchObject({ recovered: 0, exitCode: 0 });
    expect(await h.useCase.diagnoseInvariantFailures(okRequest())).toMatchObject({ recovered: 0, exitCode: 0 });
    expect(h.cleared).toHaveLength(0);

    const recovered = await h.useCase.diagnoseInvariantFailures(okRequest());
    expect(recovered).toMatchObject({ outcome: 'completed', exitCode: 0, recovered: 1 });
    expect(h.cleared).toEqual([{ projectId: 'fleet-v2', kind: 'invariant-doctor-inv1', subject: { kind: 'project', ref: 'fleet-v2' } }]);
    expect(h.appended).toHaveLength(rowsAfterOpen);
    expect(h.notified).toHaveLength(2);
    expect(h.notified[1]).toEqual({ projectId: 'fleet-v2', invariantId: 'INV1', action: 'none', escalated: false });
  });

  it('retries a failed recovery clearance on a later ok pass and sends only one recovery notification after success', async () => {
    let clearAttempt = 0;
    const h = advisoryHarness({
      notifier: 'ok',
      clearOutcome: () => {
        clearAttempt += 1;
        return clearAttempt === 1 ? 'refused' : 'cleared';
      },
    });
    await h.useCase.diagnoseInvariantFailures(
      advisoryRequest([result('INV1', 'fail', ['stalled=5'])], { verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] } }),
    );
    const okRequest = () => advisoryRequest([result('INV1', 'ok', ['stalled=0'])]);

    expect(await h.useCase.diagnoseInvariantFailures(okRequest())).toMatchObject({ recovered: 0 });
    expect(await h.useCase.diagnoseInvariantFailures(okRequest())).toMatchObject({ recovered: 0 });
    const failed = await h.useCase.diagnoseInvariantFailures(okRequest());
    expect(failed).toMatchObject({ outcome: 'completed', exitCode: 1, recovered: 0, attentionFailures: 1 });
    expect(h.cleared).toHaveLength(1);
    expect(h.notified.filter((notice) => (notice as { action: string }).action === 'none')).toHaveLength(0);

    const retried = await h.useCase.diagnoseInvariantFailures(okRequest());
    expect(retried).toMatchObject({ outcome: 'completed', exitCode: 0, recovered: 1, attentionFailures: 0 });
    expect(h.cleared).toHaveLength(2);
    expect(h.notified.filter((notice) => (notice as { action: string }).action === 'none')).toHaveLength(1);
  });

  describe('a recovery is saved before its attention item is cleared', () => {
    const openRequest = () =>
      advisoryRequest([result('INV1', 'fail', ['stalled=5'])], { verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] } });
    const okRequest = (...ids: ('INV1' | 'INV2')[]) => advisoryRequest(ids.map((id) => result(id, 'ok', ['stalled=0'])));
    const statesOf = async (store: AdvisoryStorePort): Promise<string> => {
      const loaded = await store.load();
      return loaded.outcome === 'loaded' ? loaded.records.map((record) => record.state).join(',') : loaded.outcome;
    };

    it('has the recovered record in the store at the moment the attention is cleared, so a crash there never leaves an active advisory without attention', async () => {
      const store = new AdvisoryStoreAdapter();
      const seen: string[] = [];
      const h = advisoryHarness({ store, notifier: 'ok', onClear: async () => void seen.push(await statesOf(store)) });
      await h.useCase.diagnoseInvariantFailures(openRequest());
      await h.useCase.diagnoseInvariantFailures(okRequest('INV1'));
      await h.useCase.diagnoseInvariantFailures(okRequest('INV1'));
      expect(await statesOf(store)).not.toBe('recovered');
      expect(await h.useCase.diagnoseInvariantFailures(okRequest('INV1'))).toMatchObject({ recovered: 1, exitCode: 0 });
      expect(seen).toEqual(['recovered']);
      expect(await statesOf(store)).toBe('recovered');
    });

    it('keeps the recovered record when the budget ends after the recovery and before the last result', async () => {
      let late = false;
      const store = new AdvisoryStoreAdapter();
      const h = advisoryHarness({
        store,
        notifier: 'ok',
        clock: () => (late ? '2026-12-02T12:10:00.000Z' : NOW),
        onClear: () => {
          late = true;
        },
      });
      await h.useCase.diagnoseInvariantFailures(openRequest());
      await h.useCase.diagnoseInvariantFailures(okRequest('INV1'));
      await h.useCase.diagnoseInvariantFailures(okRequest('INV1'));
      const out = await h.useCase.diagnoseInvariantFailures(okRequest('INV1', 'INV2'));
      expect(out).toMatchObject({ outcome: 'budget-exhausted', exitCode: 1 });
      expect(h.cleared).toHaveLength(1);
      // The attention item is gone and the stored record agrees: not an active advisory.
      expect(await statesOf(store)).toBe('recovered');
    });

    it('clears nothing when the recovered record cannot be saved, and keeps the advisory active', async () => {
      const inner = new AdvisoryStoreAdapter();
      let refuse = false;
      const store: AdvisoryStorePort = {
        load: () => inner.load(),
        save: async (records, revision) =>
          refuse ? { outcome: 'refused', reasonCode: 'read-only' } : inner.save(records, revision),
      };
      const h = advisoryHarness({ store, notifier: 'ok' });
      await h.useCase.diagnoseInvariantFailures(openRequest());
      await h.useCase.diagnoseInvariantFailures(okRequest('INV1'));
      await h.useCase.diagnoseInvariantFailures(okRequest('INV1'));
      refuse = true;
      const out = await h.useCase.diagnoseInvariantFailures(okRequest('INV1'));
      expect(out).toMatchObject({ exitCode: 1, recovered: 0, advisoryStoreUnavailable: true });
      expect(h.cleared).toHaveLength(0);
      expect(await statesOf(inner)).not.toBe('recovered');
    });

    it('puts the record back to active when the clearance fails after the save, and saves that too', async () => {
      const store = new AdvisoryStoreAdapter();
      const h = advisoryHarness({ store, notifier: 'ok', clearOutcome: 'refused' });
      await h.useCase.diagnoseInvariantFailures(openRequest());
      await h.useCase.diagnoseInvariantFailures(okRequest('INV1'));
      await h.useCase.diagnoseInvariantFailures(okRequest('INV1'));
      const out = await h.useCase.diagnoseInvariantFailures(okRequest('INV1'));
      expect(out).toMatchObject({ exitCode: 1, recovered: 0, attentionFailures: 1 });
      expect(await statesOf(store)).not.toBe('recovered');
    });
  });

  describe('one way out of the pass: each event kind at each exit keeps record, attention and notice in agreement', () => {
    type Kind = 'opened' | 'escalated' | 'recovered';
    type Exit = 'normal' | 'budget before the next result' | 'model timeout' | 'a throw' | 'a save conflict';
    const KINDS: Kind[] = ['opened', 'escalated', 'recovered'];
    const EXITS: Exit[] = ['normal', 'budget before the next result', 'model timeout', 'a throw', 'a save conflict'];
    const LATE = new Date(Date.parse(DEADLINE) + 500).toISOString();

    const openRequest = (extra: unknown[] = []) =>
      advisoryRequest([result('INV1', 'fail', ['stalled=5']), ...extra], {
        verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] },
      });
    const okRequest = (extra: unknown[] = []) => advisoryRequest([result('INV1', 'ok', ['stalled=0']), ...extra]);
    const statesOf = async (store: AdvisoryStorePort): Promise<string> => {
      const loaded = await store.load();
      return loaded.outcome === 'loaded' ? loaded.records.map((record) => `${record.invariantId}:${record.state}`).join(',') : loaded.outcome;
    };

    async function scenario(kind: Kind, exit: Exit) {
      const inner = new AdvisoryStoreAdapter();
      let conflict = false;
      const store: AdvisoryStorePort = {
        load: () => inner.load(),
        save: async (records, revision) => (conflict ? { outcome: 'conflict' } : inner.save(records, revision)),
      };
      let late = false;
      // The clock runs late only inside the pass under test, never in the setup passes.
      let armed = kind !== 'recovered';
      const trip = () => {
        if (armed && exit === 'budget before the next result') late = true;
      };
      const timeoutAnswer = exit === 'model timeout' ? ({ outcome: 'timeout' } as const) : undefined;
      const badAnswer = { outcome: 'answered', answer: { category: 'x' } } as never;
      const h = advisoryHarness({
        store,
        notifier: exit === 'a throw' ? 'throws' : 'ok',
        clock: () => (late ? LATE : NOW),
        onAttention: trip,
        onClear: trip,
        answer: timeoutAnswer ?? (kind === 'escalated' ? badAnswer : { outcome: 'answered', answer: GOOD_ANSWER }),
      });
      const extra = exit === 'budget before the next result' ? [result('INV2', 'ok', ['stalled=0'])] : [];
      if (kind === 'recovered') {
        // Opened by an earlier pass, then two ok passes; the pass under test is the third.
        await h.useCase.diagnoseInvariantFailures(openRequest());
        await h.useCase.diagnoseInvariantFailures(okRequest());
        await h.useCase.diagnoseInvariantFailures(okRequest());
        const before = { notified: h.notified.length, attention: h.attention.length };
        if (exit === 'a save conflict') conflict = true;
        late = false;
        armed = true;
        const out = await h.useCase.diagnoseInvariantFailures(okRequest(extra));
        return { h, inner, out, before, kind };
      }
      if (exit === 'a save conflict') {
        // The pre-diagnosis save works; the closing save conflicts.
        let saves = 0;
        const realSave = store.save;
        (store as { save: AdvisoryStorePort['save'] }).save = async (records, revision) => {
          saves += 1;
          return saves >= 2 ? { outcome: 'conflict' } : realSave(records, revision);
        };
      }
      const out = await h.useCase.diagnoseInvariantFailures(openRequest(extra));
      return { h, inner, out, before: { notified: 0, attention: 0 }, kind };
    }

    const cells = KINDS.flatMap((kind) => EXITS.map((exit) => [kind, exit] as const));
    it.each(cells)('%s at exit: %s', async (kind, exit) => {
      const { h, inner, out, before } = await scenario(kind, exit);
      const notices = h.notified.length - before.notified;
      const states = await statesOf(inner);
      const noticeOwedKind = kind === 'recovered';

      if (kind === 'recovered') {
        if (exit === 'a save conflict') {
          // The recovery was not saved: nothing is cleared, no notice, the advisory is still active.
          expect(states).not.toContain('recovered');
          expect(h.cleared).toHaveLength(0);
          expect(notices).toBe(0);
          return;
        }
        expect(states).toContain('INV1:recovered');
        expect(h.cleared).toHaveLength(1);
        // The notice is sent once (in the reserve when the budget ended the loop); a throwing notifier
        // is counted and leaves an attention item that says the recovery notice is owed.
        expect(notices).toBe(1);
        if (exit === 'a throw') {
          expect(out).toMatchObject({ exitCode: 1, notifyFailures: 1 });
          expect(h.attention.length - before.attention).toBe(1);
          expect(JSON.stringify(h.attention[h.attention.length - 1])).toContain('recovery notice could not be sent');
        } else {
          expect(h.attention.length - before.attention).toBe(0);
          expect(out).toMatchObject({ recovered: 1 });
        }
        if (exit === 'budget before the next result') {
          expect(out).toMatchObject({ outcome: 'budget-exhausted' });
        }
      } else if (exit === 'a save conflict') {
        // The record was saved before the model ran and only the closing save conflicted: the notice
        // belongs to the saved record, so it goes out once, and the attention item carries the finding.
        expect(h.attention).toHaveLength(1);
        expect(notices).toBe(1);
        expect(out).toMatchObject({ advisoryStoreUnavailable: true });
      } else {
        expect(states).toContain('INV1:');
        expect(states).not.toContain('recovered');
        expect(h.attention).toHaveLength(1);
        expect(notices).toBe(1);
        const escalated = kind === 'escalated' || exit === 'model timeout';
        expect((h.notified[h.notified.length - 1] as { escalated: boolean }).escalated).toBe(escalated);
        if (exit === 'a throw') expect(out).toMatchObject({ exitCode: 1, notifyFailures: 1 });
        if (exit === 'budget before the next result') expect(out).toMatchObject({ outcome: 'budget-exhausted' });
      }
      expect(noticeOwedKind || h.attention.length >= 1).toBe(true);

      // None twice: the same pass again sends nothing more for an event that was already reported.
      if (exit === 'normal' || exit === 'budget before the next result') {
        const again = await advisoryHarnessReplay(h, kind);
        expect(again).toBe(0);
      }
    });

    describe('the recovery attention item names only closed notification failure codes', () => {
      /** Opens and recovers INV1's advisory over three passes with the notifier answering normally. */
      async function recoveryHarness(notifier: AdvisoryOptions['notifier']) {
        const h = advisoryHarness({ notifier });
        await h.useCase.diagnoseInvariantFailures(openRequest());
        await h.useCase.diagnoseInvariantFailures(okRequest());
        await h.useCase.diagnoseInvariantFailures(okRequest());
        return h;
      }

      it('shows token-file-unreadable in the recovery attention item when the notifier refuses with that code', async () => {
        let notifyAnswer: DoctorNotifyResult = { outcome: 'sent' };
        const h = await recoveryHarness(() => notifyAnswer);
        const before = h.attention.length;
        notifyAnswer = { outcome: 'refused', reasonCode: 'token-file-unreadable' };

        const out = await h.useCase.diagnoseInvariantFailures(okRequest());

        expect(out).toMatchObject({ notifyFailures: 1 });
        expect(h.attention.slice(before).map((item) => item.summary)).toEqual([
          'INV1: recovered; the recovery notice could not be sent (token-file-unreadable).',
        ]);
      });

      it('shows unknown in the recovery attention item for an unrecognized failure code', async () => {
        let notifyAnswer: DoctorNotifyResult = { outcome: 'sent' };
        const h = await recoveryHarness(() => notifyAnswer);
        const before = h.attention.length;
        notifyAnswer = { outcome: 'refused', reasonCode: 'custom-error /secret/path' };

        const out = await h.useCase.diagnoseInvariantFailures(okRequest());

        expect(out).toMatchObject({ notifyFailures: 1 });
        const summaries = h.attention.slice(before).map((item) => item.summary);
        expect(summaries).toHaveLength(1);
        expect(summaries[0]).toContain('INV1: recovered; the recovery notice could not be sent (unknown).');
        const text = JSON.stringify(summaries);
        expect(text).not.toContain('custom-error');
        expect(text).not.toContain('/secret/path');
      });

      it('shows unknown in the recovery attention item when the notifier throws', async () => {
        let throws = false;
        const h = await recoveryHarness(() => {
          if (throws) throw new Error('boom');
          return { outcome: 'sent' as const };
        });
        const before = h.attention.length;
        throws = true;

        const out = await h.useCase.diagnoseInvariantFailures(okRequest());

        expect(out).toMatchObject({ notifyFailures: 1 });
        expect(h.attention.slice(before).map((item) => item.summary)).toEqual([
          'INV1: recovered; the recovery notice could not be sent (unknown).',
        ]);
      });
    });

    it.each(KINDS)('%s: a second record that conflicts after the first event was saved does not hold back its notice', async (kind) => {
      const inner = new AdvisoryStoreAdapter();
      let conflict = false;
      const store: AdvisoryStorePort = {
        load: () => inner.load(),
        save: async (records, revision) => (conflict ? { outcome: 'conflict' } : inner.save(records, revision)),
      };
      let armed = false;
      const trip = () => {
        if (armed) conflict = true;
      };
      const badAnswer = { outcome: 'answered', answer: { category: 'x' } } as never;
      const h = advisoryHarness({
        store,
        notifier: 'ok',
        onAttention: trip,
        onClear: trip,
        answer: kind === 'escalated' ? badAnswer : { outcome: 'answered', answer: GOOD_ANSWER },
      });
      // INV2 has an open advisory of its own; the pass under test hands it one more ok verdict, which
      // changes its record and so needs a closing save.
      await h.useCase.diagnoseInvariantFailures(
        advisoryRequest([result('INV2', 'fail', ['stalled=5'])], { verdictHistoryByInvariant: { INV2: ['fail', 'fail', 'fail'] } }),
      );
      const second = result('INV2', 'ok', ['stalled=0']);
      if (kind === 'recovered') {
        await h.useCase.diagnoseInvariantFailures(openRequest());
        await h.useCase.diagnoseInvariantFailures(okRequest());
        await h.useCase.diagnoseInvariantFailures(okRequest());
      }
      const noticesBefore = h.notified.length;
      armed = true;
      const out = await h.useCase.diagnoseInvariantFailures(kind === 'recovered' ? okRequest([second]) : openRequest([second]));
      // INV1's event was saved before the conflict; its notice goes out exactly once.
      expect(h.notified.length - noticesBefore).toBe(1);
      expect((h.notified[h.notified.length - 1] as { invariantId: string }).invariantId).toBe('INV1');
      // The closing save of INV2's change conflicted and says so.
      expect(out).toMatchObject({ exitCode: 1, advisoryStoreUnavailable: true });
      const states = await statesOf(inner);
      expect(states).toContain(kind === 'recovered' ? 'INV1:recovered' : 'INV1:');
    });

    it.each(KINDS)('%s: once the store is unavailable a later failed result is not judged', async (kind) => {
      const inner = new AdvisoryStoreAdapter();
      let conflict = false;
      const store: AdvisoryStorePort = {
        load: () => inner.load(),
        // Only the first save conflicts: a later one would work, so only the pass rule keeps the second
        // result from the model.
        save: async (records, revision) => {
          if (conflict) {
            conflict = false;
            return { outcome: 'conflict' };
          }
          return inner.save(records, revision);
        },
      };
      const badAnswer = { outcome: 'answered', answer: { category: 'x' } } as never;
      const h = advisoryHarness({
        store,
        notifier: 'ok',
        answer: kind === 'escalated' ? badAnswer : { outcome: 'answered', answer: GOOD_ANSWER },
      });
      const secondFails = result('INV2', 'fail', ['stalled=5']);
      const history = { INV1: ['fail', 'fail', 'fail'], INV2: ['fail', 'fail', 'fail'] };
      if (kind === 'recovered') {
        await h.useCase.diagnoseInvariantFailures(openRequest());
        await h.useCase.diagnoseInvariantFailures(okRequest());
        await h.useCase.diagnoseInvariantFailures(okRequest());
      }
      conflict = true;
      const modelCalls = () => h.calls.filter((call) => call === 'diagnose').length;
      const before = modelCalls();
      const out = await h.useCase.diagnoseInvariantFailures(
        advisoryRequest(
          [kind === 'recovered' ? result('INV1', 'ok', ['stalled=0']) : result('INV1', 'fail', ['stalled=5']), secondFails],
          { verdictHistoryByInvariant: history },
        ),
      );
      expect(modelCalls() - before).toBe(0);
      expect(out).toMatchObject({ exitCode: 1, advisoryStoreUnavailable: true });
      expect(h.cleared).toHaveLength(0);
    });

    describe('the closing save of a dirty record, by outcome', () => {
      type Mode = 'saved' | 'conflict' | 'refused' | 'stop by deadline' | 'stop by clock' | 'throw';
      const MODES: Mode[] = ['saved', 'conflict', 'refused', 'stop by deadline', 'stop by clock', 'throw'];
      const FAR = new Date(Date.parse(DEADLINE) + 6_000).toISOString();

      /** Opens INV1, then runs one ok pass over `ids`; the closing save behaves as `mode` says. */
      async function closing(mode: Mode, ids: ('INV1' | 'INV2')[], closingReadIndex: number) {
        const inner = new AdvisoryStoreAdapter();
        let reads = 0;
        let armed = false;
        let saveCalls = 0;
        let readsAtSave = 0;
        const store: AdvisoryStorePort = {
          load: () => inner.load(),
          save: async (records, revision) => {
            if (!armed) return inner.save(records, revision);
            saveCalls += 1;
            readsAtSave = reads;
            if (mode === 'conflict') return { outcome: 'conflict' };
            if (mode === 'refused') return { outcome: 'refused', reasonCode: 'read-only' };
            if (mode === 'throw') throw new Error('boom');
            return inner.save(records, revision);
          },
        };
        const h = advisoryHarness({
          store,
          notifier: 'ok',
          clock: () => {
            reads += 1;
            if (armed && closingReadIndex > 0 && reads >= closingReadIndex) {
              return mode === 'stop by clock' ? 'not a clock' : FAR;
            }
            return NOW;
          },
        });
        await h.useCase.diagnoseInvariantFailures(openRequest());
        armed = true;
        reads = 0;
        const out = await h.useCase.diagnoseInvariantFailures(
          advisoryRequest(ids.map((id) => result(id, 'ok', ['stalled=0']))),
        );
        return { out, saveCalls, readsAtSave, inner };
      }

      it.each(MODES)('with a dirty record and the closing save: %s', async (mode) => {
        // A dry run (the closing save always works) finds the clock read that opens the closing save.
        const dry = await closing('saved', ['INV1'], 0);
        expect(dry.saveCalls).toBe(1);
        const real = await closing(mode, ['INV1'], mode.startsWith('stop') ? dry.readsAtSave : 0);
        if (mode === 'saved') {
          expect(real.out).toMatchObject({ outcome: 'completed', exitCode: 0 });
          expect(await statesOf(real.inner)).toContain('INV1:open');
          return;
        }
        if (mode === 'stop by clock') {
          expect(real.out).toEqual({ outcome: 'refused', exitCode: 1, reasonCode: 'invalid-clock' });
          return;
        }
        if (mode === 'stop by deadline') {
          expect(real.out).toMatchObject({ outcome: 'budget-exhausted', exitCode: 1, advisoryStoreUnavailable: true });
          return;
        }
        expect(real.out).toMatchObject({ outcome: 'completed', exitCode: 1, advisoryStoreUnavailable: true });
      });

      it('tries no save when nothing is dirty and answers as before', async () => {
        const dry = await closing('saved', ['INV2'], 0);
        expect(dry.saveCalls).toBe(0);
        expect(dry.out).toMatchObject({ outcome: 'completed', exitCode: 0 });
        const thrower = await closing('throw', ['INV2'], 0);
        expect(thrower.saveCalls).toBe(0);
        expect(thrower.out).toMatchObject({ outcome: 'completed', exitCode: 0 });
      });
    });

    async function advisoryHarnessReplay(h: AdvisoryHarness, kind: Kind): Promise<number> {
      const sentBefore = h.notified.length;
      await h.useCase.diagnoseInvariantFailures(kind === 'recovered' ? okRequest() : openRequest());
      return h.notified.length - sentBefore;
    }
  });

  it('fails closed when advisoryStore is unreadable or unwritable', async () => {
    const unreadable: AdvisoryStorePort = {
      async load() {
        return { outcome: 'unreadable', reasonCode: 'malformed-json' };
      },
      async save() {
        return { outcome: 'refused', reasonCode: 'malformed-json' };
      },
    };
    const blocked = advisoryHarness({ store: unreadable, notifier: 'ok' });
    const blockedResult = await blocked.useCase.diagnoseInvariantFailures(
      advisoryRequest([result('INV1', 'fail', ['stalled=5'])], { verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] } }),
    );
    expect(blockedResult).toMatchObject({ outcome: 'completed', exitCode: 1, advisoryStoreUnavailable: true, diagnosed: 0 });
    expect(blocked.calls).not.toContain('diagnose');
    expect(blocked.appended).toHaveLength(0);
    expect(blocked.attention).toHaveLength(1);
    expect(blocked.notified).toHaveLength(0);

    const unwritable: AdvisoryStorePort = {
      async load() {
        return { outcome: 'loaded', records: [], revision: 0 };
      },
      async save() {
        return { outcome: 'refused', reasonCode: 'read-only' };
      },
    };
    const failedSave = advisoryHarness({ store: unwritable, notifier: 'ok' });
    const failedSaveResult = await failedSave.useCase.diagnoseInvariantFailures(
      advisoryRequest([result('INV1', 'fail', ['stalled=5'])], { verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] } }),
    );
    expect(failedSaveResult).toMatchObject({ outcome: 'completed', exitCode: 1, advisoryStoreUnavailable: true });
    expect(failedSave.calls).not.toContain('diagnose');
  });

  it('makes no model call when the advisory ask record cannot be saved before diagnosing', async () => {
    const unwritable: AdvisoryStorePort = {
      async load() {
        return { outcome: 'loaded', records: [], revision: 4 };
      },
      async save() {
        return { outcome: 'conflict' };
      },
    };
    const h = advisoryHarness({ store: unwritable, notifier: 'ok' });

    const out = await h.useCase.diagnoseInvariantFailures(
      advisoryRequest([result('INV1', 'fail', ['stalled=5'])], { verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] } }),
    );

    expect(out).toMatchObject({ outcome: 'completed', exitCode: 1, advisoryStoreUnavailable: true, diagnosed: 0 });
    expect(h.calls).not.toContain('diagnose');
    expect(h.notified).toHaveLength(0);
  });

  it('stops the advisory pass when the pre-diagnosis advisory save conflicts', async () => {
    let saveCalls = 0;
    const store: AdvisoryStorePort = {
      async load() {
        return { outcome: 'loaded', records: [], revision: 0 };
      },
      async save() {
        saveCalls += 1;
        return saveCalls === 1 ? { outcome: 'conflict' } : { outcome: 'saved', revision: 1 };
      },
    };
    const h = advisoryHarness({ store, notifier: 'ok' });

    const out = await h.useCase.diagnoseInvariantFailures(
      advisoryRequest(
        [result('INV1', 'fail', ['stalled=5']), result('INV2', 'fail', ['margin=-1'])],
        { verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'], INV2: ['fail', 'fail', 'fail'] } },
      ),
    );

    expect(out).toMatchObject({ outcome: 'completed', exitCode: 1, advisoryStoreUnavailable: true });
    expect(h.calls).not.toContain('diagnose');
    expect(saveCalls).toBe(1);
  });

  it.each([0, 1, 2])('says nothing about the advisory store when the budget is spent before it is asked (%i readings in time)', async (inTime) => {
    let readings = 0;
    let loads = 0;
    const h = advisoryHarness({
      clock: () => (readings++ < inTime ? NOW : new Date(Date.parse(DEADLINE) + 1).toISOString()),
      store: {
        load: async () => {
          loads += 1;
          return { outcome: 'loaded', records: [], revision: 0 };
        },
        save: async () => ({ outcome: 'saved', revision: 1 }),
      },
    });

    const out = await h.useCase.diagnoseInvariantFailures(advisoryRequest([result('INV1', 'fail', ['stalled=5'])]));

    expect(out).toMatchObject({ outcome: 'budget-exhausted', exitCode: 1, advisoryStoreUnavailable: false });
    expect(h.calls).toEqual([]);
    expect(loads).toBe(inTime < 2 ? 0 : 1);
  });

  describe('an advisory that was asked about always ends with its attention item', () => {
    const LATE = new Date(Date.parse(DEADLINE) + 500).toISOString();
    const MINUTE = 60_000;

    /** Passes over one store and one findings log, five minutes apart; a kill is a truncated log. */
    function passes() {
      const store = new AdvisoryStoreAdapter();
      const log: DoctorFindingRecord[] = [];
      let atMs = Date.parse(NOW);
      return {
        log,
        async run(options: Omit<AdvisoryOptions, 'store' | 'list'> & { readonly verdict?: 'fail' | 'ok' } = {}) {
          const nowIso = new Date(atMs).toISOString();
          const h = advisoryHarness({
            notifier: 'ok',
            clock: () => nowIso,
            ...options,
            store,
            list: async () => ({ outcome: 'listed', findings: [...log] }),
          });
          const out = await h.useCase.diagnoseInvariantFailures(
            advisoryRequest([result('INV1', options.verdict ?? 'fail', ['stalled=5'], nowIso)], {
              deadlineIso: new Date(atMs + 5 * MINUTE).toISOString(),
              verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] },
            }),
          );
          if (options.appendOutcome !== 'refused') log.push(...h.appended);
          else log.push(...h.appended.filter((row) => row.reasonCode === 'diagnosis-pending'));
          atMs += 5 * MINUTE;
          return { h, out, items: h.attention.length, notices: h.notified.length, asks: h.calls.filter((call) => call === 'diagnose').length };
        },
      };
    }
    const QUIET = { items: 0, notices: 0, asks: 0 };

    it.each(['the model uses up the deadline', 'the model throws after the deadline', 'the clock is unreadable once'] as const)(
      'raises the item, closes the claim and sends one notice when %s',
      async (ending) => {
        const flow = passes();
        let clock = NOW;
        let unreadableReads = 0;
        const first = await flow.run({
          clock: () => {
            if (unreadableReads > 0) {
              unreadableReads -= 1;
              return 'not a time';
            }
            return clock;
          },
          answer: async () => {
            if (ending === 'the clock is unreadable once') unreadableReads = 1;
            else clock = LATE;
            if (ending === 'the model throws after the deadline') throw new Error('boom');
            return { outcome: 'answered', answer: GOOD_ANSWER };
          },
        });
        expect(first).toMatchObject({ items: 1, notices: 1, asks: 1 });
        expect(first.h.attention[0]).toMatchObject({ kind: 'invariant-doctor-inv1' });
        expect(flow.log).toHaveLength(2);
        expect(await flow.run()).toMatchObject(QUIET);
      },
    );

    it('keeps the diagnosis when raising the item uses up the deadline', async () => {
      const flow = passes();
      let clock = NOW;
      const first = await flow.run({ clock: () => clock, onAttention: () => { clock = LATE; } });
      expect(first.out).toMatchObject({ outcome: 'budget-exhausted', exitCode: 1, diagnosed: 1, escalated: 0 });
      expect(first.h.attention.map((item) => item.summary)).toEqual([expect.stringContaining('DA-resume')]);
      expect(first.h.notified).toEqual([{ projectId: 'fleet-v2', invariantId: 'INV1', action: 'DA-resume', escalated: false }]);
      expect(flow.log.map((row) => row.action)).toEqual(['none', 'DA-resume']);
      expect(await flow.run()).toMatchObject(QUIET);
    });

    it('raises the item before it closes the claim, so a pass killed anywhere before the row is reported by the next one', async () => {
      const flow = passes();
      const first = await flow.run();
      expect(first.h.calls.slice(first.h.calls.indexOf('diagnose'))).toEqual(['diagnose', 'attention', 'append', 'notify']);
      // What a kill before the closing row leaves behind: the saved ask and its claim row.
      flow.log.length = 1;
      expect(flow.log[0]?.reasonCode).toBe('diagnosis-pending');

      const next = await flow.run();
      expect(next).toMatchObject({ items: 1, notices: 1, asks: 0 });
      expect(next.out).toMatchObject({ outcome: 'completed', diagnosed: 0, debounced: 1, escalated: 1 });
      expect(flow.log.at(-1)?.reasonCode).toBe('diagnosis-interrupted');
      expect(await flow.run()).toMatchObject(QUIET);
    });

    it.each([
      ['the item is refused', { attentionOutcome: 'refused' }],
      ['the closing row is refused', { appendOutcome: 'refused' }],
    ] as const)('sends no notice while %s, and exactly one afterwards', async (_label, fault) => {
      const flow = passes();
      await flow.run();
      flow.log.length = 1;
      for (let held = 0; held < 3; held += 1) {
        const blocked = await flow.run(fault);
        expect(blocked).toMatchObject({ items: 1, notices: 0, asks: 0 });
        expect(blocked.out).toMatchObject({ exitCode: 1, escalated: 0 });
        expect(flow.log).toHaveLength(1);
      }
      expect(await flow.run()).toMatchObject({ items: 1, notices: 1, asks: 0 });
      expect(await flow.run()).toMatchObject(QUIET);
    });

    it('takes no claim of another time for the saved ask', async () => {
      const flow = passes();
      await flow.run();
      flow.log.push({ ...(flow.log[0] as DoctorFindingRecord), recordedAtIso: new Date(Date.parse(NOW) + MINUTE).toISOString() });
      expect(await flow.run()).toMatchObject(QUIET);
      flow.log.splice(0, 2);
      expect(await flow.run()).toMatchObject(QUIET);
    });

    it('says so when the findings log cannot be read while the ask is held back, and raises nothing', async () => {
      const store = new AdvisoryStoreAdapter();
      const opening = advisoryRequest([result('INV1', 'fail', ['stalled=5'])], {
        verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] },
      });
      await advisoryHarness({ store }).useCase.diagnoseInvariantFailures(opening);
      const h = advisoryHarness({ store, notifier: 'ok', list: { outcome: 'unreadable', reasonCode: 'x' } });
      expect(await h.useCase.diagnoseInvariantFailures(opening)).toMatchObject({ debounced: 1, findingsLogUnavailable: true });
      expect(h.attention).toHaveLength(0);
    });
  });

  it('closes the claim row and raises the item without a notice when the ask cannot be saved', async () => {
    const store: AdvisoryStorePort = {
      load: async () => ({ outcome: 'loaded', records: [], revision: 0 }),
      save: async () => ({ outcome: 'refused', reasonCode: 'read-only' }),
    };
    const h = advisoryHarness({ store, notifier: 'ok' });

    const out = await h.useCase.diagnoseInvariantFailures(
      advisoryRequest([result('INV1', 'fail', ['stalled=5'])], { verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] } }),
    );

    expect(out).toMatchObject({ outcome: 'completed', exitCode: 1, advisoryStoreUnavailable: true, escalated: 1 });
    expect(h.appended.map((row) => row.reasonCode)).toEqual(['diagnosis-pending', 'advisory-store-unwritable']);
    expect(h.calls.filter((call) => call === 'append' || call === 'attention')).toEqual(['append', 'attention', 'append']);
    expect(h.attention).toHaveLength(1);
    expect(h.notified).toHaveLength(0);
    expect(h.calls).not.toContain('diagnose');
  });

  it('leaves the claim row open when the ask cannot be saved and the item is refused', async () => {
    const store: AdvisoryStorePort = {
      load: async () => ({ outcome: 'loaded', records: [], revision: 0 }),
      save: async () => ({ outcome: 'refused', reasonCode: 'read-only' }),
    };
    const h = advisoryHarness({ store, attentionOutcome: 'refused' });

    await h.useCase.diagnoseInvariantFailures(
      advisoryRequest([result('INV1', 'fail', ['stalled=5'])], { verdictHistoryByInvariant: { INV1: ['fail', 'fail', 'fail'] } }),
    );

    expect(h.appended.map((row) => row.reasonCode)).toEqual(['diagnosis-pending']);
  });

  it('opens an advisory at once for a check that is blind, and waits for three failures otherwise', async () => {
    const unknowns = { verdictHistoryByInvariant: { INV12: ['unknown', 'unknown', 'unknown'] } };
    const blind = advisoryHarness({ notifier: 'ok' });
    await blind.useCase.diagnoseInvariantFailures(
      advisoryRequest([result('INV12', 'fail', [PROBE_UNAVAILABLE_MARKER, 'consecutiveUnknown=6'])], unknowns),
    );
    expect(blind.calls).toContain('diagnose');
    expect(blind.attention).toHaveLength(1);

    const seen = advisoryHarness({ notifier: 'ok' });
    for (const history of [['fail'], ['fail', 'fail'], ['fail', 'fail', 'fail']]) {
      expect(seen.calls).not.toContain('diagnose');
      await seen.useCase.diagnoseInvariantFailures(
        advisoryRequest([result('INV12', 'fail', ['x=1'])], { verdictHistoryByInvariant: { INV12: history } }),
      );
    }
    expect(seen.calls).toContain('diagnose');
  });
});
