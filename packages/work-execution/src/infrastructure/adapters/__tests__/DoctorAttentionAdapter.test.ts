/**
 * DX2 tests for the attention adapter: the delegate is called once with the fixed actor and the
 * closed body, its answer is mapped strictly from own data properties, and every failure is a
 * typed refusal that echoes nothing.
 */

import { describe, expect, it } from 'vitest';

import { DOCTOR_ATTENTION_ACTOR, DoctorAttentionAdapter } from '../DoctorAttentionAdapter.adapter.js';

const BODY = {
  projectId: 'fleet-v2',
  kind: 'invariant-doctor-inv1' as const,
  subject: { kind: 'project' as const, ref: 'fleet-v2' },
  workOrderId: null,
  summary: 'Lane Doctor suggestion for INV1: DA-resume. Gating runs have no job.',
};
const FAKE_KEY = `sk-${'a1B2c3D4'.repeat(4)}`;

function withDelegate(answer: unknown) {
  const calls: { body: unknown; actor: string }[] = [];
  const adapter = new DoctorAttentionAdapter({
    recordAttentionItem: async (body, actor) => {
      calls.push({ body, actor });
      if (typeof answer === 'function') {
        return (answer as () => unknown)();
      }
      return answer;
    },
  });
  return { adapter, calls };
}

describe('DoctorAttentionAdapter landing review kind', () => {
  const LANDING = { ...BODY, kind: 'landing-review-stale-0123456789ab-12' as const, summary: 'Pull request #12: a fresh review is requested.' };

  it('accepts a landing review kind that names one pull request', async () => {
    const { adapter, calls } = withDelegate({ outcome: 'raised', item: { id: 'x' }, revision: 1, previousRaisedAtIso: null });
    expect(await adapter.recordAttention(LANDING)).toEqual({ outcome: 'raised' });
    expect(calls[0].body).toEqual(LANDING);
  });

  it('refuses a landing kind without a number, with a zero or a too long one', async () => {
    for (const kind of ['landing-review-stale', 'landing-review-stale-12', 'landing-review-stale-0123456789ab-0', 'landing-review-stale-0123456789ab-1234567890', 'landing-review-stale-0123456789ab-1a', 'landing-review-stale-xyz-12']) {
      const { adapter, calls } = withDelegate({ outcome: 'raised' });
      expect(await adapter.recordAttention({ ...LANDING, kind } as never)).toEqual({ outcome: 'refused', reasonCode: 'invalid-input' });
      expect(calls).toHaveLength(0);
    }
  });
});

describe('DoctorAttentionAdapter', () => {
  it('delegates the closed body once as the invariant-doctor actor and maps each success outcome', async () => {
    for (const outcome of ['raised', 'refreshed', 'reopened']) {
      const { adapter, calls } = withDelegate({ outcome, item: { id: 'x' }, revision: 1, previousRaisedAtIso: null });
      expect(await adapter.recordAttention(BODY)).toEqual({ outcome });
      expect(calls).toHaveLength(1);
      expect(calls[0].actor).toBe(DOCTOR_ATTENTION_ACTOR);
      expect(calls[0].body).toEqual(BODY);
    }
  });

  it('maps a delegate refusal to its code and an unknown outcome to invalid-response', async () => {
    expect(await withDelegate({ outcome: 'refused', code: 'conflict', reason: 'free text' }).adapter.recordAttention(BODY)).toEqual({
      outcome: 'refused',
      reasonCode: 'conflict',
    });
    expect(await withDelegate({ outcome: 'refused', code: 'bad code with spaces' }).adapter.recordAttention(BODY)).toEqual({
      outcome: 'refused',
      reasonCode: 'refused',
    });
    for (const answer of [{ outcome: 'cleared' }, {}, null, 'raised', 7, [], { outcome: 5 }]) {
      expect(await withDelegate(answer).adapter.recordAttention(BODY)).toEqual({ outcome: 'refused', reasonCode: 'invalid-response' });
    }
  });

  it('refuses a throwing getter, an accessor and a Proxy in the delegate answer', async () => {
    const getter: Record<string, unknown> = {};
    Object.defineProperty(getter, 'outcome', { enumerable: true, get() { throw new Error('boom'); } });
    expect(await withDelegate(getter).adapter.recordAttention(BODY)).toEqual({ outcome: 'refused', reasonCode: 'invalid-response' });
    expect(await withDelegate(new Proxy({ outcome: 'raised' }, {})).adapter.recordAttention(BODY)).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-response',
    });
  });

  it('returns delegate-failed when the delegate throws and not-configured when it is missing', async () => {
    const throwing = new DoctorAttentionAdapter({ recordAttentionItem: async () => { throw new Error('boom'); } });
    expect(await throwing.recordAttention(BODY)).toEqual({ outcome: 'refused', reasonCode: 'delegate-failed' });
    expect(await new DoctorAttentionAdapter(undefined).recordAttention(BODY)).toEqual({ outcome: 'refused', reasonCode: 'not-configured' });
    expect(await new DoctorAttentionAdapter({}).recordAttention(BODY)).toEqual({ outcome: 'refused', reasonCode: 'not-configured' });
  });

  it('refuses null, undefined, wrong primitives, a wrong kind, a mismatched subject and a secret summary', async () => {
    const { adapter, calls } = withDelegate({ outcome: 'raised' });
    const bad: unknown[] = [
      null,
      undefined,
      1,
      true,
      'x',
      Symbol('s'),
      5n,
      [],
      { ...BODY, kind: 'other' },
      { ...BODY, kind: 'invariant-doctor' },
      { ...BODY, kind: 'invariant-doctor-inv10' },
      { ...BODY, workOrderId: 'wo-1' },
      { ...BODY, subject: { kind: 'project', ref: 'other' } },
      { ...BODY, subject: { kind: 'run', ref: 'fleet-v2' } },
      { ...BODY, projectId: '../x', subject: { kind: 'project', ref: '../x' } },
      { ...BODY, summary: '' },
      { ...BODY, summary: 'a\nb' },
      { ...BODY, summary: 'x'.repeat(1025) },
      { ...BODY, summary: `use ${FAKE_KEY}` },
      { ...BODY, extra: 1 },
    ];
    for (const value of bad) {
      expect(await adapter.recordAttention(value as never)).toMatchObject({ outcome: 'refused' });
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses a throwing getter, a Proxy, an array-like, an enormous length and polluting keys in the body', async () => {
    const { adapter, calls } = withDelegate({ outcome: 'raised' });
    const getter: Record<string, unknown> = { ...BODY };
    Object.defineProperty(getter, 'summary', { enumerable: true, get() { throw new Error('boom'); } });
    const polluted: Record<string, unknown> = { ...BODY };
    Object.defineProperty(polluted, 'constructor', { enumerable: true, value: 1, configurable: true });
    const huge = { ...BODY, summary: 'x'.repeat(1e6) };
    for (const value of [getter, new Proxy({ ...BODY }, {}), { length: 5, 0: 'a' }, { length: 1e9 }, polluted, huge]) {
      expect(await adapter.recordAttention(value as never)).toMatchObject({ outcome: 'refused' });
    }
    expect(calls).toHaveLength(0);
    expect(await adapter.recordAttention(getter as never)).toEqual({ outcome: 'refused', reasonCode: 'hostile-input' });
  });

  it('never echoes the body or the delegate text in a refusal', async () => {
    const out = await withDelegate({ outcome: 'refused', code: 'conflict', reason: `leak ${FAKE_KEY}` }).adapter.recordAttention(BODY);
    expect(JSON.stringify(out)).not.toContain(FAKE_KEY);
    expect(JSON.stringify(await withDelegate({}).adapter.recordAttention({ ...BODY, summary: `use ${FAKE_KEY}` }))).not.toContain(FAKE_KEY);
  });
});
