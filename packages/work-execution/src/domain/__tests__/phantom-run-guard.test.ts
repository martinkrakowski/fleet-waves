// PF2: the pure phantom-run decision.
import { describe, expect, it } from 'vitest';

import {
  PHANTOM_GUARD_STATES,
  decidePhantomRun,
  isPhantomGuardState,
  type PhantomRunInput,
} from '../phantom-run-guard.js';

const NOW = '2026-12-02T12:00:00.000Z';
const ago = (minutes: number): string => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();

function input(over: Partial<PhantomRunInput> = {}): PhantomRunInput {
  return {
    state: 'running',
    enteredAtIso: ago(60),
    nowIso: NOW,
    hasPlacement: true,
    existence: 'present',
    graceMinutes: 15,
    priorUnknowns: 0,
    maxUnknowns: 3,
    ...over,
  };
}

describe('decidePhantomRun', () => {
  it('guards exactly running, gating, collecting and fixing', () => {
    expect([...PHANTOM_GUARD_STATES]).toEqual(['running', 'gating', 'collecting', 'fixing']);
    for (const state of ['ready', 'parked', 'merged', 'stopped', 'watching-ci', 'dispatching', 'seat-failed', 'accepting']) {
      expect(isPhantomGuardState(state)).toBe(false);
      expect(decidePhantomRun(input({ state, existence: 'absent' }))).toBe('not-applicable');
    }
    for (const state of PHANTOM_GUARD_STATES) {
      // One absent reading is debounced; the run parks on the second consecutive one.
      expect(decidePhantomRun(input({ state, existence: 'absent' }))).toBe('absent-retry');
      expect(decidePhantomRun(input({ state, existence: 'absent', priorAbsents: 1 }))).toBe('park');
    }
  });

  it('a recorded worktree that exists is healthy, and one that is absent parks only on the debounced reading', () => {
    expect(decidePhantomRun(input({ existence: 'present' }))).toBe('healthy');
    expect(decidePhantomRun(input({ existence: 'absent' }))).toBe('absent-retry');
    expect(decidePhantomRun(input({ existence: 'absent', priorAbsents: 1 }))).toBe('park');
    expect(decidePhantomRun(input({ existence: 'absent', minAbsents: 1 }))).toBe('park');
  });

  it('an absent reading parks only on the Nth consecutive one, and a bound of ten is honoured', () => {
    expect(decidePhantomRun(input({ existence: 'absent', priorAbsents: 0 }))).toBe('absent-retry');
    expect(decidePhantomRun(input({ existence: 'absent', priorAbsents: 1 }))).toBe('park');
    expect(decidePhantomRun(input({ existence: 'absent', priorAbsents: 8, minAbsents: 10 }))).toBe('absent-retry');
    expect(decidePhantomRun(input({ existence: 'absent', priorAbsents: 9, minAbsents: 10 }))).toBe('park');
    expect(decidePhantomRun(input({ existence: 'absent', priorAbsents: 3, minAbsents: 5 }))).toBe('absent-retry');
    expect(decidePhantomRun(input({ existence: 'absent', priorAbsents: 4, minAbsents: 5 }))).toBe('park');
  });

  it('a hostile absent counter reads as zero and a hostile minAbsents bound as the default', () => {
    for (const priorAbsents of [Number.NaN, -1, Number.POSITIVE_INFINITY, 1.5, '2' as unknown as number]) {
      expect(decidePhantomRun(input({ existence: 'absent', priorAbsents }))).toBe('absent-retry');
    }
    for (const minAbsents of [0, -1, 11, Number.NaN, 1.5, '1' as unknown as number]) {
      expect(decidePhantomRun(input({ existence: 'absent', minAbsents }))).toBe('absent-retry');
      expect(decidePhantomRun(input({ existence: 'absent', minAbsents, priorAbsents: 1 }))).toBe('park');
    }
  });

  it('a run with no recorded worktree is within grace before the window and parks at and past it', () => {
    const none = { hasPlacement: false, existence: null } as const;
    expect(decidePhantomRun(input({ ...none, enteredAtIso: ago(14) }))).toBe('within-grace');
    expect(decidePhantomRun(input({ ...none, enteredAtIso: ago(15) }))).toBe('park');
    expect(decidePhantomRun(input({ ...none, enteredAtIso: ago(600) }))).toBe('park');
    expect(decidePhantomRun(input({ ...none, enteredAtIso: ago(5), graceMinutes: 5 }))).toBe('park');
  });

  it('an unreadable clock or state time is never a park', () => {
    const none = { hasPlacement: false, existence: null } as const;
    expect(decidePhantomRun(input({ ...none, enteredAtIso: null }))).toBe('within-grace');
    expect(decidePhantomRun(input({ ...none, enteredAtIso: 'yesterday' }))).toBe('within-grace');
    expect(decidePhantomRun(input({ ...none, nowIso: 'now' }))).toBe('within-grace');
  });

  it('a malformed grace window falls back to the default rather than parking at once', () => {
    const none = { hasPlacement: false, existence: null } as const;
    for (const graceMinutes of [0, -5, Number.NaN, 1.5, 100000, '5' as unknown as number]) {
      expect(decidePhantomRun(input({ ...none, enteredAtIso: ago(10), graceMinutes }))).toBe('within-grace');
    }
  });

  it('an unknown probe never parks: it retries, then asks for attention after the bound', () => {
    expect(decidePhantomRun(input({ existence: 'unknown', priorUnknowns: 0 }))).toBe('unknown-retry');
    expect(decidePhantomRun(input({ existence: 'unknown', priorUnknowns: 1 }))).toBe('unknown-retry');
    expect(decidePhantomRun(input({ existence: 'unknown', priorUnknowns: 2 }))).toBe('unknown-attention');
    expect(decidePhantomRun(input({ existence: 'unknown', priorUnknowns: 500 }))).toBe('unknown-attention');
    expect(decidePhantomRun(input({ existence: null, priorUnknowns: 0 }))).toBe('unknown-retry');
  });

  it('a hostile unknown counter reads as zero and a hostile bound as the default', () => {
    for (const priorUnknowns of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, '2' as unknown as number]) {
      expect(decidePhantomRun(input({ existence: 'unknown', priorUnknowns }))).toBe('unknown-retry');
    }
    for (const maxUnknowns of [0, -1, Number.NaN, 1000]) {
      expect(decidePhantomRun(input({ existence: 'unknown', priorUnknowns: 0, maxUnknowns }))).toBe('unknown-retry');
    }
  });

  it('never throws on hostile input and never parks on it', () => {
    const hostile = new Proxy({}, { get: () => { throw new Error('boom'); } }) as unknown as PhantomRunInput;
    expect(decidePhantomRun(hostile)).toBe('within-grace');
    expect(decidePhantomRun(null as unknown as PhantomRunInput)).toBe('within-grace');
    expect(decidePhantomRun(input({ state: 5 as unknown as string }))).toBe('not-applicable');
  });
});
