// B2: when a parked run is due one automatic resume.
import { describe, expect, it } from 'vitest';

import type { LaneRunRecord } from '../lane-run-records.js';
import { PARK_AUTO_ESCALATION_REASONS, parkAutoEscalationDue } from '../park-auto-escalation.js';

const PARKED_AT = '2026-12-01T10:00:00.000Z';
const AFTER = 30;
const AT_THRESHOLD = '2026-12-01T10:30:00.000Z';

function recordWith(reason: string | null): LaneRunRecord {
  return {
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
  it.each(PARK_AUTO_ESCALATION_REASONS)('is due for %s at exactly the threshold', (reason) => {
    expect(due({ record: recordWith(reason) })).toBe(true);
  });

  it('CB43: a review-seat-unavailable park is eligible for the one automatic resume, once', () => {
    expect(PARK_AUTO_ESCALATION_REASONS).toContain('review-seat-unavailable');
    expect(due({ record: recordWith('review-seat-unavailable'), webResumeRecorded: true })).toBe(false);
  });

  it('is not due one second before the threshold', () => {
    expect(due({ nowIso: '2026-12-01T10:29:59.000Z' })).toBe(false);
  });

  it.each(['one-way-door', 'owner-merge', 'gate-infrastructure', 'stop-unconfirmed', 'acceptance-rejected'])(
    'is not due for the excluded reason %s',
    (reason) => {
      expect(due({ record: recordWith(reason) })).toBe(false);
    },
  );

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
