// DOCESC: a repeated identical Lane Doctor diagnosis raises one attention item (the third sighting), and a pending
// claim row that a completed row answered is hidden from readers. The doctor stays suggest-only.
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { PENDING_CLAIM_LEASE_MS, DiagnoseInvariantFailureUseCase, presentDoctorFindings } from '../application/use-cases/DiagnoseInvariantFailureUseCase.use-case.js';
import type { DoctorAttentionBody } from '../application/ports/out/AttentionRecordPort.out-port.js';
import type { DoctorFindingRecord } from '../application/ports/out/FindingsLogPort.out-port.js';
import { FindingsLogJsonlAdapter } from '../infrastructure/adapters/FindingsLogJsonlAdapter.adapter.js';

const BASE_MS = Date.parse('2026-12-11T08:00:00.000Z');
const STEP_MS = 5 * 60_000;
const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel'];
const REPEAT_HEAD = 'Lane Doctor repeated diagnosis for INV1';

type Answer = { readonly category: string; readonly action: string } | 'down';
const A: Answer = { category: 'stalled-gate', action: 'DA-inspect-host' };
const A_OTHER_ACTION: Answer = { category: 'stalled-gate', action: 'DA-resume' };
const B: Answer = { category: 'worktree-capacity', action: 'DA-inspect-host' };

function rig(options: { readonly failAttentionCall?: number } = {}) {
  const state = { ms: BASE_MS, word: 0, next: A as Answer };
  const attention: DoctorAttentionBody[] = [];
  const notified: unknown[] = [];
  const order: string[] = [];
  const log = new FindingsLogJsonlAdapter();
  const useCase = new DiagnoseInvariantFailureUseCase({
    now: () => new Date(state.ms).toISOString(),
    isProxy: types.isProxy,
    diagnosis: {
      async diagnose() {
        if (state.next === 'down') return { outcome: 'unavailable', reasonCode: 'seat-down' };
        return {
          outcome: 'answered',
          answer: { category: state.next.category, confidence: 0.7, action: state.next.action, nextCheck: 'none', summary: 'Gating runs have no job.' },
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
  /** One pass; the evidence text changes every pass so the digest changes and no pass is debounced. */
  async function pass(answer: Answer, over: { readonly advanceMs?: number; readonly history?: readonly string[] } = {}) {
    state.ms += over.advanceMs ?? STEP_MS;
    state.next = answer;
    const word = WORDS[state.word % WORDS.length];
    state.word += 1;
    return useCase.diagnoseInvariantFailures({
      projectId: 'fleet-v2',
      results: [{ id: 'INV1', verdict: 'fail', evidence: [`gating run ${word}`], observedAt: new Date(state.ms).toISOString() }],
      deadlineIso: new Date(state.ms + STEP_MS).toISOString(),
      ...(over.history === undefined ? {} : { verdictHistoryByInvariant: { INV1: over.history } }),
    });
  }
  const rows = async () => {
    const listed = await log.listRecentFindings({ sinceIso: '2026-01-01T00:00:00.000Z' });
    if (listed.outcome !== 'listed') throw new Error('log unreadable');
    return listed.findings;
  };
  return { pass, attention, notified, order, rows, iso: (n: number) => new Date(BASE_MS + n * STEP_MS).toISOString() };
}

const repeatItems = (r: ReturnType<typeof rig>) => r.attention.filter((item) => item.summary.startsWith(REPEAT_HEAD));

describe('Lane Doctor repeated diagnosis escalation', () => {
  it('three identical diagnoses raise exactly one repeated-diagnosis attention item', async () => {
    const r = rig();
    for (let i = 0; i < 3; i += 1) await r.pass(A);
    expect(r.attention).toHaveLength(2);
    expect(r.attention[0].summary.startsWith('Lane Doctor suggestion for INV1')).toBe(true);
    expect(r.attention[1].summary.startsWith(REPEAT_HEAD)).toBe(true);
    expect(r.attention[1].kind).toBe(r.attention[0].kind);
    // The notice goes out for pass 1 only: a constant "always notify" implementation fails here.
    expect(r.notified).toHaveLength(1);
  });

  it('the repeated-diagnosis summary names the count 3 and the first-seen time', async () => {
    const r = rig();
    for (let i = 0; i < 3; i += 1) await r.pass(A);
    expect(r.attention[1].summary).toContain(`3 times since ${r.iso(1)}`);
    expect(r.attention[1].summary).not.toContain(`since ${r.iso(3)}`);
    expect(r.attention[1].summary.length).toBeLessThanOrEqual(600);
  });

  it('raises no second repeat item on the 4th identical diagnosis', async () => {
    const r = rig();
    for (let i = 0; i < 4; i += 1) await r.pass(A);
    expect(r.attention).toHaveLength(2);
    expect(repeatItems(r)).toHaveLength(1);
    expect((await r.rows()).filter((row) => row.reasonCode === null)).toHaveLength(4);
  });

  it('a changed category resets the streak', async () => {
    const r = rig();
    for (const answer of [A, A, A, B, B, B]) await r.pass(answer);
    expect(r.attention.map((item) => (item.summary.startsWith(REPEAT_HEAD) ? 'repeat' : 'normal'))).toEqual(['normal', 'repeat', 'normal', 'repeat']);
    expect(r.attention[2].summary).toContain('suggestion');
    const mixed = rig();
    for (const answer of [A, A, B, A, A]) await mixed.pass(answer);
    expect(mixed.attention).toHaveLength(3);
    expect(repeatItems(mixed)).toHaveLength(0);
  });

  it('a changed action with the same category resets the streak', async () => {
    const r = rig();
    for (const answer of [A, A, A_OTHER_ACTION, A, A]) await r.pass(answer);
    expect(r.attention).toHaveLength(3);
    expect(repeatItems(r)).toHaveLength(0);
    const same = rig();
    for (const answer of [A_OTHER_ACTION, A_OTHER_ACTION, A_OTHER_ACTION]) await same.pass(answer);
    expect(repeatItems(same)).toHaveLength(1);
  });

  it('an invariant pass resets the streak', async () => {
    const reset = rig();
    await reset.pass(A, { history: ['fail'] });
    await reset.pass(A, { history: ['fail', 'fail'] });
    await reset.pass(A, { history: ['fail', 'fail', 'ok', 'fail'] });
    expect(repeatItems(reset)).toHaveLength(0);
    // The same sequence without the pass in the history raises exactly one: the history alone decides the difference.
    const held = rig();
    await held.pass(A, { history: ['fail'] });
    await held.pass(A, { history: ['fail', 'fail'] });
    await held.pass(A, { history: ['fail', 'fail', 'fail'] });
    expect(repeatItems(held)).toHaveLength(1);
  });

  it('an escalated row between identical diagnoses resets the streak', async () => {
    const r = rig();
    for (const answer of [A, A, 'down', A] as const) await r.pass(answer);
    expect(repeatItems(r)).toHaveLength(0);
    expect(r.attention).toHaveLength(3);
    const rows = await r.rows();
    expect(rows.some((row) => row.escalated)).toBe(true);
  });

  it('rows older than the long debounce window do not count toward the streak', async () => {
    const r = rig();
    await r.pass(A);
    await r.pass(A, { advanceMs: 7 * 60 * 60_000 });
    await r.pass(A);
    expect(repeatItems(r)).toHaveLength(0);
    // Control: the same three passes inside the window do raise one.
    const near = rig();
    for (let i = 0; i < 3; i += 1) await near.pass(A);
    expect(repeatItems(near)).toHaveLength(1);
  });

  it('a repeat is appended as a completed row and the claim row is still written first', async () => {
    const r = rig();
    for (let i = 0; i < 3; i += 1) await r.pass(A);
    expect(r.order).toEqual(['claim', 'completed', 'claim', 'completed', 'claim', 'completed']);
    const rows = await r.rows();
    expect(rows.map((row) => row.reasonCode)).toEqual(['diagnosis-pending', null, 'diagnosis-pending', null, 'diagnosis-pending', null]);
  });

  it('an attention failure on the 3rd identical diagnosis is counted and not retried on the 4th', async () => {
    const r = rig({ failAttentionCall: 2 });
    await r.pass(A);
    await r.pass(A);
    const third = await r.pass(A);
    expect(third).toMatchObject({ outcome: 'completed', exitCode: 1, attentionFailures: 1 });
    expect(r.attention).toHaveLength(2);
    const fourth = await r.pass(A);
    expect(r.attention).toHaveLength(2);
    expect(fourth).toMatchObject({ outcome: 'completed', exitCode: 0, attentionFailures: 0, diagnosed: 1 });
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
