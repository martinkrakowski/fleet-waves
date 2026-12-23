/**
 * DX2 tests for the attention adapter: the delegate is called once with the fixed actor and the
 * closed body, its answer is mapped strictly from own data properties, and every failure is a
 * typed refusal that echoes nothing.
 */

import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  DOCTOR_CLEARABLE_INVARIANT_NUMBERS,
  isDoctorClearAttentionKind,
  type DoctorClearAttentionBody,
} from '../../../application/ports/out/AttentionRecordPort.out-port.js';
import { INVARIANT_IDS } from '../../../domain/invariant-checks.js';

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

  it('accepts a scheduled-job kind with a 12-digit hash and no other', async () => {
    const kindOf = async (kind: string) => {
      const { adapter } = withDelegate({ outcome: 'raised' });
      return (await adapter.recordAttention({ ...BODY, kind } as never)).outcome;
    };
    expect(await kindOf('scheduled-job-0123456789ab')).not.toBe('refused');
    for (const kind of ['scheduled-job-', 'scheduled-job-0123456789a', 'scheduled-job-0123456789AB', 'scheduled-job-0123456789ab-1']) {
      expect(await kindOf(kind)).toBe('refused');
    }
  });

  it('accepts the invariant-doctor kind of every invariant id', async () => {
    for (const id of INVARIANT_IDS) {
      const kind = `invariant-doctor-${id.toLowerCase()}`;
      const { adapter, calls } = withDelegate({ outcome: 'raised' });
      expect(await adapter.recordAttention({ ...BODY, kind } as never)).toEqual({ outcome: 'raised' });
      expect(calls).toHaveLength(1);
    }
  });

  it('refuses an invariant-doctor kind outside the id list', async () => {
    const kinds: unknown[] = [
      'invariant-doctor-inv0',
      'invariant-doctor-inv01',
      'invariant-doctor-inv98',
      'invariant-doctor-inv99',
      'xinvariant-doctor-inv1',
      'invariant-doctor-inv1x',
      'INVARIANT-DOCTOR-INV1',
      'invariant-doctor-inv1\n',
      `invariant-doctor-inv1${'x'.repeat(100_000)}`,
      undefined,
      null,
      1,
      ['invariant-doctor-inv1'],
      Object.assign([], { length: 1 }),
      { toString: () => 'invariant-doctor-inv1' },
    ];
    const { adapter, calls } = withDelegate({ outcome: 'raised' });
    for (const kind of kinds) {
      expect(await adapter.recordAttention({ ...BODY, kind } as never)).toEqual({ outcome: 'refused', reasonCode: 'invalid-input' });
    }
    expect(calls).toHaveLength(0);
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
      { ...BODY, kind: 'invariant-doctor-inv0' },
      { ...BODY, kind: 'invariant-doctor-inv98' },
      { ...BODY, kind: 'invariant-doctor-inv99' },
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

describe('DoctorAttentionAdapter clearAttention', () => {
  function clearDelegate(answer: unknown) {
    const calls: { request: unknown; via: string; actor: string }[] = [];
    const adapter = new DoctorAttentionAdapter({
      clearAttentionItem: async (request, via, actor) => {
        calls.push({ request, via, actor });
        if (typeof answer === 'function') return (answer as () => unknown)();
        return answer;
      },
    });
    return { adapter, calls };
  }

  it('clearAttention resolves the kind of every invariant id as a machine action of the invariant-doctor actor', async () => {
    for (const id of INVARIANT_IDS) {
      const kind = `invariant-doctor-${id.toLowerCase()}`;
      if (!isDoctorClearAttentionKind(kind)) throw new Error('invariant id missing from clearable kinds');
      const { adapter, calls } = clearDelegate({ outcome: 'cleared', items: [] });
      expect(await adapter.clearAttention?.({ projectId: 'fleet-v2', kind, subject: { kind: 'project', ref: 'fleet-v2' } })).toEqual({ outcome: 'cleared' });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({
        request: {
          action: 'resolve',
          projectId: 'fleet-v2',
          kind,
          subject: { kind: 'project', ref: 'fleet-v2' },
          reason: 'resolved',
        },
        via: 'machine',
        actor: DOCTOR_ATTENTION_ACTOR,
      });
    }

    for (const outcome of ['unchanged', 'not-found'] as const) {
      const { adapter } = clearDelegate({ outcome });
      expect(await adapter.clearAttention?.({ projectId: 'fleet-v2', kind: 'invariant-doctor-inv17', subject: { kind: 'project', ref: 'fleet-v2' } })).toEqual({ outcome });
    }
  });

  it('clearAttention refuses invalid kind, mismatched subject, hostile body, missing delegate, and bad delegate answers without echoing', async () => {
    const { adapter, calls } = clearDelegate({ outcome: 'cleared' });
    const getter: Record<string, unknown> = {
      projectId: 'fleet-v2',
      kind: 'invariant-doctor-inv1',
      subject: { kind: 'project', ref: 'fleet-v2' },
    };
    Object.defineProperty(getter, 'projectId', { enumerable: true, get() { throw new Error('boom'); } });
    const polluted: Record<string, unknown> = {
      projectId: 'fleet-v2',
      kind: 'invariant-doctor-inv1',
      subject: { kind: 'project', ref: 'fleet-v2' },
    };
    Object.defineProperty(polluted, 'constructor', { enumerable: true, value: 1, configurable: true });
    const badBodies: unknown[] = [
      null,
      undefined,
      1,
      true,
      'body',
      [],
      { projectId: 'fleet-v2', kind: 'invariant-doctor-inv0', subject: { kind: 'project', ref: 'fleet-v2' } },
      { projectId: 'fleet-v2', kind: 'invariant-doctor-inv98', subject: { kind: 'project', ref: 'fleet-v2' } },
      { projectId: 'fleet-v2', kind: 'invariant-doctor-inv99', subject: { kind: 'project', ref: 'fleet-v2' } },
      { projectId: 'fleet-v2', kind: 'invariant-doctor-inv1', subject: { kind: 'project', ref: 'other' } },
      { projectId: 'fleet-v2', kind: 'invariant-doctor-inv1', subject: { kind: 'run', ref: 'fleet-v2' } },
      { projectId: 'fleet-v2', kind: 'invariant-doctor-inv1', subject: { kind: 'project', ref: 'fleet-v2' }, extra: 1 },
      getter,
      new Proxy({ projectId: 'fleet-v2', kind: 'invariant-doctor-inv1', subject: { kind: 'project', ref: 'fleet-v2' } }, {}),
      polluted,
    ];
    for (const body of badBodies) {
      expect(await adapter.clearAttention?.(body as never)).toMatchObject({ outcome: 'refused' });
    }
    expect(calls).toHaveLength(0);

    expect(await new DoctorAttentionAdapter({}).clearAttention?.({ projectId: 'fleet-v2', kind: 'invariant-doctor-inv1', subject: { kind: 'project', ref: 'fleet-v2' } })).toEqual({
      outcome: 'refused',
      reasonCode: 'not-configured',
    });
    const throwing = new DoctorAttentionAdapter({ clearAttentionItem: async () => { throw new Error(`boom ${FAKE_KEY}`); } });
    expect(await throwing.clearAttention?.({ projectId: 'fleet-v2', kind: 'invariant-doctor-inv1', subject: { kind: 'project', ref: 'fleet-v2' } })).toEqual({
      outcome: 'refused',
      reasonCode: 'delegate-failed',
    });
    for (const answer of [{}, null, 'cleared', 7, [], { outcome: 'invented' }, { outcome: 'refused' }, { outcome: 'refused', code: 'bad code' }]) {
      const result = await clearDelegate(answer).adapter.clearAttention?.({ projectId: 'fleet-v2', kind: 'invariant-doctor-inv1', subject: { kind: 'project', ref: 'fleet-v2' } });
      expect(result?.outcome).toBe('refused');
      if (result?.outcome === 'refused') expect(['refused', 'invalid-response']).toContain(result.reasonCode);
    }
    const refused = await clearDelegate({ outcome: 'refused', code: 'conflict', reason: `leak ${FAKE_KEY}` }).adapter.clearAttention?.({ projectId: 'fleet-v2', kind: 'invariant-doctor-inv1', subject: { kind: 'project', ref: 'fleet-v2' } });
    expect(refused).toEqual({ outcome: 'refused', reasonCode: 'conflict' });
    expect(JSON.stringify(refused)).not.toContain(FAKE_KEY);
  });

describe('clearable kind source', () => {
  it('the clear body kind follows the invariant id list in type and in the one runtime check', async () => {
    expectTypeOf<'invariant-doctor-inv1'>().toExtend<DoctorClearAttentionBody['kind']>();
    expectTypeOf<'invariant-doctor-inv0'>().not.toExtend<DoctorClearAttentionBody['kind']>();
    expect(new Set(DOCTOR_CLEARABLE_INVARIANT_NUMBERS).size).toBe(INVARIANT_IDS.length);
    expect(DOCTOR_CLEARABLE_INVARIANT_NUMBERS).toHaveLength(INVARIANT_IDS.length);
    const table: ReadonlyArray<readonly [unknown, boolean]> = [
      ['invariant-doctor-inv0', false],
      ['invariant-doctor-inv1', true],
      ['invariant-doctor-inv17', true],
      ['invariant-doctor-inv98', false],
      ['invariant-doctor-inv19', true],
      ['invariant-doctor-inv23', true],
      ['invariant-doctor-inv01', false],
      ['scheduled-job-0123456789ab', false],
      ['landing-review-stale-0123456789ab-12', false],
      [undefined, false],
      [17, false],
    ];
    for (const [kind, expected] of table) expect(isDoctorClearAttentionKind(kind)).toBe(expected);
    const delegate = new DoctorAttentionAdapter({ clearAttentionItem: async () => ({ outcome: 'cleared' }) });
    for (const kind of ['landing-review-stale-0123456789ab-12', 'scheduled-job-0123456789ab'] as const) {
      expect(
        await delegate.clearAttention?.({
          projectId: 'fleet-v2',
          kind,
          subject: { kind: 'project', ref: 'fleet-v2' },
        } as never),
      ).toMatchObject({ outcome: 'refused' });
    }
  });
});
});
