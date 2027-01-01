import { describe, expect, it } from 'vitest';

import {
  CUTOVER_STREAK_MAX_NEWEST_AGE_DAYS,
  CUTOVER_STREAK_MIN_NEWEST_S4_HEADS,
  CUTOVER_STREAK_MIN_NEWEST_S6_TIER1,
  CUTOVER_STREAK_MIN_NEWEST_S6_TIER2,
  evaluateCutoverStreak,
  type CutoverStreakDay,
} from '../cutover-records.js';
import { SHADOW_GATE_MIN_AGREEING_HEADS } from '../shadow-day-gate-agreement.js';
import { SHADOW_CONFORMANCE_MIN_TIER1, SHADOW_CONFORMANCE_MIN_TIER2 } from '../shadow-day-conformance.js';

const VERSION = 'a'.repeat(40);
const OTHER_VERSION = 'b'.repeat(40);

function day(overrides: Partial<CutoverStreakDay> & { readonly day: string }): CutoverStreakDay {
  return {
    versionKey: VERSION,
    clean: true,
    countedRuns: 7,
    countedTier2: 2,
    s4AgreeingHeads: 30,
    s6Tier1Runs: 3,
    s6Tier2Runs: 2,
    ...overrides,
  };
}

function clock(nowIso: string, rolledBackAtIso: string | null = null): { nowIso: string; rolledBackAtIso: string | null } {
  return { nowIso, rolledBackAtIso };
}

describe('evaluateCutoverStreak', () => {
  it('certifies a period whose days only together reach both counts', () => {
    const days = [day({ day: '2026-10-01' }), day({ day: '2026-10-02' }), day({ day: '2026-10-03' })];
    expect(evaluateCutoverStreak(days, clock('2026-10-04T00:00:01Z'))).toEqual({
      certified: true,
      startDay: '2026-10-01',
      endDay: '2026-10-03',
      spanDays: 3,
      versionKey: VERSION,
      countedRuns: 21,
      countedTier2: 6,
    });
    // The newest day alone is refused with `counted-runs-below-floor`.
    expect(evaluateCutoverStreak([days[2]!], clock('2026-10-04T00:00:01Z'))).toEqual({
      certified: false,
      reason: 'counted-runs-below-floor',
    });
  });

  it('certifies a single clean day', () => {
    const one = day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 });
    expect(evaluateCutoverStreak([one], clock('2026-10-04T12:00:00Z'))).toEqual({
      certified: true,
      startDay: '2026-10-03',
      endDay: '2026-10-03',
      spanDays: 1,
      versionKey: VERSION,
      countedRuns: 20,
      countedTier2: 4,
    });
  });

  it('refuses a newest day that is not the day before the clock', () => {
    const days = [day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 })];
    // two days later (now is 2026-10-05)
    expect(evaluateCutoverStreak(days, clock('2026-10-05T12:00:00Z'))).toEqual({
      certified: false,
      reason: 'newest-day-stale',
    });
    // on the day itself
    expect(evaluateCutoverStreak(days, clock('2026-10-03T12:00:00Z'))).toEqual({
      certified: false,
      reason: 'newest-day-stale',
    });
    // one day earlier
    expect(evaluateCutoverStreak(days, clock('2026-10-02T12:00:00Z'))).toEqual({
      certified: false,
      reason: 'newest-day-stale',
    });
    // The clock one second after midnight of the next day certifies.
    expect(evaluateCutoverStreak(days, clock('2026-10-04T00:00:01Z'))).toEqual({
      certified: true,
      startDay: '2026-10-03',
      endDay: '2026-10-03',
      spanDays: 1,
      versionKey: VERSION,
      countedRuns: 20,
      countedTier2: 4,
    });
  });

  it('starts the period after a missing day, an unclean day and another version', () => {
    const oldest = day({ day: '2026-10-01', countedRuns: 100, countedTier2: 20 });
    const newest = day({ day: '2026-10-03' }); // 7 runs, 2 tier2
    const sufficientNewest = day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 });
    const certifiedFromNewest = {
      certified: true as const,
      startDay: '2026-10-03',
      endDay: '2026-10-03',
      spanDays: 1,
      versionKey: VERSION,
      countedRuns: 20,
      countedTier2: 4,
    };
    const now = clock('2026-10-04T00:00:01Z');

    // A missing middle day gives `counted-runs-below-floor`, and a certified
    // period then starts after it.
    expect(evaluateCutoverStreak([oldest, newest], now)).toEqual({
      certified: false,
      reason: 'counted-runs-below-floor',
    });
    expect(evaluateCutoverStreak([oldest, sufficientNewest], now)).toEqual(certifiedFromNewest);

    // An unclean middle day gives `counted-runs-below-floor`, and a certified
    // period then starts after it.
    const uncleanMiddle = day({ day: '2026-10-02', clean: false });
    expect(evaluateCutoverStreak([oldest, uncleanMiddle, newest], now)).toEqual({
      certified: false,
      reason: 'counted-runs-below-floor',
    });
    expect(evaluateCutoverStreak([oldest, uncleanMiddle, sufficientNewest], now)).toEqual(certifiedFromNewest);

    // A middle day with another key gives `version-changed`, and a certified
    // period then starts after it.
    const otherKeyMiddle = day({ day: '2026-10-02', versionKey: OTHER_VERSION });
    expect(evaluateCutoverStreak([oldest, otherKeyMiddle, newest], now)).toEqual({
      certified: false,
      reason: 'version-changed',
    });
    expect(evaluateCutoverStreak([oldest, otherKeyMiddle, sufficientNewest], now)).toEqual(certifiedFromNewest);

    // A middle day with null versionKey gives `version-changed`, and a certified
    // period then starts after it.
    const nullKeyMiddle = day({ day: '2026-10-02', versionKey: null });
    expect(evaluateCutoverStreak([oldest, nullKeyMiddle, newest], now)).toEqual({
      certified: false,
      reason: 'version-changed',
    });
    expect(evaluateCutoverStreak([oldest, nullKeyMiddle, sufficientNewest], now)).toEqual(certifiedFromNewest);
  });

  it('refuses an unclean newest day and one without a version', () => {
    const now = clock('2026-10-04T00:00:01Z');
    expect(evaluateCutoverStreak([day({ day: '2026-10-03', clean: false, countedRuns: 20, countedTier2: 4 })], now)).toEqual({
      certified: false,
      reason: 'newest-day-not-clean',
    });
    expect(evaluateCutoverStreak([day({ day: '2026-10-03', versionKey: null, countedRuns: 20, countedTier2: 4 })], now)).toEqual({
      certified: false,
      reason: 'version-unknown',
    });
  });
  it('refuses malformed days and a malformed clock', () => {
    const goodDay = day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 });
    const now = clock('2026-10-04T00:00:01Z');

    // malformed days (step 5), one by one
    // a `day` that is no calendar date
    expect(evaluateCutoverStreak([day({ day: '2026-02-30', countedRuns: 20, countedTier2: 4 })], now)).toEqual({
      certified: false,
      reason: 'invalid-days',
    });
    expect(evaluateCutoverStreak([day({ day: 'not-a-day', countedRuns: 20, countedTier2: 4 })], now)).toEqual({
      certified: false,
      reason: 'invalid-days',
    });

    // days not in rising order or given twice
    expect(
      evaluateCutoverStreak(
        [day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 }), day({ day: '2026-10-02', countedRuns: 20, countedTier2: 4 })],
        now,
      ),
    ).toEqual({ certified: false, reason: 'invalid-days' });
    expect(
      evaluateCutoverStreak(
        [day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 }), day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 })],
        now,
      ),
    ).toEqual({ certified: false, reason: 'invalid-days' });

    // a `clean` that is not a boolean
    expect(
      evaluateCutoverStreak([({ ...goodDay, clean: 'yes' } as unknown) as CutoverStreakDay], now),
    ).toEqual({ certified: false, reason: 'invalid-days' });

    // a `versionKey` that is neither `null` nor 40 or 64 lowercase hex characters
    expect(evaluateCutoverStreak([day({ day: '2026-10-03', versionKey: 'abc', countedRuns: 20, countedTier2: 4 })], now)).toEqual({
      certified: false,
      reason: 'invalid-days',
    });
    expect(evaluateCutoverStreak([day({ day: '2026-10-03', versionKey: 'A'.repeat(40), countedRuns: 20, countedTier2: 4 })], now)).toEqual({
      certified: false,
      reason: 'invalid-days',
    });
    expect(evaluateCutoverStreak([day({ day: '2026-10-03', versionKey: 'a'.repeat(41), countedRuns: 20, countedTier2: 4 })], now)).toEqual({
      certified: false,
      reason: 'invalid-days',
    });

    // a count that is not a safe integer from 0 to 10,000
    for (const bad of [-1, 1.5, 10_001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(evaluateCutoverStreak([day({ day: '2026-10-03', countedRuns: bad, countedTier2: 0 })], now)).toEqual({
        certified: false,
        reason: 'invalid-days',
      });
      expect(evaluateCutoverStreak([day({ day: '2026-10-03', countedRuns: 20, countedTier2: bad as number })], now)).toEqual({
        certified: false,
        reason: 'invalid-days',
      });
    }

    // countedTier2 above countedRuns
    expect(evaluateCutoverStreak([day({ day: '2026-10-03', countedRuns: 5, countedTier2: 6 })], now)).toEqual({
      certified: false,
      reason: 'invalid-days',
    });

    // malformed clock: empty text, a date without a time and a word, and a malformed `rolledBackAtIso`
    expect(evaluateCutoverStreak([goodDay], clock(''))).toEqual({ certified: false, reason: 'invalid-clock' });
    expect(evaluateCutoverStreak([goodDay], clock('2026-10-04'))).toEqual({ certified: false, reason: 'invalid-clock' });
    expect(evaluateCutoverStreak([goodDay], clock('tomorrow'))).toEqual({ certified: false, reason: 'invalid-clock' });
    expect(evaluateCutoverStreak([goodDay], clock('2026-10-04T00:00:01Z', 'not-a-time'))).toEqual({
      certified: false,
      reason: 'invalid-clock',
    });

    // Days are checked before the clock.
    expect(evaluateCutoverStreak([day({ day: 'bad', countedRuns: 20, countedTier2: 4 })], clock(''))).toEqual({
      certified: false,
      reason: 'invalid-days',
    });
  });

  it('leaves out every day up to the day of a rollback', () => {
    const days = [
      day({ day: '2026-10-01' }),
      day({ day: '2026-10-02' }),
      day({ day: '2026-10-03' }),
    ];
    // a rollback on the first of three days leaves 14 runs, `counted-runs-below-floor`
    expect(evaluateCutoverStreak(days, clock('2026-10-04T00:00:01Z', '2026-10-01T15:00:00Z'))).toEqual({
      certified: false,
      reason: 'counted-runs-below-floor',
    });
    // a rollback on the newest day gives `no-days`
    expect(evaluateCutoverStreak(days, clock('2026-10-04T00:00:01Z', '2026-10-03T01:00:00Z'))).toEqual({
      certified: false,
      reason: 'no-days',
    });
  });

  it('refuses an empty list', () => {
    const now = clock('2026-10-04T00:00:01Z');
    expect(evaluateCutoverStreak([], now)).toEqual({ certified: false, reason: 'no-days' });
    expect(evaluateCutoverStreak([day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 })], now)).toEqual({
      certified: true,
      startDay: '2026-10-03',
      endDay: '2026-10-03',
      spanDays: 1,
      versionKey: VERSION,
      countedRuns: 20,
      countedTier2: 4,
    });
  });

  it('counts at most the newest seven days', () => {
    const days = [
      day({ day: '2026-10-01' }),
      day({ day: '2026-10-02' }),
      day({ day: '2026-10-03' }),
      day({ day: '2026-10-04' }),
      day({ day: '2026-10-05' }),
      day({ day: '2026-10-06' }),
      day({ day: '2026-10-07' }),
      day({ day: '2026-10-08' }),
    ];
    expect(evaluateCutoverStreak(days, clock('2026-10-09T00:00:01Z'))).toEqual({
      certified: true,
      startDay: '2026-10-02',
      endDay: '2026-10-08',
      spanDays: 7,
      versionKey: VERSION,
      countedRuns: 49,
      countedTier2: 14,
    });
  });

  it('refuses one run below each floor and certifies at the floor', () => {
    const now = clock('2026-10-04T00:00:01Z');
    const base = { day: '2026-10-03', countedRuns: 20, countedTier2: 4, s4AgreeingHeads: 30, s6Tier1Runs: 3, s6Tier2Runs: 2 } as const;

    const cases: Array<{
      overrides: Partial<CutoverStreakDay>;
      expected: { certified: false; reason: string } | { certified: true };
    }> = [
      { overrides: { countedRuns: 19 }, expected: { certified: false, reason: 'counted-runs-below-floor' } },
      { overrides: { countedRuns: 20 }, expected: { certified: true } },
      { overrides: { countedTier2: 3 }, expected: { certified: false, reason: 'tier2-runs-below-floor' } },
      { overrides: { countedTier2: 4 }, expected: { certified: true } },
      { overrides: { s4AgreeingHeads: 29 }, expected: { certified: false, reason: 's4-heads-below-floor' } },
      { overrides: { s4AgreeingHeads: 30 }, expected: { certified: true } },
      { overrides: { s6Tier1Runs: 2 }, expected: { certified: false, reason: 's6-runs-below-floor' } },
      { overrides: { s6Tier1Runs: 3 }, expected: { certified: true } },
      { overrides: { s6Tier2Runs: 1 }, expected: { certified: false, reason: 's6-runs-below-floor' } },
      { overrides: { s6Tier2Runs: 2 }, expected: { certified: true } },
    ];

    for (const entry of cases) {
      const result = evaluateCutoverStreak([day({ ...base, ...entry.overrides })], now);
      if (entry.expected.certified) {
        expect(result).toEqual({
          certified: true,
          startDay: '2026-10-03',
          endDay: '2026-10-03',
          spanDays: 1,
          versionKey: VERSION,
          countedRuns: (entry.overrides.countedRuns ?? base.countedRuns),
          countedTier2: (entry.overrides.countedTier2 ?? base.countedTier2),
        });
      } else {
        expect(result).toEqual(entry.expected);
      }
    }
  });

  it('checks the two day floors on the newest day only', () => {
    const now = clock('2026-10-04T00:00:01Z');
    // an older day with 0 heads and 0 conforming runs is no obstacle
    const olderWeak = day({ day: '2026-10-02', s4AgreeingHeads: 0, s6Tier1Runs: 0, s6Tier2Runs: 0 });
    const newestStrong = day({ day: '2026-10-03', countedRuns: 13, countedTier2: 2 });
    expect(evaluateCutoverStreak([olderWeak, newestStrong], now)).toEqual({
      certified: true,
      startDay: '2026-10-02',
      endDay: '2026-10-03',
      spanDays: 2,
      versionKey: VERSION,
      countedRuns: 20,
      countedTier2: 4,
    });

    // the same values on the newest day are refused although the older day has enough
    const olderStrong = day({ day: '2026-10-02', countedRuns: 13, countedTier2: 2 });
    const newestWeakHeads = day({ day: '2026-10-03', s4AgreeingHeads: 0, s6Tier1Runs: 3, s6Tier2Runs: 2 });
    expect(evaluateCutoverStreak([olderStrong, newestWeakHeads], now)).toEqual({
      certified: false,
      reason: 's4-heads-below-floor',
    });

    const newestWeakS6 = day({ day: '2026-10-03', s4AgreeingHeads: 30, s6Tier1Runs: 0, s6Tier2Runs: 0 });
    expect(evaluateCutoverStreak([olderStrong, newestWeakS6], now)).toEqual({
      certified: false,
      reason: 's6-runs-below-floor',
    });
  });

  it('uses the floors of the day criteria', () => {
    expect(CUTOVER_STREAK_MIN_NEWEST_S4_HEADS).toBe(SHADOW_GATE_MIN_AGREEING_HEADS);
    expect(CUTOVER_STREAK_MIN_NEWEST_S6_TIER1).toBe(SHADOW_CONFORMANCE_MIN_TIER1);
    expect(CUTOVER_STREAK_MIN_NEWEST_S6_TIER2).toBe(SHADOW_CONFORMANCE_MIN_TIER2);
  });

  it('uses the exported maximum newest-day age', () => {
    expect(CUTOVER_STREAK_MAX_NEWEST_AGE_DAYS).toBe(1);
    const sufficient = day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 });
    const certified = {
      certified: true as const,
      startDay: '2026-10-03',
      endDay: '2026-10-03',
      spanDays: 1,
      versionKey: VERSION,
      countedRuns: 20,
      countedTier2: 4,
    };
    const dayStartMs = Date.parse('2026-10-03T00:00:00Z');
    const dayMs = 86_400_000;
    const inTime = clock(new Date(dayStartMs + CUTOVER_STREAK_MAX_NEWEST_AGE_DAYS * dayMs + 1000).toISOString());
    const tooOld = clock(new Date(dayStartMs + (CUTOVER_STREAK_MAX_NEWEST_AGE_DAYS + 1) * dayMs + 1000).toISOString());
    expect(evaluateCutoverStreak([sufficient], inTime)).toEqual(certified);
    expect(evaluateCutoverStreak([sufficient], tooOld)).toEqual({ certified: false, reason: 'newest-day-stale' });
  });
});
