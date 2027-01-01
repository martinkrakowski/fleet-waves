import { describe, expect, it } from 'vitest';

import {
  MAX_HALT_HISTORY_ENTRIES,
  nextHaltHistory,
  unhaltedWaitStartMs,
  type ConductorHaltRecord,
} from '../conductor-halt.js';

const NOW = '2026-12-02T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const MINUTE = 60_000;

const minutesAgo = (minutes: number): string => new Date(NOW_MS - minutes * MINUTE).toISOString();
const minutesAfter = (minutes: number): string => new Date(NOW_MS + minutes * MINUTE).toISOString();

/** A change of the marker that halted the conductor. */
const haltedAt = (changedAtIso: string): ConductorHaltRecord => ({ version: 1, halted: true, changedAtIso });
/** A change of the marker that lifted the halt. */
const liftedAt = (changedAtIso: string): ConductorHaltRecord => ({ version: 1, halted: false, changedAtIso });

/** The marker as a start reads it: clear with the change that lifted the halt, or without a record. */
const clearAt = (changedAtIso: string | null) =>
  ({ state: 'clear', record: changedAtIso === null ? null : liftedAt(changedAtIso) }) as const;
/** The marker as a start reads it while the conductor is halted. */
const haltedSince = (changedAtIso: string) => ({ state: 'halted', record: haltedAt(changedAtIso) }) as const;

interface WaitInput {
  readonly startMinutesAgo: number;
  readonly state: ReturnType<typeof clearAt> | ReturnType<typeof haltedSince>;
  readonly history: readonly ConductorHaltRecord[] | null;
  readonly creditBlockMinutesAgo?: number | null;
}

/** The minutes the order waited without a halt, or null when the reading is unknown. */
const waitedMinutes = (input: WaitInput): number | null => {
  const creditBlock = input.creditBlockMinutesAgo ?? null;
  const start = unhaltedWaitStartMs({
    startMs: NOW_MS - input.startMinutesAgo * MINUTE,
    nowMs: NOW_MS,
    currentState: input.state,
    history: input.history,
    creditBlockAtMs: creditBlock === null ? null : NOW_MS - creditBlock * MINUTE,
  });
  return start === null ? null : (NOW_MS - start) / MINUTE;
};

describe('unhaltedWaitStartMs', () => {
  it('counts every minute of a wait that no halt touched', () => {
    expect(waitedMinutes({ startMinutesAgo: 70, state: clearAt(null), history: null })).toBe(70);
  });

  it('counts no minute while the conductor is halted and the order was approved during it', () => {
    expect(waitedMinutes({ startMinutesAgo: 5, state: haltedSince(minutesAgo(10)), history: null })).toBe(0);
  });

  it('is unknown when the history is missing and the order waited before the current halt', () => {
    expect(waitedMinutes({ startMinutesAgo: 500, state: haltedSince(minutesAgo(300)), history: null })).toBeNull();
  });

  it('counts the minutes before and after one halt, and not the minutes of the halt', () => {
    // 40 minutes running, 30 minutes halted, 25 minutes running.
    const history = [haltedAt(minutesAgo(55)), liftedAt(minutesAgo(25))];
    expect(waitedMinutes({ startMinutesAgo: 95, state: clearAt(minutesAgo(25)), history })).toBe(65);
  });

  it('counts the minutes before and after one halt, and stops at 50 minutes', () => {
    // 40 minutes running, 30 minutes halted, 10 minutes running.
    const history = [haltedAt(minutesAgo(40)), liftedAt(minutesAgo(10))];
    expect(waitedMinutes({ startMinutesAgo: 80, state: clearAt(minutesAgo(10)), history })).toBe(50);
  });

  it('counts the minutes of every unhalted stretch of four changes', () => {
    // 35 running, 10 halted, 15 running, 20 halted, 15 running.
    const history = [
      haltedAt(minutesAgo(60)),
      liftedAt(minutesAgo(50)),
      haltedAt(minutesAgo(35)),
      liftedAt(minutesAgo(15)),
    ];
    expect(waitedMinutes({ startMinutesAgo: 95, state: clearAt(minutesAgo(15)), history })).toBe(65);
  });

  it('counts the minutes before a halt that is still in force', () => {
    // 40 minutes running, then 30 minutes halted.
    const history = [haltedAt(minutesAgo(30))];
    expect(waitedMinutes({ startMinutesAgo: 70, state: haltedSince(minutesAgo(30)), history })).toBe(40);
  });

  it('counts the minutes before a short halt that is still in force', () => {
    // 70 minutes running, then 5 minutes halted.
    const history = [haltedAt(minutesAgo(5))];
    expect(waitedMinutes({ startMinutesAgo: 75, state: haltedSince(minutesAgo(5)), history })).toBe(70);
  });

  it('counts nothing while the order waits through a halt it was approved in', () => {
    // Halted 100 minutes ago, lifted 20 minutes ago; the order was approved 80 minutes ago.
    const history = [haltedAt(minutesAgo(100)), liftedAt(minutesAgo(20))];
    expect(waitedMinutes({ startMinutesAgo: 80, state: clearAt(minutesAgo(20)), history })).toBe(20);
  });

  it('counts the minutes of four changes when the last one lifted the halt just now', () => {
    // Approved 300 minutes ago: 120 running, 10 halted, 165 running, 5 halted, then the lift.
    const history = [
      haltedAt(minutesAgo(180)),
      liftedAt(minutesAgo(170)),
      haltedAt(minutesAgo(5)),
      liftedAt(NOW),
    ];
    expect(waitedMinutes({ startMinutesAgo: 300, state: clearAt(NOW), history })).toBe(285);
  });

  it('counts the minutes of a change that was lost between the marker and its list', () => {
    // The marker was lifted 30 minutes ago, but the list still ends with the halt of 50 minutes ago.
    const history = [haltedAt(minutesAgo(50))];
    expect(waitedMinutes({ startMinutesAgo: 90, state: clearAt(minutesAgo(30)), history })).toBe(70);
  });

  it('counts the minutes of the first lift after the marker was read for the first time', () => {
    // No list yet: the marker was halted 30 minutes ago and lifted 10 minutes ago.
    const history = [haltedAt(minutesAgo(30)), liftedAt(minutesAgo(10))];
    expect(waitedMinutes({ startMinutesAgo: 70, state: clearAt(minutesAgo(10)), history })).toBe(50);
  });

  it('counts the minutes of the first halt after the marker was read for the first time', () => {
    // No list yet: the marker was lifted 100 minutes ago and halted 5 minutes ago.
    const history = [liftedAt(minutesAgo(100)), haltedAt(minutesAgo(5))];
    expect(waitedMinutes({ startMinutesAgo: 500, state: haltedSince(minutesAgo(5)), history })).toBe(95);
  });

  it('counts the minutes of today when the marker does not follow from the list', () => {
    // The list ends with a lift and the marker is a lift too: an older build or a restore changed it.
    const history = [haltedAt(minutesAgo(120)), liftedAt(minutesAgo(90))];
    expect(waitedMinutes({ startMinutesAgo: 500, state: clearAt(minutesAgo(30)), history })).toBe(30);
  });

  it('counts the minutes of today while the conductor is halted and the marker does not follow from the list', () => {
    // The list ends with a halt and the marker is a halt too: the list cannot be read as the marker's changes.
    const history = [haltedAt(minutesAgo(120)), liftedAt(minutesAgo(90)), haltedAt(minutesAgo(60))];
    expect(waitedMinutes({ startMinutesAgo: 500, state: haltedSince(minutesAgo(30)), history })).toBe(0);
  });

  it('counts the minutes of today when the marker is older than the list', () => {
    // The marker is the earlier one: the list cannot be read as the marker's changes.
    const history = [haltedAt(minutesAgo(30)), liftedAt(minutesAgo(10))];
    expect(waitedMinutes({ startMinutesAgo: 500, state: clearAt(minutesAgo(60)), history })).toBe(60);
  });

  it('starts the wait at the stamp of a change that lies after now', () => {
    // The clock stepped back: the last change is three hours ahead of now.
    const history = [haltedAt(minutesAgo(5)), liftedAt(minutesAfter(180))];
    const start = unhaltedWaitStartMs({
      startMs: NOW_MS - 500 * MINUTE,
      nowMs: NOW_MS,
      currentState: clearAt(minutesAfter(180)),
      history,
      creditBlockAtMs: null,
    });
    expect(start).toBe(NOW_MS + 180 * MINUTE);
  });

  it('counts the stored minutes when the clock stepped back between a halt and its lift', () => {
    const haltMs = NOW_MS - 10 * MINUTE;
    const liftMs = haltMs + 1;
    const history = [haltedAt(new Date(haltMs).toISOString()), liftedAt(new Date(liftMs).toISOString())];
    const start = unhaltedWaitStartMs({
      startMs: NOW_MS - 100 * MINUTE,
      nowMs: NOW_MS,
      currentState: clearAt(new Date(liftMs).toISOString()),
      history,
      creditBlockAtMs: null,
    });
    // 90 minutes before the halt and 10 minutes after the lift, one millisecond less for the step back.
    expect(start).toBe(NOW_MS - (100 * MINUTE - 1));
  });

  it('counts from the last blocked pass, because a credit block is not in the list', () => {
    expect(
      waitedMinutes({
        startMinutesAgo: 500,
        state: clearAt(null),
        history: null,
        creditBlockMinutesAgo: 40,
      }),
    ).toBe(40);
  });

  it('counts nothing while a credit block holds the conductor', () => {
    expect(
      waitedMinutes({
        startMinutesAgo: 500,
        state: haltedSince(minutesAgo(40)),
        history: null,
        creditBlockMinutesAgo: 40,
      }),
    ).toBe(0);
  });

  it('is unknown when a time of the reading is not finite', () => {
    const history = [haltedAt(minutesAgo(30)), liftedAt(minutesAgo(10))];
    const input = {
      nowMs: NOW_MS,
      currentState: clearAt(minutesAgo(10)),
      history,
      creditBlockAtMs: null,
    } as const;
    expect(unhaltedWaitStartMs({ ...input, startMs: Number.NaN })).toBeNull();
    expect(unhaltedWaitStartMs({ ...input, startMs: NOW_MS, nowMs: Number.POSITIVE_INFINITY })).toBeNull();
    expect(unhaltedWaitStartMs({ ...input, startMs: NOW_MS, creditBlockAtMs: Number.NaN })).toBeNull();
    const broken = [haltedAt('not a time'), liftedAt(minutesAgo(10))];
    expect(unhaltedWaitStartMs({ ...input, startMs: NOW_MS, history: broken })).toBeNull();
  });
});

describe('nextHaltHistory', () => {
  it('starts the list with the first change of the marker', () => {
    expect(nextHaltHistory(null, null, haltedAt(minutesAgo(30)))).toEqual([haltedAt(minutesAgo(30))]);
  });

  it('keeps a list that ends with the change the marker went from', () => {
    const history = [haltedAt(minutesAgo(50)), liftedAt(minutesAgo(30))];
    expect(nextHaltHistory(history, liftedAt(minutesAgo(30)), haltedAt(minutesAgo(10)))).toEqual([
      ...history,
      haltedAt(minutesAgo(10)),
    ]);
  });

  it('adds the change that was lost before the new one', () => {
    const history = [haltedAt(minutesAgo(50))];
    expect(nextHaltHistory(history, liftedAt(minutesAgo(30)), haltedAt(minutesAgo(10)))).toEqual([
      haltedAt(minutesAgo(50)),
      liftedAt(minutesAgo(30)),
      haltedAt(minutesAgo(10)),
    ]);
  });

  it('starts the list again when the marker does not follow from the list', () => {
    const record = haltedAt(minutesAgo(10));
    // The list ends with a lift and the marker is a lift at another instant.
    const list = [haltedAt(minutesAgo(50)), liftedAt(minutesAgo(30))];
    expect(nextHaltHistory(list, liftedAt(minutesAgo(20)), record)).toEqual([liftedAt(minutesAgo(20)), record]);
    // The marker is the earlier one.
    expect(nextHaltHistory([haltedAt(minutesAgo(50))], liftedAt(minutesAgo(60)), record)).toEqual([
      liftedAt(minutesAgo(60)),
      record,
    ]);
    // No list at all.
    expect(nextHaltHistory(null, liftedAt(minutesAgo(30)), record)).toEqual([liftedAt(minutesAgo(30)), record]);
    expect(nextHaltHistory([], liftedAt(minutesAgo(30)), record)).toEqual([liftedAt(minutesAgo(30)), record]);
  });

  it('leaves a lift at the trimmed boundary so an omitted halt is not counted as running', () => {
    const history: ConductorHaltRecord[] = [
      haltedAt(minutesAgo(300)),
      liftedAt(minutesAgo(299)),
      haltedAt(minutesAgo(75)),
      liftedAt(minutesAgo(10)),
    ];
    for (let index = 4; index < 258; index += 1) {
      const changedAtIso = new Date(NOW_MS - 5 * MINUTE + (index - 4)).toISOString();
      history.push(index % 2 === 0 ? haltedAt(changedAtIso) : liftedAt(changedAtIso));
    }
    const previous = history[history.length - 1];
    const record = haltedAt(NOW);
    const next = nextHaltHistory(history, previous, record);

    // The oldest kept change is a lift, so the time before it is not counted as running.
    expect(next[0]?.halted).toBe(false);
    const start = unhaltedWaitStartMs({
      startMs: NOW_MS - 80 * MINUTE,
      nowMs: NOW_MS,
      currentState: haltedSince(NOW),
      history: next,
      creditBlockAtMs: null,
    });
    // Five minutes before the first retained halt and 4 minutes 59.873 seconds after its lift.
    expect(start).toBe(NOW_MS - 599_873);
  });

  it('keeps the newest changes and leaves a lift at the trimmed boundary', () => {
    const history: ConductorHaltRecord[] = [];
    for (let index = 0; index < 300; index += 1) {
      history.push(index % 2 === 0 ? haltedAt(minutesAgo(300 - index)) : liftedAt(minutesAgo(300 - index)));
    }
    const previous = history[history.length - 1];
    const record = haltedAt(NOW);
    const next = nextHaltHistory(history, previous, record);
    expect(next.length).toBeLessThanOrEqual(MAX_HALT_HISTORY_ENTRIES);
    expect(next.length).toBeGreaterThanOrEqual(MAX_HALT_HISTORY_ENTRIES - 1);
    expect(next[0]?.halted).toBe(false);
    expect(next[next.length - 1]).toEqual(record);
    // The changes kept are the newest ones, in order.
    const stamps = next.map((entry) => Date.parse(entry.changedAtIso));
    expect(stamps.every((stamp, index) => index === 0 || stamp > (stamps[index - 1] ?? stamp))).toBe(true);
  });
});
