// Offline display rules for the terminal shell.
import { describe, expect, it } from 'vitest';

import { createRetrySchedule, formatLastKnownAge, nextBackoffMs } from './offline.js';

const NOW_MS = Date.parse('2026-11-03T10:00:00.000Z');

describe('nextBackoffMs', () => {
  it('doubles from one second and stops at two minutes', () => {
    expect([0, 1, 2, 6, 7, 30].map(nextBackoffMs)).toEqual([1000, 2000, 4000, 64_000, 120_000, 120_000]);
  });

  it('answers one second for an attempt that is negative, fractional or not finite', () => {
    expect([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY].map(nextBackoffMs)).toEqual([1000, 1000, 1000, 1000]);
  });
});

describe('formatLastKnownAge', () => {
  it('words the age as just now, minutes, hours and days', () => {
    const at = (ms: number) => formatLastKnownAge(new Date(NOW_MS - ms).toISOString(), NOW_MS);
    expect([at(59_999), at(60_000), at(3_600_000), at(86_400_000)]).toEqual(['just now', '1m ago', '1h ago', '1d ago']);
  });

  it('answers null for a time or a clock that cannot be read', () => {
    expect(formatLastKnownAge('not a time', NOW_MS)).toBeNull();
    expect(formatLastKnownAge('2026-11-03T10:00:00.000Z', Number.NaN)).toBeNull();
  });
});

function fakeTimers() {
  const timers: Array<{ run: () => void; delayMs: number; cleared: boolean }> = [];
  const schedule = createRetrySchedule<number>(
    (run, delayMs) => timers.push({ run, delayMs, cleared: false }) - 1,
    (handle) => {
      timers[handle].cleared = true;
    },
  );
  return { timers, schedule };
}

describe('createRetrySchedule', () => {
  it('keeps one timer pending however often a failure is reported', () => {
    const { timers, schedule } = fakeTimers();
    schedule.failed(() => {});
    schedule.failed(() => {});
    expect(timers).toHaveLength(1);
  });

  it('waits longer after each fired timer and starts again at one second after a success', () => {
    const { timers, schedule } = fakeTimers();
    let runs = 0;
    const run = () => {
      runs += 1;
    };
    schedule.failed(run);
    timers[0].run();
    schedule.failed(run);
    schedule.cancel();
    schedule.opened();
    schedule.failed(run);
    expect(runs).toBe(1);
    expect(timers.map((timer) => timer.delayMs)).toEqual([1000, 2000, 1000]);
    expect(timers.map((timer) => timer.cleared)).toEqual([false, true, false]);
  });
});
