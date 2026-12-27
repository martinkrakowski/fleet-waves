// The Lane Doctor opens one advisory per failing check and raises its attention item once, and a pending
// claim row that a completed row answered is hidden from readers. The doctor stays suggest-only.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { PENDING_CLAIM_LEASE_MS, DiagnoseInvariantFailureUseCase, presentDoctorFindings } from '../application/use-cases/DiagnoseInvariantFailureUseCase.use-case.js';
import type { DoctorAttentionBody } from '../application/ports/out/AttentionRecordPort.out-port.js';
import type { DoctorFindingRecord } from '../application/ports/out/FindingsLogPort.out-port.js';
import { AdvisoryStoreAdapter } from '../infrastructure/adapters/AdvisoryStoreAdapter.adapter.js';
import { FindingsLogJsonlAdapter } from '../infrastructure/adapters/FindingsLogJsonlAdapter.adapter.js';

const BASE_MS = Date.parse('2026-12-11T08:00:00.000Z');
const STEP_MS = 5 * 60_000;
const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel'];

function rig(options: { readonly failAttentionCall?: number } = {}) {
  const state = { ms: BASE_MS, word: 0 };
  const attention: DoctorAttentionBody[] = [];
  const notified: unknown[] = [];
  const order: string[] = [];
  const history: ('fail' | 'ok')[] = [];
  const log = new FindingsLogJsonlAdapter();
  const useCase = new DiagnoseInvariantFailureUseCase({
    now: () => new Date(state.ms).toISOString(),
    isProxy: types.isProxy,
    advisoryStore: new AdvisoryStoreAdapter(),
    diagnosis: {
      async diagnose() {
        order.push('diagnose');
        return {
          outcome: 'answered',
          answer: { category: 'stalled-gate', confidence: 0.7, action: 'DA-inspect-host', nextCheck: 'none', summary: 'Gating runs have no job.' },
        };
      },
    },
    attention: {
      async recordAttention(body) {
        attention.push(body);
        return options.failAttentionCall === attention.length ? { outcome: 'refused', reasonCode: 'x' } : { outcome: 'raised' };
      },
    },
    findingsLog: {
      listRecentFindings: (query) => log.listRecentFindings(query),
      async appendFinding(record: DoctorFindingRecord) {
        order.push(record.reasonCode === 'diagnosis-pending' ? 'claim' : 'completed');
        return log.appendFinding(record);
      },
    },
    notifier: {
      async notify(notification) {
        notified.push(notification);
        return { outcome: 'sent' };
      },
    },
  });
  /** One pass carrying the verdicts so far; the evidence text changes every pass but its material signature does not. */
  async function pass(verdict: 'fail' | 'ok' = 'fail') {
    state.ms += STEP_MS;
    const word = WORDS[state.word % WORDS.length];
    state.word += 1;
    history.push(verdict);
    return useCase.diagnoseInvariantFailures({
      projectId: 'fleet-v2',
      results: [{ id: 'INV1', verdict, evidence: [`gating run ${word}`], observedAt: new Date(state.ms).toISOString() }],
      deadlineIso: new Date(state.ms + STEP_MS).toISOString(),
      verdictHistoryByInvariant: { INV1: [...history] },
    });
  }
  const diagnoses = () => order.filter((step) => step === 'diagnose').length;
  return { pass, attention, notified, order, diagnoses };
}

describe('Lane Doctor advisory escalation', () => {
  it('three consecutive failures open one advisory and raise exactly one attention item', async () => {
    const r = rig();
    await r.pass();
    await r.pass();
    expect(r.attention).toHaveLength(0);
    expect(r.diagnoses()).toBe(0);
    await r.pass();
    expect(r.attention).toHaveLength(1);
    expect(r.attention[0].summary.startsWith('Lane Doctor suggestion for INV1')).toBe(true);
    expect(r.notified).toHaveLength(1);
  });

  it('a fourth failing verdict raises no second attention item', async () => {
    const r = rig();
    for (let i = 0; i < 3; i += 1) await r.pass();
    expect(await r.pass()).toMatchObject({ debounced: 1, diagnosed: 0 });
    expect(r.attention).toHaveLength(1);
    expect(r.diagnoses()).toBe(1);
    expect(r.notified).toHaveLength(1);
  });

  it('an ok verdict before the third failure resets the fail streak', async () => {
    const r = rig();
    for (const verdict of ['fail', 'fail', 'ok', 'fail', 'fail'] as const) await r.pass(verdict);
    expect(r.attention).toHaveLength(0);
    // Control: the third failure after the ok verdict does open.
    await r.pass();
    expect(r.attention).toHaveLength(1);
  });

  it('the claim row is written before the diagnosis that opens an advisory', async () => {
    const r = rig();
    for (let i = 0; i < 3; i += 1) await r.pass();
    expect(r.order).toEqual(['claim', 'diagnose', 'completed']);
  });

  it('an attention failure on opening is counted and retried without a second model call on the next failing pass', async () => {
    const r = rig({ failAttentionCall: 1 });
    await r.pass();
    await r.pass();
    expect(await r.pass()).toMatchObject({ outcome: 'completed', exitCode: 1, attentionFailures: 1 });
    expect(await r.pass()).toMatchObject({ outcome: 'completed', attentionFailures: 0 });
    expect(r.attention).toHaveLength(2);
    expect(r.attention[1].summary).toContain('diagnosis-interrupted');
    expect(r.diagnoses()).toBe(1);
  });
});

const D1 = '0123456789abcdef';
const D2 = 'fedcba9876543210';
function row(over: Partial<Record<string, unknown>>): Record<string, unknown> {
  return {
    invariantId: 'INV1',
    evidenceDigest: D1,
    recordedAtIso: '2026-12-11T08:00:00.000Z',
    category: 'stalled-gate',
    confidence: 0.7,
    action: 'DA-inspect-host',
    summary: 'x',
    escalated: false,
    reasonCode: null,
    ...over,
  };
}
const claim = (iso: string, digest = D1): Record<string, unknown> => row({ recordedAtIso: iso, evidenceDigest: digest, category: 'pending', confidence: 0, action: 'none', summary: 'Diagnosis requested.', reasonCode: 'diagnosis-pending' });
const NOW_ISO = '2026-12-11T09:00:00.000Z';

describe('presentDoctorFindings', () => {
  it('hides a claim row that a later completed row completed', () => {
    const out = presentDoctorFindings([claim('2026-12-11T08:00:00.000Z'), row({ recordedAtIso: '2026-12-11T08:00:05.000Z' })], NOW_ISO);
    expect(out).toMatchObject({ outcome: 'presented', hiddenClaims: 1 });
    if (out.outcome !== 'presented') throw new Error('unreadable');
    expect(out.items).toHaveLength(1);
    expect(out.items[0].kind).toBe('finding');
    // A claim of another digest is not answered by this completion: it stays visible (an identity filter fails).
    const other = presentDoctorFindings([claim('2026-12-11T08:00:00.000Z', D2), row({ recordedAtIso: '2026-12-11T08:00:05.000Z' })], NOW_ISO);
    expect(other).toMatchObject({ outcome: 'presented', hiddenClaims: 0 });
    if (other.outcome === 'presented') expect(other.items).toHaveLength(2);
  });

  it('pairs one claim to one completion', () => {
    const out = presentDoctorFindings(
      [claim('2026-12-11T07:00:00.000Z'), claim('2026-12-11T08:00:00.000Z'), row({ recordedAtIso: '2026-12-11T08:00:10.000Z' })],
      NOW_ISO,
    );
    if (out.outcome !== 'presented') throw new Error('unreadable');
    expect(out.hiddenClaims).toBe(1);
    expect(out.items.map((item) => item.kind)).toEqual(['finding', 'not-completed']);
    expect(out.items[1].recordedAtIso).toBe('2026-12-11T07:00:00.000Z');
  });

  it('shows an expired unanswered claim as not-completed and a young one as in-progress', () => {
    const nowMs = Date.parse(NOW_ISO);
    const expired = new Date(nowMs - PENDING_CLAIM_LEASE_MS).toISOString();
    const young = new Date(nowMs - PENDING_CLAIM_LEASE_MS + 1000).toISOString();
    const out = presentDoctorFindings([claim(expired), claim(young, D2)], NOW_ISO);
    if (out.outcome !== 'presented') throw new Error('unreadable');
    expect(out.hiddenClaims).toBe(0);
    expect(out.items.map((item) => item.kind)).toEqual(['in-progress', 'not-completed']);
  });

  it('reports unreadable for a non-array, an array hole, a non-object row, a row with no invariantId, and a bad nowIso', () => {
    const good = row({});
    // eslint-disable-next-line no-sparse-arrays
    const holey = [good, , good];
    const throwing = { get invariantId(): string { throw new Error('boom'); }, recordedAtIso: NOW_ISO };
    for (const bad of [
      presentDoctorFindings('rows', NOW_ISO),
      presentDoctorFindings(null, NOW_ISO),
      presentDoctorFindings(holey, NOW_ISO),
      presentDoctorFindings([good, 'text'], NOW_ISO),
      presentDoctorFindings([good, null], NOW_ISO),
      presentDoctorFindings([good, row({ invariantId: undefined })], NOW_ISO),
      presentDoctorFindings([good, row({ recordedAtIso: 'not a date' })], NOW_ISO),
      presentDoctorFindings([good, throwing], NOW_ISO),
      presentDoctorFindings([good], 'not a date'),
      presentDoctorFindings([good], 42),
    ]) {
      expect(bad).toEqual({ outcome: 'unreadable' });
    }
    // Control: the good row alone is presented, so "always unreadable" fails.
    expect(presentDoctorFindings([good], NOW_ISO)).toMatchObject({ outcome: 'presented', hiddenClaims: 0 });
  });
});
