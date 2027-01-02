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
const NOW = '2026-10-04T00:00:01Z';

/** A clean day with 7 runs, 2 of Tier 2, 30 heads and 3 + 2 conforming runs. */
function day(overrides: Partial<CutoverStreakDay> & { readonly day: string }): CutoverStreakDay {
  return { versionKey: VERSION, clean: true, countedRuns: 7, countedTier2: 2, s4AgreeingHeads: 30, s6Tier1Runs: 3, s6Tier2Runs: 2, ...overrides };
}

function clock(nowIso: string, rolledBackAtIso: string | null = null) {
  return { nowIso, rolledBackAtIso };
}

/** The refusal of one reason. */
function refused(reason: string) {
  return { certified: false, reason };
}

/** The certified answer of one span. */
function certified(startDay: string, endDay: string, spanDays: number, countedRuns: number, countedTier2: number) {
  return { certified: true, startDay, endDay, spanDays, versionKey: VERSION, countedRuns, countedTier2 };
}

describe('evaluateCutoverStreak', () => {
  it('certifies a period whose days only together reach both counts', () => {
    const days = [day({ day: '2026-10-01' }), day({ day: '2026-10-02' }), day({ day: '2026-10-03' })];
    expect(evaluateCutoverStreak(days, clock(NOW))).toEqual(certified('2026-10-01', '2026-10-03', 3, 21, 6));
    // The newest day alone is refused with `counted-runs-below-floor`.
    expect(evaluateCutoverStreak([days[2]], clock(NOW))).toEqual(refused('counted-runs-below-floor'));
  });

  it('certifies a single clean day', () => {
    const one = day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 });
    expect(evaluateCutoverStreak([one], clock('2026-10-04T12:00:00Z'))).toEqual(certified('2026-10-03', '2026-10-03', 1, 20, 4));
  });

  it('refuses a newest day that is not the day before the clock', () => {
    const days = [day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 })];
    // Two days later, the day itself and one day earlier are all stale.
    for (const nowIso of ['2026-10-05T12:00:00Z', '2026-10-03T12:00:00Z', '2026-10-02T12:00:00Z']) {
      expect(evaluateCutoverStreak(days, clock(nowIso))).toEqual(refused('newest-day-stale'));
    }
    // The clock one second after midnight of the next day certifies.
    expect(evaluateCutoverStreak(days, clock(NOW))).toEqual(certified('2026-10-03', '2026-10-03', 1, 20, 4));
  });

  it('starts the period after a missing day, an unclean day and another version', () => {
    const oldest = day({ day: '2026-10-01', countedRuns: 100, countedTier2: 20 });
    const newest = day({ day: '2026-10-03' });
    const strong = day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 });
    const fromNewest = certified('2026-10-03', '2026-10-03', 1, 20, 4);
    // A missing middle day ends the period; the newest day alone is refused.
    expect(evaluateCutoverStreak([oldest, newest], clock(NOW))).toEqual(refused('counted-runs-below-floor'));
    expect(evaluateCutoverStreak([oldest, strong], clock(NOW))).toEqual(fromNewest);
    // An unclean middle day ends the period the same way.
    const unclean = day({ day: '2026-10-02', clean: false });
    expect(evaluateCutoverStreak([oldest, unclean, newest], clock(NOW))).toEqual(refused('counted-runs-below-floor'));
    expect(evaluateCutoverStreak([oldest, unclean, strong], clock(NOW))).toEqual(fromNewest);
    // Another version key, and no version key at all, end it with `version-changed`.
    for (const versionKey of [OTHER_VERSION, null]) {
      const middle = day({ day: '2026-10-02', versionKey });
      expect(evaluateCutoverStreak([oldest, middle, newest], clock(NOW))).toEqual(refused('version-changed'));
      expect(evaluateCutoverStreak([oldest, middle, strong], clock(NOW))).toEqual(fromNewest);
    }
  });

  it('refuses an unclean newest day and one without a version', () => {
    const unclean = day({ day: '2026-10-03', clean: false, countedRuns: 20, countedTier2: 4 });
    const unknown = day({ day: '2026-10-03', versionKey: null, countedRuns: 20, countedTier2: 4 });
    expect(evaluateCutoverStreak([unclean], clock(NOW))).toEqual(refused('newest-day-not-clean'));
    expect(evaluateCutoverStreak([unknown], clock(NOW))).toEqual(refused('version-unknown'));
  });

  it('refuses malformed days and a malformed clock', () => {
    const good = day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 });
    const badDays: readonly (readonly CutoverStreakDay[])[] = [
      [day({ day: '2026-02-30' })],
      [day({ day: 'not-a-day' })],
      [day({ day: '2026-10-03' }), day({ day: '2026-10-02' })],
      [day({ day: '2026-10-03' }), day({ day: '2026-10-03' })],
      [{ ...good, clean: 'yes' } as unknown as CutoverStreakDay],
      [day({ day: '2026-10-03', versionKey: 'abc' })],
      [day({ day: '2026-10-03', versionKey: 'A'.repeat(40) })],
      [day({ day: '2026-10-03', versionKey: 'a'.repeat(41) })],
      [day({ day: '2026-10-03', countedRuns: -1 })],
      [day({ day: '2026-10-03', countedRuns: 1.5 })],
      [day({ day: '2026-10-03', countedRuns: 10_001 })],
      [day({ day: '2026-10-03', countedRuns: Number.NaN })],
      [day({ day: '2026-10-03', countedRuns: Number.POSITIVE_INFINITY })],
      [day({ day: '2026-10-03', countedTier2: -1 })],
      [day({ day: '2026-10-03', countedTier2: 1.5 })],
      [day({ day: '2026-10-03', countedTier2: 10_001 })],
      [day({ day: '2026-10-03', countedTier2: Number.NaN })],
      [day({ day: '2026-10-03', countedTier2: Number.POSITIVE_INFINITY })],
      [day({ day: '2026-10-03', countedRuns: 5, countedTier2: 6 })],
    ];
    for (const bad of badDays) {
      expect(evaluateCutoverStreak(bad, clock(NOW))).toEqual(refused('invalid-days'));
    }
    for (const badClock of ['', '2026-10-04', 'tomorrow']) {
      expect(evaluateCutoverStreak([good], clock(badClock))).toEqual(refused('invalid-clock'));
    }
    expect(evaluateCutoverStreak([good], clock(NOW, 'not-a-time'))).toEqual(refused('invalid-clock'));
    // Days are checked before the clock.
    expect(evaluateCutoverStreak([day({ day: 'bad' })], clock(''))).toEqual(refused('invalid-days'));
  });

  it('leaves out every day up to the day of a rollback', () => {
    const days = [day({ day: '2026-10-01' }), day({ day: '2026-10-02' }), day({ day: '2026-10-03' })];
    // A rollback on the first of three days leaves 14 runs.
    expect(evaluateCutoverStreak(days, clock(NOW, '2026-10-01T15:00:00Z'))).toEqual(refused('counted-runs-below-floor'));
    // A rollback on the newest day leaves nothing.
    expect(evaluateCutoverStreak(days, clock(NOW, '2026-10-03T01:00:00Z'))).toEqual(refused('no-days'));
  });

  it('refuses an empty list', () => {
    expect(evaluateCutoverStreak([], clock(NOW))).toEqual(refused('no-days'));
    expect(evaluateCutoverStreak([day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 })], clock(NOW))).toEqual(certified('2026-10-03', '2026-10-03', 1, 20, 4));
  });

  it('counts at most the newest seven days', () => {
    const days = ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08'].map((value) => day({ day: value }));
    expect(evaluateCutoverStreak(days, clock('2026-10-09T00:00:01Z'))).toEqual(certified('2026-10-02', '2026-10-08', 7, 49, 14));
  });

  it('refuses one run below each floor and certifies at the floor', () => {
    const base = { day: '2026-10-03', countedRuns: 20, countedTier2: 4, s4AgreeingHeads: 30, s6Tier1Runs: 3, s6Tier2Runs: 2 };
    const cases: readonly [Partial<CutoverStreakDay>, string][] = [
      [{ countedRuns: 19 }, 'counted-runs-below-floor'],
      [{ countedRuns: 20 }, 'certified'],
      [{ countedTier2: 3 }, 'tier2-runs-below-floor'],
      [{ countedTier2: 4 }, 'certified'],
      [{ s4AgreeingHeads: 29 }, 's4-heads-below-floor'],
      [{ s4AgreeingHeads: 30 }, 'certified'],
      [{ s6Tier1Runs: 2 }, 's6-runs-below-floor'],
      [{ s6Tier1Runs: 3 }, 'certified'],
      [{ s6Tier2Runs: 1 }, 's6-runs-below-floor'],
      [{ s6Tier2Runs: 2 }, 'certified'],
    ];
    for (const [overrides, reason] of cases) {
      const result = evaluateCutoverStreak([day({ ...base, ...overrides })], clock(NOW));
      if (reason === 'certified') {
        expect(result).toEqual(certified('2026-10-03', '2026-10-03', 1, overrides.countedRuns ?? 20, overrides.countedTier2 ?? 4));
      } else {
        expect(result).toEqual(refused(reason));
      }
    }
  });

  it('checks the two day floors on the newest day only', () => {
    const weak = day({ day: '2026-10-02', s4AgreeingHeads: 0, s6Tier1Runs: 0, s6Tier2Runs: 0 });
    const strong = day({ day: '2026-10-03', countedRuns: 13, countedTier2: 2 });
    // An older day with 0 heads and 0 conforming runs is no obstacle.
    expect(evaluateCutoverStreak([weak, strong], clock(NOW))).toEqual(certified('2026-10-02', '2026-10-03', 2, 20, 4));
    // The same values on the newest day are refused although the older day has enough.
    const older = day({ day: '2026-10-02', countedRuns: 13, countedTier2: 2 });
    expect(evaluateCutoverStreak([older, day({ day: '2026-10-03', s4AgreeingHeads: 0 })], clock(NOW))).toEqual(refused('s4-heads-below-floor'));
    expect(evaluateCutoverStreak([older, day({ day: '2026-10-03', s6Tier1Runs: 0, s6Tier2Runs: 0 })], clock(NOW))).toEqual(refused('s6-runs-below-floor'));
  });

  it('uses the floors of the day criteria', () => {
    expect(CUTOVER_STREAK_MIN_NEWEST_S4_HEADS).toBe(SHADOW_GATE_MIN_AGREEING_HEADS);
    expect(CUTOVER_STREAK_MIN_NEWEST_S6_TIER1).toBe(SHADOW_CONFORMANCE_MIN_TIER1);
    expect(CUTOVER_STREAK_MIN_NEWEST_S6_TIER2).toBe(SHADOW_CONFORMANCE_MIN_TIER2);
  });

  it('uses the exported maximum newest-day age', () => {
    expect(CUTOVER_STREAK_MAX_NEWEST_AGE_DAYS).toBe(1);
    const newest = day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 });
    const at = (days: number) => clock(new Date(Date.parse('2026-10-03T00:00:00Z') + days * 86_400_000 + 1000).toISOString());
    expect(evaluateCutoverStreak([newest], at(CUTOVER_STREAK_MAX_NEWEST_AGE_DAYS))).toEqual(certified('2026-10-03', '2026-10-03', 1, 20, 4));
    expect(evaluateCutoverStreak([newest], at(CUTOVER_STREAK_MAX_NEWEST_AGE_DAYS + 1))).toEqual(refused('newest-day-stale'));
  });

  it('refuses a count of the newest day that is no whole number from zero', () => {
    const base = day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 });
    expect(evaluateCutoverStreak([base], clock(NOW))).toEqual(certified('2026-10-03', '2026-10-03', 1, 20, 4));
    const fields = ['s4AgreeingHeads', 's6Tier1Runs', 's6Tier2Runs'] as const;
    const badValues: readonly unknown[] = [Number.NaN, undefined, Number.POSITIVE_INFINITY, -1, 30.5];
    for (const field of fields) {
      for (const value of badValues) {
        const bad = { ...base, [field]: value } as unknown as CutoverStreakDay;
        expect(evaluateCutoverStreak([bad], clock(NOW)), `${field}=${String(value)}`).toEqual(refused('invalid-days'));
      }
    }
  });

  it('accepts a version key of 64 hex digits', () => {
    const versionKey = 'a'.repeat(64);
    const result = evaluateCutoverStreak(
      [day({ day: '2026-10-03', versionKey, countedRuns: 20, countedTier2: 4 })],
      clock(NOW),
    );
    expect(result).toEqual({ ...certified('2026-10-03', '2026-10-03', 1, 20, 4), versionKey });
  });

  it('refuses a version key that is a list of one key', () => {
    const base = day({ day: '2026-10-03', countedRuns: 20, countedTier2: 4 });
    expect(evaluateCutoverStreak([base], clock(NOW))).toEqual(certified('2026-10-03', '2026-10-03', 1, 20, 4));
    const bad = { ...base, versionKey: [VERSION] } as unknown as CutoverStreakDay;
    expect(evaluateCutoverStreak([bad], clock(NOW)), `versionKey=[${VERSION}]`).toEqual(refused('invalid-days'));
  });
});
