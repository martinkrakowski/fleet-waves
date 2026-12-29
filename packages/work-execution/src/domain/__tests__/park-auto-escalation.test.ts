// B2: when a parked run is due one automatic resume.
import { describe, expect, it } from 'vitest';

import type { LaneRunRecord } from '../lane-run-records.js';
import { PARK_AUTO_ESCALATION_REASONS, parkAutoEscalationDue } from '../park-auto-escalation.js';

const PARKED_AT = '2026-12-01T10:00:00.000Z';
const AFTER = 30;
const AT_THRESHOLD = '2026-12-01T10:30:00.000Z';

function recordWith(reason: string | null, round: unknown = 0): LaneRunRecord {
  return {
    round,
    parked:
      reason === null
        ? null
        : { reason, qualifier: null, parkedFrom: 'gating', questionId: null, class: 'other' },
  } as unknown as LaneRunRecord;
}

function due(overrides: Partial<Parameters<typeof parkAutoEscalationDue>[0]> = {}): boolean {
  return parkAutoEscalationDue({
    record: recordWith('ambiguous'),
    parkedAtIso: PARKED_AT,
    nowIso: AT_THRESHOLD,
    afterMinutes: AFTER,
    webResumeRecorded: false,
    ...overrides,
  });
}

describe('parkAutoEscalationDue', () => {
  it.each(['ambiguous', 'review-seat-unavailable'])('is due for %s at exactly the threshold', (reason) => {
    expect(due({ record: recordWith(reason) })).toBe(true);
  });

  it('is never due for a first-pass seat-plan-exhausted park', () => {
    const far = '2026-12-02T10:00:00.000Z';
    expect(due({ record: recordWith('seat-plan-exhausted', 0), nowIso: far })).toBe(false);
    const missingRound = { parked: recordWith('seat-plan-exhausted', 0).parked } as unknown as LaneRunRecord;
    expect(due({ record: missingRound, nowIso: far })).toBe(false);
    expect(due({ record: recordWith('seat-plan-exhausted', null), nowIso: far })).toBe(false);
    expect(due({ record: recordWith('seat-plan-exhausted', Number.NaN), nowIso: far })).toBe(false);
    expect(due({ record: recordWith('seat-plan-exhausted', '1'), nowIso: far })).toBe(false);
  });

  it('is due for a fix-round seat-plan-exhausted park only after four hours', () => {
    const fixRound = recordWith('seat-plan-exhausted', 1);
    expect(due({ record: fixRound, nowIso: '2026-12-01T13:59:59.000Z', afterMinutes: 30 })).toBe(false);
    expect(due({ record: fixRound, nowIso: '2026-12-01T14:00:00.000Z', afterMinutes: 30 })).toBe(true);
    expect(due({ record: fixRound, nowIso: '2026-12-01T14:00:00.000Z', afterMinutes: 300 })).toBe(false);
    expect(due({ record: fixRound, nowIso: '2026-12-01T15:00:00.000Z', afterMinutes: 300 })).toBe(true);
  });

  it('CB43: a review-seat-unavailable park is eligible for the one automatic resume, once', () => {
    expect(PARK_AUTO_ESCALATION_REASONS).toContain('review-seat-unavailable');
    expect(due({ record: recordWith('review-seat-unavailable'), webResumeRecorded: true })).toBe(false);
  });

  it('is not due one second before the threshold', () => {
    expect(due({ nowIso: '2026-12-01T10:29:59.000Z' })).toBe(false);
  });

  it.each([
    'one-way-door',
    'owner-merge',
    'gate-infrastructure',
    'stop-unconfirmed',
    'acceptance-rejected',
    'step-refused',
    'fix-no-progress',
  ])('is not due for the excluded reason %s', (reason) => {
    expect(due({ record: recordWith(reason) })).toBe(false);
  });

  it('is not due for blocker-after-round-2', () => {
    // SR1: a park after exhausting the review-fix rounds is not auto-resumed; only an operator resumes it.
    expect(PARK_AUTO_ESCALATION_REASONS).not.toContain('blocker-after-round-2');
    expect(PARK_AUTO_ESCALATION_REASONS).toContain('seat-plan-exhausted');
    expect(['ambiguous', 'review-seat-unavailable'].every((r) =>
      (PARK_AUTO_ESCALATION_REASONS as readonly string[]).includes(r),
    )).toBe(true);
    expect(['fix-no-progress', 'step-refused'].some((r) =>
      (PARK_AUTO_ESCALATION_REASONS as readonly string[]).includes(r),
    )).toBe(false);
    expect(due({ record: recordWith('blocker-after-round-2') })).toBe(false);
  });

  it('is not due when the run is not parked', () => {
    expect(due({ record: recordWith(null) })).toBe(false);
  });

  it('is not due once a web resume is recorded', () => {
    expect(due({ webResumeRecorded: true })).toBe(false);
  });

  it.each([null, '', 'not-a-date'])('is not due for the park time %j', (parkedAtIso) => {
    expect(due({ parkedAtIso })).toBe(false);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('is not due for the threshold %s', (afterMinutes) => {
    expect(due({ afterMinutes })).toBe(false);
  });

  it('is not due for an unparseable now', () => {
    expect(due({ nowIso: 'nope' })).toBe(false);
  });

  it('is false, not a throw, when reading the park throws', () => {
    const hostile = {
      get parked(): never {
        throw new Error('getter');
      },
    } as unknown as LaneRunRecord;
    expect(due({ record: hostile })).toBe(false);
  });
});
