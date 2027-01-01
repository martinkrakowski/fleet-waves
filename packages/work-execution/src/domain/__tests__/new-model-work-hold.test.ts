import { describe, expect, it } from 'vitest';

import type { LaneRunDecision } from '../lane-run-decider.js';
import { LANE_RUN_KEY_STEPS } from '../lane-run-records.js';
import { conductorHaltScopeOf, holdNewModelWork, parseConductorHaltScopeRecord } from '../new-model-work-hold.js';

const AT = '2026-12-31T10:00:00.000Z';
const HELD = { kind: 'wait', reason: 'halted' };
const act = (step: string) =>
  ({ kind: 'act', step, key: 'key-example', round: 0, seatIndex: 0, head12: null, retry: null }) as LaneRunDecision;
const park = (reason: string) => ({ kind: 'park', reason, qualifier: null, parkedFrom: 'code-review' }) as LaneRunDecision;

describe('holdNewModelWork', () => {
  it('holds exactly the steps that need a model, out of every step a run has', () => {
    const held = LANE_RUN_KEY_STEPS.filter((step) => holdNewModelWork(act(step)).kind === 'wait');
    expect([...held].sort()).toEqual(['brief-check', 'code-review', 'dispatch', 'pre-merge', 'prepare']);
  });

  it.each(['seat-plan-exhausted', 'fix-seats-exhausted', 'escalation-seat-unavailable', 'review-seat-unavailable', 'second-review-unavailable'])(
    'waits instead of parking %s', (reason) => {
      expect(holdNewModelWork(park(reason))).toEqual(HELD);
    },
  );

  it('waits instead of reserving a lane slot', () => {
    expect(holdNewModelWork({ kind: 'wait', reason: 'admission' })).toEqual(HELD);
  });

  it.each([
    park('blocker-after-round-2'),
    { kind: 'wait', reason: 'ci-pending' },
    { kind: 'enter', to: 'merged' },
    { kind: 'enter', to: 'fixing' },
    { kind: 'reconcile', step: 'code-review', key: 'key-example' },
    { kind: 'done' },
  ] as LaneRunDecision[])('leaves %o as it is', (decision) => {
    expect(holdNewModelWork(decision)).toBe(decision);
  });
});

describe('the scope of a halt', () => {
  const halted = { state: 'halted', record: { version: 1, halted: true, changedAtIso: AT } } as const;
  const record = { version: 1, haltChangedAtIso: AT, scope: 'new-model-work' } as const;

  it('is narrow only for the very halt the record names', () => {
    expect(parseConductorHaltScopeRecord({ ...record })).toEqual(record);
    expect(conductorHaltScopeOf(halted, record)).toBe('new-model-work');
    expect(conductorHaltScopeOf(halted, { ...record, haltChangedAtIso: '2026-12-31T10:00:00.001Z' })).toBe('all');
    expect(conductorHaltScopeOf(halted, null)).toBe('all');
    expect(conductorHaltScopeOf({ state: 'unreadable' }, record)).toBe('all');
  });

  it.each([
    ['an unknown scope', { ...record, scope: 'reviews' }],
    ['another version', { ...record, version: 2 }],
    ['a stamp that is no time', { ...record, haltChangedAtIso: 'today' }],
    ['a missing field', { version: 1, scope: 'new-model-work' }],
    ['an extra field', { ...record, extra: true }],
    ['no record', null],
  ])('%s is no scope record', (_name, raw) => {
    expect(parseConductorHaltScopeRecord(raw)).toBeUndefined();
  });
});
