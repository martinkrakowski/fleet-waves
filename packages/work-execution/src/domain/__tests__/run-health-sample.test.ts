/**
 * DOC1a tests for the run-health sample reader: exactly 11 wire fields, unknown is `null` (never
 * `false` or `0`), and every hostile input is a typed refusal, never a throw. Untrusted input is
 * read once through the snapshot, so a Proxy or throwing getter is `hostile` and a wrong shape is
 * `malformed`.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { LANE_RUN_STATES } from '../value-objects/LaneRunState.vo.js';
import {
  RUN_HEALTH_COMPACT_BYTES,
  RUN_HEALTH_COMPACT_LINES,
  RUN_HEALTH_PRUNE_AGE_MS,
  readRunHealthSample,
  type RunHealthSample,
} from '../run-health-sample.js';

const RUN_ID = 'run-01M9A4ANY2YAN6D37F25YS9TF3';
const isProxy = types.isProxy;

function sample(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: RUN_ID,
    atIso: '2026-12-08T10:00:00.000Z',
    state: 'running',
    step: 'dispatch',
    minutesInState: 12.5,
    lastProgressAtIso: '2026-12-08T09:55:00+01:00',
    gateJobAlive: true,
    sessionAlive: false,
    worktreeDirty: true,
    seat: 'openrouter/openai:gpt-6.luna',
    costUsd: 1.25,
    ...over,
  };
}

function without(key: string): Record<string, unknown> {
  const copy = sample();
  delete copy[key];
  return copy;
}

const MALFORMED = { ok: false, reason: 'malformed' } as const;
const HOSTILE = { ok: false, reason: 'hostile' } as const;

describe('readRunHealthSample', () => {
  it('exports the compaction and prune constants', () => {
    expect(RUN_HEALTH_COMPACT_BYTES).toBe(65_536);
    expect(RUN_HEALTH_COMPACT_LINES).toBe(200);
    expect(RUN_HEALTH_PRUNE_AGE_MS).toBe(86_400_000);
  });

  it('reads a valid 11-field sample into a fresh object equal to the input', () => {
    const input = sample();
    const read = readRunHealthSample(input, isProxy);
    expect(read).toEqual({ ok: true, sample: input });
    expect(read.ok && read.sample).not.toBe(input);
    expect(Object.keys(read.ok ? read.sample : {})).toHaveLength(11);
  });

  it('reads every nullable field as null and keeps null distinct from false and 0', () => {
    const input = sample({
      step: null, minutesInState: null, lastProgressAtIso: null, gateJobAlive: null,
      sessionAlive: null, worktreeDirty: null, seat: null, costUsd: null,
    });
    const read = readRunHealthSample(input, isProxy);
    expect(read).toEqual({ ok: true, sample: input });
    const zero = readRunHealthSample(sample({ minutesInState: 0, costUsd: 0, gateJobAlive: false }), isProxy);
    expect(zero.ok && zero.sample).toMatchObject({ minutesInState: 0, costUsd: 0, gateJobAlive: false });
  });

  it('accepts every lane run state and refuses a state outside the list', () => {
    for (const state of LANE_RUN_STATES) {
      const read = readRunHealthSample(sample({ state }), isProxy);
      expect(read.ok && (read.sample as RunHealthSample).state).toBe(state);
    }
    expect(readRunHealthSample(sample({ state: 'Running' }), isProxy)).toEqual(MALFORMED);
    expect(readRunHealthSample(sample({ state: 'unknown' }), isProxy)).toEqual(MALFORMED);
  });

  it('accepts the range edges and refuses one step beyond them', () => {
    expect(readRunHealthSample(sample({ minutesInState: 1_000_000, costUsd: 100_000 }), isProxy).ok).toBe(true);
    expect(readRunHealthSample(sample({ minutesInState: 1_000_000.5 }), isProxy)).toEqual(MALFORMED);
    expect(readRunHealthSample(sample({ costUsd: 100_000.01 }), isProxy)).toEqual(MALFORMED);
    expect(readRunHealthSample(sample({ minutesInState: -0.001 }), isProxy)).toEqual(MALFORMED);
    expect(readRunHealthSample(sample({ costUsd: -1 }), isProxy)).toEqual(MALFORMED);
  });

  it('refuses malformed inputs and out-of-range fields with reason malformed', () => {
    const cases: readonly unknown[] = [
      null,
      undefined,
      'a string',
      42,
      true,
      [],
      [sample()],
      new Date(),
      new Map(),
      Object.create({ inherited: 1 }) as unknown,
      {},
      without('runId'), without('atIso'), without('state'), without('step'), without('minutesInState'),
      without('lastProgressAtIso'), without('gateJobAlive'), without('sessionAlive'),
      without('worktreeDirty'), without('seat'), without('costUsd'),
      sample({ extra: 1 }),
      sample({ round: 0 }),
      sample({ schemaVersion: 1 }),
      sample({ rssBytes: 1 }),
      sample({ sampleMs: 1 }),
      sample({ runId: 'run-short' }),
      sample({ runId: '../foo' }),
      sample({ runId: 'a/b' }),
      sample({ atIso: '2026-12-08T10:00:00' }),
      sample({ atIso: '2026-02-30T10:00:00Z' }),
      sample({ atIso: 'yesterday' }),
      sample({ state: 'nope' }),
      sample({ step: 'Dispatch' }),
      sample({ step: '-dispatch' }),
      sample({ step: 'a'.repeat(65) }),
      sample({ step: '' }),
      sample({ lastProgressAtIso: 'not a time' }),
      sample({ seat: '' }),
      sample({ seat: 'has space' }),
      sample({ seat: 'x'.repeat(129) }),
      sample({ minutesInState: -0 }),
      sample({ costUsd: -0 }),
      sample({ minutesInState: Number.NaN }),
      sample({ costUsd: Number.POSITIVE_INFINITY }),
      sample({ minutesInState: 1_000_001 }),
      sample({ costUsd: 100_001 }),
      // false or 0 where null is the only way to say "unknown"
      sample({ step: false }),
      sample({ seat: 0 }),
      sample({ lastProgressAtIso: 0 }),
      // a number where a string is declared
      sample({ runId: 1 }), sample({ atIso: 1 }), sample({ state: 1 }), sample({ step: 1 }),
      sample({ lastProgressAtIso: 1 }), sample({ seat: 1 }),
      // a string where a number or boolean is declared
      sample({ minutesInState: '1' }), sample({ costUsd: '1' }), sample({ gateJobAlive: 'true' }),
      sample({ sessionAlive: 'false' }), sample({ worktreeDirty: 'yes' }), sample({ gateJobAlive: 0 }),
      sample({ sessionAlive: 1 }),
      // undefined and unsupported primitives inside the record
      sample({ costUsd: undefined }),
      sample({ minutesInState: BigInt(1) }),
      sample({ seat: Symbol('seat') }),
      sample({ seat: () => 'x' }),
      // prototype-polluting keys are extra keys
      JSON.parse(`{"__proto__":{"polluted":1},${JSON.stringify(sample()).slice(1)}`) as unknown,
      sample({ constructor: 'x' }),
      sample({ prototype: 'x' }),
      // array-like with a lying length is an object with the wrong keys
      { length: 11, 0: 'a' },
      { length: Number.MAX_SAFE_INTEGER },
      // too long or too deep
      sample({ seat: 'x'.repeat(2000) }),
      sample({ step: { nested: { deeper: 1 } } }),
      Array.from({ length: 2000 }, () => 1),
    ];
    for (const input of cases) {
      expect(readRunHealthSample(input, isProxy)).toEqual(MALFORMED);
    }
  });

  it('refuses a sparse array and a non-iterable where an array is declared with reason malformed', () => {
    expect(readRunHealthSample(new Array(3), isProxy)).toEqual(MALFORMED);
    expect(readRunHealthSample({ length: 3 }, isProxy)).toEqual(MALFORMED);
    expect(readRunHealthSample(7, isProxy)).toEqual(MALFORMED);
    expect(readRunHealthSample(Object.assign(Object.create(null) as object, { length: 1e9 }), isProxy)).toEqual(MALFORMED);
  });

  it('refuses Proxy, throwing getter, and hostile descriptors with reason hostile', () => {
    const throwingGetter = sample();
    Object.defineProperty(throwingGetter, 'seat', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const plainGetter = sample();
    Object.defineProperty(plainGetter, 'costUsd', { enumerable: true, get: () => 1 });
    const hidden = sample();
    Object.defineProperty(hidden, 'seat', { enumerable: false, value: 'seat-a' });
    const symbolKeyed = { ...sample(), [Symbol('x')]: 1 };
    const revoked = Proxy.revocable(sample(), {});
    revoked.revoke();
    const cases: readonly unknown[] = [
      new Proxy(sample(), {}),
      new Proxy(sample(), { ownKeys: () => { throw new Error('trap'); } }),
      revoked.proxy,
      throwingGetter,
      plainGetter,
      hidden,
      symbolKeyed,
      sample({ seat: new Proxy({}, {}) }),
    ];
    for (const input of cases) {
      expect(readRunHealthSample(input, isProxy)).toEqual(HOSTILE);
    }
  });

  it('runs no getter and no Proxy trap on hostile input', () => {
    let touched = 0;
    const getter = sample();
    Object.defineProperty(getter, 'seat', { enumerable: true, get() { touched += 1; return 'x'; } });
    const trapped = new Proxy(sample(), {
      get() { touched += 1; return undefined; },
      ownKeys() { touched += 1; return []; },
      getOwnPropertyDescriptor() { touched += 1; return undefined; },
      getPrototypeOf() { touched += 1; return null; },
    });
    expect(readRunHealthSample(getter, isProxy)).toEqual(HOSTILE);
    expect(readRunHealthSample(trapped, isProxy)).toEqual(HOSTILE);
    expect(touched).toBe(0);
  });

  it('refuses with hostile when the detector throws and never throws itself', () => {
    const throwing = () => {
      throw new Error('detector');
    };
    expect(readRunHealthSample(sample(), throwing)).toEqual(HOSTILE);
    expect(readRunHealthSample(sample(), undefined as unknown as typeof isProxy)).toEqual(HOSTILE);
  });

  it('trusts the injected detector rather than a global one', () => {
    expect(readRunHealthSample(sample(), () => true)).toEqual(HOSTILE);
    expect(readRunHealthSample(sample(), () => false).ok).toBe(true);
  });

  it('does not echo input values in a refusal', () => {
    const read = readRunHealthSample(sample({ seat: 'secret value with spaces' }), isProxy);
    expect(JSON.stringify(read)).not.toContain('secret');
  });
});
