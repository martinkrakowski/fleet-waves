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
/** The limit of the check: 60 minutes of waiting. */
const LIMIT_MS = 60 * MINUTE;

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
    limitMs: LIMIT_MS,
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

  it('is unknown when the list ends before the marker, since one lost change looks like three', () => {
    // Recorded: a halt 300 minutes ago. Lost: a lift 290 and a halt 20 minutes ago. The marker: a lift 10 minutes ago.
    const input = { startMinutesAgo: 280, state: clearAt(minutesAgo(10)), history: [haltedAt(minutesAgo(300))] };
    expect(waitedMinutes(input)).toBeNull();
    expect(waitedMinutes({ ...input, startMinutesAgo: 8 })).toBe(8);
    const complete = [...input.history, liftedAt(minutesAgo(290)), haltedAt(minutesAgo(20)), liftedAt(minutesAgo(10))];
    expect(waitedMinutes({ ...input, history: complete })).toBe(270);
  });

  it('counts the minutes before the first halt there was and after its lift', () => {
    const history = [haltedAt(minutesAgo(30)), liftedAt(minutesAgo(10))];
    expect(waitedMinutes({ startMinutesAgo: 70, state: clearAt(minutesAgo(10)), history })).toBe(50);
  });

  it('counts the minutes of the first halt after the marker was read for the first time', () => {
    // No list yet: the marker was lifted 100 minutes ago and halted 5 minutes ago.
    const history = [liftedAt(minutesAgo(100)), haltedAt(minutesAgo(5))];
    expect(waitedMinutes({ startMinutesAgo: 500, state: haltedSince(minutesAgo(5)), history })).toBe(95);
  });

  it('is unknown when the marker does not follow from the list and the time since its lift is under the limit', () => {
    // The list ends with a lift and the marker is a lift too: an older build or a restore changed it.
    const history = [haltedAt(minutesAgo(120)), liftedAt(minutesAgo(90))];
    expect(waitedMinutes({ startMinutesAgo: 500, state: clearAt(minutesAgo(30)), history })).toBeNull();
    expect(waitedMinutes({ startMinutesAgo: 20, state: clearAt(minutesAgo(30)), history })).toBe(20);
  });

  it('is unknown while the conductor is halted, the marker does not follow from the list and the order is older', () => {
    // The list ends with a halt and the marker is a halt too: the list cannot be read as the marker's changes.
    const history = [haltedAt(minutesAgo(120)), liftedAt(minutesAgo(90)), haltedAt(minutesAgo(60))];
    expect(waitedMinutes({ startMinutesAgo: 500, state: haltedSince(minutesAgo(30)), history })).toBeNull();
    expect(waitedMinutes({ startMinutesAgo: 20, state: haltedSince(minutesAgo(30)), history })).toBe(0);
  });

  it('counts the minutes since the lift of the marker when it is older than the list and they reach the limit', () => {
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
      limitMs: LIMIT_MS,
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
      limitMs: LIMIT_MS,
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
      limitMs: LIMIT_MS,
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

describe('the recorded boundary of the changes', () => {
  /** 300 changes, one a minute, the last one a lift ten minutes ago, stored one after the other under the cap. */
  const capped = (): readonly ConductorHaltRecord[] => {
    let history: readonly ConductorHaltRecord[] | null = null;
    let previous: ConductorHaltRecord | null = null;
    for (let index = 0; index < 300; index += 1) {
      const stamp = minutesAgo(309 - index);
      const record = index % 2 === 0 ? haltedAt(stamp) : liftedAt(stamp);
      history = nextHaltHistory(history, previous, record);
      previous = record;
    }
    return history ?? [];
  };
  const startsWithHalt = [haltedAt(minutesAgo(40)), liftedAt(minutesAgo(30))];
  const startsWithLift = [liftedAt(minutesAgo(40)), haltedAt(minutesAgo(30)), liftedAt(minutesAgo(20))];
  const haltedNow = [liftedAt(minutesAgo(40)), haltedAt(minutesAgo(30))];
  const longLift = [liftedAt(minutesAgo(90)), haltedAt(minutesAgo(10))];

  it.each<readonly [string, WaitInput, number | null]>([
    ['no list, no marker', { startMinutesAgo: 45, state: clearAt(null), history: null }, 45],
    ['no list, lifted, order younger than the lift', { startMinutesAgo: 20, state: clearAt(minutesAgo(30)), history: null }, 20],
    ['no list, lifted, order older, under the limit since', { startMinutesAgo: 500, state: clearAt(minutesAgo(30)), history: null }, null],
    ['no list, lifted, order older, over the limit since', { startMinutesAgo: 500, state: clearAt(minutesAgo(61)), history: null }, 61],
    ['no list, lifted, order older, exactly the limit since', { startMinutesAgo: 500, state: clearAt(minutesAgo(60)), history: null }, 60],
    ['an empty list is no list', { startMinutesAgo: 500, state: clearAt(minutesAgo(30)), history: [] }, null],
    ['no list, halted, order older', { startMinutesAgo: 500, state: haltedSince(minutesAgo(300)), history: null }, null],
    ['no list, halted, order younger', { startMinutesAgo: 50, state: haltedSince(minutesAgo(300)), history: null }, 0],
    ['starts with a halt, order older', { startMinutesAgo: 60, state: clearAt(minutesAgo(30)), history: startsWithHalt }, 50],
    ['starts with a halt, order younger', { startMinutesAgo: 35, state: clearAt(minutesAgo(30)), history: startsWithHalt }, 30],
    ['starts with a lift, order older', { startMinutesAgo: 500, state: clearAt(minutesAgo(20)), history: startsWithLift }, null],
    ['starts with a lift, order as old as the lift', { startMinutesAgo: 40, state: clearAt(minutesAgo(20)), history: startsWithLift }, 30],
    ['starts with a lift, order younger', { startMinutesAgo: 35, state: clearAt(minutesAgo(20)), history: startsWithLift }, 25],
    ['starts with a lift, halted now, order older', { startMinutesAgo: 500, state: haltedSince(minutesAgo(30)), history: haltedNow }, null],
    ['starts with a lift, halted now, order younger', { startMinutesAgo: 35, state: haltedSince(minutesAgo(30)), history: haltedNow }, 5],
    ['starts with a lift, the recorded part reaches the limit', { startMinutesAgo: 500, state: haltedSince(minutesAgo(10)), history: longLift }, 80],
    ['starts with a lift, a credit block after it', { startMinutesAgo: 500, state: clearAt(minutesAgo(20)), history: startsWithLift, creditBlockMinutesAgo: 35 }, 25],
    ['clock back, lift after now, order older', { startMinutesAgo: 500, state: clearAt(minutesAfter(180)), history: [liftedAt(minutesAfter(180))] }, -180],
    ['clock back, no list', { startMinutesAgo: 500, state: clearAt(minutesAfter(180)), history: null }, -180],
  ])('%s', (_name, input, expected) => {
    expect(waitedMinutes(input)).toBe(expected);
  });

  it('is unknown for an order older than a list that was cut at the cap, and exact for a younger one', () => {
    const history = capped();
    const first = history[0];
    expect([history.length, first?.halted]).toEqual([MAX_HALT_HISTORY_ENTRIES - 1, false]);
    const boundary = (NOW_MS - Date.parse(first?.changedAtIso ?? '')) / MINUTE;
    const state = clearAt(minutesAgo(10));
    // Every second minute ran: 127 before the last lift and ten after it, over the limit on their own.
    expect(waitedMinutes({ startMinutesAgo: 1000, state, history })).toBe(137);
    expect(waitedMinutes({ startMinutesAgo: boundary, state, history })).toBe(137);
    const start = (limitMs: number, minutes: number): number | null =>
      unhaltedWaitStartMs({ startMs: NOW_MS - minutes * MINUTE, nowMs: NOW_MS, limitMs, currentState: state, history, creditBlockAtMs: null });
    expect(start(138 * MINUTE, boundary + 1)).toBeNull();
    expect(start(138 * MINUTE, boundary)).toBe(NOW_MS - 137 * MINUTE);
  });

  it('never answers a wait under the limit that is not the real one, wherever the list was cut', () => {
    // Changes at pseudo-random minutes; the real wait is counted minute by minute over all of them.
    let seed = 11;
    const pick = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * n);
    };
    const seen = { unknown: 0, under: 0, over: 0 };
    for (let round = 0; round < 500; round += 1) {
      const all: ConductorHaltRecord[] = [];
      for (let minute = 200; minute > 0; minute -= 1 + pick(40)) {
        all.push(all.length % 2 === 0 ? haltedAt(minutesAgo(minute)) : liftedAt(minutesAgo(minute)));
      }
      const last = all[all.length - 1] ?? haltedAt(NOW);
      // A cut list starts with a lift, as the cap leaves it.
      const cut = pick(2) === 0 ? 0 : 1 + 2 * pick(Math.floor(all.length / 2));
      const history = all.slice(cut);
      const startMinutesAgo = 1 + pick(250);
      let real = 0;
      for (let minute = startMinutesAgo; minute > 0; minute -= 1) {
        const before = all.filter((entry) => Date.parse(entry.changedAtIso) <= NOW_MS - minute * MINUTE);
        if (!(before[before.length - 1]?.halted ?? false)) real += 1;
      }
      const state = last.halted ? haltedSince(last.changedAtIso) : clearAt(last.changedAtIso);
      const waited = waitedMinutes({ startMinutesAgo, state, history });
      if (waited === null) {
        seen.unknown += 1;
        expect(cut, `round ${round}`).toBeGreaterThan(0);
      } else if (waited < 60) {
        seen.under += 1;
        expect(waited, `round ${round}`).toBe(real);
      } else {
        seen.over += 1;
        expect(real, `round ${round}`).toBeGreaterThanOrEqual(waited);
      }
    }
    expect(Math.min(seen.unknown, seen.under, seen.over)).toBeGreaterThan(20);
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

  it('starts again with the marker that changed when the list ends before it', () => {
    const record = haltedAt(minutesAgo(10));
    expect(nextHaltHistory([haltedAt(minutesAgo(50))], liftedAt(minutesAgo(30)), record)).toEqual([
      liftedAt(minutesAgo(30)),
      record,
    ]);
  });

  it('starts again with the lift, never with a halt that is not the first change there was', () => {
    const lift = liftedAt(minutesAgo(10));
    const history = nextHaltHistory(null, haltedAt(minutesAgo(30)), lift);
    expect(history).toEqual([lift]);
    // An order older than that halt may have waited through earlier ones.
    expect(waitedMinutes({ startMinutesAgo: 90, state: clearAt(minutesAgo(10)), history })).toBeNull();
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

  it('leaves a lift at the trimmed boundary, and the wait of an older order is unknown', () => {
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

    // The oldest kept change is a lift, so the time before it is not read as running.
    expect(next[0]?.halted).toBe(false);
    const start = unhaltedWaitStartMs({
      startMs: NOW_MS - 80 * MINUTE,
      nowMs: NOW_MS,
      limitMs: LIMIT_MS,
      currentState: haltedSince(NOW),
      history: next,
      creditBlockAtMs: null,
    });
    // The order is older than the first kept change, and the kept part is under ten minutes: the wait is not known.
    expect(start).toBeNull();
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
