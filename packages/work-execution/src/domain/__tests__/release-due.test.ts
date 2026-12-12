// decideReleaseDue: the pure read-only "is a release due" judgement. Unknown is
// never due; hostile input is the typed result invalid-facts, never a throw.

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { decideReleaseDue } from '../release-due.js';

const INSTALLED = 'a'.repeat(40);
const ORIGIN = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);
const BUILT = '2026-12-01T00:00:00.000Z';
const NOW = '2026-12-01T01:00:00.000Z';
const HOUR = 60 * 60_000;

function ops(outcomes: Partial<Record<'install' | 'swap' | 'rollback', string>> = {}): unknown[] {
  return (['install', 'swap', 'rollback'] as const).map((action) => ({ action, outcome: outcomes[action] ?? 'none' }));
}

function facts(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    installedStatus: 'read',
    installedSha: INSTALLED,
    builtAtIso: BUILT,
    originStatus: 'read',
    originMainSha: ORIGIN,
    gateStatus: 'read',
    gateHeadSha: ORIGIN,
    gateState: 'passed',
    openOperations: ops(),
    nowIso: NOW,
    minIntervalMs: 30 * 60_000,
    ...overrides,
  };
}

function decide(input: unknown): unknown {
  return decideReleaseDue(input, types.isProxy);
}

const INVALID = { due: false, reason: 'invalid-facts' };

describe('decideReleaseDue', () => {
  it('returns due with targetSha equal to originMainSha when the shas differ, the gate passed for originMainSha, every lock outcome is none, and the interval has elapsed', () => {
    const decision = decide(facts()) as { due: boolean; reason: string; targetSha: string };
    expect(decision.due).toBe(true);
    expect(decision.reason).toBe('main-ahead-and-gate-passed');
    expect(decision.targetSha).toBe(ORIGIN);
    expect(decision.targetSha).not.toBe(INSTALLED);
  });

  it('returns not-due already-current when installedSha equals originMainSha', () => {
    const decision = decide(facts({ installedSha: ORIGIN }));
    expect(decision).toEqual({ due: false, reason: 'already-current' });
    expect(decision).not.toHaveProperty('targetSha');
  });

  it('a passed gate whose headSha is not originMainSha is not due with reason gate-unknown', () => {
    expect(decide(facts({ gateHeadSha: OTHER }))).toEqual({ due: false, reason: 'gate-unknown' });
  });

  it('a gate status of mismatched is not due with reason gate-unknown', () => {
    expect(decide(facts({ gateStatus: 'mismatched' }))).toEqual({ due: false, reason: 'gate-unknown' });
  });

  it('a pending gate for originMainSha is not due with reason gate-pending', () => {
    expect(decide(facts({ gateState: 'pending' }))).toEqual({ due: false, reason: 'gate-pending' });
  });

  it('a failed gate for originMainSha is not due with reason gate-failed', () => {
    expect(decide(facts({ gateState: 'failed' }))).toEqual({ due: false, reason: 'gate-failed' });
  });

  it('an unknown gate state for originMainSha is not due with reason gate-unknown', () => {
    expect(decide(facts({ gateState: 'unknown' }))).toEqual({ due: false, reason: 'gate-unknown' });
  });

  it('an open lock observation is not due with reason release-lock-held even when the gate passed', () => {
    expect(decide(facts({ openOperations: ops({ swap: 'open' }) }))).toEqual({ due: false, reason: 'release-lock-held' });
  });

  it('an unreadable lock observation is not due with reason release-lock-unreadable', () => {
    expect(decide(facts({ openOperations: ops({ rollback: 'unreadable' }) }))).toEqual({ due: false, reason: 'release-lock-unreadable' });
  });

  it('an unreadable lock observation wins over an open one', () => {
    expect(decide(facts({ openOperations: ops({ install: 'open', swap: 'unreadable' }) }))).toEqual({
      due: false,
      reason: 'release-lock-unreadable',
    });
  });

  it('an empty openOperations array is not due with reason invalid-facts', () => {
    expect(decide(facts({ openOperations: [] }))).toEqual(INVALID);
  });

  it('a repeated action in openOperations is not due with reason invalid-facts', () => {
    const repeated = [
      { action: 'install', outcome: 'none' },
      { action: 'install', outcome: 'none' },
      { action: 'swap', outcome: 'none' },
    ];
    expect(decide(facts({ openOperations: repeated }))).toEqual(INVALID);
  });

  it('a last release newer than the minimum interval is not due with reason within-interval', () => {
    expect(decide(facts({ minIntervalMs: 2 * HOUR }))).toEqual({ due: false, reason: 'within-interval' });
  });

  it('a last release exactly the minimum interval old is due', () => {
    expect((decide(facts({ minIntervalMs: HOUR })) as { due: boolean }).due).toBe(true);
  });

  it('a null builtAtIso is not due with reason last-release-unknown', () => {
    expect(decide(facts({ builtAtIso: null }))).toEqual({ due: false, reason: 'last-release-unknown' });
  });

  it('a nowIso earlier than builtAtIso is not due with reason last-release-unknown', () => {
    expect(decide(facts({ nowIso: '2026-11-30T00:00:00.000Z' }))).toEqual({ due: false, reason: 'last-release-unknown' });
  });

  it('installedStatus unreadable is not due with reason installed-unreadable', () => {
    expect(decide(facts({ installedStatus: 'unreadable', installedSha: null, builtAtIso: null }))).toEqual({
      due: false,
      reason: 'installed-unreadable',
    });
  });

  it('installedStatus absent is not due with reason installed-unknown', () => {
    expect(decide(facts({ installedStatus: 'absent', installedSha: null, builtAtIso: null }))).toEqual({
      due: false,
      reason: 'installed-unknown',
    });
  });

  it('originStatus absent is not due with reason origin-main-unknown', () => {
    expect(decide(facts({ originStatus: 'absent', originMainSha: null }))).toEqual({ due: false, reason: 'origin-main-unknown' });
  });

  it('originStatus unreadable is not due with reason origin-main-unreadable', () => {
    expect(decide(facts({ originStatus: 'unreadable', originMainSha: null }))).toEqual({
      due: false,
      reason: 'origin-main-unreadable',
    });
  });

  it('null facts are not due with reason invalid-facts', () => {
    expect(decide(null)).toEqual(INVALID);
  });

  it('undefined facts are not due with reason invalid-facts', () => {
    expect(decide(undefined)).toEqual(INVALID);
  });

  it('a non-array openOperations is not due with reason invalid-facts', () => {
    expect(decide(facts({ openOperations: { 0: { action: 'install', outcome: 'none' }, length: 3 } }))).toEqual(INVALID);
  });

  it('a hole in openOperations is not due with reason invalid-facts', () => {
    const sparse = ops();
    delete sparse[1];
    expect(decide(facts({ openOperations: sparse }))).toEqual(INVALID);
  });

  it('a numeric installedSha is not due with reason invalid-facts', () => {
    expect(decide(facts({ installedSha: 12345 }))).toEqual(INVALID);
  });

  it('a string minIntervalMs is not due with reason invalid-facts', () => {
    expect(decide(facts({ minIntervalMs: '1800000' }))).toEqual(INVALID);
  });

  it('a minIntervalMs above one week is not due with reason invalid-facts', () => {
    expect(decide(facts({ minIntervalMs: 10_080 * 60_000 + 1 }))).toEqual(INVALID);
  });

  it('a throwing getter on the facts object is not due with reason invalid-facts', () => {
    const hostile = facts();
    Object.defineProperty(hostile, 'gateState', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(decide(hostile)).toEqual(INVALID);
  });

  it('a Proxy wrapping a valid-looking facts record is not due with reason invalid-facts', () => {
    expect(decide(new Proxy(facts(), {}))).toEqual(INVALID);
  });

  it('an array-like openOperations with a lying length is not due with reason invalid-facts', () => {
    expect(decide(facts({ openOperations: { length: 1e12 } }))).toEqual(INVALID);
  });

  it('an own __proto__ key is not due with reason invalid-facts and does not pollute Object.prototype', () => {
    const hostile = JSON.parse(`{"__proto__":{"polluted":true},"constructor":1,"prototype":2}`) as Record<string, unknown>;
    expect(decide({ ...facts(), ...hostile })).toEqual(INVALID);
    expect(decide(hostile)).toEqual(INVALID);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('a throwing isProxy detector is not due with reason invalid-facts', () => {
    const decision = decideReleaseDue(facts(), () => {
      throw new Error('detector');
    });
    expect(decision).toEqual(INVALID);
  });

  it('an extra own key is not due with reason invalid-facts', () => {
    expect(decide(facts({ extra: 1 }))).toEqual(INVALID);
  });
});
