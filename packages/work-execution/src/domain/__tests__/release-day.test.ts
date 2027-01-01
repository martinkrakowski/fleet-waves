import { describe, expect, it } from 'vitest';

import { releasesOfDay } from '../release-day.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

describe('releasesOfDay', () => {
  it('names the release from before the day and each one of the day', () => {
    const changes = [
      { sha: A, startedAtIso: '2026-01-01T00:00:00Z', finishedAtIso: '2026-01-01T00:01:00Z' },
      { sha: B, startedAtIso: '2026-01-02T10:00:00Z', finishedAtIso: '2026-01-02T10:01:00Z' },
      { sha: C, startedAtIso: '2026-01-02T12:00:00Z', finishedAtIso: '2026-01-02T12:01:00Z' },
    ];
    expect(releasesOfDay({ current: C, changes, dayStartIso: '2026-01-02T00:00:00Z', dayEndIso: '2026-01-03T00:00:00Z' })).toEqual({
      outcome: 'known',
      releases: [A, B, C],
    });
    // The order of the input does not matter: the store lists by name.
    expect(releasesOfDay({ current: C, changes: [...changes].reverse(), dayStartIso: '2026-01-02T00:00:00Z', dayEndIso: '2026-01-03T00:00:00Z' })).toEqual({
      outcome: 'known',
      releases: [A, B, C],
    });
    expect(releasesOfDay({ current: C, changes, dayStartIso: '2026-01-03T00:00:00Z', dayEndIso: '2026-01-04T00:00:00Z' })).toEqual({
      outcome: 'known',
      releases: [C],
    });
  });

  it('names one release for a day without a change', () => {
    const changes = [
      { sha: A, startedAtIso: '2026-01-01T00:00:00Z', finishedAtIso: '2026-01-01T00:01:00Z' },
      { sha: B, startedAtIso: '2026-01-01T02:00:00Z', finishedAtIso: '2026-01-01T02:01:00Z' },
    ];
    expect(releasesOfDay({ current: B, changes, dayStartIso: '2026-01-02T00:00:00Z', dayEndIso: '2026-01-03T00:00:00Z' })).toEqual({
      outcome: 'known',
      releases: [B],
    });
  });

  it('gives a swap across midnight to both days', () => {
    const changes = [
      { sha: A, startedAtIso: '2025-12-31T23:59:00Z', finishedAtIso: '2025-12-31T23:59:30Z' },
      { sha: B, startedAtIso: '2026-01-01T23:59:30Z', finishedAtIso: '2026-01-02T00:00:30Z' },
    ];
    expect(releasesOfDay({ current: B, changes, dayStartIso: '2026-01-01T00:00:00Z', dayEndIso: '2026-01-02T00:00:00Z' })).toEqual({
      outcome: 'known',
      releases: [A, B],
    });
    expect(releasesOfDay({ current: B, changes, dayStartIso: '2026-01-02T00:00:00Z', dayEndIso: '2026-01-03T00:00:00Z' })).toEqual({
      outcome: 'known',
      releases: [A, B],
    });
  });

  it('names a release once when it comes back in the day', () => {
    const changes = [
      { sha: A, startedAtIso: '2026-01-01T00:00:00Z', finishedAtIso: '2026-01-01T00:01:00Z' },
      { sha: B, startedAtIso: '2026-01-02T10:00:00Z', finishedAtIso: '2026-01-02T10:01:00Z' },
      { sha: A, startedAtIso: '2026-01-02T12:00:00Z', finishedAtIso: '2026-01-02T12:01:00Z' },
    ];
    expect(releasesOfDay({ current: A, changes, dayStartIso: '2026-01-02T00:00:00Z', dayEndIso: '2026-01-03T00:00:00Z' })).toEqual({
      outcome: 'known',
      releases: [A, B],
    });
  });

  it('orders two changes of the same moment by sha', () => {
    const moment = { startedAtIso: '2026-01-01T00:00:00Z', finishedAtIso: '2026-01-01T00:01:00Z' };
    const day = { dayStartIso: '2026-01-02T00:00:00Z', dayEndIso: '2026-01-03T00:00:00Z' };
    for (const changes of [[{ sha: A, ...moment }, { sha: B, ...moment }], [{ sha: B, ...moment }, { sha: A, ...moment }]]) {
      expect(releasesOfDay({ current: B, changes, ...day })).toEqual({ outcome: 'known', releases: [B] });
    }
  });

  it('answers unknown while a change of the day is open', () => {
    const changes = [
      { sha: A, startedAtIso: '2026-01-01T00:00:00Z', finishedAtIso: '2026-01-01T00:01:00Z' },
      { sha: B, startedAtIso: '2026-01-02T10:00:00Z', finishedAtIso: null },
    ];
    expect(releasesOfDay({ current: A, changes, dayStartIso: '2026-01-02T00:00:00Z', dayEndIso: '2026-01-03T00:00:00Z' })).toEqual({
      outcome: 'unknown',
      reason: 'change-open',
    });
    // An open change is named before a missing history.
    expect(releasesOfDay({ current: A, changes: changes.slice(1), dayStartIso: '2026-01-02T00:00:00Z', dayEndIso: '2026-01-03T00:00:00Z' })).toEqual({
      outcome: 'unknown',
      reason: 'change-open',
    });
    const afterDay = [
      { sha: A, startedAtIso: '2026-01-01T00:00:00Z', finishedAtIso: '2026-01-01T00:01:00Z' },
      { sha: B, startedAtIso: '2026-01-03T10:00:00Z', finishedAtIso: null },
    ];
    expect(releasesOfDay({ current: A, changes: afterDay, dayStartIso: '2026-01-02T00:00:00Z', dayEndIso: '2026-01-03T00:00:00Z' })).toEqual({
      outcome: 'known',
      releases: [A],
    });
    expect(releasesOfDay({ current: B, changes: afterDay, dayStartIso: '2026-01-02T00:00:00Z', dayEndIso: '2026-01-03T00:00:00Z' })).toEqual({
      outcome: 'known',
      releases: [A],
    });
  });

  it('answers unknown when no change lies before the day', () => {
    expect(
      releasesOfDay({
        current: A,
        changes: [{ sha: A, startedAtIso: '2026-01-02T10:00:00Z', finishedAtIso: '2026-01-02T10:01:00Z' }],
        dayStartIso: '2026-01-02T00:00:00Z',
        dayEndIso: '2026-01-03T00:00:00Z',
      }),
    ).toEqual({ outcome: 'unknown', reason: 'history-incomplete' });
  });

  it('answers unknown when the last change is not the installed release', () => {
    expect(
      releasesOfDay({
        current: A,
        changes: [
          { sha: A, startedAtIso: '2026-01-01T00:00:00Z', finishedAtIso: '2026-01-01T00:01:00Z' },
          { sha: B, startedAtIso: '2026-01-01T02:00:00Z', finishedAtIso: '2026-01-01T02:01:00Z' },
        ],
        dayStartIso: '2026-01-02T00:00:00Z',
        dayEndIso: '2026-01-03T00:00:00Z',
      }),
    ).toEqual({ outcome: 'unknown', reason: 'current-differs' });
  });

  it('refuses input of a wrong form', () => {
    const base = {
      current: A,
      changes: [{ sha: A, startedAtIso: '2026-01-01T00:00:00Z', finishedAtIso: '2026-01-01T00:01:00Z' }],
      dayStartIso: '2026-01-02T00:00:00Z',
      dayEndIso: '2026-01-03T00:00:00Z',
    };
    expect(releasesOfDay(base)).toEqual({ outcome: 'known', releases: [A] });
    expect(releasesOfDay(null)).toEqual({ outcome: 'unknown', reason: 'invalid-input' });
    expect(releasesOfDay({ ...base, current: 'not-a-sha' })).toEqual({ outcome: 'unknown', reason: 'invalid-input' });
    expect(releasesOfDay({ ...base, changes: [{ sha: 'BAD', startedAtIso: '2026-01-01T00:00:00Z', finishedAtIso: '2026-01-01T00:01:00Z' }] })).toEqual({ outcome: 'unknown', reason: 'invalid-input' });
    expect(releasesOfDay({ ...base, dayStartIso: '2026-01-02' })).toEqual({ outcome: 'unknown', reason: 'invalid-input' });
    expect(releasesOfDay({ ...base, dayEndIso: '2026-01-01T00:00:00Z' })).toEqual({ outcome: 'unknown', reason: 'invalid-input' });
    expect(releasesOfDay({ ...base, dayEndIso: '2026-01-03T00:00:01Z' })).toEqual({ outcome: 'unknown', reason: 'invalid-input' });
    expect(
      releasesOfDay({
        ...base,
        changes: Array.from({ length: 20_001 }, () => ({ sha: A, startedAtIso: '2026-01-01T00:00:00Z', finishedAtIso: '2026-01-01T00:01:00Z' })),
      }),
    ).toEqual({ outcome: 'unknown', reason: 'invalid-input' });
    expect(releasesOfDay({ ...base, changes: [{ sha: A, startedAtIso: '2026-01-01T00:00:00Z', finishedAtIso: 1 }] })).toEqual({ outcome: 'unknown', reason: 'invalid-input' });
    expect(releasesOfDay({ ...base, changes: [{ sha: A, startedAtIso: 'nope', finishedAtIso: '2026-01-01T00:01:00Z' }] })).toEqual({ outcome: 'unknown', reason: 'invalid-input' });
    expect(releasesOfDay({ ...base, changes: [{ sha: A, startedAtIso: '2026-01-01T00:01:02Z', finishedAtIso: '2026-01-01T00:01:00Z' }] })).toEqual({ outcome: 'unknown', reason: 'invalid-input' });
    expect(releasesOfDay([])).toEqual({ outcome: 'unknown', reason: 'invalid-input' });
  });
});
